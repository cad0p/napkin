import { spawnSync } from "node:child_process";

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

/**
 * Read a blob the way the worktree would hold it: smudged and text-converted
 * through the path's git attributes. Undefined when the path is missing, or
 * when a filter cannot produce the content — git-lfs with a missing object
 * makes the command exit non-zero, which is how land refuses a path instead
 * of merging or writing pointer text. (git falls back to the raw bytes and
 * exits 0 when an external filter merely exits non-zero, so this catches the
 * filter-process failure git-lfs reports, not every broken filter.)
 */
export function readBlob(
  cwd: string,
  treeish: string,
  path: string,
): Buffer | undefined {
  const result = git(["cat-file", "--filters", `${treeish}:${path}`], {
    cwd,
  });
  if (result.status !== 0) return undefined;
  return result.stdout;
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

/**
 * Write bytes to the object database and return the blob sha, as `git add`
 * would store them: `--path` applies the path's git attributes, so a clean
 * filter (git-lfs) and the text/eol conversion run. Without it the worktree
 * bytes are stored raw.
 */
export function hashObject(
  cwd: string,
  content: Buffer,
  repoPath: string,
): string {
  const result = gitOrThrow(
    ["hash-object", "-w", `--path=${repoPath}`, "--stdin"],
    {
      cwd,
      input: content,
    },
  );
  return result.stdout.toString().trim();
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
  const result = gitOrThrow(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=no"],
    { cwd },
  );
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
