#!/usr/bin/env node
/**
 * Search accuracy and ranking eval harness (#90).
 *
 * The gate for every change that touches search matching or ranking:
 * behaviour-preserving changes must record a baseline and compare it in
 * `identity` mode (exit non-zero on any difference); matching/ranking
 * changes compare in `ranking` mode and report recall / overlap / RBO.
 *
 * Search goes through `Napkin.search` (the public SDK), so the harness
 * measures exactly what SDK and CLI users get: the full ranked list with
 * scores. Snippets are disabled — snippet text is derived from the ranking
 * and would only make baselines large.
 *
 * `--async` runs the same queries through `Napkin.searchAsync` (#102): the
 * identity gate then proves the async path returns what the sync path
 * recorded, and the latency line reports both the wall time and the longest
 * event-loop block each run imposed on the process.
 *
 * Usage:
 *   # record a baseline
 *   node --import tsx scripts/search-eval/cli.ts \
 *     --vault ~/vault --queries /path/to/queries.txt \
 *     --record /path/to/baseline.json
 *
 *   # behaviour-preserving gate (exit 1 on any difference)
 *   node --import tsx scripts/search-eval/cli.ts \
 *     --vault ~/vault --compare /path/to/baseline.json
 *
 *   # intended ranking change: metrics + worst queries
 *   node --import tsx scripts/search-eval/cli.ts \
 *     --vault ~/vault --compare /path/to/baseline.json \
 *     --mode ranking --report /path/to/report.md
 *
 * The vault must not change between record and compare. Both runs carry a
 * fingerprint of the indexed files (path + size + mtime); a mismatch is
 * reported as a warning (or an error with --strict-vault).
 *
 * Three further modes record the "today" column of the #96 acceptance gates
 * (#141), none of them a product change:
 *
 *   --clicks <sessions-dir>  mine pi session logs for kb_search -> kb_read
 *                            clicks and score the engine's MRR@30 / R@10 /
 *                            R@30 against them;
 *   --share                  the largest single-file share of top-10 lists
 *                            over the query set (today: one long note in
 *                            96.4% of them);
 *   --rss <n>                n sequential searches in one process, sampling
 *                            RSS / anonymous / heapUsed / external after each
 *                            and after a forced GC (node --expose-gc).
 *
 * `--beir <dataset-dir> --beir-vault <dir>` converts a BEIR dataset to a
 * vault and scores nDCG@10 / R@100 / MRR@10 / empty results with trec_eval
 * conventions. It needs the downloaded dataset, so CI runs it only from
 * `.github/workflows/search-eval-beir.yml` (workflow_dispatch): the push
 * path stays offline and the fixtures cover clicks, share and RSS.
 */

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { requireVaultAt } from "../../src/commands/search-index.js";
import { Napkin } from "../../src/index.js";
import { listFiles } from "../../src/utils/files.js";
import { loadIgnorer } from "../../src/utils/ignore.js";
import {
  convertBeir,
  evaluateBeir,
  formatBeirReport,
  roundReport,
} from "./beir.js";
import {
  CLICK_DEPTH,
  type ClickMiningResult,
  DEFAULT_CLICK_WINDOW,
  formatClickSummary,
  mineClicks,
  scoreClicks,
  worstClickQueries,
} from "./clicks.js";
import {
  BASELINE_SCHEMA,
  type Baseline,
  compareIdentity,
  compareRanking,
  dropSearchCache,
  formatIdentityReport,
  formatRankingMarkdown,
  type LatencySummary,
  type MetricAggregate,
  peakRssMb,
  type QueryRecord,
  readQueries,
  recordRun,
  recordRunAsync,
  sampleQueries,
  startLoopDelay,
  summariseLatency,
  summariseRanking,
  type VaultFingerprint,
  vaultFingerprint,
  worstQueries,
} from "./harness.js";
import {
  defaultJudgeCacheDir,
  exactTitleLosses,
  formatJudgeMarkdown,
  judgeJsonReport,
  runJudge,
  summariseJudge,
} from "./judge.js";
import { formatRssSummary, hasForcedGc, runRssProbe } from "./rss.js";
import { formatShareReport, topShare } from "./share.js";

const EXIT_DIFFERENT = 1;
const EXIT_USAGE = 2;

/** Minimum result list length: enough to compare a real ranking. */
const MIN_LIMIT = 30;

const DEFAULT_SEED = 90;

interface Options {
  vault: string;
  queries: string | null;
  limit: number | null;
  folder: string | null;
  record: string | null;
  compare: string | null;
  candidate: string | null;
  mode: "identity" | "ranking" | "judge";
  report: string | null;
  sample: number | null;
  seed: number;
  epsilon: number;
  maxDiffs: number;
  topK: number;
  rboP: number;
  reuseCache: boolean;
  strictVault: boolean;
  async: boolean;
  clicks: string | null;
  clicksDirectOnly: boolean;
  clicksReturnedOnly: boolean;
  clicksWindow: number;
  sessionUntil: string | null;
  share: boolean;
  rss: number | null;
  beir: string | null;
  beirVault: string | null;
  json: string | null;
  freshness: number | null;
  judgeModel: string | null;
  judgeConcurrency: number;
  judgeCmd: string;
  judgeCache: string | null;
  judgeJson: string | null;
  judgeTimeoutMs: number;
}

