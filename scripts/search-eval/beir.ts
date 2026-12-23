/**
 * BEIR conversion and retrieval scoring for the search eval harness (#141).
 *
 * BEIR (Thakur et al., NeurIPS 2021, arXiv:2104.08663) is the external
 * yardstick for the #96 work: SciFact and NFCorpus are small enough to run
 * in one `workflow_dispatch` job, and published BM25 numbers give a band for
 * "is this ranking plausible" that a private vault cannot.
 *
 * ## Conversion
 *
 * One note per corpus document, `<slug(title)>--<sanitiseDocId(id)>.md`, body
 * `# <title>\n\n<text>`. The basename carries the title so the title signal
 * (basename BM25 today, the FTS5 `title` column after step 2) sees what
 * BEIR's `title` field indexes, and the body carries the abstract. Note-level
 * links, tags and mtimes are absent, so the backlink and recency terms are
 * zero/noise — these runs measure the content ranking, which is the point.
 *
 * ## Metrics (trec_eval conventions)
 *
 *  - nDCG@10: linear gain, `log2(rank + 1)` discount, ideal ranking from the
 *    qrels. Graded qrels use the label; binary ones use 1 for any positive
 *    label (NFCorpus is graded, SciFact is binary).
 *  - recall@100: share of the query's relevant documents inside the top 100.
 *  - MRR@10: reciprocal rank of the first relevant document inside the top
 *    10, else 0.
 *  - empty results: queries whose search returned nothing at all. They score
 *    zero everywhere, and for a substring matcher they are the tell (NFCorpus
 *    "mice" vs "mouse"): recording the count keeps a ranking change from
 *    hiding a whole query class behind an average.
 *
 * Data is downloaded by the workflow at run time (CC-BY-SA-4.0 mirrors, ~5 MB
 * for both datasets) and never vendored: see
 * `.github/workflows/search-eval-beir.yml`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { percentile } from "./metrics.js";

export interface BeirDocument {
  _id: string;
  title?: string;
  text?: string;
}

export interface BeirQuery {
  _id: string;
  text?: string;
}

export interface BeirQrels {
  /** queryId -> docId -> relevance label. */
  qrels: Map<string, Map<string, number>>;
  split: string;
  /** True when any label is above 1 (NFCorpus); binary qrels otherwise. */
  graded: boolean;
}

export interface BeirConversion {
  dataset: string;
  vaultDir: string;
  documents: number;
  queries: number;
}

export interface BeirReport {
  dataset: string;
  split: string;
  graded: boolean;
  documents: number;
  queries: number;
  metrics: {
    ndcgAt10: number;
    recallAt100: number;
    mrrAt10: number;
  };
  emptyResults: number;
  latencyMs: { p50: number; p95: number; max: number };
}

const MARKER = "beir.json";

/**
 * The BEIR datasets this converter accepts, by directory name.
 *
 * The name is not decoration: `.github/workflows/search-eval-beir.yml` builds
 * a download URL and a vault path out of it, so an unvalidated name is a
 * path-injection channel. Only the official single-archive datasets that the
 * mirror serves as `<name>.zip` are listed; the workflow pins a sha256 per
 * name it downloads, so adding one here also means pinning its archive.
 */
export const BEIR_DATASETS = [
  "arguana",
  "bioasq",
  "climate-fever",
  "dbpedia-entity",
  "fever",
  "fiqa",
  "hotpotqa",
  "nfcorpus",
  "nq",
  "quora",
  "robust04",
  "scidocs",
  "scifact",
  "signal1m",
  "trec-covid",
  "trec-news",
  "webis-touche2020",
] as const;

export function isBeirDatasetName(name: string): boolean {
  return (BEIR_DATASETS as readonly string[]).includes(name);
}

/**
 * The dataset name of a directory, which must be one of `BEIR_DATASETS`.
 *
 * The converter writes notes into a vault chosen by the caller, so the name
 * only has to be trustworthy where it is also used to build a URL or a path;
 * refusing anything else here keeps a mistyped or hostile directory name
 * from becoming a report line people read as a benchmark.
 */
