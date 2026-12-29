import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getDailyPath } from "../core/daily.js";
import { loadConfig } from "../utils/config.js";
import {
  ATTR_SOURCE_GIT_FLOOR,
  attrSourceAvailable,
  type CommitIdentity,
  cleanBlobId,
  cleanFileId,
  commitIdentity,
  commitTree,
  currentBranch,
  type FilterDrivers,
  filterFailure,
  filterName,
  filterNotConfigured,
  GitError,
  git,
  gitOrThrow,
  gitVersion,
  hashObject,
  hasRemote,
  headCommit,
  isAncestor,
  readAttributes,
  readBlob,
  readBlobThroughFilters,
  readFilterDrivers,
  readTree,
  readTreeIntoIndex,
  resolveRepo,
  revListCount,
  revParse,
  statusEntries,
  type TreeEntry,
  updateIndex,
  usesFilters,
  writeTree,
} from "../utils/git.js";
import { LandError } from "../utils/land-error.js";
import { hasControlCharacter } from "../utils/text.js";
import {
  type AppliedOp,
  applyOps,
  type Conflict,
  isTextNote,
  type OpsFile,
  opTargets,
  parseOpsFile,
} from "./ops.js";
import {
  type AutocommitConflict,
  type CarriedFile,
  planAutocommit,
  type ResolutionOverride,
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
  /** Absolute path of the shared git dir; the private land state lives here. */
  commonDir: string;
}

export interface LandOptions extends LandPaths {
  /** Absolute path of the ops file. */
  opsPath: string;
  /** Absolute path of the run's scratch directory. */
  scratchDir: string;
  run?: string;
  through?: string;
  /** What the distilled chat is called, and its id: who wrote these notes. */
  chat?: string;
  chatId?: string;
  summary?: string;
  /** Commit (a)'s "written by session"; defaults to "napkin land". */
  label?: string;
  origin: string;
  defaultBranch: string;
  skipRecentSeconds: number;
  /** Resolutions from a --continue: checkout path -> content. */
  overrides?: ReadonlyMap<string, ResolutionOverride>;
  /** Unlisted .resolved files seen on --continue: ignored, only reported. */
  ignoredResolutions?: string[];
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
  /**
   * Paths the checkout had already moved past the snapshot: their newer bytes
   * were parked for the fast-forward and put back afterwards, so the checkout
   * is at the tip and the session's bytes are still on disk (and dirty).
   */
  kept?: readonly string[];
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
  /** .resolved files not named by this land's conflict list: never read. */
  ignoredResolutions: string[];
}

export interface LandStateConflict {
  kind: "ops" | "merge";
  path: string;
  reason: string;
  detail: string;
  opIndex?: number;
  hunks?: string;
  /** The base tree's blob the conflict was computed against. */
  baseSha?: string;
  /** The worktree bytes the conflict wrote as .theirs. */
  theirsSha?: string;
  /** A resolution digest that was refused: the same bytes are not fresh. */
  refusedSha?: string;
  /** Content digests of the .base/.ours/.theirs files the agent reads. */
  sideSha?: { base?: string; ours?: string; theirs?: string };
}

export interface LandState {
  version: 1;
  /**
   * "landed" is only ever read: a land no longer writes it, because a run
   * that landed has no state to keep. A directory an older build left with
   * that phase is unreferenced and reclaimed by age.
   */
  phase: "conflict" | "landed";
  ops: string;
  scratch: string;
  /** The checkout and vault geometry the run was written for. */
  repoRoot: string;
  prefix: string;
  run?: string;
  through?: string;
  chat?: string;
  chatId?: string;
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

// LandError lives in utils/ so the git plumbing can raise it too; land.ts
// re-exports it for every existing importer.
export { LandError } from "../utils/land-error.js";

const LAND_DIR = "land";
const PRIVATE_DIR = "napkin-land";
const STATE_FILE = "state.json";
const CONFLICTS_DIR = "conflicts";
const MAX_ATTEMPTS = 5;

/**
 * How long a blocked run's private state is kept. pi-napkin keeps a
 * conflicted run's scratch (the sides and the `.resolved` files the state
 * points at) for 7 days, so 14 outlives it: a run left behind by an
 * interrupted session stays resumable for a fortnight, and a `--continue`
 * can never outlive the sides it reads. Deleting a state also weakens
 * `writeState`'s run-id guard (a different checkout may later reuse the id),
 * which is the other reason the limit is generous.
 */
export const ABANDONED_STATE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function landDir(scratchDir: string): string {
  return path.join(scratchDir, LAND_DIR);
}

export function conflictsDir(scratchDir: string): string {
  return path.join(landDir(scratchDir), CONFLICTS_DIR);
}

/**
 * Where land keeps the facts it trusts: base, run, boundary, origin,
 * branch, attempt, the conflict list and its side pins. This is under the
 * git common dir, which the #171 fence refuses to write in every mode (a
 * `.git` segment is refused before a path is considered, and in ops mode
 * the child may run only `napkin`). The child-writable scratch keeps only
 * the conflict sides it reads and the `.resolved` files it writes.
 */
export function landStateDir(
  paths: { commonDir: string },
  run: string,
): string {
  const hash = createHash("sha256").update(run).digest("hex").slice(0, 16);
  const safe = run.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || "run";
  return path.join(paths.commonDir, PRIVATE_DIR, `${safe}-${hash}`);
}

export function landStatePath(
  paths: { commonDir: string },
  run: string,
): string {
  return path.join(landStateDir(paths, run), STATE_FILE);
}

/**
 * The physical spelling of a path, as git reports every path it hands back
 * (`--show-toplevel` resolves the cwd's symlinks). A path that does not
 * exist yet — a scratch dir land will create — keeps its missing tail on top
 * of the deepest ancestor that does.
 *
 * Only ENOENT walks up: a missing tail is land's own ("a scratch dir it will
 * create"). Every other `realpath` failure (a file used as a directory, a
 * symlink loop, an unreadable ancestor) leaves the physical spelling unknown,
 * and every caller compares this value with git's physical paths or
 * `repoRoot` joins — the never-carried exclusion among them. Returning the
 * lexical spelling there is fail-open (the scratch would read as a second
 * directory and its ops file could ride commit (a)), so it fails closed.
 */
export function canonicalPath(target: string): string {
  const absolute = path.resolve(target);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw new LandError(
          `cannot resolve ${current} to its physical path (${code ?? "unknown"}): ${target} is compared with git's physical paths, so an unresolved spelling is refused`,
        );
      }
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/** True when a repo-relative path leaves the checkout (or is absolute). */
function escapesRepo(relative: string): boolean {
  return (
    path.isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`)
  );
}

/** Resolve the vault-in-checkout geometry from the vault root. */
export function landPaths(vaultRoot: string, configPath: string): LandPaths {
  // #138: git's paths are physical, so the caller's spelling is resolved
  // before the prefix is computed from it. A --vault that reaches the vault
  // through a symlink otherwise yields a prefix that climbs out of the repo
  // and back in through the link ("../../link/vault/"), which no op path and
  // no checkout path can ever match.
  const root = canonicalPath(vaultRoot);
  const repo = resolveRepo(root);
  const relative = path.relative(repo.root, root);
  if (escapesRepo(relative)) {
    throw new LandError(
      `the vault ${root} is not inside the checkout ${repo.root}: land commits a vault only from the repository that holds it`,
    );
  }
  const prefix =
    relative === "" ? "" : `${relative.split(path.sep).join("/")}/`;
  // The private state's guarantee is the #171 fence: it refuses a write
  // whose canonical path has a .git segment. A repository created with
  // --separate-git-dir (or a .git symlink) puts the common dir somewhere
  // else, where the fence would allow the write: fail closed rather than
  // keep the trusted facts in a file the child can write.
  const commonDir = fs.realpathSync(repo.commonDir);
  if (!commonDir.split(path.sep).includes(".git")) {
    throw new LandError(
      `the git common dir ${commonDir} has no .git segment, so the distill fence would not refuse writes there; refusing to keep the land state in it`,
    );
  }
  return {
    vaultRoot: root,
    configPath: canonicalPath(configPath),
    repoRoot: repo.root,
    prefix,
    commonDir,
  };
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
  for (const side of ["base", "ours", "theirs"] as const) {
    if (conflict.unavailable?.includes(side)) {
      // A side the filters could not produce is not a 0-byte file the agent
      // would read as the real side: name it unavailable instead (#139).
      const marker = conflictSide(
        scratchDir,
        conflict.path,
        `${side}.unavailable`,
      );
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(
        marker,
        `the ${side} side of ${conflict.path} could not be read through its git filters at this land\nsee ${conflict.path}.hunks for git's report\n`,
      );
      continue;
    }
    const file = conflictSide(scratchDir, conflict.path, side);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, conflict[side]);
  }
  const hunks = conflictSide(scratchDir, conflict.path, "hunks");
  fs.mkdirSync(path.dirname(hunks), { recursive: true });
  fs.writeFileSync(hunks, conflict.hunks);
}

