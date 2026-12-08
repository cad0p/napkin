import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  mergeFile,
  readBlob,
  statusEntries,
  type TreeEntry,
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

export interface AutocommitConflict {
  path: string;
  /** The three sides, for the scratch directory (raw bytes). */
  base: Buffer;
  ours: Buffer;
  theirs: Buffer;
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
  // A worktree rename shows as a deletion plus an untracked copy. The
  // deletion never leaves, so carrying the copy would duplicate the note:
  // the same bytes as a path this status deletes stay local.
  const deleted: Array<{ path: string; content: Buffer }> = [];
  for (const entry of entries) {
    if (!entry.code.includes("D") || entry.code.startsWith("R")) continue;
    const content = readBlob(options.root, options.checkoutHead, entry.path);
    if (content !== undefined) deleted.push({ path: entry.path, content });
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
    const override = options.overrides?.get(entry.path);
    const oursEntry = options.baseTree.get(entry.path);
    const ours =
      oursEntry === undefined
        ? undefined
        : readBlob(options.root, options.baseCommit, entry.path);
    const base = readBlob(options.root, options.checkoutHead, entry.path);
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
      });
      resolved.push(entry.path);
      continue;
    }
    if (tooRecent(absolute, options.skipRecentSeconds, now)) {
      skipped.push({ path: entry.path, reason: "modified too recently" });
      continue;
    }
    let working: Buffer;
    try {
      working = fs.readFileSync(absolute);
    } catch {
      skipped.push({ path: entry.path, reason: "unreadable" });
      continue;
    }
    // A git-side read the path's filters could not produce (git-lfs with a
    // missing object) is not an absent side: treating it as one merges the
    // pointer with the note, or carries the worktree bytes over a newer
    // origin blob. Refuse the path instead (#139).
    if (oursEntry !== undefined && ours === undefined) {
      conflicted({
        path: entry.path,
        base: Buffer.alloc(0),
        ours: Buffer.alloc(0),
        theirs: working,
        hunks: [
          `${entry.path} cannot be read through its git filters at ${options.baseCommit.slice(0, 12)} (a missing git-lfs object is the usual cause)`,
          "restore it (git lfs pull), then land again; the checkout's copy is left untouched",
        ].join("\n"),
        reason: "filter-failed",
        oursSha: oursEntry.sha,
        theirsSha: contentSha(working),
      });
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
  return { carried, skipped, conflicts, resolved };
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
