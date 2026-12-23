import { JsonStore } from "./json-store.js";
import type { NameSource } from "./name-search.js";
import type { FileDiff, FileMtimeEntry, FileStatSig } from "./search-cache.js";
import { lastOpenWasBusy, SqliteStore } from "./sqlite-store.js";

/**
 * Persistence seam for the vault search index (#94).
 *
 * `searchVault` keeps a whole-vault index in process memory and persists it so
 * the next process starts warm instead of walking the vault and reading every
 * note. Two implementations sit behind this interface: `JsonStore` (one
 * whole-snapshot file, the #84 cache) and `SqliteStore` (a SQLite database
 * under `.napkin/cache/`, updated by per-file delta). This interface is the
 * boundary they swap at, so `search.ts` never learns which one it has.
 *
 * Both implementations are synchronous — `JsonStore` is a read plus an atomic
 * rename, and `node:sqlite` is synchronous too — so the seam stays off the
 * async path every query already takes.
 *
 * Contract:
 *
 *  - `load()` returns null whenever the store is missing, unreadable, written
 *    in an incompatible format, or about to be rebuilt. It never throws:
 *    search works without a store, so a broken one is a cold build, not a
 *    failed query.
 *  - `save()` may throw on I/O failure (full disk, read-only directory).
 *    Callers treat persistence as best-effort — the in-memory index is correct
 *    either way — and a failed write leaves the previous snapshot intact.
 *  - A snapshot is a whole-vault view (see `IndexSnapshot`), never a folder
 *    slice: folder scoping is a query-time filter (#87).
 *  - `saveDiff()` (see `IncrementalIndexStore`) persists one applied diff —
 *    per-file upserts and deletes in a single transaction — instead of the
 *    whole snapshot. A store that has it makes the caller-side write throttle
 *    unnecessary, because an incremental persist costs O(changed), not
 *    O(vault).
 *
 * Scope of this PR (#106): a single process. The schema already carries what
 * the cross-process follow-up needs — `files.gen`/`tombstones.gen` (a delta
 * feed: `WHERE gen > :seen`), `meta` keys reserved for a scan lease, and
 * `link_counts` keyed per link target — so it lands without a migration.
 * What a later issue adds on top:
 *
 *  - `acquireScanLease(owner, ttlMs)` / `renewScanLease` /
 *    `releaseScanLease`: one scanner at a time across processes; the others
 *    answer from committed state, at most one scan old (`meta.scan_lease`).
 *  - `readDeltas(sinceGen)` / `currentGeneration()`: files changed or
 *    tombstoned since a generation, so another process patches its in-memory
 *    index instead of walking the vault.
 *  - `markDirty(path)` plus a shared `last_scan_at`: the freshness state
 *    `search-freshness.ts` keeps in process memory today.
 *
 * `JsonStore` stays as the automatic fallback: an older Node without
 * `node:sqlite`, a vault on a network filesystem, a read-only cache dir.
 * There is no user-facing choice — SQLite is THE store and the fallback
 * engages only when the database genuinely cannot be used.
 */

export interface IndexStore {
  /** The stored whole-vault snapshot, or null when there is none to use. */
  load(): IndexSnapshot | null;

  /** Persist a whole-vault snapshot, replacing whatever was stored. */
  save(snapshot: IndexSnapshot): void;
}

/**
 * A store that can persist a per-file diff in one transaction.
 *
 * `saveDiff` is deliberately a separate, optional capability rather than a
 * required method: `JsonStore` cannot do O(changed) writes, and a caller
 * that sees this interface knows the write throttle (`persistCacheThrottled`)
 * is unnecessary — a diff write is cheap.
 */
export interface IncrementalIndexStore extends IndexStore {
  /** Persist the changes of one applied diff, atomically. */
  saveDiff(diff: IndexDiff): void;
}

export function isIncrementalIndexStore(
  store: IndexStore,
): store is IncrementalIndexStore {
  return typeof (store as IncrementalIndexStore).saveDiff === "function";
}

/**
 * A store search queries in place (#109) instead of loading a snapshot.
 *
 * Every method reads on demand and returns plain values; the store keeps
 * nothing proportional to the vault between calls. Search calls `release()`
 * when it is done, so even the connection is not held between searches.
 * `searchVault` treats any throw from these methods as "this store failed
 * for this search" and answers from the in-memory path instead.
 */