function usageText(): string {
  return `usage: node --import tsx scripts/search-eval/cli.ts --vault <path> (--record <out.json> --queries <file> | --compare <baseline.json>) [options]

  --vault <path>        vault (dir containing .napkin/, or a path inside one)
  --queries <file>      one query per line; blank lines and # comments ignored
  --record <out.json>   run every query, write the ranked lists + latency
  --compare <file>      re-run and compare against a recorded baseline
  --mode <m>            identity (default; exit 1 on any difference) | ranking |
                        judge
  --limit <n>           results per query (default: config search.limit, min ${MIN_LIMIT})
  --folder <path>       restrict search to a vault folder
  --report <out.md>     write the ranking report as markdown
  --sample <n>          record only a seeded sample of n queries
  --seed <n>            sample seed (default ${DEFAULT_SEED})
  --epsilon <n>         identity score tolerance (default 1e-9)
  --max-diffs <n>       differing queries to print in identity mode (default 20)
  --k <n>               top-k for recall@k / jaccard (default 10)
  --rbo-p <n>           RBO persistence (default 0.9)
  --reuse-cache         keep the on-disk search index (default: dropped, so
                        both runs cold-build the same index)
  --strict-vault        fail when the vault fingerprint differs from the baseline
  --async               run the queries through Napkin.searchAsync instead of
                        search (#102); identity mode compares it to a sync
                        baseline, and the latency line reports the longest
                        event-loop block of each run

  signal modes (#141; one at a time, with --vault, no --record/--compare):
  --clicks <dir>        mine pi session JSONL files for kb_search -> kb_read
                        clicks, re-run the mined queries and report MRR@30,
                        R@10, R@30 for the engine under test
  --clicks-direct-only  mine native kb_search / kb_read calls only — the #96
                        research rule, which reproduces the recorded 0.137
  --clicks-returned-only  count a read only when the search rendered its path
                        (the strict reading of #141; scores lower, see
                        clicks.ts)
  --clicks-window <n>   tool calls after a search that still count as its
                        click (default 4)
  --session-until <iso>  ignore session files modified after this instant, to
                        pin a click run to a fixed corpus
  --share               top-10 share: the largest single-file share of top-10
                        lists over --queries
  --rss <n>             n sequential searches in one process, sampling RSS,
                        anonymous (RssAnon), heapUsed and external after each
                        one and after a forced GC. Node needs --expose-gc; the
                        CLI re-executes itself with it. Keeps the on-disk
                        index (a probe measures steady state, not the build).
  --json <file>         write the mode's machine-readable report
  --freshness <ms>      search freshness window for the signal modes (default:
                        the vault config; 0 walks on every search)

  BEIR mode (external datasets; run by the workflow_dispatch job, never on the
  push path):
  --beir <datasetDir>   convert a BEIR dataset to a vault and score nDCG@10,
                        R@100, MRR@10 and empty results (trec_eval conventions)
  --beir-vault <dir>    target vault for --beir (created, or refreshed when it
                        is a previous BEIR vault)

  judge mode (--mode judge, always needs --compare <baseline.json>):
  --candidate <file>    compare two recordings instead of re-running the
                        candidate live (fingerprint is still checked)
  --judge-model <m>     provider/model for the judge (required; never
                        defaulted — the operator picks the quality/cost point)
  --judge-concurrency   judge calls in flight (default 4)
  --judge-cmd <path>    judge executable (default "pi"; tests pass a fake)
  --judge-cache <dir>   verdict cache dir (default $TMPDIR/napkin-search-eval-
                        judge); "none" disables
  --judge-timeout <s>   per-call timeout in seconds (default 120)
  --judge-json <file>   write the machine-readable judge report

  Judge prompts carry the query, note paths, titles and short excerpts read
  from the vault — run locally on private vaults, never in CI.
  --help`;
}

function help(): never {
  console.log(usageText());
  process.exit(0);
}

