import { spawnSync } from "node:child_process";
import { LandError } from "./land-error.js";

/**
 * A minimal, shell-free git runner plus the plumbing land needs.
 *
 * Every call names its own environment so a temporary index
 * (GIT_INDEX_FILE) reaches exactly the commands that must use it, and no
 * command ever inherits a repository from the process cwd by accident: the
 * caller passes an explicit cwd and the repo is the one that contains it.
 */
/** The stdout cap, named so a blob's overrun is diagnosable. */
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The oldest git land can read a path through its filters with:
 * `cat-file --filters` appears in the 2.11 documentation (v2.10.0's
 * git-cat-file.txt has no such option, v2.11.0's does), and
 * `hash-object --path` is older. Below it an unfiltered path is still read
 * byte-for-byte and a filtered one is refused, never read raw.
 */
export const FILTERED_GIT_FLOOR = "2.11";

/**
 * The oldest git whose attributes can come from a tree instead of the
 * checkout: `git --attr-source=<tree>` shipped in 2.41 ("a new way to have
 * any command read attributes not from the working tree but from the given
 * tree object", Documentation/RelNotes/2.41.0.txt). The equivalent
 * GIT_ATTR_SOURCE variable is documented in git(1) at v2.41.0's git.txt and
 * absent from v2.40.0's, so 2.41 is the floor for the env var land sets too
 * (the review's "2.41 or 2.42" was inconsistent; v2.42.0 adds nothing here).
 * Below it, land reads the checkout's attributes and refuses a base whose
 * .gitattributes differ (see requireSameAttributes).
 */
export const ATTR_SOURCE_GIT_FLOOR = "2.41";

export interface GitResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

export interface GitRunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: Buffer | string;
}

/** Run git with no shell, capturing stdout as bytes (blobs are bytes). */
export function git(
  args: readonly string[],
  options: GitRunOptions,
): GitResult {
  const result = spawnSync("git", args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    input: options.input,
    maxBuffer: MAX_BUFFER,
    encoding: null,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    const reason =
      code === "ENOBUFS"
        ? `output larger than the ${MAX_BUFFER / (1024 * 1024)} MiB cap`
        : `could not start: ${result.error.message}`;
    throw new Error(`git ${args.join(" ")}: ${reason}`);
  }
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: (result.stderr ?? Buffer.alloc(0)).toString("utf-8"),
  };
}

export class GitError extends Error {
  readonly args: readonly string[];
  readonly status: number;
  readonly stderr: string;

  constructor(args: readonly string[], result: GitResult) {
    super(
      `git ${args.join(" ")} failed (${result.status}): ${result.stderr.trim()}`,
    );
    this.name = "GitError";
    this.args = args;
    this.status = result.status;
    this.stderr = result.stderr;
  }
}

/** Run git and throw on a non-zero status. */
export function gitOrThrow(
  args: readonly string[],
  options: GitRunOptions,
): GitResult {
  const result = git(args, options);
  if (result.status !== 0) throw new GitError(args, result);
  return result;
}

export interface GitVersion {
  major: number;
  minor: number;
  /** `MAJOR.MINOR`, or the raw line when it cannot be parsed. */
  text: string;
}

let probedVersion: GitVersion | undefined;

function parseVersion(raw: string): GitVersion {
  const match = /(\d+)\.(\d+)/.exec(raw);
  return {
    major: match === null ? 0 : Number.parseInt(match[1], 10),
    minor: match === null ? 0 : Number.parseInt(match[2], 10),
    text: match === null ? raw.trim() || "unknown" : `${match[1]}.${match[2]}`,
  };
}

/**
 * The git binary's version, probed once per process: it does not change
 * under a run, and land asks more than once (the filter floor, the
 * attribute source, and every refusal message).
 */
export function gitVersion(cwd: string): GitVersion {
  if (probedVersion !== undefined) return probedVersion;
  probedVersion = parseVersion(
    git(["version"], { cwd }).stdout.toString("utf-8"),
  );
  return probedVersion;
}