export interface QueryableIndexStore extends IncrementalIndexStore, NameSource {
  /** True when the store holds an index built under this ignore state. */
  isReady(ignoreFingerprint: string): boolean;
  /** Replace the whole index (cold build), in one transaction. */
  replaceAll(docs: IndexDiffDoc[], ignoreFingerprint: string): void;
  hasFile(file: string): boolean;
  /**
   * Diff a whole-vault stat walk against the stored signatures, streaming the
   * rows.
   *
   * Kept for callers that already hold the whole list, and as the reference
   * the per-directory walk is verified against (#148): `folderEntries` plus
   * `diffDirectoryFiles` must produce exactly this diff, one directory at a
   * time.
   */
  diffAgainst(current: FileMtimeEntry[]): FileDiff;
  /**
   * The index's folder paths, path-sorted (#148).
   *
   * A per-directory walk needs the stored directories as well as the ones it
   * reaches on disk: a folder deleted outside the index keeps rows no walk
   * visits, and only this list finds them. Bounded by the folder count, not
   * the note count — but note that `folders` rows are only pruned by a full
   * rebuild, so the count is every directory the vault has ever had.
   */
  storedFolders(): string[];
  /**
   * The stored signatures of ONE folder's notes, looked up by PATH at the
   * moment it is visited (#148).
   *
   * The lookup joins `folders` instead of taking a folder id from an earlier
   * list: an id captured before a walk can be renumbered under it by a
   * generation refresh, and then one folder's files would be diffed against
   * another folder's rows. Same shape as a walk entry, so a directory's walk
   * can be diffed against it without materializing the rest of the vault. A
   * folder the index does not know yet has no rows, so its files are all
   * additions.
   */
  folderEntries(folder: string): FileMtimeEntry[];
  /** Stream indexed paths in order, optionally inside a folder scope. */
  scanPaths(folderScope: string | null): IterableIterator<string>;
  /**
   * Stream indexed paths with their indexed size, in the same order.
   * The async content scan admits each note into the read budget at this
   * size, so it needs no stat per note (#140).
   */
  scanEntries(
    folderScope: string | null,
  ): IterableIterator<{ file: string; size: number }>;
  /** Recency and resolved backlink count per path. */
  hitInfo(files: string[]): Map<string, { mtime: number; links: number }>;
  /** Run one search's reads against a single committed state. */
  readSnapshot<T>(fn: () => T): T;
  /** Close the connection (reopened lazily by the next call). */
  release(): void;
  /** Park an unusable database aside so the next open rebuilds it. */
  discard(): void;

  // ── FTS5 (#142, #96 step 2) ──
  /** The database has an FTS5 table (it was created on an FTS5 host). */
  hasNoteFts(): boolean;
  /**
   * The FTS columns are complete AND fresh for this generation. False means
   * the next `search.engine: "fts"` search must rebuild, never query.
   */
  ftsPopulated(): boolean;
  /** The top hits of one MATCH expression, by bm25. */
  ftsSearch(
    match: string,
    folderScope: string | null,
    limit: number,
  ): { file: string; score: number; mtime: number }[];
  /** Rows in the FTS table. */
  ftsDocCount(): number;
  /** Record (and verify) that every note has its FTS row. */
  markFtsComplete(tokenizer?: string): number;
  /** Finish a build: optimize, verify, switch to WAL. */
  finalizeBuild(): { notes: number; fts: boolean };
  /** Notes in the metadata table. */
  fileCount(): number;
  /** Move to the generation CURRENT names now (after a publish). */
  refreshGeneration(): void;
}

export function isQueryableIndexStore(
  store: IndexStore,
): store is QueryableIndexStore {
  return typeof (store as QueryableIndexStore).hitInfo === "function";
}

/**
 * One indexed note. Metadata only — never note text (#85): the content scan
 * reads notes from disk per query, so a warm process retains none.
 *
 * The v3 store adds one exception (#142): `IndexDiffDoc.content`, which the
 * FTS builder and an FTS-enabled incremental write carry as far as the
 * transaction and then drop.
 */
export interface IndexedDoc {
  file: string;
  basename: string;
  mtime: number;
  size: number;
}

/** One upserted doc in a diff — the IndexedDoc plus its outgoing links. */
export interface IndexDiffDoc extends IndexedDoc {
  /** Raw wikilink targets, for the links/link_counts tables. */
  outgoingLinks: string[];
  /**
   * The note's text, when the caller already has it (#142).
   *
   * The FTS5 columns are derived from it in the same transaction as the
   * note's metadata row, so a crash can never leave a note whose FTS row
   * belongs to the previous version. Optional on purpose: a metadata-only
   * writer (the legacy import, a JSON snapshot) leaves it out and the store
   * drops its "FTS is complete" claim instead of indexing a partial note.
   */
  content?: string;
}

/**
 * The changes of one applied diff, for `IncrementalIndexStore.saveDiff`.
 *
 * Everything is post-apply state: `upsert` docs carry the NEW signature and
 * link set, and `remove` carries enough (path + basename) to write a
 * tombstone and repair a loaded basename index without the deleted doc.
 */