export function beirDatasetName(datasetDir: string): string {
  const name = path.basename(path.resolve(datasetDir));
  if (!isBeirDatasetName(name)) {
    throw new Error(
      `${datasetDir}: "${name}" is not a BEIR dataset name. Unzip the dataset into a directory named after it (${BEIR_DATASETS.slice(0, 5).join(", ")}, …).`,
    );
  }
  return name;
}

/**
 * Make a BEIR document id safe to use as a note name.
 *
 * Ids come from the dataset and end up inside `<slug(title)>--<id>.md`, so a
 * id with `/`, `\\`, `..` or a leading dot could climb out of the vault or
 * hide the note. Everything outside `[A-Za-z0-9._-]` is percent-encoded
 * instead (so `a/b` stays distinct from `a-b`), runs of dots collapse and
 * leading dots are dropped.
 */
export function sanitiseDocId(id: string, maxLength = 64): string {
  let out = "";
  for (const char of id) {
    if (/[A-Za-z0-9._-]/.test(char)) {
      out += char;
      continue;
    }
    try {
      out += encodeURIComponent(char);
    } catch {
      // A lone surrogate cannot be encoded; it cannot be a path either.
      out += "_";
    }
  }
  out = out.replace(/\.{2,}/g, ".").replace(/^\.+/, "");
  return out.length > 0 ? out.slice(0, maxLength) : "doc";
}

/** Parse a JSONL file, skipping blank lines. */
export function readJsonl<T>(file: string): T[] {
  const raw = fs.readFileSync(file, "utf-8");
  const out: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    out.push(JSON.parse(trimmed) as T);
  }
  return out;
}

/**
 * Load `qrels/{test,dev,train}.tsv`, the first that exists.
 *
 * The header names the columns (`query-id corpus-id score`); BEIR shuffled
 * them between dataset releases, so they are read by name rather than by
 * position.
 */
export function loadQrels(datasetDir: string): BeirQrels {
  const dir = path.join(datasetDir, "qrels");
  const file = ["test.tsv", "dev.tsv", "train.tsv"]
    .map((name) => path.join(dir, name))
    .find((candidate) => fs.existsSync(candidate));
  if (!file) throw new Error(`no qrels/*.tsv under ${dir}`);
  const lines = fs
    .readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const header = lines[0].split(/\t/);
  const column = (name: string): number => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`${file}: no "${name}" column`);
    return index;
  };
  const queryColumn = column("query-id");
  const docColumn = column("corpus-id");
  const scoreColumn = column("score");
  const qrels = new Map<string, Map<string, number>>();
  let graded = false;
  for (const line of lines.slice(1)) {
    const cells = line.split(/\t/);
    const queryId = cells[queryColumn];
    const docId = cells[docColumn];
    const label = Number(cells[scoreColumn]);
    if (!queryId || !docId || !Number.isFinite(label)) continue;
    if (label > 1) graded = true;
    if (!qrels.has(queryId)) qrels.set(queryId, new Map());
    qrels.get(queryId)?.set(docId, label);
  }
  return { qrels, split: path.basename(file, ".tsv"), graded };
}

/**
 * Byte-for-byte stable slug: lowercase, non-alphanumerics collapsed.
 *
 * `id` is expected to have gone through `sanitiseDocId`; `convertBeir` does
 * that, so a caller building a name by hand is the only way to get here with
 * an unsafe one.
 */
export function slug(text: string, id: string, maxLength = 80): string {
  const base = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength);
  return `${base.length > 0 ? base : "untitled"}--${id}`;
}

/**
 * Convert a BEIR dataset directory into a napkin vault.
 *
 * Refuses to overwrite a directory that is neither empty nor a previous BEIR
 * vault (the converter writes `.napkin/beir.json`), because the conversion
 * starts by deleting its target.
 */
