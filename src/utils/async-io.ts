/**
 * Scheduling helpers for the async search path (#102, #140).
 *
 * The async API keeps the event loop free, which takes three things that the
 * sync path never had to think about:
 *
 *  - bounded file concurrency: a vault read is tens of thousands of files, so
 *    `Promise.all` over all of them would open as many descriptors as the
 *    process allows and hold every note's text at once;
 *  - a bound on the note BYTES in flight (#140): a file count alone bounds the
 *    number of notes, not their size, so 64 large notes mean 64 x the largest
 *    note resident at once. One process-wide `ReadBudget` bounds every async
 *    note read — refresh, content scan and snippets — and is shared so that
 *    overlapping searches cannot multiply the peak;
 *  - explicit yields: `await` on I/O frees the loop, but the CPU work a
 *    vault read feeds (lowercasing, counting, link extraction) runs as one
 *    microtask chain until a real macrotask boundary. Slicing that work and
 *    yielding between slices is what keeps a long search from starving
 *    timers and sockets.
 */

import { promises as fsp } from "node:fs";

/**
 * Files in flight at once for vault reads and stats (#102).
 *
 * This is the SECOND limit: the first is `ReadBudget.bytes`. 64 files of the
 * owner's 34k-note vault is ~5 MB of text, but 64 notes of 6 MB are 384 MB —
 * the byte budget caps that, the file cap keeps descriptors and small-note
 * batches bounded.
 */
export const DEFAULT_CONCURRENCY = 64;

/**
 * Resident note bytes allowed across every async note read in this process.
 *
 * 16 MiB is ~3.5x the owner's whole 34k-note vault as text, so a normal vault
 * never waits on the budget (no latency cost measured), while a vault with a
 * few huge notes is bounded by a constant instead of the batch size. A note
 * larger than the whole budget is admitted alone, so the peak is
 * `max(16 MiB, largest note)` — never worse than the sync path, which also
 * holds one whole note. A note that grew past the size it was admitted by is
 * charged its growth without waiting (`readFileWithIndexedSize`), so the set
 * in flight can exceed the budget by at most that growth.
 */
export const DEFAULT_READ_BUDGET_BYTES = 16 * 1024 * 1024;

/** Files in flight allowed by the read budget (the async file cap, #140). */
export const DEFAULT_READ_BUDGET_FILES = 64;

/**
 * Environment variable that overrides the byte budget, in mebibytes.
 *
 * Process-wide on purpose, not a `Napkin` option: the budget belongs to the
 * process's memory, so two instances with different values would contradict
 * each other. An unparseable or non-positive value falls back to the default.
 */
export const READ_BUDGET_ENV = "NAPKIN_SEARCH_READ_BUDGET_MB";

/**
 * Text processed per CPU slice, in UTF-16 units (`length`).
 *
 * The content scan's count loop is the dominant CPU of a search; at ~2 MB per
 * slice a slice stays in the low tens of milliseconds even on a slow machine,
 * while a 34k-note vault needs only a few hundred yields.
 */
export const CPU_SLICE_CHARS = 2_000_000;

/**
 * Text processed per CPU slice when the note sizes are unknown (link
 * extraction over a batch of contents): counted in files so the slice is
 * bounded even when every note is large.
 */
export const CPU_SLICE_FILES = 32;

/**
 * Text re-scanned per snippet-extraction slice, in UTF-16 units.
 *
 * Smaller than `CPU_SLICE_CHARS`: snippet extraction is a second pass over a
 * note (split into lines, lowercase each, search each term) and only the
 * top-N hits are rendered, so a slice is worth keeping well under a frame.
 */
export const SNIPPET_SLICE_CHARS = 500_000;

/** Hits rendered per slice when the notes are short. */
export const SNIPPET_SLICE_FILES = 8;

