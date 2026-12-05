import * as fs from "node:fs";
import * as path from "node:path";
import {
  hashObject,
  mergeFile,
  readBlob,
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
 * data-loss class), renames, the run's scratch directory, and the vault's
 * .napkin config.
 */
export interface CarriedFile {
  path: string;
  content: Buffer;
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
}

export interface AutocommitPlan {
  carried: CarriedFile[];
  skipped: SkippedFile[];
  conflicts: AutocommitConflict[];
}

export interface PlanOptions {
  /** The checkout root. */
  root: string;
  /** Vault-relative prefix inside the checkout ("" or "sub/"). */
  prefix: string;
  /** Path -> entry of the base tree commit (a) sits on. */
  baseTree: Map<string, TreeEntry>;
  /** Absolute paths that are never carried (the run's scratch dir, ...). */
  excludedRoots: readonly string[];
  /** Modified within this many seconds: possibly mid-write, lands next time. */
  skipRecentSeconds: number;
  /** The checkout's HEAD commit, for the 3-way base. */
  checkoutHead: string;
  now?: number;
}

function isUnderAny(candidate: string, roots: readonly string[]): boolean {
  return roots.some(
    (root) => candidate === root || candidate.startsWith(root + path.sep),
  );
}

/** True when the checkout's copy of `rel` must be skipped by age. */
function tooRecent(absolute: string, seconds: number, now: number): boolean {
  try {
    const stat = fs.statSync(absolute);
    return (now - stat.mtimeMs) / 1000 < seconds;
  } catch {
    return true;
  }
}

/**
 * Plan commit (a). Pure-ish: reads the checkout and the two blob sets, and
 * writes nothing. The caller hashes the carried bytes into the tree.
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
    const vaultRelative = entry.path.startsWith(options.prefix)
      ? entry.path.slice(options.prefix.length)
      : entry.path;
    if (vaultRelative.startsWith(".napkin/")) {
      skipped.push({ path: entry.path, reason: "the vault's own config" });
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
    if (base === undefined) {
      if (options.baseTree.has(entry.path)) {
        skipped.push({ path: entry.path, reason: "already in the base tree" });
        continue;
      }
      carried.push({ path: entry.path, content: working });
      continue;
    }
    const ours = options.baseTree.get(entry.path);
    if (ours === undefined) {
      carried.push({ path: entry.path, content: working });
      continue;
    }
    const oursBlob = readBlob(options.root, ours.sha, "");
    const oursContent = oursBlob ?? Buffer.alloc(0);
    if (oursContent.equals(working)) {
      skipped.push({ path: entry.path, reason: "identical to the base" });
      continue;
    }
    if (base.equals(oursContent)) {
      carried.push({ path: entry.path, content: working });
      continue;
    }
    const merged = mergeOnDisk(options.root, {
      base,
      ours: oursContent,
      theirs: working,
    });
    if (merged.clean) {
      carried.push({ path: entry.path, content: Buffer.from(merged.text) });
      continue;
    }
    conflicts.push({
      path: entry.path,
      base: base.toString("utf-8"),
      ours: oursContent.toString("utf-8"),
      theirs: working.toString("utf-8"),
      hunks: merged.text,
    });
  }
  return { carried, skipped, conflicts };
}

/**
 * git merge-file needs three real files. They live in the OS temp dir, one
 * per call, and are removed again: nothing here writes the vault.
 */
function mergeOnDisk(
  root: string,
  sides: { base: Buffer; ours: Buffer; theirs: Buffer },
): { clean: boolean; text: string } {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "napkin-land-"));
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

/** Hash the carried files into the temporary index of commit (a). */
export function stageCarried(
  root: string,
  indexPath: string,
  treeish: string,
  carried: readonly CarriedFile[],
  stage: (mode: string, sha: string, p: string) => void,
  hash: (content: Buffer) => string = (content) => hashObject(root, content),
): void {
  void indexPath;
  void treeish;
  for (const file of carried) {
    stage("100644", hash(file.content), file.path);
  }
}
