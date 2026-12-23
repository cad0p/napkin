import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DEFAULT_CONFIG, saveConfig } from "../utils/config.js";
import * as ftsBuild from "../utils/fts-build.js";
import {
  currentGeneration,
  FTS_TOKENIZER,
  readBuildLock,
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
 * Wrap the build's synchronous entry points (#155).
 *
 * Where a build ran — the host's loop or a child process — is a call-site
 * property, so the test asserts it instead of timing it. The wrappers call the
 * real functions: a test that legitimately builds inline (the sync engine
 * tests below) behaves exactly as before, and only the calls are counted.
 */
vi.mock("../utils/fts-build.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/fts-build.js")>();
  return {
    ...actual,
    buildSearchGeneration: vi.fn(actual.buildSearchGeneration),
    runBuildFromArgv: vi.fn(actual.runBuildFromArgv),
    spawnFtsBuildSync: vi.fn(actual.spawnFtsBuildSync),
  };
});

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

/**
 * How long the parent's loop may be frozen before this test calls it frozen.
 *
 * A gross backstop, never a budget (#155). What the test proves about
 * delegation is structural: it asserts the parent ran none of the build's
 * synchronous entry points while a builder child held the lock. A wall clock
 * cannot carry that claim. An in-process build of this fixture takes
 * milliseconds (7 ms for its 3 notes, 26 ms for 600, measured 2026-12-08 on
 * the owner's laptop), so any bound a shared runner's jitter cannot reach is
 * also a bound an in-process build cannot reach — and the 200 ms bound this
 * replaces was exactly that: it fired on 214 ms of scheduler jitter (PR #153,
 * a rerun passed) and left a real in-process build of the fixture invisible.
 *
 * What is left for the clock is the property a real vault makes visible: a
 * parent that froze for the length of a build sits here for seconds. 2 s is
 * ~10x the 214 ms that broke CI: that is a deliberate trade — the delegation
 * half above is strictly stronger than the old 200 ms bound, the freeze half
 * is 10x looser.
 */
const LOOP_FREEZE_BACKSTOP_MS = 2_000;

/** A builder child, as the test drives it. */
interface BuilderChild {
  child: ReturnType<typeof spawn>;
  /** The child's own report, parsed from its last stdout line after it exits. */
  report: Promise<{ gen?: string; notes?: number; skipped?: boolean }>;
  exit: Promise<number | null>;
  /** Everything the child wrote to stderr, for a failure message. */
  stderr: () => string;
}

/**
 * Spawn the builder the product spawns — same entry, same argv shape — and
 * parse the report it prints: the generation it published and the notes it
 * wrote.
 */
function spawnBuilder(v: TempVault): BuilderChild {
  const entry = ftsBuild.resolveBuildEntry();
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
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf-8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });
  const exit = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code));
  });
  const report = exit.then(() => {
    const last = stdout.trim().split("\n").filter(Boolean).pop();
    if (last === undefined) return {};
    try {
      return JSON.parse(last) as {
        gen?: string;
        notes?: number;
        skipped?: boolean;
      };
    } catch {
      // Not the build's JSON: the exit code and stderr say what happened.
      return {};
    }
  });
  return { child, report, exit, stderr: () => stderr };
}

/**
 * The pid that created a generation, read from its id.
 *
 * A generation id is `<time36>-<pid>-<n>` (newGenerationId): sortable by age,
 * unique per process and call. The pid is what this test needs — whether the
 * published generation was built HERE or in a child process.
 */
function generationOwner(gen: string | null): number | null {
  const match = gen === null ? null : /^[0-9a-z]+-(\d+)-[0-9a-z]+$/.exec(gen);
  return match === null ? null : Number(match[1]);
}

/**
 * Wait until `pid` holds the vault's build lock.
 *
 * The child takes the lock before it walks the vault and releases it when the
 * build is over, so this is the deterministic "a build is in flight" gate a
 * fixed sleep cannot be: on a fast host the sleep outlived the whole build
 * (the child had published and exited before the search ran, so the test
 * asserted nothing about waiting), and on a loaded one it is a guess.
 */
