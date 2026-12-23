/**
 * Async search (#102): `searchAsync` and `searchPaginatedAsync`.
 *
 * The sync API (`searchVault`, `searchPaginated`) is unchanged and remains
 * the CLI's path: a one-shot CLI process has no event loop to protect, and a
 * synchronous call is the simplest thing that works there. A long-lived host
 * (the pi extension) shares its loop with a TUI and a model turn, so on a
 * 34k-note vault a 2 s search is 2 s of a frozen interface — this module is
 * that host's call.
 *
 * ## What is off the loop
 *
 *  - the vault walk: `fs.promises.readdir` / `stat` / `realpath` with the
 *    same filters and symlink semantics as `listFiles` / `statAllFiles`
 *    (see `listFilesAsync`, `statAllFilesAsync`);
 *  - every note read: index refresh (cold build, stat diff, dirty paths) and
 *    the per-query content scan, `DEFAULT_CONCURRENCY` files in flight;
 *  - the CPU the reads feed (link extraction, lowercasing and term counting,
 *    snippet extraction), sliced by `CPU_SLICE_CHARS` / `CPU_SLICE_FILES`
 *    with an explicit yield between slices. `await` on I/O alone is not
 *    enough: the counting for a whole batch would otherwise run as one
 *    microtask chain and hold the loop exactly as the sync path did.
 *
 * ## What is still synchronous, and why
 *
 * `node:sqlite`'s driver (`DatabaseSync`, behind `SqliteStore`) has no async
 * API, and this module does not pretend otherwise: the store calls stay where
 * they are. Each one is bounded, though, and the block is documented here
 * rather than hidden:
 *
 *  - reads are indexed lookups — the candidate path scan is one `ORDER BY
 *    path` range read, the basename postings and per-hit facts (recency,
 *    backlink counts) are one query each. On a 34k-note vault each is a few
 *    milliseconds;
 *  - the incremental write path (`saveDiff`) is one transaction over the
 *    changed files only — a normal search changes nothing;
 *  - the cold build (`replaceAll`) is the one long synchronous step: all docs
 *    in a single transaction, which is exactly the atomicity the store
 *    promises (a crash mid-build must never leave a store that claims data it
 *    does not hold). Chunking it is possible only together with a "build in
 *    progress" store state, so it is left to the follow-up that also owns the
 *    cross-process scan lease. The async path still reads every note off the
 *    loop; what remains on it is the transaction that writes them.
 *
 * A search is also TWO short read transactions rather than one
 * (`SqliteStore.readSnapshot`): the candidate set is pinned, the notes are
 * read and counted asynchronously, then per-hit facts are read from one
 * committed state. Holding one read transaction across seconds of async I/O
 * would pin the WAL and stall checkpoints for every other process — the split
 * costs a concurrent writer's commits landing between the two reads, which is
 * the same staleness a search one moment earlier would have had.
 *
 * ## The JSON fallback
 *
 * `createIndexStore` falls back to `JsonStore` only when SQLite genuinely
 * cannot be used (no `node:sqlite`, read-only or network cache dir). That path
 * keeps a whole-vault index in process memory and maintains it in place, and
 * its resolution (snapshot load, incremental diff, MiniSearch maintenance)
 * stays on the calling thread. The per-query content scan and snippet reads —
 * the bulk of a search — are still async there, so the remaining block is the
 * stat walk plus whatever snapshot load the process needs. Retiring that gap
 * means retiring the fallback, not adding a second async index.
 *
 * ## Identity
 *
 * Both paths must return the same results, byte for byte, including snippets
 * and the order of exact score ties. Every structure the ranking depends on is
 * therefore filled in walk / scan order, never in completion order:
 * `listFilesAsync` sorts like `listFiles`, docs are appended in file order,
 * and the term-frequency map is populated in scan order (a Map's insertion
 * order breaks the stable sort in `rankHits`). `search-async.test.ts` pins
 * that against the sync path, and `scripts/search-eval --async` pins it
 * against a recorded baseline in identity mode.
 *
 * Not in scope: `overviewAsync`. The overview's cold miss is 5-14 s of CPU
 * (term extraction over every note) and it is already off pi's thread in a
 * forked child, so it is a separate issue (#102 scope note).
 */

import { promises as fsp } from "node:fs";
import * as path from "node:path";
import {
  CPU_SLICE_CHARS,
  CPU_SLICE_FILES,
  createSliceClock,
  DEFAULT_CONCURRENCY,
  mapBounded,
  readFileWithBudget,
  readFileWithIndexedSize,
  retryOnBusy,
  SLICE_FOLDERS,
  SliceMeter,
  SNIPPET_SLICE_CHARS,
  SNIPPET_SLICE_FILES,
  sleep,
  yieldToEventLoop,
} from "../utils/async-io.js";
import { loadConfig, resolveSearchEngine } from "../utils/config.js";
import { listFilesAsync, walkDirectoriesAsync } from "../utils/files.js";
import {
  buildBackoffActive,
  noteBuildFailure,
  spawnFtsBuild,
  spawnFtsBuildDetached,
  spawnIndexRefreshDetached,
} from "../utils/fts-build.js";
import { hasFts5, readBuildLock, warnOnce } from "../utils/fts-index.js";
import { type Ignorer, loadIgnorer } from "../utils/ignore.js";
import {
  acquireQueryStoreAsync,
  createIndexStore,
  type IndexDiffDoc,
  type IndexStore,
  type QueryableIndexStore,
  releaseQueryStore,
  reportIndexStoreFailure,
  STORE_BUSY_BACKOFF_MS,
} from "../utils/index-store.js";
import { JsonStore } from "../utils/json-store.js";
import { extractLinks } from "../utils/markdown.js";
import { searchNames } from "../utils/name-search.js";
import {
  diffDirectoryAsync,
  diffDirectoryFiles,
  type FileDiff,
  FileDiffAccumulator,
  statDirectoryAsync,
} from "../utils/search-cache.js";
import {
  isFreshnessWindowOpen,
  markSearchWalkStale,
  recordSearchWalk,
  takeSearchFreshness,
} from "../utils/search-freshness.js";
import {
  StoreBusyError,
  setBusyTimeoutProfile,
} from "../utils/sqlite-store.js";
import {
  contentTerms,
  countTermHits,
  docHitInfo,
  forgetInMemoryIndex,
  fusedFtsHits,
  type HitInfo,
  isEnumeratedPath,
  memoryCacheKey,
  normalizeFolderScope,
  ownString,
  type PaginatedSearchResults,
  paginateResults,
  planInMemorySearch,
  type RankedHit,
  rankHits,
  renderHit,
  resolveFreshnessMs,
  resolveVaultIndex,
  type SearchOptions,
  type SearchResult,
} from "./search.js";

