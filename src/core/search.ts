import * as fs from "node:fs";
import * as path from "node:path";
import MiniSearch from "minisearch";
import { loadConfig, resolveSearchEngine } from "../utils/config.js";
import { listFiles, SKIP_DIRS, walkDirectories } from "../utils/files.js";
import {
  buildBackoffActive,
  buildSearchGeneration,
  inProcessBuildsAllowed,
  noteBuildFailure,
  spawnFtsBuildSync,
} from "../utils/fts-build.js";
import {
  acquireBuildLock,
  hasFts5,
  ownsBuildLock,
  warnOnce,
} from "../utils/fts-index.js";
import { ftsQuery, roundFtsScore } from "../utils/fts-search.js";
import { type Ignorer, loadIgnorer } from "../utils/ignore.js";
import {
  acquireQueryStore,
  createIndexStore,
  type IndexDiffDoc,
  type IndexSnapshot,
  type IndexStore,
  type QueryableIndexStore,
  releaseQueryStore,
  reportIndexStoreFailure,
  resetIndexStoresForTests,
} from "../utils/index-store.js";
import { JsonStore } from "../utils/json-store.js";
import { extractLinks } from "../utils/markdown.js";
import { searchNames } from "../utils/name-search.js";
import {
  diffDirectoryFiles,
  diffFileMtimes,
  type FileDiff,
  FileDiffAccumulator,
  type FileMtimeEntry,
  type FileStatSig,
  type LinkTarget,
  linkTarget,
  statAllFiles,
  statDirectory,
} from "../utils/search-cache.js";
import {
  isFreshnessWindowOpen,
  markSearchWalkStale,
  recordSearchWalk,
  resetSearchFreshnessForTests,
  takeSearchFreshness,
} from "../utils/search-freshness.js";
import { setBusyTimeoutProfile } from "../utils/sqlite-store.js";

/**
 * Maximum snippet lines returned per file. Prevents broad queries from
 * producing unbounded output when many matches exist in a single file.
 * Matches beyond this limit are still findable via `napkin read`.
 */
const MAX_SNIPPET_LINES_PER_FILE = 25;

/**
 * Weight for content term frequency in the composite score.
 * Calibrated so that a file with 10 content matches ≈ a basename BM25 hit.
 * Basename BM25 scores typically range 1-15; content TF × 0.05 keeps content
 * from drowning out title relevance while still surfacing content matches.
 */
const CONTENT_TF_WEIGHT = 0.05;

/**
 * How many of the index's candidates are re-ranked by their content (#166).
 *
 * bm25 normalises by note length, so a long note that matches every one of the
 * query's words can rank below short notes matching the same words — and the
 * notes an agent opens after a search are the long ones. The scan engine never
 * had that blind spot: it added `countTermHits(content, terms) * 0.05`, an
 * unnormalised count. This window brings that term back WITHOUT the whole-vault
 * read the scan engine paid: the index chooses the candidates (bm25 is the
 * recall gate), then the same count decides the order inside them. 200 notes is
 * ~12 MB on the owner's vault — measured 30-60 ms — against 48,624 notes and
 * 1.5 s for the scan engine.
 */
export const FTS_RERANK_CANDIDATES = 2_000;

/**
 * How many candidates have their note text read for that count.
 *
 * The name signal needs no read (it is the path), so it is scored over the
 * whole window; the term count needs the text, and 200 notes is ~12 MB here.
 * A note outside this many is still ranked by bm25 + its name.
 */
export const FTS_TF_CANDIDATES = 200;

/**
 * Weight of the idf-summed name score (#166).
 *
 * Tuned on thirty real queries, then checked once on thirty others the numbers
 * were never fitted to. Deliberately larger than `BASENAME_BOOST`: that one
 * multiplied a whole bm25, this one sums 1/log(2+df) terms, which land well
 * under 1.
 */
const FTS_NAME_WEIGHT = 5;

const BASENAME_BOOST = 2;
const BACKLINK_WEIGHT = 0.5;
const RECENCY_WEIGHT = 1.0;

/**
 * Minimum interval between two disk-cache writes for the same cache key.
 *
 * A long-lived process (the pi extension) re-searches while notes churn: an
 * incremental diff on every query would rewrite a multi-MB cache far more
 * often than needed. The first write after the window is immediate (leading
 * edge — that is what makes a one-shot CLI search persist at all); anything
 * inside the window coalesces into a single trailing write.
 */
const CACHE_WRITE_INTERVAL_MS = 30_000;

export interface SearchResult {
  file: string;
  score: number;
  links: number;
  modified: string;
  snippets: { line: number; text: string }[];
}

export interface SearchOptions {
  path?: string;
  limit?: number;
  contextLines?: number;
  snippets?: boolean;
  page?: number;
  /**
   * Freshness window for the vault stat walk, in milliseconds (#93).
   *
   * Inside the window a search reuses the index this process already built
   * instead of listing and statting every note, so a query costs a basename
   * BM25 lookup plus the content scan. Writes made through napkin in this
   * process are still picked up (their paths are re-stat'd); writes made by
   * OTHER processes become visible after at most this window.
   *
   * `0` (the default, and the CLI behaviour) validates against disk on every
   * search. Overrides `search.freshnessMs` from the vault config.
   */
  freshnessMs?: number;
}

export interface PaginatedSearchResults {
  results: SearchResult[];
  totalPages: number;
  currentPage: number;
  totalResults: number;
}

/** One indexed note's metadata. Shared with the async path (#102). */
export interface DocRecord {
  /** Vault-relative file path (used as id). */
  file: string;
  basename: string;
  mtime: number;
  size: number;
  /** Outgoing wikilink targets (for backlink recompute on incremental). */
  outgoingLinks: string[];
}

/**
 * Link tallies that let the incremental diff update backlink counts by delta
 * (#92) instead of re-resolving every link in the vault.
 *
 * `backlinkCounts` is the resolved per-file result; these two maps hold the
 * same links grouped by target key instead of by resolution, so a change to
 * one basename's path set can be re-resolved without walking every doc:
 *  - bare-name link `[[note]]` → key "note"
 *  - path link `[[folder/note]]` → key "note", ref "folder/note.md"
 * Occurrences are counted (duplicates count twice, as before). Keys and refs
 * come from the owned targets in DocRecord, so no note text is retained.
 * Memory-only: derived from `docs` when a cache is loaded, never persisted.
 */
interface LinkCounterState {
  /** bare-name target key → link occurrences across all docs. */
  bareLinkCounts: Map<string, number>;
  /** path target key → (ref as written → link occurrences). */
  pathLinkCounts: Map<string, Map<string, number>>;
}

const BASENAME_INDEX_OPTIONS = {
  fields: ["basename"],
  storeFields: ["file"],
  idField: "file",
  searchOptions: {
    boost: { basename: BASENAME_BOOST },
    fuzzy: 0.2,
    prefix: true,
  },
};

// ── In-memory index cache (module scope) ─────────────────────────
// Adapts Omnisearch's plugin-scope model to napkin's process scope.
// A long-lived process (e.g. the pi extension) benefits when the same vault
// is searched repeatedly; a short-lived `napkin` CLI invocation sees no
// benefit (and no harm) since the cache dies with the process.
//
// The hybrid architecture: MiniSearch indexes ONLY `basename` (fast ~84ms
// build for 2700 files), while content matching is a substring scan that
// streams each note from disk at query time. This avoids the ~8s cost of
// indexing full content into MiniSearch's inverted index and — since #85 —
// keeps note text out of this cache entirely: one process on a large vault
// would otherwise retain hundreds of MB of UTF-16 note text for its life.
interface CachedVaultIndex extends LinkCounterState {
  basenameIndex: MiniSearch;
  docs: Map<string, DocRecord>;
  backlinkCounts: Map<string, number>;
  fileMtimes: Map<string, FileStatSig>;
  /**
   * basename (lowercase) → vault-relative paths, shallowest first. Kept in
   * memory so a diff only touches the groups it changed (#92); derived from
   * `docs` on load, never persisted.
   */
  basenameMap: Map<string, string[]>;
}

const memoryCache = new Map<string, CachedVaultIndex>();

export function memoryCacheKey(contentPath: string, ignoreFp: string): string {
  return `${contentPath}\0${ignoreFp}`;
}

/** Per cache key: when this process last wrote the disk cache. */
const lastCacheWriteAt = new Map<string, number>();

/**
 * Per cache key: the pending trailing write scheduled by the throttle.
 * At most one timer per key — a second dirty diff inside the window only
 * refreshes the state the timer will serialize.
 */
interface PendingCacheWrite {
  timer: NodeJS.Timeout;
  store: IndexStore;
  state: CachedVaultIndex;
  ignoreFp: string;
}
const pendingCacheWrites = new Map<string, PendingCacheWrite>();

/** Drop a scheduled trailing write, if any. */
function cancelPendingWrite(cacheKey: string): void {
  const pending = pendingCacheWrites.get(cacheKey);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingCacheWrites.delete(cacheKey);
}

/**
 * Test-only hook: simulate a fresh process by dropping the in-memory cache
 * AND the throttle bookkeeping (a stale write timestamp or pending trailing
 * write would otherwise leak into the next test in the same file).
 */
export function resetSearchIndexForTests(): void {
  for (const cacheKey of [...pendingCacheWrites.keys()]) {
    cancelPendingWrite(cacheKey);
  }
  lastCacheWriteAt.clear();
  memoryCache.clear();
  resetSearchFreshnessForTests();
  resetIndexStoresForTests();
}

/**
 * Test-only hook: the live in-memory record for a cached file, so tests can
 * assert what the cache retains (no note text — #85). Not exported by the SDK.
 */
