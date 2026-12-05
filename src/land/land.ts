import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getDailyPath } from "../core/daily.js";
import { loadConfig } from "../utils/config.js";
import {
  GitError,
  commitIdentity,
  commitTree,
  currentBranch,
  git,
  gitOrThrow,
  hashObject,
  hasRemote,
  headCommit,
  isAncestor,
  readBlobBySha,
  readTree,
  readTreeIntoIndex,
  resolveRepo,
  revListCount,
  revParse,
  statusEntries,
  updateIndex,
  writeTree,
  type CommitIdentity,
  type TreeEntry,
} from "../utils/git.js";
import {
  applyOps,
  parseOpsFile,
  type AppliedOp,
  type Conflict,
  type LandOp,
  type OpsFile,
} from "./ops.js";
import {
  planAutocommit,
  type AutocommitConflict,
  type CarriedFile,
  type SkippedFile,
} from "./plan.js";

/**
 * `napkin land` (r3 §9 Q2/Q7, #175).
 *
 * The vault integration of a distill run, as code: two commits built from
 * blobs with a per-run temporary index, a plain push as the compare-and-swap,
 * a replay on rejection, and a fast-forward of the main checkout. Nothing
 * here force-pushes, rewrites a file it did not change, or commits a stale
 * copy over a newer one.
 */

/** Where the vault lives inside the checkout. */
export interface LandPaths {
  /** Absolute path of the vault content root. */
  vaultRoot: string;
  /** Absolute path of the vault's .napkin/ config dir. */
  configPath: string;
  /** Absolute path of the checkout root. */
  repoRoot: string;
  /** The vault root inside the checkout, "" or "sub/" (slash-terminated). */
  prefix: string;
}

export interface LandOptions extends LandPaths {
  /** Absolute path of the ops file. */
  opsPath: string;
  /** Absolute path of the run's scratch directory. */
  scratchDir: string;
  run?: string;
  through?: string;
  summary?: string;
  label: string;
  origin: string;
  defaultBranch: string;
  skipRecentSeconds: number;
  /** Resolutions from a --continue: checkout path -> content. */
  overrides?: ReadonlyMap<string, Buffer>;
  maxAttempts?: number;
  now?: () => Date;
  /** Test seam: the wait between push attempts. */
  sleep?: (ms: number) => void;
  /** Test seam: runs after both commits are built, before the push. */
  beforePush?: (attempt: number) => void;
}

export interface CheckoutOutcome {
  state: "fast-forwarded" | "already-at-tip" | "skipped" | "behind";
  detail?: string;
}

export interface LandResult {
  status: "landed" | "nothing-to-land";
  /** Commit (b): the tip that landed (or the base when there was nothing). */
  sha: string;
  base: string;
  baseSource: string;
  commitA: string;
  carried: CarriedFile[];
  skipped: SkippedFile[];
  applied: AppliedOp[];
  checkout: CheckoutOutcome;
  attempts: number;
}

export interface LandStateConflict {
  kind: "ops" | "merge";
  path: string;
  reason: string;
  detail: string;
  opIndex?: number;
  hunks?: string;
}

export interface LandState {
  version: 1;
  phase: "conflict" | "landed";
  ops: string;
  scratch: string;
  run?: string;
  through?: string;
  summary?: string;
  label: string;
  origin: string;
  defaultBranch: string;
  skipRecentSeconds: number;
  attempt: number;
  base: string;
  conflicts: LandStateConflict[];
  at: string;
  landed?: string;
}

/** A conflict that hands the run back to the agent. Exit code 13. */
export class LandConflictError extends Error {
  readonly conflicts: LandStateConflict[];
  readonly state: LandState;

  constructor(state: LandState) {
    const paths = state.conflicts.map((conflict) => conflict.path).join(", ");
    super(`land is blocked by ${state.conflicts.length} conflict(s): ${paths}`);
    this.name = "LandConflictError";
    this.conflicts = state.conflicts;
    this.state = state;
  }
}

/** A land that cannot proceed for a reason that is not a conflict. */
export class LandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LandError";
  }
}

const LAND_DIR = "land";
const STATE_FILE = "state.json";
const CONFLICTS_DIR = "conflicts";
const MAX_ATTEMPTS = 5;

export function landDir(scratchDir: string): string {
  return path.join(scratchDir, LAND_DIR);
}

