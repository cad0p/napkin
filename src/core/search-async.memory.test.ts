import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_READ_BUDGET_BYTES,
  READ_BUDGET_ENV,
} from "../utils/async-io.js";
import { createTempVault } from "../utils/test-helpers.js";

/**
 * The memory bound, end to end (#140, F3/F5).
 *
 * The async batch was bounded by files (64), not bytes: a vault with 64 notes
 * of 6 MB put 384 MB of text in flight, and ONE warm search peaked at
 * 1.2 GB heap / 1.2 GB RSS on this corpus (measured on the head before the
 * budget). Under a 256 MB old-space cap that is not a slow search, it is a
 * dead process — v8 aborts uncatchably ("Ineffective mark-compacts").
 *
 * The fix is the process-wide ReadBudget (16 MiB) plus per-file pipelines, so
 * this test runs the real thing in a heap-capped child: a cold build, a warm
 * search with `limit 30`, then four overlapping searches, and compares every
 * result to an UNCAPPED sync child on the same vault. A child process is the
 * only way to prove it: an in-process heap limit or an OOM kills the worker.
 */

const NOTE_COUNT = 64;
const NOTE_BYTES = 6 * 1024 * 1024;
const TERM = "needle";
const MiB = 1024 * 1024;

/**
 * Spawned child: one vault, one mode, the results plus what the search cost.
 *
 * Written per test run instead of checked in: it resolves the SDK through
 * this checkout's absolute path, so it always exercises the tree under test.
 */
const CHILD_SCRIPT = `
import { performance } from "node:perf_hooks";
import * as v8 from "node:v8";

const [sdkPath, budgetPath, vault, mode] = process.argv.slice(2);
const { Napkin } = await import(sdkPath);
const n = new Napkin(vault);
const opts = { limit: 30 };

const heapLimitMb = Math.round(
  v8.getHeapStatistics().heap_size_limit / 1048576,
);
let results;
let coldMs;
let warmMs = null;
let overlapMs = null;
let peakInFlightMb = null;
if (mode === "async") {
  const started = performance.now();
  results = await n.searchAsync("needle", opts);
  coldMs = Math.round(performance.now() - started);
  const warmStarted = performance.now();
  const warm = await n.searchAsync("needle", opts);
  warmMs = Math.round(performance.now() - warmStarted);
  const overlapStarted = performance.now();
  const overlap = await Promise.all(
    [0, 1, 2, 3].map(() => n.searchAsync("needle", opts)),
  );
  overlapMs = Math.round(performance.now() - overlapStarted);
  for (const rows of overlap) {
    if (JSON.stringify(rows) !== JSON.stringify(warm)) {
      throw new Error("overlapping searches disagree");
    }
  }
  const budget = await import(budgetPath);
  peakInFlightMb = budget.peakInFlightBytes() / 1048576;
} else {
  const started = performance.now();
  results = n.search("needle", opts);
  coldMs = Math.round(performance.now() - started);
}
console.log(
  JSON.stringify({
    mode,
    heapLimitMb,
    maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    coldMs,
    warmMs,
    overlapMs,
    peakInFlightMb,
    results,
  }),
);
`;

type ChildRun = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

function runChild(
  scriptPath: string,
  args: string[],
  capMb?: number,
): Promise<ChildRun> {
  const nodeArgs = [
    ...(capMb === undefined ? [] : [`--max-old-space-size=${capMb}`]),
    "--import",
    "tsx",
    scriptPath,
    ...args,
  ];
  const env = { ...process.env };
  delete env[READ_BUDGET_ENV];
  return new Promise((resolve, reject) => {
    const child = spawn("node", nodeArgs, {
      cwd: path.resolve("."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
}

function parseReport(run: ChildRun, mode: string) {
  const line = run.stdout.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as {
      mode: string;
      heapLimitMb: number;
      maxRssMb: number;
      coldMs: number;
      warmMs: number | null;
      overlapMs: number | null;
      peakInFlightMb: number | null;
      results: { file: string }[];
    };
  } catch {
    throw new Error(
      `${mode} child printed no report (exit ${run.code}):\n${run.stderr.slice(-2000)}`,
    );
  }
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("async search under a 256 MB heap cap (#140)", () => {
  test("64 x 6 MB matching notes: cold, warm, 4 overlapping, results equal sync", async () => {
    const v = createTempVault();
    dirs.push(v.path);
    const notesDir = path.join(v.vaultPath, "Notes");
    fs.mkdirSync(notesDir, { recursive: true });
    // Every note matches TERM and is ~6 MB: the batch that used to be
    // 64 x the largest note. Short lines keep snippets cheap; the point is
    // the note BYTES, not the line shape.
    const filler = "lorem ipsum dolor sit amet consectetur adipiscing elit\n";
    const body = filler.repeat(Math.ceil(NOTE_BYTES / filler.length));
    const fixed = new Date("2025-01-02T00:00:00Z");
    for (let i = 0; i < NOTE_COUNT; i++) {
      const file = path.join(notesDir, `big-${String(i).padStart(2, "0")}.md`);
      fs.writeFileSync(file, `# big note ${i}\n\n${TERM}\n\n${body}`);
      fs.utimesSync(file, fixed, fixed);
    }

    const scriptPath = path.join(v.path, "memory-child.mjs");
    fs.writeFileSync(scriptPath, CHILD_SCRIPT);
    const sdkPath = path.resolve("src/sdk.ts");
    const budgetPath = path.resolve("src/utils/async-io.ts");

    // The uncapped sync child: the answer the async path must reproduce.
    const syncRun = await runChild(scriptPath, [
      sdkPath,
      budgetPath,
      v.vaultPath,
      "sync",
    ]);
    expect(syncRun.code, syncRun.stderr.slice(-2000)).toBe(0);
    const syncReport = parseReport(syncRun, "sync");
    expect(syncReport.results).toHaveLength(30);

    // The capped async child: cold build + warm + 4 overlapping searches.
    const asyncRun = await runChild(
      scriptPath,
      [sdkPath, budgetPath, v.vaultPath, "async"],
      256,
    );
    expect(
      asyncRun.stderr.includes("heap out of memory"),
      asyncRun.stderr.slice(-3000),
    ).toBe(false);
    expect(asyncRun.code, asyncRun.stderr.slice(-3000)).toBe(0);
    const asyncReport = parseReport(asyncRun, "async");

    // The cap really was applied (the default heap here is ~4 GB).
    expect(asyncReport.heapLimitMb).toBeLessThan(512);
    expect(syncReport.heapLimitMb).toBeGreaterThan(asyncReport.heapLimitMb);
    expect(asyncReport.results).toEqual(syncReport.results);
    // Every note's text is in flight a few at a time, never 64 at once.
    expect(asyncReport.peakInFlightMb).toBeGreaterThan(0);
    expect(asyncReport.peakInFlightMb).toBeLessThanOrEqual(
      DEFAULT_READ_BUDGET_BYTES / MiB,
    );
    expect(asyncReport.coldMs).toBeGreaterThan(0);
    expect(asyncReport.warmMs).not.toBeNull();
    expect(asyncReport.overlapMs).not.toBeNull();
  }, 300_000);
});