export function getCachedDocForTests(
  contentPath: string,
  file: string,
): DocRecord | undefined {
  for (const [cacheKey, cache] of memoryCache) {
    if (cacheKey.startsWith(`${contentPath}\0`)) {
      return cache.docs.get(file);
    }
  }
  // SQLite-backed (#109): nothing is cached in memory, the signature lives
  // in the store. Test vaults use the content path as their config dir.
  const store = acquireQueryStore(contentPath);
  if (store !== null && "fileForTests" in store) {
    try {
      const row = (store as unknown as SqliteStoreTestView).fileForTests(file);
      if (row) {
        return {
          ...row,
          basename: path.basename(file, ".md"),
          outgoingLinks: [],
        };
      }
    } finally {
      releaseQueryStore(store);
    }
  }
  return undefined;
}

interface SqliteStoreTestView {
  phantomRefCountsForTests?(): Map<string, number>;
  fileForTests(
    file: string,
  ): { file: string; mtime: number; size: number } | undefined;
}

/** Test-only: whether the in-memory cache holds an index for the vault. */
export function hasMemoryIndexForTests(contentPath: string): boolean {
  for (const cacheKey of memoryCache.keys()) {
    if (cacheKey.startsWith(`${contentPath}\0`)) return true;
  }
  return false;
}

/**
 * Test-only hook: raw basename BM25 scores for a query, resolved exactly the
 * way `searchVault` resolves the index (so an incremental diff is applied
 * first). `searchVault` rounds the composite score to one decimal, which
 * hides sub-0.05 drift between an incrementally updated index and a cold
 * build; a test that pins that parity needs the unrounded BM25 scores (#100).
 * Not exported by the SDK.
 */
export function getBasenameScoresForTests(
  contentPath: string,
  configPath: string,
  query: string,
): Map<string, number> {
  const config = loadConfig(configPath);
  const { ignorer, fingerprint } = loadIgnorer(contentPath, configPath);
  const freshnessMs = resolveFreshnessMs(config.search.freshnessMs, undefined);
  const store = acquireQueryStore(configPath);
  if (store !== null) {
    try {
      refreshStore(store, contentPath, ignorer, fingerprint, freshnessMs);
      return searchNames(store, query);
    } finally {
      releaseQueryStore(store);
    }
  }
  const { basenameIndex } = resolveVaultIndex(
    contentPath,
    configPath,
    ignorer,
    fingerprint,
    freshnessMs,
  );
  const scores = new Map<string, number>();
  for (const result of basenameIndex.search(query)) {
    scores.set(result.id as string, result.score);
  }
  return scores;
}

/**
 * Test-only hook: a copy of the live backlink counts, so a test can compare
 * the incremental delta against a full recompute. Not exported by the SDK.
 */
export function getCachedBacklinkCountsForTests(
  contentPath: string,
): Map<string, number> | undefined {
  for (const [cacheKey, cache] of memoryCache) {
    if (cacheKey.startsWith(`${contentPath}\0`)) {
      return new Map(cache.backlinkCounts);
    }
  }
  // SQLite-backed (#109): resolve every file's count from link_counts.
  const store = acquireQueryStore(contentPath);
  if (store === null) return undefined;
  try {
    const files = [...store.scanPaths(null)];
    const counts = new Map<string, number>();
    for (const [file, info] of store.hitInfo(files)) {
      if (info.links !== 0) counts.set(file, info.links);
    }
    const phantoms = (store as unknown as SqliteStoreTestView)
      .phantomRefCountsForTests;
    if (phantoms) {
      for (const [ref, n] of phantoms.call(store)) counts.set(ref, n);
    }
    return counts;
  } finally {
    releaseQueryStore(store);
  }
}

// ── Index building (cold path) ────────────────────────────────────

interface BuildResult extends LinkCounterState {
  docs: Map<string, DocRecord>;
  backlinkCounts: Map<string, number>;
  fileMtimes: Map<string, FileStatSig>;
  basenameMap: Map<string, string[]>;
  basenameIndex: MiniSearch;
}

/**
 * Copy a string into a flat, self-owned V8 string.
 *
 * Wikilink targets are regex captures + trimmed slices: V8 keeps them as
 * sliced/thin strings that retain their parent — the whole note text. Those
 * targets live in the index for the process lifetime, so a single link per
 * note would keep every note's content alive and defeat #85 (measured: 510 MB
 * retained on a 28.7k-note vault even after DocRecord.content was removed).
 * Re-encoding through a Buffer yields a fresh sequential string that owns its
 * bytes. Link targets are tiny, so the copy is cheap.
 */
export function ownString(value: string): string {
  return Buffer.from(value, "utf-8").toString("utf-8");
}

/**
 * Read one note's metadata for the index.
 *
 * The file is read once to extract outgoing wikilinks, then the text is
 * dropped: the memory cache and the disk cache hold metadata only (#85).
 * Content is read again, per query, by `contentScan` and snippet extraction.
 */
function readDoc(
  vaultPath: string,
  file: string,
  withContent = false,
): DocRecord {
  const fullPath = path.join(vaultPath, file);
  const content = fs.readFileSync(fullPath, "utf-8");
  const stat = fs.statSync(fullPath);
  const basename = path.basename(file, ".md");
  const { wikilinks } = extractLinks(content);
  return {
    file,
    basename,
    mtime: stat.mtimeMs,
    size: stat.size,
    // Own the targets: see ownString — sliced strings would retain content.
    outgoingLinks: wikilinks.map(ownString),
    // Only the FTS write path keeps the text, and only as far as the
    // transaction that indexes it (#142).
    ...(withContent ? { content } : {}),
  };
}

/**
 * Read a note's text for the content scan or snippet extraction.
 * Returns null when the file vanished or became unreadable after the index
 * walk — the caller treats it as a non-match / empty snippet rather than
 * failing the whole search.
 */
function readNoteContent(vaultPath: string, file: string): string | null {
  try {
    return fs.readFileSync(path.join(vaultPath, file), "utf-8");
  } catch {
    return null;
  }
}

/**
 * Read all docs, build a basename-only MiniSearch index, and compute backlink
 * counts in-memory from already-read content.
 *
 * The basename map (basename → [paths]) lets us resolve wikilinks via O(1)
 * Map lookup instead of the old O(n²) `resolveFileLoose` → `findMatches` →
 * `listFiles` walk. Shallowest-path-first tie-break matches the old semantics.
 *
 * Content is NOT indexed into MiniSearch — that takes ~8s for 26MB. Instead,
 * content matching is done at query time by reading each note from disk and
 * scanning it, then dropping the text. This trades ~8s cold index build for
 * a per-query disk scan (the OS page cache keeps the bytes shared and
 * reclaimable across processes), and retains no note text in memory.
 */
function buildDocsAndBacklinks(
  vaultPath: string,
  ignore?: Ignorer,
): BuildResult {
  const files = listFiles(vaultPath, { ext: "md", ignore });

  const docsArr: DocRecord[] = [];
  const fileMtimes = new Map<string, FileStatSig>();

  for (const file of files) {
    const doc = readDoc(vaultPath, file);
    docsArr.push(doc);
    fileMtimes.set(doc.file, { mtime: doc.mtime, size: doc.size });
  }

  const basenameMap = buildBasenameMap(docsArr);
  const links = recomputeAllLinks(docsArr, basenameMap);

  // Build basename-only MiniSearch index (fast: ~84ms for 2700 files).
  const basenameIndex = rebuildBasenameIndex(docsArr);

  return {
    docs: new Map(docsArr.map((d) => [d.file, d])),
    ...links,
    fileMtimes,
    basenameMap,
    basenameIndex,
  };
}

/**
 * Order basename paths shallowest-first for the wikilink resolve tie-break.
 * Depth is the documented rule; equal depths fall back to lexical order —
 * the order `listFiles` produces — so an incrementally maintained map stays
 * identical to a cold build (a stable sort on insertion order would drift
 * after deletes and re-adds).
 */