export function statePath(scratchDir: string): string {
  return path.join(landDir(scratchDir), STATE_FILE);
}

export function conflictsDir(scratchDir: string): string {
  return path.join(landDir(scratchDir), CONFLICTS_DIR);
}

/** Resolve the vault-in-checkout geometry from the vault root. */
export function landPaths(vaultRoot: string, configPath: string): LandPaths {
  const repo = resolveRepo(vaultRoot);
  const relative = path.relative(repo.root, vaultRoot);
  const prefix =
    relative === "" ? "" : `${relative.split(path.sep).join("/")}/`;
  return { vaultRoot, configPath, repoRoot: repo.root, prefix };
}

/**
 * The path of one conflict side. A git status path is repo-relative by
 * construction, but it still has to be refused rather than joined when it
 * climbs or is absolute: this is the one place land writes outside its own
 * state directory.
 */
function conflictSide(
  scratchDir: string,
  repoPath: string,
  suffix: string,
): string {
  const segments = repoPath.split(/[\\/]+/);
  if (
    repoPath.length === 0 ||
    repoPath.includes("\0") ||
    path.isAbsolute(repoPath) ||
    segments.includes("..")
  ) {
    throw new LandError(`${repoPath || "(empty)"} cannot name a conflict side`);
  }
  return path.join(conflictsDir(scratchDir), `${repoPath}.${suffix}`);
}

function writeConflictSides(
  scratchDir: string,
  conflict: AutocommitConflict,
): void {
  for (const side of ["base", "ours", "theirs", "hunks"] as const) {
    const file = conflictSide(scratchDir, conflict.path, side);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, conflict[side]);
  }
}

/** The next command a blocked run must run, copy-pasteable. */
export function continueCommand(state: LandState): string {
  const args = [
    "napkin land",
    "--ops",
    state.ops,
    "--run",
    state.run ?? "",
    "--scratch",
    state.scratch,
    "--continue",
  ];
  return args.filter((arg) => arg.length > 0).join(" ");
}

function toStateConflict(conflict: Conflict): LandStateConflict {
  return {
    kind: conflict.kind,
    path: conflict.path,
    reason: conflict.reason,
    detail: conflict.detail,
    opIndex: conflict.opIndex,
  };
}

function fromAutocommitConflict(
  conflict: AutocommitConflict,
): LandStateConflict {
  return {
    kind: "merge",
    path: conflict.path,
    reason: conflict.reason,
    detail: `both sides changed ${conflict.path}; write ${conflict.path}.resolved`,
    hunks: conflict.hunks,
  };
}

function writeState(state: LandState): void {
  const file = statePath(state.scratch);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temp, file);
}