/** One shell word: quoted only when it would not survive as-is. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9._/@%+=:,-]+$/.test(value)
    ? value
    : `'${value.replace(/'/g, "'\\''")}'`;
}

/** The next command a blocked run must run, copy-pasteable. */
export function continueCommand(state: LandState): string {
  const args = [
    "napkin land",
    "--ops",
    shellWord(state.ops),
    ...(state.run === undefined ? [] : ["--run", shellWord(state.run)]),
    "--scratch",
    shellWord(state.scratch),
    ...(state.through === undefined
      ? []
      : ["--through", shellWord(state.through)]),
    ...(state.origin === "origin" ? [] : ["--origin", shellWord(state.origin)]),
    ...(state.defaultBranch === "main"
      ? []
      : ["--default-branch", shellWord(state.defaultBranch)]),
    ...(state.skipRecentSeconds === 3
      ? []
      : ["--skip-recent-seconds", String(state.skipRecentSeconds)]),
    "--continue",
  ];
  return args.join(" ");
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
  scratchDir: string,
): LandStateConflict {
  // Name the real file: "<path>.resolved" alone sends the agent to the vault
  // root, and that stray note is then carried by the next commit (a).
  const resolved = conflictSide(scratchDir, conflict.path, "resolved");
  const dir = path.dirname(resolved);
  const detail =
    conflict.reason === "delete-modify"
      ? `${conflict.path} was deleted on the base and modified in the checkout; write ${resolved} to keep the local note`
      : conflict.reason === "base-moved"
        ? `${conflict.path} moved on the base after its resolution was written; re-resolve against the sides in ${dir}`
        : conflict.reason === "checkout-moved"
          ? `${conflict.path} changed in the checkout after its conflict was recorded; re-resolve against the sides in ${dir}`
          : conflict.reason === "stale-resolution"
            ? `${resolved} was already refused once; rewrite it against the fresh sides in ${dir}`
            : conflict.reason === "filter-failed"
              ? `${conflict.hunks.split("\n")[0]}; the checkout's copy was kept, and a --continue needs a .resolved with the note's bytes`
              : `both sides changed ${conflict.path}; write ${resolved}`;
  return {
    kind: "merge",
    path: conflict.path,
    reason: conflict.reason,
    detail,
    hunks: conflict.hunks,
    baseSha: conflict.oursSha,
    theirsSha: conflict.theirsSha,
    refusedSha: conflict.refusedSha,
    // The exact bytes written to .base/.ours/.theirs: a resolution is only
    // read against the sides this land recorded, never altered ones. A side
    // the filters could not produce has no file and no pin.
    sideSha: {
      base: conflict.unavailable?.includes("base")
        ? undefined
        : digest(conflict.base),
      ours: conflict.unavailable?.includes("ours")
        ? undefined
        : digest(conflict.ours),
      theirs: conflict.unavailable?.includes("theirs")
        ? undefined
        : digest(conflict.theirs),
    },
  };
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeState(paths: LandPaths, state: LandState): void {
  const run = state.run;
  if (run === undefined || run.trim().length === 0) {
    throw new LandError("a land that writes state needs a run id");
  }
  const file = landStatePath(paths, run);
  // The run id is the key. A different checkout or scratch reusing it must
  // not take the file over: the blocked land would lose the state its
  // printed --continue needs. An ops file rewritten inside the same scratch
  // is the same run workspace (the fence lets the child write it anyway).
  // Both sides are resolved physically, like every other comparison land
  // makes: a state written before #138 records the caller's spelling, and
  // the same directory must not read as two.
  const existing = readState(paths, run);
  if (
    existing !== undefined &&
    (canonicalPath(existing.repoRoot) !== canonicalPath(state.repoRoot) ||
      canonicalPath(existing.scratch) !== canonicalPath(state.scratch) ||
      existing.prefix !== state.prefix)
  ) {
    throw new LandError(
      `run "${run}" already has a land for ${existing.repoRoot} (scratch ${existing.scratch}); a different checkout or scratch may not reuse the id`,
    );
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temp, file);
}

/**
 * A shape check for the private file. The child cannot write it, so this
 * guards corruption, not a hostile author: a corrupt file is treated as
 * absent (fail closed), never as a partial state.
 */
function isLandState(value: unknown): value is LandState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  const strings = [
    "ops",
    "scratch",
    "repoRoot",
    "prefix",
    "label",
    "origin",
    "defaultBranch",
    "base",
    "at",
  ];
  if (!strings.every((key) => typeof state[key] === "string")) return false;
  if (state.version !== 1) return false;
  if (state.phase !== "conflict" && state.phase !== "landed") return false;
  const optionalStrings = [
    "run",
    "through",
    "chat",
    "chatId",
    "summary",
    "landed",
  ];
  if (
    !optionalStrings.every(
      (key) => state[key] === undefined || typeof state[key] === "string",
    )
  ) {
    return false;
  }
  if (typeof state.skipRecentSeconds !== "number") return false;
  if (typeof state.attempt !== "number") return false;
  if (!Array.isArray(state.conflicts)) return false;
  return state.conflicts.every((conflict) => {
    if (typeof conflict !== "object" || conflict === null) return false;
    const entry = conflict as Record<string, unknown>;
    return (
      (entry.kind === "ops" || entry.kind === "merge") &&
      typeof entry.path === "string" &&
      typeof entry.reason === "string" &&
      typeof entry.detail === "string" &&
      (entry.baseSha === undefined || typeof entry.baseSha === "string") &&
      (entry.theirsSha === undefined || typeof entry.theirsSha === "string") &&
      (entry.refusedSha === undefined ||
        typeof entry.refusedSha === "string") &&
      (entry.sideSha === undefined ||
        (typeof entry.sideSha === "object" &&
          entry.sideSha !== null &&
          ["base", "ours", "theirs"].every((side) => {
            const value = (entry.sideSha as Record<string, unknown>)[side];
            return value === undefined || typeof value === "string";
          })))
    );
  });
}

