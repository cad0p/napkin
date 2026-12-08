import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// End-to-end wiring for the #141 modes on the committed fixture vault: the
// same commands CI runs (`.github/workflows/ci.yml`), against a temporary
// copy so a run's caches never touch the checkout.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(repoRoot, "scripts/search-eval/cli.ts");
const fixtureDir = path.join(repoRoot, "scripts/fixtures/search-eval");
const fixtureQueries = path.join(fixtureDir, "queries.txt");

let dir: string;
let vault: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-141-cli-"));
  vault = path.join(dir, "vault");
  fs.cpSync(path.join(fixtureDir, "vault"), vault, { recursive: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(args: string[]): string {
  return execFileSync(process.execPath, ["--import", "tsx", cli, ...args], {
    cwd: repoRoot,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
}

/** Run the CLI and keep stderr: the modes print their diagnostics there. */
function runCapturingStderr(args: string[]): {
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", cli, ...args],
    {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    },
  );
  expect(result.status).toBe(0);
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** JSONL text for a synthetic BEIR dataset, newline-terminated. */
function jsonl(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

/** Tab-separated text with a header line. */
function tsv(rows: string[]): string {
  return `${rows.join("\n")}\n`;
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
}

describe("--clicks on the fixture vault", () => {
  test("mines the committed sessions and scores the engine", () => {
    const out = path.join(dir, "clicks.json");
    run([
      "--vault",
      vault,
      "--clicks",
      path.join(fixtureDir, "sessions"),
      "--json",
      out,
    ]);
    const report = readJson(out);
    expect(report.mode).toBe("clicks");
    expect(report.mining).toMatchObject({
      sessionFiles: 4,
      searches: 12,
      queriesWithClicks: 9,
      clicks: 11,
    });
    const metrics = report.metrics as Record<string, number>;
    expect(metrics.queries).toBe(9);
    expect(metrics.clicks).toBe(11);
    expect(metrics.mrrAt30).toBeGreaterThan(0);
    expect(metrics.recallAt10).toBeLessThanOrEqual(1);
  }, 120_000);

  test("--limit is clamped to the click depth, never deeper than it", () => {
    const reports: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    for (const limit of ["10", "100"]) {
      const out = path.join(dir, `clicks-limit${limit}.json`);
      const { stderr } = runCapturingStderr([
        "--vault",
        vault,
        "--clicks",
        path.join(fixtureDir, "sessions"),
        "--limit",
        limit,
        "--json",
        out,
      ]);
      errors.push(stderr);
      reports.push(readJson(out));
    }
    // The clamp is said out loud, not applied under the run's feet.
    expect(errors[0]).toMatch(/--limit 10 raised to 30/);
    expect(errors[1]).not.toMatch(/raised to 30/);
    const [shallow, deep] = reports;
    const shallowOptions = shallow.options as Record<string, number>;
    const deepOptions = deep.options as Record<string, number>;
    // Both report the fixed @30 depth; --limit 10 is clamped up to 30
    // results so a rank 11-30 click can still be seen.
    expect(shallowOptions.depth).toBe(30);
    expect(deepOptions.depth).toBe(30);
    expect(shallowOptions.limit).toBe(30);
    expect(deepOptions.limit).toBe(100);
    expect(deep.metrics).toEqual(shallow.metrics);
  }, 120_000);
});

describe("--share on the fixture vault", () => {
  test("reports the heaviest file over the committed query set", () => {
    const out = path.join(dir, "share.json");
    run([
      "--vault",
      vault,
      "--share",
      "--queries",
      fixtureQueries,
      "--json",
      out,
    ]);
    const report = readJson(out);
    expect(report.mode).toBe("share");
    expect(report.queries).toBe(12);
    const max = report.max as { file: string; share: number };
    expect(max.file.endsWith(".md")).toBe(true);
    expect(max.share).toBeGreaterThan(0);
    expect(max.share).toBeLessThanOrEqual(1);
  }, 120_000);
});

describe("--rss on the fixture vault", () => {
  test("re-executes with --expose-gc and samples every search", () => {
    const out = path.join(dir, "rss.json");
    run([
      "--vault",
      vault,
      "--rss",
      "5",
      "--queries",
      fixtureQueries,
      "--json",
      out,
    ]);
    const report = readJson(out);
    expect(report.mode).toBe("rss");
    const samples = report.samples as Array<{ label: string }>;
    expect(samples.map((entry) => entry.label)).toEqual([
      "start",
      "search",
      "search",
      "search",
      "search",
      "search",
      "gc",
    ]);
    const summary = report.summary as Record<string, number | null>;
    expect(summary.searches).toBe(5);
    // The forced-GC sample only exists because the CLI re-ran itself.
    expect(summary.afterGc).not.toBeNull();
  }, 120_000);

  test("says so when --rss is capped at the query set", () => {
    const out = path.join(dir, "rss-capped.json");
    const { stderr } = runCapturingStderr([
      "--vault",
      vault,
      "--rss",
      "50",
      "--queries",
      fixtureQueries,
      "--json",
      out,
    ]);
    expect(stderr).toMatch(/--rss 50 capped at the 12 queries/);
    const summary = readJson(out).summary as Record<string, number>;
    expect(summary.searches).toBe(12);
  }, 120_000);
});

describe("--beir on a local dataset", () => {
  test("converts and scores without touching the network", () => {
    // Named after a real BEIR dataset: the converter only converts names
    // the workflow can download (the name is part of the URL it builds).
    const dataset = path.join(dir, "scifact");
    fs.mkdirSync(path.join(dataset, "qrels"), { recursive: true });
    fs.writeFileSync(
      path.join(dataset, "corpus.jsonl"),
      jsonl([
        { _id: "D1", title: "Search cache layers", text: "two cache layers" },
        { _id: "D2", title: "Gardening", text: "tomatoes compost" },
      ]),
    );
    fs.writeFileSync(
      path.join(dataset, "queries.jsonl"),
      jsonl([
        { _id: "Q1", text: "search cache layers" },
        { _id: "Q2", text: "tomatoes compost" },
      ]),
    );
    fs.writeFileSync(
      path.join(dataset, "qrels", "test.tsv"),
      tsv(["query-id\tcorpus-id\tscore", "Q1\tD1\t1", "Q2\tD2\t1"]),
    );
    const out = path.join(dir, "beir.json");
    const beirVault = path.join(dir, "beir-vault");
    run(["--beir", dataset, "--beir-vault", beirVault, "--json", out]);
    const report = readJson(out);
    expect(report.mode).toBe("beir");
    expect(report.conversion).toMatchObject({ documents: 2, queries: 2 });
    const metrics = (report.report as { metrics: Record<string, number> })
      .metrics;
    expect(metrics.mrrAt10).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(beirVault, ".napkin", "beir.json"))).toBe(
      true,
    );
  }, 120_000);
});