export function readState(scratchDir: string): LandState | undefined {
  try {
    const raw = fs.readFileSync(statePath(scratchDir), "utf-8");
    const parsed = JSON.parse(raw) as LandState;
    return parsed.version === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function jitter(attempt: number): number {
  return 50 + Math.floor(Math.random() * 200) * attempt;
}

/** Retry one index write once when another git process holds index.lock. */
function retryOnIndexLock<T>(call: () => T, sleep: (ms: number) => void): T {
  try {
    return call();
  } catch (error) {
    if (error instanceof GitError && /index\.lock/i.test(error.stderr)) {
      sleep(100);
      return call();
    }
    throw error;
  }
}

function waitDefault(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The full sha of a fetched base, preferring the fetch we just made. */
export interface Base {
  sha: string;
  source: string;
  fetched: boolean;
  error?: string;
}

export function fetchBase(options: {
  repoRoot: string;
  origin: string;
  defaultBranch: string;
  fetch?: boolean;
}): Base {
  const { repoRoot, origin, defaultBranch } = options;
  const withRemote = hasRemote(repoRoot, origin);
  if (!withRemote) {
    const local = revParse(repoRoot, `refs/heads/${defaultBranch}`);
    if (local === undefined) {
      throw new LandError(
        `there is no "${origin}" remote and no local ${defaultBranch} branch to land onto`,
      );
    }
    return { sha: local, source: `local ${defaultBranch}`, fetched: false };
  }
  let error: string | undefined;
  if (options.fetch !== false) {
    const fetch = git(
      ["fetch", "--quiet", origin, `refs/heads/${defaultBranch}`],
      { cwd: repoRoot },
    );
    if (fetch.status === 0) {
      const sha = revParse(repoRoot, "FETCH_HEAD");
      if (sha !== undefined) {
        return {
          sha,
          source: `${origin}/${defaultBranch}`,
          fetched: true,
        };
      }
    } else {
      error = fetch.stderr.trim();
    }
  }
  const tracked = revParse(repoRoot, `refs/remotes/${origin}/${defaultBranch}`);
  if (tracked !== undefined) {
    return {
      sha: tracked,
      source: `${origin}/${defaultBranch} (last fetch)`,
      fetched: false,
      error,
    };
  }
  throw new LandError(
    `cannot resolve ${origin}/${defaultBranch}${error ? `: ${error}` : ""}`,
  );
}

/** True when the vault-relative path lives inside the vault. */
function insideVault(prefix: string, repoPath: string): boolean {
  return prefix === "" || repoPath.startsWith(prefix);
}

/** Build commit (a) from the base tree and the planned carried files. */
function buildCommitA(
  options: LandOptions,
  base: string,
  plan: { carried: CarriedFile[] },
  identity: CommitIdentity,
  indexDir: string,
): { commit: string; blobs: Map<string, string> } {
  if (plan.carried.length === 0) return { commit: base, blobs: new Map() };
  const indexPath = path.join(indexDir, "a");
  readTreeIntoIndex(options.repoRoot, indexPath, base);
  const blobs = new Map<string, string>();
  try {
    for (const file of plan.carried) {
      const sha = hashObject(options.repoRoot, file.content);
      blobs.set(file.path, sha);
      updateIndex(options.repoRoot, indexPath, file.mode, sha, file.path);
    }
    const tree = writeTree(options.repoRoot, indexPath);
    const message = autocommitMessage(plan.carried, options.label);
    const commit = commitTree(
      options.repoRoot,
      tree,
      [base],
      message,
      identity,
    );
    return { commit, blobs };
  } finally {
    fs.rmSync(indexPath, { force: true });
  }
}

export function autocommitMessage(
  carried: readonly CarriedFile[],
  label: string,
): string {
  const subject = `autocommit: ${carried.length} file${carried.length === 1 ? "" : "s"} written by session ${label}`;
  const lines = [subject, ""];
  lines.push(
    "Uncommitted changes in the main checkout, from any session; each path is",
  );
  lines.push("a 3-way merge against the checkout's HEAD, never a stale copy.");
  if (carried.length > 0) {
    lines.push("");
    for (const file of carried) lines.push(`- ${file.path}`);
  }
  return `${lines.join("\n")}\n`;
}

export function distillMessage(ops: OpsFile, options: LandOptions): string {
  const summary = options.summary ?? ops.summary ?? "landed note ops";
  const subject = `distill: ${summary.replace(/\s+/g, " ").trim()}`;
  const trailers: string[] = [];
  if (options.run !== undefined && options.run.length > 0) {
    trailers.push(`Distill-Run: ${options.run}`);
  }
  if (options.through !== undefined && options.through.length > 0) {
    trailers.push(`Distill-Through: ${options.through}`);
  }
  const lines = [subject];
  if (trailers.length > 0) lines.push("", ...trailers);
  return `${lines.join("\n")}\n`;
}

/** The vault-relative paths an op list touches, daily included. */
function opTargets(
  ops: readonly LandOp[],
  formatDaily: (date: Date) => string,
  today: Date,
): Set<string> {
  const targets = new Set<string>();
  for (const op of ops) {
    if (op.op === "daily") {
      const date =
        op.date === undefined ? today : new Date(`${op.date}T00:00:00`);
      targets.add(`${op.namespace}/${formatDaily(date)}`);
    } else {
      targets.add(op.path);
    }
  }
  return targets;
}

interface OpsBuild {
  commit: string;
  applied: AppliedOp[];
  conflicts: Conflict[];
  tree: Map<string, TreeEntry>;
}

/** Build commit (b): the ops applied to commit (a)'s tree. */
function buildCommitB(
  options: LandOptions,
  commitA: string,
  opsFile: OpsFile,
  identity: CommitIdentity,
  indexDir: string,
  config: { templateFolder: string; formatDaily: (date: Date) => string },
  today: Date,
): OpsBuild {
  const tree = readTree(options.repoRoot, commitA);
  const targets = opTargets(opsFile.ops, config.formatDaily, today);
  const base = new Map<string, string>();
  for (const target of targets) {
    const entry = tree.get(options.prefix + target);
    if (entry === undefined) continue;
    const content = readBlobBySha(options.repoRoot, entry.sha);
    if (content !== undefined) base.set(target, content.toString("utf-8"));
  }
  const templates = new Map<string, string>();
  const folder = `${options.prefix}${config.templateFolder}/`;
  for (const [repoPath, entry] of tree) {
    if (!repoPath.startsWith(folder)) continue;
    const content = readBlobBySha(options.repoRoot, entry.sha);
    if (content === undefined) continue;
    templates.set(
      repoPath.slice(options.prefix.length),
      content.toString("utf-8"),
    );
  }
  const dailyTemplate = templates.get(`${config.templateFolder}/Daily Note.md`);
  const applied = applyOps(base, opsFile.ops, {
    formatDaily: config.formatDaily,
    today,
    templateFolder: config.templateFolder,
    templates,
    dailyTemplate,
  });
  if (applied.conflicts.length > 0) {
    return {
      commit: commitA,
      applied: applied.applied,
      conflicts: applied.conflicts,
      tree,
    };
  }
  const changed: Array<{ path: string; content: string; mode: string }> = [];
  for (const [vaultPath, content] of applied.files) {
    if (base.get(vaultPath) === content) continue;
    const repoPath = options.prefix + vaultPath;
    const mode = tree.get(repoPath)?.mode ?? "100644";
    changed.push({ path: repoPath, content, mode });
  }
  if (changed.length === 0) {
    return { commit: commitA, applied: applied.applied, conflicts: [], tree };
  }
  const indexPath = path.join(indexDir, "b");
  readTreeIntoIndex(options.repoRoot, indexPath, commitA);
  try {
    for (const file of changed) {
      const sha = hashObject(options.repoRoot, Buffer.from(file.content));
      updateIndex(options.repoRoot, indexPath, file.mode, sha, file.path);
    }
    const treeSha = writeTree(options.repoRoot, indexPath);
    const commit = commitTree(
      options.repoRoot,
      treeSha,
      [commitA],
      distillMessage(opsFile, options),
      identity,
    );
    return { commit, applied: applied.applied, conflicts: [], tree };
  } finally {
    fs.rmSync(indexPath, { force: true });
  }
}

interface PushOutcome {
  ok: boolean;
  rejected: boolean;
  stderr: string;
}

/**
 * Plain push as the CAS. `--force` and `--force-with-lease` are never
 * passed. Without a remote the CAS is the local ref update: update-ref when
 * the default branch is not checked out, and the ancestor check inside the
 * checkout's own `merge --ff-only` when it is.
 */
function attemptLand(options: LandOptions, sha: string): PushOutcome {
  if (!hasRemote(options.repoRoot, options.origin)) {
    if (currentBranch(options.repoRoot) === options.defaultBranch) {
      const head = headCommit(options.repoRoot);
      if (head !== undefined && !isAncestor(options.repoRoot, head, sha)) {
        return {
          ok: false,
          rejected: true,
          stderr: `${options.defaultBranch} moved past ${head.slice(0, 12)}`,
        };
      }
      return { ok: true, rejected: false, stderr: "" };
    }
    const old = revParse(
      options.repoRoot,
      `refs/heads/${options.defaultBranch}`,
    );
    const update = git(
      ["update-ref", `refs/heads/${options.defaultBranch}`, sha, old ?? ""],
      { cwd: options.repoRoot },
    );
    if (update.status === 0) return { ok: true, rejected: false, stderr: "" };
    return { ok: false, rejected: true, stderr: update.stderr.trim() };
  }
  const result = git(
    [
      "push",
      "--quiet",
      options.origin,
      `${sha}:refs/heads/${options.defaultBranch}`,
    ],
    { cwd: options.repoRoot },
  );
  if (result.status === 0) return { ok: true, rejected: false, stderr: "" };
  const stderr = result.stderr.trim();
  const rejected =
    /\[rejected\]|non-fast-forward|fetch first|failed to update ref|stale info/i.test(
      stderr,
    );
  return { ok: false, rejected, stderr };
}

/** Write the conflict scratch and state, then hand the run back. */
function blockOnConflicts(
  options: LandOptions,
  attempt: number,
  base: string,
  conflicts: LandStateConflict[],
  autocommit: readonly AutocommitConflict[],
): never {
  for (const conflict of autocommit) {
    writeConflictSides(options.scratchDir, conflict);
  }
  const state: LandState = {
    version: 1,
    phase: "conflict",
    ops: options.opsPath,
    scratch: options.scratchDir,
    run: options.run,
    through: options.through,
    summary: options.summary,
    label: options.label,
    origin: options.origin,
    defaultBranch: options.defaultBranch,
    skipRecentSeconds: options.skipRecentSeconds,
    attempt,
    base,
    conflicts,
    at: new Date().toISOString(),
  };
  writeState(state);
  throw new LandConflictError(state);
}

/** Stage the carried paths and fast-forward the main checkout. */
export function syncCheckout(
  options: LandOptions,
  tip: string,
  carried: readonly CarriedFile[],
  blobs: ReadonlyMap<string, string>,
  sleep: (ms: number) => void,
): CheckoutOutcome {
  const branch = currentBranch(options.repoRoot);
  if (branch !== options.defaultBranch) {
    return {
      state: "skipped",
      detail: `the checkout is on ${branch ?? "a detached HEAD"}, not ${options.defaultBranch}`,
    };
  }
  const head = headCommit(options.repoRoot);
  if (head === tip) return { state: "already-at-tip" };
  if (head === undefined || !isAncestor(options.repoRoot, head, tip)) {
    return {
      state: "behind",
      detail: `${head?.slice(0, 12) ?? "HEAD"} is not an ancestor of ${tip.slice(0, 12)}`,
    };
  }
  // A 3-way merge can change a path beyond what the worktree holds; the
  // checkout can only take the ff when the file already carries the landed
  // bytes. This is the ff's own write, nothing else.
  for (const file of carried) {
    const absolute = path.join(options.repoRoot, file.path);
    let disk: Buffer | undefined;
    try {
      disk = fs.readFileSync(absolute);
    } catch {
      disk = undefined;
    }
    if (disk === undefined || !disk.equals(file.content)) {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, file.content);
    }
  }
  // index == worktree: the ff may then move those paths.
  for (const file of carried) {
    const sha =
      blobs.get(file.path) ?? hashObject(options.repoRoot, file.content);
    retryOnIndexLock(
      () =>
        gitOrThrow(
          [
            "update-index",
            "--add",
            "--cacheinfo",
            `${file.mode},${sha},${file.path}`,
          ],
          { cwd: options.repoRoot },
        ),
      sleep,
    );
  }
  let stderr = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const merge = git(["merge", "--ff-only", "--quiet", tip], {
      cwd: options.repoRoot,
    });
    if (merge.status === 0) return { state: "fast-forwarded" };
    stderr = merge.stderr.trim();
    if (!/index\.lock/i.test(stderr)) break;
    sleep(100);
  }
  // Undo the staging: the checkout goes back to what it held, never worse.
  if (carried.length > 0) {
    git(["reset", "--quiet", "--", ...carried.map((file) => file.path)], {
      cwd: options.repoRoot,
    });
  }
  return {
    state: "behind",
    detail:
      stderr.split("\n").find((line) => line.trim().length > 0) ??
      "merge declined",
  };
}

/** Land the ops. Throws LandConflictError (exit 13) or LandError. */
export function runLand(options: LandOptions): LandResult {
  const identity = commitIdentity(options.repoRoot);
  const sleep = options.sleep ?? waitDefault;
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
  const now = options.now ?? (() => new Date());
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-land-index-"));
  let raw: string;
  try {
    raw = fs.readFileSync(options.opsPath, "utf-8");
  } catch (error) {
    fs.rmSync(indexDir, { recursive: true, force: true });
    throw new LandError(
      `cannot read the ops file ${options.opsPath}: ${(error as Error).message}`,
    );
  }
  const parsed = parseOpsFile(raw);
  if (parsed.file === undefined) {
    fs.rmSync(indexDir, { recursive: true, force: true });
    throw new LandError(
      `the ops file is invalid:\n  ${parsed.errors.join("\n  ")}`,
    );
  }
  const opsFile = parsed.file;
  const config = loadConfig(options.configPath);
  const excludedRoots = [
    path.resolve(options.scratchDir),
    path.resolve(options.configPath),
  ];
  try {
    let lastPush: PushOutcome | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const base = fetchBase(options);
      const checkoutHead = headCommit(options.repoRoot) ?? base.sha;
      const plan = planAutocommit({
        root: options.repoRoot,
        baseTree: readTree(options.repoRoot, base.sha),
        excludedRoots,
        skipRecentSeconds: options.skipRecentSeconds,
        checkoutHead,
        overrides: options.overrides,
        now: now().getTime(),
      });
      if (plan.conflicts.length > 0) {
        blockOnConflicts(
          options,
          attempt,
          base.sha,
          plan.conflicts.map(fromAutocommitConflict),
          plan.conflicts,
        );
      }
      const a = buildCommitA(options, base.sha, plan, identity, indexDir);
      const b = buildCommitB(
        options,
        a.commit,
        opsFile,
        identity,
        indexDir,
        {
          templateFolder: config.templates.folder,
          formatDaily: (date) => getDailyPath(options.configPath, date),
        },
        now(),
      );
      if (b.conflicts.length > 0) {
        blockOnConflicts(
          options,
          attempt,
          base.sha,
          b.conflicts.map(toStateConflict),
          [],
        );
      }
      if (b.commit === base.sha) {
        return {
          status: "nothing-to-land",
          sha: base.sha,
          base: base.sha,
          baseSource: base.source,
          commitA: a.commit,
          carried: plan.carried,
          skipped: plan.skipped,
          applied: b.applied,
          checkout: { state: "already-at-tip", detail: "nothing to land" },
          attempts: attempt,
        };
      }
      options.beforePush?.(attempt);
      const push = attemptLand(options, b.commit);
      if (push.ok) {
        const headBefore = headCommit(options.repoRoot);
        const checkout = syncCheckout(
          options,
          b.commit,
          plan.carried,
          a.blobs,
          sleep,
        );
        if (
          !hasRemote(options.repoRoot, options.origin) &&
          revParse(options.repoRoot, `refs/heads/${options.defaultBranch}`) !==
            b.commit
        ) {
          // The local "push" is the checkout's own fast-forward. When the
          // branch did not move and nothing raced it, the checkout is the
          // blocker: report it, do not replay the same commits five times.
          if (
            checkout.state === "behind" &&
            headCommit(options.repoRoot) === headBefore
          ) {
            throw new LandError(
              `the checkout cannot fast-forward to ${b.commit.slice(0, 12)}: ${checkout.detail ?? "merge declined"}`,
            );
          }
          lastPush = {
            ok: false,
            rejected: true,
            stderr: checkout.detail ?? "the local branch moved",
          };
          if (attempt < maxAttempts) {
            sleep(jitter(attempt));
            continue;
          }
          throw new LandError(
            `land gave up after ${maxAttempts} attempts: ${lastPush.stderr}`,
          );
        }
        writeState({
          version: 1,
          phase: "landed",
          ops: options.opsPath,
          scratch: options.scratchDir,
          run: options.run,
          through: options.through,
          summary: options.summary,
          label: options.label,
          origin: options.origin,
          defaultBranch: options.defaultBranch,
          skipRecentSeconds: options.skipRecentSeconds,
          attempt,
          base: base.sha,
          conflicts: [],
          at: new Date().toISOString(),
          landed: b.commit,
        });
        return {
          status: "landed",
          sha: b.commit,
          base: base.sha,
          baseSource: base.source,
          commitA: a.commit,
          carried: plan.carried,
          skipped: plan.skipped,
          applied: b.applied,
          checkout,
          attempts: attempt,
        };
      }
      lastPush = push;
      if (!push.rejected) {
        throw new LandError(`git push failed: ${push.stderr}`);
      }
      if (attempt < maxAttempts) sleep(jitter(attempt));
    }
    throw new LandError(
      `land gave up after ${maxAttempts} rejected pushes: ${lastPush?.stderr ?? "unknown error"}`,
    );
  } finally {
    fs.rmSync(indexDir, { recursive: true, force: true });
  }
}

