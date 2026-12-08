import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_CONFIG, saveConfig } from "../utils/config.js";
import { resolveBuildEntry } from "../utils/fts-build.js";
import {
  currentGeneration,
  FTS_TOKENIZER,
  resetFts5DetectionForTests,
  resetWarningsForTests,
  searchDir,
  setFts5AvailableForTests,
} from "../utils/fts-index.js";
import { resetIndexStoresForTests } from "../utils/index-store.js";
import {
  SqliteStore,
  searchStoreDbPath,
  setBusyTimeoutForTests,
} from "../utils/sqlite-store.js";
import { createTempVault } from "../utils/test-helpers.js";
import { resetSearchIndexForTests, searchVault } from "./search.js";
import { searchVaultAsync } from "./search-async.js";

/**
 * The FTS5 engine (#142, #96 step 2), end to end: the index is built, the
 * engine switch routes queries to it, incremental refreshes keep it in step,
 * and every failure mode (no FTS5, killed build, concurrent builds, a search
 * during a build) lands on the scan engine or on the next generation — never
 * on a stale or partial index served as if it were complete.
 */

type TempVault = { path: string; vaultPath: string; cleanup: () => void };
const vaults: TempVault[] = [];

afterEach(() => {
  resetSearchIndexForTests();
  resetIndexStoresForTests();
  setFts5AvailableForTests(null);
  resetFts5DetectionForTests();
  resetWarningsForTests();
  setBusyTimeoutForTests(5000);
  for (const v of vaults.splice(0)) v.cleanup();
});

const NOTES: Record<string, string> = {
  "projects/alpha-roadmap.md":
    "# Alpha roadmap\n\nthe team documents the search pipeline here\n",
  "projects/beta-deploy.md":
    "# Beta deploy\n\nunrelated content about pipelines\n",
  "notes/camel.md":
    "# camel\n\nthe searchVaultAsync helper is documented here\n",
};

function vault(notes: Record<string, string> = NOTES): TempVault {
  const v = createTempVault(notes);
  vaults.push(v);
  return v;
}

/** A vault whose config selects the FTS5 engine. */
function ftsVault(notes: Record<string, string> = NOTES): TempVault {
  const v = vault(notes);
  saveConfig(v.vaultPath, {
    ...DEFAULT_CONFIG,
    vault: { root: "." },
    search: { ...DEFAULT_CONFIG.search, engine: "fts" },
  });
  return v;
}

/** The store as a fresh process would see it. */
function inspect(v: TempVault) {
  const store = SqliteStore.open(v.vaultPath);
  if (store === null) throw new Error("store unavailable");
  const state = store.inspectForTests();
  store.close();
  return state;
}

function files(v: TempVault): string[] {
  return searchVault(v.vaultPath, v.vaultPath, "documented").map((r) => r.file);
}

function generationFiles(v: TempVault): string[] {
  try {
    return fs.readdirSync(searchDir(v.vaultPath));
  } catch {
    return [];
  }
}

/** Capture stderr for the warning assertions. */
function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return { chunks, restore: () => (process.stderr.write = original) };
}