/** Read one note and turn it into the index row it needs. */
async function readRawDoc(
  vaultPath: string,
  file: string,
): Promise<IndexDiffDoc> {
  return readFileWithBudget(
    path.join(vaultPath, file),
    ({ content, mtime, size }) => ({
      file,
      basename: path.basename(file, ".md"),
      mtime,
      size,
      // Own the targets: see ownString — sliced strings retain content.
      outgoingLinks: extractLinks(content).wikilinks.map(ownString),
    }),
  );
}

/**
 * Read and index `files` as a per-file pipeline inside the process read
 * budget (#140): read → extract links → drop the text → release the permit.
 *
 * Notes that vanished between the walk and the read are dropped — the same
 * tolerance `tryReadDoc` gives the sync path. Docs keep the listing order,
 * which decides the store's file ids, and the shared slice meter yields every
 * `CPU_SLICE_CHARS` of note text (or `CPU_SLICE_FILES` notes), so link
 * extraction cannot run as one unbroken microtask chain.
 */
async function readDocs(
  vaultPath: string,
  files: readonly string[],
  withContent = false,
): Promise<IndexDiffDoc[]> {
  const slices = new SliceMeter(CPU_SLICE_CHARS, CPU_SLICE_FILES);
  const rows = await mapBounded(files, DEFAULT_CONCURRENCY, async (file) => {
    try {
      const doc = withContent
        ? await readRawDocWithContent(vaultPath, file)
        : await readRawDoc(vaultPath, file);
      await slices.charge(doc.size);
      return doc;
    } catch {
      return null;
    }
  });
  return rows.filter((doc): doc is IndexDiffDoc => doc !== null);
}

/**
 * Read one note WITH its text, for the FTS write path (#142).
 *
 * The text is held only until the caller's transaction commits, which is why
 * the FTS path writes in bounded batches (see applyFtsDiffAsync) instead of
 * reading a whole diff into memory at once.
 */
async function readRawDocWithContent(
  vaultPath: string,
  file: string,
): Promise<IndexDiffDoc> {
  return readFileWithBudget(
    path.join(vaultPath, file),
    ({ content, mtime, size }) => ({
      file,
      basename: path.basename(file, ".md"),
      mtime,
      size,
      outgoingLinks: extractLinks(content).wikilinks.map(ownString),
      content,
    }),
  );
}

/**
 * The content scan, off the event loop (#85's per-query disk scan).
 *
 * Same counting as `contentScan` (`countTermHits`), same candidate order, so
 * the term-frequency map is identical — including which file a score tie
 * resolves to. Notes are read `DEFAULT_CONCURRENCY` at a time and the counting
 * between reads is sliced by characters: one note can be megabytes, so a
 * slice budget in files alone would not bound it.
 */
/**
 * One note the content scan will read, with the size the index knows for it.
 * The size is the read-budget admission; a note larger than the index said is
 * topped up after the read (see `readFileWithIndexedSize`).
 */
export interface ScanTarget {
  file: string;
  size: number;
}

export async function contentScanAsync(
  contentPath: string,
  files: Iterable<ScanTarget>,
  terms: string[],
): Promise<Map<string, number>> {
  const tf = new Map<string, number>();
  if (terms.length === 0) return tf;
  const lowerTerms = terms.map((t) => t.toLowerCase());
  const all = [...files];
  const counts = new Array<number>(all.length).fill(0);
  // Shared by every worker: "chars since the last yield" is a property of the
  // pipeline, so the loop turns every CPU_SLICE_CHARS over all notes rather
  // than once per worker.
  const slices = new SliceMeter(CPU_SLICE_CHARS);

  // Per-file pipeline (#140): read one note, count it into its own index,
  // drop the text and release the permit before the next read. counts[i] is
  // written by index, so the term map below is filled in candidate order —
  // never in completion order — and tie-breaking is unchanged.
  await mapBounded(all, DEFAULT_CONCURRENCY, async (target, index) => {
    try {
      await readFileWithIndexedSize(
        path.join(contentPath, target.file),
        target.size,
        async (content) => {
          counts[index] = countTermHits(content, lowerTerms);
          await slices.charge(content.length);
        },
      );
    } catch {
      // A note deleted or made unreadable mid-search is skipped silently,
      // exactly like the sync scan's readNoteContent returning null.
    }
  });

  for (let i = 0; i < all.length; i++) {
    if (counts[i] > 0) tf.set(all[i].file, counts[i]);
  }
  return tf;
}