/** Read the private state for one run; an absent or corrupt file is undefined. */
export function readState(
  paths: { commonDir: string },
  run: string,
): LandState | undefined {
  try {
    const raw = fs.readFileSync(landStatePath(paths, run), "utf-8");
    const parsed: unknown = JSON.parse(raw);
    return isLandState(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Delete the private state one run kept while it was blocked. The run has
 * landed (or has nothing left to land), so nothing will read the file
 * again: a re-run of the same ops is reported already-present by the ops
 * themselves, `--status` reads its boundary from the Distill-Run /
 * Distill-Through trailers, and `--continue` refuses a landed run anyway.
 * Best-effort by design: the push already landed, so a removal error must
 * not turn a landed run into a failure. A directory left behind is
 * reclaimed by age on a later land.
 *
 * A state another checkout wrote for the same run id (worktrees share the
 * git common dir) is not this land's to remove: the same guard writeState
 * applies decides. A corrupt or absent file is this run's own dead state.
 */
function forgetRunState(
  options: {
    commonDir: string;
    repoRoot: string;
    prefix: string;
    scratchDir: string;
  },
  run: string | undefined,
): void {
  if (run === undefined || run.trim().length === 0) return;
  const existing = readState(options, run);
  // The same guard writeState applies, resolved the same way: a state that
  // records the scratch through a symlink spelling is this run's to remove.
  // canonicalPath throws on an unresolvable path; the push already landed,
  // so that keeps the state (reclaimed by age) instead of failing the run.
  let ours: boolean;
  try {
    ours =
      existing === undefined ||
      (canonicalPath(existing.repoRoot) === canonicalPath(options.repoRoot) &&
        canonicalPath(existing.scratch) === canonicalPath(options.scratchDir) &&
        existing.prefix === options.prefix);
  } catch {
    return;
  }
  if (!ours) return;
  try {
    fs.rmSync(landStateDir(options, run), { recursive: true, force: true });
  } catch {
    // best-effort: the run is complete either way
  }
}

/** How old one state directory is: its own `at`, else its mtime. */
function stateAgeMs(dir: string, now: number): number | undefined {
  let written: number | undefined;
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(dir, STATE_FILE), "utf-8"),
    );
    if (isLandState(parsed)) {
      const at = Date.parse(parsed.at);
      if (Number.isFinite(at)) written = at;
    }
  } catch {
    // missing or unparsable: the directory's mtime is the only witness
  }
  if (written === undefined) {
    try {
      written = fs.statSync(dir).mtimeMs;
    } catch {
      return undefined;
    }
  }
  return now - written;
}

/** A real directory, never a symlink (which could point out of `root`). */
function isRealDirectory(entry: fs.Dirent, full: string): boolean {
  if (entry.isSymbolicLink()) return false;
  if (entry.isDirectory()) return true;
  if (entry.isFile()) return false;
  try {
    return fs.lstatSync(full).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reclaim the private states no run will resume: every directory under the
 * git common dir's `napkin-land/` whose last attempt is older than
 * ABANDONED_STATE_AGE_MS. Each land calls this, best-effort: a land never
 * fails on a reclaim error. The run being landed is never touched (a
 * `--continue` needs its state until the land completes), and a directory
 * whose `state.json` is missing or unparsable ages by its mtime.
 *
 * Two lands may reclaim the same directory at once: `rm` with force
 * tolerates the ENOENT of the other's unlink, and every other error is
 * swallowed for the same reason.
 */
export function reclaimAbandonedStates(
  paths: { commonDir: string },
  options: { run?: string; now?: Date } = {},
): string[] {
  const root = path.join(paths.commonDir, PRIVATE_DIR);
  const run = options.run;
  const current =
    run === undefined || run.trim().length === 0
      ? undefined
      : path.basename(landStateDir(paths, run));
  const now = (options.now ?? new Date()).getTime();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (entry.name === current) continue;
    const dir = path.join(root, entry.name);
    if (!isRealDirectory(entry, dir)) continue;
    const age = stateAgeMs(dir, now);
    if (age === undefined || age <= ABANDONED_STATE_AGE_MS) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // already unlinked by a concurrent land, or otherwise busy
    }
  }
  return removed;
}

/** True when `candidate` is `root` itself or sits under it. */
function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/** A state-derived value that becomes a commit message must stay one line. */
function requireSingleLine(value: string, name: string): void {
  if (hasControlCharacter(value)) {
    throw new LandError(
      `${name} in the private state holds a control character`,
    );
  }
}

