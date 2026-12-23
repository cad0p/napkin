import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  attrSourceAvailable,
  cleanBlobId,
  FILTERED_GIT_FLOOR,
  type FilterDrivers,
  filterName,
  filterNotConfigured,
  filtersAvailable,
  gitVersion,
  mergeFile,
  type PathAttributes,
  readAttributes,
  readBlob,
  readBlobThroughFilters,
  readFilterDrivers,
  statusEntries,
  type TreeEntry,
  usesFilters,
} from "../utils/git.js";
import { isTextNote } from "./ops.js";

/**
 * Commit (a): the autocommit of the main checkout (r3 §9 Q2, #175).
 *
 * Every modified and untracked (never ignored) file the checkout holds,
 * from any session — not only this run's writes. Each path is applied as a
 * 3-way merge with the checkout's own HEAD blob as the base, so a checkout
 * that is behind origin still lands its changes instead of reverting
 * origin's. A real conflict is handed back, never guessed.
 *
 * Deliberately NOT carried: deletions (re-landing a deleted note is the
 * data-loss class), renames, the run's scratch directory, the vault's
 * .napkin config, symlinks and any path whose name holds a control
 * character (a newline in a name would forge commit-message trailers).
 * A path modified inside the recent window is skipped: it may still be
 * mid-write and lands next time.
 *
 * The bytes a carried path replaces on disk are kept as `source`: the
 * checkout sync writes the landed bytes only when the file still holds
 * exactly those, never over an edit made inside the push window.
 */