/** Yield to the event loop: one macrotask turn, timers and I/O included. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Wall time one slice of synchronous work may take before it yields (#148,
 * P1).
 *
 * The freshness walk used to stat every note through `fsp.stat`: one promise
 * per note, 36k of them per walk, which cost 1.7x the wall time of the same
 * stats taken synchronously and grew a young generation V8 then keeps. The
 * sliced walk does the stats synchronously but breaks the loop every
 * {@link SLICE_BUDGET_MS}, so the loop's longest block stays bounded while the
 * allocation churn of 36k promises disappears.
 */
export const SLICE_BUDGET_MS = 8;

/** Files stat'ed between two slice-clock checks (#148). */
export const SLICE_FILES = 64;

/** Directory entries examined between two slice-clock checks (#148). */
export const SLICE_ENTRIES = 256;

/**
 * Stored folders diffed between two slice-clock checks (#148, N1).
 *
 * The walk's post-pass reads one row per directory the store has ever seen —
 * deleted, newly ignored, or left behind by the unpruned `folders` rows
 * (#154) — so it is bounded by the folder count, not the note count. It is
 * the last scale-dependent section that has to check the clock.
 */
export const SLICE_FOLDERS = 64;

/**
 * One slice clock for a whole walk (#148, P1).
 *
 * Callers check the returned function every `SLICE_FILES` files and every
 * `SLICE_ENTRIES` listing entries; it awaits a macrotask turn only once the
 * current slice has run for `budgetMs`, then starts a new slice. One clock
 * shared by the listing and the stat loop is the point: two clocks would each
 * believe they had a full budget.
 */