/**
 * Test seam: pretend the git binary is this version, so the floors this
 * host's git is far above (2.11, 2.41) are exercised. Call with undefined to
 * probe again.
 *
 * `__` names it as a test-only export. The probe itself is cached for the
 * life of the process (see `gitVersion`): a long-lived process such as
 * auto-distill keeps the version it first saw, so a git upgraded under it is
 * noticed only after a restart.
 */
export function __setGitVersionForTest(version: string | undefined): void {
  probedVersion = version === undefined ? undefined : parseVersion(version);
}

function atLeast(version: GitVersion, floor: string): boolean {
  const [major, minor] = floor
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  return (
    version.major > major || (version.major === major && version.minor >= minor)
  );
}

/** True when `cat-file --filters` and `hash-object --path` exist. */
export function filtersAvailable(cwd: string): boolean {
  return atLeast(gitVersion(cwd), FILTERED_GIT_FLOOR);
}

/** True when attributes can be read from a tree (GIT_ATTR_SOURCE). */
export function attrSourceAvailable(cwd: string): boolean {
  return atLeast(gitVersion(cwd), ATTR_SOURCE_GIT_FLOOR);
}

/** The GIT_ATTR_SOURCE env for a rev, when this git supports it. */
function attrEnv(
  cwd: string,
  source: string | undefined,
): NodeJS.ProcessEnv | undefined {
  if (source === undefined || !attrSourceAvailable(cwd)) return undefined;
  return { GIT_ATTR_SOURCE: source };
}

/** The repository that contains `dir`: its worktree root and the prefix. */
export interface Repo {
  /** Absolute path of the checkout root (the worktree root). */
  root: string;
  /** Path of `dir` inside the checkout, "" or "sub/" (slash-terminated). */
  prefix: string;
  /** Absolute path of the git directory (git rev-parse --absolute-git-dir). */
  gitDir: string;
  /** Absolute path of the shared git dir (worktrees share their refs). */
  commonDir: string;
}

export function resolveRepo(dir: string): Repo {
  const inside = git(["rev-parse", "--is-inside-work-tree"], { cwd: dir });
  if (inside.status !== 0 || inside.stdout.toString().trim() !== "true") {
    throw new Error(`${dir} is not inside a git work tree`);
  }
  const root = gitOrThrow(["rev-parse", "--show-toplevel"], { cwd: dir })
    .stdout.toString()
    .trim();
  const prefix = gitOrThrow(["rev-parse", "--show-prefix"], { cwd: dir })
    .stdout.toString()
    .trim();
  const gitDir = gitOrThrow(["rev-parse", "--absolute-git-dir"], { cwd: dir })
    .stdout.toString()
    .trim();
  const commonDir = gitOrThrow(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: dir },
  )
    .stdout.toString()
    .trim();
  return { root, prefix, gitDir, commonDir };
}

/** Resolve a revision to a commit sha, or undefined when it does not exist. */
export function revParse(cwd: string, ref: string): string | undefined {
  const result = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
  });
  if (result.status !== 0) return undefined;
  const sha = result.stdout.toString().trim();
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

/** True when the named remote exists. */
export function hasRemote(cwd: string, name: string): boolean {
  const result = git(["remote"], { cwd });
  if (result.status !== 0) return false;
  return result.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .includes(name);
}

