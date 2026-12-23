import { describe, expect, test } from "vitest";
import {
  formatRssSummary,
  hasForcedGc,
  type MemorySample,
  runRssProbe,
  sampleMemory,
} from "./rss.js";

function fakeSample(
  label: string,
  extra: Record<string, unknown> = {},
): MemorySample {
  return {
    label,
    rssMb: 100,
    heapUsedMb: 20,
    heapTotalMb: 30,
    externalMb: 5,
    arrayBuffersMb: 1,
    rssAnonMb: 60,
    rssFileMb: 35,
    rssShmemMb: 5,
    vmRssMb: 100,
    ...extra,
  };
}

describe("runRssProbe", () => {
  test("samples the start, every search, then the forced GC", async () => {
    let searches = 0;
    const result = await runRssProbe({
      queries: ["a", "b", "c", "d"],
      n: 3,
      search: () => {
        searches++;
        return { results: 2, ms: 12 };
      },
      forceGc: () => {},
      sample: fakeSample,
    });
    expect(searches).toBe(3);
    expect(result.samples.map((entry) => entry.label)).toEqual([
      "start",
      "search",
      "search",
      "search",
      "gc",
    ]);
    expect(result.samples[1]).toMatchObject({ i: 1, query: "a", results: 2 });
    expect(result.summary).toMatchObject({
      searches: 3,
      totalHits: 6,
      startRssMb: 100,
      endRssMb: 100,
      rssGrowthMb: 0,
      startRssAnonMb: 60,
      endRssAnonMb: 60,
      p50Ms: 12,
    });
    expect(result.summary.afterGc?.label).toBe("gc");
    expect(formatRssSummary(result)).toContain("3 searches");
  });

  test("growth is measured from the start sample to the last search", async () => {
    let rss = 100;
    const result = await runRssProbe({
      queries: ["a", "b"],
      search: () => {
        rss += 10;
        return { results: 1, ms: 5 };
      },
      forceGc: () => {},
      sample: (label, extra) =>
        fakeSample(label, {
          rssMb: label === "search" ? rss : 100,
          heapUsedMb: label === "search" ? 20 + rss - 100 : 20,
          rssAnonMb: label === "search" ? 60 + rss - 100 : 60,
          ...extra,
        }),
    });
    expect(result.summary.endRssMb).toBe(120);
    expect(result.summary.rssGrowthMb).toBe(20);
    expect(result.summary.endRssAnonMb).toBe(80);
    expect(result.summary.rssAnonGrowthMb).toBe(20);
    expect(result.summary.heapGrowthMb).toBe(20);
  });

  test("without a forced GC there is no gc sample", async () => {
    const result = await runRssProbe({
      queries: ["a"],
      search: () => ({ results: 0, ms: 1 }),
      sample: fakeSample,
    });
    expect(result.summary.afterGc).toBeNull();
    expect(result.summary.gcRssDropMb).toBeNull();
    expect(result.samples.map((entry) => entry.label)).toEqual([
      "start",
      "search",
    ]);
    expect(result.summary.endRssMb).toBe(100);
  });
});

describe("sampleMemory", () => {
  test("reports the JS counters and the kernel's RssAnon on Linux", () => {
    const sample = sampleMemory("start");
    expect(sample.rssMb).toBeGreaterThan(0);
    expect(sample.heapUsedMb).toBeGreaterThan(0);
    expect(typeof sample.externalMb).toBe("number");
    if (process.platform === "linux") {
      expect(sample.rssAnonMb).not.toBeNull();
      expect(sample.vmRssMb).not.toBeNull();
    } else {
      expect(sample.rssAnonMb).toBeNull();
    }
    expect(typeof hasForcedGc()).toBe("boolean");
  });
});
