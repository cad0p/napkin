import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  buildVaultIndex,
  listSessionFiles,
  mineClicks,
  nestedCalls,
  objectStringField,
  parseResultPaths,
  readMatchesReturned,
  resolveVaultPath,
  scoreClicks,
  splitRenderedResults,
} from "./clicks.js";
import { formatShareReport, topShare } from "./share.js";

// The committed session fixtures under scripts/fixtures/search-eval/sessions
// are real pi session JSONL shapes: native kb_search/kb_read pairs, a
// codemode-nested pair, a read outside the click window, a read of a path the
// search never rendered, a read of a note outside the vault, and a codemode
// script whose query is a variable (unparseable, so it must not count).
// fixtures-d runs three searches in one script and then reads: each read must
// be charged to the search that rendered its path (not to the latest), and
// the read after the unparseable search must be charged to nothing at all.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixtureDir = path.join(repoRoot, "scripts/fixtures/search-eval");
const fixtureVault = path.join(fixtureDir, "vault");
const fixtureSessions = path.join(fixtureDir, "sessions");

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function fixtureVaultFiles(): string[] {
  const out: string[] = [];
  const walk = (relative: string): void => {
    const full = path.join(fixtureVault, relative);
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const next =
        relative.length === 0 ? entry.name : path.join(relative, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.name.endsWith(".md")) out.push(next);
    }
  };
  walk("");
  return out.sort();
}

const EXPECTED_CLICKS = [
  { query: "search cache", files: ["architecture/cache-invalidation.md"] },
  {
    query: "cache invalidation cache layers",
    files: [
      "decisions/2026-01-05-search-cache-layers.md",
      "changelog/2026-01-10-search-rewrite.md",
    ],
  },
  {
    query: "benchmark harness",
    files: ["notes/beta.md", "guides/running-benchmarks.md"],
  },
  { query: "gardening greenhouse", files: ["notes/gamma.md"] },
  {
    query: "search pipeline",
    files: ["architecture/search-pipeline.md"],
  },
  { query: "alpha marker", files: ["notes/alpha.md"] },
  // fixture-d: three searches in one codemode script.
  {
    query: "cache layers",
    files: ["decisions/2026-01-05-search-cache-layers.md"],
  },
  { query: "alpha beta", files: ["notes/beta.md"] },
  { query: "gamma outline", files: ["notes/gamma.md"] },
];

