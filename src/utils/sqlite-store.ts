import * as fs from "node:fs";
import * as path from "node:path";
import {
  cacheDir,
  createLease,
  currentGeneration,
  ensureSearchDir,
  FTS_TOKENIZER,
  ftsColumns,
  generationDbPath,
  hasFts5,
  newGenerationId,
  publishGeneration,
  releaseLease,
  resolveGenerationDb,
  SEARCH_DIR,
} from "./fts-index.js";
import type {
  IndexDiff,
  IndexDiffDoc,
  IndexedDoc,
  IndexSnapshot,
  QueryableIndexStore,
} from "./index-store.js";
import { JsonStore } from "./json-store.js";
import {
  analyzeName,
  type NamePosting,
  type NameSource,
} from "./name-search.js";
import {
  type FileDiff,
  type FileMtimeEntry,
  linkCountKey,
  linkTarget,
} from "./search-cache.js";
import { loadSqlite, type SqliteModule } from "./sqlite-loader.js";

// Re-exported so tests can reach the loader through this module without
// caring which file defines it (loadSqlite moved to sqlite-loader, #123).
export { loadSqlite };

/**
 * The SQLite search-index store (#106, part of #94).
 *
 * `.napkin/cache/search-v3/<gen>.db` — one database per published generation,
 * with a CURRENT pointer swapped by rename (#142, #96 step 2). WAL mode,
 * per-file upserts/deletes inside one transaction per diff.
 *
 * The generation layout is what makes the FTS5 build safe to interrupt: a
 * builder writes a `.partial` file, renames it into place and only then moves
 * CURRENT, so a `kill -9` leaves the previous generation (or the new one)
 * published and never a half-written database. See fts-index.ts for the
 * layout, the build lock and the cross-process leases.
 *
 * Since #109 the store is QUERIED, not loaded: `searchVault` reads what a
 * query needs (candidate paths, mtimes, backlink tallies, basename postings)
 * and keeps nothing resident. The basename MiniSearch blob of v1 is replaced
 * by SQL postings (`name_terms`, `name_vocab`, `files.name_len`) that
 * `name-search.ts` ranks with MiniSearch's exact BM25/prefix/fuzzy formulas.
 *
 * Schema (v3, `PRAGMA user_version = 3`):
 *
 *   note_fts(title, path, meta, body, parts)
 *                                    contentless FTS5 table (#142), rowid =
 *                                    files.id, porter unicode61; absent when
 *                                    the host's SQLite has no FTS5
 *   meta(k, v)                       'gen', 'ignore_fp', 'tokenizer'
 *                                    ('tokenizer' = FTS_TOKENIZER only when
 *                                    the FTS columns are complete and fresh);
 *                                    reserved: 'scan_lease', 'last_scan_at',
 *                                    'body_state' (later issues)
 *   folders(id, path, depth, gen)    folder row per dirname; gen bumps when a
 *                                    direct file is added/changed/removed
 *                                    (reserved for the overview store, #94 s4)
 *   files(id, path, folder_id, basename, basename_lc, depth,
 *         mtime, size, ino, gen,
 *         name_len)                  one row per note; gen = the generation the
 *                                    row was last written; name_len = MiniSearch
 *                                    field length of the basename
 *   name_terms(term, file_id, tf)    basename postings; name_vocab(term) the
 *                                    distinct terms (fuzzy expansion)
 *   links(src, target)               raw outgoing wikilink targets per file id
 *   link_counts(key, n)              classified target key → occurrences;
 *                                    key = lc basename (bare) or 'p:'+ref —
 *                                    the future cross-process delta feed
 *   tombstones(path, basename, gen)  deletions; a later issue prunes by age
 *
 * Generations (`meta.gen`) increase once per write transaction. A file's row
 * commits in the same transaction as everything derived from it, so a crash
 * can never leave a signature that claims data which is missing — the next
 * scan sees the old signature and redoes the work. A file's basename postings
 * commit in the same transaction as its row; edits never touch them (a
 * basename cannot change without a new path).
 *
 * The DB is disposable: open failure, `SQLITE_NOTADB`/corruption, or a
 * schema-version mismatch renames the file aside and recreates it; a second
 * failure makes `open()` return null so `createIndexStore` falls back to
 * `JsonStore`.
 */

type DatabaseSync = import("node:sqlite").DatabaseSync;
type StatementSync = import("node:sqlite").StatementSync;

const SCHEMA_VERSION = 3;

/** Statements the query path keeps prepared (the design's "about 8"). */
const MAX_CACHED_STATEMENTS = 16;

/** A connection no operation touched for this long closes itself (#142). */
const IDLE_CLOSE_MS = 60_000;

/** The CLI is a one-shot process: a blocking busy timeout costs it nothing. */
const CLI_BUSY_TIMEOUT_MS = 5000;

/**
 * Busy timeout of the store connections, in ms.
 *
 * `node:sqlite` is synchronous, so a positive timeout is a synchronous
 * busy-wait INSIDE the host's event loop: up to 5 s of frozen interface when
 * another process holds the write lock. The CLI (a one-shot process with no
 * loop to protect) keeps the 5 s default; the async API selects "in-process",
 * which is 0 and makes the caller retry on a timer (#142).
 */
let busyTimeoutMs = CLI_BUSY_TIMEOUT_MS;

/** Open stores, so a profile change reaches every live connection. */
const openStores = new Set<SqliteStore>();

/** Test seam: SQLite busy timeout in ms. */
export function setBusyTimeoutForTests(ms: number): void {
  busyTimeoutMs = ms;
  for (const store of openStores) store.applyBusyTimeout();
}

/**
 * Pick this process's busy-timeout profile (#142): "cli" keeps 5 s,
 * "in-process" is 0 plus timer backoff in the caller. Idempotent.
 */
export function setBusyTimeoutProfile(profile: "cli" | "in-process"): void {
  const next = profile === "cli" ? CLI_BUSY_TIMEOUT_MS : 0;
  if (next === busyTimeoutMs) return;
  busyTimeoutMs = next;
  for (const store of openStores) store.applyBusyTimeout();
}