export function createSliceClock(
  budgetMs: number = SLICE_BUDGET_MS,
): () => Promise<void> {
  let sliceStart = performance.now();
  return async () => {
    if (performance.now() - sliceStart < budgetMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    sliceStart = performance.now();
  };
}

/** Resolve after at least 'ms', on a timer the event loop still waits for. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/** How long a store write may spend retrying a busy database (#142). */
export const BUSY_RETRY_DEADLINE_MS = 2_000;

/**
 * True when a store error is SQLite's "someone else holds the lock"
 * (SQLITE_BUSY / SQLITE_LOCKED).
 *
 * node:sqlite surfaces it as an ERR_SQLITE_ERROR whose message says
 * "database is locked"; the numeric errcode is not on every Node version, so
 * both are checked.
 */
export function isStoreBusyError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (errcode === 5 || errcode === 6) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /database (table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

/**
 * Run a synchronous store write, retrying with a TIMER while the database is
 * busy (#142).
 *
 * In-process connections run with busy_timeout = 0 on purpose: a
 * synchronous busy-wait inside the host's event loop freezes the interface
 * for as long as another process holds the write lock. The backoff gives the
 * write the same two seconds of patience without ever blocking the loop.
 */
export async function retryOnBusy<T>(
  fn: () => T,
  deadlineMs: number = BUSY_RETRY_DEADLINE_MS,
): Promise<T> {
  const deadline = Date.now() + Math.max(0, deadlineMs);
  let delay = 5;
  for (;;) {
    try {
      return fn();
    } catch (error) {
      if (!isStoreBusyError(error) || Date.now() >= deadline) throw error;
      await sleep(delay);
      delay = Math.min(delay * 2, 200);
    }
  }
}

/**
 * Charge CPU work against a slice and yield when it is full.
 *
 * Shared by every worker of one pipeline, so "chars since the last yield" is
 * a property of the pipeline, not of a worker: with a per-worker counter each
 * of 64 workers would wait for its own 2 MB and the loop would still see a
 * burst of 64 slices.
 */
export class SliceMeter {
  private chars = 0;
  private items = 0;

  constructor(
    private readonly maxChars: number,
    private readonly maxItems = Number.POSITIVE_INFINITY,
  ) {}

  /** Charge one unit of work, yielding when the slice is full. */
  async charge(chars: number): Promise<void> {
    this.chars += chars;
    this.items += 1;
    if (this.chars < this.maxChars && this.items < this.maxItems) return;
    this.chars = 0;
    this.items = 0;
    await yieldToEventLoop();
  }
}

/**
 * Map `items` through `fn` with at most `limit` calls in flight.
 *
 * Results keep the input order, whatever order the promises settle in: the
 * async search path must feed the index in the walk order the sync path uses,
 * because a different order changes score ties `rankHits` breaks by stable
 * sort.
 *
 * The first rejection stops the pipeline (#140, R2-7): no worker starts
 * another item, and the promise rejects only after the in-flight calls have
 * settled. The caller's `finally` (which releases the store lease and the
 * read permits) therefore runs after the last read, not beside it — a store
 * closed while a worker still touches it is the failure #140 F4 removed.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (!failed) {
        const index = next++;
        if (index >= items.length) return;
        try {
          results[index] = await fn(items[index], index);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
          return;
        }
      }
    },
  );
  // Every worker has caught its own failure, so this waits for the in-flight
  // siblings instead of rejecting past them.
  await Promise.all(workers);
  if (failed) throw firstError;
  return results;
}

/** A granted permission to hold `bytes` of note text in memory. */
export interface ReadPermit {
  /** Bytes charged for this note; `growReadBudget` adds to it. */
  bytes: number;
  released: boolean;
  /** @internal budget generation that granted it (`reset` bumps it, R2-4). */
  generation: number;
  /** @internal admitted alone for being larger than the whole budget. */
  oversize: boolean;
}

interface Waiter {
  bytes: number;
  resolve: (permit: ReadPermit) => void;
  reject: (error: Error) => void;
}

/**
 * The process-wide note-read budget (#140).
 *
 * Admission is FIFO and counted in bytes AND files. An oversize note (larger
 * than the whole byte budget) is admitted only once nothing else is in flight
 * and keeps everything else out until it is released, so its peak is
 * `max(budget, largest note)` rather than `batch x largest note`. Permits are
 * never nested — every acquisition wraps one file's read, which releases
 * before its worker reads the next — so a read cannot wait on a permit it
 * holds.
 *
 * ## Staying under the bound
 *
 * The budget bounds what the process is RESIDENTLY holding, so the only way
 * to exceed it is to find out that a note is bigger than the size it was
 * admitted by. That growth is charged to the permit already held (`grow`),
 * without waiting: waiting for more bytes while holding bytes is the one
 * shape that can deadlock (a growth larger than the budget needs an empty
 * budget, and the holder makes that impossible). The invariant is therefore:
 * **the in-flight set stays inside the budget except for the growth of the
 * notes being read** — at most one growth per permit, bounded by how much the
 * vault changed under this process, and never a permanent excess, because the
 * grown bytes are released together with the original admission.
 */
class ReadBudget {
  private maxBytes = DEFAULT_READ_BUDGET_BYTES;
  private maxFiles = DEFAULT_READ_BUDGET_FILES;
  private bytes = 0;
  private files = 0;
  private peak = 0;
  private exclusive = false;
  /** Bumped by `reset`; a permit from an older generation is not accounted. */
  private generation = 0;
  private readonly waiters: Waiter[] = [];

  constructor() {
    this.readLimitsFromEnv();
  }

  /** Re-read the byte limit from the environment (default on bad input). */
  readLimitsFromEnv(): void {
    this.maxBytes = budgetBytesFromEnv();
    this.maxFiles = DEFAULT_READ_BUDGET_FILES;
  }

  acquire(bytes: number): Promise<ReadPermit> {
    const size = Math.max(0, Math.ceil(bytes));
    // Strict FIFO: a waiter that does not fit blocks the queue, so the
    // oversize head drains the in-flight set instead of starving.
    if (this.waiters.length === 0 && this.fits(size)) {
      return Promise.resolve(this.grant(size));
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ bytes: size, resolve, reject });
    });
  }

  release(permit: ReadPermit): void {
    if (permit.released) return;
    permit.released = true;
    // A permit handed out before a `reset` belongs to counters that no longer
    // exist: releasing it must not touch this generation's bytes/files.
    if (permit.generation !== this.generation) return;
    this.bytes = Math.max(0, this.bytes - permit.bytes);
    this.files = Math.max(0, this.files - 1);
    if (permit.oversize) this.exclusive = false;
    this.drain();
  }

  /**
   * Charge extra bytes to a permit already held, without waiting (#140,
   * R2-1).
   *
   * The top-up path: a note admitted at its indexed size came back larger,
   * so the difference is added to the in-flight counters and released with
   * the original permit. Waiting for it instead would deadlock the whole
   * process — a growth larger than the budget is admitted only on an empty
   * budget, which the holder itself makes impossible, and FIFO parks every
   * other reader behind it.
   */
  grow(permit: ReadPermit, extraBytes: number): void {
    const extra = Math.max(0, Math.ceil(extraBytes));
    if (extra === 0 || permit.released) return;
    if (permit.generation !== this.generation) return;
    permit.bytes += extra;
    this.bytes += extra;
    if (this.bytes > this.peak) this.peak = this.bytes;
  }

  snapshot(): {
    bytes: number;
    files: number;
    maxBytes: number;
    maxFiles: number;
  } {
    return {
      bytes: this.bytes,
      files: this.files,
      maxBytes: this.maxBytes,
      maxFiles: this.maxFiles,
    };
  }

  peakBytes(): number {
    return this.peak;
  }

  /**
   * Test hook: forget the peak and re-read the env (call only when idle).
   *
   * A waiter queued before the reset is rejected rather than dropped, and the
   * generation bump makes every permit from before it a no-op on release and
   * grow — so the counters this generation reports can never go negative
   * (#140, R2-4).
   */
  reset(): void {
    const waiters = this.waiters.splice(0);
    this.generation += 1;
    for (const waiter of waiters) {
      waiter.reject(new Error("read budget was reset"));
    }
    this.bytes = 0;
    this.files = 0;
    this.peak = 0;
    this.exclusive = false;
    this.readLimitsFromEnv();
  }

  private fits(bytes: number): boolean {
    if (bytes > this.maxBytes) return this.bytes === 0 && this.files === 0;
    return (
      !this.exclusive &&
      this.files + 1 <= this.maxFiles &&
      this.bytes + bytes <= this.maxBytes
    );
  }

  private grant(bytes: number): ReadPermit {
    this.bytes += bytes;
    this.files += 1;
    const oversize = bytes > this.maxBytes;
    if (oversize) this.exclusive = true;
    if (this.bytes > this.peak) this.peak = this.bytes;
    return {
      bytes,
      released: false,
      generation: this.generation,
      oversize,
    };
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters[0];
      if (!this.fits(next.bytes)) return;
      this.waiters.shift();
      next.resolve(this.grant(next.bytes));
    }
  }
}