/** Resolve --continue: read the state and the merge resolutions. */
export function continueOptions(options: LandOptions): LandOptions {
  const state = readState(options.scratchDir);
  if (state === undefined || state.phase !== "conflict") {
    throw new LandError(
      `no blocked land in ${statePath(options.scratchDir)}; nothing to continue`,
    );
  }
  const overrides = new Map<string, Buffer>();
  const missing: string[] = [];
  for (const conflict of state.conflicts) {
    if (conflict.kind !== "merge") continue;
    const side = conflictSide(state.scratch, conflict.path, "resolved");
    const content = readResolution(side, conflict.path, options);
    if (content === undefined) {
      missing.push(side);
      continue;
    }
    overrides.set(conflict.path, content);
  }
  if (missing.length > 0) {
    throw new LandError(
      `write the resolution(s) first:\n  ${missing.join("\n  ")}`,
    );
  }
  return {
    ...options,
    opsPath: state.ops,
    run: state.run,
    through: state.through,
    summary: state.summary,
    origin: state.origin,
    defaultBranch: state.defaultBranch,
    skipRecentSeconds: state.skipRecentSeconds,
    overrides,
  };
}

function readResolution(
  file: string,
  repoPath: string,
  options: LandOptions,
): Buffer | undefined {
  let content: Buffer;
  try {
    content = fs.readFileSync(file);
  } catch {
    return undefined;
  }
  if (!insideVault(options.prefix, repoPath)) {
    throw new LandError(
      `${repoPath} is outside the vault; refusing the resolution`,
    );
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw new LandError(`${file} is not valid UTF-8`);
  }
  if (/^(?:<{7}|={7}|>{7})/m.test(decoded)) {
    throw new LandError(`${file} still contains conflict markers`);
  }
  return content;
}