function jitter(): number {
  return 50 + Math.floor(Math.random() * 200);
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
    // Fetch into the tracking ref this refspec names, never into
    // FETCH_HEAD: another session's fetch may rewrite FETCH_HEAD between
    // our fetch and our read. A "+" here forces the TRACKING ref, not a
    // branch; nothing is pushed.
    const fetch = git(
      [
        "fetch",
        "--quiet",
        "--no-tags",
        origin,
        `+refs/heads/${defaultBranch}:refs/remotes/${origin}/${defaultBranch}`,
      ],
      { cwd: repoRoot },
    );
    if (fetch.status === 0) {
      const tracked = revParse(
        repoRoot,
        `refs/remotes/${origin}/${defaultBranch}`,
      );
      if (tracked !== undefined) {
        return {
          sha: tracked,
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

/**
 * Absolute roots neither commit (a) nor --status may carry: the run's
 * scratch, and the .napkin metadata dir. When the vault's content root IS
 * .napkin/ ("vault": {"root": "."}), the notes live there too, so only the
 * config file is metadata, not the whole dir.
 */
function neverCarried(options: LandOptions): string[] {
  // Every root here is compared with physical repoRoot joins, so every one
  // of them is canonicalized: a --scratch (or a vault) spelled through a
  // symlink would otherwise never match its checkout path and the scratch
  // would ride commit (a) (#138).
  const scratch = canonicalPath(options.scratchDir);
  const configDir = canonicalPath(options.configPath);
  const vaultRoot = canonicalPath(options.vaultRoot);
  return [
    scratch,
    configDir === vaultRoot ? path.join(configDir, "config.json") : configDir,
  ];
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
    // The path's clean filter and text conversion apply, as `git add`
    // would apply them: a git-lfs path is stored as its pointer (#139).
    // Attributes come from the tree the blob enters, not the worktree: a
    // base that adds "assets/** filter=lfs" must store the pointer even
    // while the checkout's copy still lacks the attribute (#139 MED).
    // A .gitattributes file carried by this same run changes the tree, so
    // it is staged first and the intermediate tree is the source for the
    // rest: otherwise the asset would be stored raw under a tree whose own
    // attributes declare a filter, leaving the checkout dirty forever.
    const attributesFiles = plan.carried.filter(
      (file) => path.basename(file.path) === ".gitattributes",
    );
    let attrSource = base;
    if (attributesFiles.length > 0) {
      for (const file of attributesFiles) {
        const written = writeCarried(options, file, indexPath, base);
        blobs.set(file.path, written);
      }
      attrSource = writeTree(options.repoRoot, indexPath);
    }
    for (const file of plan.carried) {
      if (attributesFiles.includes(file)) continue;
      const sha = writeCarried(options, file, indexPath, attrSource);
      blobs.set(file.path, sha);
    }
    const tree = writeTree(options.repoRoot, indexPath);
    const message = autocommitMessage(
      plan.carried,
      options.label ?? "napkin land",
    );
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

/**
 * Store one carried path and stage it. The git-side failures are named here:
 * a clean filter that did not run is a filter problem, not a git bug, and
 * the raw bytes must never be committed (git would store them and exit 0
 * when the filter is not required).
 */
function writeCarried(
  options: LandOptions,
  file: CarriedFile,
  indexPath: string,
  attrSource: string,
): string {
  const filter = filterName(file.attributes);
  let written: { sha: string; stderr: string };
  try {
    written = hashObject(options.repoRoot, file.content, file.path, {
      attrSource,
      attributes: file.attributes,
    });
  } catch (error) {
    throw new LandError(
      `${file.path} could not be stored through its git filter${filter === undefined ? "" : ` "${filter}"`}: ${(error as Error).message}`,
    );
  }
  const failed = filterFailure(written.stderr);
  if (failed !== undefined) {
    throw new LandError(
      `${file.path} could not be stored through its git filter${filter === undefined ? "" : ` "${filter}"`}: ${failed}; git fell back to the raw bytes and land refuses to commit them`,
    );
  }
  updateIndex(options.repoRoot, indexPath, file.mode, written.sha, file.path);
  return written.sha;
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
    // JSON-quoted: a path is raw bytes from git status, and an unescaped
    // newline in a name would forge a trailer in this very message.
    for (const file of carried) lines.push(`- ${JSON.stringify(file.path)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function distillMessage(ops: OpsFile, options: LandOptions): string {
  const summary = options.summary ?? ops.summary ?? "landed note ops";
  // These values become trailers. One definition guards every writer: a
  // newline forges a trailer line and \x1e/\x1f forge the log's framing.
  if (hasControlCharacter(summary)) {
    throw new LandError("the summary holds a control character");
  }
  const run = options.run;
  if (run === undefined || run.trim().length === 0) {
    throw new LandError(
      "a land commit needs a run id (the Distill-Run trailer)",
    );
  }
  if (hasControlCharacter(run)) {
    throw new LandError("the run id holds a control character");
  }
  if (options.through !== undefined && hasControlCharacter(options.through)) {
    throw new LandError("the boundary holds a control character");
  }
  const subject = `distill: ${summary.replace(/\s+/g, " ").trim()}`;
  const trailers: string[] = [`Distill-Run: ${run}`];
  if (options.through !== undefined && options.through.length > 0) {
    trailers.push(`Distill-Through: ${options.through}`);
  }
  // Only a name for the reader: one that cannot be a trailer is left out, and
  // the notes still land.
  for (const [key, value] of [
    ["Distill-Chat", options.chat],
    ["Distill-Chat-Id", options.chatId],
  ] as const) {
    const plain = value?.trim() ?? "";
    if (plain.length > 0 && !hasControlCharacter(plain)) {
      trailers.push(`${key}: ${plain}`);
    }
  }
  const lines = [subject];
  if (trailers.length > 0) lines.push("", ...trailers);
  return `${lines.join("\n")}\n`;
}

/** The vault-relative paths an op list touches, daily included. */
interface OpsBuild {
  commit: string;
  applied: AppliedOp[];
  conflicts: Conflict[];
  tree: Map<string, TreeEntry>;
  /** The worktree bytes each rewritten path lands with (op replay). */
  written: Map<string, Buffer>;
}

/** Build commit (b): the ops applied to commit (a)'s tree. */
function buildCommitB(
  options: LandOptions,
  commitA: string,
  opsFile: OpsFile,
  identity: CommitIdentity,
  indexDir: string,
  filterDrivers: FilterDrivers,
  config: { templateFolder: string; formatDaily: (date: Date) => string },
  today: Date,
): OpsBuild {
  const tree = readTree(options.repoRoot, commitA);
  const folder = `${options.prefix}${config.templateFolder}/`;
  // One attribute batch for everything this tree read touches (#139 NIT):
  // the templates, and the op targets. commitA is the tree being read, so
  // its own .gitattributes apply (a base that adds an LFS pattern must be
  // smudged, never replayed as pointer text).
  const treePaths = [...tree.keys()];
  const targetPaths = [
    ...opTargets(opsFile.ops, {
      formatDaily: config.formatDaily,
      today,
      templateFolder: config.templateFolder,
      templates: new Map<string, string>(),
    }),
  ].map((target) => options.prefix + target);
  const attributes = readAttributes(
    options.repoRoot,
    [
      ...treePaths.filter((repoPath) => repoPath.startsWith(folder)),
      ...targetPaths,
    ],
    attrSourceAvailable(options.repoRoot) ? { source: commitA } : {},
  );
  /** A tree path's text, through its filters when it has any. */
  const readTreeFile = (
    repoPath: string,
  ):
    | { kind: "content"; content: Buffer }
    | { kind: "failed"; detail: string }
    | { kind: "missing" } => {
    const pathAttributes = attributes.get(repoPath);
    if (!usesFilters(pathAttributes)) {
      const content = readBlob(options.repoRoot, commitA, repoPath);
      return content === undefined
        ? { kind: "missing" }
        : { kind: "content", content };
    }
    const unconfigured = filterNotConfigured(pathAttributes, filterDrivers);
    if (unconfigured !== undefined) {
      return { kind: "failed", detail: unconfigured };
    }
    const read = readBlobThroughFilters(options.repoRoot, commitA, repoPath, {
      attrSource: commitA,
    });
    if (read.kind === "content" || read.kind === "missing") return read;
    return { kind: "failed", detail: read.detail };
  };
  const templates = new Map<string, string>();
  for (const repoPath of tree.keys()) {
    if (!repoPath.startsWith(folder)) continue;
    // A template that cannot be smudged stays absent, and an op that names
    // it is refused as template-missing.
    const read = readTreeFile(repoPath);
    if (read.kind !== "content" || !isTextNote(read.content)) continue;
    templates.set(
      repoPath.slice(options.prefix.length),
      read.content.toString("utf-8"),
    );
  }
  const applyOptions = {
    formatDaily: config.formatDaily,
    today,
    templateFolder: config.templateFolder,
    templates,
    dailyTemplate: templates.get(`${config.templateFolder}/Daily Note.md`),
  };
  const base = new Map<string, string>();
  const notText: Conflict[] = [];
  for (const target of opTargets(opsFile.ops, applyOptions)) {
    const entry = tree.get(options.prefix + target);
    if (entry === undefined) continue;
    // A symlink or a gitlink entry cannot hold the op's text: writing one
    // would turn origin's link into a plain file whose target is the body.
    if (entry.mode !== "100644" && entry.mode !== "100755") {
      notText.push({
        kind: "ops",
        path: target,
        reason: "not-text",
        detail: `${target} is not a regular text file (mode ${entry.mode}); land replays regular notes only`,
      });
      continue;
    }
    const read = readTreeFile(options.prefix + target);
    if (read.kind !== "content") {
      // A git-lfs pointer is not the note: replaying an op on the raw blob
      // would edit the pointer's text (#139), and a git too old for
      // --filters is named as such instead of blamed on the filter.
      notText.push({
        kind: "ops",
        path: target,
        reason: "filter-failed",
        detail:
          read.kind === "failed"
            ? `${target} cannot be read through its git filters at ${commitA.slice(0, 12)}: ${read.detail}; restore it (git lfs pull), then land again`
            : `${target} is missing from ${commitA.slice(0, 12)}`,
      });
      continue;
    }
    const content = read.content;
    if (!isTextNote(content)) {
      notText.push({
        kind: "ops",
        path: target,
        reason: "not-text",
        detail: `${target} is not valid UTF-8; land replays text notes only`,
      });
      continue;
    }
    base.set(target, content.toString("utf-8"));
  }
  if (notText.length > 0) {
    return {
      commit: commitA,
      applied: [],
      conflicts: notText,
      tree,
      written: new Map(),
    };
  }
  const applied = applyOps(base, opsFile.ops, applyOptions);
  if (applied.conflicts.length > 0) {
    return {
      commit: commitA,
      applied: applied.applied,
      conflicts: applied.conflicts,
      tree,
      written: new Map(),
    };
  }
  const changed: Array<{ path: string; content: string; mode: string }> = [];
  for (const [vaultPath, content] of applied.files) {
    if (base.get(vaultPath) === content) continue;
    const repoPath = options.prefix + vaultPath;
    const mode = tree.get(repoPath)?.mode ?? "100644";
    changed.push({ path: repoPath, content, mode });
  }
  const written = new Map<string, Buffer>();
  for (const file of changed) written.set(file.path, Buffer.from(file.content));
  if (changed.length === 0) {
    return {
      commit: commitA,
      applied: applied.applied,
      conflicts: [],
      tree,
      written,
    };
  }
  const indexPath = path.join(indexDir, "b");
  readTreeIntoIndex(options.repoRoot, indexPath, commitA);
  try {
    for (const file of changed) {
      const filter = filterName(attributes.get(file.path));
      let stored: { sha: string; stderr: string };
      try {
        stored = hashObject(
          options.repoRoot,
          Buffer.from(file.content),
          file.path,
          { attrSource: commitA, attributes: attributes.get(file.path) },
        );
      } catch (error) {
        throw new LandError(
          `${file.path} could not be stored through its git filter${filter === undefined ? "" : ` "${filter}"`}: ${(error as Error).message}`,
        );
      }
      const failed = filterFailure(stored.stderr);
      if (failed !== undefined) {
        throw new LandError(
          `${file.path} could not be stored through its git filter${filter === undefined ? "" : ` "${filter}"`}: ${failed}; git fell back to the raw bytes and land refuses to commit them`,
        );
      }
      updateIndex(
        options.repoRoot,
        indexPath,
        file.mode,
        stored.sha,
        file.path,
      );
    }
    const treeSha = writeTree(options.repoRoot, indexPath);
    const commit = commitTree(
      options.repoRoot,
      treeSha,
      [commitA],
      distillMessage(opsFile, options),
      identity,
    );
    return { commit, applied: applied.applied, conflicts: [], tree, written };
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
  resolved: readonly string[] = [],
): never {
  for (const conflict of autocommit) {
    writeConflictSides(options.scratchDir, conflict);
  }
  // A fresh land under the same run rewrites this file. Carry forward the
  // refused digest for a .resolved that is still byte-identical to the one a
  // previous conflict refused: otherwise a new conflict resets the "refused
  // until rewritten" gate and an unchanged resolution lands stale.
  const previous =
    options.run === undefined ? undefined : readState(options, options.run);
  // A re-conflict must not shrink the list: the resolutions this attempt
  // accepted stay blocked and are re-read on the next --continue, so a
  // two-note conflict cannot ping-pong one note per attempt.
  for (const path of resolved) {
    if (conflicts.some((conflict) => conflict.path === path)) continue;
    const prior = previous?.conflicts.find(
      (conflict) => conflict.kind === "merge" && conflict.path === path,
    );
    if (prior !== undefined) conflicts.push(prior);
  }
  for (const conflict of conflicts) {
    if (conflict.kind !== "merge" || previous === undefined) continue;
    const prior = previous.conflicts.find(
      (entry) =>
        entry.kind === "merge" &&
        entry.path === conflict.path &&
        entry.refusedSha !== undefined,
    );
    if (prior?.refusedSha === undefined) continue;
    try {
      const side = conflictSide(options.scratchDir, conflict.path, "resolved");
      if (digest(fs.readFileSync(side)) === prior.refusedSha) {
        conflict.refusedSha = prior.refusedSha;
      }
    } catch {
      // no resolution written yet: nothing to carry
    }
  }
  const state: LandState = {
    version: 1,
    phase: "conflict",
    ops: options.opsPath,
    scratch: options.scratchDir,
    repoRoot: options.repoRoot,
    prefix: options.prefix,
    run: options.run,
    through: options.through,
    chat: options.chat,
    chatId: options.chatId,
    summary: options.summary,
    label: options.label ?? "napkin land",
    origin: options.origin,
    defaultBranch: options.defaultBranch,
    skipRecentSeconds: options.skipRecentSeconds,
    attempt,
    base,
    conflicts,
    at: new Date().toISOString(),
  };
  writeState(options, state);
  throw new LandConflictError(state);
}

/**
 * Stage the carried paths and fast-forward the main checkout.
 *
 * The stage is commit (b)'s tree, never commit (a)'s: a note carried from
 * another session may also be named by an op, and the checkout can only take
 * the ff when index and worktree both hold the landed bytes. Reading (b) is
 * also what keeps the landed note in the vault instead of behind a refused
 * merge. Every path is validated before the first write: a refusal never
 * leaves a half-synced checkout.
 */
export function syncCheckout(
  options: LandOptions,
  tip: string,
  carried: readonly CarriedFile[],
  tipTree: ReadonlyMap<string, TreeEntry>,
  written: ReadonlyMap<string, Buffer>,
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
  interface Sync {
    file: CarriedFile;
    absolute: string;
    entry?: TreeEntry;
    desired?: Buffer;
    write: boolean;
  }
  const syncs: Sync[] = [];
  /**
   * A path the checkout moved past the snapshot.
   *
   * The fast-forward needs the landed bytes in the worktree, but the bytes on
   * disk are the session's and newer than the snapshot land read. They are
   * parked here and written back after the fast-forward, so two things a
   * refused ff got wrong are both true at the end: the checkout is at the tip,
   * and the session's bytes are still on disk (dirty against the new HEAD).
   * Before that, one live write was enough to strand the checkout a snapshot
   * behind — and every later land stranded it again (on 2026-12-14 the vault
   * checkout sat 131 commits behind, with 155 such files in it).
   */
  interface Parked {
    absolute: string;
    bytes: Buffer;
    /** What this sync left in the path (null: removed), for the restore check. */
    landed?: Buffer | null;
  }
  const parked = new Map<string, Parked>();
  const parkFile = (path: string, absolute: string, bytes: Buffer): void => {
    parked.set(path, { absolute, bytes });
  };
  /**
   * Put the parked bytes back, but only where the path still holds exactly what
   * this sync left there: a write that came after it is the session's and wins.
   */
  const restoreParked = (): void => {
    for (const [, item] of parked) {
      if (item.landed === undefined) continue;
      let current: Buffer | undefined;
      try {
        current = fs.readFileSync(item.absolute);
      } catch {
        current = undefined;
      }
      const untouched =
        item.landed === null
          ? current === undefined
          : current?.equals(item.landed) === true;
      if (!untouched) continue;
      const temp = `${item.absolute}.napkin-land-parked-${process.pid}`;
      try {
        fs.writeFileSync(temp, item.bytes);
        fs.renameSync(temp, item.absolute);
      } catch {
        try {
          fs.rmSync(temp, { force: true });
        } catch {
          // Best effort: the landed bytes stay in the path.
        }
      }
    }
    parked.clear();
  };
  // One attribute batch for the carried paths (#139 NIT): a path with a
  // filter or a text/eol attribute is compared by its CLEAN blob id, never by
  // reading the smudged blob. A git-lfs asset can exceed the 64 MiB spawn
  // cap, and reading it to compare would fail the sync after the push landed,
  // leaving the checkout behind with the asset untracked (#139 HIGH).
  //
  // The attributes are the LANDED TREE's, not the stale worktree's: when the
  // base adds "assets/** filter=lfs", the checkout's .gitattributes does not
  // have it yet, and reading the landed blob the worktree's way would write
  // the raw pointer over the note. git 2.41+ reads them from `tip`; older
  // git is already refused such a land by requireSameAttributes.
  const attributes = readAttributes(
    options.repoRoot,
    carried.map((file) => file.path),
    attrSourceAvailable(options.repoRoot) ? { source: tip } : {},
  );
  for (const file of carried) {
    const absolute = path.join(options.repoRoot, file.path);
    const entry = tipTree.get(file.path);
    const fileAttributes = attributes.get(file.path) ?? file.attributes;
    let disk: Buffer | undefined;
    try {
      disk = fs.readFileSync(absolute);
    } catch {
      disk = undefined;
    }
    if (usesFilters(fileAttributes) && entry !== undefined) {
      // The worktree's clean form is what git would store for this file. When
      // it is the landed blob, the checkout already holds that content: stage
      // the entry and let the fast-forward write anything still missing
      // through git's own smudge.
      const clean =
        disk === undefined
          ? undefined
          : cleanFileId(options.repoRoot, file.path, {
              attrSource: attrSourceAvailable(options.repoRoot)
                ? tip
                : undefined,
            });
      if (clean?.kind === "id" && clean.id === entry.sha) {
        if (fs.lstatSync(absolute).isSymbolicLink()) {
          return {
            state: "behind",
            detail:
              file.path + " became a symlink after the snapshot; not written",
          };
        }
        syncs.push({ file, absolute, entry, write: false });
        continue;
      }
      // A deleted file after the snapshot is the session's, not ours: never
      // resurrect it. A rewritten one is parked and put back after the ff.
      if (disk === undefined) {
        return {
          state: "behind",
          detail: `${file.path} was deleted after the snapshot; not resurrected`,
        };
      }
      if (!disk.equals(file.source)) parkFile(file.path, absolute, disk);
      // The path's bytes changed in this land (a 3-way merge, or an op). The
      // worktree form is known without smudging the landed blob back: it is
      // the bytes this land wrote into the commit, and its clean id must be
      // the landed blob or the checkout would be left dirty.
      const target = written.get(file.path) ?? file.content;
      const cleanTarget = cleanBlobId(options.repoRoot, target, file.path, {
        attrSource: attrSourceAvailable(options.repoRoot) ? tip : undefined,
      });
      if (cleanTarget.kind !== "id" || cleanTarget.id !== entry.sha) {
        return {
          state: "behind",
          detail: `the landed blob for ${file.path} is not the clean form of ${file.path}; the checkout's copy was kept`,
        };
      }
      if (fs.lstatSync(absolute).isSymbolicLink()) {
        return {
          state: "behind",
          detail:
            file.path + " became a symlink after the snapshot; not written",
        };
      }
      if (
        !isInside(options.repoRoot, path.dirname(fs.realpathSync(absolute)))
      ) {
        return {
          state: "behind",
          detail: file.path + " resolves outside the checkout; not written",
        };
      }
      syncs.push({ file, absolute, entry, desired: target, write: true });
      continue;
    }
    // No attributes: byte-for-byte, exactly as before #139.
    const desired =
      entry === undefined
        ? undefined
        : readBlob(options.repoRoot, tip, file.path);
    if (entry !== undefined && desired === undefined) {
      return {
        state: "behind",
        detail: `cannot read the landed blob for ${file.path}; the checkout's copy was kept`,
      };
    }
    if (desired !== undefined && disk?.equals(desired)) {
      syncs.push({ file, absolute, entry, desired, write: false });
      continue;
    }
    if (desired === undefined && disk === undefined) {
      // Both the ops and the session removed it: nothing to write.
      syncs.push({ file, absolute, entry, desired, write: false });
      continue;
    }
    // A deleted file after the snapshot is the session's, not ours: never
    // resurrect it. A rewritten one is parked and put back after the ff.
    if (disk === undefined) {
      return {
        state: "behind",
        detail: `${file.path} was deleted after the snapshot; not resurrected`,
      };
    }
    if (!disk.equals(file.source)) parkFile(file.path, absolute, disk);
    // The path may have become a symlink in the push window: a write would
    // follow it out of the checkout. lstat, and require the real parent to
    // stay inside the checkout.
    if (fs.lstatSync(absolute).isSymbolicLink()) {
      return {
        state: "behind",
        detail: file.path + " became a symlink after the snapshot; not written",
      };
    }
    if (!isInside(options.repoRoot, path.dirname(fs.realpathSync(absolute)))) {
      return {
        state: "behind",
        detail: file.path + " resolves outside the checkout; not written",
      };
    }
    syncs.push({ file, absolute, entry, desired, write: true });
  }
  // A temp file plus rename: a hardlink to an inode outside the checkout is
  // replaced, never written through, and the lstat check has no TOCTOU.
  let counter = 0;
  try {
    for (const sync of syncs) {
      if (!sync.write) continue;
      if (sync.desired === undefined) {
        fs.rmSync(sync.absolute, { force: true });
        const removed = parked.get(sync.file.path);
        if (removed !== undefined) removed.landed = null;
        continue;
      }
      fs.mkdirSync(path.dirname(sync.absolute), { recursive: true });
      const temp = path.join(
        path.dirname(sync.absolute),
        `.napkin-land-${process.pid}-${counter++}`,
      );
      fs.writeFileSync(temp, sync.desired);
      // Re-check immediately before the rename: a session write in the
      // window since the plan's read is never discarded (the remaining gap
      // is the read-to-rename syscall pair, which no portable CAS closes).
      // It is parked, not refused: the landed bytes go in for the ff and the
      // session's bytes come back after it.
      const expected = parked.get(sync.file.path)?.bytes ?? sync.file.source;
      let current: Buffer | undefined;
      try {
        current = fs.readFileSync(sync.absolute);
      } catch {
        current = undefined;
      }
      if (current === undefined) {
        fs.rmSync(temp, { force: true });
        return {
          state: "behind",
          detail: `${sync.file.path} was removed after the snapshot; not resurrected`,
        };
      }
      if (!current.equals(expected)) {
        parkFile(sync.file.path, sync.absolute, current);
      }
      try {
        fs.renameSync(temp, sync.absolute);
      } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
      }
    }
    // What each parked path holds from here on: the bytes this sync left, which
    // is the only state restoreParked() will overwrite.
    for (const [parkedPath, item] of parked) {
      const sync = syncs.find(
        (candidate) => candidate.file.path === parkedPath,
      );
      if (sync?.write === true) {
        item.landed = sync.desired ?? null;
      } else {
        try {
          item.landed = fs.readFileSync(item.absolute);
        } catch {
          item.landed = null;
        }
      }
    }
    // index == worktree == tip: the ff may then move those paths.
    for (const sync of syncs) {
      if (sync.entry === undefined) {
        retryOnIndexLock(
          () =>
            gitOrThrow(
              ["update-index", "--force-remove", "--", sync.file.path],
              { cwd: options.repoRoot },
            ),
          sleep,
        );
      } else {
        const entry = sync.entry;
        retryOnIndexLock(
          () =>
            gitOrThrow(
              [
                "update-index",
                "--add",
                "--cacheinfo",
                `${entry.mode},${entry.sha},${sync.file.path}`,
              ],
              { cwd: options.repoRoot },
            ),
          sleep,
        );
      }
    }
  } catch (error) {
    // The push already landed: never throw the run away after the fact, and
    // never leave the parked bytes in the path.
    restoreParked();
    return {
      state: "behind",
      detail: `the checkout could not be staged (${(error as Error).message}); run git merge --ff-only ${tip.slice(0, 12)} by hand`,
    };
  }
  let stderr = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const merge = git(["merge", "--ff-only", "--quiet", tip], {
      cwd: options.repoRoot,
    });
    if (merge.status === 0) {
      const kept = [...parked.keys()];
      restoreParked();
      return kept.length === 0
        ? { state: "fast-forwarded" }
        : { state: "fast-forwarded", kept };
    }
    stderr = merge.stderr.trim();
    if (!/index\.lock/i.test(stderr)) break;
    sleep(100);
  }
  // Undo the staging: the checkout goes back to what it held, never worse.
  let resetError = "";
  if (carried.length > 0) {
    const reset = git(
      ["reset", "--quiet", "--", ...carried.map((file) => file.path)],
      { cwd: options.repoRoot },
    );
    if (reset.status !== 0) {
      resetError = `; the staged paths could not be unstaged (${reset.stderr.trim() || "git reset failed"})`;
    }
  }
  restoreParked();
  return {
    state: "behind",
    detail:
      (stderr.split("\n").find((line) => line.trim().length > 0) ??
        "merge declined") + resetError,
  };
}

