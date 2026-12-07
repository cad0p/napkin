#!/usr/bin/env node
// Event-loop and latency benchmark for the async search API (#102).
//
// Runs a query set through Napkin.search (sync) or Napkin.searchAsync and
// measures, per query:
//
//   - wall time: what the caller waits for;
//   - longest event-loop block: the biggest gap between two turns of the
//     process's event loop during that query (perf_hooks.monitorEventLoopDelay
//     max). That is the number a long-lived host cares about — it is how long
//     timers and sockets were starved, not how long the answer took.
//
// Each query is bracketed by a short wait: the histogram timestamps a tick
// against the previous one, so a block before the first tick is never sampled.
// The consequence is a floor of ~5 ms (one sampler tick) on the block column;
// read a 5 ms block as "the loop turned".
//
// Usage:
//   node --import tsx scripts/search-async-bench.mjs \
//     --vault /data/tmp/goldmine-copy --queries queries.txt --mode sync \
//     [--freshness 5000] [--drop-cache] [--limit 30] [--json out.json]
//
// Run each mode in its own process: the index store, the freshness window and
// the in-memory cache are process state, and the two modes must start alike.
// A first run warms the OS page cache; run each mode twice and read the second
// run, or point --vault at a fresh copy per run.
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import * as fs from "node:fs";
import { Napkin } from "../src/index.js";
import { dropSearchCache } from "./search-eval/harness.js";

function usage(problem) {
  if (problem) console.error(`error: ${problem}`);
  console.error(
    "usage: node --import tsx scripts/search-async-bench.mjs --vault <path> --queries <file> --mode sync|async [--freshness <ms>] [--drop-cache] [--limit <n>] [--json <out>]",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    vault: "",
    queries: "",
    mode: "sync",
    freshness: 0,
    dropCache: false,
    limit: 30,
    json: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const raw = argv[++i];
      if (raw === undefined) usage(`${arg} needs a value`);
      return raw;
    };
    switch (arg) {
      case "--help":
      case "-h":
        usage();
        break;
      case "--vault":
        opts.vault = value();
        break;
      case "--queries":
        opts.queries = value();
        break;
      case "--mode": {
        const mode = value();
        if (mode !== "sync" && mode !== "async") {
          usage("--mode must be sync or async");
        }
        opts.mode = mode;
        break;
      }
      case "--freshness":
        opts.freshness = Number(value());
        break;
      case "--limit":
        opts.limit = Number(value());
        break;
      case "--drop-cache":
        opts.dropCache = true;
        break;
      case "--json":
        opts.json = value();
        break;
      default:
        usage(`unknown argument: ${arg}`);
    }
  }
  if (!opts.vault) usage("--vault is required");
  if (!opts.queries) usage("--queries is required");
  return opts;
}

function round(n) {
  return Math.round(n * 10) / 10;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

const opts = parseArgs(process.argv.slice(2));
const queries = fs
  .readFileSync(opts.queries, "utf-8")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith("#"));
if (queries.length === 0) usage("query file is empty");

const napkin = new Napkin(
  opts.vault,
  opts.freshness > 0 ? { searchFreshnessMs: opts.freshness } : undefined,
);
if (opts.dropCache) dropSearchCache(napkin);

const searchOptions = { limit: opts.limit, snippets: false };
const rows = [];

for (const query of queries) {
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  await sleep(20); // baseline tick for the delay histogram
  const started = performance.now();
  const results =
    opts.mode === "sync"
      ? napkin.search(query, searchOptions)
      : await napkin.searchAsync(query, searchOptions);
  const wallMs = performance.now() - started;
  await sleep(20); // let a late tick be sampled
  histogram.disable();
  rows.push({
    query,
    hits: results.length,
    wallMs: round(wallMs),
    maxBlockMs: round(histogram.max / 1e6),
  });
  console.error(
    `${opts.mode.padEnd(5)} ${String(rows.length).padStart(3)}/${queries.length}  wall ${String(rows[rows.length - 1].wallMs).padStart(7)} ms  block ${String(rows[rows.length - 1].maxBlockMs).padStart(7)} ms  ${query}`,
  );
}

const wall = rows.map((row) => row.wallMs);
const blocks = rows.map((row) => row.maxBlockMs);
const summary = {
  mode: opts.mode,
  vault: opts.vault,
  freshnessMs: opts.freshness,
  coldStore: opts.dropCache,
  queries: rows.length,
  cold: { wallMs: rows[0]?.wallMs ?? 0, maxBlockMs: rows[0]?.maxBlockMs ?? 0 },
  wallP50Ms: percentile(wall, 50),
  wallP95Ms: percentile(wall, 95),
  wallTotalMs: round(wall.reduce((sum, value) => sum + value, 0)),
  maxBlockMs: Math.max(...blocks),
  blockP50Ms: percentile(blocks, 50),
  blockP95Ms: percentile(blocks, 95),
  peakRssMb: round(process.resourceUsage().maxRSS / 1024),
};

console.log(
  `| ${summary.mode} | ${summary.queries} | ${summary.wallP50Ms} | ${summary.wallP95Ms} | ${summary.cold.wallMs} | ${summary.maxBlockMs} | ${summary.blockP95Ms} | ${summary.wallTotalMs} |`,
);
console.error(
  `summary: ${summary.mode} — wall p50 ${summary.wallP50Ms} ms, p95 ${summary.wallP95Ms} ms, total ${summary.wallTotalMs} ms; longest block ${summary.maxBlockMs} ms (p95 ${summary.blockP95Ms} ms); cold first query ${summary.cold.wallMs} ms / block ${summary.cold.maxBlockMs} ms; peak RSS ${summary.peakRssMb} MB`,
);

if (opts.json) {
  fs.writeFileSync(
    opts.json,
    `${JSON.stringify({ summary, rows }, null, 2)}\n`,
  );
  console.error(`wrote ${opts.json}`);
}
