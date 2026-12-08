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
 * holds one whole note.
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
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      for (let index = next++; index < items.length; index = next++) {
        results[index] = await fn(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/** A granted permission to hold `bytes` of note text in memory. */
export interface ReadPermit {
  readonly bytes: number;
  released: boolean;
}

interface Waiter {
  bytes: number;
  resolve: (permit: ReadPermit) => void;
}

/**
 * The process-wide note-read budget (#140).
 *
 * Admission is FIFO and counted in bytes AND files. An oversize note (larger
 * than the whole byte budget) is admitted only once nothing else is in flight
 * and keeps everything else out until it is released, so its peak is
 * `max(budget, largest note)` rather than `batch x largest note`. Permits are
 * never nested — every acquisition wraps one file's read, which releases
 * before its worker reads the next — so the budget cannot deadlock.
 */
class ReadBudget {
  private maxBytes = DEFAULT_READ_BUDGET_BYTES;
  private maxFiles = DEFAULT_READ_BUDGET_FILES;
  private bytes = 0;
  private files = 0;
  private peak = 0;
  private exclusive = false;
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
    return new Promise((resolve) => {
      this.waiters.push({ bytes: size, resolve });
    });
  }

  release(permit: ReadPermit): void {
    if (permit.released) return;
    permit.released = true;
    this.bytes -= permit.bytes;
    this.files -= 1;
    if (permit.bytes > this.maxBytes) this.exclusive = false;
    this.drain();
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

  /** Test hook: forget the peak and re-read the env (call only when idle). */
  reset(): void {
    this.bytes = 0;
    this.files = 0;
    this.peak = 0;
    this.exclusive = false;
    this.waiters.length = 0;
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
    if (bytes > this.maxBytes) this.exclusive = true;
    if (this.bytes > this.peak) this.peak = this.bytes;
    return { bytes, released: false };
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
 * excess is admitted BEFORE the consumer runs, so the counted/rendered set
 * still stays inside the budget. Only that read can transiently exceed its
 * share, and only for a note changed outside this process's dirty-path
 * tracking.
 */
export async function readFileWithIndexedSize<T>(
  fullPath: string,
  indexedSize: number,
  consume: (content: string) => T | Promise<T>,
): Promise<T> {
  const permit = await acquireReadBudget(Math.max(0, indexedSize));
  let topUp: ReadPermit | undefined;
  try {
    const content = await fsp.readFile(fullPath, { encoding: "utf-8" });
    // UTF-16 length vs UTF-8 bytes: for a note that did not change the length
    // is <= the indexed size. A larger length means it grew since indexing.
    if (content.length > permit.bytes) {
      topUp = await acquireReadBudget(content.length - permit.bytes);
    }
    return await consume(content);
  } finally {
    if (topUp !== undefined) releaseReadBudget(topUp);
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