/** What --status reports, matching what a land would use. */
export interface LandStatus {
  branch: string;
  base: Base;
  checkout: {
    branch?: string;
    head?: string;
    behind: number;
    /** Local commits the base does not have: the ff cannot land on top. */
    ahead: number;
    dirty: number;
    detached: boolean;
  };
  carry: Array<{ path: string; bytes: number }>;
  skipped: ManuallySkipped[];
  conflicts: Array<{ path: string; reason: string }>;
  previous: {
    commit: string;
    run?: string;
    through?: string;
  } | null;
  pending?: LandState;
}

type ManuallySkipped = SkippedFile;

/** Trailers of the newest commit in history that carries them. */
export function previousDistill(
  repoRoot: string,
  tip: string,
): LandStatus["previous"] {
  const result = git(["log", "-n", "200", "--format=%H%x1f%B%x1e", tip, "--"], {
    cwd: repoRoot,
  });
  if (result.status !== 0) return null;
  const records = result.stdout.toString("utf-8").split("\x1e");
  for (const record of records) {
    const [sha, body] = record.split("\x1f");
    if (sha === undefined || body === undefined) continue;
    const run = /^Distill-Run: (.+)$/m.exec(body)?.[1]?.trim();
    const through = /^Distill-Through: (.+)$/m.exec(body)?.[1]?.trim();
    if (run === undefined && through === undefined) continue;
    const commit = sha.trim();
    if (commit.length === 0) continue;
    return { commit, run, through };
  }
  return null;
}