describe("the FTS5 engine (#142)", () => {
  test("builds the index and answers from it", () => {
    const v = ftsVault();
    const results = searchVault(v.vaultPath, v.vaultPath, "documented");
    expect(results.map((r) => r.file)).toContain("notes/camel.md");
    expect(results.map((r) => r.file)).toContain("projects/alpha-roadmap.md");
    // Snippets still come from the note itself.
    expect(results[0].snippets.length).toBeGreaterThan(0);

    const state = inspect(v);
    expect(state.tokenizer).toBe(FTS_TOKENIZER);
    expect(state.ftsRows).toBe(state.fileCount);
    expect(state.fileCount).toBe(3);
    // The FTS path replaced the scan: the score is bm25, not the scan's
    // composite (which is >= 0.1 for any hit).
    expect(results[0].score).toBeLessThan(0.1);
    // The published generation is a real database with a CURRENT pointer.
    expect(currentGeneration(v.vaultPath)).toBe(state.generation);
    expect(searchStoreDbPath(v.vaultPath)).toBe(
      path.join(searchDir(v.vaultPath), (state.generation as string) + ".db"),
    );
  });

  test("the default engine never builds FTS5 columns", () => {
    const v = vault();
    const results = searchVault(v.vaultPath, v.vaultPath, "documented");
    expect(results.length).toBeGreaterThan(0);
    const state = inspect(v);
    expect(state.tokenizer).toBe("");
    expect(state.ftsRows).toBe(0);
    // The FTS table exists (the schema is always v3 on an FTS5 host) but is
    // never claimed.
    expect(state.fileCount).toBe(3);
  });

  test("porter matching finds a word the scan engine cannot", () => {
    // "documents" in the note, "documented" in the query: no substring, both
    // stem to "document". The scan engine's substring test misses it.
    const notes = {
      "projects/alpha.md": "# Alpha\n\nthe team documents the pipeline\n",
    };
    const scan = vault(notes);
    expect(
      searchVault(scan.vaultPath, scan.vaultPath, "documented").map(
        (r) => r.file,
      ),
    ).toEqual([]);

    const fts = ftsVault(notes);
    expect(
      searchVault(fts.vaultPath, fts.vaultPath, "documented").map(
        (r) => r.file,
      ),
    ).toEqual(["projects/alpha.md"]);
  });

  test("a quoted span is a phrase, not the words apart (#149 r2 N2)", () => {
    // ("alpha" "roadmap") is FTS5's implicit AND: it matched both notes, so a
    // quoted span was not a phrase at all. One quoted string matches only the
    // note where they are adjacent.
    const v = ftsVault({
      "notes/phrase.md": "# Phrase\n\nthe alpha roadmap lives here\n",
      "notes/apart.md": "# Apart\n\nalpha stuff, and a roadmap elsewhere\n",
    });
    expect(
      searchVault(v.vaultPath, v.vaultPath, '"alpha roadmap"').map(
        (r) => r.file,
      ),
    ).toEqual(["notes/phrase.md"]);
    // The same query unquoted is still an OR: both notes have the words.
    expect(
      searchVault(v.vaultPath, v.vaultPath, "alpha roadmap")
        .map((r) => r.file)
        .sort(),
    ).toEqual(["notes/apart.md", "notes/phrase.md"]);
  });

  test("the camelCase parts column indexes an identifier's words", () => {
    const v = ftsVault({
      "notes/camel.md": "# camel\n\nthe searchVaultAsync helper\n",
    });
    // "vault" is only reachable through the split identifier.
    expect(
      searchVault(v.vaultPath, v.vaultPath, "vault").map((r) => r.file),
    ).toEqual(["notes/camel.md"]);
  });

  test("an incremental refresh keeps the FTS rows in step", () => {
    const v = ftsVault();
    expect(files(v)).toContain("notes/camel.md");
    const before = inspect(v);

    fs.writeFileSync(
      path.join(v.vaultPath, "projects/beta-deploy.md"),
      "# Beta deploy\n\nfreshly queried marker\n",
    );
    expect(
      searchVault(v.vaultPath, v.vaultPath, "queried").map((r) => r.file),
    ).toEqual(["projects/beta-deploy.md"]);
    expect(inspect(v).ftsRows).toBe(before.ftsRows);

    fs.rmSync(path.join(v.vaultPath, "notes/camel.md"));
    expect(
      searchVault(v.vaultPath, v.vaultPath, "helper").map((r) => r.file),
    ).toEqual([]);
    const after = inspect(v);
    expect(after.ftsRows).toBe(before.ftsRows - 1);
    expect(after.fileCount).toBe(before.fileCount - 1);
  });

  test("a write without note text drops the FTS claim instead of serving it", () => {
    const v = ftsVault();
    searchVault(v.vaultPath, v.vaultPath, "alpha");
    expect(inspect(v).tokenizer).toBe(FTS_TOKENIZER);

    // Simulate the metadata-only writer (legacy import, JSON snapshot): a
    // generation that takes a note's row without its text must stop claiming
    // a complete FTS index.
    const store = SqliteStore.open(v.vaultPath);
    if (store === null) throw new Error("store unavailable");
    store.saveDiff({
      upsert: [
        {
          file: "projects/gamma.md",
          basename: "gamma",
          mtime: Date.now(),
          size: 10,
          outgoingLinks: [],
        },
      ],
      remove: [],
      ignoreFingerprint: "fp",
    });
    store.close();
    const state = inspect(v);
    expect(state.tokenizer).toBe("");
    expect(state.ftsRows).toBeLessThan(state.fileCount);
  });

  test("without FTS5 the scan engine answers, with one warning", () => {
    setFts5AvailableForTests(false);
    const v = ftsVault();
    const stderr = captureStderr();
    let first: string[] = [];
    let second: string[] = [];
    try {
      first = searchVault(v.vaultPath, v.vaultPath, "documented").map(
        (r) => r.file,
      );
      second = searchVault(v.vaultPath, v.vaultPath, "documented").map(
        (r) => r.file,
      );
    } finally {
      stderr.restore();
    }
    expect(first).toContain("notes/camel.md");
    expect(second).toEqual(first);
    // Same results as the scan engine, and the warning names the floor once.
    expect(stderr.chunks).toHaveLength(1);
    expect(stderr.chunks[0]).toContain("no FTS5");
    expect(stderr.chunks[0]).toContain("22.16");
    // Nothing was built: no FTS table claim, no generation churn.
    expect(inspect(v).tokenizer).toBe("");
  });

  test("the async path builds in a child process and serves from it", async () => {
    const v = ftsVault();
    const results = await searchVaultAsync(
      v.vaultPath,
      v.vaultPath,
      "documented",
    );
    expect(results.map((r) => r.file)).toContain("notes/camel.md");
    const state = inspect(v);
    expect(state.tokenizer).toBe(FTS_TOKENIZER);
    expect(state.ftsRows).toBe(3);
    // The child cleaned up after itself: no .partial file survives.
    expect(generationFiles(v).some((f) => f.includes(".partial"))).toBe(false);
  }, 30_000);

  test("two cold starts publish one generation and both searches answer", async () => {
    const v = ftsVault();
    const [a, b] = await Promise.all([
      searchVaultAsync(v.vaultPath, v.vaultPath, "documented"),
      searchVaultAsync(v.vaultPath, v.vaultPath, "pipeline"),
    ]);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    const gen = currentGeneration(v.vaultPath);
    expect(gen).not.toBeNull();
    const state = inspect(v);
    expect(state.tokenizer).toBe(FTS_TOKENIZER);
    expect(state.ftsRows).toBe(3);
    // At most one extra generation survives (the one the loser created
    // before the winner published); every published file is complete.
    const dbs = generationFiles(v).filter((f) => f.endsWith(".db"));
    expect(dbs.length).toBeLessThanOrEqual(2);
    for (const db of dbs) {
      const sqlite = require("node:sqlite") as typeof import("node:sqlite");
      const raw = new sqlite.DatabaseSync(
        path.join(searchDir(v.vaultPath), db),
        { readOnly: true },
      );
      try {
        const version = raw.prepare("PRAGMA user_version").get() as {
          user_version: number;
        };
        expect(version.user_version).toBe(3);
      } finally {
        raw.close();
      }
    }
  }, 40_000);

  test("a kill -9 mid-build leaves the old generation published", async () => {
    const v = ftsVault();
    // A published generation first, so "old" exists.
    searchVault(v.vaultPath, v.vaultPath, "alpha");
    const before = inspect(v);
    expect(before.ftsRows).toBe(3);

    const entry = resolveBuildEntry();
    const child = spawn(
      process.execPath,
      [
        ...entry.loader,
        entry.file,
        "--config",
        v.vaultPath,
        "--vault",
        v.vaultPath,
      ],
      { stdio: "ignore" },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    child.kill("SIGKILL");
    await new Promise((resolve) => child.on("exit", resolve));

    // CURRENT still names a complete database, and a search works.
    const gen = currentGeneration(v.vaultPath);
    expect(gen).not.toBeNull();
    expect(gen).toBe(before.generation);
    const results = searchVault(v.vaultPath, v.vaultPath, "alpha");
    expect(results.length).toBeGreaterThan(0);
    // The next explicit build cleans the debris and publishes a complete one.
    expect(
      searchVault(v.vaultPath, v.vaultPath, "documented").length,
    ).toBeGreaterThan(0);
  }, 40_000);

  test("a search during a build waits for CURRENT, never a frozen loop", async () => {
    const v = ftsVault();
    const entry = resolveBuildEntry();
    const child = spawn(
      process.execPath,
      [
        ...entry.loader,
        entry.file,
        "--config",
        v.vaultPath,
        "--vault",
        v.vaultPath,
      ],
      { stdio: "ignore" },
    );
    // Let the child take the build lock before this process looks for it,
    // otherwise the search starts its own build (a valid outcome, but not
    // the one this test measures).
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Measure the longest synchronous block while the build runs: the child
    // must do the work, not this process.
    let maxBlockMs = 0;
    let last = Date.now();
    const ticker = setInterval(() => {
      const now = Date.now();
      maxBlockMs = Math.max(maxBlockMs, now - last);
      last = now;
    }, 10);
    let results: { file: string }[] = [];
    try {
      results = await searchVaultAsync(v.vaultPath, v.vaultPath, "documented");
    } finally {
      clearInterval(ticker);
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve(null);
        child.on("exit", resolve);
      });
    }
    expect(results.length).toBeGreaterThan(0);
    // 200 ms, not the gate's 50 ms: this asserts that the CHILD does the work
    // (an in-process build blocks for seconds), while a loaded CI host adds
    // scheduler jitter to a 10 ms sampling interval. The gate itself is
    // measured by scripts outside the suite.
    expect(maxBlockMs).toBeLessThan(200);
    expect(inspect(v).tokenizer).toBe(FTS_TOKENIZER);
  }, 40_000);

  test("a query FTS5 cannot express still answers from the scan engine", () => {
    const v = ftsVault();
    // Punctuation only: translateFtsQuery returns null, so the scan engine
    // answers (and finds nothing) instead of an error.
    expect(searchVault(v.vaultPath, v.vaultPath, "---")).toEqual([]);
    // The index is still built for the next query.
    expect(
      searchVault(v.vaultPath, v.vaultPath, "alpha").length,
    ).toBeGreaterThan(0);
    expect(inspect(v).tokenizer).toBe(FTS_TOKENIZER);
  });
});