describe("click mining on the committed session fixtures", () => {
  test("native and codemode calls, window, and vault resolution", async () => {
    const mined = await mineClicks({
      sessionsDir: fixtureSessions,
      vaultFiles: fixtureVaultFiles(),
    });
    expect(mined.clicks).toEqual(EXPECTED_CLICKS);
    expect(mined.stats).toMatchObject({
      sessionFiles: 4,
      searches: 12,
      queries: 10,
      reads: 12,
      clicks: 11,
      unresolvedReads: 1,
      unparsedCalls: 2,
      sharedResultScripts: 0,
      queriesWithClicks: 9,
    });
  });

  test("a script's reads are charged to the search that rendered them", async () => {
    const mined = await mineClicks({
      sessionsDir: fixtureSessions,
      vaultFiles: fixtureVaultFiles(),
    });
    const gamma = mined.clicks.find((entry) => entry.query === "gamma outline");
    // The latest search of the script is "gamma outline"; the read that
    // follows the reads of beta and the decision note is not its click.
    expect(gamma?.files).toEqual(["notes/gamma.md"]);
    const beta = mined.clicks.find((entry) => entry.query === "alpha beta");
    expect(beta?.files).toEqual(["notes/beta.md"]);
    // The first search of the script keeps its click: before the per-search
    // result lists it lost every read to the last query.
    const layers = mined.clicks.find((entry) => entry.query === "cache layers");
    expect(layers?.files).toEqual([
      "decisions/2026-01-05-search-cache-layers.md",
    ]);
  });

  test("an unparseable search closes the previous query's window", async () => {
    const mined = await mineClicks({
      sessionsDir: fixtureSessions,
      vaultFiles: fixtureVaultFiles(),
    });
    // fixture-d: the unparseable search follows "gamma outline", and the
    // read after it is of notes/alpha.md. Charged to the previous query it
    // would show up there; the read has no live query and belongs to nothing.
    const alpha = mined.clicks.find((entry) => entry.query === "alpha beta");
    expect(alpha?.files).not.toContain("notes/alpha.md");
    const gamma = mined.clicks.find((entry) => entry.query === "gamma outline");
    expect(gamma?.files).not.toContain("notes/alpha.md");
    expect(mined.stats.reads).toBe(12);
    expect(mined.stats.unparsedCalls).toBe(2);
  });

  test("--clicks-direct-only reproduces the research rule", async () => {
    const mined = await mineClicks({
      sessionsDir: fixtureSessions,
      vaultFiles: fixtureVaultFiles(),
      directOnly: true,
    });
    // The codemode session keeps its calls out of the window entirely, so
    // only the native half of the fixture is mined.
    expect(mined.stats).toMatchObject({
      searches: 5,
      queries: 5,
      clicks: 6,
      queriesWithClicks: 4,
    });
    expect(mined.clicks.map((entry) => entry.query)).toEqual([
      "search cache",
      "cache invalidation cache layers",
      "benchmark harness",
      "gardening greenhouse",
    ]);
  });

  test("--clicks-returned-only drops reads of notes the search never rendered", async () => {
    const mined = await mineClicks({
      sessionsDir: fixtureSessions,
      vaultFiles: fixtureVaultFiles(),
      returnedOnly: true,
    });
    expect(mined.stats).toMatchObject({
      reads: 12,
      clicks: 10,
      unresolvedReads: 2,
    });
    const benchmark = mined.clicks.find(
      (entry) => entry.query === "benchmark harness",
    );
    expect(benchmark?.files).toEqual(["guides/running-benchmarks.md"]);
  });

  test("a zero window mines nothing", async () => {
    const mined = await mineClicks({
      sessionsDir: fixtureSessions,
      vaultFiles: fixtureVaultFiles(),
      maxCalls: 0,
    });
    expect(mined.stats.clicks).toBe(0);
    expect(mined.clicks).toEqual([]);
  });

  test("--session-until cuts the corpus by file mtime", async () => {
    const scratch = fs.mkdtempSync(
      path.join(os.tmpdir(), "napkin-141-sessions-"),
    );
    dirs.push(scratch);
    const sessions = path.join(scratch, "sessions");
    fs.cpSync(fixtureSessions, sessions, { recursive: true });
    const files = listSessionFiles(sessions);
    expect(files.length).toBe(4);
    const stamp = (file: string, iso: string): void => {
      const when = new Date(iso);
      fs.utimesSync(file, when, when);
    };
    stamp(files[0], "2024-01-01T00:00:00Z");
    stamp(files[1], "2024-06-01T00:00:00Z");
    stamp(files[2], "2025-01-01T00:00:00Z");

    expect(
      listSessionFiles(sessions, new Date("2024-12-31T00:00:00Z")),
    ).toEqual(files.slice(0, 2));
    const mined = await mineClicks({
      sessionsDir: sessions,
      vaultFiles: fixtureVaultFiles(),
      sessionUntil: new Date("2024-03-01T00:00:00Z"),
    });
    expect(mined.stats.sessionFiles).toBe(1);
    const queries = mined.clicks.map((entry) => entry.query);
    expect(queries).toContain("search cache");
    expect(queries).not.toContain("search pipeline");
  });
});

describe("session parsing", () => {
  test("parseResultPaths reads only the bold header lines", () => {
    const text = [
      "**notes/a.md**",
      "  snippet with **inline bold** text",
      "  … (+3 more matches)",
      "",
      "**folder/notes/b.md**",
      "",
      "HINT: Use kb_read <file> to open a full file.",
    ].join("\n");
    expect(parseResultPaths(text)).toEqual(["notes/a.md", "folder/notes/b.md"]);
    expect(parseResultPaths("No results found.")).toEqual([]);
  });

  test("splitRenderedResults cuts one block per rendered search", () => {
    const hint =
      "HINT: Use kb_read <file> to open a full file. Use kb_outline <file> to see its structure.";
    const text = [
      "Script completed",
      "Output:",
      "",
      "**notes/a.md**",
      "  … (a.md match)",
      "",
      hint,
      "",
      "**notes/b.md**",
      "",
      hint,
      "",
      "No results found.",
      "",
      "--- done ---",
    ].join("\n");
    const blocks = splitRenderedResults(text);
    expect(blocks?.length).toBe(3);
    expect(blocks?.map((block) => parseResultPaths(block))).toEqual([
      ["notes/a.md"],
      ["notes/b.md"],
      [],
    ]);
    // Output with no rendering marker cannot be attributed per search.
    expect(splitRenderedResults("Script completed\nOutput:\n42")).toBeNull();
  });

  test("nestedCalls parses codemode scripts and skips variables", () => {
    expect(
      nestedCalls(
        'return await tools.kb_search({ query: "search pipeline" });',
      ),
    ).toEqual([
      { name: "kb_search", args: { query: "search pipeline" }, id: null },
    ]);
    expect(
      nestedCalls("return await tools.kb_read({ file: 'notes/a.md' });"),
    ).toEqual([{ name: "kb_read", args: { file: "notes/a.md" }, id: null }]);
    expect(
      nestedCalls(
        "const q = pick();\nreturn await tools.kb_search({ query: q });",
      ),
    ).toEqual([{ name: "kb_search", args: { query: undefined }, id: null }]);
    // A call that is not a knowledge-base call is not a codemode kb call.
    expect(nestedCalls("return await tools.read({ path: 'x' });")).toEqual([]);
  });

  test("objectStringField handles escapes and both quote styles", () => {
    expect(
      objectStringField(String.raw`{ query: "a \"quoted\" b" }`, "query"),
    ).toBe('a "quoted" b');
    expect(
      objectStringField(String.raw`{ query: 'line\nbreak' }`, "query"),
    ).toBe("line\nbreak");
    expect(objectStringField("{ page: 2 }", "query")).toBeNull();
  });
});