function usage(problem?: string): never {
  if (problem) console.error(`error: ${problem}`);
  console.error(usageText());
  process.exit(EXIT_USAGE);
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    vault: "",
    queries: null,
    limit: null,
    folder: null,
    record: null,
    compare: null,
    candidate: null,
    mode: "identity",
    report: null,
    sample: null,
    seed: DEFAULT_SEED,
    epsilon: 1e-9,
    maxDiffs: 20,
    topK: 10,
    rboP: 0.9,
    reuseCache: false,
    strictVault: false,
    async: false,
    clicks: null,
    clicksDirectOnly: false,
    clicksReturnedOnly: false,
    clicksWindow: DEFAULT_CLICK_WINDOW,
    sessionUntil: null,
    share: false,
    rss: null,
    beir: null,
    beirVault: null,
    json: null,
    freshness: null,
    judgeModel: null,
    judgeConcurrency: 4,
    judgeCmd: "pi",
    judgeCache: null, // null means "use the default tmpdir location"
    judgeJson: null,
    judgeTimeoutMs: 120_000,
  };

  const value = (flag: string, i: number): string => {
    const raw = argv[i];
    if (raw === undefined) usage(`${flag} needs a value`);
    return raw;
  };
  const num = (flag: string, raw: string): number => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) usage(`${flag} must be a number`);
    return parsed;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        help();
        break;
      case "--vault":
        opts.vault = value(arg, ++i);
        break;
      case "--queries":
        opts.queries = value(arg, ++i);
        break;
      case "--limit":
        opts.limit = num(arg, value(arg, ++i));
        break;
      case "--folder":
        opts.folder = value(arg, ++i);
        break;
      case "--record":
        opts.record = value(arg, ++i);
        break;
      case "--compare":
        opts.compare = value(arg, ++i);
        break;
      case "--mode": {
        const raw = value(arg, ++i);
        if (raw !== "identity" && raw !== "ranking" && raw !== "judge") {
          usage("--mode must be identity, ranking or judge");
        }
        opts.mode = raw;
        break;
      }
      case "--candidate":
        opts.candidate = value(arg, ++i);
        break;
      case "--judge-model":
        opts.judgeModel = value(arg, ++i);
        break;
      case "--judge-concurrency":
        opts.judgeConcurrency = num(arg, value(arg, ++i));
        break;
      case "--judge-cmd":
        opts.judgeCmd = value(arg, ++i);
        break;
      case "--judge-cache":
        opts.judgeCache = value(arg, ++i);
        break;
      case "--judge-json":
        opts.judgeJson = value(arg, ++i);
        break;
      case "--judge-timeout":
        opts.judgeTimeoutMs = num(arg, value(arg, ++i)) * 1000;
        break;
      case "--report":
        opts.report = value(arg, ++i);
        break;
      case "--sample":
        opts.sample = num(arg, value(arg, ++i));
        break;
      case "--seed":
        opts.seed = num(arg, value(arg, ++i));
        break;
      case "--epsilon":
        opts.epsilon = num(arg, value(arg, ++i));
        break;
      case "--max-diffs":
        opts.maxDiffs = num(arg, value(arg, ++i));
        break;
      case "--k":
        opts.topK = num(arg, value(arg, ++i));
        break;
      case "--rbo-p":
        opts.rboP = num(arg, value(arg, ++i));
        break;
      case "--reuse-cache":
        opts.reuseCache = true;
        break;
      case "--strict-vault":
        opts.strictVault = true;
        break;
      case "--async":
        opts.async = true;
        break;
      case "--clicks":
        opts.clicks = value(arg, ++i);
        break;
      case "--clicks-direct-only":
        opts.clicksDirectOnly = true;
        break;
      case "--clicks-returned-only":
        opts.clicksReturnedOnly = true;
        break;
      case "--clicks-window":
        opts.clicksWindow = num(arg, value(arg, ++i));
        break;
      case "--session-until":
        opts.sessionUntil = value(arg, ++i);
        break;
      case "--share":
        opts.share = true;
        break;
      case "--rss":
        opts.rss = num(arg, value(arg, ++i));
        break;
      case "--beir":
        opts.beir = value(arg, ++i);
        break;
      case "--beir-vault":
        opts.beirVault = value(arg, ++i);
        break;
      case "--json":
        opts.json = value(arg, ++i);
        break;
      case "--freshness":
        opts.freshness = num(arg, value(arg, ++i));
        break;
      default:
        usage(`unknown argument: ${arg}`);
    }
  }

  const signalModes = [
    opts.clicks !== null,
    opts.share,
    opts.rss !== null,
    opts.beir !== null,
  ].filter(Boolean).length;
  if (signalModes > 1) {
    usage("--clicks, --share, --rss and --beir are separate modes");
  }
  if (
    opts.sessionUntil !== null &&
    Number.isNaN(Date.parse(opts.sessionUntil))
  ) {
    usage("--session-until must be an ISO date");
  }
  if (opts.clicksWindow < 1) usage("--clicks-window must be at least 1");
  if (opts.rss !== null && (!Number.isFinite(opts.rss) || opts.rss < 1)) {
    usage("--rss needs a positive number of searches");
  }
  if (opts.beir !== null) {
    // The dataset itself is the input; there is no vault to search yet.
    if (!opts.beirVault) usage("--beir needs --beir-vault <dir>");
    if (opts.record || opts.compare) usage("--beir is a mode on its own");
    return opts;
  }
  if (!opts.vault) usage("--vault is required");
  if (signalModes > 0) {
    if (opts.record || opts.compare) {
      usage("signal modes do not take --record/--compare");
    }
    if (opts.share && !opts.queries) usage("--share needs --queries <file>");
    if (opts.rss !== null && !opts.queries) {
      usage("--rss needs --queries <file>");
    }
  } else {
    if (opts.record && opts.compare) {
      usage("--record and --compare are mutually exclusive");
    }
    if (!opts.record && !opts.compare)
      usage("one of --record or --compare is required");
    if (opts.record && !opts.queries) usage("--record needs --queries");
  }
  if (opts.candidate && opts.mode !== "judge") {
    usage("--candidate is only meaningful in judge mode");
  }
  if (opts.mode === "judge") {
    if (opts.record)
      usage("judge mode compares against a recording; it cannot --record");
    if (!opts.compare) usage("judge mode needs --compare <baseline.json>");
    if (!opts.judgeModel) usage("judge mode needs --judge-model");
    if (opts.judgeCache === null) opts.judgeCache = defaultJudgeCacheDir();
    else if (opts.judgeCache === "none") opts.judgeCache = null;
  }
  return opts;
}