/** The remote's default branch, from refs/remotes/<remote>/HEAD when known. */
export function remoteDefaultBranch(
  cwd: string,
  remote: string,
): string | undefined {
  const result = git(
    ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`],
    {
      cwd,
    },
  );
  if (result.status !== 0) return undefined;
  const ref = result.stdout.toString().trim();
  const prefix = `${remote}/`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

/** One entry of a tree: its mode and blob sha. */
export interface TreeEntry {
  mode: string;
  sha: string;
}

/** Read a tree into a path -> entry map, recursively (blobs only). */
export function readTree(cwd: string, treeish: string): Map<string, TreeEntry> {
  const result = gitOrThrow(["ls-tree", "-r", "-z", "--full-tree", treeish], {
    cwd,
  });
  const entries = new Map<string, TreeEntry>();
  for (const record of result.stdout.toString("utf-8").split("\0")) {
    if (record.length === 0) continue;
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, sha] = record.slice(0, tab).split(" ");
    if (type !== "blob") continue;
    entries.set(record.slice(tab + 1), { mode, sha });
  }
  return entries;
}

/** Read a blob's bytes verbatim; undefined when the path is missing. */
export function readBlob(
  cwd: string,
  treeish: string,
  path: string,
): Buffer | undefined {
  const result = git(["cat-file", "blob", `${treeish}:${path}`], { cwd });
  if (result.status !== 0) return undefined;
  return result.stdout;
}

/** What one path's attributes say about its bytes. */
export interface PathAttributes {
  /** The `filter` driver name, or git's "set"/"unset"/"unspecified". */
  filter?: string;
  /** The `text` attribute: "auto", "set", "unset" or a value. */
  text?: string;
  /** The `eol` attribute: "lf", "crlf" or a value. */
  eol?: string;
}

/**
 * True when git converts or filters this path's bytes at all. A path with no
 * such attribute is read and hashed byte-for-byte, exactly as before #139:
 * no filter process, no end-of-line conversion, no extra spawn.
 */
export function usesFilters(attributes: PathAttributes | undefined): boolean {
  if (attributes === undefined) return false;
  return [attributes.filter, attributes.text, attributes.eol].some(
    (value) => value !== undefined && value !== "unspecified",
  );
}

/** The filter driver the path names, when it names one. */
export function filterName(
  attributes: PathAttributes | undefined,
): string | undefined {
  const value = attributes?.filter;
  if (value === undefined || value === "unspecified" || value === "unset") {
    return undefined;
  }
  return value;
}

/**
 * The filter drivers this checkout configures, snapshot once per land with
 * one `git config -z --get-regexp ^filter\.` call.
 */
export interface FilterDrivers {
  /** True when `filter.<name>.clean` or `.process` is set non-empty. */
  configured(name: string): boolean;
}

/**
 * Read the configured filter drivers.
 *
 * An attribute may name a driver this machine never configured (a fresh
 * checkout that has git-lfs's .gitattributes but never ran `git lfs
 * install`). git ignores an undefined driver SILENTLY: `hash-object --path`
 * stores the raw bytes and `cat-file --filters` returns them, both with exit
 * 0 and empty stderr. That is #139 itself, so a filter name must resolve to a
 * non-empty clean or process command before land trusts git's conversion
 * (`filterNotConfigured`).
 */
export function readFilterDrivers(cwd: string): FilterDrivers {
  // -z output is "key\nvalue\0" per record, so a value holding spaces (or a
  // newline in a shell snippet) never splits the key.
  const result = git(["config", "-z", "--get-regexp", "^filter\\."], { cwd });
  if (result.status !== 0 && result.status !== 1) {
    throw new LandError(
      `cannot read the checkout's git filter configuration (git config exited ${result.status}): ${result.stderr.trim() || "no output"}; fix it (git lfs install, or git config filter.<name>.clean ...), then land again`,
    );
  }
  const drivers = new Set<string>();
  if (result.status === 0) {
    for (const record of result.stdout.toString("utf-8").split("\0")) {
      const newline = record.indexOf("\n");
      if (newline === -1) continue;
      const key = record.slice(0, newline);
      const value = record.slice(newline + 1).trim();
      if (value.length === 0) continue;
      const match = /^filter\.(.+)\.(?:clean|process)$/.exec(key);
      if (match !== null) drivers.add(match[1]);
    }
  }
  return { configured: (name: string) => drivers.has(name) };
}

/**
 * Why a named filter cannot be trusted, or undefined when it is configured.
 * A path with only `text`/`eol` attributes names no driver and is unaffected.
 */