/** Stat one vault-relative note; null when it is not a readable file. */
async function statFileAsync(
  contentPath: string,
  file: string,
): Promise<{ mtime: number; size: number } | null> {
  try {
    const stat = await fsp.stat(path.join(contentPath, file));
    if (!stat.isFile()) return null;
    return { mtime: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * `diffFromDirtyPaths` with async stats: the paths this process wrote since
 * the last search, filtered exactly the way the vault walk would filter them
 * and re-stat'ed unconditionally (see the sync function for why a signature
 * match is not trusted for a file this process just wrote).
 */
async function diffFromDirtyPathsAsync(
  contentPath: string,
  isIndexed: (file: string) => boolean,
  dirty: string[],
  ignore?: Ignorer,
): Promise<FileDiff> {
  const toAdd: { file: string; mtime: number; size: number }[] = [];
  const toRemove: string[] = [];
  for (let start = 0; start < dirty.length; start += DEFAULT_CONCURRENCY) {
    const batch = dirty.slice(start, start + DEFAULT_CONCURRENCY);
    const sigs = await mapBounded(batch, DEFAULT_CONCURRENCY, (file) =>
      statFileAsync(contentPath, file),
    );
    for (let i = 0; i < batch.length; i++) {
      const file = batch[i];
      if (!isEnumeratedPath(file, ignore)) continue;
      const sig = sigs[i];
      if (sig === null) {
        if (isIndexed(file)) toRemove.push(file);
      } else {
        toAdd.push({ file, ...sig });
      }
    }
  }
  return {
    toAdd,
    toRemove,
    unchanged: toAdd.length === 0 && toRemove.length === 0,
  };
}

/**
 * The async twin of `vanishedPaths` (#140, R2-2): keep only the removals
 * whose note is still gone.
 *
 * The walk that produced the diff cannot be inside the store write, and the
 * sync path cannot wait on this module's refresh mutex, so a note created by
 * a sync search between the walk and this call is in the store but not in the
 * walk — and would be deleted by the diff. The re-stat is per REMOVAL, not
 * per note, so a normal refresh pays nothing.
 */
async function vanishedPathsAsync(
  contentPath: string,
  files: string[],
): Promise<string[]> {
  if (files.length === 0) return files;
  const sigs = await mapBounded(files, DEFAULT_CONCURRENCY, (file) =>
    statFileAsync(contentPath, file),
  );
  return files.filter((_, index) => sigs[index] === null);
}

/**
 * Test seam: runs INSIDE the async walk, after its first directory's diff is
 * folded in (#140, R2-2, moved there by #148).
 *
 * It stands for the window in which the sync path — which cannot wait on this
 * module's refresh mutex — writes the store while the async walk is running.
 * The position matters: the write has to land after a diff that already says
 * "this row is gone", which is the only way the vanishedPaths re-stat is what
 * keeps the row alive.
 */
let beforeStoreDiff: (() => Promise<void> | void) | null = null;

/** Test-only: install the post-walk hook (pass null to clear it). */
export function setStoreDiffHookForTests(
  hook: (() => Promise<void> | void) | null,
): void {
  beforeStoreDiff = hook;
}

/** Notes written per transaction when the FTS columns are maintained. */
export const FTS_DIFF_CHUNK = 200;
/** The chunk size in force (tests shrink it: 200 notes is a slow fixture). */
let ftsDiffChunk = FTS_DIFF_CHUNK;

/** Test seam: shrink the incremental batch size (0 restores the default). */
export function setFtsDiffChunkForTests(notes: number): void {
  ftsDiffChunk = notes > 0 ? notes : FTS_DIFF_CHUNK;
}

/** A diff at or above this many notes goes to the builder (#142). */
export const BIG_DIFF_NOTES = 1_000;

/** A diff touching this share of the vault goes to the builder (#142). */
export const BIG_DIFF_FRACTION = 0.05;

/** How long an async search waits for another process's build (#142). */
export const COLD_BUILD_WAIT_MS = 20_000;

/**
 * Retry an operation that hit SQLITE_BUSY, on a timer (#149 F1).
 *
 * The in-process profile sets `busy_timeout = 0`, so node:sqlite returns
 * SQLITE_BUSY immediately instead of freezing the loop inside SQLite. The
 * caller waits a real macrotask (5, 10, 20... up to 100 ms) and tries again;
 * after `STORE_BUSY_BACKOFF_MS` the error is the caller's.
 */
async function withStoreBusyRetry<T>(
  fn: () => Promise<T>,
  maxMs: number = STORE_BUSY_BACKOFF_MS,
): Promise<T> {
  const deadline = Date.now() + maxMs;
  let delay = 5;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof StoreBusyError) || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 100);
    }
  }
}

/** Poll interval while waiting for CURRENT to move. */
const BUILD_WAIT_POLL_MS = 100;

/**
 * True when this diff is cheaper to rebuild than to apply (#142): over 1,000
 * notes, or more than 5% of the vault. The old generation keeps serving
 * while the child rebuilds.
 */
export function isBigDiff(diff: FileDiff, indexed: number): boolean {
  const changed = diff.toAdd.length + diff.toRemove.length;
  if (changed === 0) return false;
  if (changed > BIG_DIFF_NOTES) return true;
  return indexed > 0 && changed / indexed > BIG_DIFF_FRACTION;
}

/**
 * Apply a diff while the FTS columns are maintained (#142).
 *
 * A note's metadata row and its FTS row commit together, so the notes are
 * read and written in batches of {@link FTS_DIFF_CHUNK}: the transaction
 * stays small, the note text of one batch is freed before the next is read,
 * and a yield between batches keeps the loop moving. Removals go in one
 * final transaction.
 */