// ── Reproducibility metadata ─────────────────────────────────────

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(packageRoot, "package.json"), "utf-8"),
    ) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function readGitState(): { gitSha: string | null; gitDirty: boolean | null } {
  try {
    const gitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: packageRoot,
      encoding: "utf-8",
    }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: packageRoot,
      encoding: "utf-8",
    }).trim();
    return { gitSha, gitDirty: status.length > 0 };
  } catch {
    return { gitSha: null, gitDirty: null };
  }
}

// ── Main ─────────────────────────────────────────────────────────

function loadBaseline(file: string): Baseline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    usage(`cannot read baseline ${file}: ${(error as Error).message}`);
  }
  const baseline = parsed as Partial<Baseline>;
  if (baseline.schema !== BASELINE_SCHEMA || !Array.isArray(baseline.queries)) {
    usage(
      `${file} is not a v${BASELINE_SCHEMA} search-eval baseline (re-record it)`,
    );
  }
  return baseline as Baseline;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Vault-relative markdown paths: the index the click resolver reads. */
function vaultFileList(napkin: Napkin): string[] {
  const { contentPath, configPath } = napkin.vault;
  const { ignorer } = loadIgnorer(contentPath, configPath);
  return listFiles(contentPath, { ext: "md", ignore: ignorer }).sort();
}

interface EvalContext {
  napkin: Napkin;
  limit: number;
  folder: string | null;
  runQueries: (
    queries: string[],
  ) => Promise<{ queries: QueryRecord[]; latency: LatencySummary }>;
}

function rankedLists(records: QueryRecord[]): Map<string, string[]> {
  return new Map(records.map((r) => [r.query, r.results.map((h) => h.file)]));
}

/**
 * Run the queries in chunks so a long signal run reports progress.
 *
 * Chunking cannot change a result: the ranking of one query does not depend
 * on the queries before it, and the first chunk already paid the cold build.
 */
async function runInChunks(
  ctx: EvalContext,
  queries: string[],
  label: string,
): Promise<QueryRecord[]> {
  const chunk = 200;
  const records: QueryRecord[] = [];
  const started = performance.now();
  for (let i = 0; i < queries.length; i += chunk) {
    const part = await ctx.runQueries(queries.slice(i, i + chunk));
    records.push(...part.queries);
    const done = Math.min(i + chunk, queries.length);
    console.error(
      `${label}: ${done}/${queries.length} queries (${((performance.now() - started) / 1000).toFixed(0)} s)`,
    );
  }
  return records;
}

/** `--clicks`: mine sessions, re-run the clicked queries, score the engine. */
async function runClicksMode(opts: Options, ctx: EvalContext): Promise<number> {
  const sessionsDir = path.resolve(opts.clicks as string);
  if (!fs.existsSync(sessionsDir) || !fs.statSync(sessionsDir).isDirectory()) {
    usage(`--clicks ${sessionsDir} is not a directory`);
  }
  const until = opts.sessionUntil === null ? null : new Date(opts.sessionUntil);
  console.error(
    `mining clicks from ${sessionsDir} (${opts.clicksDirectOnly ? "native calls only" : "native and codemode calls"}, window ${opts.clicksWindow}${until ? `, sessions modified on or before ${until.toISOString()}` : ""})`,
  );
  const mined: ClickMiningResult = await mineClicks({
    sessionsDir,
    vaultFiles: vaultFileList(ctx.napkin),
    directOnly: opts.clicksDirectOnly,
    returnedOnly: opts.clicksReturnedOnly,
    maxCalls: opts.clicksWindow,
    sessionUntil: until,
  });
  const { stats } = mined;
  console.error(
    `mined ${stats.sessionFiles} session file(s), ${stats.scannedLines} lines: ${stats.searches} searches, ${stats.reads} reads in a click window, ${stats.clicks} clicks over ${stats.queriesWithClicks} queries${stats.unresolvedReads > 0 ? `, ${stats.unresolvedReads} reads outside the vault` : ""}${stats.unparsedCalls > 0 ? `, ${stats.unparsedCalls} unparsed calls` : ""}`,
  );
  if (mined.clicks.length === 0) {
    console.error(
      "error: no clicks to score (wrong --clicks dir, or too narrow a window)",
    );
    return EXIT_DIFFERENT;
  }

  const queries = mined.clicks.map((entry) => entry.query);
  console.error(
    `scoring ${queries.length} clicked queries, limit ${ctx.limit}, depth ${CLICK_DEPTH}${ctx.folder ? `, folder ${ctx.folder}` : ""}`,
  );
  const records = await runInChunks(ctx, queries, "clicks");
  const latency = summariseLatency(records);
  // Fixed depth, like the labels: MRR@30 / R@30 read rank 30 whatever
  // --limit the run happened to use (main clamps the search limit up to it).
  const summary = scoreClicks(mined.clicks, rankedLists(records), CLICK_DEPTH);
  console.log(formatClickSummary(summary));
  console.log(
    `clicks: MRR@30 ${summary.mrrAt30.toFixed(4)}, R@10 ${summary.recallAt10.toFixed(4)}, R@30 ${summary.recallAt30.toFixed(4)} (${summary.queries} queries, ${summary.clicks} clicks; p50 ${latency.p50Ms.toFixed(0)} ms)`,
  );
  const worst = worstClickQueries(summary, 10);
  console.log("");
  console.log("worst 10 by MRR@30:");
  for (const entry of worst) {
    console.log(
      `  ${entry.mrrAt30.toFixed(2)}  ${entry.query}  -> ${entry.files.join(", ")}`,
    );
  }
  if (opts.report) {
    fs.mkdirSync(path.dirname(path.resolve(opts.report)), { recursive: true });
    fs.writeFileSync(
      opts.report,
      `${formatClickSummary(summary)}\n\n## Worst 10 by MRR@30\n\n${worst
        .map(
          (entry) =>
            `- ${entry.mrrAt30.toFixed(2)} ${entry.query} -> ${entry.files.join(", ")}`,
        )
        .join("\n")}\n`,
    );
    console.log(`click report written to ${opts.report}`);
  }
  if (opts.json) {
    writeJson(opts.json, {
      mode: "clicks",
      sessionsDir,
      sessionsUntil: until?.toISOString() ?? null,
      directOnly: opts.clicksDirectOnly,
      returnedOnly: opts.clicksReturnedOnly,
      window: opts.clicksWindow,
      napkin: { version: readPackageVersion(), ...readGitState() },
      vault: vaultFingerprint(ctx.napkin),
      options: { limit: ctx.limit, folder: ctx.folder, depth: CLICK_DEPTH },
      mining: stats,
      metrics: {
        queries: summary.queries,
        clicks: summary.clicks,
        mrrAt30: summary.mrrAt30,
        recallAt10: summary.recallAt10,
        recallAt30: summary.recallAt30,
        missed: summary.missed,
      },
      queries: summary.perQuery,
    });
    console.log(`click JSON written to ${opts.json}`);
  }
  return 0;
}