/** The busy timeout in force (tests, diagnostics). */
export function busyTimeoutMsForTests(): number {
  return busyTimeoutMs;
}

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS meta(
  k TEXT PRIMARY KEY,
  v
);
CREATE TABLE IF NOT EXISTS folders(
  id INTEGER PRIMARY KEY,
  path TEXT UNIQUE NOT NULL,
  depth INTEGER NOT NULL,
  gen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files(
  id INTEGER PRIMARY KEY,
  path TEXT UNIQUE NOT NULL,
  folder_id INTEGER NOT NULL,
  basename TEXT NOT NULL,
  basename_lc TEXT NOT NULL,
  depth INTEGER NOT NULL,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL,
  ino INTEGER,
  gen INTEGER NOT NULL,
  name_len INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS files_folder ON files(folder_id);
CREATE INDEX IF NOT EXISTS files_gen ON files(gen);
CREATE INDEX IF NOT EXISTS files_base ON files(basename_lc, depth, path);
CREATE TABLE IF NOT EXISTS links(
  src INTEGER NOT NULL,
  target TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS links_src ON links(src);
CREATE TABLE IF NOT EXISTS link_counts(
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tombstones(
  path TEXT PRIMARY KEY,
  basename TEXT NOT NULL,
  gen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS name_terms(
  term TEXT NOT NULL,
  file_id INTEGER NOT NULL,
  tf INTEGER NOT NULL,
  PRIMARY KEY(term, file_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS name_vocab(
  term TEXT PRIMARY KEY
) WITHOUT ROWID;
`;

/**
 * The contentless FTS5 table (#142). Contentless + contentless_delete means
 * FTS5 stores only the inverted index: no copy of the note text, and DELETE
 * still works (an UPDATE becomes a delete plus an insert).
 *
 * `detail=full` keeps positions, which the ranking PR needs for phrase and
 * snippet queries; `porter unicode61 remove_diacritics 2` is the tokenizer
 * the design measured (BM25 on BEIR + owner clicks).
 */
const FTS_DDL =
  "CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(" +
  "title, path, meta, body, parts, " +
  "content='', contentless_delete=1, detail=full, " +
  "tokenize='" +
  FTS_TOKENIZER +
  "')";

/** The per-transaction FTS writes (contentless: delete, then insert). */
interface FtsWrites {
  insert: StatementSync;
  delete: StatementSync;
}

/** One note's deferred FTS row: written after the transaction's metadata. */
interface FtsRow {
  fileId: number;
  file: string;
  content: string;
}

/**
 * Run one write on this store's connection.
 *
 * Deliberately NOT `StatementSync.run()`: run REPORTS lastInsertRowid, and an
 * FTS5 write can leave that connection value above Number.MAX_SAFE_INTEGER
 * (contentless_delete keeps the replaced row's origin), after which EVERY
 * `.run()` on the connection throws "Value is too large to be represented as
 * a JavaScript number" — including a plain `DELETE FROM files`. `all()`
 * returns no rows for a write and never converts that value, so the write
 * path uses it everywhere and the connection stays usable (#142).
 */
function runWrite(stmt: StatementSync, ...params: (string | number)[]) {
  stmt.all(...params);
}

/** @see runWrite — the FTS writes need no separate path. */
const runFtsWrite = runWrite;

/** Statements shared by the write paths; prepared once per open store. */
interface Stmts {
  nextGen: StatementSync;
  setMeta: StatementSync;
  folderUpsert: StatementSync;
  fileUpsert: StatementSync;
  fileIdByPath: StatementSync;
  fileDelete: StatementSync;
  linksOf: StatementSync;
  linksDelete: StatementSync;
  linkInsert: StatementSync;
  countBump: StatementSync;
  countPrune: StatementSync;
  tombUpsert: StatementSync;
  tombDelete: StatementSync;
  nameInsert: StatementSync;
  nameDelete: StatementSync;
  vocabInsert: StatementSync;
  vocabPrune: StatementSync;
  fileRow: StatementSync;
  /**
   * Plain inserts for the bulk build (#142): no ON CONFLICT and no RETURNING.
   * A RETURNING clause makes FTS5 flush the previous note's pending terms per
   * row, which built one tiny segment per note and merged constantly — 22.4 s
   * became 13.9 s once a build stopped using it.
   */
  fileInsertBulk: StatementSync;
  folderInsertBulk: StatementSync;
  fileMaxId: StatementSync;
  folderMaxId: StatementSync;
  allFiles: StatementSync;
  allLinks: StatementSync;
  fileCount: StatementSync;
}

function prepareAll(db: DatabaseSync): Stmts {
  return {
    nextGen: db.prepare(
      "INSERT INTO meta(k, v) VALUES('gen', 1) " +
        "ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1 " +
        "RETURNING CAST(v AS INTEGER) AS gen",
    ),
    setMeta: db.prepare(
      "INSERT INTO meta(k, v) VALUES(?, ?) " +
        "ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    ),
    folderUpsert: db.prepare(
      "INSERT INTO folders(path, depth, gen) VALUES(?, ?, ?) " +
        "ON CONFLICT(path) DO UPDATE SET gen = excluded.gen " +
        "RETURNING id",
    ),
    // RETURNING id: one round trip per note instead of an upsert plus a
    // lookup, which a 36k-note build pays 36k times (#142).
    fileUpsert: db.prepare(
      "INSERT INTO files(" +
        "path, folder_id, basename, basename_lc, depth, mtime, size, ino, gen, name_len" +
        ") VALUES(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) " +
        "ON CONFLICT(path) DO UPDATE SET " +
        "folder_id = excluded.folder_id, basename = excluded.basename, " +
        "basename_lc = excluded.basename_lc, depth = excluded.depth, " +
        "mtime = excluded.mtime, size = excluded.size, gen = excluded.gen, " +
        "name_len = excluded.name_len " +
        "RETURNING id",
    ),
    fileIdByPath: db.prepare("SELECT id FROM files WHERE path = ?"),
    fileDelete: db.prepare("DELETE FROM files WHERE path = ?"),
    linksOf: db.prepare(
      "SELECT target FROM links WHERE src = ? ORDER BY rowid",
    ),
    linksDelete: db.prepare("DELETE FROM links WHERE src = ?"),
    linkInsert: db.prepare("INSERT INTO links(src, target) VALUES(?, ?)"),
    countBump: db.prepare(
      "INSERT INTO link_counts(key, n) VALUES(?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET n = n + excluded.n",
    ),
    countPrune: db.prepare("DELETE FROM link_counts WHERE n <= 0"),
    tombUpsert: db.prepare(
      "INSERT INTO tombstones(path, basename, gen) VALUES(?, ?, ?) " +
        "ON CONFLICT(path) DO UPDATE SET basename = excluded.basename, " +
        "gen = excluded.gen",
    ),
    tombDelete: db.prepare("DELETE FROM tombstones WHERE path = ?"),
    nameInsert: db.prepare(
      "INSERT OR REPLACE INTO name_terms(term, file_id, tf) VALUES(?, ?, ?)",
    ),
    nameDelete: db.prepare(
      "DELETE FROM name_terms WHERE term = ? AND file_id = ?",
    ),
    vocabInsert: db.prepare("INSERT OR IGNORE INTO name_vocab(term) VALUES(?)"),
    vocabPrune: db.prepare(
      "DELETE FROM name_vocab WHERE term = ? AND NOT EXISTS " +
        "(SELECT 1 FROM name_terms WHERE term = ?)",
    ),
    fileRow: db.prepare("SELECT id, basename FROM files WHERE path = ?"),
    fileInsertBulk: db.prepare(
      "INSERT INTO files(" +
        "id, path, folder_id, basename, basename_lc, depth, mtime, size, ino, gen, name_len" +
        ") VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
    ),
    folderInsertBulk: db.prepare(
      "INSERT INTO folders(id, path, depth, gen) VALUES(?, ?, ?, ?)",
    ),
    fileMaxId: db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM files"),
    folderMaxId: db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM folders"),
    allFiles: db.prepare(
      "SELECT id, path, basename, mtime, size, gen FROM files",
    ),
    // Grouped per source file: 28k rows instead of 174k on a large vault,
    // so the load allocates ~6x fewer transient row objects (V8 keeps the
    // high-water mark as heapTotal for the process lifetime). Group order
    // follows the links_src index scan, and within a group json_group_array
    // preserves the rowid order the per-row query produced.
    allLinks: db.prepare(
      "SELECT src, json_group_array(target) AS targets FROM links GROUP BY src",
    ),
    fileCount: db.prepare("SELECT COUNT(*) AS n FROM files"),
  };
}

/**
 * Failures that another journal mode can plausibly fix: a filesystem where
 * shared-memory WAL cannot mmap, a locked or unreadable file.
 *
 * A wrong schema version or a non-database file is NOT one of them, and
 * retrying it with DELETE made things worse: with a live WAL reader in the
 * same process the DELETE attempt said "database is locked", which masked the
 * real reason and made `open` treat a schema mismatch as contention
 * (#149 F1 follow-up).
 */
function isJournalModeProblem(message: string): boolean {
  return /unable to open database|disk i\/o|database is locked|locked|wal|shm|mmap|not authorized|readonly|read-only/i.test(
    message,
  );
}

/** Open an existing database: WAL first, then DELETE (see `open`). */
function openExisting(
  sqlite: SqliteModule,
  dbPath: string,
): DatabaseSync | null {
  const db = tryOpen(sqlite, dbPath, "WAL");
  if (db !== null) return db;
  const firstError = lastOpenError;
  const firstBusy = lastOpenBusy;
  if (!isJournalModeProblem(firstError)) {
    // Report the WAL attempt's reason, not a retry's noise.
    lastOpenError = firstError;
    lastOpenBusy = firstBusy;
    return null;
  }
  const retried = tryOpen(sqlite, dbPath, "DELETE");
  if (retried !== null) return retried;
  // Both failed: the FIRST failure describes the file; the second only says
  // the chosen journal mode did not help.
  lastOpenError = firstError;
  lastOpenBusy = firstBusy;
  return null;
}

interface FileRow {
  id: number;
  path: string;
  basename: string;
  mtime: number;
  size: number;
  gen: number;
}

/**
 * Open (or create) the database with the given journal mode and initialise
 * the schema. Returns null on any failure — the caller decides whether to
 * rename the file aside or fall back.
 */
function tryOpen(
  sqlite: SqliteModule,
  dbPath: string,
  journalMode: "WAL" | "DELETE" | "OFF",
  withFts: boolean = hasFts5(),
): DatabaseSync | null {
  let db: DatabaseSync | undefined;
  lastOpenBusy = false;
  try {
    db = new sqlite.DatabaseSync(dbPath, { timeout: busyTimeoutMs });
    db.exec(`PRAGMA journal_mode = ${journalMode}`);
    // A build writes a .partial nobody reads and is published by a rename
    // AFTER commitGeneration fsyncs it, so its own commits need no fsync:
    // synchronous=OFF there measured 1.5-3 s of the build and dropped the
    // voluntary context switches from 15-26k to ~500. It is a per-connection
    // pragma and is never stored in the file.
    db.exec(`PRAGMA synchronous = ${journalMode === "OFF" ? "OFF" : "NORMAL"}`);
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    // 2 MB page cache: the connection is closed after every search (#109),
    // so nothing stays resident between queries.
    db.exec("PRAGMA cache_size = -2048");
    // #142 memory: a 160 MB index must never be mapped into the host's
    // address space (mmap inflates RSS by the file size and outlives the
    // query), and temp b-trees stay in memory rather than in a temp file.
    db.exec("PRAGMA mmap_size = 0");
    db.exec("PRAGMA temp_store = MEMORY");
    db.exec("PRAGMA foreign_keys = OFF");
    const row = db.prepare("PRAGMA user_version").get() as
      | { user_version: number }
      | undefined;
    const version = row?.user_version ?? 0;
    // A versioned file name covers cross-version skew; a nonzero, different
    // user_version means a same-name schema we cannot read — rebuild.
    if (version !== 0 && version !== SCHEMA_VERSION) {
      throw new Error(
        `index schema version ${version}, expected ${SCHEMA_VERSION}`,
      );
    }
    // The DDL below is IF NOT EXISTS: on a schema that is already right it
    // reads, it does not write. The version stamp is the only WRITE an open
    // performed, and stamping the value the file already holds bought
    // nothing except the write lock — which, with the in-process
    // busy_timeout=0, made a plain open fail while any other process was
    // writing (#149 F1). Skip it when it is already correct.
    db.exec(SCHEMA_DDL);
    if (withFts) db.exec(FTS_DDL);
    if (version !== SCHEMA_VERSION) {
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    // Probe the tables a schema-skewed file might be missing columns on.
    db.prepare(
      "SELECT id, path, folder_id, basename, basename_lc, depth, mtime, size, ino, gen, name_len FROM files LIMIT 0",
    ).get();
    db.prepare("SELECT term, file_id, tf FROM name_terms LIMIT 0").get();
    db.prepare("SELECT term FROM name_vocab LIMIT 0").get();
    db.prepare("SELECT src, target FROM links LIMIT 0").get();
    if (withFts) {
      db.prepare(
        "SELECT title, path, meta, body, parts FROM note_fts LIMIT 0",
      ).get();
    }
    return db;
  } catch (error) {
    lastOpenError = error instanceof Error ? error.message : String(error);
    lastOpenBusy = isStoreBusyError(error);
    try {
      db?.close();
    } catch {
      // Nothing to close cleanly.
    }
    return null;
  }
}

/** Why the last `tryOpen` failed, so a reopen failure can say corrupt vs busy. */
let lastOpenError = "";
/**
 * The last `tryOpen` failed on SQLITE_BUSY / SQLITE_LOCKED — contention with
 * another process, never evidence that the file is unusable (#149 F1).
 */
let lastOpenBusy = false;

/**
 * True when an error is SQLite's "locked/busy": another process holds the
 * write lock for a moment.
 *
 * The recovery ladder treats a failed open as corruption and parks the
 * database aside, which is right for `SQLITE_NOTADB` and catastrophic for
 * contention — it replaced a healthy 200 MB index with an empty one on any
 * ordinary overlap (#149 F1). Everything that decides "park or retry" asks
 * this first.
 */
export function isStoreBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/SQLITE_BUSY|SQLITE_LOCKED|database (table )?is locked/i.test(message)) {
    return true;
  }
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  // 5 = SQLITE_BUSY, 6 = SQLITE_LOCKED.
  return errcode === 5 || errcode === 6;
}

/** True when the last open attempt failed on contention, not corruption. */
export function lastOpenWasBusy(): boolean {
  return lastOpenBusy;
}

/**
 * The store could not be opened (or reopened) because another process holds
 * the write lock. Transient by definition (#149 F1): the caller waits on a
 * timer and retries, and nothing on disk is touched meanwhile.
 */
export class StoreBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreBusyError";
  }
}

export class SqliteStore implements QueryableIndexStore, NameSource {
  /**
   * True while `db` is closed. The connection is closed at the end of
   * `load()` — the one bulk read — and lazily reopened by `ensureOpen()`
   * on the next write: an open connection costs ~15 MB of sqlite-side memory
   * per process (page cache, statements, wal-index), which a long-lived
   * reader process would otherwise hold forever (#106 review).
   */
  private closed = false;
  private db: DatabaseSync;
  private stmts: Stmts;

  /** The published generation this handle belongs to (null: a builder). */
  private gen: string | null;
  /** Follow CURRENT and move to a newly published generation (#142). */
  private readonly followCurrent: boolean;
  /** Absolute path of the open database (moves with the generation). */
  private dbPath: string;
  /** The FTS5 table exists in this database (absent without FTS5). */
  private ftsPresent = false;
  /** Prepared statements reused by the query path, bounded (#142). */
  private readonly stmtCache = new Map<string, StatementSync>();
  /** Idle-close timer (#142): nobody touched the connection for 60 s. */
  private idleTimer: NodeJS.Timeout | null = null;
  private lastUsedAt = Date.now();
  /** This process wrote a lease file for `gen` (#142). */
  private holdsLease = false;
  /**
   * Folder ids resolved during a build (#142): a folder is touched once
   * instead of once per note in it, which is one avoided upsert per note.
   */
  private bulkFolders: Map<string, number> | null = null;
  /**
   * Link-count deltas accumulated across a build's transactions and applied
   * once at finalize (#142): 174k upserts on a text primary key, spread over
   * 72 transactions, was seconds of the build budget.
   */
  private bulkCounts: Map<string, number> | null = null;
  /** Id counters of a bulk write, seeded from MAX(id) on first use (#142). */
  private bulkFileId = 0;
  private bulkFolderId = 0;

  private constructor(
    private readonly configPath: string,
    dbPath: string,
    gen: string | null,
    db: DatabaseSync,
    stmts: Stmts,
    followCurrent: boolean,
  ) {
    this.dbPath = dbPath;
    this.gen = gen;
    this.followCurrent = followCurrent;
    this.db = db;
    this.stmts = stmts;
  }

  /**
   * Reopen the database if it was closed after a `load()`. Reopen cost is
   * a few ms (pragmas + idempotent DDL + prepare) — only paid once per
   * operation, and diffs are rare compared to searches.
   */
  private ensureOpen(): void {
    this.followPublishedGeneration();
    if (!this.closed) {
      this.touch();
      return;
    }
    const sqlite = loadSqlite();
    if (sqlite === null) throw new Error("node:sqlite unavailable");
    let db = openExisting(sqlite, this.dbPath);
    if (db === null) {
      // The directory or the file was removed under us: `rm -rf
      // .napkin/cache`, a cleanup pass, a test helper dropping the store.
      // Recreate the generation directory and the database instead of
      // failing every search in this process forever.
      try {
        ensureSearchDir(this.configPath);
      } catch {
        // A read-only cache dir is the caller's fallback signal.
      }
      db = openExisting(sqlite, this.dbPath);
    }
    if (db === null) {
      if (lastOpenWasBusy()) {
        // Transient: the caller retries on a timer instead of falling back to
        // a whole-vault scan or parking the generation (#149 F1).
        throw new StoreBusyError(
          `index db busy: ${this.dbPath}: ${lastOpenError}`,
        );
      }
      throw new Error(
        `cannot reopen index db ${this.dbPath}: ${lastOpenError}`,
      );
    }
    this.db = db;
    this.stmts = prepareAll(db);
    this.closed = false;
    this.afterOpen();
    this.touch();
  }

  /**
   * Bookkeeping every successful open needs: the FTS5 table probe, the lease
   * file and the registry of live handles.
   */
  private afterOpen(): void {
    openStores.add(this);
    try {
      const row = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name = 'note_fts' AND type = 'table'",
        )
        .get();
      this.ftsPresent = row !== undefined;
    } catch {
      this.ftsPresent = false;
    }
    if (this.gen !== null && !this.holdsLease) {
      createLease(this.configPath, this.gen);
      this.holdsLease = true;
    }
  }

  /**
   * Record a use and arm the idle-close timer (#142).
   *
   * One timer per store, not one per call: it fires 60 s after the FIRST
   * untouched moment and closes the connection only when nothing used the
   * store in the meantime, then re-arms itself while work continues.
   */
  private touch(): void {
    this.lastUsedAt = Date.now();
    if (this.idleTimer !== null) return;
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (Date.now() - this.lastUsedAt < IDLE_CLOSE_MS) {
        this.touch();
        return;
      }
      // Idle for a minute: hand the page cache back instead of holding it
      // for the life of the process. The next call reopens lazily.
      this.closeDb();
    }, IDLE_CLOSE_MS);
    timer.unref();
    this.idleTimer = timer;
  }

  /**
   * Move to a generation another process published (#142).
   *
   * A child build publishes by swapping CURRENT; the parent must follow, or
   * it would keep serving the previous generation until it restarts. Only
   * handles opened through `open()` follow: a builder's handle is pinned to
   * the `.partial` file it is writing.
   */
  private followPublishedGeneration(): void {
    if (!this.followCurrent) return;
    const gen = currentGeneration(this.configPath);
    if (gen === null || gen === this.gen) return;
    const dbPath = generationDbPath(this.configPath, gen);
    this.closeDb();
    this.dbPath = dbPath;
    this.gen = gen;
  }

  /** Follow CURRENT now and reopen (the async path, after a child build). */
  refreshGeneration(): void {
    this.followPublishedGeneration();
    this.ensureOpen();
  }

  /** The generation this handle is on (tests, diagnostics). */
  generationForTests(): string | null {
    return this.gen;
  }

  /** Absolute path of the open database (tests, diagnostics). */
  dbPathForTests(): string {
    return this.dbPath;
  }

  /** @internal apply the current busy-timeout profile to this connection. */
  applyBusyTimeout(): void {
    if (this.closed) return;
    try {
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    } catch {
      // A closed or parked handle; the next open applies the profile.
    }
  }

  private closeDb(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.stmtCache.clear();
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
    this.closed = true;
    openStores.delete(this);
    if (this.holdsLease && this.gen !== null) {
      this.holdsLease = false;
      releaseLease(this.configPath, this.gen);
    }
  }

  /**
   * Open the vault's SQLite store, creating it when missing.
   *
   * Recovery ladder: open with WAL (then DELETE journaling, for filesystems
   * where shared-memory WAL cannot mmap); on failure rename the file aside
   * and repeat; on failure again return null so the caller falls back to
   * `JsonStore`. When the new database is empty and a valid
   * `search-cache.json` exists, it is imported — the first SqliteStore run
   * costs one bulk write instead of a cold build.
   */
  static open(configPath: string): SqliteStore | null {
    const sqlite = loadSqlite();
    if (sqlite === null) return null;

    try {
      ensureSearchDir(configPath);
    } catch {
      return null;
    }

    // Resolve → lease → open, then re-check CURRENT: a publish can land in
    // between, and the lease must exist BEFORE the file is opened (#149 A6).
    // Two rounds cover that race; a pointer flapping faster than that is the
    // caller's retry, not a reason to serve a doomed generation.
    for (let attempt = 0; attempt < 2; attempt++) {
      let gen = currentGeneration(configPath);
      if (gen === null) {
        // Nothing published yet: create the first generation and point
        // CURRENT at it, so a second process opens the same file instead of
        // racing a second generation. The database is empty — no ignore
        // fingerprint — which is exactly what makes the first search build it.
        gen = newGenerationId();
        const fresh = tryOpen(sqlite, generationDbPath(configPath, gen), "WAL");
        // Contention on the first create: retry later, never park what we
        // just half-created.
        if (fresh === null) return null;
        try {
          fresh.close();
        } catch {
          // Nothing was written yet.
        }
        try {
          // No cleanup: the legacy files are still the fastest way to fill
          // this generation (see migrateFromJson), and #142 deletes them after
          // the first real build publishes.
          publishGeneration(configPath, gen, { cleanup: false });
        } catch {
          return null;
        }
      }

      const dbPath = resolveGenerationDb(configPath, gen);
      // Not a regular file inside the generation directory — a symlink, a
      // directory, or a vanished file: refuse rather than open through it
      // (#149 A3).
      if (dbPath === null) return null;

      // The lease comes FIRST: after a publish, cleanupGenerations may delete
      // an unleased generation at any moment, including between this resolve
      // and the open below.
      createLease(configPath, gen);
      let db = openExisting(sqlite, dbPath);
      if (db === null && lastOpenWasBusy()) {
        // Contention, not corruption: the generation is intact and stays. The
        // caller retries (async on a timer, sync on its next search) instead
        // of replacing a healthy index (#149 F1).
        releaseLease(configPath, gen);
        return null;
      }
      if (db === null) {
        // Corrupt, not-a-database, or wrong schema — park it and recreate.
        // The -wal/-shm sidecars must move with it: an orphaned WAL replays
        // into the fresh database and resurrects the very rows we parked.
        parkAside(dbPath);
        db = openExisting(sqlite, dbPath);
        if (db === null) {
          releaseLease(configPath, gen);
          return null;
        }
      }

      const published = currentGeneration(configPath);
      if (published !== null && published !== gen) {
        // Another process published while this one opened. Keep the lease on
        // the file that is open (it is still on disk and safe to read) but
        // serve the published generation instead of one about to be deleted.
        try {
          db.close();
        } catch {
          // Already closed.
        }
        releaseLease(configPath, gen);
        continue;
      }

      const store = new SqliteStore(
        configPath,
        dbPath,
        gen,
        db,
        prepareAll(db),
        true,
      );
      // The lease was written above, before the open.
      store.holdsLease = true;
      store.afterOpen();
      store.migrateFromJson();
      return store;
    }
    return null;
  }

  /**
   * Open (or create) a database at an explicit path, without following
   * CURRENT or importing legacy files: the builder's handle on the
   * `<gen>.db.partial` it is writing (#142).
   *
   * `journal` is OFF for a build (nothing published reads the file, and the
   * publish is the atomic step) so the 40k-note write does not pay journal
   * overhead.
   */
  static openAt(
    configPath: string,
    dbPath: string,
    journal: "OFF" | "WAL",
  ): SqliteStore | null {
    const sqlite = loadSqlite();
    if (sqlite === null) return null;
    try {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    } catch {
      return null;
    }
    const db = tryOpen(sqlite, dbPath, journal);
    if (db === null) return null;
    const store = new SqliteStore(
      configPath,
      dbPath,
      null,
      db,
      prepareAll(db),
      false,
    );
    store.afterOpen();
    return store;
  }

  /**
   * Import file rows, links and the ignore fingerprint from a legacy
   * database (v1 or v2 layout), so the move to the generation store does not
   * cost a full vault walk. The legacy file is only read and is left in
   * place: older napkin processes may keep writing it until they restart,
   * and #142's migration deletes it on the 7-day schedule.
   *
   * No note text is imported, which is why `meta.tokenizer` stays empty: the
   * FTS columns are rebuilt by the builder the first time
   * `search.engine` is `"fts"`. Name postings are derived from the
   * basenames by `replaceAll`.
   */
  private importLegacyDb(): boolean {
    for (const file of ["index-v2.db", "index-v1.db"]) {
      if (this.importLegacy(path.join(cacheDir(this.configPath), file))) {
        return true;
      }
    }
    return false;
  }

  private importLegacy(v1Path: string): boolean {
    if (!fs.existsSync(v1Path)) return false;
    const sqlite = loadSqlite();
    if (sqlite === null) return false;
    let v1: DatabaseSync | undefined;
    try {
      v1 = new sqlite.DatabaseSync(v1Path, { readOnly: true, timeout: 2000 });
      const fp = v1.prepare("SELECT v FROM meta WHERE k = 'ignore_fp'").get() as
        | { v: unknown }
        | undefined;
      if (typeof fp?.v !== "string") return false;
      const links = new Map<number, string[]>();
      // Each statement is used again after its loop (holdUntilHere): on
      // Node 22.13 an iterator does not keep its statement alive, and GC can
      // finalize it mid-loop ("statement has been finalized").
      const linkStmt = v1.prepare(
        "SELECT src, target FROM links ORDER BY rowid",
      );
      for (const row of linkStmt.iterate() as Iterable<{
        src: number;
        target: string;
      }>) {
        const list = links.get(row.src);
        if (list) list.push(row.target);
        else links.set(row.src, [row.target]);
      }
      holdUntilHere(linkStmt);
      const docs: IndexDiffDoc[] = [];
      const fileStmt = v1.prepare(
        "SELECT id, path, basename, mtime, size FROM files ORDER BY path",
      );
      for (const row of fileStmt.iterate() as Iterable<{
        id: number;
        path: string;
        basename: string;
        mtime: number;
        size: number;
      }>) {
        docs.push({
          file: row.path,
          basename: row.basename,
          mtime: row.mtime,
          size: row.size,
          outgoingLinks: links.get(row.id) ?? [],
        });
      }
      holdUntilHere(fileStmt);
      if (docs.length === 0) return false;
      this.replaceAll(docs, fp.v);
      return true;
    } catch {
      return false;
    } finally {
      try {
        v1?.close();
      } catch {
        // Read-only handle; nothing to flush.
      }
    }
  }

  /**
   * One-shot migration: an empty database adopts a valid JSON snapshot
   * instead of forcing the first SqliteStore search into a cold build.
   * The JSON file is left in place — it is still the fallback store's cache,
   * and its removal is a later cleanup step (#94 step 7).
   */
  private migrateFromJson(): void {
    try {
      this.ensureOpen();
      const count = this.stmts.fileCount.get() as { n: number } | undefined;
      if ((count?.n ?? 0) > 0) return;
      if (this.readMeta().ignoreFp !== undefined) return;
      if (this.importLegacyDb()) return;
      const snapshot = new JsonStore(this.configPath).load();
      if (snapshot !== null) this.save(snapshot);
    } catch {
      // Migration is best-effort: a failed import just means a cold build.
    }
  }

  /**
   * Persist a whole snapshot in one transaction (cold build, JSON import).
   * All derived tables are rebuilt from `docs`/`outgoingLinks`, matching
   * the JSON store's replace-everything semantics.
   */
  save(snapshot: IndexSnapshot): void {
    this.replaceAll(
      snapshot.docs.map((doc) => ({
        ...doc,
        outgoingLinks: snapshot.outgoingLinks[doc.file] ?? [],
      })),
      snapshot.ignoreFingerprint,
    );
  }

  /** Replace the whole index with `docs` in one transaction (cold build). */
  replaceAll(docs: IndexDiffDoc[], ignoreFingerprint: string): void {
    this.ensureOpen();
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const gen = this.bumpGen();
      db.exec("DELETE FROM links");
      db.exec("DELETE FROM files");
      db.exec("DELETE FROM folders");
      db.exec("DELETE FROM link_counts");
      db.exec("DELETE FROM tombstones");
      db.exec("DELETE FROM name_terms");
      db.exec("DELETE FROM name_vocab");
      // The FTS columns are rebuilt whole, so every note needs its text. A
      // doc without it makes the claim false and the next "fts" search
      // rebuilds instead of serving a partial index (#142).
      let ftsComplete = this.ftsPresent;
      const fts = this.ftsPresent ? this.prepareFtsWrites() : null;
      if (fts !== null) db.exec("DELETE FROM note_fts");
      const countDeltas = new Map<string, number>();
      for (const doc of docs) {
        this.upsertDoc(gen, doc, doc.outgoingLinks, countDeltas, fts);
        if (fts !== null && doc.content === undefined) ftsComplete = false;
      }
      this.applyCountDeltas(countDeltas);
      runWrite(this.stmts.setMeta, "ignore_fp", ignoreFingerprint);
      this.setTokenizer(ftsComplete ? FTS_TOKENIZER : "");
      db.exec("COMMIT");
    } catch (err) {
      this.rollback();
      throw err;
    }
    this.shrinkMemoryAfterWrite();
  }

  /**
   * Persist one applied diff in a single transaction.
   *
   * Per file: replace the `files` row (id preserved via the UNIQUE path),
   * replace its `links` rows, and adjust `link_counts` by the difference
   * between the old and new link sets. Deletes write a tombstone and drop
   * the file's basename postings.
   */
  saveDiff(diff: IndexDiff, opts: { bulk?: boolean } = {}): number {
    this.ensureOpen();
    const db = this.db;
    // The FTS rows are written whenever the table exists and the caller has
    // the note's text — the builder passes it for every note before the
    // generation claims anything. A generation that ALREADY claims a complete
    // index and then takes a note without its text loses that claim (see
    // below) instead of serving a stale hit.
    const claimsComplete = this.ftsPopulated();
    const fts = this.prepareFtsWrites();
    const bulk = opts.bulk === true;
    if (bulk && this.bulkCounts === null) this.bulkCounts = new Map();
    if (bulk && this.bulkFolders === null) this.bulkFolders = new Map();
    let upserts = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      const gen = this.bumpGen();
      const countDeltas = new Map<string, number>();
      for (const removed of diff.remove) {
        const row = this.stmts.fileRow.get(removed.file) as
          | { id: number; basename: string }
          | undefined;
        if (row !== undefined) {
          for (const { target } of this.linksOf(row.id)) {
            bumpDelta(countDeltas, linkCountKey(linkTarget(target)), -1);
          }
          runWrite(this.stmts.linksDelete, row.id);
          this.dropNameTerms(row.id, row.basename);
          if (fts !== null) runFtsWrite(fts.delete, row.id);
          runWrite(this.stmts.fileDelete, removed.file);
        }
        this.touchFolder(parentDir(removed.file), gen);
        runWrite(this.stmts.tombUpsert, removed.file, removed.basename, gen);
      }
      // Metadata first, FTS rows last, in the same transaction (#142).
      const deferred: FtsRow[] | null = bulk ? null : [];
      let missingContent = false;
      for (const doc of diff.upsert) {
        this.upsertDoc(
          gen,
          doc,
          doc.outgoingLinks,
          countDeltas,
          fts,
          bulk,
          deferred,
        );
        upserts += 1;
        if (fts !== null && doc.content === undefined) missingContent = true;
      }
      if (fts !== null && deferred !== null) {
        for (const row of deferred) {
          this.writeFtsRow(fts, row.fileId, row.file, row.content, false);
        }
      }
      runWrite(this.stmts.setMeta, "ignore_fp", diff.ignoreFingerprint);
      if (claimsComplete && missingContent) this.setTokenizer("");
      if (bulk && this.bulkCounts !== null) {
        // Deferred: finalizeBuild applies the whole build's tallies in one
        // pass over the keys instead of one upsert per link per transaction.
        for (const [key, delta] of countDeltas) {
          this.bulkCounts.set(key, (this.bulkCounts.get(key) ?? 0) + delta);
        }
      } else {
        this.applyCountDeltas(countDeltas);
      }
      db.exec("COMMIT");
    } catch (err) {
      this.rollback();
      throw err;
    }
    // A bulk write (the builder's 500-note chunk) does not shrink: releasing
    // the page cache between chunks re-reads every b-tree page from disk, and
    // the whole build is ONE write. finalizeBuild shrinks once at the end.
    if (!bulk) this.shrinkMemoryAfterWrite();
    return upserts;
  }

  /**
   * Materialize the stored metadata as a snapshot, or null when there is
   * none usable. Search does NOT use this since #109 (it queries the store
   * per search); it remains for the JSON-compat contract, tests and
   * diagnostics. `index` is empty: the basename index is never serialized,
   * and a consumer that feeds it to MiniSearch.loadJSON simply cold-builds.
   *
   * Never throws: a database that fails mid-read is corrupt or unreadable,
   * which the caller treats exactly like a missing cache — a cold build.
   * Resolved backlink counts are not persisted (per-target tallies are, in
   * `link_counts`); `backlinkCounts` is advisory and `loadFromDiskCache`
   * re-derives it either way.
   */
  load(): IndexSnapshot | null {
    try {
      this.ensureOpen();
      const meta = this.readMeta();
      // No fingerprint means nothing was ever saved (or a failed import).
      if (meta.ignoreFp === undefined) return null;

      // Streamed, not .all(): materialising 200k row objects at once was
      // ~45 MB of transient heap that V8 then retains as arena. iterate()
      // hands each row over one at a time.
      const docs: IndexedDoc[] = [];
      const fileMtimes: IndexSnapshot["fileMtimes"] = {};
      const outgoingLinks: IndexSnapshot["outgoingLinks"] = {};
      const idToPath = new Map<number, string>();
      for (const row of this.stmts.allFiles.iterate() as Iterable<FileRow>) {
        docs.push({
          file: row.path,
          basename: row.basename,
          mtime: row.mtime,
          size: row.size,
        });
        fileMtimes[row.path] = { mtime: row.mtime, size: row.size };
        idToPath.set(row.id, row.path);
        // Every file gets an entry, even without links — the JSON snapshot
        // carries explicit empty arrays and loadFromDiskCache merges the map.
        outgoingLinks[row.path] = [];
      }
      // JS string sort (UTF-16 code units) — the same order listFiles'
      // results.sort() produces, so the doc order — and every tie-break that
      // depends on it — matches a JSON snapshot byte for byte. SQLite's
      // BINARY collation can differ on non-ASCII paths.
      docs.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
      for (const row of this.stmts.allLinks.iterate() as Iterable<{
        src: number;
        targets: string;
      }>) {
        const file = idToPath.get(row.src);
        if (file !== undefined) {
          outgoingLinks[file] = JSON.parse(row.targets) as string[];
        }
      }
      // Hand the page cache and freed SQL memory back to malloc — the bulk
      // load just touched every page, and no more reads are coming.
      try {
        this.db.exec("PRAGMA shrink_memory");
      } catch {
        // Older SQLite builds may lack it; memory stays cached, still fine.
      }

      return {
        folder: null,
        fileMtimes,
        index: "",
        docs,
        backlinkCounts: {},
        outgoingLinks,
        ignoreFingerprint: meta.ignoreFp,
      };
    } catch {
      return null;
    } finally {
      // See the closed flag docs: release the connection after the bulk read.
      this.closeDb();
    }
  }

  // ── Query path (#109) ───────────────────────────────────────────
  //
  // Everything below reads on demand and returns plain values; nothing is
  // cached on the instance. `release()` closes the connection so a process
  // between searches holds no SQLite memory either.

  /** True when the store holds an index built under this ignore state. */
  isReady(ignoreFingerprint: string): boolean {
    this.ensureOpen();
    return this.readMeta().ignoreFp === ignoreFingerprint;
  }

  // ── FTS5 query path (#142) ──────────────────────────────────────

  /** The database has an FTS5 table (it was created on an FTS5 host). */
  hasNoteFts(): boolean {
    this.ensureOpen();
    return this.ftsPresent;
  }

  /**
   * The FTS columns are COMPLETE and fresh for this generation: the store
   * recorded the tokenizer they were built with, and it is the tokenizer
   * this build uses. Anything else — never built, imported from a legacy
   * store, written without a note's text — means a rebuild, never a partial
   * index served as if it were whole (#142).
   */
  ftsPopulated(): boolean {
    this.ensureOpen();
    return this.ftsPresent && this.readMeta().tokenizer === FTS_TOKENIZER;
  }

  /**
   * Record that every note's FTS row is present, and verify it: the builder
   * calls this once at the end of a build, so a build that silently skipped
   * notes can never be published as complete.
   */
  markFtsComplete(tokenizer: string = FTS_TOKENIZER): number {
    this.ensureOpen();
    const docs = this.ftsDocCount();
    const files = this.fileCount();
    if (docs !== files) {
      throw new Error(
        `FTS rows (${docs}) do not match files (${files}) — refusing to ` +
          "publish a partial index",
      );
    }
    this.setTokenizer(tokenizer);
    return docs;
  }

  /**
   * Finish a build on a `.partial` database (#142): merge the FTS b-tree,
   * verify every note has its row, and switch the file to WAL.
   *
   * Optimize first: the published generation is read thousands of times and
   * written once, so the merge is paid here rather than on every query. A
   * build whose FTS row count does not match its file count throws instead of
   * publishing a partial index.
   */
  finalizeBuild(): { notes: number; fts: boolean } {
    this.ensureOpen();
    try {
      if (this.ftsPresent) {
        this.db.exec("INSERT INTO note_fts(note_fts) VALUES('optimize')");
      }
      this.db.exec("PRAGMA optimize");
    } catch {
      // Optimization is an optimization: the counts below still gate the
      // publish.
    }
    // Apply the tallies the build deferred, in one transaction per build.
    if (this.bulkCounts !== null && this.bulkCounts.size > 0) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.applyCountDeltas(this.bulkCounts);
        this.db.exec("COMMIT");
      } catch (error) {
        this.rollback();
        throw error;
      }
      this.bulkCounts.clear();
    }
    // Build the vocabulary from the postings: one statement for the whole
    // vault, instead of one insert per basename term.
    try {
      this.db.exec(
        "INSERT OR IGNORE INTO name_vocab(term) SELECT DISTINCT term FROM name_terms",
      );
    } catch {
      // An empty build has nothing to derive; the table is already right.
    }
    const notes = this.ftsPresent ? this.markFtsComplete() : this.fileCount();
    // One shrink for the whole build (see saveDiff's bulk flag): the b-tree
    // pages the write touched are not needed again by this process.
    this.shrinkMemoryAfterWrite();
    // The journal mode is a property of the FILE, so this is the last
    // structural step before the caller renames it into place.
    this.db.exec("PRAGMA journal_mode = WAL");
    this.bulkFolders = null;
    this.bulkCounts = null;
    return { notes, fts: this.ftsPresent };
  }

  /** Rows in the FTS table (one per indexed note). */
  ftsDocCount(): number {
    this.ensureOpen();
    if (!this.ftsPresent) return 0;
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM note_fts").get() as
      | { n: number }
      | undefined;
    return row?.n ?? 0;
  }

  /** Notes in the metadata table. */
  fileCount(): number {
    this.ensureOpen();
    const row = this.stmts.fileCount.get() as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * One FTS query: the top `limit` notes by bm25, with the column weights
   * the design measured (title 10, path 3, meta 1, body 1, parts 0.5).
   *
   * `score` is the negated bm25 (higher is better, like every other score
   * the search API reports — the scale is not comparable to the scan
   * engine's). Ties break on mtime then path, so a repeated query is
   * deterministic. A MATCH expression this throws on is the caller's
   * fallback signal, never a query the user has to retry.
   */
  ftsSearch(
    match: string,
    folderScope: string | null,
    limit: number,
  ): { file: string; score: number; mtime: number }[] {
    this.ensureOpen();
    if (!this.ftsPresent) return [];
    const scope = folderScope === null ? "" : "AND f.path >= ? AND f.path < ? ";
    const sql =
      "SELECT f.path AS file, f.mtime AS mtime, " +
      "-bm25(note_fts, 10, 3, 1, 1, 0.5) AS score " +
      "FROM note_fts JOIN files f ON f.id = note_fts.rowid " +
      "WHERE note_fts MATCH ? " +
      scope +
      "ORDER BY score DESC, f.mtime DESC, f.path ASC LIMIT ?";
    const params: (string | number)[] = [match];
    if (folderScope !== null) {
      params.push(`${folderScope}/`, `${folderScope}0`);
    }
    params.push(Math.max(1, limit));
    return this.cached(sql).all(...params) as unknown as {
      file: string;
      score: number;
      mtime: number;
    }[];
  }

  /**
   * One prepared statement from a bounded cache (#142: about eight cached
   * statements). The query path prepares the same handful of statements on
   * every search; caching them keeps the sqlite-side allocation flat without
   * growing a statement per distinct query.
   */
  private cached(sql: string): StatementSync {
    const hit = this.stmtCache.get(sql);
    if (hit !== undefined) return hit;
    const stmt = this.db.prepare(sql);
    if (this.stmtCache.size >= MAX_CACHED_STATEMENTS) {
      const oldest = this.stmtCache.keys().next().value;
      if (oldest !== undefined) this.stmtCache.delete(oldest);
    }
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  hasFile(file: string): boolean {
    this.ensureOpen();
    return this.stmts.fileIdByPath.get(file) !== undefined;
  }

  /**
   * Compare a fresh WHOLE-VAULT stat walk against the stored signatures. The
   * stored rows are streamed one at a time; the only whole-vault structure is
   * the walk result the caller already holds.
   *
   * The freshness walk no longer calls this (#148): it diffs one directory at
   * a time through `storedFolders` / `folderEntries` and the shared
   * `diffDirectoryFiles`, so a search never materializes a vault-wide stat
   * array, Map and Set. This method stays as the whole-list reference those
   * diffs are verified against. A file is changed when mtime OR size differs,
   * like `diffFileMtimes`.
   */
  diffAgainst(current: FileMtimeEntry[]): FileDiff {
    this.ensureOpen();
    const byFile = new Map<string, FileMtimeEntry>();
    for (const entry of current) byFile.set(entry.file, entry);
    const unchanged = new Set<string>();
    const toRemove: string[] = [];
    // Used again after the loop (Node 22.13's iterator does not keep its
    // statement alive; see holdUntilHere).
    const stmt = this.db.prepare("SELECT path, mtime, size FROM files");
    const rows = stmt.iterate() as Iterable<{
      path: string;
      mtime: number;
      size: number;
    }>;
    for (const row of rows) {
      const entry = byFile.get(row.path);
      if (entry === undefined) toRemove.push(row.path);
      else if (entry.mtime === row.mtime && entry.size === row.size) {
        unchanged.add(row.path);
      }
    }
    holdUntilHere(stmt);
    const toAdd = current.filter((entry) => !unchanged.has(entry.file));
    return {
      toAdd,
      toRemove,
      unchanged: toAdd.length === 0 && toRemove.length === 0,
    };
  }

  /**
   * Every folder path, path-sorted (#148). One statement, one bounded array:
   * the folder count is the vault's directory count, not its note count.
   */
  storedFolders(): string[] {
    this.ensureOpen();
    const rows = this.cached(
      "SELECT path FROM folders ORDER BY path",
    ).all() as unknown as { path: string }[];
    return rows.map((row) => row.path);
  }

  /**
   * One folder's stored signatures, by path, through the `files_folder`
   * index (#148).
   *
   * The join resolves the folder id at call time: a generation refresh
   * renumbers `folders`, so an id from an earlier list could name a different
   * directory by the time the walk reaches it. No ORDER BY — the caller diffs
   * through a Map, and sorting 30,000 rows in a temp B-tree costs 17% of the
   * query. Empty for a folder the index does not know yet, which makes every
   * file in a new directory an addition.
   */
  folderEntries(folder: string): FileMtimeEntry[] {
    this.ensureOpen();
    return this.cached(
      "SELECT f.path AS file, f.mtime AS mtime, f.size AS size " +
        "FROM files f JOIN folders d ON d.id = f.folder_id WHERE d.path = ?",
    ).all(folder) as unknown as FileMtimeEntry[];
  }

  /** Stream indexed paths in order, optionally within a folder scope. */
  *scanPaths(folderScope: string | null): IterableIterator<string> {
    for (const entry of this.scanEntries(folderScope)) yield entry.file;
  }

  /**
   * {@link scanPaths} plus each file's indexed size (#140): the async content
   * scan takes its read-budget permit from this column instead of paying a
   * stat per note.
   */
  *scanEntries(
    folderScope: string | null,
  ): IterableIterator<{ file: string; size: number }> {
    this.ensureOpen();
    const stmt =
      folderScope === null
        ? this.db.prepare("SELECT path, size FROM files ORDER BY path")
        : this.db.prepare(
            "SELECT path, size FROM files WHERE path >= ? AND path < ? ORDER BY path",
          );
    const rows = (
      folderScope === null
        ? stmt.iterate()
        : stmt.iterate(`${folderScope}/`, `${folderScope}0`)
    ) as Iterable<{ path: string; size: number }>;
    for (const row of rows) yield { file: row.path, size: row.size };
    holdUntilHere(stmt);
  }

  /**
   * Recency and resolved backlink count for each path, in one query.
   * Resolution mirrors search.ts `resolveAllCounts`: a path-style link counts
   * for the file spelled exactly like its ref; a bare link counts for the
   * shallowest file of its basename (ties by path).
   */
  hitInfo(files: string[]): Map<string, { mtime: number; links: number }> {
    this.ensureOpen();
    const out = new Map<string, { mtime: number; links: number }>();
    if (files.length === 0) return out;
    const rows = this.cached(
      "SELECT f.path AS path, f.mtime AS mtime, " +
        "COALESCE((SELECT n FROM link_counts WHERE key = 'p:' || f.path), 0) AS pn, " +
        "CASE WHEN f.path = (SELECT g.path FROM files g " +
        "WHERE g.basename_lc = f.basename_lc ORDER BY g.depth, g.path LIMIT 1) " +
        "THEN COALESCE((SELECT n FROM link_counts WHERE key = f.basename_lc), 0) " +
        "ELSE 0 END AS bn " +
        "FROM files f WHERE f.path IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify(files)) as unknown as {
      path: string;
      mtime: number;
      pn: number;
      bn: number;
    }[];
    for (const row of rows) {
      out.set(row.path, { mtime: row.mtime, links: row.pn + row.bn });
    }
    return out;
  }

  nameStats(): { docs: number; lenSum: number } {
    this.ensureOpen();
    const row = this.cached(
      "SELECT COUNT(*) AS docs, COALESCE(SUM(name_len), 0) AS lenSum FROM files",
    ).get() as { docs: number; lenSum: number };
    return { docs: row.docs, lenSum: row.lenSum };
  }

  postingsWithPrefix(prefix: string): NamePosting[] {
    this.ensureOpen();
    return this.cached(
      "SELECT n.term AS term, n.file_id AS fileId, n.tf AS tf, " +
        "f.name_len AS nameLen, f.path AS path " +
        "FROM name_terms n JOIN files f ON f.id = n.file_id " +
        "WHERE n.term >= ? AND n.term < ? ORDER BY n.term, n.file_id",
    ).all(prefix, prefixUpperBound(prefix)) as unknown as NamePosting[];
  }

  postingsForTerms(terms: string[]): NamePosting[] {
    this.ensureOpen();
    if (terms.length === 0) return [];
    return this.cached(
      "SELECT n.term AS term, n.file_id AS fileId, n.tf AS tf, " +
        "f.name_len AS nameLen, f.path AS path " +
        "FROM name_terms n JOIN files f ON f.id = n.file_id " +
        "WHERE n.term IN (SELECT value FROM json_each(?)) " +
        "ORDER BY n.term, n.file_id",
    ).all(JSON.stringify(terms)) as unknown as NamePosting[];
  }

  vocabBetween(min: number, max: number): string[] {
    this.ensureOpen();
    return (
      this.cached(
        "SELECT term FROM name_vocab WHERE length(term) BETWEEN ? AND ? ORDER BY term",
      ).all(min, max) as unknown as { term: string }[]
    ).map((r) => r.term);
  }

  /**
   * Run the read phase of one search inside a single read transaction, so
   * statistics, postings, the path scan and hit info all come from the same
   * committed state even when another process writes in between (WAL gives
   * each statement the newest commit otherwise). The callback must finish
   * every read it starts, including iterators, before it returns.
   */
  readSnapshot<T>(fn: () => T): T {
    this.ensureOpen();
    this.db.exec("BEGIN DEFERRED");
    try {
      return fn();
    } finally {
      // A read-only transaction: COMMIT and ROLLBACK are equivalent; the
      // connection may already be gone if the callback closed it.
      //
      // Do not gate this on `db.isTransaction`: node 22.13 (the engines
      // floor) has no such property, so the deferred transaction stayed open
      // and the search's SECOND readSnapshot threw "cannot start a
      // transaction within a transaction" — every async store search fell
      // back to the whole-vault index on the floor, silently, with a strike.
      // COMMIT on an already-committed or closed connection throws; ignore it.
      try {
        this.db.exec("COMMIT");
      } catch {
        // Already committed/rolled back, or the connection is gone.
      }
    }
  }

  /** Close the connection; the next call reopens it lazily. */
  release(): void {
    if (!this.closed) this.closeDb();
  }

  /** Park a database a query found unusable aside, so the next open rebuilds. */
  discard(): void {
    this.closeDb();
    parkAside(this.dbPath);
  }

  // ── Internals ───────────────────────────────────────────────────

  private bumpGen(): number {
    const row = this.stmts.nextGen.get() as { gen: number } | undefined;
    return row?.gen ?? 0;
  }

  private readMeta(): { ignoreFp?: string; tokenizer?: string } {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        "SELECT k, v FROM meta WHERE k IN ('ignore_fp', 'tokenizer') ORDER BY k",
      )
      .all() as unknown as { k: string; v: unknown }[];
    const out: { ignoreFp?: string; tokenizer?: string } = {};
    for (const row of rows) {
      if (typeof row.v !== "string") continue;
      if (row.k === "ignore_fp") out.ignoreFp = row.v;
      else if (row.k === "tokenizer") out.tokenizer = row.v;
    }
    return out;
  }

  /**
   * Record whether the FTS columns are complete (`"tokenizer"` = the
   * tokenizer they were built with) or must be rebuilt (`""`). A mismatch
   * with the running tokenizer — or an empty value — is what makes the next
   * `search.engine: "fts"` search rebuild instead of serving a partial
   * index (#142).
   */
  private setTokenizer(value: string): void {
    runWrite(this.stmts.setMeta, "tokenizer", value);
  }

  /** Hand the page cache and freed SQL memory back after a write (#142). */
  private shrinkMemoryAfterWrite(): void {
    try {
      this.db.exec("PRAGMA shrink_memory");
    } catch {
      // Older SQLite builds may lack it; memory stays cached, still fine.
    }
  }

  private linksOf(src: number): { target: string }[] {
    return this.stmts.linksOf.all(src) as unknown as { target: string }[];
  }

  /**
   * The FTS writes of one transaction, prepared once per call (a build is 72
   * transactions of 500 notes, not 36k one-off statements).
   */
  private prepareFtsWrites(): FtsWrites | null {
    if (!this.ftsPresent) return null;
    try {
      return {
        insert: this.db.prepare(
          "INSERT INTO note_fts(rowid, title, path, meta, body, parts) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
        ),
        delete: this.db.prepare("DELETE FROM note_fts WHERE rowid = ?"),
      };
    } catch {
      // The table was dropped under us; treat the generation as scan-only.
      this.ftsPresent = false;
      return null;
    }
  }

  /**
   * Replace one note's FTS row. The table is contentless (no stored text),
   * so an update is a delete plus an insert — there is nothing to read back.
   */
  private writeFtsRow(
    fts: FtsWrites,
    fileId: number,
    file: string,
    content: string,
    /** A fresh generation: no row exists, so no delete is needed. */
    fresh = false,
  ): void {
    const columns = ftsColumns(content, file);
    if (!fresh) runFtsWrite(fts.delete, fileId);
    runFtsWrite(
      fts.insert,
      fileId,
      columns.title,
      columns.path,
      columns.meta,
      columns.body,
      columns.parts,
    );
  }

  /** Insert/update one file row, its links, its folder row and its FTS row. */
  private upsertDoc(
    gen: number,
    doc: IndexDiffDoc,
    targets: string[],
    countDeltas: Map<string, number>,
    fts: FtsWrites | null = null,
    /** Every doc in this write is new (a build): skip the old-row probes. */
    bulk = false,
    /** Collect FTS rows here to write them after the metadata (#142). */
    deferred: FtsRow[] | null = null,
  ): void {
    const dir = parentDir(doc.file);
    const folderId = this.touchFolder(dir, gen);
    const existed = bulk
      ? false
      : this.stmts.fileIdByPath.get(doc.file) !== undefined;
    const analysis = analyzeName(doc.basename);
    let fileId: number;
    if (bulk) {
      // Plain insert, id from the counter (#142): see Stmts.fileInsertBulk.
      fileId = this.nextBulkFileId();
      runWrite(
        this.stmts.fileInsertBulk,
        fileId,
        doc.file,
        folderId,
        doc.basename,
        doc.basename.toLowerCase(),
        doc.file.split("/").length - 1,
        doc.mtime,
        doc.size,
        gen,
        analysis.length,
      );
    } else {
      const row = this.stmts.fileUpsert.get(
        doc.file,
        folderId,
        doc.basename,
        doc.basename.toLowerCase(),
        doc.file.split("/").length - 1,
        doc.mtime,
        doc.size,
        gen,
        analysis.length,
      ) as { id: number } | undefined;
      if (row === undefined) {
        throw new Error(`files row missing after upsert: ${doc.file}`);
      }
      fileId = row.id;
    }
    // A path's basename never changes (a rename is remove + add), so only a
    // new row needs postings; an edit leaves them alone.
    if (!existed) {
      for (const [term, tf] of analysis.terms) {
        runWrite(this.stmts.nameInsert, term, fileId, tf);
        // The vocabulary is derived from name_terms, so a build fills it with
        // ONE `SELECT DISTINCT` at the end instead of an insert per term —
        // ~290k statements over the owner vault (#142).
        if (!bulk) runWrite(this.stmts.vocabInsert, term);
      }
    }
    if (!bulk) {
      // A fresh row has no links to retract, and a fresh generation has no
      // tombstones: the build skips two round trips per note.
      for (const { target } of this.linksOf(fileId)) {
        bumpDelta(countDeltas, linkCountKey(linkTarget(target)), -1);
      }
      runWrite(this.stmts.linksDelete, fileId);
    }
    for (const target of targets) {
      runWrite(this.stmts.linkInsert, fileId, target);
      bumpDelta(countDeltas, linkCountKey(linkTarget(target)), 1);
    }
    // One row per note, keyed by files.id: the metadata and the FTS columns
    // of a note commit in the same transaction (#142).
    if (fts !== null && doc.content !== undefined) {
      if (deferred !== null) {
        // Metadata first, FTS rows last, in ONE transaction: a per-note FTS
        // flush costs the incremental path the same segment churn a build
        // pays (#142).
        deferred.push({ fileId, file: doc.file, content: doc.content });
      } else {
        this.writeFtsRow(fts, fileId, doc.file, doc.content, bulk);
      }
    }
    if (!bulk) runWrite(this.stmts.tombDelete, doc.file);
  }

  /** Upsert a folder row and bump its generation; returns the folder id. */
  private touchFolder(dir: string, gen: number): number {
    const cached = this.bulkFolders?.get(dir);
    if (cached !== undefined) return cached;
    const depth = dir === "" ? 0 : dir.split("/").length;
    if (this.bulkFolders !== null) {
      // Bulk build: a plain insert with an id from the counter, because a
      // RETURNING clause flushes FTS5's pending terms per row (#142).
      if (this.bulkFolderId === 0) {
        const max = this.stmts.folderMaxId.get() as { id: number } | undefined;
        this.bulkFolderId = (max?.id ?? 0) + 1;
      }
      const id = this.bulkFolderId++;
      runWrite(this.stmts.folderInsertBulk, id, dir, depth, gen);
      this.bulkFolders.set(dir, id);
      return id;
    }
    const row = this.stmts.folderUpsert.get(dir, depth, gen) as
      | { id: number }
      | undefined;
    if (row === undefined) {
      throw new Error(`folders row missing after upsert: ${dir}`);
    }
    return row.id;
  }

  /** Next id of a bulk build's file rows, seeded from MAX(id). */
  private nextBulkFileId(): number {
    if (this.bulkFileId === 0) {
      const max = this.stmts.fileMaxId.get() as { id: number } | undefined;
      this.bulkFileId = (max?.id ?? 0) + 1;
    }
    return this.bulkFileId++;
  }

  /** Remove a file's basename postings and any vocabulary term they orphan. */
  private dropNameTerms(fileId: number, basename: string): void {
    for (const term of analyzeName(basename).terms.keys()) {
      runWrite(this.stmts.nameDelete, term, fileId);
      runWrite(this.stmts.vocabPrune, term, term);
    }
  }

  private applyCountDeltas(deltas: Map<string, number>): void {
    let negative = false;
    for (const [key, delta] of deltas) {
      if (delta === 0) continue;
      if (delta < 0) negative = true;
      runWrite(this.stmts.countBump, key, delta);
    }
    // Prune only after a retraction: `DELETE ... WHERE n <= 0` cannot use an
    // index, so it scans every target — 40k rows per transaction, 72 times in
    // a build, for a predicate that cannot hold when every delta was positive
    // (#142's build budget).
    if (negative) runWrite(this.stmts.countPrune);
  }

  private rollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Already rolled back (or never began) — the failed transaction left
      // the previous committed state intact either way.
    }
  }

  /** Close the underlying database handle (tests; stores are cached). */
  close(): void {
    this.closeDb();
  }

  /** Test-only: the persisted per-target link tallies. */
  linkCountsForTests(): Record<string, number> {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT key, n FROM link_counts ORDER BY key")
      .all() as unknown as { key: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.n]));
  }

  /**
   * Test-only: path-style link refs that count although no file has that
   * exact path (the in-memory index keeps them too; search never shows them).
   */
  phantomRefCountsForTests(): Map<string, number> {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        "SELECT substr(key, 3) AS ref, n FROM link_counts " +
          "WHERE key LIKE 'p:%' AND substr(key, 3) NOT IN (SELECT path FROM files)",
      )
      .all() as unknown as { ref: string; n: number }[];
    const hasBase = this.db.prepare(
      "SELECT 1 AS x FROM files WHERE basename_lc = ? LIMIT 1",
    );
    const out = new Map<string, number>();
    for (const { ref, n } of rows) {
      const key = path.basename(ref, ".md").toLowerCase();
      if (hasBase.get(key) !== undefined) out.set(ref, n);
    }
    return out;
  }

  /** Test-only: the stored signature of one file. */
  fileForTests(
    file: string,
  ): { file: string; mtime: number; size: number } | undefined {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT mtime, size FROM files WHERE path = ?")
      .get(file) as { mtime: number; size: number } | undefined;
    return row === undefined ? undefined : { file, ...row };
  }

  /** Test-only snapshot of the store's bookkeeping. */
  inspectForTests(): {
    gen: number;
    nameTerms: number;
    nameVocab: number;
    fileCount: number;
    linkCount: number;
    tombstones: number;
    ftsRows: number;
    tokenizer: string;
    generation: string | null;
  } {
    this.ensureOpen();
    const scalar = (sql: string): number => {
      const row = this.db.prepare(sql).get() as { n: number } | undefined;
      return row?.n ?? 0;
    };
    const genRow = this.db
      .prepare("SELECT CAST(v AS INTEGER) AS gen FROM meta WHERE k = 'gen'")
      .get() as { gen: number } | undefined;
    return {
      gen: genRow?.gen ?? 0,
      nameTerms: scalar("SELECT COUNT(*) AS n FROM name_terms"),
      nameVocab: scalar("SELECT COUNT(*) AS n FROM name_vocab"),
      fileCount: scalar("SELECT COUNT(*) AS n FROM files"),
      linkCount: scalar("SELECT COUNT(*) AS n FROM links"),
      tombstones: scalar("SELECT COUNT(*) AS n FROM tombstones"),
      ftsRows: this.ftsDocCount(),
      tokenizer: this.readMeta().tokenizer ?? "",
      generation: this.gen,
    };
  }
}