export async function applyFtsDiffAsync(
  store: QueryableIndexStore,
  contentPath: string,
  ignoreFp: string,
  diff: FileDiff,
): Promise<void> {
  const files = diff.toAdd.map((entry) => entry.file);
  const read = new Set<string>();
  for (let start = 0; start < files.length; start += ftsDiffChunk) {
    const batch = files.slice(start, start + ftsDiffChunk);
    const docs = await readDocs(contentPath, batch, true);
    for (const doc of docs) read.add(doc.file);
    if (docs.length > 0) {
      // Materialised on purpose: retryOnBusy may run the call twice, and a
      // generator would commit an empty batch the second time (#149 F9).
      const upsert = docs;
      await retryOnBusy(() =>
        store.saveDiff({
          upsert,
          remove: [],
          ignoreFingerprint: ignoreFp,
        }),
      );
    }
    await yieldToEventLoop();
  }
  const vanished = files.filter(
    (file) => !read.has(file) && store.hasFile(file),
  );
  const removes = [
    ...(await vanishedPathsAsync(contentPath, diff.toRemove)),
    ...vanished,
  ];
  if (removes.length === 0) return;
  await retryOnBusy(() =>
    store.saveDiff({
      upsert: [],
      remove: removes.map((file) => ({
        file,
        basename: path.basename(file, ".md"),
      })),
      ignoreFingerprint: ignoreFp,
    }),
  );
}

/** `applyStoreDiff` with the notes read off the event loop. */
async function applyStoreDiffAsync(
  store: QueryableIndexStore,
  contentPath: string,
  ignoreFp: string,
  diff: FileDiff,
): Promise<void> {
  if (diff.unchanged) return;
  if (store.ftsPopulated()) {
    await applyFtsDiffAsync(store, contentPath, ignoreFp, diff);
    return;
  }
  const upsert = await readDocs(
    contentPath,
    diff.toAdd.map((entry) => entry.file),
  );
  const read = new Set(upsert.map((doc) => doc.file));
  const vanished = diff.toAdd
    .map((entry) => entry.file)
    .filter((file) => !read.has(file) && store.hasFile(file));
  store.saveDiff({
    upsert,
    remove: [
      ...(await vanishedPathsAsync(contentPath, diff.toRemove)),
      ...vanished,
    ].map((file) => ({ file, basename: path.basename(file, ".md") })),
    ignoreFingerprint: ignoreFp,
  });
}

/**
 * Per-vault refresh mutex (#140, F1).
 *
 * Two overlapping searches used to race on the one destructive piece of
 * process state a vault has: `takeSearchFreshness` pops the dirty set, and
 * B could take it (or see an open window with an empty set) while A was still
 * walking, so a note created before B started was invisible to B — the async
 * API exists precisely so a host can overlap calls.
 *
 * Serialize, do not coalesce: B waits for A's refresh and then runs its OWN,
 * so B applies every path written before B started. Joining A's refresh would
 * be wrong — A may have taken the dirty set before the write. Content scans
 * stay concurrent; only the refresh is per-vault exclusive, and the cold
 * build is included (it writes the store A and B share).
 */
const refreshTails = new Map<string, Promise<void>>();

async function withVaultRefreshLock<T>(
  contentPath: string,
  refresh: () => Promise<T>,
): Promise<T> {
  const previous = refreshTails.get(contentPath) ?? Promise.resolve();
  // A failed refresh must not poison the next waiter: B runs its own and
  // reports its own outcome, exactly as if A had not overlapped it.
  const run = previous.catch(() => {}).then(refresh);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  refreshTails.set(contentPath, tail);
  try {
    return await run;
  } finally {
    if (refreshTails.get(contentPath) === tail)
      refreshTails.delete(contentPath);
  }
}

/**
 * `refreshStore`, with the walk and the note reads off the event loop (#93
 * semantics, store-resident state):
 *
 *  - not built under this ignore state: cold build (every note read async, one
 *    synchronous transaction to write it);
 *  - inside the freshness window: only the paths this process wrote are
 *    re-stat'ed and applied;
 *  - otherwise: async stat walk, streamed comparison against the stored
 *    signatures, async read of the changed notes, one `saveDiff`.
 */
async function refreshStoreAsync(
  store: QueryableIndexStore,
  contentPath: string,
  configPath: string,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
): Promise<void> {
  const memKey = memoryCacheKey(contentPath, ignoreFp);
  const pending = takeSearchFreshness(contentPath);

  if (!store.isReady(ignoreFp)) {
    const files = await listFilesAsync(contentPath, {
      ext: "md",
      ignore: ignorer,
    });
    const docs = await readDocs(contentPath, files);
    store.replaceAll(docs, ignoreFp);
    recordSearchWalk(contentPath, memKey);
    return;
  }

  if (
    !pending.forceWalk &&
    isFreshnessWindowOpen(contentPath, memKey, freshnessMs)
  ) {
    if (pending.dirty.length === 0) return;
    await applyDiffOrRebuildAsync(
      store,
      contentPath,
      configPath,
      ignoreFp,
      await diffFromDirtyPathsAsync(
        contentPath,
        (file) => store.hasFile(file),
        pending.dirty,
        ignorer,
      ),
    );
    return;
  }

  const diff = await walkStoreDiffAsync(store, contentPath, ignorer);
  await applyDiffOrRebuildAsync(store, contentPath, configPath, ignoreFp, diff);
  // Recorded after the apply, so the window opens on a completed walk.
  recordSearchWalk(contentPath, memKey);
}