export function filterNotConfigured(
  attributes: PathAttributes | undefined,
  drivers: FilterDrivers,
): string | undefined {
  const name = filterName(attributes);
  if (name === undefined || drivers.configured(name)) return undefined;
  return `the filter driver "${name}" is not configured in this checkout (run git lfs install, or configure filter.${name}.clean)`;
}

/**
 * Read `filter`, `text` and `eol` for many paths in one git call. One batch
 * per tree keeps a vault with thousands of carried paths at a constant number
 * of spawns (never one per file): a land takes at most five batches (the
 * plan's worktree, HEAD and base, commit (b)'s tree, and the sync's tip).
 * The round-2 review's 35k-note LFS world measured two to three per land.
 *
 * With `source` the .gitattributes of that commit or tree is read (git
 * 2.41+); without it git reads the checkout's, which is what `git add` uses.
 */
export function readAttributes(
  cwd: string,
  paths: readonly string[],
  options: { source?: string } = {},
): Map<string, PathAttributes> {
  const unique = [...new Set(paths)];
  const attributes = new Map<string, PathAttributes>();
  if (unique.length === 0) return attributes;
  if (options.source !== undefined && !attrSourceAvailable(cwd)) {
    throw new LandError(
      `git ${gitVersion(cwd).text} cannot read attributes from ${options.source.slice(0, 12)}; GIT_ATTR_SOURCE needs git ${ATTR_SOURCE_GIT_FLOOR} or newer. Fast-forward the checkout so its .gitattributes match the tree being read, or upgrade git, then land again.`,
    );
  }
  const args = ["check-attr", "--stdin", "-z"];
  if (options.source !== undefined) args.push(`--source=${options.source}`);
  args.push("filter", "text", "eol");
  let result: GitResult;
  try {
    result = gitOrThrow(args, {
      cwd,
      input: unique.map((repoPath) => `${repoPath}\0`).join(""),
    });
  } catch (error) {
    // Every attribute error is a land refusal with advice, never a bare
    // GitError that exits with the internal-error code.
    throw new LandError(
      `cannot read the git attributes of ${unique.length} path(s)${options.source === undefined ? "" : ` at ${options.source.slice(0, 12)}`}: ${(error as Error).message}; check the .gitattributes files (GIT_ATTR_SOURCE needs git ${ATTR_SOURCE_GIT_FLOOR}), then land again`,
    );
  }
  // -z output is a flat <path> NUL <attribute> NUL <value> NUL stream.
  const fields = result.stdout.toString("utf-8").split("\0");
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const repoPath = fields[index];
    if (repoPath.length === 0) continue;
    const attribute = fields[index + 1];
    const value = fields[index + 2];
    if (value === "unspecified") continue;
    let entry = attributes.get(repoPath);
    if (entry === undefined) {
      entry = {};
      attributes.set(repoPath, entry);
    }
    if (attribute === "filter" || attribute === "text" || attribute === "eol") {
      entry[attribute] = value;
    }
  }
  return attributes;
}

/**
 * git's own report of a filter that did not run. With
 * `filter.<name>.required` unset git falls back to the RAW bytes and exits
 * 0, so the status alone would read a pointer as if it were the note (and
 * `hash-object` would store raw bytes). The message is the signal, and it is
 * cheaper and truer than a second spawn: an identity clean filter is not a
 * failure, while a raw-hash comparison would call it one.
 */
export function filterFailure(stderr: string): string | undefined {
  const patterns = [
    /external filter '.*' failed/i,
    /could not read greeting from subprocess/i,
    /initialization for subprocess '.*' failed/i,
    /(?:clean|smudge) filter '?.*'? failed/i,
    /filter-process: .* failed/i,
  ];
  const line = stderr
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => patterns.some((pattern) => pattern.test(entry)));
  return line;
}