export interface IndexDiff {
  /**
   * Added or modified docs, post-change.
   *
   * An Iterable, not an array (#142): the builder streams one chunk's notes
   * inside the transaction instead of materialising the whole chunk — 500
   * bodies at 50-59 MB of old space was the child's peak RSS.
   */
  upsert: Iterable<IndexDiffDoc>;
  /** Removed files (path + basename, for tombstones and index repair). */
  remove: { file: string; basename: string }[];
  /** Ignore fingerprint the diff was applied under. */
  ignoreFingerprint: string;
}

/**
 * A whole-vault index snapshot: everything a fresh process needs to serve
 * searches without walking the vault or reading a note.
 *
 * The field names are the JSON file's, because that is the only format written
 * today and `JsonStore` owns that encoding. `SqliteStore` serves the same
 * shape from its tables, so `search.ts` does not change: `fileMtimes` from
 * `files(mtime,size)`, `docs` and `outgoingLinks` from `files` and
 * `links`, `index` from the basename blob, and `folder` /
 * `ignoreFingerprint` from `meta`.
 */
export interface IndexSnapshot {
  /**
   * Scope of this snapshot — always null (whole vault). Kept for format
   * compatibility: an older per-folder cache is a miss, never a merge.
   */
  folder: string | null;
  /** file → {mtime,size} map, for incremental diffing. */
  fileMtimes: Record<string, FileStatSig>;
  /** JSON-serialized MiniSearch basename index. */
  index: string;
  /** Doc metadata only — never note text (#85). */
  docs: IndexedDoc[];
  /**
   * file → inbound backlink count. Advisory: the load path re-derives
   * resolved counts from `docs`/`outgoingLinks` anyway (#92), so a store
   * that keeps per-target tallies (`SqliteStore`) does not persist this
   * field and returns an empty map.
   */
  backlinkCounts: Record<string, number>;
  /** file → raw wikilink targets (for incremental backlink recompute). */
  outgoingLinks: Record<string, string[]>;
  /**
   * Fingerprint of the ignore-relevant state (config `ignore.*` + both ignore
   * files' {mtime,size}). A mismatch forces a cold rebuild — an ignore change
   * can hide/unhide files that incremental diffing would miss.
   */
  ignoreFingerprint: string;
}

/**
 * Select the store for a vault's config directory.
 *
 * The one place an implementation is chosen — automatically. `SqliteStore`
 * is the store; `JsonStore` engages only when the database cannot be
 * opened (`node:sqlite` missing, a read-only or network filesystem, an
 * unrecoverable file), so a vault on an exotic setup keeps working.
 *
 * Stores are cached per configPath: a long-lived consumer constructs a
 * `Napkin` per call, and reopening the database (plus its prepared
 * statements) on every search would cost a few ms each time.
 */
export function createIndexStore(configPath: string): IndexStore {
  const kind =
    forcedJsonConfigs.has(configPath) || failures.get(configPath) === PIN_AFTER
      ? "json"
      : "sqlite";
  const key = `${configPath}${kind}`;
  const cached = stores.get(key);
  if (cached) return cached;
  if (kind === "json") {
    const store = new JsonStore(configPath);
    stores.set(key, store);
    return store;
  }
  const sqlite = SqliteStore.open(configPath);
  if (sqlite !== null) {
    stores.set(key, sqlite);
    return sqlite;
  }
  const fallback = new JsonStore(configPath);
  // A busy database is TRANSIENT contention, not "this vault cannot use
  // SQLite" (#149 F1): caching the JSON store under the sqlite key would pin
  // the whole process to the slow path over a millisecond of lock. The next
  // call retries the database instead.
  if (!lastOpenWasBusy()) stores.set(key, fallback);
  return fallback;
}

/** How long the async path waits for a database another pid is writing. */
export const STORE_BUSY_BACKOFF_MS = 2_000;

const stores = new Map<string, IndexStore>();

/** Query-path failures per config dir; at PIN_AFTER the process stops trying SQLite. */
const failures = new Map<string, number>();
const PIN_AFTER = 3;

/** Messages that mean the database FILE is unusable, not just busy. */
const CORRUPTION =
  /malformed|not a database|corrupt|disk image|file is encrypted/i;

/**
 * A lease on a cached queryable store, so a close waits for the last user.
 *
 * Ref-counted (#140, F4): the store is process-wide and async searches
 * overlap, so closing it at the end of one call used to pull the connection
 * out from under another (`ensureOpen` survived it, but a reopen that lost
 * its lock failed the other search). The connection is closed — or discarded,
 * after a corruption — only when the last lease releases.
 */
interface StoreLease {
  count: number;
  /** A corruption was reported: park the file aside on the last release. */
  discardOnRelease: boolean;
}

let leases = new WeakMap<IndexStore, StoreLease>();
/** Stores that already produced one query-path failure (#140). */
let struck = new WeakSet<IndexStore>();

