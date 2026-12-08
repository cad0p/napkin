import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { DEFAULT_CONCURRENCY, mapBounded, SLICE_FILES } from "./async-io.js";
import { listFiles, listFilesAsync } from "./files.js";
import type { Ignorer } from "./ignore.js";

/**
 * A wikilink target classified the way resolution narrows it (#92).
 *
 * Shared by `search.ts` (in-memory link tallies) and `SqliteStore` (#94),
 * which persists the same classification in `links`/`link_counts`: a target
 * with a slash or a `.md` suffix resolves as a path (keeping its own
 * spelling); anything else is a bare basename lookup.
 */
export interface LinkTarget {
  /** Lowercased basename the target resolves through. */
  key: string;
  /** Path-style ref ("folder/note.md"), or null for a bare-name link. */
  ref: string | null;
}

export function linkTarget(target: string): LinkTarget {
  if (target.includes("/") || target.endsWith(".md")) {
    const ref = target.endsWith(".md") ? target : `${target}.md`;
    return { key: path.basename(ref, ".md").toLowerCase(), ref };
  }
  return { key: target.toLowerCase(), ref: null };
}

/**
 * The `link_counts` row key for a classified target: the bare basename for
 * bare links, `p:<ref>` for path links — so the two namespaces never collide
 * (a path ref keeps its folder spelling).
 */
export function linkCountKey(link: LinkTarget): string {
  return link.ref === null ? link.key : `p:${link.ref}`;
}

/**
 * Per-file stat signatures for the search index, and the diff that turns two
 * of them into "what to re-read" and "what to forget".
 *
 * This module is deliberately store-agnostic: the persisted snapshot lives
 * behind `IndexStore` (`JsonStore` today, a SQLite store next, #94), and both
 * need the same change detection — an mtime+size signature per file, compared
 * the same way, with the same "an unchanged vault touches no I/O" outcome.
 */
export interface FileMtimeEntry {
  file: string;
  mtime: number;
  /** File size in bytes — a second change signal alongside mtime. */
  size: number;
}

/**
 * Stat all .md files in the vault (within optional folder scope).
 * Single directory walk + per-file stat — the unavoidable per-search floor.
 *
 * Captures `mtimeMs` AND `size` because some filesystems (ext4/tmpfs) report
 * identical `mtimeMs` for rapid successive writes within the same tick — an
 * mtime-only diff would miss a same-tick content edit and serve a stale index.
 * Size catches the common case (any edit that changes byte length) at zero
 * extra cost. A same-tick AND same-size edit is a pathological corner that
 * would require content hashing to detect; we deliberately accept that
 * tradeoff to keep the warm path free of full-content reads.
 */
export function statAllFiles(
  contentPath: string,
  folder?: string,
  ignore?: Ignorer,
): FileMtimeEntry[] {
  return statDirectory(
    contentPath,
    listFiles(contentPath, { folder, ext: "md", ignore }),
  );
}

/**
 * Stat the files of ONE directory (#148).
 *
 * The listing comes from the caller — {@link walkDirectories} hands out one
 * directory at a time — so the entries of a freshness walk are bounded by the
 * largest directory, never by the vault. Entry order is the listing's, which
 * is what the diff consumes and what decides the order notes are re-read in.
 */
export function statDirectory(
  contentPath: string,
  files: string[],
): FileMtimeEntry[] {
  const entries: FileMtimeEntry[] = [];
  for (const file of files) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(path.join(contentPath, file));
    } catch (error) {
      if (isVanishedError(error)) continue;
      throw error;
    }
    entries.push({ file, mtime: stat.mtimeMs, size: stat.size });
  }
  return entries;
}

/**
 * True when a stat failed because the note is gone, not because the vault is
 * broken (#140, F2).
 *
 * `ENOENT`/`ENOTDIR` mean the note was deleted — or one of its parent
 * directories was — between the listing and the stat, the same tolerance
 * `statFile` gives a note read. Dropping the entry is not just cheap: the
 * incremental diff then removes an indexed note, so the results equal a
 * search run after the delete. Anything else (`EACCES`, `EIO`, a network
 * filesystem error) still throws: a vault that cannot be read must keep the
 * whole-vault fallback rather than silently answer from a partial walk.
 */
function isVanishedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * {@link statAllFiles}, off the event loop (async search, #102).
 *
 * Same listing, same per-file stat, same entry order as the sync walk — the
 * diff that consumes it (`store.diffAgainst` / `diffFileMtimes`) streams the
 * stored rows and filters this array, so the order decides the order docs are
 * re-read and upserted in. Stats run `DEFAULT_CONCURRENCY` at a time; the
 * order of the result is the listing's, not the completion order.
 */
export async function statAllFilesAsync(
  contentPath: string,
  folder?: string,
  ignore?: Ignorer,
): Promise<FileMtimeEntry[]> {
  return statDirectoryAsync(
    contentPath,
    await listFilesAsync(contentPath, { folder, ext: "md", ignore }),
  );
}

/** {@link statDirectory} off the event loop, same bounded concurrency. */
export async function statDirectoryAsync(
  contentPath: string,
  files: string[],
): Promise<FileMtimeEntry[]> {
  const entries = await mapBounded(
    files,
    DEFAULT_CONCURRENCY,
    async (file): Promise<FileMtimeEntry | null> => {
      try {
        const stat = await fsp.stat(path.join(contentPath, file));
        return { file, mtime: stat.mtimeMs, size: stat.size };
      } catch (error) {
        // Deleted mid-walk, exactly like the sync walk (#140, F2).
        if (isVanishedError(error)) return null;
        throw error;
      }
    },
  );
  return entries.filter((entry): entry is FileMtimeEntry => entry !== null);
}

/**
 * Compute a fingerprint of all .md files based on paths and mtimes.
 * Changes when files are added, removed, or modified.
 *
 * @deprecated Used by legacy tests; `searchVault` now uses `statAllFiles` +
 * `diffFileMtimes` for incremental updates. Kept for backward compatibility.
 */
export function computeFingerprint(
  contentPath: string,
  folder?: string,
): string {
  const entries = statAllFiles(contentPath, folder);
  const hash = crypto.createHash("md5");
  for (const { file, mtime, size } of entries) {
    hash.update(`${file}:${mtime}:${size}\n`);
  }
  return hash.digest("hex");
}

export interface FileDiff {
  /** New or modified files (need to be read + indexed). */
  toAdd: FileMtimeEntry[];
  /** Deleted files (need to be discarded from index). */
  toRemove: string[];
  /** True when nothing changed — the fast warm path. */
  unchanged: boolean;
}

/**
 * Diff one directory's walk against the signatures the store holds for it
 * (#148) — the per-directory half of `SqliteStore.diffAgainst`, with exactly
 * its contract:
 *
 *  - a file changed when mtime OR size differs;
 *  - a stored path absent from `current` is removed;
 *  - a rename is a removal of the old path plus an addition of the new one,
 *    because neither walk sees the pair as related;
 *  - `toAdd` keeps the walk's order, `toRemove` the store's.
 *
 * Order note (#148, F5): the whole-vault `diffAgainst` emitted `toAdd` in the
 * global lexicographic order of `listFiles` and `toRemove` in `files` rowid
 * order. A per-directory walk emits both directory by directory — root first,
 * then depth-first in sorted order, dead folders last — so the order notes are
 * RE-READ in changes. Nothing about the index content does, and no caller
 * depends on it.
 *
 * Both inputs are one directory's, so the only structures are bounded by the
 * largest directory rather than the vault — which is the point of the
 * per-directory walk: 36k notes used to cost a whole-vault array, a Map and a
 * Set on every search.
 */
export function diffDirectoryFiles(
  stored: FileMtimeEntry[],
  current: FileMtimeEntry[],
): FileDiff {
  if (stored.length === 0) {
    return { toAdd: current, toRemove: [], unchanged: current.length === 0 };
  }
  const byFile = new Map<string, FileMtimeEntry>();
  for (const entry of current) byFile.set(entry.file, entry);
  const unchanged = new Set<string>();
  const toRemove: string[] = [];
  for (const row of stored) {
    const entry = byFile.get(row.file);
    if (entry === undefined) toRemove.push(row.file);
    else if (entry.mtime === row.mtime && entry.size === row.size) {
      unchanged.add(row.file);
    }
  }
  const toAdd =
    unchanged.size === 0
      ? current
      : current.filter((entry) => !unchanged.has(entry.file));
  return {
    toAdd,
    toRemove,
    unchanged: toAdd.length === 0 && toRemove.length === 0,
  };
}

/** One stat slower than this hands the rest of a directory to the async path. */
export const SLOW_STAT_MS = 50;

/**
 * {@link diffDirectoryFiles}, fused with the stat and off the loop in slices
 * (#148, P1).
 *
 * The async walk's per-file promises were the expensive half of the walk: 36k
 * `fsp.stat` calls cost 1.7x the same stats taken synchronously and left a
 * young generation behind. Here each file is stat'ed synchronously, and
 * `tick` (one clock shared with the listing, see `createSliceClock`) is
 * awaited every {@link SLICE_FILES} files, so a slice stays inside its
 * budget and the loop keeps turning.
 *
 * The diff is one pass, not two: the folder's stored rows go into a Map, each
 * stat removes its entry, and what is left is a removal — the same answer as
 * {@link diffDirectoryFiles} without a second array and a Set.
 *
 * Returns null when a single stat took longer than {@link SLOW_STAT_MS}: a
 * cold or networked filesystem makes synchronous stats block the loop, so the
 * caller finishes the directory on the async path instead.
 */
export async function diffDirectoryAsync(
  contentPath: string,
  files: string[],
  stored: FileMtimeEntry[],
  tick: () => Promise<void>,
): Promise<FileDiff | null> {
  const pending = new Map<string, FileMtimeEntry>();
  for (const row of stored) pending.set(row.file, row);
  const toAdd: FileMtimeEntry[] = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const started = performance.now();
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(path.join(contentPath, file), {
        throwIfNoEntry: false,
      });
    } catch (error) {
      // Gone mid-walk, exactly like the two-pass walk (#140, F2).
      if (isVanishedError(error)) stat = undefined;
      else throw error;
    }
    if (performance.now() - started > SLOW_STAT_MS) return null;
    if (stat !== undefined) {
      const row = pending.get(file);
      if (row !== undefined) pending.delete(file);
      if (
        row === undefined ||
        row.mtime !== stat.mtimeMs ||
        row.size !== stat.size
      ) {
        toAdd.push({ file, mtime: stat.mtimeMs, size: stat.size });
      }
    }
    if (index % SLICE_FILES === SLICE_FILES - 1) await tick();
  }
  const toRemove = [...pending.keys()];
  return {
    toAdd,
    toRemove,
    unchanged: toAdd.length === 0 && toRemove.length === 0,
  };
}