/**
 * Refuse a land whose attribute source this git cannot name.
 *
 * git reads .gitattributes from the tree being read only from 2.41
 * (GIT_ATTR_SOURCE). Older git reads the checkout's: if the base changes
 * .gitattributes, the base's blobs would be read with the wrong attributes —
 * a pointer merged as note text, a new text/eol not applied — and the
 * checkout's bytes would be stored under a tree that disagrees. That is not a
 * path a resolution can fix, so it is a LandError with the one remedy that
 * works: fast-forward the checkout (or use a newer git) and land again.
 */
function requireSameAttributes(
  root: string,
  checkout: string,
  base: string,
): void {
  if (attrSourceAvailable(root) || checkout === base) return;
  const attributesAt = (rev: string): string =>
    [...readTree(root, rev)]
      .filter(([repoPath]) => path.basename(repoPath) === ".gitattributes")
      .map(([repoPath, entry]) => `${repoPath} ${entry.sha}`)
      .sort()
      .join("\n");
  if (attributesAt(checkout) === attributesAt(base)) return;
  throw new LandError(
    `git ${gitVersion(root).text} reads .gitattributes from the checkout, and ${base.slice(0, 12)} changes them; fast-forward the checkout first (git merge --ff-only ${base.slice(0, 12)}) or use git ${ATTR_SOURCE_GIT_FLOOR} or newer, then land again`,
  );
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
  const excludedRoots = neverCarried(options);
  // Every land is also the reclaim pass for the runs that stopped coming
  // back: a private state older than ABANDONED_STATE_AGE_MS is deleted here.
  // Best-effort and outside the attempt loop: a reclaim error never fails
  // the land, and the run being landed (a --continue, above all) keeps its
  // state until this land completes.
  reclaimAbandonedStates(options, { run: options.run, now: now() });
  // One filter-config snapshot per land (review round 2, R2): a path whose
  // attribute names an unconfigured driver is stored raw by git, so every
  // read/write below must see the same set.
  const filterDrivers = readFilterDrivers(options.repoRoot);
  try {
    let lastPush: PushOutcome | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const base = fetchBase(options);
      const checkoutHead = headCommit(options.repoRoot) ?? base.sha;
      requireSameAttributes(options.repoRoot, checkoutHead, base.sha);
      const plan = planAutocommit({
        root: options.repoRoot,
        baseTree: readTree(options.repoRoot, base.sha),
        baseCommit: base.sha,
        excludedRoots,
        skipRecentSeconds: options.skipRecentSeconds,
        checkoutHead,
        overrides: options.overrides,
        insideVault: (repoPath) => insideVault(options.prefix, repoPath),
        now: now().getTime(),
        filterDrivers,
      });
      if (plan.conflicts.length > 0) {
        blockOnConflicts(
          options,
          attempt,
          base.sha,
          plan.conflicts.map((conflict) =>
            fromAutocommitConflict(conflict, options.scratchDir),
          ),
          plan.conflicts,
          plan.resolved,
        );
      }
      const a = buildCommitA(options, base.sha, plan, identity, indexDir);
      const b = buildCommitB(
        options,
        a.commit,
        opsFile,
        identity,
        indexDir,
        filterDrivers,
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
        // There is nothing to land, but the checkout may still be behind the
        // base (a refused ff last run, or a clean checkout another session
        // moved): catch it up now instead of reporting "already-at-tip".
        const checkout = syncCheckout(
          options,
          base.sha,
          [],
          new Map(),
          new Map(),
          sleep,
        );
        // The run is complete without this attempt having to push: its ops
        // (or another session's copy of them) are already on the base, so
        // the state a blocked attempt left can never be continued into
        // anything. Drop it with the landed case below.
        forgetRunState(options, options.run);
        return {
          status: "nothing-to-land",
          sha: base.sha,
          base: base.sha,
          baseSource: base.source,
          commitA: a.commit,
          carried: plan.carried,
          skipped: plan.skipped,
          applied: b.applied,
          checkout,
          attempts: attempt,
          ignoredResolutions: options.ignoredResolutions ?? [],
        };
      }
      options.beforePush?.(attempt);
      const push = attemptLand(options, b.commit);
      if (push.ok) {
        const headBefore = headCommit(options.repoRoot);
        let checkout: CheckoutOutcome;
        try {
          checkout = syncCheckout(
            options,
            b.commit,
            plan.carried,
            readTree(options.repoRoot, b.commit),
            b.written,
            sleep,
          );
        } catch (error) {
          // The push already landed: a post-push read must not turn a landed
          // run into an error (and hide the sha from the report).
          checkout = {
            state: "behind",
            detail: `the landed tree could not be read (${(error as Error).message}); run git merge --ff-only ${b.commit.slice(0, 12)} by hand`,
          };
        }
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
            sleep(jitter());
            continue;
          }
          throw new LandError(
            `land gave up after ${maxAttempts} attempts: ${lastPush.stderr}`,
          );
        }
        // A successful land keeps no state for the run. Writing a
        // "landed" phase was pure leak: nothing read it (--continue refuses
        // a non-conflict state, and the previous boundary comes from the
        // commit trailers), while every pi-napkin auto-distill run has a
        // fresh run id, so napkin-land/ grew one directory per run forever.
        // Removing the directory -- rather than only skipping the write --
        // is what also drops the state a blocked attempt left behind.
        forgetRunState(options, options.run);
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
          ignoredResolutions: options.ignoredResolutions ?? [],
        };
      }
      lastPush = push;
      if (!push.rejected) {
        throw new LandError(`git push failed: ${push.stderr}`);
      }
      if (attempt < maxAttempts) sleep(jitter());
    }
    throw new LandError(
      `land gave up after ${maxAttempts} rejected pushes: ${lastPush?.stderr ?? "unknown error"}`,
    );
  } finally {
    fs.rmSync(indexDir, { recursive: true, force: true });
  }
}

