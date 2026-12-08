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
  DEFAULT_CONCURRENCY,
  mapBounded,
  SNIPPET_SLICE_CHARS,
  SNIPPET_SLICE_FILES,
  yieldToEventLoop,
} from "../utils/async-io.js";
import { loadConfig } from "../utils/config.js";
import { listFilesAsync } from "../utils/files.js";
import { type Ignorer, loadIgnorer } from "../utils/ignore.js";
import {
  createIndexStore,
  type IndexDiffDoc,
  type IndexStore,
  isQueryableIndexStore,
  type QueryableIndexStore,
  reportIndexStoreFailure,
} from "../utils/index-store.js";
import { JsonStore } from "../utils/json-store.js";
import { extractLinks } from "../utils/markdown.js";
import { searchNames } from "../utils/name-search.js";
import { type FileDiff, statAllFilesAsync } from "../utils/search-cache.js";
import {
  isFreshnessWindowOpen,
  markSearchWalkStale,
  recordSearchWalk,
  takeSearchFreshness,
} from "../utils/search-freshness.js";
import {
  contentTerms,
  countTermHits,
  docHitInfo,
  forgetInMemoryIndex,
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

/** One note's text plus the stat its index row needs. */
interface RawDoc {
  file: string;
  content: string;
  mtime: number;
  size: number;
}

/** Read one note's text and stat, or throw (the caller treats it as vanished). */
async function readRawDoc(vaultPath: string, file: string): Promise<RawDoc> {
  const fullPath = path.join(vaultPath, file);
  const [content, stat] = await Promise.all([
    fsp.readFile(fullPath, "utf-8"),
    fsp.stat(fullPath),
  ]);
  return { file, content, mtime: stat.mtimeMs, size: stat.size };
}

/** Read a note's text for the content scan; null when it vanished mid-search. */
async function readNoteContentAsync(
  vaultPath: string,
  file: string,
): Promise<string | null> {
  try {
    return await fsp.readFile(path.join(vaultPath, file), "utf-8");
  } catch {
    return null;
  }
}

/**
 * Turn a batch of read notes into index rows — the CPU half of the read, the
 * link extraction and the string copy `ownString` explains (a sliced regex
 * capture would retain the whole note text in the index, defeating #85).
 *
 * Sliced and yielding: this is the per-note work whose cost grows with vault
 * size, and it is the reason a batch is converted before the next is read
 * (holding every note's text would reintroduce the memory #85 removed).
 */
async function rawDocsToDocs(
  raw: readonly (RawDoc | null)[],
): Promise<IndexDiffDoc[]> {
  const docs: IndexDiffDoc[] = [];
  for (let start = 0; start < raw.length; start += CPU_SLICE_FILES) {
    const end = Math.min(raw.length, start + CPU_SLICE_FILES);
    for (let i = start; i < end; i++) {
      const item = raw[i];
      if (item === null) continue;
      const { wikilinks } = extractLinks(item.content);
      docs.push({
        file: item.file,
        basename: path.basename(item.file, ".md"),
        mtime: item.mtime,
        size: item.size,
        // Own the targets: see ownString — sliced strings retain content.
        outgoingLinks: wikilinks.map(ownString),
      });
    }
    await yieldToEventLoop();
  }
  return docs;
}

/**
 * Read and index `files` in batches, dropping notes that vanished between the
 * walk and the read — the same tolerance `tryReadDoc` gives the sync path.
 * Docs keep the listing order, which decides the store's file ids.
 */
async function readDocs(
  vaultPath: string,
  files: readonly string[],
): Promise<IndexDiffDoc[]> {
  const docs: IndexDiffDoc[] = [];
  for (let start = 0; start < files.length; start += DEFAULT_CONCURRENCY) {
    const batch = files.slice(start, start + DEFAULT_CONCURRENCY);
    const raw = await Promise.all(
      batch.map((file) => readRawDoc(vaultPath, file).catch(() => null)),
    );
    for (const doc of await rawDocsToDocs(raw)) docs.push(doc);
  }
  return docs;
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
export async function contentScanAsync(
  contentPath: string,
  files: Iterable<string>,
  terms: string[],
): Promise<Map<string, number>> {
  const tf = new Map<string, number>();
  if (terms.length === 0) return tf;
  const lowerTerms = terms.map((t) => t.toLowerCase());
  const all = [...files];
  const counts = new Array<number>(all.length).fill(0);

  for (let start = 0; start < all.length; start += DEFAULT_CONCURRENCY) {
    const batch = all.slice(start, start + DEFAULT_CONCURRENCY);
    const contents = await Promise.all(
      batch.map((file) => readNoteContentAsync(contentPath, file)),
    );

    // Count in character-budgeted slices; the map is filled afterwards, in
    // candidate order, never in slice order.
    let sliceStart = 0;
    let sliceChars = 0;
    for (let i = 0; i < contents.length; i++) {
      sliceChars += contents[i]?.length ?? 0;
      if (sliceChars < CPU_SLICE_CHARS && i !== contents.length - 1) continue;
      for (let j = sliceStart; j <= i; j++) {
        const content = contents[j];
        if (content === null) continue;
        counts[start + j] = countTermHits(content, lowerTerms);
      }
      sliceStart = i + 1;
      sliceChars = 0;
      await yieldToEventLoop();
    }
  }

  for (let i = 0; i < all.length; i++) {
    if (counts[i] > 0) tf.set(all[i], counts[i]);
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

/** `applyStoreDiff` with the notes read off the event loop. */
async function applyStoreDiffAsync(
  store: QueryableIndexStore,
  contentPath: string,
  ignoreFp: string,
  diff: FileDiff,
): Promise<void> {
  if (diff.unchanged) return;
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
    remove: [...diff.toRemove, ...vanished].map((file) => ({
      file,
      basename: path.basename(file, ".md"),
    })),
    ignoreFingerprint: ignoreFp,
  });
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
    await applyStoreDiffAsync(
      store,
      contentPath,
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

  const current = await statAllFilesAsync(contentPath, undefined, ignorer);
  await applyStoreDiffAsync(
    store,
    contentPath,
    ignoreFp,
    store.diffAgainst(current),
  );
  // Recorded after the apply, so the window opens on a completed walk.
  recordSearchWalk(contentPath, memKey);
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
  const contents = await mapBounded(hits, DEFAULT_CONCURRENCY, (hit) =>
    readNoteContentAsync(contentPath, hit.file),
  );

  const results: SearchResult[] = [];
  let sliceStart = 0;
  let sliceChars = 0;
  for (let i = 0; i < hits.length; i++) {
    sliceChars += contents[i]?.length ?? 0;
    if (
      sliceChars < SNIPPET_SLICE_CHARS &&
      i - sliceStart + 1 < SNIPPET_SLICE_FILES &&
      i !== hits.length - 1
    ) {
      continue;
    }
    for (let j = sliceStart; j <= i; j++) {
      results.push(
        renderHit(hits[j], contents[j] ?? "", query, opts, contextLines),
      );
    }
    sliceStart = i + 1;
    sliceChars = 0;
    await yieldToEventLoop();
  }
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
  config: ReturnType<typeof loadConfig>,
  ignorer: Ignorer,
  ignoreFp: string,
  freshnessMs: number,
  folderScope: string | null,
  query: string,
  opts: SearchOptions | undefined,
): Promise<SearchResult[]> {
  await refreshStoreAsync(store, contentPath, ignorer, ignoreFp, freshnessMs);

  const { basenameScores, scanFiles } = store.readSnapshot(() => {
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
      scanFiles: [...store.scanPaths(folderScope)],
    };
  });

  const contentTf = await contentScanAsync(
    contentPath,
    scanFiles,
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
  const contentTf = await contentScanAsync(
    contentPath,
    scanFiles,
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

  const store = createIndexStore(configPath);
  if (isQueryableIndexStore(store)) {
    try {
      return await searchViaStoreAsync(
        store,
        contentPath,
        config,
        ignorer,
        ignoreFp,
        freshnessMs,
        folderScope,
        query,
        opts,
      );
    } catch (error) {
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
      store.release();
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
    store,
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