function budgetBytesFromEnv(): number {
  const raw = process.env[READ_BUDGET_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_READ_BUDGET_BYTES;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb <= 0) return DEFAULT_READ_BUDGET_BYTES;
  return Math.max(1, Math.floor(mb * 1024 * 1024));
}

const readBudget = new ReadBudget();

/** Take note bytes from the process-wide read budget (FIFO). */
export function acquireReadBudget(bytes: number): Promise<ReadPermit> {
  return readBudget.acquire(bytes);
}

/** Give the bytes back; the next waiter is admitted if it fits. */
export function releaseReadBudget(permit: ReadPermit): void {
  readBudget.release(permit);
}

/**
 * Charge a note's growth to the permit it was admitted with, without waiting
 * (#140, R2-1).
 *
 * Used by the indexed-size read path: the note is read first and charged for
 * what it really occupies. Never waits, so it cannot deadlock against the
 * permit the caller already holds (see `ReadBudget.grow`).
 */
export function growReadBudget(permit: ReadPermit, extraBytes: number): void {
  readBudget.grow(permit, extraBytes);
}

/** The peak note bytes ever held at once (test hook, #140). */
export function peakInFlightBytes(): number {
  return readBudget.peakBytes();
}

/** Test hook: the budget as it stands, including the limits it resolved. */
export function readBudgetStateForTests(): {
  bytes: number;
  files: number;
  maxBytes: number;
  maxFiles: number;
} {
  return readBudget.snapshot();
}