/**
 * Resolve --continue from the private state and the scratch resolutions.
 *
 * The run id names the private file under the git common dir; every fact
 * that decides a commit (boundary, origin, branch, base, attempt, the
 * conflict list and its side pins) is read from there. The scratch supplies
 * only the `.resolved` bytes the agent wrote, each checked against the
 * pinned sides.
 */
export function continueOptions(options: LandOptions): LandOptions {
  const run = options.run;
  if (run === undefined || run.trim().length === 0) {
    throw new LandError(
      "the run id is required to resume a land; the printed command carries --run <id>",
    );
  }
  const stateFile = landStatePath(options, run);
  const state = readState(options, run);
  if (state === undefined) {
    throw new LandError(
      `no private land state at ${stateFile} for run "${run}"; a land whose .git state was removed cannot be resumed — restart the land`,
    );
  }
  if (state.phase !== "conflict") {
    throw new LandError(
      `the private land state at ${stateFile} is "${state.phase}", not a conflict; nothing to continue`,
    );
  }
  if (state.run !== run) {
    throw new LandError(
      `the private land state at ${stateFile} names run "${state.run ?? "-"}", not "${run}"`,
    );
  }
  if (
    canonicalPath(state.repoRoot) !== canonicalPath(options.repoRoot) ||
    state.prefix !== options.prefix
  ) {
    throw new LandError(
      `the private state was written for ${state.repoRoot} (prefix "${state.prefix}"), not ${options.repoRoot} (prefix "${options.prefix}"); refusing`,
    );
  }
  // The scratch holds the sides and the resolutions, so it must be the one
  // the blocked land recorded; the value itself is land's, not the child's.
  // Both sides resolve physically: a state written before #138 records the
  // caller's spelling (and the printed --continue command carries it), so
  // comparing the spellings would refuse the scratch the state itself names.
  const stateScratch = canonicalPath(state.scratch);
  if (stateScratch !== canonicalPath(options.scratchDir)) {
    throw new LandError(
      `the private state names scratch ${state.scratch}, not ${options.scratchDir}; pass the scratch the blocked land used`,
    );
  }
  const stateOps = path.resolve(state.ops);
  const cliOps =
    options.opsPath.length > 0 ? path.resolve(options.opsPath) : undefined;
  if (cliOps !== undefined && cliOps !== stateOps) {
    throw new LandError(
      `the private state names ops ${state.ops}, not ${options.opsPath}; refusing`,
    );
  }
  if (
    state.origin !== options.origin ||
    state.defaultBranch !== options.defaultBranch
  ) {
    throw new LandError(
      `the private state was written for ${state.origin}/${state.defaultBranch}, not ${options.origin}/${options.defaultBranch}; pass the same --origin and --default-branch`,
    );
  }
  if (
    state.through !== undefined &&
    options.through !== undefined &&
    options.through !== state.through
  ) {
    throw new LandError(
      `this run pinned the boundary "${state.through}", not "${options.through}"; pass --through ${shellWord(state.through)}`,
    );
  }
  // The boundary lives in the private state now: a bare --continue restores
  // it, and the child-writable scratch can never supply or alter one.
  const through = state.through ?? options.through;
  const summary = options.summary ?? state.summary;
  const label = options.label ?? state.label;
  requireSingleLine(run, "run");
  if (summary !== undefined) requireSingleLine(summary, "summary");
  if (through !== undefined) requireSingleLine(through, "through");
  requireSingleLine(label, "label");
  const overrides = new Map<string, ResolutionOverride>();
  const missing: string[] = [];
  for (const conflict of state.conflicts) {
    if (conflict.kind !== "merge") continue;
    // A re-conflict means a resolution was refused; without the refused
    // digest the private state cannot prove this .resolved is a rewrite, so
    // it is never accepted on the strength of a deleted field.
    if (
      conflict.reason !== "merge" &&
      conflict.reason !== "binary" &&
      conflict.reason !== "delete-modify" &&
      conflict.reason !== "filter-failed" &&
      conflict.refusedSha === undefined
    ) {
      throw new LandError(
        `the private state records a ${conflict.reason} re-conflict for ${conflict.path} without the refused resolution digest; restart the land`,
      );
    }
    // The agent reads the sides; a changed side invalidates any resolution
    // written against it. The pins are land's, the bytes are the child's.
    const pins = conflict.sideSha;
    if (pins === undefined) {
      throw new LandError(
        `the private state has no side pins for ${conflict.path}; restart the land`,
      );
    }
    for (const sideName of ["base", "ours", "theirs"] as const) {
      const expected = pins[sideName];
      if (expected === undefined) continue;
      const sideFile = conflictSide(stateScratch, conflict.path, sideName);
      let actual: string;
      try {
        actual = digest(fs.readFileSync(sideFile));
      } catch {
        throw new LandError(
          `the ${sideName} side for ${conflict.path} is missing (${sideFile}); restart the land`,
        );
      }
      if (actual !== expected) {
        throw new LandError(
          `the ${sideName} side for ${conflict.path} changed after the conflict was recorded; refusing the resolution`,
        );
      }
    }
    const side = conflictSide(stateScratch, conflict.path, "resolved");
    const content = readResolution(side, conflict.path, options, conflict);
    if (content === undefined) {
      missing.push(side);
      continue;
    }
    overrides.set(conflict.path, {
      content,
      baseSha: conflict.baseSha,
      theirsSha: conflict.theirsSha,
      refusedSha: conflict.refusedSha,
    });
  }
  if (missing.length > 0) {
    throw new LandError(
      `write the resolution(s) first:\n  ${missing.join("\n  ")}`,
    );
  }
  // land reads only the .resolved files this conflict list names. An
  // unlisted one is never read, so it cannot change what lands; refusing it
  // would wedge a run the fence gives no rm. Report the stale files once.
  const known = new Set(
    state.conflicts
      .filter((conflict) => conflict.kind === "merge")
      .map((conflict) => conflict.path),
  );
  const root = conflictsDir(stateScratch);
  const ignored: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".resolved")) continue;
      const repoPath = path
        .relative(root, full)
        .split(path.sep)
        .join("/")
        .slice(0, -".resolved".length);
      if (!known.has(repoPath)) {
        ignored.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  ignored.sort();
  return {
    ...options,
    opsPath: stateOps,
    scratchDir: stateScratch,
    run,
    summary,
    label,
    through,
    chat: state.chat ?? options.chat,
    chatId: state.chatId ?? options.chatId,
    skipRecentSeconds: state.skipRecentSeconds,
    overrides,
    ignoredResolutions: ignored,
  };
}