/**
 * Refresh the published generation WITHOUT putting the whole-vault walk on
 * this search's path (#188).
 *
 * `refreshStoreAsync` above validates before answering, so the first search of
 * a process — the one with no freshness state, and therefore a closed window —
 * pays the walk. Measured on the owner vault (48,844 notes, one fresh `pi`
 * session per run): walk 5.4 s of a 6.8 s first search at load 13, 14.1 s of a
 * 17.2 s first search at load 32, while the FTS query was 1.0–1.4 s and the
 * store open 0.1–0.2 s. A bare `statSync` of the same notes took 14.6 s in the
 * second run, so the file I/O floor alone is over any interactive budget; the
 * walk cannot be optimised into a sub-second first answer.
 *
 * So the first answer comes from the generation on disk — a complete index of
 * the same vault, published by the builder — and the walk runs in a detached
 * child right after it (`spawnIndexRefreshDetached`), applying its diff to
 * that generation. Nothing is skipped:
 *
 *  - a note THIS process wrote is still readable by its own next search, from
 *    the dirty-path diff below, which is a handful of stats;
 *  - the walk still happens, once per freshness window per host, and its
 *    difference lands in the published generation for every later search of
 *    every process — the same rows a walk before the query would have found;
 *  - a cold store is untouched: with no generation to answer from, the walk IS
 *    the build and it still runs here (see the `!isReady` branch of
 *    `refreshStoreAsync`).
 *
 * The cost is bounded staleness: the first search of a session answers with the
 * generation as of the last completed walk instead of blocking up to 15 s to
 * prove it current.
 *
 * The spawn is throttled PER VAULT, not by the freshness window (#169 review):
 * recording a walk here would be a lie — no walk has happened — and
 * `recordSearchWalk` is process-global, so a window opened at spawn time would
 * also make the SYNC path, the CLI, whose contract is validating before
 * answering, skip the walk it owes. The throttle lives in
 * {@link refreshSpawnDue} instead: one child per vault per
 * `max(freshnessMs, REFRESH_SPAWN_FLOOR_MS)`, which also keeps a host that
 * passes `freshnessMs: 0` from spawning a process per search.
 */
async function refreshStoreDeferredAsync(
  store: QueryableIndexStore,
  contentPath: string,
  configPath: string,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
): Promise<void> {
  const memKey = memoryCacheKey(contentPath, ignoreFp);
  const pending = takeSearchFreshness(contentPath);

  if (!store.isReady(ignoreFp)) {
    // No generation to answer from: the walk is the build, and it stays.
    await refreshStoreAsync(
      store,
      contentPath,
      configPath,
      ignorer,
      ignoreFp,
      freshnessMs,
    );
    return;
  }

  // Read-your-writes first: cheap, and it is the only kind of change this
  // session can know about without walking.
  if (pending.dirty.length > 0) {
    await applyDiffOrRebuildAsync(
      store,
      contentPath,
      configPath,
      ignoreFp,
      await diffFromDirtyPathsAsync(
        contentPath,
        (file) => store.hasFile(file),
        pending.dirty,
        ignorer,
      ),
    );
  }

  if (
    !pending.forceWalk &&
    isFreshnessWindowOpen(contentPath, memKey, freshnessMs)
  ) {
    return;
  }

  // Spawned, not awaited: the child holds the builder's lock, so a second host
  // asking at the same moment spawns a child that exits at once instead of
  // walking twice.
  if (!refreshSpawnDue(contentPath, freshnessMs)) return;
  if (spawnIndexRefreshDetached({ configPath, vaultPath: contentPath })) {
    lastRefreshSpawnAt.set(contentPath, Date.now());
  }
}

/**
 * Minimum spacing between two background refreshes of one vault (#188).
 *
 * A host that passes `freshnessMs: 0` — "validate on every search", which the
 * async path now answers from the generation — would otherwise spawn a child
 * per search: the freshness window never opens, so nothing else throttles it.
 * 30 s is far below the interval at which a knowledge vault changes usefully
 * and far above any search rate.
 */
const REFRESH_SPAWN_FLOOR_MS = 30_000;

/** When this process last spawned a background refresh, per vault. */
const lastRefreshSpawnAt = new Map<string, number>();

/** One spawn per vault per `max(freshnessMs, REFRESH_SPAWN_FLOOR_MS)`. */
function refreshSpawnDue(
  contentPath: string,
  freshnessMs: number,
  now: number = Date.now(),
): boolean {
  const last = lastRefreshSpawnAt.get(contentPath);
  if (last === undefined) return true;
  return now - last >= Math.max(freshnessMs, REFRESH_SPAWN_FLOOR_MS);
}

/**
 * The freshness walk on the async path, one directory at a time (#148).
 *
 * Same answer as the sync `walkStoreDiff`, a different way there. The first
 * version of this walk stat'ed every note through `fsp.stat`, one promise per
 * note, and measured 1.7x the sync walk's wall time with a bigger young
 * generation behind it — the per-file promises cost more than the whole-vault
 * structures they replaced. Now:
 *
 *  - one `readdir` per directory, then a SYNCHRONOUS stat per file, fused with
 *    the diff (the folder's stored rows go into a Map, each stat removes its
 *    entry, what is left is a removal);
 *  - one slice clock for the whole walk, shared by the listing and the stat
 *    loop, so a slice yields after `SLICE_BUDGET_MS` and the loop keeps
 *    turning — measured 14 ms longest block on a 36k-note vault;
 *  - a stat slower than `SLOW_STAT_MS` (a cold or networked filesystem)
 *    abandons the sliced shape and finishes the walk on `statDirectoryAsync`,
 *    so a slow disk slows the walk instead of the host.
 *
 * The diff is aggregated (only CHANGED paths, so an untouched vault stays
 * empty) and applied exactly like the whole-vault one: a large diff still goes
 * to the builder, and `vanishedPaths` still re-stats removals.
 */