/** The driver a filter failure names: "smudge filter lfs", "subprocess 'git lfs filter-process'". */
function filterFromFailure(stderr: string): string {
  // Prefer git's own driver name: a shell reports the missing program first
  // ("external filter '/nonexistent/clean -- %f' failed"), and the fatal
  // line that follows names the attribute's driver.
  const named =
    /(?:clean|smudge) filter '([^']+)' failed/i.exec(stderr)?.[1] ??
    /subprocess '([^']+)'/i.exec(stderr)?.[1] ??
    /external filter '([^']+)'/i.exec(stderr)?.[1];
  if (named === undefined) return "named";
  return named.replace(/^git\s+/, "").replace(/\s+filter-process$/, "");
}

/** A filtered read: the worktree form, an absent path, or a real refusal. */
export type FilteredRead =
  | { kind: "content"; content: Buffer }
  | { kind: "missing" }
  | { kind: "filter-failed"; detail: string }
  | { kind: "unsupported"; detail: string };

/**
 * Read a blob the way the worktree would hold it: smudged and text-converted
 * through the path's attributes. `attrSource` names the commit or tree whose
 * .gitattributes apply (git 2.41+); without it git reads the checkout's.
 *
 * Every non-content outcome is explicit: a path a filter cannot produce
 * (git-lfs with a missing object) is refused by the caller as
 * `filter-failed` instead of being merged, replayed or written as pointer
 * text, and a git too old for `--filters` is named as such rather than
 * blamed on the filter.
 */
export function readBlobThroughFilters(
  cwd: string,
  treeish: string,
  path: string,
  options: { attrSource?: string } = {},
): FilteredRead {
  const version = gitVersion(cwd);
  if (!filtersAvailable(cwd)) {
    return {
      kind: "unsupported",
      detail: `git ${version.text} has no cat-file --filters; git ${FILTERED_GIT_FLOOR} or newer is needed to read ${path} through its filters`,
    };
  }
  let result: GitResult;
  try {
    result = git(["cat-file", "--filters", `${treeish}:${path}`], {
      cwd,
      env: attrEnv(cwd, options.attrSource),
    });
  } catch (error) {
    // A smudged blob over the stdout cap is refused, never half-read.
    return { kind: "filter-failed", detail: (error as Error).message };
  }
  const stderr = result.stderr.trim();
  if (/unknown (?:option|switch)/i.test(stderr)) {
    return {
      kind: "unsupported",
      detail: `git ${version.text} does not support cat-file --filters (git ${FILTERED_GIT_FLOOR} or newer): ${stderr}`,
    };
  }
  // Checked before the status: a required=false filter that failed exits 0
  // with the raw bytes, and appending them would corrupt the path.
  const failed = filterFailure(stderr);
  if (failed !== undefined) return { kind: "filter-failed", detail: failed };
  if (result.status !== 0) {
    if (/does not exist|exists on disk, but not in/i.test(stderr)) {
      return { kind: "missing" };
    }
    return {
      kind: "filter-failed",
      detail: stderr || `git cat-file --filters exited ${result.status}`,
    };
  }
  return { kind: "content", content: result.stdout };
}

/** A path's clean blob id, or why it could not be produced. */
export type CleanId =
  | { kind: "id"; id: string }
  | { kind: "failed"; detail: string };

/**
 * The blob id `git add` would store for these bytes, without writing the
 * object: the clean filter and text conversion run, and a filter that fell
 * back to the raw bytes is reported as a failure (see `filterFailure`).
 */
export function cleanBlobId(
  cwd: string,
  content: Buffer,
  repoPath: string,
  options: { attrSource?: string } = {},
): CleanId {
  const result = git(["hash-object", `--path=${repoPath}`, "--stdin"], {
    cwd,
    input: content,
    env: attrEnv(cwd, options.attrSource),
  });
  const failed = filterFailure(result.stderr);
  if (failed !== undefined) return { kind: "failed", detail: failed };
  if (result.status !== 0) {
    return {
      kind: "failed",
      detail: result.stderr.trim() || `git hash-object exited ${result.status}`,
    };
  }
  return { kind: "id", id: result.stdout.toString("utf-8").trim() };
}

/**
 * The blob id git would store for a file already on disk (the worktree's
 * clean form), without writing the object and without reading the smudged
 * blob into memory: git reads the file itself.
 */