export interface CarriedFile {
  /** Path relative to the checkout root. */
  path: string;
  content: Buffer;
  /** "100644" or "100755", from the on-disk executable bit. */
  mode: string;
  /** The worktree bytes the plan merged against (never the vault's files). */
  source: Buffer;
  /** The path's worktree attributes: which filter its bytes go through. */
  attributes?: PathAttributes;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export type AutocommitConflictReason =
  | "merge"
  | "binary"
  | "delete-modify"
  | "filter-failed"
  | "base-moved"
  | "checkout-moved"
  | "stale-resolution";

/** One side of a conflict, as the scratch directory names it. */
export type ConflictSide = "base" | "ours" | "theirs";

export interface AutocommitConflict {
  path: string;
  /** The three sides, for the scratch directory (raw bytes). */
  base: Buffer;
  ours: Buffer;
  theirs: Buffer;
  /**
   * Sides this plan could not read through the path's filters. They are not
   * written as 0-byte files documented as the real sides; the scratch gets a
   * `<path>.<side>.unavailable` marker instead.
   */
  unavailable?: readonly ConflictSide[];
  /** zdiff3 output with markers, for the human report. */
  hunks: string;
  reason: AutocommitConflictReason;
  /** The base tree's blob for the path, when it has one. */
  oursSha?: string;
  /** The worktree bytes the conflict wrote as .theirs. */
  theirsSha?: string;
  /** A resolution digest that was refused: the same bytes are not fresh. */
  refusedSha?: string;
}

/** A --continue resolution for one conflicted path. */
export interface ResolutionOverride {
  content: Buffer;
  /** The base tree blob the resolution was written against. */
  baseSha?: string;
  /** The worktree bytes the conflict was written against. */
  theirsSha?: string;
  /** Set when these exact bytes were already refused once. */
  refusedSha?: string;
}

export interface AutocommitPlan {
  carried: CarriedFile[];
  skipped: SkippedFile[];
  conflicts: AutocommitConflict[];
  /** Paths whose --continue resolution this plan accepted (carried). */
  resolved: string[];
}

export interface PlanOptions {
  /** The checkout root. */
  root: string;
  /** Path -> entry of the base tree commit (a) sits on (repo-relative). */
  baseTree: Map<string, TreeEntry>;
  /** The base tree's commit: the rev its blobs are read through, with filters. */
  baseCommit: string;
  /** Absolute paths that are never carried (the run's scratch dir, .napkin). */
  excludedRoots: readonly string[];
  /** Modified within this many seconds: possibly mid-write, lands next time. */
  skipRecentSeconds: number;
  /** The checkout's HEAD commit, for the 3-way base. */
  checkoutHead: string;
  /** Resolutions from a --continue: checkout path -> content it must use. */
  overrides?: ReadonlyMap<string, ResolutionOverride>;
  /** False when a path is outside the vault and cannot be resolved. */
  insideVault?: (repoPath: string) => boolean;
  now?: number;
  /** The checkout's filter drivers, snapshotted once per land (R2). */
  filterDrivers?: FilterDrivers;
}

function isUnderAny(candidate: string, roots: readonly string[]): boolean {
  return roots.some(
    (root) => candidate === root || candidate.startsWith(root + path.sep),
  );
}

/** A content stamp for a worktree side (not a git object id). */
function contentSha(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** True when the checkout's copy of `absolute` is too young to trust. */
function tooRecent(absolute: string, seconds: number, now: number): boolean {
  try {
    const stat = fs.lstatSync(absolute);
    return (now - stat.mtimeMs) / 1000 < seconds;
  } catch {
    return true;
  }
}

/**
 * Plan commit (a). Reads the checkout and the two blob sets, and writes
 * nothing: the caller hashes the carried bytes into a temporary index.
 */
export function planAutocommit(options: PlanOptions): AutocommitPlan {
  const now = options.now ?? Date.now();
  const carried: CarriedFile[] = [];
  const skipped: SkippedFile[] = [];
  const conflicts: AutocommitConflict[] = [];
  const resolved: string[] = [];
  const inside = options.insideVault ?? (() => true);
  // A conflict outside the vault has no resolution path (readResolution
  // refuses it), so carrying it would dead-end every --continue. It stays a
  // dirty checkout file and lands in a later run.
  const conflicted = (conflict: AutocommitConflict): void => {
    if (!inside(conflict.path)) {
      skipped.push({
        path: conflict.path,
        reason: "outside the vault; left for its own session",
      });
      return;
    }
    conflicts.push(conflict);
  };
  const entries = statusEntries(options.root);
  const statusPaths = entries.map((entry) => entry.path);
  // One attribute batch per tree, never one spawn per file (#139 NIT): the
  // checkout's attributes decide how HEAD's blobs and the worktree's bytes
  // are compared and how the carried bytes are stored; the base tree's
  // decide how the origin side is read, so a pointer is smudged with the
  // attributes that declared it, not the checkout's stale ones (#139 MED).
  //
  // Below git 2.41 there is no way to read a tree's attributes: every
  // {source} read here falls back to the worktree's. requireSameAttributes
  // (run by both land and --status) has already refused the case where that
  // would be wrong, i.e. when .gitattributes actually differ between the
  // checkout and the base (review round 2, R1: an unguarded {source} threw a
  // bare Error for EVERY land on git 2.39/2.40, no .gitattributes included).
  const drivers = options.filterDrivers ?? readFilterDrivers(options.root);
  const treeAttributes = attrSourceAvailable(options.root);
  const worktreeAttributes = readAttributes(options.root, statusPaths);
  const headAttributes =
    treeAttributes &&
    (options.baseCommit !== options.checkoutHead ||
      statusPaths.some(
        (repoPath) => path.basename(repoPath) === ".gitattributes",
      ))
      ? readAttributes(options.root, statusPaths, {
          source: options.checkoutHead,
        })
      : worktreeAttributes;
  const baseAttributes =
    options.baseCommit === options.checkoutHead
      ? headAttributes
      : treeAttributes
        ? readAttributes(options.root, statusPaths, {
            source: options.baseCommit,
          })
        : worktreeAttributes;
  // The attributes a carried blob is stored with: the worktree's when it
  // declares them, else the base tree's (a base that adds
  // "assets/** filter=lfs" applies even while the checkout is stale).
  const writeAttributes = (repoPath: string): PathAttributes | undefined =>
    worktreeAttributes.get(repoPath) ?? baseAttributes.get(repoPath);

  /**
   * Read one side of a path: byte-for-byte without attributes, through the
   * filters and text conversion with them. A filter outcome is never folded
   * into "absent": a pointer merged as note text, or the worktree's bytes
   * carried over a pointer, is the #139 corruption.
   */
  const readSide = (
    treeish: string,
    repoPath: string,
    attributes: PathAttributes | undefined,
  ):
    | { kind: "content"; content: Buffer }
    | { kind: "missing" }
    | { kind: "failed"; detail: string } => {
    if (!usesFilters(attributes)) {
      const content = readBlob(options.root, treeish, repoPath);
      return content === undefined
        ? { kind: "missing" }
        : { kind: "content", content };
    }
    // git ignores an undefined filter driver: cat-file --filters would hand
    // back the raw bytes (a pointer read as note text). Refuse the path with
    // the install remedy instead (review round 2, R2).
    const unconfigured = filterNotConfigured(attributes, drivers);
    if (unconfigured !== undefined) {
      return { kind: "failed", detail: unconfigured };
    }
    const read = readBlobThroughFilters(options.root, treeish, repoPath, {
      attrSource: treeish,
    });
    if (read.kind === "content" || read.kind === "missing") return read;
    return { kind: "failed", detail: read.detail };
  };

  // A worktree rename shows as a deletion plus an untracked copy. The
  // deletion never leaves, so carrying the copy would duplicate the note:
  // the same bytes as a path this status deletes stay local.
  const deleted: Array<{ path: string; content: Buffer }> = [];
  for (const entry of entries) {
    if (!entry.code.includes("D") || entry.code.startsWith("R")) continue;
    const content = readSide(
      options.checkoutHead,
      entry.path,
      headAttributes.get(entry.path),
    );
    if (content.kind === "content") {
      deleted.push({ path: entry.path, content: content.content });
    }
  }
  for (const entry of entries) {
    const code = entry.code;
    // An unmerged index holds the conflict markers themselves (UU/AA/DD/...):
    // carrying it would push <<<<<<< to origin, the data-loss class.
    if (code.includes("U") || code === "AA" || code === "DD") {
      skipped.push({ path: entry.path, reason: "unmerged in the checkout" });
      continue;
    }
    if (code.includes("D") || code.startsWith("R") || code.startsWith("C")) {
      skipped.push({ path: entry.path, reason: "not a content change" });
      continue;
    }
    if (/[\n\r\0]/.test(entry.path)) {
      skipped.push({
        path: entry.path,
        reason: "the name holds a control character",
      });
      continue;
    }
    const absolute = path.join(options.root, entry.path);
    if (isUnderAny(absolute, options.excludedRoots)) {
      skipped.push({ path: entry.path, reason: "inside the run's scratch" });
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      skipped.push({ path: entry.path, reason: "unreadable" });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      skipped.push({ path: entry.path, reason: "not a regular file" });
      continue;
    }
    const mode = stat.mode & 0o111 ? "100755" : "100644";
    // Read once: every side below compares or reports these bytes, and a
    // file that cannot be read is skipped here, before any filter spawn.
    let working: Buffer;
    try {
      working = fs.readFileSync(absolute);
    } catch {
      skipped.push({ path: entry.path, reason: "unreadable" });
      continue;
    }
    const override = options.overrides?.get(entry.path);
    const oursEntry = options.baseTree.get(entry.path);
    const oursRead =
      oursEntry === undefined
        ? undefined
        : readSide(
            options.baseCommit,
            entry.path,
            baseAttributes.get(entry.path),
          );
    const baseRead = readSide(
      options.checkoutHead,
      entry.path,
      headAttributes.get(entry.path),
    );
    const ours = oursRead?.kind === "content" ? oursRead.content : undefined;
    const base = baseRead.kind === "content" ? baseRead.content : undefined;
    // A git-side read the path's filters could not produce (git-lfs with a
    // missing object, or a git too old for --filters) is not an absent side:
    // treating it as one merges the pointer with the note, or carries the
    // worktree bytes over a newer origin blob. Refuse the path instead.
    const unreadable =
      oursRead?.kind === "failed"
        ? oursRead.detail
        : baseRead.kind === "failed"
          ? baseRead.detail
          : undefined;
    if (unreadable !== undefined) {
      const unavailable: ConflictSide[] = [];
      if (base === undefined) unavailable.push("base");
      if (ours === undefined) unavailable.push("ours");
      conflicted({
        path: entry.path,
        base: base ?? Buffer.alloc(0),
        ours: ours ?? Buffer.alloc(0),
        theirs: working,
        hunks: [
          `${entry.path} cannot be read through its git filters at ${options.baseCommit.slice(0, 12)}: ${unreadable}`,
          "a missing git-lfs object is the usual cause; the checkout's copy is left untouched",
          "restore it (git lfs pull), then land again; a --continue needs a <path>.resolved with the note's bytes",
        ].join("\n"),
        reason: "filter-failed",
        oursSha: oursEntry?.sha,
        theirsSha: contentSha(working),
        unavailable,
      });
      continue;
    }
    if (override !== undefined) {
      // A --continue resolution is final, but only for the base it was
      // written against and the worktree side it saw. A path origin or the
      // checkout moved again needs a fresh conflict, never the older
      // resolution over the newer bytes. The refused resolution's own digest
      // is carried so the same .resolved cannot land on the next --continue;
      // only a rewritten file may pass.
      let disk: Buffer | undefined;
      try {
        disk = fs.readFileSync(absolute);
      } catch {
        disk = undefined;
      }
      const baseMatches =
        oursEntry === undefined
          ? override.baseSha === undefined
          : override.baseSha === oursEntry.sha;
      const theirsMatches =
        override.theirsSha === undefined ||
        (disk !== undefined && contentSha(disk) === override.theirsSha);
      const refusedAgain =
        override.refusedSha !== undefined &&
        contentSha(override.content) === override.refusedSha;
      if (!baseMatches || !theirsMatches || refusedAgain) {
        conflicted({
          path: entry.path,
          base: base ?? Buffer.alloc(0),
          ours: ours ?? Buffer.alloc(0),
          theirs: disk ?? override.content,
          hunks: [
            !baseMatches
              ? `the base moved since ${entry.path}.resolved was written (was ${override.baseSha?.slice(0, 12) ?? "unstamped"}, now ${oursEntry?.sha.slice(0, 12) ?? "deleted"})`
              : undefined,
            !theirsMatches
              ? `${entry.path} changed in the checkout after its conflict was recorded`
              : undefined,
            refusedAgain
              ? `the resolution for ${entry.path} was already refused; rewrite it against the fresh sides`
              : undefined,
            "re-resolve against the sides in this directory and continue again",
          ]
            .filter((line) => line !== undefined)
            .join("\n"),
          reason: !baseMatches
            ? "base-moved"
            : !theirsMatches
              ? "checkout-moved"
              : "stale-resolution",
          oursSha: oursEntry?.sha,
          theirsSha: disk === undefined ? undefined : contentSha(disk),
          refusedSha: contentSha(override.content),
        });
        continue;
      }
      carried.push({
        path: entry.path,
        content: override.content,
        mode,
        // The worktree bytes the resolution replaces: the sync writes only
        // if the file still holds these.
        source: disk ?? override.content,
        attributes: writeAttributes(entry.path),
      });
      resolved.push(entry.path);
      continue;
    }
    if (tooRecent(absolute, options.skipRecentSeconds, now)) {
      skipped.push({ path: entry.path, reason: "modified too recently" });
      continue;
    }
    if (deleted.some((gone) => gone.content.equals(working))) {
      skipped.push({
        path: entry.path,
        reason: "likely a worktree rename; the deletion stays local",
      });
      continue;
    }
    if (ours?.equals(working)) {
      skipped.push({ path: entry.path, reason: "already in the base tree" });
      continue;
    }
    if (base === undefined) {
      // The checkout's HEAD does not have the path: either it is new there
      // or a base that added it is ahead. An add/add is a conflict, never
      // a guess.
      if (ours === undefined) {
        carried.push({
          path: entry.path,
          content: working,
          mode,
          source: working,
          attributes: writeAttributes(entry.path),
        });
        continue;
      }
      conflicted({
        path: entry.path,
        base: Buffer.alloc(0),
        ours,
        theirs: working,
        hunks:
          isTextNote(ours) && isTextNote(working)
            ? addAddHunks(ours, working)
            : "binary file: no hunks; resolve by writing <path>.resolved",
        reason: isTextNote(ours) && isTextNote(working) ? "merge" : "binary",
        oursSha: oursEntry?.sha,
        theirsSha: contentSha(working),
      });
      continue;
    }
    if (ours === undefined) {
      // The base tree no longer has the path (origin deleted it) while the
      // checkout holds a modified copy: a modify/delete is a conflict, not
      // a silent resurrection of the note.
      conflicted({
        path: entry.path,
        base,
        ours: Buffer.alloc(0),
        theirs: working,
        hunks: [
          `${entry.path} was deleted on the base and modified in the checkout`,
          "write <path>.resolved to keep the local note, or edit the ops file",
        ].join("\n"),
        reason: "delete-modify",
        theirsSha: contentSha(working),
      });
      continue;
    }
    if (base.equals(ours)) {
      carried.push({
        path: entry.path,
        content: working,
        mode,
        source: working,
        attributes: writeAttributes(entry.path),
      });
      continue;
    }
    if (!isTextNote(base) || !isTextNote(ours) || !isTextNote(working)) {
      conflicted({
        path: entry.path,
        base,
        ours,
        theirs: working,
        hunks: "binary file: no hunks; resolve by writing <path>.resolved",
        reason: "binary",
        oursSha: oursEntry?.sha,
        theirsSha: contentSha(working),
      });
      continue;
    }
    const merged = mergeOnDisk(options.root, {
      base,
      ours,
      theirs: working,
    });
    if (merged.clean) {
      carried.push({
        path: entry.path,
        content: Buffer.from(merged.text),
        mode,
        source: working,
        attributes: writeAttributes(entry.path),
      });
      continue;
    }
    conflicted({
      path: entry.path,
      base,
      ours,
      theirs: working,
      hunks: merged.text,
      reason: "merge",
      oursSha: oursEntry?.sha,
      theirsSha: contentSha(working),
    });
  }
  return refuseUncleanable({
    root: options.root,
    baseTree: options.baseTree,
    baseCommit: options.baseCommit,
    checkoutHead: options.checkoutHead,
    worktreeAttributes,
    headAttributes,
    baseAttributes,
    filterDrivers: drivers,
    readSide,
    carried,
    skipped,
    conflicts,
    resolved,
  });
}

interface CleanPass {
  root: string;
  baseTree: Map<string, TreeEntry>;
  baseCommit: string;
  checkoutHead: string;
  worktreeAttributes: Map<string, PathAttributes>;
  headAttributes: Map<string, PathAttributes>;
  baseAttributes: Map<string, PathAttributes>;
  filterDrivers: FilterDrivers;
  readSide: (
    treeish: string,
    repoPath: string,
    attributes: PathAttributes | undefined,
  ) =>
    | { kind: "content"; content: Buffer }
    | { kind: "missing" }
    | { kind: "failed"; detail: string };
  carried: CarriedFile[];
  skipped: SkippedFile[];
  conflicts: AutocommitConflict[];
  resolved: string[];
}

/**
 * Clean every carried path that has attributes before anything is written.
 *
 * `hash-object -w --path` exits 0 and stores the RAW bytes when a filter
 * with `required` unset cannot run (a missing git-lfs, a broken clean
 * command): the stored blobs would then be exactly #139. The clean is run
 * here, without `-w`, so the path is refused with its sides and resumable
 * state instead of a raw blob reaching history (#139 MED).
 */
function refuseUncleanable(pass: CleanPass): {
  carried: CarriedFile[];
  skipped: SkippedFile[];
  conflicts: AutocommitConflict[];
  resolved: string[];
} {
  const carried: CarriedFile[] = [];
  for (const file of pass.carried) {
    // A base that adds the attribute counts too: the blob enters that tree,
    // so its filter applies even while the checkout's .gitattributes is
    // still stale. `file.attributes` is already the effective set (worktree
    // or base), so the worktree question is asked of the worktree map.
    const worktreeFiltered = usesFilters(
      pass.worktreeAttributes.get(file.path),
    );
    const filtered =
      worktreeFiltered || usesFilters(pass.baseAttributes.get(file.path));
    if (!filtered) {
      carried.push(file);
      continue;
    }
    // Below the floor git cannot read or clean a path through its filters at
    // all (cat-file --filters is git 2.11): refuse rather than store or
    // compare raw bytes. Unfiltered paths are not touched by this (#139 MED).
    const version = gitVersion(pass.root);
    let problem: string | undefined;
    // A driver the checkout never configured is not an identity filter: git
    // would store the raw bytes and exit 0. Name the install remedy instead
    // (review round 2, R2).
    const unconfigured =
      filterNotConfigured(file.attributes, pass.filterDrivers) ??
      filterNotConfigured(
        pass.baseAttributes.get(file.path),
        pass.filterDrivers,
      );
    if (unconfigured !== undefined) {
      problem = unconfigured;
    } else if (!filtersAvailable(pass.root)) {
      problem = `git ${version.text} has no cat-file --filters; git ${FILTERED_GIT_FLOOR} or newer is needed to land a path with a filter or text/eol attribute`;
    } else {
      // The clean runs under the attributes the blob will be stored with:
      // the worktree's when the checkout declares the filter, the base
      // tree's when the base added it.
      const clean = cleanBlobId(pass.root, file.content, file.path, {
        attrSource: worktreeFiltered ? undefined : pass.baseCommit,
      });
      if (clean.kind === "failed") problem = clean.detail;
    }
    if (problem === undefined) {
      carried.push(file);
      continue;
    }
    const filter = filterName(file.attributes);
    const baseSide = pass.readSide(
      pass.checkoutHead,
      file.path,
      pass.headAttributes.get(file.path),
    );
    const oursSide = pass.readSide(
      pass.baseCommit,
      file.path,
      pass.baseAttributes.get(file.path),
    );
    const unavailable: ConflictSide[] = [];
    if (baseSide.kind !== "content") unavailable.push("base");
    if (oursSide.kind !== "content") unavailable.push("ours");
    pass.conflicts.push({
      path: file.path,
      base: baseSide.kind === "content" ? baseSide.content : Buffer.alloc(0),
      ours: oursSide.kind === "content" ? oursSide.content : Buffer.alloc(0),
      theirs: file.source,
      hunks: [
        `${file.path} cannot be stored through its git filter${filter === undefined ? "" : ` "${filter}"`}: ${problem}`,
        "git would fall back to the raw bytes; nothing was committed.",
        "fix the filter (git lfs install, git lfs pull), then land again",
      ].join("\n"),
      reason: "filter-failed",
      oursSha: pass.baseTree.get(file.path)?.sha,
      theirsSha: contentSha(file.source),
      unavailable,
    });
    const index = pass.resolved.indexOf(file.path);
    if (index !== -1) pass.resolved.splice(index, 1);
  }
  return {
    carried,
    skipped: pass.skipped,
    conflicts: pass.conflicts,
    resolved: pass.resolved,
  };
}

/** An add/add report: there is no base, so the two sides stand alone. */
function addAddHunks(ours: Buffer, theirs: Buffer): string {
  const left = ours.toString("utf-8");
  const right = theirs.toString("utf-8");
  return [
    "<<<<<<< ours (the base tree)",
    left.replace(/\n+$/, ""),
    "=======",
    right.replace(/\n+$/, ""),
    ">>>>>>> theirs (the main checkout)",
    "",
  ].join("\n");
}

/**
 * git merge-file needs three real files. They live in the OS temp dir, one
 * per call, and are removed again: nothing here writes the vault.
 */
function mergeOnDisk(
  root: string,
  sides: { base: Buffer; ours: Buffer; theirs: Buffer },
): { clean: boolean; text: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-land-"));
  try {
    const write = (name: string, content: Buffer): string => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content);
      return file;
    };
    const result = mergeFile(root, {
      base: write("base", sides.base),
      ours: write("ours", sides.ours),
      theirs: write("theirs", sides.theirs),
    });
    return { clean: result.clean, text: result.merged };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