/** `--share`: the largest single-file share of top-10 lists. */
async function runShareMode(opts: Options, ctx: EvalContext): Promise<number> {
  const queries = readQueries(opts.queries as string);
  if (queries.length === 0) usage("query file is empty");
  console.error(
    `top-10 share over ${queries.length} queries, limit ${ctx.limit}${ctx.folder ? `, folder ${ctx.folder}` : ""}`,
  );
  const records = await runInChunks(ctx, queries, "share");
  const latency = summariseLatency(records);
  const summary = topShare(
    records.map((record) => record.results.map((hit) => hit.file)),
    10,
  );
  console.log(formatShareReport(summary));
  console.log(
    `p50 ${latency.p50Ms.toFixed(0)} ms, p95 ${latency.p95Ms.toFixed(0)} ms`,
  );
  if (opts.json) {
    writeJson(opts.json, {
      mode: "share",
      napkin: { version: readPackageVersion(), ...readGitState() },
      vault: vaultFingerprint(ctx.napkin),
      options: { limit: ctx.limit, folder: ctx.folder, topK: summary.topK },
      queries: summary.queries,
      max: summary.max,
      files: summary.files,
    });
    console.log(`share JSON written to ${opts.json}`);
  }
  return 0;
}

/** `--rss`: sequential searches in one process, sampled after each one. */
async function runRssMode(opts: Options, ctx: EvalContext): Promise<number> {
  const queries = readQueries(opts.queries as string);
  if (queries.length === 0) usage("query file is empty");
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc === undefined)
    usage("--rss needs --expose-gc (the CLI re-executes itself)");
  const requested = opts.rss as number;
  const n = Math.min(requested, queries.length);
  if (n < requested) {
    console.error(
      `--rss ${requested} capped at the ${queries.length} queries in ${opts.queries} (${n} searches will run)`,
    );
  }
  console.error(
    `rss probe: ${n} sequential searches, limit ${ctx.limit}, freshness ${opts.freshness ?? "config"} (the index is reused, not dropped)`,
  );
  // The async path's whole claim is that the loop keeps turning, so the probe
  // reports its longest block next to the memory (#148, P2). A sync run is one
  // block by construction: its longest search IS the block, and the histogram
  // would report nothing (see recordRun).
  const loopDelay = opts.async ? startLoopDelay() : undefined;
  const result = await runRssProbe({
    queries,
    n,
    loopDelay:
      loopDelay === undefined
        ? undefined
        : { settle: loopDelay[0], read: loopDelay[1] },
    // Default options, snippets included: the probe measures what a consumer
    // pays for a search, and #96's "today" RSS was taken that way (the SDK
    // builds snippets unless told otherwise). Every other mode passes
    // `snippets: false` because snippets cannot change a ranking.
    search: async (query) => {
      const started = performance.now();
      const options = { limit: ctx.limit, path: ctx.folder ?? undefined };
      const results = opts.async
        ? await ctx.napkin.searchAsync(query, options)
        : ctx.napkin.search(query, options);
      return {
        results: results.length,
        ms: performance.now() - started,
      };
    },
    forceGc: gc,
  });
  console.log(formatRssSummary(result));
  if (opts.json) {
    writeJson(opts.json, {
      mode: "rss",
      napkin: { version: readPackageVersion(), ...readGitState() },
      vault: vaultFingerprint(ctx.napkin),
      options: {
        limit: ctx.limit,
        folder: ctx.folder,
        freshnessMs: opts.freshness,
        searches: n,
      },
      summary: result.summary,
      samples: result.samples,
    });
    console.log(`rss JSON written to ${opts.json}`);
  }
  return 0;
}

