/**
 * Memory probe for the search eval harness (#141, #115).
 *
 * Runs N sequential searches in one process and samples the process after
 * each one, so a ranking change that trades memory for speed shows up as a
 * number instead of an impression. The #96 gates read the RSS after 20
 * searches, its growth from search 1 to 20, and the heap.
 *
 * Fields per sample:
 *  - `rssMb`: `process.memoryUsage().rss`;
 *  - `heapUsedMb`, `heapTotalMb`, `externalMb`, `arrayBuffersMb`: the rest
 *    of `memoryUsage()`;
 *  - `rssAnonMb`, `rssFileMb`, `rssShmemMb`, `vmRssMb`: the kernel's
 *    `/proc/self/status` counters (null off Linux). `RssAnon` is the number
 *    #115 quotes: memory that is neither a file mapping nor shared, i.e.
 *    what a leak actually costs. `process.memoryUsage().rss` on Linux is
 *    `VmRSS`, so the difference between the two is file-backed pages.
 *
 * A forced GC sample closes the run: node only collects when the caller can
 * ask it to, so the probe refuses to guess and requires `--expose-gc` (the
 * CLI re-executes itself with it).
 */

import * as fs from "node:fs";

export interface MemorySample {
  label: string;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb: number;
  arrayBuffersMb: number;
  /** /proc/self/status `RssAnon`; null when not Linux. */
  rssAnonMb: number | null;
  rssFileMb: number | null;
  rssShmemMb: number | null;
  /** /proc/self/status `VmRSS`; null when not Linux. */
  vmRssMb: number | null;
  /** Extra per-sample context (query, latency, hit count). */
  [key: string]: unknown;
}

const MB = 1024 * 1024;

function procStatus(): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const raw = fs.readFileSync("/proc/self/status", "utf-8");
    for (const line of raw.split("\n")) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim();
      if (
        key !== "VmRSS" &&
        key !== "RssAnon" &&
        key !== "RssFile" &&
        key !== "RssShmem"
      ) {
        continue;
      }
      const value = Number.parseFloat(line.slice(colon + 1).trim());
      if (Number.isFinite(value)) out.set(key, value);
    }
  } catch {
    // Not Linux (or a hardened /proc): the JS counters still work.
  }
  return out;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** One memory sample. Injected in tests so the probe stays testable. */
export function sampleMemory(
  label: string,
  extra: Record<string, unknown> = {},
): MemorySample {
  const usage = process.memoryUsage();
  const status = procStatus();
  const kb = (key: string): number | null => {
    const value = status.get(key);
    return value === undefined ? null : round1(value / 1024);
  };
  return {
    label,
    rssMb: round1(usage.rss / MB),
    heapUsedMb: round1(usage.heapUsed / MB),
    heapTotalMb: round1(usage.heapTotal / MB),
    externalMb: round1(usage.external / MB),
    arrayBuffersMb: round1(usage.arrayBuffers / MB),
    rssAnonMb: kb("RssAnon"),
    rssFileMb: kb("RssFile"),
    rssShmemMb: kb("RssShmem"),
    vmRssMb: kb("VmRSS"),
    ...extra,
  };
}

export type SearchSampleFn = (
  query: string,
) => { results: number; ms: number } | Promise<{ results: number; ms: number }>;

export interface RssProbeOptions {
  queries: string[];
  /** Searches to run; defaults to every query. */
  n?: number;
  search: SearchSampleFn;
  /** Forced collection; the CLI passes `globalThis.gc`. */
  forceGc?: () => void;
  /**
   * Event-loop-delay monitor, when the caller has one (#148).
   *
   * `settle` waits for one histogram tick so a block right at the start is
   * sampled; `read` stops it and returns the longest block in ms. The async
   * walk's whole point is that the loop keeps turning, so the probe reports
   * the number rather than a caution.
   */
  loopDelay?: { settle: () => Promise<void>; read: () => number };
  /** Injected sampler, for tests. */
  sample?: (label: string, extra?: Record<string, unknown>) => MemorySample;
}

