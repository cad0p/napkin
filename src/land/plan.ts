import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  mergeFile,
  readBlob,
  readBlobBySha,
  statusEntries,
  type TreeEntry,
} from "../utils/git.js";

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
 * .napkin config and symlinks. A path modified inside the recent window is
 * skipped: it may still be mid-write and lands next time.
 */
export interface CarriedFile {
  /** Path relative to the checkout root. */
  path: string;
  content: Buffer;
  /** "100644" or "100755", from the on-disk executable bit. */
  mode: string;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export interface AutocommitConflict {
  path: string;
  /** The three sides, for the scratch directory. */
  base: string;
  ours: string;
  theirs: string;
  /** zdiff3 output with markers, for the human report. */
  hunks: string;
  /** What the agent must write before --continue ("merge" or "binary"). */
  reason: "merge" | "binary";
}

export interface AutocommitPlan {
  carried: CarriedFile[];
  skipped: SkippedFile[];
  conflicts: AutocommitConflict[];
}

export interface PlanOptions {
  /** The checkout root. */
  root: string;
  /** Path -> entry of the base tree commit (a) sits on (repo-relative). */
  baseTree: Map<string, TreeEntry>;
  /** Absolute paths that are never carried (the run's scratch dir, .napkin). */
  excludedRoots: readonly string[];
  /** Modified within this many seconds: possibly mid-write, lands next time. */
  skipRecentSeconds: number;
  /** The checkout's HEAD commit, for the 3-way base. */
  checkoutHead: string;
  /** Resolution overrides from a --continue: path -> content it must use. */
  overrides?: ReadonlyMap<string, Buffer>;
  now?: number;
}

function isUnderAny(candidate: string, roots: readonly string[]): boolean {
  return roots.some(
    (root) => candidate === root || candidate.startsWith(root + path.sep),
  );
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

function blobText(content: Buffer | undefined): string {
  return content === undefined ? "" : content.toString("utf-8");
}

function isBinary(content: Buffer): boolean {
  return content.subarray(0, 8000).includes(0);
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
  for (const entry of statusEntries(options.root)) {
    const code = entry.code;
    if (entry.ignored) continue;
    if (code.includes("D") || code.startsWith("R") || code.startsWith("C")) {
      skipped.push({ path: entry.path, reason: "not a content change" });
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
    if (override !== undefined) {
      // A --continue resolution is final: it replaces the whole 3-way merge,
      // not one side of it, so the bytes land exactly as written.
      carried.push({ path: entry.path, content: override, mode });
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
    const base = readBlob(options.root, options.checkoutHead, entry.path);
    const oursEntry = options.baseTree.get(entry.path);
    const ours =
      oursEntry === undefined
        ? undefined
        : readBlobBySha(options.root, oursEntry.sha);
    if (ours?.equals(working)) {
      skipped.push({ path: entry.path, reason: "already in the base tree" });
      continue;
    }
    if (base === undefined) {
      // The checkout's HEAD does not have the path: either it is new there
      // or the checkout is behind a base that added it. An add/add is a
      // real conflict, not something to guess.
      if (ours !== undefined) {
        conflicts.push({
          path: entry.path,
          base: "",
          ours: blobText(ours),
          theirs: working.toString("utf-8"),
          hunks: addAddHunks(ours, working),
          reason: isBinary(ours) || isBinary(working) ? "binary" : "merge",
        });
        continue;
      }
      carried.push({ path: entry.path, content: working, mode });
      continue;
    }
    if (ours === undefined) {
      // The base tree no longer has the path (origin deleted it) while the
      // checkout holds a modified copy: re-adding is not destructive.
      carried.push({ path: entry.path, content: working, mode });
      continue;
    }
    if (base.equals(ours)) {
      carried.push({ path: entry.path, content: working, mode });
      continue;
    }
    if (isBinary(base) || isBinary(ours) || isBinary(working)) {
      conflicts.push({
        path: entry.path,
        base: blobText(base),
        ours: blobText(ours),
        theirs: working.toString("utf-8"),
        hunks: "binary file: no hunks; resolve by writing <path>.resolved",
        reason: "binary",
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
      });
      continue;
    }
    conflicts.push({
      path: entry.path,
      base: base.toString("utf-8"),
      ours: ours.toString("utf-8"),
      theirs: working.toString("utf-8"),
      hunks: merged.text,
      reason: "merge",
    });
  }
  return { carried, skipped, conflicts };
}

/** An add/add report: there is no base, so the two sides stand alone. */
function addAddHunks(ours: Buffer, theirs: Buffer): string {
  const left = ours.toString("utf-8");
  const right = theirs.toString("utf-8");
  if (isBinary(ours) || isBinary(theirs)) {
    return "binary file: no hunks; resolve by writing <path>.resolved";
  }
  return [
    "<<<<<<< ours (base tree)",
    left.replace(/\n+$/, ""),
    "=======",
    right.replace(/\n+$/, ""),
    ">>>>>>> theirs (main checkout)",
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