async function waitForBuildLock(
  v: TempVault,
  pid: number | undefined,
): Promise<void> {
  if (pid === undefined) throw new Error("the builder child did not start");
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const lock = readBuildLock(v.vaultPath);
    if (lock !== null && lock.pid === pid) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the builder child never took the build lock");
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

  test("a config with no engine key searches the FTS5 index", () => {
    // The flip (#96 step 3). A vault written before it has a config.json with
    // no `engine` key — every vault on disk today — and that shape now
    // answers from the index instead of reading every note per query.
    const v = createTempVault(NOTES, { engine: "default" });
    vaults.push(v);
    const results = searchVault(v.vaultPath, v.vaultPath, "documented");
    expect(results.map((r) => r.file)).toContain("notes/camel.md");
    const state = inspect(v);
    expect(state.tokenizer).toBe(FTS_TOKENIZER);
    expect(state.ftsRows).toBe(state.fileCount);
  });

  test("a vault that asks for scan keeps the scan engine", () => {
    // "scan" is the escape hatch after the flip, not the default: it still
    // answers, and it still builds no FTS5 columns.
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

  test("the async search (a long-lived host) defaults to the index too", async () => {
    // pi-napkin's kb_search calls searchPaginatedAsync, so the flip has to
    // reach the async engine's own branch, not only the sync one above.
    const v = createTempVault(NOTES, { engine: "default" });
    vaults.push(v);
    const results = await searchVaultAsync(
      v.vaultPath,
      v.vaultPath,
      "documented",
    );
    expect(results.map((r) => r.file)).toContain("notes/camel.md");
    const state = inspect(v);
    expect(state.tokenizer).toBe(FTS_TOKENIZER);
    expect(state.ftsRows).toBe(state.fileCount);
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

    const entry = ftsBuild.resolveBuildEntry();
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
    const build = spawnBuilder(v);
    try {
      // Gate on the build lock, not on a sleep: the child owns the lock for
      // the whole build, so the search starts while a build is provably in
      // flight. What the search then does is not pinned: it may wait for this
      // child, find it already published, or (its own cold store being
      // unusable) spawn a builder of its own — a child in every shape, which
      // is what the assertions below hold to.
      await waitForBuildLock(v, build.child.pid);

      // THE REAL CHECK: this process runs none of the build's synchronous
      // entry points — not the builder itself, not the argv entry the child
      // uses, not the blocking spawn — so the work is the child's.
      const inProcess = vi.mocked(ftsBuild.buildSearchGeneration);
      const fromArgv = vi.mocked(ftsBuild.runBuildFromArgv);
      const blocking = vi.mocked(ftsBuild.spawnFtsBuildSync);
      inProcess.mockClear();
      fromArgv.mockClear();
      blocking.mockClear();
      // Sampled every 10 ms, only for the backstop below: a gap this size is
      // a frozen loop, never scheduler noise (see LOOP_FREEZE_BACKSTOP_MS).
      let maxGapMs = 0;
      let lastTick = Date.now();
      const ticker = setInterval(() => {
        const now = Date.now();
        maxGapMs = Math.max(maxGapMs, now - lastTick);
        lastTick = now;
      }, 10);
      let results: { file: string }[] = [];
      try {
        results = await searchVaultAsync(
          v.vaultPath,
          v.vaultPath,
          "documented",
        );
      } finally {
        clearInterval(ticker);
      }
      const built = await build.report;
      expect(build.child.exitCode, build.stderr()).toBe(0);

      expect(results.map((r) => r.file)).toContain("notes/camel.md");
      // The CHILD built the index this search answered from: the fixture's
      // three notes are the ones it reports, and this process never entered
      // the build.
      expect(built.notes).toBe(3);
      expect(inProcess).not.toHaveBeenCalled();
      expect(fromArgv).not.toHaveBeenCalled();
      expect(blocking).not.toHaveBeenCalled();
      const state = inspect(v);
      expect(state.tokenizer).toBe(FTS_TOKENIZER);
      expect(state.ftsRows).toBe(3);
      // End to end: the generation CURRENT names was created by another
      // process. A generation id is `<time36>-<pid>-<n>` (newGenerationId),
      // so this fails if the host ever publishes a build of its own, even
      // through an entry point the wrappers above do not know about.
      const owner = generationOwner(state.generation);
      expect(owner).toBeTypeOf("number");
      expect(owner).not.toBe(process.pid);
      // A gross backstop, not a budget: see LOOP_FREEZE_BACKSTOP_MS.
      expect(maxGapMs).toBeLessThan(LOOP_FREEZE_BACKSTOP_MS);
    } finally {
      if (build.child.exitCode === null) build.child.kill("SIGKILL");
      await build.exit;
    }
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