export interface RssProbeResult {
  samples: MemorySample[];
  summary: {
    searches: number;
    totalHits: number;
    peakRssMb: number;
    startRssMb: number;
    endRssMb: number;
    rssGrowthMb: number;
    startRssAnonMb: number | null;
    endRssAnonMb: number | null;
    rssAnonGrowthMb: number | null;
    startHeapUsedMb: number;
    endHeapUsedMb: number;
    heapGrowthMb: number;
    startExternalMb: number;
    endExternalMb: number;
    externalGrowthMb: number;
    /** After the forced GC that closes the run. */
    afterGc: MemorySample | null;
    gcRssDropMb: number | null;
    gcHeapDropMb: number | null;
    p50Ms: number;
    /** Longest single search, in ms — the sync path's block. */
    maxLatencyMs: number;
    /** Longest event-loop block the monitor saw, when one was supplied. */
    maxLoopDelayMs?: number;
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Run `n` searches sequentially in this process, sampling after each one,
 * then force a GC and sample again.
 *
 * Sequential on purpose: concurrent searches would interleave their
 * allocations and read the same disk twice, making both latency and memory
 * unreadable.
 */
export async function runRssProbe(
  options: RssProbeOptions,
): Promise<RssProbeResult> {
  const sample = options.sample ?? sampleMemory;
  if (options.loopDelay !== undefined) await options.loopDelay.settle();
  const limit = Math.min(options.n ?? 20, options.queries.length);
  const queries = options.queries.slice(0, limit);
  const samples: MemorySample[] = [sample("start")];
  const latencies: number[] = [];
  let totalHits = 0;

  for (let i = 0; i < queries.length; i++) {
    const query = queries[i];
    const started = performance.now();
    const measured = await options.search(query);
    const ms = measured.ms > 0 ? measured.ms : performance.now() - started;
    latencies.push(ms);
    totalHits += measured.results;
    samples.push(
      sample("search", {
        i: i + 1,
        query,
        ms: round1(ms),
        results: measured.results,
      }),
    );
  }

  let afterGc: MemorySample | null = null;
  if (options.forceGc) {
    // Twice: the first pass frees the young generation, the second one
    // collects the objects its finalizers released.
    options.forceGc();
    options.forceGc();
    afterGc = sample("gc");
    samples.push(afterGc);
  }

  const maxLoopDelayMs =
    options.loopDelay === undefined ? undefined : options.loopDelay.read();
  const start = samples[0];
  const end = samples[samples.length - (afterGc ? 2 : 1)];
  const peakFd = process.resourceUsage().maxRSS / 1024;
  const round = round2;
  return {
    samples,
    summary: {
      searches: queries.length,
      totalHits,
      peakRssMb: round1(peakFd),
      startRssMb: start.rssMb,
      endRssMb: end.rssMb,
      rssGrowthMb: round(end.rssMb - start.rssMb),
      startRssAnonMb: start.rssAnonMb,
      endRssAnonMb: end.rssAnonMb,
      rssAnonGrowthMb:
        start.rssAnonMb === null || end.rssAnonMb === null
          ? null
          : round(end.rssAnonMb - start.rssAnonMb),
      startHeapUsedMb: start.heapUsedMb,
      endHeapUsedMb: end.heapUsedMb,
      heapGrowthMb: round(end.heapUsedMb - start.heapUsedMb),
      startExternalMb: start.externalMb,
      endExternalMb: end.externalMb,
      externalGrowthMb: round(end.externalMb - start.externalMb),
      afterGc,
      gcRssDropMb: afterGc ? round(afterGc.rssMb - end.rssMb) : null,
      gcHeapDropMb: afterGc ? round(afterGc.heapUsedMb - end.heapUsedMb) : null,
      p50Ms: round2(percentile(latencies, 50)),
      maxLatencyMs: round1(Math.max(0, ...latencies)),
      ...(maxLoopDelayMs === undefined ? {} : { maxLoopDelayMs }),
    },
  };
}

/** True when a forced GC is available (node ran with --expose-gc). */
export function hasForcedGc(): boolean {
  return typeof (globalThis as { gc?: () => void }).gc === "function";
}

/** One-line summary of a probe run, for the CLI and CI logs. */
export function formatRssSummary(result: RssProbeResult): string {
  const s = result.summary;
  const anon = (value: number | null): string =>
    value === null ? "n/a" : `${value.toFixed(1)} MB`;
  return [
    `${s.searches} searches: RSS ${s.startRssMb.toFixed(1)} -> ${s.endRssMb.toFixed(1)} MB (+${s.rssGrowthMb.toFixed(1)}), anonymous ${anon(s.startRssAnonMb)} -> ${anon(s.endRssAnonMb)}, heapUsed ${s.startHeapUsedMb.toFixed(1)} -> ${s.endHeapUsedMb.toFixed(1)} MB, external ${s.startExternalMb.toFixed(1)} -> ${s.endExternalMb.toFixed(1)} MB`,
    `longest search ${s.maxLatencyMs.toFixed(0)} ms${
      s.maxLoopDelayMs === undefined
        ? ""
        : `, longest event-loop block ${s.maxLoopDelayMs} ms`
    }`,
    s.afterGc
      ? `after forced GC: RSS ${s.afterGc.rssMb.toFixed(1)} MB, anonymous ${anon(s.afterGc.rssAnonMb)}, heapUsed ${s.afterGc.heapUsedMb.toFixed(1)} MB; peak RSS ${s.peakRssMb.toFixed(1)} MB; p50 ${s.p50Ms.toFixed(0)} ms`
      : `no forced GC sample (run node with --expose-gc); peak RSS ${s.peakRssMb.toFixed(1)} MB; p50 ${s.p50Ms.toFixed(0)} ms`,
  ].join("\n");
}