/** `--beir`: convert a downloaded BEIR dataset and score it. */
function runBeirMode(opts: Options): number {
  const datasetDir = path.resolve(opts.beir as string);
  const vaultDir = path.resolve(opts.beirVault as string);
  const conversion = convertBeir(datasetDir, vaultDir);
  console.error(
    `converted ${conversion.documents} ${conversion.dataset} document(s) into ${vaultDir}`,
  );
  // convertBeir just wrote the marker, so the vault it made is the one to
  // score. Resolve it through requireVaultAt rather than handing the path to
  // `new Napkin`: findVault walks up and falls back to the global config, so
  // a conversion that stopped writing .napkin/ would silently score the
  // developer's own vault (#152).
  const vault = requireVaultAt(vaultDir);
  const napkin = new Napkin(vault.configPath);
  const { report, rows } = evaluateBeir(
    vaultDir,
    datasetDir,
    (query, limit) =>
      napkin.search(query, { limit, snippets: false }).map((hit) => hit.file),
    100,
  );
  const rounded = roundReport(report);
  console.log(formatBeirReport(rounded));
  if (opts.json) {
    writeJson(opts.json, {
      mode: "beir",
      napkin: { version: readPackageVersion(), ...readGitState() },
      conversion,
      report: rounded,
      queries: rows,
    });
    console.log(`beir JSON written to ${opts.json}`);
  }
  return 0;
}

/** Re-run this process with --expose-gc so the probe can force a collection. */
function ensureForcedGc(): never {
  if (process.env.NAPKIN_EVAL_GC_REEXEC === "1") {
    usage("--rss needs node --expose-gc");
  }
  const result = spawnSync(
    process.execPath,
    ["--expose-gc", ...process.execArgv, ...process.argv.slice(1)],
    {
      stdio: "inherit",
      env: { ...process.env, NAPKIN_EVAL_GC_REEXEC: "1" },
    },
  );
  process.exit(result.status ?? EXIT_USAGE);
}

/** Warn (or, with --strict-vault, fail) when the vault moved or changed. */
function checkVaultUnchanged(
  recorded: VaultFingerprint,
  current: VaultFingerprint,
  strict: boolean,
): void {
  const warnings: string[] = [];
  if (recorded.digest !== current.digest) {
    warnings.push(
      `vault changed since the baseline: ${recorded.fileCount} -> ${current.fileCount} files (${recorded.digest.slice(0, 19)}… -> ${current.digest.slice(0, 19)}…)`,
    );
  }
  if (
    path.resolve(recorded.contentPath) !== path.resolve(current.contentPath)
  ) {
    warnings.push(
      `vault path differs: ${recorded.contentPath} -> ${current.contentPath}`,
    );
  }
  for (const warning of warnings) console.error(`warning: ${warning}`);
  if (warnings.length > 0 && strict) {
    console.error("error: --strict-vault and the vault fingerprint differs");
    process.exit(EXIT_USAGE);
  }
}

/** A loop delay is only reported when the run measured one. */
function formatLoopDelay(latency: LatencySummary): string {
  return latency.maxLoopDelayMs === undefined
    ? "not measured"
    : `${latency.maxLoopDelayMs} ms`;
}

function aggregateRow(name: string, agg: MetricAggregate): string {
  return `| ${name} | ${agg.mean.toFixed(4)} | ${agg.median.toFixed(4)} | ${agg.p10.toFixed(4)} |`;
}