export function cleanFileId(
  cwd: string,
  repoPath: string,
  options: { attrSource?: string } = {},
): CleanId {
  const result = git(["hash-object", `--path=${repoPath}`, "--", repoPath], {
    cwd,
    env: attrEnv(cwd, options.attrSource),
  });
  const failed = filterFailure(result.stderr);
  if (failed !== undefined) return { kind: "failed", detail: failed };
  if (result.status !== 0) {
    return {
      kind: "failed",
      detail: result.stderr.trim() || `git hash-object exited ${result.status}`,
    };
  }
  return { kind: "id", id: result.stdout.toString("utf-8").trim() };
}

/** The commit HEAD points at, or undefined on an unborn branch. */
export function headCommit(cwd: string): string | undefined {
  return revParse(cwd, "HEAD");
}

/** How many commits `range` (e.g. "HEAD..origin/main") holds. */
export function revListCount(cwd: string, range: string): number {
  const result = git(["rev-list", "--count", range], { cwd });
  if (result.status !== 0) return 0;
  return Number.parseInt(result.stdout.toString().trim(), 10) || 0;
}

/** A written blob: its id, and git's stderr for the filter check. */
export interface HashedObject {
  sha: string;
  stderr: string;
}

/**
 * Write bytes to the object database as `git add` would store them:
 * `--path` applies the path's attributes, so a clean filter (git-lfs) and
 * the text/eol conversion run. `attrSource` names the commit or tree whose
 * .gitattributes apply (git 2.41+). Without it the worktree bytes are raw.
 *
 * The stderr is returned even on success: a required=false filter that
 * failed leaves git exiting 0 with the raw bytes, and the caller must refuse
 * that blob (see `filterFailure`).
 */
export function hashObject(
  cwd: string,
  content: Buffer,
  repoPath: string,
  options: { attrSource?: string; attributes?: PathAttributes } = {},
): HashedObject {
  // `--path` applies the path's attributes: a clean filter (git-lfs) and the
  // text/eol conversion run. A path with no such attribute is hashed
  // byte-for-byte as before #139, even under core.autocrlf: passing --path
  // there would normalize line endings behind land's back (review round 2,
  // R4).
  const args = ["hash-object", "-w"];
  if (usesFilters(options.attributes)) args.push(`--path=${repoPath}`);
  args.push("--stdin");
  const result = gitOrThrow(args, {
    cwd,
    input: content,
    env: attrEnv(cwd, options.attrSource),
  });
  return {
    sha: result.stdout.toString().trim(),
    stderr: result.stderr.trim(),
  };
}

/** Point a temporary index at a tree. */
export function readTreeIntoIndex(
  cwd: string,
  indexPath: string,
  treeish: string,
): void {
  gitOrThrow(["read-tree", treeish], {
    cwd,
    env: { GIT_INDEX_FILE: indexPath },
  });
}