function sortByDepth(paths: string[]): void {
  paths.sort((a, b) => {
    const depth = a.split("/").length - b.split("/").length;
    if (depth !== 0) return depth;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** basename (lowercase) → vault-relative paths, shallowest first. */
function buildBasenameMap(docs: Iterable<DocRecord>): Map<string, string[]> {
  const basenameMap = new Map<string, string[]>();
  for (const doc of docs) {
    const key = doc.basename.toLowerCase();
    const existing = basenameMap.get(key);
    if (existing) existing.push(doc.file);
    else basenameMap.set(key, [doc.file]);
  }
  for (const paths of basenameMap.values()) {
    if (paths.length > 1) sortByDepth(paths);
  }
  return basenameMap;
}

/**
 * Resolve a classified target against the basename map.
 * Mirrors `findMatches` + `resolveFileLoose` semantics:
 *  - "path/with/slash" or "*.md" → the ref itself, when any file with that
 *    basename exists
 *  - bare name → basename match, shallowest path wins on ambiguity
 */
function resolveLink(
  basenameMap: Map<string, string[]>,
  link: LinkTarget,
): string | null {
  if (link.ref !== null) return basenameMap.has(link.key) ? link.ref : null;
  return basenameMap.get(link.key)?.[0] ?? null;
}

/** Add one link occurrence to the per-target-key tallies. */
function addLinkCounter(
  bareLinkCounts: Map<string, number>,
  pathLinkCounts: Map<string, Map<string, number>>,
  link: LinkTarget,
): void {
  if (link.ref === null) {
    bareLinkCounts.set(link.key, (bareLinkCounts.get(link.key) ?? 0) + 1);
    return;
  }
  let refs = pathLinkCounts.get(link.key);
  if (!refs) {
    refs = new Map();
    pathLinkCounts.set(link.key, refs);
  }
  refs.set(link.ref, (refs.get(link.ref) ?? 0) + 1);
}

/** Remove one link occurrence, dropping empty counters. */
function removeLinkCounter(
  bareLinkCounts: Map<string, number>,
  pathLinkCounts: Map<string, Map<string, number>>,
  link: LinkTarget,
): void {
  if (link.ref === null) {
    const next = (bareLinkCounts.get(link.key) ?? 0) - 1;
    if (next > 0) bareLinkCounts.set(link.key, next);
    else bareLinkCounts.delete(link.key);
    return;
  }
  const refs = pathLinkCounts.get(link.key);
  if (!refs) return;
  const next = (refs.get(link.ref) ?? 0) - 1;
  if (next > 0) {
    refs.set(link.ref, next);
    return;
  }
  refs.delete(link.ref);
  if (refs.size === 0) pathLinkCounts.delete(link.key);
}

/** Apply a signed change to a resolved per-file count, keeping no zeros. */
function bumpCount(
  counts: Map<string, number>,
  file: string,
  delta: number,
): void {
  const next = (counts.get(file) ?? 0) + delta;
  if (next === 0) counts.delete(file);
  else counts.set(file, next);
}

/** Resolved backlink counts plus the tallies that produced them. */
interface LinkCounts extends LinkCounterState {
  backlinkCounts: Map<string, number>;
}

/**
 * Resolve the per-target-key tallies into per-file counts. O(distinct target
 * keys + path refs) instead of O(link occurrences), and the same answer:
 * every bare link to a key lands on its shallowest path, and every path ref
 * lands on its own spelling while its basename exists.
 */
function resolveAllCounts(
  basenameMap: Map<string, string[]>,
  tallies: LinkCounterState,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [key, occurrences] of tallies.bareLinkCounts) {
    const first = basenameMap.get(key)?.[0];
    if (first !== undefined) {
      counts.set(first, (counts.get(first) ?? 0) + occurrences);
    }
  }
  for (const [key, refs] of tallies.pathLinkCounts) {
    if (!basenameMap.has(key)) continue;
    for (const [ref, occurrences] of refs) {
      counts.set(ref, (counts.get(ref) ?? 0) + occurrences);
    }
  }
  return counts;
}

/** Full pass over every doc's links — the cold path and the delta fallback. */
function recomputeAllLinks(
  docs: Iterable<DocRecord>,
  basenameMap: Map<string, string[]>,
): LinkCounts {
  const bareLinkCounts = new Map<string, number>();
  const pathLinkCounts = new Map<string, Map<string, number>>();
  for (const doc of docs) {
    for (const target of doc.outgoingLinks) {
      addLinkCounter(bareLinkCounts, pathLinkCounts, linkTarget(target));
    }
  }
  const tallies = { bareLinkCounts, pathLinkCounts };
  return {
    ...tallies,
    backlinkCounts: resolveAllCounts(basenameMap, tallies),
  };
}

// ── Snippet extraction ───────────────────────────────────────────

/**
 * Copy a snippet line so it does not retain the whole note text (#140).
 *
 * `String.prototype.split` yields sliced strings that keep the parent alive:
 * a 6 MB note represented by a 20-character snippet still pins all 6 MB for as
 * long as the caller holds the result, so the top 30 hits of a large-note
 * vault retained ~180 MB after the search and after a GC. The UTF-16
 * round-trip copies the code units unchanged, so a lone surrogate (which a
 * vault's notes can contain) survives — a UTF-8 round-trip would replace it.
 */
function ownSnippet(value: string): string {
  return Buffer.from(value, "utf16le").toString("utf16le");
}

function extractSnippets(
  content: string,
  query: string,
  contextLines: number,
  maxSnippetLines?: number,
): { line: number; text: string }[] {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const lines = content.split("\n");
  const matchedLines = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    if (terms.some((t) => lower.includes(t))) {
      matchedLines.add(i);
    }
  }

  const ranges: [number, number][] = [];
  for (const lineIdx of [...matchedLines].sort((a, b) => a - b)) {
    const start = Math.max(0, lineIdx - contextLines);
    const end = Math.min(lines.length - 1, lineIdx + contextLines);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(
        ranges[ranges.length - 1][1],
        end,
      );
    } else {
      ranges.push([start, end]);
    }
  }

  const matchedLineCount = matchedLines.size;
  const snippets: { line: number; text: string }[] = [];
  for (const [start, end] of ranges) {
    for (let i = start; i <= end; i++) {
      const line = lines[i];
      if (line.trim() === "") continue;
      snippets.push({ line: i + 1, text: ownSnippet(line) });
      if (maxSnippetLines && snippets.length >= maxSnippetLines) {
        const shownMatches = new Set<number>();
        for (const s of snippets) {
          if (matchedLines.has(s.line - 1)) shownMatches.add(s.line - 1);
        }
        const remaining = matchedLineCount - shownMatches.size;
        if (remaining > 0) {
          snippets.push({
            line: 0,
            text: `... ${remaining} more match${remaining === 1 ? "" : "es"} in this file`,
          });
        }
        return snippets;
      }
    }
  }

  return snippets;
}