export async function walkStoreDiffAsync(
  store: QueryableIndexStore,
  contentPath: string,
  ignorer: Ignorer,
): Promise<FileDiff> {
  const tick = createSliceClock();
  const visited = new Set<string>();
  const acc = new FileDiffAccumulator();
  // Sticky: one stat that blocks the loop hands the rest of the walk to the
  // async path, so a slow filesystem slows the walk instead of the host.
  let sliced = true;
  let first = true;
  await walkDirectoriesAsync(
    contentPath,
    { ext: "md", ignore: ignorer, tick },
    async (folder, files) => {
      visited.add(folder);
      // By path, at visit time (#148, F3): a generation refresh renumbers
      // folder ids, so an id from a list taken before the walk could name a
      // different directory by the time the walk reaches this one.
      const stored = store.folderEntries(folder);
      const fused = sliced
        ? await diffDirectoryAsync(contentPath, files, stored, tick)
        : null;
      if (fused !== null) acc.add(fused);
      else {
        sliced = false;
        acc.add(
          diffDirectoryFiles(
            stored,
            await statDirectoryAsync(contentPath, files),
          ),
        );
      }
      if (first) {
        first = false;
        // #140 R2-2: the hook stands in for the sync path writing the store
        // mid-walk. It runs after this directory's diff is folded in, so the
        // write it makes lands where the walk's own answer is already stale —
        // the exact shape the vanishedPaths re-stat exists for.
        if (beforeStoreDiff !== null) await beforeStoreDiff();
      }
      await tick();
    },
  );
  // Re-read after the walk (#148, F3): a folder deleted on disk, pruned by the
  // ignore rules, or created mid-walk still holds rows, and no visit will
  // bring it into the diff. Asking by path again cannot mis-attribute them.
  // Sliced on the walk's own clock (#148, N1): this pass reads one row per
  // directory the store has ever seen, a count nothing prunes yet (#154), so
  // without the check the loop-block promise is bounded by the folder count.
  let unvisited = 0;
  for (const folder of store.storedFolders()) {
    if (visited.has(folder)) continue;
    acc.add(diffDirectoryFiles(store.folderEntries(folder), []));
    unvisited += 1;
    if (unvisited % SLICE_FOLDERS === 0) await tick();
  }
  return acc.finish();
}

/**
 * Apply a diff, or hand a big one to the builder (#142).
 *
 * A diff over 1,000 notes or 5% of the vault is cheaper to rebuild than to
 * apply note by note, and the rebuild happens in a CHILD process: this
 * process keeps serving the generation it has until the child publishes
 * CURRENT.
 */
async function applyDiffOrRebuildAsync(
  store: QueryableIndexStore,
  contentPath: string,
  configPath: string,
  ignoreFp: string,
  diff: FileDiff,
): Promise<void> {
  if (
    diff.unchanged === false &&
    store.ftsPopulated() &&
    isBigDiff(diff, store.fileCount())
  ) {
    spawnFtsBuildDetached({ configPath, vaultPath: contentPath });
    return;
  }
  await applyStoreDiffAsync(store, contentPath, ignoreFp, diff);
}

/**
 * Render the ranked hits: read the top notes `DEFAULT_CONCURRENCY` wide, then
 * extract snippets in slices.
 *
 * Snippet extraction re-scans a whole note per hit (line split, lowercase,
 * term search). With `search.limit` 30 a naive `.map` over the hits measured
 * ~90 ms of unbroken CPU on a 35k-note vault — the largest block left in a
 * warm async search after the content scan was sliced. Slices are budgeted by
 * the text they will touch, not by hit count: one long note is as expensive
 * as a dozen short ones.
 */
async function renderHitsAsync(
  contentPath: string,
  query: string,
  opts: SearchOptions | undefined,
  config: ReturnType<typeof loadConfig>,
  hits: RankedHit[],
): Promise<SearchResult[]> {
  if (hits.length === 0) return [];
  const contextLines = opts?.contextLines ?? config.search.contextLines;
  const results = new Array<SearchResult>(hits.length);
  const slices = new SliceMeter(SNIPPET_SLICE_CHARS, SNIPPET_SLICE_FILES);

  // Per-hit pipeline under the same process read budget (#140, F5): a large
  // `limit` no longer holds the whole top-N in memory at once, and a note is
  // released as soon as its snippet is rendered.
  await mapBounded(hits, DEFAULT_CONCURRENCY, async (hit, index) => {
    try {
      await readFileWithBudget(
        path.join(contentPath, hit.file),
        async ({ content }) => {
          results[index] = renderHit(hit, content, query, opts, contextLines);
          await slices.charge(content.length);
        },
      );
    } catch {
      // Vanished since the scan: rendered with no text, like the sync path.
      results[index] = renderHit(hit, "", query, opts, contextLines);
    }
  });
  return results;
}

/**
 * One search against a queryable store, asynchronously.
 *
 * Two short read transactions (see the module docs): pin the candidate set,
 * scan the notes off the loop, then read per-hit facts and rank from one
 * committed state. Rendering reads the top notes after the transaction is
 * closed — snippets never needed the transaction.
 */