function readResolution(
  file: string,
  repoPath: string,
  options: LandOptions,
  conflict: LandStateConflict,
): Buffer | undefined {
  let content: Buffer;
  try {
    // A resolution is a regular file; a symlink would read a target the
    // agent cannot write here (and is not one of the recorded sides).
    if (!fs.lstatSync(file).isFile()) {
      throw new LandError(
        `${file} is not a regular file; refusing the resolution`,
      );
    }
    content = fs.readFileSync(file);
  } catch (error) {
    if (error instanceof LandError) throw error;
    return undefined;
  }
  if (!insideVault(options.prefix, repoPath)) {
    throw new LandError(
      `${repoPath} is outside the vault; refusing the resolution`,
    );
  }
  if (conflict.reason === "binary") {
    // The sides are not text: the resolution is raw bytes, kept verbatim.
    return content;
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
  skipped: SkippedFile[];
  conflicts: Array<{ path: string; reason: string }>;
  previous: {
    commit: string;
    run?: string;
    through?: string;
  } | null;
  pending?: LandState;
}

/**
 * Trailers of the newest commit in history that carries them, or of the
 * newest commit of one run when `onlyRun` is given (Q5: several lands may
 * be in flight, so "the newest" is not necessarily this run's boundary).
 */
export function previousDistill(
  repoRoot: string,
  tip: string,
  onlyRun?: string,
): LandStatus["previous"] {
  // Let git find the candidates (no 200-commit ceiling), then read each
  // body with its own call. The old in-band %x1f/%x1e framing was forgeable
  // through ops.summary: free text is never a record separator.
  const list = git(
    [
      "log",
      "-n",
      "20",
      "--format=%H",
      "--grep=^Distill-",
      "--extended-regexp",
      tip,
      "--",
    ],
    { cwd: repoRoot },
  );
  if (list.status !== 0) return null;
  for (const line of list.stdout.toString("utf-8").split("\n")) {
    const commit = line.trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) continue;
    const shown = git(["show", "-s", "--format=%B", commit], {
      cwd: repoRoot,
    });
    if (shown.status !== 0) continue;
    // Trailer lines are read only from the LAST paragraph: that is git's
    // own trailer block, so a forged line in a commit (a) body cannot
    // become a boundary.
    const body = shown.stdout.toString("utf-8");
    const paragraphs = body.trim().split(/\n[ \t]*\n/);
    const trailers = paragraphs[paragraphs.length - 1] ?? "";
    const run = /^Distill-Run: (.+)$/m.exec(trailers)?.[1]?.trim();
    const through = /^Distill-Through: (.+)$/m.exec(trailers)?.[1]?.trim();
    if (run === undefined && through === undefined) continue;
    // A historical commit can hold U+2028 or a C0 control even though this
    // build refuses to write one: such a record is not a boundary.
    if (
      (run !== undefined && hasControlCharacter(run)) ||
      (through !== undefined && hasControlCharacter(through))
    ) {
      continue;
    }
    if (onlyRun !== undefined && run !== onlyRun) continue;
    if (revParse(repoRoot, commit) === undefined) continue;
    return { commit, run, through };
  }
  return null;
}