/**
 * Collect the per-directory diffs of one walk into the one diff an apply
 * consumes (#148).
 *
 * Only CHANGED paths are retained: an untouched vault accumulates nothing as
 * the walk moves from directory to directory, and the result is
 * indistinguishable from the whole-vault diff the walk used to build.
 */
export class FileDiffAccumulator {
  private readonly added: FileMtimeEntry[] = [];
  private readonly removed: string[] = [];

  /** Fold one directory's diff in. */
  add(diff: FileDiff): void {
    if (diff.unchanged) return;
    for (const entry of diff.toAdd) this.added.push(entry);
    for (const file of diff.toRemove) this.removed.push(file);
  }

  /** The merged diff: additions in walk order, removals in folder order. */
  finish(): FileDiff {
    return {
      toAdd: this.added,
      toRemove: this.removed,
      unchanged: this.added.length === 0 && this.removed.length === 0,
    };
  }
}

/**
 * Cached per-file stat signature used for change detection.
 * Keyed by file path; a file is "changed" when mtime OR size differs.
 */
export interface FileStatSig {
  mtime: number;
  size: number;
}

/**
 * Diff cached file stats against current stat results.
 * Returns the set of files to add/modify and to remove.
 *
 * A file is treated as modified when its mtime OR its size differs from the
 * cached value. Comparing size in addition to mtime catches same-tick edits
 * (where the filesystem reports an unchanged mtimeMs) as long as the byte
 * length changed — the common case for real edits.
 */
export function diffFileMtimes(
  cached: Record<string, FileStatSig>,
  current: FileMtimeEntry[],
): FileDiff {
  const currentMap = new Map(current.map((e) => [e.file, e]));
  const toAdd: FileMtimeEntry[] = [];
  const toRemove: string[] = [];

  for (const entry of current) {
    const cachedSig = cached[entry.file];
    if (
      cachedSig === undefined ||
      cachedSig.mtime !== entry.mtime ||
      cachedSig.size !== entry.size
    ) {
      toAdd.push(entry);
    }
  }
  for (const file of Object.keys(cached)) {
    if (!currentMap.has(file)) {
      toRemove.push(file);
    }
  }

  return {
    toAdd,
    toRemove,
    unchanged: toAdd.length === 0 && toRemove.length === 0,
  };
}