async function searchViaStoreAsync(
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
): Promise<SearchResult[]> {
  await withVaultRefreshLock(contentPath, () =>
    refreshStoreAsync(
      store,
      contentPath,
      configPath,
      ignorer,
      ignoreFp,
      freshnessMs,
    ),
  );
  return queryScanAsync(store, contentPath, config, folderScope, query, opts);
}

/**
 * The scan engine's query half, on an ALREADY refreshed store.
 *
 * Split out so the FTS path can reuse it without refreshing twice: when the
 * query has no token FTS5 can search for, that search is answered by the scan
 * engine — one walk, not two (#149 F11).
 */
async function queryScanAsync(
  store: QueryableIndexStore,
  contentPath: string,
  config: ReturnType<typeof loadConfig>,
  folderScope: string | null,
  query: string,
  opts: SearchOptions | undefined,
): Promise<SearchResult[]> {
  const { basenameScores, scanTargets } = store.readSnapshot(() => {
    // Basename BM25 over the SQL postings. Statistics (document count, mean
    // field length, document frequency) stay whole-vault; only the hits are
    // restricted to the folder scope, exactly like the in-memory path.
    const scores = new Map<string, number>();
    for (const [file, score] of searchNames(store, query)) {
      if (folderScope !== null && !file.startsWith(`${folderScope}/`)) {
        continue;
      }
      scores.set(file, score);
    }
    return {
      basenameScores: scores,
      scanTargets: [...store.scanEntries(folderScope)],
    };
  });

  const contentTf = await contentScanAsync(
    contentPath,
    scanTargets,
    contentTerms(query),
  );
  if (basenameScores.size === 0 && contentTf.size === 0) return [];

  const hits = store.readSnapshot(() =>
    rankHits(config, opts, basenameScores, contentTf, (files) =>
      store.hitInfo(files),
    ),
  );
  return renderHitsAsync(contentPath, query, opts, config, hits);
}

/**
 * Bring the FTS index up to date for one search (#142), returning false when
 * it cannot be served and the scan engine has to answer.
 *
 * Three states:
 *  - the generation has a complete FTS index: an incremental refresh;
 *  - nothing usable, and another process is building: WAIT for CURRENT (up
 *    to {@link COLD_BUILD_WAIT_MS}) instead of starting a second build;
 *  - nothing usable and nobody building: spawn the builder and wait for it.
 *
 * The whole function runs under the caller's per-vault refresh mutex, so two
 * overlapping searches cannot spawn two builds of the same vault.
 */
async function ensureFtsReadyAsync(
  store: QueryableIndexStore,
  contentPath: string,
  configPath: string,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
  backgroundRefresh: boolean,
): Promise<boolean> {
  const ready = () => store.isReady(ignoreFp) && store.ftsPopulated();
  const deadline = Date.now() + COLD_BUILD_WAIT_MS;
  while (!ready() && Date.now() < deadline) {
    const lock = readBuildLock(configPath);
    if (lock === null || lock.stale) break;
    await sleep(BUILD_WAIT_POLL_MS);
    store.refreshGeneration();
  }
  if (!ready() && buildBackoffActive()) return false;
  if (!ready()) {
    const result = await spawnFtsBuild({
      configPath,
      vaultPath: contentPath,
    });
    if (!result.built && !result.skipped) noteBuildFailure();
    store.refreshGeneration();
    if (!result.built && !result.skipped) {
      warnOnce(
        "fts-build-failed",
        "the FTS index build failed, so this search used the scan engine: " +
          (result.output.trim() ||
            "the builder exited with code " + result.code),
      );
      return false;
    }
  }
  if (!ready()) return false;
  // #188: with `backgroundRefresh`, the walk goes to a child AFTER this search
  // answers and the answer comes from the generation; otherwise the walk runs
  // here, before the query, exactly as it always has.
  if (backgroundRefresh) {
    await refreshStoreDeferredAsync(
      store,
      contentPath,
      configPath,
      ignorer,
      ignoreFp,
      freshnessMs,
    );
  } else {
    await refreshStoreAsync(
      store,
      contentPath,
      configPath,
      ignorer,
      ignoreFp,
      freshnessMs,
    );
  }
  return store.ftsPopulated();
}

/**
 * One search answered by the FTS5 index (#142), or null when it cannot be.
 *
 * The query is translated to a MATCH expression, ranked by bm25 in SQL, and
 * only the top notes are read back — for their snippets, never for their
 * content score. That is what removes the per-query whole-vault read: this
 * path reads `limit` notes, not 36,000.
 */
async function searchViaFtsAsync(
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
): Promise<SearchResult[] | null> {
  // #188: a long-lived host answers its first search from the published
  // generation and walks in a child; a strict host (the CLI, a test) still
  // validates before answering.
  const ready = await withVaultRefreshLock(contentPath, () =>
    ensureFtsReadyAsync(
      store,
      contentPath,
      configPath,
      ignorer,
      ignoreFp,
      freshnessMs,
      opts?.backgroundRefresh === true,
    ),
  );
  if (!ready) return null;

  const hits = store.readSnapshot(() =>
    fusedFtsHits(store, config, opts, query, folderScope),
  );
  if (hits === null) {
    // No token to search for (or a MATCH this database rejected): the store
    // is already refreshed above, so answer from the scan engine here instead
    // of walking the vault a second time (#149 F11).
    return queryScanAsync(store, contentPath, config, folderScope, query, opts);
  }
  return renderHitsAsync(contentPath, query, opts, config, hits);
}

/**
 * A search answered from the whole-vault in-memory index (`JsonStore`).
 *
 * Index resolution runs synchronously by design — see "The JSON fallback" in
 * the module docs. The per-query half (content scan, snippets) is the async
 * one, because that is the cost that repeats on every query.
 */