/** Absolute path of the vault's current search-store database. */
export function searchStoreDbPath(configPath: string): string | null {
  const gen = currentGeneration(configPath);
  return gen === null ? null : generationDbPath(configPath, gen);
}

/** Every database file (and sidecar) in the generation directory. */
export function searchStoreFilesForTests(configPath: string): string[] {
  const dir = path.join(cacheDir(configPath), SEARCH_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.map((name) => path.join(dir, name));
}

/** Rename the DB and its WAL/SHM sidecars together (see `open`). */
function parkAside(dbPath: string): void {
  const stamp = Date.now();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.renameSync(
        `${dbPath}${suffix}`,
        `${dbPath}${suffix}.corrupt-${stamp}`,
      );
    } catch {
      // A missing sidecar is fine.
    }
  }
}

/** Accumulate one signed change into a per-key delta map. */
function bumpDelta(
  deltas: Map<string, number>,
  key: string,
  delta: number,
): void {
  deltas.set(key, (deltas.get(key) ?? 0) + delta);
}

/** Vault-relative parent directory of a file path ("" at the root). */
function parentDir(file: string): string {
  const idx = file.lastIndexOf("/");
  return idx === -1 ? "" : file.slice(0, idx);
}

/**
 * Exclusive upper bound for "every string that starts with `prefix`" under
 * SQLite's BINARY collation (UTF-8 bytes, i.e. code point order): the prefix
 * with its last code point incremented, trailing U+10FFFF dropped first. A
 * fixed `prefix + U+10FFFF` bound would miss terms whose next code point is
 * U+10FFFF itself. With no successor (empty or all U+10FFFF) every string
 * at or above the prefix qualifies, so the bound is past the largest one.
 */
export function prefixUpperBound(prefix: string): string {
  const cps = [...prefix].map((c) => c.codePointAt(0) as number);
  while (cps.length > 0 && cps[cps.length - 1] === 0x10ffff) cps.pop();
  if (cps.length === 0) return "\u{10FFFF}".repeat(prefix.length + 64);
  let next = (cps.pop() as number) + 1;
  if (next >= 0xd800 && next <= 0xdfff) next = 0xe000;
  return String.fromCodePoint(...cps, next);
}

let heldSql = "";
/**
 * A use of `stmt` after its iteration loop, so the statement stays reachable
 * for the whole loop. Node 22.13's `StatementSync.iterate()` iterator does
 * not reference its statement; a statement only reachable through the
 * iterator can be garbage-collected and finalized mid-loop ("statement has
 * been finalized", seen in the Node-floor CI job). Newer Node versions keep
 * it alive; this is harmless there.
 */
function holdUntilHere(stmt: { sourceSQL: string }): void {
  heldSql = stmt.sourceSQL;
}