/** Stage one blob under a path in a temporary index. */
export function updateIndex(
  cwd: string,
  indexPath: string,
  mode: string,
  sha: string,
  path: string,
): void {
  gitOrThrow(
    ["update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`],
    {
      cwd,
      env: { GIT_INDEX_FILE: indexPath },
    },
  );
}

export function writeTree(cwd: string, indexPath: string): string {
  const result = gitOrThrow(["write-tree"], {
    cwd,
    env: { GIT_INDEX_FILE: indexPath },
  });
  return result.stdout.toString().trim();
}

export interface CommitIdentity {
  name: string;
  email: string;
}

/** The identity land commits with: the checkout's own, or a documented one. */
export function commitIdentity(cwd: string): CommitIdentity {
  const name = git(["config", "--get", "user.name"], { cwd });
  const email = git(["config", "--get", "user.email"], { cwd });
  return {
    name:
      name.status === 0 && name.stdout.toString().trim()
        ? name.stdout.toString().trim()
        : "napkin",
    email:
      email.status === 0 && email.stdout.toString().trim()
        ? email.stdout.toString().trim()
        : "napkin@localhost",
  };
}

/** Create a commit from a tree with the given parents and message. */
export function commitTree(
  cwd: string,
  tree: string,
  parents: readonly string[],
  message: string,
  identity: CommitIdentity,
): string {
  const args = ["commit-tree", tree];
  for (const parent of parents) args.push("-p", parent);
  args.push("-F", "-");
  const result = gitOrThrow(args, {
    cwd,
    input: message,
    env: {
      GIT_AUTHOR_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email,
      GIT_COMMITTER_NAME: identity.name,
      GIT_COMMITTER_EMAIL: identity.email,
    },
  });
  return result.stdout.toString().trim();
}

/** Entries of the checkout's working tree that are modified or untracked. */
export interface StatusEntry {
  path: string;
  /** "M" modified, "A" added (untracked), "D" deleted, "R" renamed, ... */
  code: string;
}

/**
 * Read the checkout's status with porcelain v1 -z: the XY code, then the
 * path. Renames and copies carry two paths; land never carries them (their
 * source is gone), so only the destination is recorded and the op is
 * reported as skipped.
 */
export function statusEntries(cwd: string): StatusEntry[] {
  const args = [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=no",
  ];
  let result: GitResult;
  try {
    result = gitOrThrow(args, { cwd });
  } catch (error) {
    // `git status` hashes a racy worktree file through its clean filter. A
    // missing filter program (git-lfs not installed while its driver is
    // configured) kills this very first spawn, so EVERY land fails, .md-only
    // included, with a bare GitError. Name the filter and its remedy instead
    // (review round 2, R3).
    if (error instanceof GitError) {
      const failure = filterFailure(error.stderr);
      if (failure !== undefined) {
        throw new LandError(
          `git status could not read the checkout through its "${filterFromFailure(error.stderr)}" filter: ${failure}; install the filter program (for git-lfs: git lfs install, or install git-lfs) and run land again`,
        );
      }
    }
    throw error;
  }
  const records = result.stdout.toString("utf-8").split("\0");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (code.startsWith("R") || code.startsWith("C")) {
      index += 1;
    }
    entries.push({ path, code });
  }
  return entries;
}

/** True when the checkout is on the named branch (detached is false). */
export function currentBranch(cwd: string): string | undefined {
  const result = git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd });
  if (result.status !== 0) return undefined;
  return result.stdout.toString().trim() || undefined;
}

/** True when `ancestor` is reachable from `descendant`. */
export function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): boolean {
  return (
    git(["merge-base", "--is-ancestor", ancestor, descendant], { cwd })
      .status === 0
  );
}

/**
 * A 3-way merge of three texts with git's own merge-file, in zdiff3 form.
 * Returns the merged bytes and whether the merge was clean.
 */
export interface MergeFileResult {
  clean: boolean;
  merged: string;
}

export function mergeFile(
  cwd: string,
  paths: { base: string; ours: string; theirs: string },
): MergeFileResult {
  const result = git(
    // git merge-file's positional order is <current> <base> <other>: it
    // applies (other - base) onto current. Land's sides are base = the
    // checkout's HEAD, ours = origin, theirs = the file on disk, so the
    // merge must be origin + (disk - HEAD) — NOT the other way round, which
    // would drop origin's edit (red-team #135 round 2).
    [
      "merge-file",
      "-p",
      "--zdiff3",
      "-L",
      "origin",
      "-L",
      "base",
      "-L",
      "checkout",
      paths.ours,
      paths.base,
      paths.theirs,
    ],
    { cwd },
  );
  // git merge-file's exit status is the number of conflicting hunks (0 =
  // clean), capped at 127: a note with two separate conflicts is still a
  // conflict to report, not a crash. 128+ (or a negative spawn status) is a
  // real error.
  if (result.status < 0 || result.status > 127) {
    throw new Error(
      `git merge-file failed (${result.status}): ${result.stderr.trim()}`,
    );
  }
  return {
    clean: result.status === 0,
    merged: result.stdout.toString("utf-8"),
  };
}