async function searchInMemoryAsync(
  contentPath: string,
  configPath: string,
  query: string,
  opts: SearchOptions | undefined,
  config: ReturnType<typeof loadConfig>,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
  folderScope: string | null,
  store: IndexStore,
  dropIndex: boolean,
): Promise<SearchResult[]> {
  const view = resolveVaultIndex(
    contentPath,
    configPath,
    ignorer,
    ignoreFp,
    freshnessMs,
    store,
  );
  const { basenameScores, scanFiles } = planInMemorySearch(
    view,
    folderScope,
    query,
  );
  // Same admission as the store path: the in-memory docs carry the size.
  const scanTargets: ScanTarget[] = scanFiles.map((file) => ({
    file,
    size: view.docs.get(file)?.size ?? 0,
  }));
  const contentTf = await contentScanAsync(
    contentPath,
    scanTargets,
    contentTerms(query),
  );
  const hits = rankHits(
    config,
    opts,
    basenameScores,
    contentTf,
    docHitInfo(view.docs, view.backlinkCounts),
  );
  const results = await renderHitsAsync(contentPath, query, opts, config, hits);
  // A one-off fallback must not leave a whole-vault index in the heap.
  if (dropIndex) forgetInMemoryIndex(contentPath, ignoreFp);
  return results;
}

/**
 * `searchVault`, off the event loop (#102).
 *
 * Same options, same results, same store side effects (freshness window,
 * dirty-path apply, persistence) as the sync call; only where the work runs
 * differs. Errors from the store fall back exactly like the sync path: the
 * store failure is reported, the freshness walk is marked stale (the failed
 * refresh may have consumed this process's dirty paths), and the search is
 * answered from the JSON snapshot.
 */
export async function searchVaultAsync(
  contentPath: string,
  configPath: string,
  query: string,
  opts?: SearchOptions,
): Promise<SearchResult[]> {
  // #142: a long-lived host must never busy-wait inside the loop, so its
  // connections keep busy_timeout = 0 and retry on a timer instead.
  setBusyTimeoutProfile("in-process");
  const config = loadConfig(configPath);
  const { ignorer, fingerprint: ignoreFp } = loadIgnorer(
    contentPath,
    configPath,
  );
  const freshnessMs = resolveFreshnessMs(
    config.search.freshnessMs,
    opts?.freshnessMs,
  );
  const folderScope = normalizeFolderScope(contentPath, opts?.path);

  // A lease, not a bare handle (#140, F4): overlapping searches share the
  // process-wide store, and it must not be closed under a live call. A
  // contended open is waited out on a timer here, never in a busy loop
  // (#149 F1).
  const store = await acquireQueryStoreAsync(configPath);
  if (store !== null) {
    const run = async (): Promise<SearchResult[]> => {
      // #142: the engine switch. "fts" answers from the FTS5 index; a host
      // without FTS5, a failed build or a query FTS5 cannot express all
      // fall through to the same scan engine below.
      if (resolveSearchEngine(config.search.engine) === "fts") {
        if (!hasFts5()) {
          warnOnce(
            "fts-unavailable",
            'the SQLite in this Node build has no FTS5 module, so search.engine "fts" ' +
              "cannot be served; using the scan engine instead. Napkin needs " +
              "Node >= 22.16 for the FTS5 index (the engines floor).",
          );
        } else {
          const fts = await searchViaFtsAsync(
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
          if (fts !== null) return fts;
        }
      }
      return await searchViaStoreAsync(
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
    };
    try {
      return await withStoreBusyRetry(run);
    } catch (error) {
      // A database another pid was writing is not a failed store: retry later
      // rather than report (and pin) the vault as broken (#149 F1).
      if (error instanceof StoreBusyError) {
        markSearchWalkStale(contentPath);
        return await searchInMemoryAsync(
          contentPath,
          configPath,
          query,
          opts,
          config,
          ignorer,
          ignoreFp,
          freshnessMs,
          folderScope,
          new JsonStore(configPath),
          true,
        );
      }
      // Same recovery as the sync path: answer THIS search from the in-memory
      // index, never a crash, and never a stale freshness window opened by a
      // half-applied store diff.
      reportIndexStoreFailure(configPath, store, error);
      markSearchWalkStale(contentPath);
      return await searchInMemoryAsync(
        contentPath,
        configPath,
        query,
        opts,
        config,
        ignorer,
        ignoreFp,
        freshnessMs,
        folderScope,
        new JsonStore(configPath),
        true,
      );
    } finally {
      releaseQueryStore(store);
    }
  }

  return await searchInMemoryAsync(
    contentPath,
    configPath,
    query,
    opts,
    config,
    ignorer,
    ignoreFp,
    freshnessMs,
    folderScope,
    // Not queryable: the vault's store is `JsonStore`, and the in-memory
    // resolution loads its snapshot through the same cached instance.
    createIndexStore(configPath),
    false,
  );
}

/**
 * `searchVaultPaginated`, off the event loop (#102).
 *
 * Paging is the shared `paginateResults`, so page bounds, the error text and
 * the total count cannot drift from the sync method.
 */
export async function searchVaultPaginatedAsync(
  contentPath: string,
  configPath: string,
  query: string,
  opts?: SearchOptions,
): Promise<PaginatedSearchResults> {
  const config = loadConfig(configPath);
  const results = await searchVaultAsync(contentPath, configPath, query, opts);
  return paginateResults(results, config.search.resultsPerPage, opts?.page);
}