/** The blocked run in the private state, when a run id is known. */
function pendingConflict(options: LandOptions): LandState | undefined {
  if (options.run === undefined || options.run.trim().length === 0) {
    return undefined;
  }
  const state = readState(options, options.run);
  return state?.phase === "conflict" ? state : undefined;
}

export function landStatus(options: LandOptions, fetch = true): LandStatus {
  const base = fetchBase({ ...options, fetch });
  const checkoutHead = headCommit(options.repoRoot);
  // --status must refuse exactly what land would: below git 2.41 a base that
  // changes .gitattributes is a LandError here too, never a plan read with
  // the checkout's stale attributes (review round 2, R1).
  requireSameAttributes(options.repoRoot, checkoutHead ?? base.sha, base.sha);
  const branch = currentBranch(options.repoRoot);
  const plan = planAutocommit({
    root: options.repoRoot,
    baseTree: readTree(options.repoRoot, base.sha),
    baseCommit: base.sha,
    excludedRoots: neverCarried(options),
    skipRecentSeconds: options.skipRecentSeconds,
    insideVault: (repoPath) => insideVault(options.prefix, repoPath),
    checkoutHead: checkoutHead ?? base.sha,
    filterDrivers: readFilterDrivers(options.repoRoot),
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
      dirty: statusEntries(options.repoRoot).length,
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
    previous: previousDistill(options.repoRoot, base.sha, options.run),
    pending: pendingConflict(options),
  };
}
