import { execFileSync } from "node:child_process";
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
      sessionFiles: 3,
      searches: 8,
      queriesWithClicks: 6,
      clicks: 8,
    });
    const metrics = report.metrics as Record<string, number>;
    expect(metrics.queries).toBe(6);
    expect(metrics.clicks).toBe(8);
    expect(metrics.mrrAt30).toBeGreaterThan(0);
    expect(metrics.recallAt10).toBeLessThanOrEqual(1);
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
});

describe("--beir on a local dataset", () => {
  test("converts and scores without touching the network", () => {
    const dataset = path.join(dir, "tiny-beir");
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
