/**
 * Scheduling helpers for the async search path (#102).
 *
 * The async API keeps the event loop free, which takes two things that the
 * sync path never had to think about:
 *
 *  - bounded file concurrency: a vault read is tens of thousands of files, so
 *    `Promise.all` over all of them would open as many descriptors as the
 *    process allows and hold every note's text at once;
 *  - explicit yields: `await` on I/O frees the loop, but the CPU work a
 *    vault read feeds (lowercasing, counting, link extraction) runs as one
 *    microtask chain until a real macrotask boundary. Slicing that work and
 *    yielding between slices is what keeps a long search from starving
 *    timers and sockets.
 */

/**
 * Files in flight at once for vault reads and stats.
 *
 * 64 matches the issue's estimate (#102) and keeps the retained text small:
 * a batch holds at most 64 notes' contents, ~5 MB on the owner's 34k-note
 * vault, and is dropped before the next batch is read.
 */
export const DEFAULT_CONCURRENCY = 64;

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