function relativeTime(mtimeMs: number): string {
  const diff = Date.now() - mtimeMs;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

// ── Content scan (hybrid search) ──────────────────────────────────

/**
 * Scan note text for query terms, returning term frequency per file.
 *
 * Each candidate note is read from disk, lowercased, counted, and dropped —
 * one file at a time, nothing retained (#85). The OS page cache holds the
 * raw bytes once for every process, instead of each process holding a
 * separate UTF-16 copy. Still far cheaper than building a MiniSearch content
 * index (~8s) on every cold build.
 *
 * Uses case-insensitive substring matching (matches napkin's prior
 * `extractSnippets` behavior and MiniSearch's `prefix: true` recall). A
 * file deleted or made unreadable between the index walk and this scan is
 * skipped silently.
 */
function contentScan(
  contentPath: string,
  files: Iterable<string>,
  terms: string[],
): Map<string, number> {
  const tf = new Map<string, number>();
  if (terms.length === 0) return tf;
  const lowerTerms = terms.map((t) => t.toLowerCase());
  for (const file of files) {
    const content = readNoteContent(contentPath, file);
    if (content === null) continue;
    const total = countTermHits(content, lowerTerms);
    if (total > 0) tf.set(file, total);
  }
  return tf;
}

/**
 * Count every lowercased-term occurrence in one note's text.
 *
 * The pure half of the content scan, shared with the async path (#102), which
 * reads the note off the event loop and only runs this part on it. Case
 * folding happens here rather than at the call site so both paths compare
 * exactly the same bytes: `contentScan` lowercases once per note, the async
 * scanner does too, and neither may drift from the other or their
 * term-frequency maps stop being identical.
 */
export function countTermHits(content: string, lowerTerms: string[]): number {
  const lo = content.toLowerCase();
  let total = 0;
  for (const term of lowerTerms) {
    let count = 0;
    const len = term.length;
    // Fast path: single-char terms use split (faster than indexOf loop)
    if (len <= 1) {
      count = lo.split(term).length - 1;
    } else {
      let idx = 0;
      for (;;) {
        idx = lo.indexOf(term, idx);
        if (idx === -1) break;
        count++;
        idx += len;
      }
    }
    total += count;
  }
  return total;
}

// ── Vault index resolution (cold / warm / incremental) ───────────

/** The in-memory (JsonStore fallback) view of a vault's index. */
export interface ResolvedIndex {
  basenameIndex: MiniSearch;
  docs: Map<string, DocRecord>;
  backlinkCounts: Map<string, number>;
}

/**
 * Resolve the vault index:
 *   1. Check the in-memory cache (long-lived process fast path).
 *   2. Otherwise ask the index store: if it holds a snapshot, load the
 *      basename index + metadata, and apply an incremental diff (discard
 *      removed, add/replace changed).
 *   3. Otherwise (cold) build from scratch.
 *
 * In all cases the result is kept in the in-memory cache for reuse, and a
 * non-empty incremental diff is persisted (throttled) so the next process
 * does not have to re-read the changed notes.
 */
export function resolveVaultIndex(
  contentPath: string,
  configPath: string,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
  storeOverride?: IndexStore,
): ResolvedIndex {
  // One index per vault (#87): folder scoping is a query-time filter in
  // searchVault, so the memory key and the store never depend on a folder.
  const memKey = memoryCacheKey(contentPath, ignoreFp);
  // The store choice lives behind this call (#94): search.ts never learns
  // whether the snapshot comes from a JSON file or a SQLite database.
  const store = storeOverride ?? createIndexStore(configPath);

  const cached = memoryCache.get(memKey);
  if (cached) {
    return applyIncrementalOrCached(
      contentPath,
      store,
      memKey,
      cached,
      ignoreFp,
      ignorer,
      freshnessMs,
    );
  }

  const diskCache = store.load();
  // A stored snapshot is only valid when it holds a whole-vault view
  // (folder === null; older per-folder caches are treated as a miss and
  // replaced) AND the ignore state matches the current fingerprint — an
  // ignore change can hide/unhide files that incremental diffing against
  // fileMtimes would miss.
  if (
    diskCache &&
    diskCache.folder === null &&
    diskCache.ignoreFingerprint === ignoreFp
  ) {
    const loaded = loadFromDiskCache(diskCache);
    if (loaded) {
      memoryCache.set(memKey, loaded);
      return applyIncrementalOrCached(
        contentPath,
        store,
        memKey,
        loaded,
        ignoreFp,
        ignorer,
        freshnessMs,
      );
    }
  }

  // Cold path — build the whole-vault index from scratch and persist.
  const built = buildDocsAndBacklinks(contentPath, ignorer);
  const fresh: CachedVaultIndex = {
    basenameIndex: built.basenameIndex,
    docs: built.docs,
    backlinkCounts: built.backlinkCounts,
    fileMtimes: built.fileMtimes,
    basenameMap: built.basenameMap,
    bareLinkCounts: built.bareLinkCounts,
    pathLinkCounts: built.pathLinkCounts,
  };
  memoryCache.set(memKey, fresh);
  // A cold build reads every note, so it is a walk: record it for the
  // freshness window (#93).
  recordSearchWalk(contentPath, memKey);
  // A JSON store writes through the throttle (the leading edge fires
  // immediately anyway, and a follow-up diff coalesces); an incremental
  // store takes the bulk snapshot directly — a diff write never needs the
  // throttle (#106).
  persistBuiltIndex(store, memKey, fresh, ignoreFp);
  return {
    basenameIndex: fresh.basenameIndex,
    docs: fresh.docs,
    backlinkCounts: fresh.backlinkCounts,
  };
}

/** The cached view of a vault, when the diff found nothing to change. */
function cachedView(cache: CachedVaultIndex): ResolvedIndex {
  return {
    basenameIndex: cache.basenameIndex,
    docs: cache.docs,
    backlinkCounts: cache.backlinkCounts,
  };
}

/**
 * Bring the cached index up to date with the disk and persist it when anything
 * changed. Three ways through (#93):
 *
 *  - nothing pending and the last walk is inside the freshness window: return
 *    the cache as-is, with no I/O at all. This is the fast path a long-lived
 *    consumer hits on most queries.
 *  - paths this process wrote since the last search: re-stat just those and
 *    apply them through the incremental diff (read-your-writes inside the
 *    window), without a full walk.
 *  - otherwise: walk the vault and diff — the pre-#93 behaviour, and what a
 *    freshness window of 0 always does.
 */
function applyIncrementalOrCached(
  contentPath: string,
  store: IndexStore,
  memKey: string,
  cache: CachedVaultIndex,
  ignoreFp: string,
  ignorer: Ignorer,
  freshnessMs: number,
): ResolvedIndex {
  const pending = takeSearchFreshness(contentPath);

  if (
    !pending.forceWalk &&
    isFreshnessWindowOpen(contentPath, memKey, freshnessMs)
  ) {
    if (pending.dirty.length === 0) return cachedView(cache);
    const updated = applyDiffAndPersist(
      contentPath,
      store,
      memKey,
      cache,
      ignoreFp,
      diffFromDirtyPaths(
        contentPath,
        (file) => cache.fileMtimes.has(file),
        pending.dirty,
        ignorer,
      ),
    );
    return updated ?? cachedView(cache);
  }

  const updated = applyDiffAndPersist(
    contentPath,
    store,
    memKey,
    cache,
    ignoreFp,
    vaultDiff(contentPath, cache, ignorer),
  );
  // Recorded after the walk, so the window opens on a completed walk and
  // never hides a half-applied diff from the next search.
  recordSearchWalk(contentPath, memKey);
  // Without this the store only ever holds the cold snapshot, so every new
  // process re-reads everything added or edited since (#84).
  return updated ?? cachedView(cache);
}

/**
 * Apply one diff to the in-memory index and persist it to the store.
 * Returns null when the diff is empty.
 */
function applyDiffAndPersist(
  contentPath: string,
  store: IndexStore,
  memKey: string,
  cache: CachedVaultIndex,
  ignoreFp: string,
  diff: FileDiff,
): ResolvedIndex | null {
  const updated = applyDiff(contentPath, cache, diff);
  if (!updated) return null;
  persistAppliedDiff(store, memKey, cache, ignoreFp);
  return updated;
}

/**
 * Build a diff from the vault-relative paths this process wrote (#93).
 *
 * A dirty path is re-stat'd — and re-read — unconditionally: signature
 * equality is not a reason to trust the index for a file the process itself
 * just wrote, and a same-length edit in the same filesystem tick reports an
 * unchanged mtime+size (see statAllFiles). Paths the vault walk could not
 * enumerate are dropped: indexing a note that a cold build would exclude
 * would make the incremental result diverge from a fresh one.
 */
function diffFromDirtyPaths(
  contentPath: string,
  isIndexed: (file: string) => boolean,
  dirty: string[],
  ignore?: Ignorer,
): FileDiff {
  const toAdd: FileMtimeEntry[] = [];
  const toRemove: string[] = [];
  for (const file of dirty) {
    if (!isEnumeratedPath(file, ignore)) continue;
    const sig = statFile(contentPath, file);
    if (sig === null) {
      if (isIndexed(file)) toRemove.push(file);
    } else {
      toAdd.push({ file, ...sig });
    }
  }
  return {
    toAdd,
    toRemove,
    unchanged: toAdd.length === 0 && toRemove.length === 0,
  };
}

/** Stat one vault-relative note; null when it is not a readable file. */
function statFile(contentPath: string, file: string): FileStatSig | null {
  try {
    const stat = fs.statSync(path.join(contentPath, file));
    if (!stat.isFile()) return null;
    return { mtime: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * True when the vault walk would list this path — the filter a dirty path
 * must pass before it may enter the index.
 *
 * Mirrors listFiles: only `.md` files are indexed, no path segment may be a
 * SKIP_DIRS entry (pruned unconditionally at descent), and the ignore
 * predicate must pass for the file AND for every ancestor directory, because
 * a dir-only pattern (`build/`) prunes a subtree without matching the files
 * inside it.
 */
export function isEnumeratedPath(file: string, ignore?: Ignorer): boolean {
  if (!file.endsWith(".md")) return false;
  const segments = file.split("/");
  const name = segments[segments.length - 1];
  if (SKIP_DIRS.has(name)) return false;
  let dir = "";
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    if (SKIP_DIRS.has(segment)) return false;
    dir = dir === "" ? segment : `${dir}/${segment}`;
    if (ignore?.ignores(`${dir}/`)) return false;
  }
  return !ignore?.ignores(file);
}

function loadFromDiskCache(cache: IndexSnapshot): CachedVaultIndex | null {
  try {
    const loaded = MiniSearch.loadJSON(cache.index, {
      fields: ["basename"],
      storeFields: ["file"],
      idField: "file",
      searchOptions: {
        boost: { basename: BASENAME_BOOST },
        fuzzy: 0.2,
        prefix: true,
      },
    });
    const docs = new Map<string, DocRecord>();
    for (const d of cache.docs) {
      docs.set(d.file, {
        file: d.file,
        basename: d.basename,
        mtime: d.mtime,
        size: d.size,
        outgoingLinks: cache.outgoingLinks[d.file] ?? [],
      });
    }
    const fileMtimes = new Map(Object.entries(cache.fileMtimes));
    const basenameMap = buildBasenameMap(docs.values());
    // A snapshot written by a version that discarded docs carries their stale
    // posting entries ("dirt"), and those inflate the BM25 document frequency
    // of the live docs they precede until a vacuum — the drift #100 fixes on
    // the incremental path. Rebuilding the basename-only index from the docs
    // just loaded is cheap (~0.4s per 28.7k notes) and only happens once: the
    // next diff persists a clean snapshot. loadJSON cannot be repaired in
    // place, since vacuum() is async and this path is synchronous.
    const basenameIndex =
      loaded.dirtCount === 0 ? loaded : rebuildBasenameIndex(docs.values());
    // Derive the per-target tallies from the cached doc metadata and resolve
    // the counts from them (#92). The tallies are memory-only, so the cache
    // format is unchanged; deriving (instead of trusting the persisted
    // counts) also means a snapshot written before this change — with a
    // different ambiguity tie-break after churn — cannot seed a delta with
    // counts that disagree with the docs.
    const resolved = recomputeAllLinks(docs.values(), basenameMap);
    return {
      basenameIndex,
      docs,
      backlinkCounts: resolved.backlinkCounts,
      fileMtimes,
      basenameMap,
      bareLinkCounts: resolved.bareLinkCounts,
      pathLinkCounts: resolved.pathLinkCounts,
    };
  } catch {
    return null;
  }
}

/**
 * Stat current files and diff against the cached mtime map — the walk half
 * of the incremental update (the apply half is `applyDiff`).
 */
function vaultDiff(
  vaultPath: string,
  cache: CachedVaultIndex,
  ignore?: Ignorer,
): FileDiff {
  const current = statAllFiles(vaultPath, undefined, ignore);
  return diffFileMtimes(Object.fromEntries(cache.fileMtimes), current);
}

/**
 * Apply one diff (a full walk's, or the dirty paths' — #93) to the cached
 * index. Returns null when the diff is empty.
 */
function applyDiff(
  vaultPath: string,
  cache: CachedVaultIndex,
  diff: FileDiff,
): ResolvedIndex | null {
  if (diff.unchanged) {
    return null;
  }

  const changed = diff.toAdd.length + diff.toRemove.length;
  // A bulk diff (checkout, import, folder rename) is cheaper to recompute in
  // one pass than to maintain link by link. The delta costs O(links in the
  // changed docs + links to the affected basenames); a full pass is O(all
  // links) once, so an eighth of the vault is comfortably past the crossover.
  const fullRebuild = changed > cache.docs.size / 8;
  const affected = fullRebuild ? null : snapshotAffectedKeys(cache, diff);

  if (!fullRebuild) {
    // Undo the changed docs' old contributions against the OLD basename map.
    // Subtracting with the new map would decrement the wrong file when an
    // add/remove re-pointed a target.
    for (const file of diff.toRemove) {
      const doc = cache.docs.get(file);
      if (doc) removeDocLinks(cache, doc, affected);
    }
    for (const entry of diff.toAdd) {
      const doc = cache.docs.get(entry.file);
      if (doc) removeDocLinks(cache, doc, affected);
    }
  }

  removeFromIndex(cache, diff.toRemove);
  addToIndex(vaultPath, cache, diff.toAdd);

  if (fullRebuild) {
    const counted = recomputeAllLinks(cache.docs.values(), cache.basenameMap);
    cache.backlinkCounts = counted.backlinkCounts;
    cache.bareLinkCounts = counted.bareLinkCounts;
    cache.pathLinkCounts = counted.pathLinkCounts;
  } else {
    // Add the changed docs' new contributions against the NEW map.
    for (const entry of diff.toAdd) {
      const doc = cache.docs.get(entry.file);
      if (!doc) continue;
      for (const target of doc.outgoingLinks) {
        const link = linkTarget(target);
        addLinkCounter(cache.bareLinkCounts, cache.pathLinkCounts, link);
        const resolved = resolveLink(cache.basenameMap, link);
        if (resolved !== null) bumpCount(cache.backlinkCounts, resolved, 1);
      }
    }

    // Move the unchanged docs' contributions for keys whose path set changed.
    // The changed docs' own links were moved above, so their old occurrences
    // are excluded from the snapshot tallies.
    if (affected) {
      for (const key of affected.values()) {
        const paths = cache.basenameMap.get(key.key);
        const newFirst = paths?.[0] ?? null;
        const present = paths !== undefined;
        const bare = key.bare - key.changedBare;
        if (bare !== 0 && key.oldFirst !== newFirst) {
          if (key.oldFirst !== null) {
            bumpCount(cache.backlinkCounts, key.oldFirst, -bare);
          }
          if (newFirst !== null) {
            bumpCount(cache.backlinkCounts, newFirst, bare);
          }
        }
        if (key.wasPresent !== present) {
          // Path refs resolve to their own spelling whenever the basename
          // exists, so only an existence flip moves them.
          for (const [ref, count] of key.refs) {
            const moved = count - (key.changedRefs.get(ref) ?? 0);
            if (moved === 0) continue;
            if (key.wasPresent) bumpCount(cache.backlinkCounts, ref, -moved);
            if (present) bumpCount(cache.backlinkCounts, ref, moved);
          }
        }
      }
    }
  }

  // Persistence is the caller's job (applyIncrementalOrCached) — it owns the
  // config path, the ignore fingerprint, and the write throttle.
  return {
    basenameIndex: cache.basenameIndex,
    docs: cache.docs,
    backlinkCounts: cache.backlinkCounts,
  };
}

/** A basename group whose path set changes in this diff (#92). */
interface AffectedKey {
  key: string;
  /** Shallowest path before the diff; null when the key was absent. */
  oldFirst: string | null;
  wasPresent: boolean;
  /** Link tallies before the diff. */
  bare: number;
  refs: Map<string, number>;
  /** Occurrences among the changed docs' OLD links, excluded when moving. */
  changedBare: number;
  changedRefs: Map<string, number>;
}

/**
 * Snapshot the basename groups an add/remove/rename can redirect: their old
 * shallowest path and their link tallies. Pure edits change no path set, so
 * they need no snapshot at all.
 */
function snapshotAffectedKeys(
  cache: CachedVaultIndex,
  diff: FileDiff,
): Map<string, AffectedKey> | null {
  const keys = new Set<string>();
  for (const file of diff.toRemove) {
    keys.add(path.basename(file, ".md").toLowerCase());
  }
  for (const entry of diff.toAdd) {
    // A modified doc keeps its path, so only genuinely new paths change a
    // basename's path set (a rename arrives as a remove plus an add).
    if (!cache.docs.has(entry.file)) {
      keys.add(path.basename(entry.file, ".md").toLowerCase());
    }
  }
  if (keys.size === 0) return null;

  const affected = new Map<string, AffectedKey>();
  for (const key of keys) {
    const paths = cache.basenameMap.get(key);
    const refs = cache.pathLinkCounts.get(key);
    affected.set(key, {
      key,
      oldFirst: paths?.[0] ?? null,
      wasPresent: paths !== undefined,
      bare: cache.bareLinkCounts.get(key) ?? 0,
      refs: refs ? new Map(refs) : new Map(),
      changedBare: 0,
      changedRefs: new Map(),
    });
  }
  return affected;
}

/** Subtract one doc's old link contributions (against the current map). */
function removeDocLinks(
  cache: CachedVaultIndex,
  doc: DocRecord,
  affected: Map<string, AffectedKey> | null,
): void {
  for (const target of doc.outgoingLinks) {
    const link = linkTarget(target);
    removeLinkCounter(cache.bareLinkCounts, cache.pathLinkCounts, link);
    const resolved = resolveLink(cache.basenameMap, link);
    if (resolved !== null) bumpCount(cache.backlinkCounts, resolved, -1);
    if (!affected) continue;
    const entry = affected.get(link.key);
    if (!entry) continue;
    if (link.ref === null) {
      entry.changedBare++;
    } else {
      entry.changedRefs.set(
        link.ref,
        (entry.changedRefs.get(link.ref) ?? 0) + 1,
      );
    }
  }
}

/** Build a basename-only index from doc metadata (cold build, dirt repair). */
function rebuildBasenameIndex(docs: Iterable<DocRecord>): MiniSearch {
  const index = new MiniSearch({ ...BASENAME_INDEX_OPTIONS });
  index.addAll([...docs]);
  return index;
}

/**
 * Drop one doc from the basename index, using the fields it was indexed with.
 *
 * `discard(id)` is the cheaper call, but it only marks the doc's posting
 * entries as obsolete: they stay in the inverted index until a vacuum, and
 * `termResults` derives BM25 document frequency from the posting-list size,
 * decrementing it for a stale entry only when it reaches that entry. Live docs
 * visited before it therefore score against a document frequency that still
 * counts documents the index no longer has (#100) — an incrementally updated
 * index ranked differently from a cold build of the same vault. `remove`
 * takes the stored fields (we keep file and basename) and deletes the postings
 * immediately, leaving the statistics exactly those of the live documents.
 */
function removeFromBasenameIndex(
  cache: CachedVaultIndex,
  doc: DocRecord,
): void {
  if (!cache.basenameIndex.has(doc.file)) return;
  cache.basenameIndex.remove({ file: doc.file, basename: doc.basename });
}

/** Remove deleted docs from the MiniSearch index, docs map and basename map. */
function removeFromIndex(cache: CachedVaultIndex, files: string[]): void {
  for (const file of files) {
    const doc = cache.docs.get(file);
    if (doc) removeFromBasenameIndex(cache, doc);
    cache.docs.delete(file);
    cache.fileMtimes.delete(file);
    const key = path.basename(file, ".md").toLowerCase();
    const paths = cache.basenameMap.get(key);
    if (!paths) continue;
    const idx = paths.indexOf(file);
    if (idx !== -1) paths.splice(idx, 1);
    if (paths.length === 0) cache.basenameMap.delete(key);
  }
}

/** Read and index added/modified docs, appending new paths to their group. */
function addToIndex(
  vaultPath: string,
  cache: CachedVaultIndex,
  entries: FileMtimeEntry[],
): void {
  for (const entry of entries) {
    const doc = readDoc(vaultPath, entry.file);
    const previous = cache.docs.get(doc.file);
    const key = doc.basename.toLowerCase();
    if (!cache.docs.has(doc.file)) {
      const paths = cache.basenameMap.get(key);
      if (paths) {
        paths.push(doc.file);
        // Keep the group ordered for the resolve tie-break. Sorting here
        // covers both the delta and the full-rebuild branch.
        sortByDepth(paths);
      } else {
        cache.basenameMap.set(key, [doc.file]);
      }
    }
    // A modified doc keeps its id but may have a new basename, so the old
    // version must be removed with the fields it was indexed with (#100).
    if (previous) removeFromBasenameIndex(cache, previous);
    cache.basenameIndex.add(doc);
    cache.docs.set(doc.file, doc);
    cache.fileMtimes.set(doc.file, { mtime: doc.mtime, size: doc.size });
  }
}

/**
 * Convert the in-memory index to an `IndexSnapshot` and hand it to the store.
 *
 * Cold and incremental paths both call this with the same in-memory shape, so
 * what is stored is a single full snapshot either way — a snapshot written
 * incrementally loads exactly like one built cold. Note text is never
 * written: docs carry metadata only (#85), so the snapshot stays small and a
 * process that loads it retains no content.
 *
 * Best-effort: search works without a store, so failures are swallowed.
 */
function buildSnapshot(
  state: CachedVaultIndex,
  ignoreFp: string,
): IndexSnapshot {
  const docsArr = [...state.docs.values()];
  const outgoingLinks: Record<string, string[]> = {};
  for (const d of docsArr) outgoingLinks[d.file] = d.outgoingLinks;
  return {
    // Kept for format compatibility (#87): the snapshot always holds the
    // whole vault now, so this is always null. A stored snapshot with a
    // non-null folder is an old per-folder one and is treated as a miss.
    folder: null,
    fileMtimes: Object.fromEntries(state.fileMtimes),
    index: JSON.stringify(state.basenameIndex),
    docs: docsArr.map((d) => ({
      file: d.file,
      basename: d.basename,
      mtime: d.mtime,
      size: d.size,
    })),
    backlinkCounts: Object.fromEntries(state.backlinkCounts),
    outgoingLinks,
    ignoreFingerprint: ignoreFp,
  };
}

function persistCache(
  store: IndexStore,
  state: CachedVaultIndex,
  ignoreFp: string,
): void {
  try {
    store.save(buildSnapshot(state, ignoreFp));
  } catch {
    // Best-effort persistence — search still works without it.
  }
}

/**
 * Persist a cold-built index through the throttle — the leading edge still
 * fires immediately. (The in-memory path only runs with `JsonStore`; a
 * SQLite store is queried in place, see `searchViaStore`.)
 */
function persistBuiltIndex(
  store: IndexStore,
  cacheKey: string,
  state: CachedVaultIndex,
  ignoreFp: string,
): void {
  persistCacheThrottled(store, cacheKey, state, ignoreFp);
}

/** Persist an applied diff: a snapshot-only store rewrites through the throttle. */
function persistAppliedDiff(
  store: IndexStore,
  cacheKey: string,
  state: CachedVaultIndex,
  ignoreFp: string,
): void {
  persistCacheThrottled(store, cacheKey, state, ignoreFp);
}

/**
 * Persist the snapshot for `cacheKey`, at most once per CACHE_WRITE_INTERVAL_MS.
 *
 * Leading edge: the first write after the window happens right away, which is
 * what makes a one-shot CLI process persist at all. Writes inside the window
 * are coalesced into a single trailing write of the latest state, on an
 * `unref()`'d timer so a pending flush never keeps a CLI process alive (a
 * long-lived extension process flushes normally).
 *
 * The throttle belongs to the caller, not to the store: it exists because a
 * `save()` rewrites the whole snapshot (O(vault) bytes), which is what
 * `JsonStore` costs. `SqliteStore`'s per-file deltas make it unnecessary and
 * retire it (#94).
 */
function persistCacheThrottled(
  store: IndexStore,
  cacheKey: string,
  state: CachedVaultIndex,
  ignoreFp: string,
): void {
  const now = Date.now();
  const elapsed = now - (lastCacheWriteAt.get(cacheKey) ?? 0);

  if (elapsed >= CACHE_WRITE_INTERVAL_MS) {
    // A blocking call can push us past the deadline before the trailing timer
    // ran; drop it rather than write the same snapshot twice.
    cancelPendingWrite(cacheKey);
    lastCacheWriteAt.set(cacheKey, now);
    persistCache(store, state, ignoreFp);
    return;
  }

  const pending = pendingCacheWrites.get(cacheKey);
  if (pending) {
    // Inside the window with a flush already scheduled: only refresh what the
    // trailing write will serialize (the state object is mutated in place, so
    // in practice this is the same reference).
    pending.store = store;
    pending.state = state;
    pending.ignoreFp = ignoreFp;
    return;
  }

  const timer = setTimeout(() => {
    const entry = pendingCacheWrites.get(cacheKey);
    pendingCacheWrites.delete(cacheKey);
    if (!entry) return;
    lastCacheWriteAt.set(cacheKey, Date.now());
    persistCache(entry.store, entry.state, entry.ignoreFp);
  }, CACHE_WRITE_INTERVAL_MS - elapsed);
  // Never keep the process alive just to flush a cache.
  timer.unref();
  pendingCacheWrites.set(cacheKey, { timer, store, state, ignoreFp });
}

// ── Folder scoping (query-time filter) ──────────────────────────

/**
 * Normalise a user-supplied folder scope the way listFiles resolves it:
 * joined under the vault root (path.join collapses leading/trailing
 * slashes, "./" segments, and OS separators), then re-relativised to the
 * vault root. Returns null when there is no effective scope (no path, or
 * the path resolves to the vault root itself, e.g. ".").
 *
 * A scope that escapes the vault ("../x") yields a prefix no
 * vault-relative file can match, so it returns no results — the
 * whole-vault index cannot serve external directories the way the old
 * folder-scoped walk could.
 */
export function normalizeFolderScope(
  contentPath: string,
  folder: string | undefined,
): string | null {
  if (!folder) return null;
  const rel = path
    .relative(contentPath, path.join(contentPath, folder))
    .split(path.sep)
    .join("/");
  return rel === "" ? null : rel;
}

// ── Public search API ─────────────────────────────────────────────

/**
 * Resolve the freshness window (#93): per-call option > vault config > `0`.
 *
 * A window of 0 means "validate against disk on every search", which is what
 * the CLI and a default SDK instance do — behaviour is unchanged unless a
 * long-lived consumer asks for a window. Negative or non-finite values fall
 * back to 0: never skipping the walk is the safe reading of a bad number.
 */
export function resolveFreshnessMs(
  configValue: number | undefined,
  optionValue: number | undefined,
): number {
  const raw = optionValue ?? configValue ?? 0;
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function searchVault(
  contentPath: string,
  configPath: string,
  query: string,
  opts?: SearchOptions,
): SearchResult[] {
  // The sync API is the CLI's: a one-shot process with no event loop to
  // protect, so a blocking busy timeout is the simplest correct thing
  // (#142). The async API selects the non-blocking profile.
  setBusyTimeoutProfile("cli");
  const config = loadConfig(configPath);
  // Single fingerprint computation: loadIgnorer computes it for its memo key
  // and returns it, so the disk-cache validity check, memoryCacheKey, and
  // persist all reuse the same value instead of re-hashing ignore files.
  const { ignorer, fingerprint: ignoreFp } = loadIgnorer(
    contentPath,
    configPath,
  );
  const freshnessMs = resolveFreshnessMs(
    config.search.freshnessMs,
    opts?.freshnessMs,
  );

  // Folder scope is a query-time filter over the whole-vault index (#87):
  // a path-segment prefix match so "foo" matches "foo/x.md" and
  // "foo/bar/y.md" but NOT "foobar/x.md". A folder that does not exist
  // yields no in-scope files — same empty result listFiles produced.
  const folderScope = normalizeFolderScope(contentPath, opts?.path);

  const store = acquireQueryStore(configPath);
  let fallback: IndexStore | undefined;
  if (store !== null) {
    // #109: the SQLite store is queried per search; nothing of the index is
    // held in this process afterwards. Any failure (locked, corrupt, I/O)
    // answers THIS search from the in-memory path below — never a crash.
    try {
      return searchViaStore(
        store,
        contentPath,
        configPath,
        config,
        ignorer,
        ignoreFp,
        freshnessMs,
        folderScope,
        query,
        opts,
      );
    } catch (error) {
      reportIndexStoreFailure(configPath, store, error);
      fallback = new JsonStore(configPath);
      // The freshness window was opened by a walk of the SQLite store, and
      // the failed refresh may already have taken this process's dirty
      // paths. Neither describes the JSON snapshot the fallback loads (it
      // can be arbitrarily old), so the fallback walks the vault.
      markSearchWalkStale(contentPath);
    } finally {
      releaseQueryStore(store);
    }
  }

  const { basenameIndex, docs, backlinkCounts } = resolveVaultIndex(
    contentPath,
    configPath,
    ignorer,
    ignoreFp,
    freshnessMs,
    fallback,
  );

  const view = {
    basenameIndex,
    docs,
    backlinkCounts,
  };
  const { basenameScores, scanFiles } = planInMemorySearch(
    view,
    folderScope,
    query,
  );
  const contentTf = contentScan(contentPath, scanFiles, contentTerms(query));

  const results = rankAndRender(
    contentPath,
    config,
    query,
    opts,
    basenameScores,
    contentTf,
    docHitInfo(docs, backlinkCounts),
  );
  // A one-off fallback must not leave a whole-vault index in the heap.
  if (fallback) forgetInMemoryIndex(contentPath, ignoreFp);
  return results;
}

/**
 * The candidate set of one in-memory search: basename BM25 scores restricted
 * to the folder scope, and the files whose text the content scan must read.
 *
 * Shared with the async path (#102) so both build the same candidates in the
 * same order — the score map's insertion order breaks ties after the stable
 * sort in `rankHits`, exactly as the pre-#102 code did.
 */
export function planInMemorySearch(
  index: ResolvedIndex,
  folderScope: string | null,
  query: string,
): { basenameScores: Map<string, number>; scanFiles: string[] } {
  // Basename BM25 search (fast), restricted to in-scope files.
  const inScope =
    folderScope === null
      ? null
      : (file: string) => file.startsWith(`${folderScope}/`);
  const basenameScores = new Map<string, number>();
  for (const r of index.basenameIndex.search(query)) {
    const id = r.id as string;
    if (inScope && !inScope(id)) continue;
    basenameScores.set(id, r.score);
  }

  // Content substring scan (one note at a time, read from disk), restricted
  // to in-scope docs — out-of-folder docs are never candidates.
  const scanFiles: string[] = [];
  for (const file of index.docs.keys()) {
    if (!inScope || inScope(file)) scanFiles.push(file);
  }
  return { basenameScores, scanFiles };
}

/** Per-hit facts (recency, backlinks) for the in-memory index path. */
export function docHitInfo(
  docs: Map<string, DocRecord>,
  backlinkCounts: Map<string, number>,
): (files: string[]) => Map<string, HitInfo> {
  return (files) => {
    const info = new Map<string, HitInfo>();
    for (const file of files) {
      const doc = docs.get(file);
      if (!doc) continue;
      // Backlink counts are whole-vault by design (#87): links from outside
      // a folder scope still count — they reflect a note's real importance.
      info.set(file, {
        mtime: doc.mtime,
        links: backlinkCounts.get(file) || 0,
      });
    }
    return info;
  };
}

/**
 * Drop the in-memory index for a vault.
 *
 * A search answered from a one-off fallback (the store failed for this query)
 * must not leave a whole-vault index in the heap for the process lifetime.
 */
export function forgetInMemoryIndex(
  contentPath: string,
  ignoreFp: string,
): void {
  memoryCache.delete(memoryCacheKey(contentPath, ignoreFp));
}

/** Whitespace-split, lowercased content-scan terms. */
export function contentTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

export interface HitInfo {
  mtime: number;
  /** Resolved inbound link count. */
  links: number;
}

/** One hit after scoring and ranking, before its note text is read. */
export interface RankedHit {
  file: string;
  /** Composite score, rounded the way the public API reports it. */
  score: number;
  links: number;
  /** Raw mtime — recency is already folded into `score`. */
  mtime: number;
}

/**
 * Merge basename + content hits, score, and rank the top results.
 *
 * Shared by the in-memory path and the store path: both hand over the same
 * two score maps and a lookup for the per-hit facts (recency, backlinks).
 * Rendering is a separate step (`renderHit`) so the async path (#102) can
 * read the notes off the event loop while scoring what it already has.
 */
export function rankHits(
  config: ReturnType<typeof loadConfig>,
  opts: SearchOptions | undefined,
  basenameScores: Map<string, number>,
  contentTf: Map<string, number>,
  infoOf: (files: string[]) => Map<string, HitInfo>,
): RankedHit[] {
  // Merge basename + content hits.
  const allHits = new Set([...basenameScores.keys(), ...contentTf.keys()]);
  if (allHits.size === 0) return [];
  const info = infoOf([...allHits]);

  const scored: Array<{
    file: string;
    composite: number;
    links: number;
    _mtime: number;
  }> = [];
  for (const file of allHits) {
    const hit = info.get(file);
    if (!hit) continue;
    const bm25 = basenameScores.get(file) || 0;
    const tf = contentTf.get(file) || 0;
    scored.push({
      file,
      composite:
        bm25 * BASENAME_BOOST +
        tf * CONTENT_TF_WEIGHT +
        hit.links * BACKLINK_WEIGHT,
      links: hit.links,
      _mtime: hit.mtime,
    });
  }

  // Normalise recency across the result set.
  let maxMtime = -Infinity;
  let minMtime = Infinity;
  for (const r of scored) {
    if (r._mtime > maxMtime) maxMtime = r._mtime;
    if (r._mtime < minMtime) minMtime = r._mtime;
  }
  const mtimeRange = maxMtime - minMtime || 1;
  for (const s of scored) {
    s.composite += ((s._mtime - minMtime) / mtimeRange) * RECENCY_WEIGHT;
  }

  scored.sort((a, b) => b.composite - a.composite);
  const limit = opts?.limit ?? config.search.limit;
  const topN = scored.slice(0, Math.min(limit, scored.length));

  return topN.map((s) => ({
    file: s.file,
    score: Math.round(s.composite * 10) / 10,
    links: s.links,
    mtime: s._mtime,
  }));
}

/**
 * Render one ranked hit: the public shape, with snippets built from the note's
 * text. The caller supplies the text — read synchronously by `rankAndRender`,
 * with `fs.promises` by the async path.
 */
export function renderHit(
  hit: RankedHit,
  content: string,
  query: string,
  opts: SearchOptions | undefined,
  contextLines: number,
): SearchResult {
  return {
    file: hit.file,
    score: hit.score,
    links: hit.links,
    modified: relativeTime(hit.mtime),
    snippets:
      opts?.snippets === false
        ? []
        : extractSnippets(
            content,
            query,
            contextLines,
            MAX_SNIPPET_LINES_PER_FILE,
          ),
  };
}

/**
 * Rank and render in one pass — the sync path's entry to the two steps above.
 *
 * Note text is never cached, so reading the top-N notes is always a disk read
 * (top-N files, not the vault): one at a time, in rank order.
 */
function rankAndRender(
  contentPath: string,
  config: ReturnType<typeof loadConfig>,
  query: string,
  opts: SearchOptions | undefined,
  basenameScores: Map<string, number>,
  contentTf: Map<string, number>,
  infoOf: (files: string[]) => Map<string, HitInfo>,
): SearchResult[] {
  const contextLines = opts?.contextLines ?? config.search.contextLines;
  return rankHits(config, opts, basenameScores, contentTf, infoOf).map((hit) =>
    renderHit(
      hit,
      readNoteContent(contentPath, hit.file) ?? "",
      query,
      opts,
      contextLines,
    ),
  );
}

// ── FTS5 search (#142, #96 step 2) ───────────────────────────────

/**
 * Rank one FTS candidate list into hits.
 *
 * The score is the negated bm25 with the column weights the design measured
 * (title 10, path 3, meta 1, body 1, parts 0.5); the tie-break — mtime, then
 * path — is decided in SQL, so the same query on the same index is
 * deterministic. `links` and `modified` are still reported, from the same
 * per-hit facts the scan path uses.
 *
 * Returns null when FTS5 cannot express the query, which is the caller's
 * signal to answer this search from the scan engine.
 */
function ftsRankHits(
  store: QueryableIndexStore,
  contentPath: string,
  config: ReturnType<typeof loadConfig>,
  opts: SearchOptions | undefined,
  query: string,
  folderScope: string | null,
): RankedHit[] | null {
  const limit = opts?.limit ?? config.search.limit;
  const candidates = rerankCandidates(opts);
  const rows = ftsQuery(store, query, folderScope, Math.max(1, candidates));
  if (rows === null) return null;
  const terms = contentTerms(query);
  const nameScores = basenameScores(rows, terms);
  const counts = new Map<string, number>();
  if (rows.length > limit) {
    for (const row of rows.slice(0, FTS_TF_CANDIDATES)) {
      const text = readNoteContent(contentPath, row.file);
      counts.set(row.file, text === null ? 0 : countTermHits(text, terms));
    }
  }
  const ranked = rankFtsCandidates(rows, counts, nameScores, limit);
  const info = store.hitInfo(ranked.map((row) => row.file));
  return ranked.map((row) => ({
    file: row.file,
    score: roundFtsScore(row.score),
    links: info.get(row.file)?.links ?? 0,
    mtime: row.mtime,
  }));
}

/** The candidate window for this call: the page's own size when it is larger. */
export function rerankCandidates(opts: SearchOptions | undefined): number {
  const wanted = opts?.limit ?? 0;
  return Math.max(FTS_RERANK_CANDIDATES, wanted);
}

/**
 * Order the index's candidates (#166).
 *
 * Inside the candidate window a note is scored the way the scan engine scored
 * every note: its bm25, plus the same `CONTENT_TF_WEIGHT` on the count of the
 * query's terms in its text. The count is unnormalised on purpose — that is the
 * whole point of adding it back — and it is only asked of the notes the index
 * already chose. Ties keep the index's order (bm25 desc, then mtime, then path),
 * so a vault whose notes never mention the words still ranks deterministically.
 */
export function rankFtsCandidates<
  T extends { file: string; score: number; mtime: number },
>(
  rows: T[],
  counts: Map<string, number>,
  nameScores: Map<string, number>,
  limit: number,
): T[] {
  const blended = rows.map((row, index) => ({
    row,
    index,
    final:
      row.score +
      (counts.get(row.file) ?? 0) * CONTENT_TF_WEIGHT +
      (nameScores.get(row.file) ?? 0) * FTS_NAME_WEIGHT,
  }));
  blended.sort((a, b) => b.final - a.final || a.index - b.index);
  return blended.slice(0, limit).map((entry) => entry.row);
}

/** Query terms worth looking for in a file name: one letter is noise. */
function nameTerms(terms: string[]): string[] {
  return terms.filter((term) => term.length >= 2);
}

/** The lower-cased word parts of a note's file name, without the extension. */
function nameParts(file: string): string[] {
  return path
    .basename(file)
    .replace(/\.md$/i, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Does this name contain the term, as a word or as a prefix of one? */
function nameHas(parts: string[], term: string): boolean {
  return parts.some((part) => part === term || part.startsWith(term));
}

/**
 * How well a note's FILE NAME answers the query (#166).
 *
 * The scan engine ranked every note partly by a basename bm25, and on a vault
 * where agents name notes after what they are about that is half of "the note
 * I wanted": a query of the note's own words should not sink below a short
 * note that happens to mention them once. The index's columns are note text,
 * so the name signal is added here — it is the path, so it costs no read.
 *
 * Weighted by how rare the term is among the CANDIDATES (an idf over their
 * names, computed from the paths in the window): "update" in a name says
 * little when two hundred other names carry it, and "outcomeof" says almost
 * everything. Without that, a long paraphrase query — the shape an agent
 * writes — lifts whatever note happens to be named after two of its common
 * words over the note that matches it, which is the regression the first,
 * unweighted version of this score showed on a held-out set.
 */
export function basenameScores(
  rows: Array<{ file: string }>,
  terms: string[],
): Map<string, number> {
  const wanted = nameTerms(terms);
  const scores = new Map<string, number>();
  if (wanted.length === 0 || rows.length === 0) return scores;
  const partsOf = new Map<string, string[]>();
  for (const row of rows) partsOf.set(row.file, nameParts(row.file));
  const idf = new Map<string, number>();
  for (const term of wanted) {
    let df = 0;
    for (const parts of partsOf.values()) if (nameHas(parts, term)) df++;
    idf.set(term, 1 / Math.log(2 + df));
  }
  for (const [file, parts] of partsOf) {
    let score = 0;
    for (const term of wanted) {
      if (nameHas(parts, term)) score += idf.get(term) ?? 0;
    }
    if (score > 0) scores.set(file, score);
  }
  return scores;
}

/** Render ranked hits by reading the notes from disk (top-N, never the vault). */
function renderRankedHits(
  contentPath: string,
  config: ReturnType<typeof loadConfig>,
  query: string,
  opts: SearchOptions | undefined,
  hits: RankedHit[],
): SearchResult[] {
  const contextLines = opts?.contextLines ?? config.search.contextLines;
  return hits.map((hit) =>
    renderHit(
      hit,
      readNoteContent(contentPath, hit.file) ?? "",
      query,
      opts,
      contextLines,
    ),
  );
}

/**
 * Build the FTS index for a synchronous search (#142, #149 A5).
 *
 * The sync API is the CLI's path AND the SDK's, so "build here" cannot be the
 * only answer: a one-shot CLI builds in process (nothing to protect, it is
 * about to exit), while a long-lived host gets the same CHILD the async path
 * spawns — heap-capped, OOM-isolated, and blocking only because its caller is.
 *
 * The lock makes an in-process build a no-op when another process is already
 * building: the caller then serves whatever CURRENT holds. A failed build is
 * remembered for {@link BUILD_FAILURE_BACKOFF_MS}, so a vault that cannot
 * build is not re-walked on every search. Either way the scan engine answers.
 */
function buildFtsForSyncSearch(
  store: QueryableIndexStore,
  contentPath: string,
  configPath: string,
): void {
  if (!buildBackoffActive()) {
    if (inProcessBuildsAllowed()) {
      const lock = acquireBuildLock(configPath);
      if (lock !== null) {
        try {
          buildSearchGeneration({
            configPath,
            vaultPath: contentPath,
            heartbeat: () => lock.heartbeat(),
            isLockOwner: () => ownsBuildLock(configPath),
          });
        } catch {
          noteBuildFailure();
        } finally {
          lock.release();
        }
      }
    } else {
      // No lock here: the child takes it itself, and a parent holding it
      // would make its own child skip the build.
      const result = spawnFtsBuildSync({ configPath, vaultPath: contentPath });
      if (!result.built && !result.skipped) noteBuildFailure();
    }
  }
  try {
    store.refreshGeneration();
  } catch {
    // The old handle keeps working; the next search retries the reopen.
  }
}

// ── Store-backed search (#109) ───────────────────────────────────

/**
 * One search against a queryable store: bring the store up to date (cold
 * build, stat-walk diff, or dirty paths inside the freshness window), then
 * answer the query with SQL reads. No whole-vault structure outlives the
 * call.
 */
function searchViaStore(
  store: QueryableIndexStore,
  contentPath: string,
  configPath: string,
  config: ReturnType<typeof loadConfig>,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
  folderScope: string | null,
  query: string,
  opts: SearchOptions | undefined,
): SearchResult[] {
  // #142: the engine switch. "fts" answers from the FTS5 index; the CLI is a
  // one-shot process with no event loop to protect, so it builds the index in
  // process when this generation does not have a complete one yet.
  const engine = resolveSearchEngine(config.search.engine);
  const ftsUsable = engine === "fts" && hasFts5();
  if (engine === "fts" && !hasFts5()) {
    warnOnce(
      "fts-unavailable",
      'the SQLite in this Node build has no FTS5 module, so search.engine "fts" ' +
        "cannot be served; using the scan engine instead. Napkin needs " +
        "Node >= 22.16 for the FTS5 index (the engines floor).",
    );
  }
  if (ftsUsable && (!store.isReady(ignoreFp) || !store.ftsPopulated())) {
    buildFtsForSyncSearch(store, contentPath, configPath);
  }

  refreshStore(store, contentPath, ignorer, ignoreFp, freshnessMs);

  if (ftsUsable && store.ftsPopulated()) {
    const hits = store.readSnapshot(() =>
      ftsRankHits(store, contentPath, config, opts, query, folderScope),
    );
    // A query FTS5 cannot express (no token at all, or a rejected MATCH)
    // falls through to the scan engine below, never to an error.
    if (hits !== null) {
      return renderRankedHits(contentPath, config, query, opts, hits);
    }
  }

  return store.readSnapshot(() => {
    // Basename BM25 over the SQL postings. Statistics (document count, mean
    // field length, document frequency) stay whole-vault; only the hits are
    // restricted to the folder scope, exactly like the in-memory path.
    const basenameScores = new Map<string, number>();
    for (const [file, score] of searchNames(store, query)) {
      if (folderScope !== null && !file.startsWith(`${folderScope}/`)) {
        continue;
      }
      basenameScores.set(file, score);
    }

    const contentTf = contentScan(
      contentPath,
      store.scanPaths(folderScope),
      contentTerms(query),
    );

    return rankAndRender(
      contentPath,
      config,
      query,
      opts,
      basenameScores,
      contentTf,
      (files) => store.hitInfo(files),
    );
  });
}

/** Read one note's index record; null when it vanished or is unreadable. */
function tryReadDoc(
  vaultPath: string,
  file: string,
  withContent = false,
): IndexDiffDoc | null {
  try {
    return readDoc(vaultPath, file, withContent);
  } catch {
    return null;
  }
}

/**
 * Make the store reflect the vault (#93 semantics, store-resident state):
 *
 *  - not built under this ignore state: cold build (read every note once,
 *    one transaction);
 *  - inside the freshness window: only the paths this process wrote are
 *    re-stat'd and applied;
 *  - otherwise: stat walk, streamed comparison against the stored
 *    signatures, apply the diff.
 */
function refreshStore(
  store: QueryableIndexStore,
  contentPath: string,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
): void {
  const memKey = memoryCacheKey(contentPath, ignoreFp);
  const pending = takeSearchFreshness(contentPath);

  if (!store.isReady(ignoreFp)) {
    const docs: IndexDiffDoc[] = [];
    for (const file of listFiles(contentPath, { ext: "md", ignore: ignorer })) {
      const doc = tryReadDoc(contentPath, file);
      if (doc) docs.push(doc);
    }
    store.replaceAll(docs, ignoreFp);
    recordSearchWalk(contentPath, memKey);
    return;
  }

  if (
    !pending.forceWalk &&
    isFreshnessWindowOpen(contentPath, memKey, freshnessMs)
  ) {
    if (pending.dirty.length === 0) return;
    applyStoreDiff(
      store,
      contentPath,
      ignoreFp,
      diffFromDirtyPaths(
        contentPath,
        (file) => store.hasFile(file),
        pending.dirty,
        ignorer,
      ),
    );
    return;
  }

  applyStoreDiff(
    store,
    contentPath,
    ignoreFp,
    walkStoreDiff(store, contentPath, ignorer),
  );
  // Recorded after the apply, so the window opens on a completed walk.
  recordSearchWalk(contentPath, memKey);
}

/**
 * The freshness walk, one directory at a time (#148).
 *
 * Every closed window used to stat the whole vault into one array, then diff it
 * through `diffAgainst`: a vault-wide Map, a Set of unchanged paths and a
 * second filter of the same array. Those are live per-walk structures, and on
 * 36,052 notes they cost V8 a bigger heap that it never hands back.
 *
 * Instead: list one directory, stat its files, diff it against the rows the
 * store keeps for that folder (`folderEntries`, the `files_folder` index) and
 * drop both before the next directory. Peak extra memory is the largest
 * directory's entry list; the contract is `diffAgainst`'s exactly.
 *
 * Folders the walk does not reach are walked as empty: a directory deleted
 * outside napkin, or one the ignore rules now prune, keeps rows no walk visits
 * and they have to be removed. Renames stay remove + add, because nothing here
 * pairs an old path with a new one.
 */
export function walkStoreDiff(
  store: QueryableIndexStore,
  contentPath: string,
  ignorer: Ignorer,
): FileDiff {
  const visited = new Set<string>();
  const acc = new FileDiffAccumulator();
  walkDirectories(
    contentPath,
    { ext: "md", ignore: ignorer },
    (folder, files) => {
      visited.add(folder);
      acc.add(
        diffDirectoryFiles(
          store.folderEntries(folder),
          statDirectory(contentPath, files),
        ),
      );
    },
  );
  // Folders the walk did not reach: deleted on disk, or pruned by the ignore
  // rules while their rows are still in the store. This walk is one unbroken
  // slice — there is no yield for a generation to be republished under it —
  // so the list it started with is still the list to close out. The async walk
  // re-reads it instead (#148, F3).
  for (const folder of store.storedFolders()) {
    if (visited.has(folder)) continue;
    acc.add(diffDirectoryFiles(store.folderEntries(folder), []));
  }
  return acc.finish();
}

/**
 * Keep only the removals whose note is still gone (#140, R2-2).
 *
 * The diff's `toRemove` comes from a listing that can predate a write by the
 * OTHER search path: the async refresh holds the per-vault mutex, a sync
 * search cannot wait on it, and either path's write can land between the
 * other's stat walk and its `saveDiff`. The listing then says "not there"
 * while the store says "indexed", and writing that diff deletes the row the
 * other path just wrote — the note stays invisible for the rest of the
 * freshness window, which is F1's symptom reached through the sync API.
 *
 * One stat per removal settles it, and it does not weaken the ENOENT
 * tolerance: a path that really is gone stays in the list.
 */
function vanishedPaths(contentPath: string, files: string[]): string[] {
  if (files.length === 0) return files;
  return files.filter((file) => statFile(contentPath, file) === null);
}

function applyStoreDiff(
  store: QueryableIndexStore,
  contentPath: string,
  ignoreFp: string,
  diff: FileDiff,
): void {
  if (diff.unchanged) return;
  const upsert: IndexDiffDoc[] = [];
  const vanished: string[] = [];
  // The FTS columns are derived from the note's text, and a note's metadata
  // and FTS rows must land in one transaction (#142). The text is held only
  // until the saveDiff transaction commits.
  const withContent = store.ftsPopulated();
  for (const entry of diff.toAdd) {
    const doc = tryReadDoc(contentPath, entry.file, withContent);
    if (doc) upsert.push(doc);
    else if (store.hasFile(entry.file)) vanished.push(entry.file);
  }
  store.saveDiff({
    upsert,
    remove: [...vanishedPaths(contentPath, diff.toRemove), ...vanished].map(
      (file) => ({ file, basename: path.basename(file, ".md") }),
    ),
    ignoreFingerprint: ignoreFp,
  });
}

export function searchVaultPaginated(
  contentPath: string,
  configPath: string,
  query: string,
  opts?: SearchOptions,
): PaginatedSearchResults {
  const config = loadConfig(configPath);
  return paginateResults(
    searchVault(contentPath, configPath, query, opts),
    config.search.resultsPerPage,
    opts?.page,
  );
}

/**
 * Slice a full ranked list into one page. Shared with `searchVaultPaginatedAsync`
 * (#102) so the two cannot disagree about page bounds or the error text.
 */
export function paginateResults(
  totalResults: SearchResult[],
  resultsPerPage: number,
  page: number | undefined,
): PaginatedSearchResults {
  const pageSize = resultsPerPage;
  const totalPages = Math.max(1, Math.ceil(totalResults.length / pageSize));
  const current = page ?? 1;

  if (current < 1) {
    throw new Error("Page must be >= 1");
  }
  if (current > totalPages) {
    throw new Error(`Page ${current} exceeds total pages (${totalPages})`);
  }

  return {
    results: totalResults.slice((current - 1) * pageSize, current * pageSize),
    totalPages,
    currentPage: current,
    totalResults: totalResults.length,
  };
}