export function convertBeir(
  datasetDir: string,
  vaultDir: string,
): BeirConversion {
  // The name is checked before anything is written, because it is also what
  // the workflow turns into a URL: an unknown one is a typo or an attack, and
  // either way nothing should be created for it.
  const dataset = beirDatasetName(datasetDir);
  const corpusFile = path.join(datasetDir, "corpus.jsonl");
  const queriesFile = path.join(datasetDir, "queries.jsonl");
  if (!fs.existsSync(corpusFile)) {
    throw new Error(
      `${datasetDir} has no corpus.jsonl (unzip the dataset there)`,
    );
  }
  const configDir = path.join(vaultDir, ".napkin");
  const marker = path.join(configDir, MARKER);
  if (fs.existsSync(vaultDir)) {
    const entries = fs.readdirSync(vaultDir);
    if (entries.length > 0 && !fs.existsSync(marker)) {
      throw new Error(
        `refusing to overwrite ${vaultDir}: not empty and not a BEIR vault (no .napkin/${MARKER}). Pass a fresh directory.`,
      );
    }
  }
  fs.rmSync(vaultDir, { recursive: true, force: true });
  fs.mkdirSync(configDir, { recursive: true });

  const corpus = readJsonl<BeirDocument>(corpusFile);
  const queries = fs.existsSync(queriesFile)
    ? readJsonl<BeirQuery>(queriesFile)
    : [];
  const root = path.resolve(vaultDir);
  const map: Record<string, string> = {};
  for (const doc of corpus) {
    const title = doc.title ?? "";
    const text = doc.text ?? "";
    const file = slug(title, sanitiseDocId(doc._id));
    // One flat directory: a nested path would make the folder segment of the
    // FTS5 index (step 2) depend on the dataset's id numbering. The id is
    // sanitised and the resolved path re-checked, so no id can write outside.
    const target = path.resolve(root, `${file}.md`);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error(
        `refusing to write document "${doc._id}" outside ${root}: ${target}`,
      );
    }
    fs.writeFileSync(
      target,
      `# ${title.length > 0 ? title : doc._id}\n\n${text}\n`,
    );
    map[doc._id] = file;
  }
  fs.writeFileSync(path.join(vaultDir, "docid-map.json"), JSON.stringify(map));
  fs.writeFileSync(
    path.join(vaultDir, "queries.txt"),
    `${queries
      .map((query) => (query.text ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n")}\n`,
  );
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    // `vault.root: ".."` is the sibling layout: content sits next to
    // `.napkin/`, which is what the converter writes.
    `${JSON.stringify(
      { search: { limit: 100, contextLines: 0 }, vault: { root: ".." } },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(
    marker,
    `${JSON.stringify({ dataset, documents: corpus.length, queries: queries.length }, null, 2)}\n`,
  );
  return {
    dataset,
    vaultDir,
    documents: corpus.length,
    queries: queries.length,
  };
}

const gain = (label: number, graded: boolean): number =>
  graded ? label : label > 0 ? 1 : 0;

/** nDCG@k with linear gain and `log2(rank + 1)` discount. */
export function ndcgAtK(
  ranked: string[],
  judged: Map<string, number>,
  k: number,
  graded: boolean,
): number {
  let dcg = 0;
  for (let i = 0; i < Math.min(k, ranked.length); i++) {
    dcg += gain(judged.get(ranked[i]) ?? 0, graded) / Math.log2(i + 2);
  }
  const ideal = [...judged.values()]
    .map((label) => gain(label, graded))
    .sort((a, b) => b - a)
    .slice(0, k);
  let idcg = 0;
  for (let i = 0; i < ideal.length; i++) {
    idcg += ideal[i] / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

/** Share of the judged-relevant documents inside the top k. */
export function recallAtK(
  ranked: string[],
  judged: Map<string, number>,
  k: number,
): number {
  const relevant = [...judged.entries()]
    .filter(([, label]) => label > 0)
    .map(([docId]) => docId);
  if (relevant.length === 0) return 0;
  const top = new Set(ranked.slice(0, k));
  let found = 0;
  for (const docId of relevant) if (top.has(docId)) found++;
  return found / relevant.length;
}

/** Reciprocal rank of the first relevant document inside the top k. */
export function mrrAtK(
  ranked: string[],
  judged: Map<string, number>,
  k: number,
): number {
  for (let i = 0; i < Math.min(k, ranked.length); i++) {
    if ((judged.get(ranked[i]) ?? 0) > 0) return 1 / (i + 1);
  }
  return 0;
}

export type BeirSearchFn = (query: string, limit: number) => string[];

/**
 * Score one BEIR dataset against a built vault.
 *
 * The vault must have been produced by `convertBeir` (its `docid-map.json`
 * maps a document id to the note's basename); search results come back as
 * vault-relative paths with `.md`, which the map undoes.
 */
export function evaluateBeir(
  vaultDir: string,
  datasetDir: string,
  search: BeirSearchFn,
  limit = 100,
): { report: BeirReport; rows: BeirQueryRow[] } {
  const map = JSON.parse(
    fs.readFileSync(path.join(vaultDir, "docid-map.json"), "utf-8"),
  ) as Record<string, string>;
  const fileToId = new Map<string, string>();
  for (const [docId, file] of Object.entries(map)) {
    fileToId.set(`${file}.md`, docId);
    fileToId.set(file, docId);
  }
  const { qrels, split, graded } = loadQrels(datasetDir);
  const queries = readJsonl<BeirQuery>(path.join(datasetDir, "queries.jsonl"));
  const rows: BeirQueryRow[] = [];
  const latencies: number[] = [];
  let empty = 0;

  for (const query of queries) {
    const judged = qrels.get(query._id);
    if (!judged || judged.size === 0) continue;
    const text = (query.text ?? "").replace(/\s+/g, " ").trim();
    if (text.length === 0) continue;
    const started = performance.now();
    const results = search(text, limit);
    const ms = performance.now() - started;
    latencies.push(ms);
    if (results.length === 0) empty++;
    const ids = results.map((file) => fileToId.get(file) ?? file);
    rows.push({
      queryId: query._id,
      results: results.length,
      ms: Math.round(ms * 100) / 100,
      ndcgAt10: ndcgAtK(ids, judged, 10, graded),
      recallAt100: recallAtK(ids, judged, 100),
      mrrAt10: mrrAtK(ids, judged, 10),
    });
  }

  const mean = (values: number[]): number =>
    values.length === 0
      ? 0
      : values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    rows,
    report: {
      dataset: path.basename(datasetDir),
      split,
      graded,
      documents: Object.keys(map).length,
      queries: rows.length,
      metrics: {
        ndcgAt10: mean(rows.map((row) => row.ndcgAt10)),
        recallAt100: mean(rows.map((row) => row.recallAt100)),
        mrrAt10: mean(rows.map((row) => row.mrrAt10)),
      },
      emptyResults: empty,
      latencyMs: {
        p50: Math.round(percentile(latencies, 50) * 100) / 100,
        p95: Math.round(percentile(latencies, 95) * 100) / 100,
        max: Math.round(Math.max(0, ...latencies) * 100) / 100,
      },
    },
  };
}

export interface BeirQueryRow {
  queryId: string;
  results: number;
  ms: number;
  ndcgAt10: number;
  recallAt100: number;
  mrrAt10: number;
}

/** Fixed-precision copy for reports and JSON artifacts. */
export function roundReport(report: BeirReport): BeirReport {
  const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;
  return {
    ...report,
    metrics: {
      ndcgAt10: round4(report.metrics.ndcgAt10),
      recallAt100: round4(report.metrics.recallAt100),
      mrrAt10: round4(report.metrics.mrrAt10),
    },
  };
}

export function formatBeirReport(report: BeirReport): string {
  return [
    `### ${report.dataset} (${report.split} split, ${report.graded ? "graded" : "binary"} qrels)`,
    "",
    `${report.documents} documents, ${report.queries} judged queries`,
    "",
    "| metric | value |",
    "| --- | ---: |",
    `| nDCG@10 | ${report.metrics.ndcgAt10.toFixed(4)} |`,
    `| R@100 | ${report.metrics.recallAt100.toFixed(4)} |`,
    `| MRR@10 | ${report.metrics.mrrAt10.toFixed(4)} |`,
    `| empty results | ${report.emptyResults} |`,
    `| latency p50 / p95 | ${report.latencyMs.p50.toFixed(1)} / ${report.latencyMs.p95.toFixed(1)} ms |`,
  ].join("\n");
}