export function landStatus(options: LandOptions, fetch = true): LandStatus {
  const base = fetchBase({ ...options, fetch });
  const checkoutHead = headCommit(options.repoRoot);
  const branch = currentBranch(options.repoRoot);
  const plan = planAutocommit({
    root: options.repoRoot,
    baseTree: readTree(options.repoRoot, base.sha),
    excludedRoots: [
      path.resolve(options.scratchDir),
      path.resolve(options.configPath),
    ],
    skipRecentSeconds: options.skipRecentSeconds,
    checkoutHead: checkoutHead ?? base.sha,
  });
  return {
    branch: options.defaultBranch,
    base,
    checkout: {
      branch,
      head: checkoutHead,
      behind:
        checkoutHead === undefined
          ? 0
          : revListCount(options.repoRoot, `${checkoutHead}..${base.sha}`),
      ahead:
        checkoutHead === undefined
          ? 0
          : revListCount(options.repoRoot, `${base.sha}..${checkoutHead}`),
      dirty: statusEntries(options.repoRoot).filter((entry) => !entry.ignored)
        .length,
      detached: branch === undefined,
    },
    carry: plan.carried.map((file) => ({
      path: file.path,
      bytes: file.content.length,
    })),
    skipped: plan.skipped,
    conflicts: plan.conflicts.map((conflict) => ({
      path: conflict.path,
      reason: conflict.reason,
    })),
    previous: previousDistill(options.repoRoot, base.sha),
    pending: readState(options.scratchDir),
  };
}