function rankingBlock(
  baseline: QueryRecord[],
  candidate: QueryRecord[],
  k: number,
  rboP: number,
): string {
  const summary = summariseRanking(
    compareRanking(baseline, candidate, { k, rboP }),
  );
  const lines = [
    "| metric | mean | median | p10 |",
    "| --- | ---: | ---: | ---: |",
    aggregateRow("recall", summary.recall),
    aggregateRow(`recall@${k}`, summary.recallAt10),
    aggregateRow(`jaccard@${k}`, summary.jaccardAt10),
    aggregateRow("rbo", summary.rbo),
  ];
  if (summary.kendallTau)
    lines.push(aggregateRow("kendall tau", summary.kendallTau));
  return lines.join("\n");
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  // BEIR needs no vault until it has converted one, and its result is the
  // whole mode: nothing below applies.
  if (opts.beir !== null) return runBeirMode(opts);
  // The probe's forced-GC sample is the point of the mode, so take the cost
  // of re-executing once rather than reporting a heap nobody collected.
  if (opts.rss !== null && !hasForcedGc()) ensureForcedGc();
  // Resolve --vault through requireVaultAt BEFORE anything opens a vault: it
  // refuses a path with no marker, where `new Napkin(opts.vault)` would walk
  // up and fall back to the developer's global vault — the run that built a
  // generation into a real vault's cache (#152). `allowInside` keeps the
  // documented contract: the vault directory, or a path inside one.
  const vault = requireVaultAt(opts.vault, { allowInside: true });
  // configPath is the marker directory: findVault resolves it to the vault
  // just verified, with no walk that could miss it.
  const napkin = new Napkin(
    vault.configPath,
    opts.freshness === null ? undefined : { searchFreshnessMs: opts.freshness },
  );

  const config = napkin.config() as { search?: { limit?: number } };
  let limit =
    opts.limit ?? Math.max(config.search?.limit ?? MIN_LIMIT, MIN_LIMIT);
  // Clicks are scored at CLICK_DEPTH (30): a shorter list cannot show a
  // rank 11-30 click, and a longer one must not credit ranks past 30 to
  // R@30, so a --limit below the depth is clamped up for this mode only.
  if (opts.clicks !== null) {
    if (limit < CLICK_DEPTH) {
      console.error(
        `--limit ${limit} raised to ${CLICK_DEPTH}: clicks are scored at @${CLICK_DEPTH}`,
      );
    }
    limit = Math.max(limit, CLICK_DEPTH);
  }
  let folder = opts.folder;

  // Read at call time, not now: compare mode takes limit/folder from the
  // baseline after this point.
  const searchOptions = () => ({
    limit,
    path: folder ?? undefined,
    snippets: false,
  });
  const search = (query: string) =>
    napkin
      .search(query, searchOptions())
      .map((hit) => ({ file: hit.file, score: hit.score }));
  const searchAsync = async (query: string) =>
    (await napkin.searchAsync(query, searchOptions())).map((hit) => ({
      file: hit.file,
      score: hit.score,
    }));
  const runQueries = async (queries: string[]) =>
    opts.async
      ? recordRunAsync(searchAsync, queries)
      : recordRun(search, queries);

  // Both modes must start from the same index state: a cold build here, a
  // loaded cache there, can order score ties differently (see harness.ts).
  // A recorded --candidate needs no index at all: nothing searches, and the
  // RSS probe measures steady state, so neither drops the cache.
  const needsIndex =
    !(opts.mode === "judge" && opts.candidate !== null) && opts.rss === null;
  if (!opts.reuseCache && needsIndex) {
    const dropped = dropSearchCache(napkin);
    console.error(
      dropped
        ? "search cache: dropped (cold index build)"
        : "search cache: absent (cold index build)",
    );
  }

  if (opts.clicks !== null || opts.share || opts.rss !== null) {
    const ctx: EvalContext = { napkin, limit, folder, runQueries };
    if (opts.clicks !== null) return runClicksMode(opts, ctx);
    if (opts.share) return runShareMode(opts, ctx);
    return runRssMode(opts, ctx);
  }

  if (opts.record) {
    const allQueries = readQueries(opts.queries as string);
    if (allQueries.length === 0) usage("query file is empty");
    const queries =
      opts.sample === null
        ? allQueries
        : sampleQueries(allQueries, opts.sample, opts.seed);

    console.error(
      `recording ${queries.length}/${allQueries.length} queries, limit ${limit}${folder ? `, folder ${folder}` : ""}${opts.async ? " via searchAsync" : ""}`,
    );
    const { queries: records, latency } = await runQueries(queries);
    const baseline: Baseline = {
      schema: BASELINE_SCHEMA,
      createdAt: new Date().toISOString(),
      napkin: { version: readPackageVersion(), ...readGitState() },
      vault: vaultFingerprint(napkin),
      options: { limit, folder, snippets: false },
      latency,
      peakRssMb: peakRssMb(),
      queries: records,
    };
    writeJson(opts.record, baseline);

    const hits = records.filter((r) => r.results.length > 0).length;
    console.log(
      `recorded ${records.length} queries (${hits} with hits) to ${opts.record}`,
    );
    console.log(
      `latency: cold ${latency.coldMs.toFixed(0)} ms, p50 ${latency.p50Ms.toFixed(0)} ms, p95 ${latency.p95Ms.toFixed(0)} ms, total ${(latency.totalMs / 1000).toFixed(1)} s; longest event-loop block ${formatLoopDelay(latency)}; peak RSS ${baseline.peakRssMb.toFixed(1)} MB`,
    );
    console.log(
      `vault: ${baseline.vault.fileCount} note(s), ${baseline.vault.digest}`,
    );
    return 0;
  }

  const baseline = loadBaseline(opts.compare as string);
  if (opts.queries) {
    const provided = readQueries(opts.queries);
    const recorded = baseline.queries.map((r) => r.query);
    const same =
      provided.length === recorded.length &&
      provided.every((query, i) => query === recorded[i]);
    if (!same) {
      usage(
        "--queries differs from the baseline's query list; compare runs the recorded list",
      );
    }
  }
  // Options are part of the measurement: a different limit or folder is a
  // different experiment, not a comparison.
  if (opts.limit !== null && opts.limit !== baseline.options.limit) {
    usage(
      `--limit ${opts.limit} does not match the baseline's ${baseline.options.limit}`,
    );
  }
  if (opts.folder !== null && opts.folder !== baseline.options.folder) {
    usage(
      `--folder ${opts.folder} does not match the baseline's ${String(baseline.options.folder)}`,
    );
  }
  limit = baseline.options.limit;
  folder = baseline.options.folder;

  const currentVault = vaultFingerprint(napkin);
  checkVaultUnchanged(baseline.vault, currentVault, opts.strictVault);

  const queries = baseline.queries.map((r) => r.query);
  console.error(
    `comparing ${queries.length} queries, limit ${limit}${folder ? `, folder ${folder}` : ""}, mode ${opts.mode}${opts.async ? ", via searchAsync" : ""}`,
  );

  if (opts.mode === "judge") {
    let candidateRecords: QueryRecord[];
    if (opts.candidate) {
      const cand = loadBaseline(opts.candidate);
      const candQueries = cand.queries.map((r) => r.query);
      if (
        candQueries.length !== queries.length ||
        candQueries.some((query, i) => query !== queries[i])
      ) {
        usage("--candidate query list differs from the baseline's");
      }
      if (cand.vault.digest !== baseline.vault.digest) {
        console.error(
          "warning: candidate recording's vault fingerprint differs from the baseline's",
        );
      }
      checkVaultUnchanged(cand.vault, currentVault, opts.strictVault);
      candidateRecords = cand.queries;
      console.error(`candidate: recording ${opts.candidate}`);
    } else {
      const run = await runQueries(queries);
      candidateRecords = run.queries;
      console.error(
        `candidate: live run, p50 ${run.latency.p50Ms.toFixed(0)} ms, p95 ${run.latency.p95Ms.toFixed(0)} ms, longest event-loop block ${formatLoopDelay(run.latency)}`,
      );
    }

    console.error(
      `judging with ${opts.judgeModel}, k=${opts.topK}, concurrency ${opts.judgeConcurrency}`,
    );
    const {
      judged,
      identicalCount,
      usage: judgeUsage,
    } = await runJudge(baseline.queries, candidateRecords, {
      judgeCmd: opts.judgeCmd,
      model: opts.judgeModel as string,
      concurrency: opts.judgeConcurrency,
      timeoutMs: opts.judgeTimeoutMs,
      cacheDir: opts.judgeCache,
      k: opts.topK,
      vaultRoot: napkin.vault.contentPath,
      onProgress: (done, total) => {
        if (done === total || done % 10 === 0) {
          console.error(`judged ${done}/${total}`);
        }
      },
    });
    const exactLosses = exactTitleLosses(
      baseline.queries,
      candidateRecords,
      opts.topK,
    );
    const summary = summariseJudge(
      baseline.queries.length,
      identicalCount,
      judged,
      exactLosses,
      opts.seed,
    );
    const report = formatJudgeMarkdown(summary, judged, {
      model: opts.judgeModel as string,
      k: opts.topK,
      usage: judgeUsage,
      rankingBlock: rankingBlock(
        baseline.queries,
        candidateRecords,
        opts.topK,
        opts.rboP,
      ),
    });
    if (opts.report) {
      fs.mkdirSync(path.dirname(path.resolve(opts.report)), {
        recursive: true,
      });
      fs.writeFileSync(opts.report, report);
      console.log(`judge report written to ${opts.report}`);
    } else {
      console.log(report);
    }
    if (opts.judgeJson) {
      writeJson(
        opts.judgeJson,
        judgeJsonReport(summary, judged, judgeUsage, {
          model: opts.judgeModel as string,
          k: opts.topK,
        }),
      );
      console.log(`judge JSON written to ${opts.judgeJson}`);
    }
    console.log(
      `judge: ${summary.wins}W/${summary.ties}T/${summary.losses}L (${summary.errors} errors), net ${summary.netWinRate.toFixed(4)}, CI [${summary.ci95[0].toFixed(4)}, ${summary.ci95[1].toFixed(4)}], p=${summary.signTestP.toFixed(4)} -> ${summary.pass ? "PASS" : "FAIL"}`,
    );
    return summary.pass ? 0 : EXIT_DIFFERENT;
  }

  const { queries: records, latency } = await runQueries(queries);

  if (opts.mode === "identity") {
    const diffs = compareIdentity(baseline.queries, records, opts.epsilon);
    console.log(
      formatIdentityReport(diffs, {
        queryCount: baseline.queries.length,
        epsilon: opts.epsilon,
        maxDiffs: opts.maxDiffs,
      }),
    );
    console.log(
      `latency: baseline p50 ${baseline.latency.p50Ms.toFixed(0)} ms / p95 ${baseline.latency.p95Ms.toFixed(0)} ms / longest block ${formatLoopDelay(baseline.latency)}, candidate p50 ${latency.p50Ms.toFixed(0)} ms / p95 ${latency.p95Ms.toFixed(0)} ms / longest block ${formatLoopDelay(latency)}; peak RSS ${baseline.peakRssMb.toFixed(1)} -> ${peakRssMb().toFixed(1)} MB`,
    );
    return diffs.length > 0 ? EXIT_DIFFERENT : 0;
  }

  const perQuery = compareRanking(baseline.queries, records, {
    k: opts.topK,
    rboP: opts.rboP,
  });
  const summary = summariseRanking(perQuery);
  const worst = worstQueries(perQuery);
  const report = formatRankingMarkdown(perQuery, summary, {
    baseline,
    candidate: { latency, peakRssMb: peakRssMb() },
    worst,
    k: opts.topK,
    rboP: opts.rboP,
  });
  if (opts.report) {
    fs.mkdirSync(path.dirname(path.resolve(opts.report)), { recursive: true });
    fs.writeFileSync(opts.report, report);
    console.log(
      `ranking report written to ${opts.report} (${perQuery.length} queries)`,
    );
  } else {
    console.log(report);
  }
  console.log(
    `recall ${summary.recall.mean.toFixed(4)} (median ${summary.recall.median.toFixed(4)}), recall@${opts.topK} ${summary.recallAt10.mean.toFixed(4)}, rbo ${summary.rbo.mean.toFixed(4)}`,
  );
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(`error: ${(error as Error).message}`);
    process.exit(EXIT_USAGE);
  });