/**
 * Take a lease on the vault's queryable store, or null when the vault is on
 * `JsonStore`. Every caller must pair it with `releaseQueryStore` in a
 * `finally`.
 */
export function acquireQueryStore(
  configPath: string,
): QueryableIndexStore | null {
  const store = createIndexStore(configPath);
  if (!isQueryableIndexStore(store)) return null;
  const lease = leases.get(store) ?? { count: 0, discardOnRelease: false };
  lease.count += 1;
  leases.set(store, lease);
  return store;
}

/**
 * Take a lease, waiting out a contended open on a timer (#149 F1).
 *
 * `acquireQueryStore` opens synchronously: with the in-process
 * `busy_timeout=0` an ordinary concurrent writer makes that open fail, and
 * the honest answer inside an event loop is to wait a few milliseconds and
 * retry — never to spin, and never to fall back to a whole-vault scan for a
 * lock that lives one millisecond.
 */
export async function acquireQueryStoreAsync(
  configPath: string,
  maxMs: number = STORE_BUSY_BACKOFF_MS,
): Promise<QueryableIndexStore | null> {
  const deadline = Date.now() + maxMs;
  let delay = 5;
  for (;;) {
    const store = acquireQueryStore(configPath);
    if (store !== null) return store;
    if (!lastOpenWasBusy() || Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 100);
  }
}

/**
 * Release one lease; the last one closes the connection (#140).
 *
 * A store this process never leased is left alone (#140, R2-5): the old code
 * closed it, so a second release after a fresh `acquireQueryStore` — which
 * creates a NEW lease on a possibly re-opened handle — would close the
 * connection the new lease is using. Closing is the last lease's job, and
 * every caller pairs acquire with release.
 */
export function releaseQueryStore(store: QueryableIndexStore): void {
  const lease = leases.get(store);
  if (lease === undefined) return;
  lease.count -= 1;
  if (lease.count > 0) return;
  leases.delete(store);
  try {
    if (lease.discardOnRelease) store.discard();
    else store.release();
  } catch {
    // Cleanup is best-effort; the search already has its answer.
  }
}

/**
 * A query against the store threw (locked, corrupt, I/O). The caller answers
 * that search from the in-memory path; here the store is cleaned up for the
 * next one: the cached handle is dropped at once, and the old handle closes
 * (or, when corrupt, is parked aside) when its last live lease releases, so a
 * concurrent search is never closed under. After `PIN_AFTER` failures this
 * process pins `JsonStore` for the vault.
 *
 * One strike per store INSTANCE: four overlapping searches that fail on the
 * same handle are one bad database, not four.
 */
export function reportIndexStoreFailure(
  configPath: string,
  store: IndexStore,
  error: unknown,
): void {
  if (struck.has(store)) return;
  struck.add(store);
  failures.set(configPath, (failures.get(configPath) ?? 0) + 1);
  const message = error instanceof Error ? error.message : String(error);
  if (!isQueryableIndexStore(store)) return;
  const corrupt = CORRUPTION.test(message);
  try {
    // The next search must not inherit a handle this one just failed on.
    // R2-6 (suspected, not reproduced): the deferred discard() below can rename the database out from under a store opened meanwhile.
    stores.delete(`${configPath}sqlite`);
    const lease = leases.get(store);
    if (lease !== undefined && lease.count > 0) {
      lease.discardOnRelease ||= corrupt;
      return;
    }
    if (corrupt) store.discard();
    else store.release();
  } catch {
    // Cleanup is best-effort; the search already has its answer.
  }
}

/** Test hook: query-path failures recorded for one vault's config dir (#140). */
export function indexStoreFailureCountForTests(configPath: string): number {
  return failures.get(configPath) ?? 0;
}

/**
 * Test-only seam: config dirs pinned to `JsonStore` (see
 * `useJsonIndexStore` in test-helpers). Keyed per configPath — every
 * `createTempVault` gets a unique path, so pins never leak between tests,
 * and `resetIndexStoresForTests` deliberately leaves them in place: a test
 * that pins JSON and then resets mid-test (a simulated fresh process)
 * must still observe the pinned store.
 */
const forcedJsonConfigs = new Set<string>();

/** Test-only: pin one vault's config dir to `JsonStore`. */
export function forceJsonIndexStoreForTests(configPath: string): void {
  forcedJsonConfigs.add(configPath);
}

/**
 * Test-only hook: drop the cached store objects, so a test observes a fresh
 * selection (and a fresh SQLite connection) the way a new process would.
 * Called from `resetSearchIndexForTests`.
 */
export function resetIndexStoresForTests(): void {
  stores.clear();
  failures.clear();
  leases = new WeakMap();
  struck = new WeakSet();
}