/** Test hook: drop the in-flight counters, peak and env-derived limits. */
export function resetReadBudgetForTests(): void {
  readBudget.reset();
}

/** One note read under the budget: its text plus the stat it was sized by. */
export interface BudgetedNote {
  content: string;
  mtime: number;
  size: number;
}

/**
 * Read one note admitted at a size the index already knows, through the
 * `fs.readFile` fast path (#140).
 *
 * `readFileWithBudget` is exact (open → fstat -> read on one handle) but it
 * costs four threadpool round trips per note. That is invisible on a vault of
 * a few large notes and expensive on a normal one: over the owner's 35,844
 * notes the content scan measured 2.68 s with the exact sequence vs 0.79 s
 * with `readFile`, a 25-30% regression of the whole search — the single
 * largest cost this bound introduced.
 *
 * The index carries every note's size, so the permit is taken from it (no
 * syscall) and the read is Node's single-call utf8 fast path. Staleness: a
 * note that grew since the index was refreshed is read at its new size; the
 * excess is charged to the SAME permit before the consumer runs
 * (`growReadBudget`), so the counted/rendered set is accounted for and the
 * permit still releases as one unit.
 *
 * The top-up never waits, which is the point (#140, R2-1): a growth larger
 * than the whole budget is only admitted on an empty budget, so a second
 * acquisition would wait forever on the permit the caller itself holds, and
 * FIFO would park every later note behind it — a permanent, process-wide
 * hang. The cost is that a grown note can push the in-flight set past the
 * budget by its growth while it is read (see `ReadBudget`); the note is
 * released with its original admission, so nothing accumulates.
 */
export async function readFileWithIndexedSize<T>(
  fullPath: string,
  indexedSize: number,
  consume: (content: string) => T | Promise<T>,
): Promise<T> {
  const permit = await acquireReadBudget(Math.max(0, indexedSize));
  try {
    const content = await fsp.readFile(fullPath, { encoding: "utf-8" });
    // Bytes, not UTF-16 code units: the budget counts UTF-8 bytes, and a note
    // of multibyte characters would otherwise be charged at a fraction of
    // what it occupies (#140, R2-3).
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > permit.bytes) growReadBudget(permit, bytes - permit.bytes);
    return await consume(content);
  } finally {
    releaseReadBudget(permit);
  }
}

/**
 * Read one note inside the process-wide byte budget (#140).
 *
 * The size is the file's own stat at open time, never a stored index size: a
 * note that grew since it was indexed must still be charged what it really
 * occupies. The permit is held until `consume` finishes, so counting, link
 * extraction and snippet rendering all happen inside the bound; a note larger
 * than the budget is admitted alone (see `ReadBudget`).
 *
 * Errors (a note deleted mid-walk, a directory where a file was) propagate to
 * the caller, which already treats them as "this note vanished".
 */
export async function readFileWithBudget<T>(
  fullPath: string,
  consume: (note: BudgetedNote) => T | Promise<T>,
): Promise<T> {
  const handle = await fsp.open(fullPath, "r");
  try {
    const stat = await handle.stat();
    const permit = await acquireReadBudget(stat.size);
    try {
      const content = await handle.readFile({ encoding: "utf-8" });
      return await consume({ content, mtime: stat.mtimeMs, size: stat.size });
    } finally {
      releaseReadBudget(permit);
    }
  } finally {
    await handle.close();
  }
}
