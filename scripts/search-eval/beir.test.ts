import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  BEIR_DATASETS,
  beirDatasetName,
  convertBeir,
  evaluateBeir,
  loadQrels,
  mrrAtK,
  ndcgAtK,
  recallAtK,
  roundReport,
  sanitiseDocId,
} from "./beir.js";

let dir: string;

/** JSONL text for a synthetic dataset, newline-terminated like a real file. */
function jsonl(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

/** Tab-separated text with a header line. */
function tsv(rows: string[]): string {
  return `${rows.join("\n")}\n`;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-141-beir-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A three-document dataset with binary qrels, small enough to run in ms.
 *
 * Named after a real BEIR dataset because the converter only converts
 * allowlisted names (the name is what the workflow turns into a URL).
 */
function writeDataset(): string {
  const dataset = path.join(dir, "scifact");
  fs.mkdirSync(path.join(dataset, "qrels"), { recursive: true });
  fs.writeFileSync(
    path.join(dataset, "corpus.jsonl"),
    jsonl([
      { _id: "D1", title: "Cache invalidation", text: "mtime size diff cache" },
      {
        _id: "D2",
        title: "Search pipeline",
        text: "basename index content scan",
      },
      { _id: "D3", title: "Gardening", text: "tomatoes compost greenhouse" },
    ]),
  );
  fs.writeFileSync(
    path.join(dataset, "queries.jsonl"),
    jsonl([
      { _id: "Q1", text: "cache invalidation" },
      { _id: "Q2", text: "content scan" },
      { _id: "Q3", text: "unjudged query" },
    ]),
  );
  fs.writeFileSync(
    path.join(dataset, "qrels", "test.tsv"),
    tsv(["query-id\tcorpus-id\tscore", "Q1\tD1\t1", "Q2\tD2\t1", "Q2\tD3\t0"]),
  );
  return dataset;
}

describe("BEIR metrics (trec_eval conventions)", () => {
  test("nDCG@10 with linear gain and log2 discount", () => {
    const judged = new Map([
      ["d1", 2],
      ["d2", 1],
    ]);
    expect(ndcgAtK(["d1", "d2"], judged, 10, true)).toBeCloseTo(1, 10);
    const swapped = ndcgAtK(["d2", "d1"], judged, 10, true);
    const expected = (1 + 2 / Math.log2(3)) / (2 + 1 / Math.log2(3));
    expect(swapped).toBeCloseTo(expected, 10);
    // Binary qrels ignore the label magnitude.
    expect(ndcgAtK(["d1", "d2"], judged, 10, false)).toBeCloseTo(1, 10);
  });

  test("recall@100 and MRR@10", () => {
    const judged = new Map([
      ["a", 1],
      ["b", 1],
      ["c", 1],
    ]);
    expect(recallAtK(["a", "b"], judged, 2)).toBeCloseTo(2 / 3, 10);
    expect(recallAtK(["x", "a", "b", "c"], judged, 100)).toBe(1);
    expect(mrrAtK(["x", "a"], judged, 10)).toBe(0.5);
    expect(mrrAtK(["x", "a"], judged, 1)).toBe(0);
    expect(mrrAtK([], judged, 10)).toBe(0);
  });

  test("loadQrels reads columns by name and detects graded labels", () => {
    const dataset = writeDataset();
    const binary = loadQrels(dataset);
    expect(binary.split).toBe("test");
    expect(binary.graded).toBe(false);
    expect(binary.qrels.get("Q2")).toEqual(
      new Map([
        ["D2", 1],
        ["D3", 0],
      ]),
    );
    // NFCorpus ships graded labels; the header order differs between
    // releases, so the columns are read by name rather than by position.
    const gradedDir = path.join(dir, "nfcorpus");
    fs.mkdirSync(path.join(gradedDir, "qrels"), { recursive: true });
    fs.writeFileSync(
      path.join(gradedDir, "qrels", "test.tsv"),
      tsv(["score\tquery-id\tcorpus-id", "2\tQ1\tD1", "1\tQ1\tD2"]),
    );
    const graded = loadQrels(gradedDir);
    expect(graded.graded).toBe(true);
    expect(graded.qrels.get("Q1")).toEqual(
      new Map([
        ["D1", 2],
        ["D2", 1],
      ]),
    );
  });
});

describe("BEIR conversion and evaluation", () => {
  test("converts documents to notes and scores a perfect ranking", () => {
    const dataset = writeDataset();
    const vault = path.join(dir, "vault");
    const conversion = convertBeir(dataset, vault);
    expect(conversion).toMatchObject({
      dataset: "scifact",
      documents: 3,
      queries: 3,
    });
    const files = fs.readdirSync(vault).sort();
    expect(files).toContain("cache-invalidation--D1.md");
    expect(files).toContain("search-pipeline--D2.md");
    expect(files).toContain("docid-map.json");
    expect(
      fs.readFileSync(path.join(vault, "cache-invalidation--D1.md"), "utf-8"),
    ).toBe("# Cache invalidation\n\nmtime size diff cache\n");

    const { report } = evaluateBeir(vault, dataset, (query) => {
      if (query === "cache invalidation") return ["cache-invalidation--D1.md"];
      if (query === "content scan") return ["search-pipeline--D2.md"];
      return [];
    });
    expect(report.queries).toBe(2);
    expect(report.graded).toBe(false);
    expect(report.metrics.ndcgAt10).toBeCloseTo(1, 10);
    expect(report.metrics.recallAt100).toBeCloseTo(1, 10);
    expect(report.metrics.mrrAt10).toBeCloseTo(1, 10);
    expect(report.emptyResults).toBe(0);
    expect(roundReport(report).metrics.ndcgAt10).toBe(1);
  });

  test("empty result sets are counted per judged query", () => {
    const dataset = writeDataset();
    const vault = path.join(dir, "vault");
    convertBeir(dataset, vault);
    const { report } = evaluateBeir(vault, dataset, () => []);
    expect(report.queries).toBe(2);
    expect(report.emptyResults).toBe(2);
    expect(report.metrics).toEqual({
      ndcgAt10: 0,
      recallAt100: 0,
      mrrAt10: 0,
    });
  });

  test("refuses a dataset directory that is not in the allowlist", () => {
    const dataset = writeDataset();
    const renamed = path.join(dir, "my-own-dataset");
    fs.renameSync(dataset, renamed);
    expect(() => beirDatasetName(renamed)).toThrow(/not a BEIR dataset/);
    const vault = path.join(dir, "vault");
    expect(() => convertBeir(renamed, vault)).toThrow(
      /not a BEIR dataset name/,
    );
    expect(fs.existsSync(vault)).toBe(false);
    expect(BEIR_DATASETS).toContain("scifact");
    expect(BEIR_DATASETS).toContain("nfcorpus");
  });

  test("a hostile document id cannot escape the vault", () => {
    const dataset = path.join(dir, "scifact");
    fs.mkdirSync(path.join(dataset, "qrels"), { recursive: true });
    fs.writeFileSync(
      path.join(dataset, "corpus.jsonl"),
      jsonl([
        { _id: "../../escape", title: "Escape", text: "up and out" },
        { _id: "..", title: "Dots", text: "two dots" },
        { _id: ".hidden", title: "Hidden", text: "leading dot" },
        { _id: "a/b\\c", title: "Slashes", text: "both separators" },
      ]),
    );
    fs.writeFileSync(path.join(dataset, "queries.jsonl"), jsonl([]));
    fs.writeFileSync(
      path.join(dataset, "qrels", "test.tsv"),
      tsv(["query-id\tcorpus-id\tscore"]),
    );
    const vault = path.join(dir, "vault");
    const conversion = convertBeir(dataset, vault);
    expect(conversion.documents).toBe(4);
    const written = fs
      .readdirSync(vault)
      .filter((name) => name.endsWith(".md"));
    expect(written).toHaveLength(4);
    for (const name of written) {
      expect(name).not.toContain("/");
      expect(name).not.toContain("\\");
      expect(name.startsWith(".")).toBe(false);
      expect(name).not.toContain("..");
    }
    // Nothing was written beside the vault.
    expect(fs.existsSync(path.join(dir, "escape.md"))).toBe(false);
  });

  test("sanitiseDocId encodes separators and dots", () => {
    expect(sanitiseDocId("D1")).toBe("D1");
    expect(sanitiseDocId("../x")).toBe("%2Fx");
    expect(sanitiseDocId("a/b")).toBe("a%2Fb");
    expect(sanitiseDocId("a\\b")).toBe("a%5Cb");
    expect(sanitiseDocId("a..b")).toBe("a.b");
    expect(sanitiseDocId(".hidden")).toBe("hidden");
    expect(sanitiseDocId("")).toBe("doc");
    expect(sanitiseDocId("caf\u00e9")).toBe("caf%C3%A9");
    // Encoded, so two ids that differ only in the separator stay distinct.
    expect(sanitiseDocId("a/b")).not.toBe(sanitiseDocId("a-b"));
  });

  test("refuses to overwrite a directory that is not a BEIR vault", () => {
    const dataset = writeDataset();
    const target = path.join(dir, "not-a-vault");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "keep.md"), "# keep\n");
    expect(() => convertBeir(dataset, target)).toThrow(/refusing to overwrite/);
    expect(fs.existsSync(path.join(target, "keep.md"))).toBe(true);
    // A previous BEIR vault is refreshed in place.
    fs.rmSync(target, { recursive: true, force: true });
    convertBeir(dataset, target);
    expect(() => convertBeir(dataset, target)).not.toThrow();
  });
});