describe("vault path resolution", () => {
  const index = buildVaultIndex([
    "notes/alpha.md",
    "open-source/guides/running-benchmarks.md",
    "deep/nested/cache.md",
    "other/cache.md",
  ]);

  test("exact path, suffix and bare basename", () => {
    expect(resolveVaultPath("notes/alpha.md", index)).toBe("notes/alpha.md");
    expect(
      // An absolute read of the vault: the longest path suffix matches.
      resolveVaultPath(
        "/srv/vault/open-source/guides/running-benchmarks.md",
        index,
      ),
    ).toBe("open-source/guides/running-benchmarks.md");
    expect(resolveVaultPath("running-benchmarks", index)).toBe(
      "open-source/guides/running-benchmarks.md",
    );
    expect(resolveVaultPath("[[notes/alpha]]", index)).toBe("notes/alpha.md");
  });

  test("an ambiguous basename does not guess", () => {
    expect(resolveVaultPath("cache", index)).toBeNull();
  });

  test("readMatchesReturned matches path or unique bare name", () => {
    expect(
      readMatchesReturned("notes/a.md", ["notes/a.md", "notes/b.md"]),
    ).toBe("notes/a.md");
    expect(readMatchesReturned("a", ["notes/a.md"])).toBe("notes/a.md");
    expect(readMatchesReturned("notes/c.md", ["notes/a.md"])).toBeNull();
  });
});

describe("click scoring", () => {
  test("MRR@30, R@10 and R@30 follow the #96 research", () => {
    const clicks = [
      { query: "q1", files: ["a", "b"] },
      { query: "q2", files: ["c"] },
      { query: "q3", files: ["d"] },
      { query: "q4", files: ["e"] },
    ];
    const lists = new Map([
      ["q1", ["x", "a", "y", ...Array.from({ length: 27 }, (_, i) => `f${i}`)]],
      ["q2", ["c"]],
      ["q3", Array.from({ length: 30 }, (_, i) => `g${i}`)],
      ["q4", Array.from({ length: 35 }, (_, i) => (i === 30 ? "e" : `h${i}`))],
    ]);
    const summary = scoreClicks(clicks, lists, 30);
    expect(summary.queries).toBe(4);
    expect(summary.clicks).toBe(5);
    expect(summary.perQuery[0].ranks).toEqual([2, 0]);
    expect(summary.perQuery[0].mrrAt30).toBe(0.5);
    expect(summary.perQuery[0].recallAt10).toBe(0.5);
    expect(summary.perQuery[0].recallAt30).toBe(0.5);
    expect(summary.perQuery[2].mrrAt30).toBe(0);
    // Rank 31 is past the recorded depth, so it is a miss like any other.
    expect(summary.perQuery[3].ranks).toEqual([0]);
    expect(summary.missed).toBe(2);
    expect(summary.mrrAt30).toBeCloseTo((0.5 + 1 + 0 + 0) / 4, 10);
    expect(summary.recallAt10).toBeCloseTo((0.5 + 1 + 0 + 0) / 4, 10);
    expect(summary.recallAt30).toBeCloseTo((0.5 + 1 + 0 + 0) / 4, 10);
  });

  test("an empty list scores zero rather than vanishing", () => {
    const summary = scoreClicks(
      [{ query: "q", files: ["a"] }],
      new Map([["q", []]]),
    );
    expect(summary.perQuery).toHaveLength(1);
    expect(summary.mrrAt30).toBe(0);
  });
});

describe("top-10 share", () => {
  test("counts a file once per query and reports the heaviest", () => {
    const summary = topShare(
      [["hub.md", "a.md"], ["hub.md", "b.md", "hub.md"], ["hub.md"]],
      2,
    );
    expect(summary.queries).toBe(3);
    expect(summary.max).toEqual({ file: "hub.md", count: 3, share: 1 });
    expect(summary.files.map((entry) => entry.file)).toEqual([
      "hub.md",
      "a.md",
      "b.md",
    ]);
    expect(formatShareReport(summary)).toContain("100.0%");
  });

  test("only the first top-k entries count", () => {
    const summary = topShare(
      [
        ["a.md", "b.md"],
        ["b.md", "a.md"],
      ],
      1,
    );
    expect(summary.max).toEqual({ file: "a.md", count: 1, share: 0.5 });
  });

  test("an empty corpus has no max", () => {
    const summary = topShare([], 10);
    expect(summary.max).toBeNull();
    expect(summary.queries).toBe(0);
  });
});
