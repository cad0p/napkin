import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_CONFIG, saveConfig } from "../utils/config.js";
import {
  buildSearchGeneration,
  FTS_MAX_NOTE_BYTES,
  resolveBuildEntry,
  spawnFtsBuildDetached,
} from "../utils/fts-build.js";
import {
  acquireBuildLock,
  currentGeneration,
  FTS_TOKENIZER,
  readBuildLock,
  resetFts5DetectionForTests,
  resetWarningsForTests,
  resolveGenerationDb,
  searchDir,
  setBuildLockPublishedHookForTests,
  setFts5AvailableForTests,
} from "../utils/fts-index.js";
import { loadIgnorer } from "../utils/ignore.js";
import {
  acquireQueryStore,
  releaseQueryStore,
  resetIndexStoresForTests,
} from "../utils/index-store.js";
import { SqliteStore, setBusyTimeoutForTests } from "../utils/sqlite-store.js";
import { createTempVault } from "../utils/test-helpers.js";
import { resetSearchIndexForTests, searchVault } from "./search.js";
import {
  applyFtsDiffAsync,
  isBigDiff,
  searchVaultAsync,
  setFtsDiffChunkForTests,
} from "./search-async.js";

/**
 * The failure and multi-PROCESS cases of the FTS5 index (#142, review round
 * 1): a generation must survive contention (#149 F1), a build that lost its
 * lock or an empty walk must not publish over a good one (A1, F4), a killed
 * build must leave CURRENT alone (F7), and an oversized note must not decide
 * the child's memory (A4).
 *
 * Every test here that is ABOUT another process starts one.
 */

type TempVault = { path: string; vaultPath: string; cleanup: () => void };
const vaults: TempVault[] = [];

afterEach(() => {
  resetSearchIndexForTests();
  resetIndexStoresForTests();
  setBuildLockPublishedHookForTests(null);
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

function generationFiles(v: TempVault): string[] {
  try {
    return fs.readdirSync(searchDir(v.vaultPath));
  } catch {
    return [];
  }
}

function inspect(v: TempVault) {
  const store = SqliteStore.open(v.vaultPath);
  if (store === null) throw new Error("store unavailable");
  const state = store.inspectForTests();
  store.close();
  return state;
}

/** Poll until `check` returns a truthy value, or fail the test. */
async function waitFor<T>(
  check: () => T | false | null | undefined,
  timeoutMs = 10_000,
  what = "condition",
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= deadline)
      throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Wait for a child process to exit and return its code. */
function exitCode(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.on("exit", (code) => resolve(code));
  });
}

describe("contention and the store (#149 F1)", () => {
  test("a concurrent EXCLUSIVE writer never costs the generation", async () => {
    const v = vault();
    // A published generation with notes in it.
    searchVault(v.vaultPath, v.vaultPath, "documented");
    const gen = currentGeneration(v.vaultPath);
    expect(gen).not.toBeNull();
    const dbPath = resolveGenerationDb(v.vaultPath, gen as string);
    expect(dbPath).not.toBeNull();
    const before = inspect(v);
    expect(before.fileCount).toBe(3);

    // A REAL second process takes the database exclusively and holds it.
    const holder = spawn(
      process.execPath,
      [
        "-e",
        'const {DatabaseSync} = require("node:sqlite");' +
          "const db = new DatabaseSync(process.argv[1]);" +
          'db.exec("PRAGMA locking_mode = EXCLUSIVE");' +
          'db.exec("BEGIN EXCLUSIVE");' +
          'process.stdout.write("locked\\n");' +
          "setTimeout(() => { try { db.exec('COMMIT'); } catch {} db.close(); }, 2500);",
        dbPath as string,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise<void>((resolve) => {
      holder.stdout?.on("data", (chunk: Buffer) => {
        if (String(chunk).includes("locked")) resolve();
      });
    });

    // The in-process profile: busy_timeout = 0, so the open must fail FAST
    // instead of busy-waiting — and must not park what it could not open.
    setBusyTimeoutForTests(0);
    const contended = SqliteStore.open(v.vaultPath);
    expect(contended).toBeNull();
    expect(currentGeneration(v.vaultPath)).toBe(gen);
    const after = inspectAfterHold(gen as string);
    expect(after).toBe(true);

    await exitCode(holder);
    // Once the writer is gone the same generation opens, intact.
    const reopened = SqliteStore.open(v.vaultPath);
    expect(reopened).not.toBeNull();
    expect(reopened?.fileCount()).toBe(3);
    reopened?.close();

    /** The generation's files are all still there and none was parked. */
    function inspectAfterHold(expectedGen: string): boolean {
      const files = generationFiles(v);
      expect(files.some((f) => f.includes(".corrupt-"))).toBe(false);
      // The database itself is untouched. Its -wal/-shm are connection
      // state: a clean close removes them, so their absence is not a loss.
      expect(files).toContain(expectedGen + ".db");
      return true;
    }
  }, 40_000);
});

describe("publishing guards (#149)", () => {
  test("an empty walk never replaces a generation that holds notes (F4)", () => {
    const v = vault();
    searchVault(v.vaultPath, v.vaultPath, "documented");
    const before = currentGeneration(v.vaultPath);
    expect(before).not.toBeNull();
    // The vault empties between builds (a moved vault, a broken ignore rule).
    for (const file of Object.keys(NOTES)) {
      fs.rmSync(path.join(v.vaultPath, file), { force: true });
    }
    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    let error: unknown;
    try {
      buildSearchGeneration({
        configPath: v.vaultPath,
        vaultPath: v.vaultPath,
        isLockOwner: () => true,
      });
    } catch (caught) {
      error = caught;
    } finally {
      lock?.release();
    }
    expect(String(error)).toMatch(/empty index/);
    // Nothing was published and no .partial was left behind.
    expect(currentGeneration(v.vaultPath)).toBe(before);
    expect(generationFiles(v).some((f) => f.includes(".partial"))).toBe(false);
    // An empty vault with nothing published is still buildable (first run).
    const fresh = vault({});
    const lock2 = acquireBuildLock(fresh.vaultPath);
    expect(lock2).not.toBeNull();
    try {
      expect(
        buildSearchGeneration({
          configPath: fresh.vaultPath,
          vaultPath: fresh.vaultPath,
          isLockOwner: () => true,
        }).notes,
      ).toBe(0);
    } finally {
      lock2?.release();
    }
  }, 20_000);

  test("a build that lost its lock refuses to publish (A1)", () => {
    const v = vault();
    searchVault(v.vaultPath, v.vaultPath, "documented");
    const before = currentGeneration(v.vaultPath);
    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    let error: unknown;
    try {
      buildSearchGeneration({
        configPath: v.vaultPath,
        vaultPath: v.vaultPath,
        // The lock is gone: a takeover (or a human) owns it now.
        isLockOwner: () => false,
      });
    } catch (caught) {
      error = caught;
    } finally {
      lock?.release();
    }
    expect(String(error)).toMatch(/lost the build lock/);
    expect(currentGeneration(v.vaultPath)).toBe(before);
  }, 20_000);
});

describe("killed and concurrent builds in two processes (#149 F7)", () => {
  /** A vault of `count` notes, enough for several batches. */
  function manyNotes(count: number): Record<string, string> {
    const notes: Record<string, string> = {};
    // Big enough that the build lasts long enough for a second process to
    // reach the lock while the first holds it (a 30-note build takes 11 ms).
    const body = "searchable pipeline filler text ".repeat(40);
    for (let i = 0; i < count; i++) {
      notes["notes/n" + i + ".md"] =
        "# note " + i + "\n\nbody " + i + " " + body + "\n";
    }
    return notes;
  }

  test("kill -9 after a batch landed leaves CURRENT on the old generation", async () => {
    // A published generation first (the scan engine's metadata build).
    const scan = vault(manyNotes(3000));
    searchVault(scan.vaultPath, scan.vaultPath, "searchable");
    const before = currentGeneration(scan.vaultPath);
    expect(before).not.toBeNull();

    const entry = resolveBuildEntry();
    const child = spawn(
      process.execPath,
      [
        ...entry.loader,
        entry.file,
        "--config",
        scan.vaultPath,
        "--vault",
        scan.vaultPath,
        // One note per transaction, so a committed batch lands in ms.
        "--chunk",
        "1",
        // Report each committed batch: the kill must land BETWEEN batches,
        // not during module load (which is what the first version of this
        // test did, and it proved nothing) (#149 F7).
        "--progress",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    // Kill on the FIRST committed batch, not on wall-clock luck.
    const firstBatch = new Promise<void>((resolve, reject) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        output += String(chunk);
        if (output.includes('"progress"')) resolve();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        output += String(chunk);
      });
      child.on("exit", () => {
        if (!output.includes('"progress"')) {
          reject(new Error("the builder exited before a batch: " + output));
        }
      });
    });
    await firstBatch;
    child.kill("SIGKILL");
    const code = await exitCode(child);
    expect(code).not.toBe(0);

    // CURRENT still names the old, complete generation and it still serves.
    expect(currentGeneration(scan.vaultPath)).toBe(before);
    expect(SqliteStore.open(scan.vaultPath)?.fileCount()).toBe(3000);
    // The next build cleans the debris and publishes a complete generation.
    const lock = acquireBuildLock(scan.vaultPath);
    expect(lock).not.toBeNull();
    let result: { gen: string } | null = null;
    try {
      result = buildSearchGeneration({
        configPath: scan.vaultPath,
        vaultPath: scan.vaultPath,
        isLockOwner: () => true,
      });
    } finally {
      lock?.release();
    }
    expect(currentGeneration(scan.vaultPath)).toBe(result?.gen);
    expect(inspect(scan).ftsRows).toBe(3000);
  }, 60_000);

  test("the lock is visible with its owner, never as an empty file", () => {
    // The window this guards (#159): acquireBuildLock used to create the file
    // first and name its owner second, so a second cold start could read pid
    // 0 in between, call the LIVE lock stale, unlink it and dispossess the
    // builder — which then exited 1 with "lost the build lock" instead of 3.
    // The hook fires the instant the lock path is visible, which is exactly
    // what the other process can see at that moment.
    const v = ftsVault();
    const dir = searchDir(v.vaultPath);
    fs.mkdirSync(dir, { recursive: true });
    // Does this filesystem hardlink? Where it does not, the lock falls back
    // to create-then-write and the window this test guards cannot be closed.
    const probe = path.join(dir, "link-probe");
    fs.writeFileSync(probe, "{}");
    let links = true;
    try {
      fs.linkSync(probe, path.join(dir, "link-probe-2"));
    } catch {
      links = false;
    }
    fs.rmSync(probe, { force: true });
    fs.rmSync(path.join(dir, "link-probe-2"), { force: true });

    let seen: { pid: number; stale: boolean } | null | undefined;
    let how: "link" | "write" | null = null;
    let second: ReturnType<typeof acquireBuildLock> = null;
    setBuildLockPublishedHookForTests((_file, mechanism) => {
      // The acquisition below must not fire the hook again.
      setBuildLockPublishedHookForTests(null);
      how = mechanism;
      const info = readBuildLock(v.vaultPath);
      seen = info === null ? null : { pid: info.pid, stale: info.stale };
      // What the second cold start decides at this instant: the lock is
      // somebody else's, so it must be told to skip, never to take over.
      second = acquireBuildLock(v.vaultPath);
    });
    // A temp left by a killed writer is debris; a live writer's is not.
    fs.writeFileSync(path.join(dir, "build.lock.tmp-0-crashed"), "{}");
    const live = "build.lock.tmp-" + process.pid + "-live";
    fs.writeFileSync(path.join(dir, live), "{}");
    const lock = acquireBuildLock(v.vaultPath);
    setBuildLockPublishedHookForTests(null);

    expect(lock).not.toBeNull();
    // The window is closed by the hardlink where the filesystem has one.
    expect(how).toBe(links ? "link" : "write");
    expect(seen).toEqual({ pid: process.pid, stale: false });
    expect(second).toBeNull();
    lock?.release();
    // Released: no lock, no temp of ours, only the live writer's debris.
    expect(readBuildLock(v.vaultPath)).toBeNull();
    expect(fs.readdirSync(dir).sort()).toEqual([live]);
  });

  test("two cold starts in two processes publish one generation", async () => {
    // Big enough that the winner still holds the lock when the loser reaches
    // it; a 3-note build finishes before the second process has started.
    const v = ftsVault(manyNotes(3000));
    const entry = resolveBuildEntry();
    const start = () =>
      spawn(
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
    const a = start();
    const b = start();
    const codes = (await Promise.all([exitCode(a), exitCode(b)])).sort();
    // Exactly one built; the loser exits 3 instead of racing a second build.
    expect(codes).toEqual([0, 3]);
    const gen = currentGeneration(v.vaultPath);
    expect(gen).not.toBeNull();
    const state = inspect(v);
    expect(state.tokenizer).toBe(FTS_TOKENIZER);
    expect(state.ftsRows).toBe(3000);
    // No lock and no partial survive.
    expect(fs.existsSync(path.join(searchDir(v.vaultPath), "build.lock"))).toBe(
      false,
    );
    expect(generationFiles(v).some((f) => f.includes(".partial"))).toBe(false);
  }, 60_000);

  test("a detached build publishes and keeps the old generation meanwhile", async () => {
    const v = ftsVault();
    searchVault(v.vaultPath, v.vaultPath, "documented");
    const before = currentGeneration(v.vaultPath);
    expect(
      spawnFtsBuildDetached({
        configPath: v.vaultPath,
        vaultPath: v.vaultPath,
      }),
    ).toBe(true);
    // The old generation serves until the child swaps CURRENT.
    expect(
      searchVault(v.vaultPath, v.vaultPath, "documented").length,
    ).toBeGreaterThan(0);
    const after = await waitFor(
      () => {
        const gen = currentGeneration(v.vaultPath);
        return gen !== null && gen !== before ? gen : null;
      },
      20_000,
      "the detached build to publish",
    );
    expect(after).not.toBe(before);
    expect(inspect(v).ftsRows).toBe(3);
  }, 60_000);
});

describe("incremental apply (#149 F9)", () => {
  test("chunks the upserts and removes in one transaction", async () => {
    const notes: Record<string, string> = {};
    for (let i = 0; i < 12; i++) {
      notes["notes/n" + i + ".md"] = "# note " + i + "\n\noriginal text\n";
    }
    const v = ftsVault(notes);
    await searchVaultAsync(v.vaultPath, v.vaultPath, "original");
    expect(inspect(v).ftsRows).toBe(12);

    const store = acquireQueryStore(v.vaultPath);
    expect(store).not.toBeNull();
    const { ignorer, fingerprint } = loadIgnorer(v.vaultPath, v.vaultPath);
    expect(ignorer).not.toBeNull();

    const changed: string[] = [];
    for (let i = 0; i < 7; i++) {
      const file = "notes/n" + i + ".md";
      fs.writeFileSync(
        path.join(v.vaultPath, file),
        "# note " + i + "\n\nupdated marker\n",
      );
      changed.push(file);
    }
    const removed = ["notes/n10.md", "notes/n11.md"];
    for (const file of removed) {
      fs.rmSync(path.join(v.vaultPath, file), { force: true });
    }

    // Two and a bit chunks: 7 upserts at 3 per transaction.
    setFtsDiffChunkForTests(3);
    try {
      if (store === null) throw new Error("no store");
      await applyFtsDiffAsync(store, v.vaultPath, fingerprint, {
        toAdd: changed.map((file) => ({ file, mtime: 0, size: 0 })),
        toRemove: removed,
        unchanged: false,
      });
    } finally {
      setFtsDiffChunkForTests(0);
      if (store !== null) releaseQueryStore(store);
    }

    // Every chunk landed and the removals went in their own transaction:
    // one committed state, no note lost and none duplicated.
    const check = SqliteStore.open(v.vaultPath);
    expect(check).not.toBeNull();
    try {
      expect(check?.fileCount()).toBe(10);
      expect(check?.ftsDocCount()).toBe(10);
      const hits = (check?.ftsSearch('"updated"', null, 50) ?? [])
        .map((hit) => hit.file)
        .sort();
      expect(hits).toEqual([...changed].sort());
      // The changed notes no longer match their old text, and the deleted
      // ones are gone entirely: the untouched notes are all that is left.
      const original = (check?.ftsSearch('"original"', null, 50) ?? [])
        .map((hit) => hit.file)
        .sort();
      expect(original).toEqual(["notes/n7.md", "notes/n8.md", "notes/n9.md"]);
    } finally {
      check?.close();
    }
  }, 60_000);
});

describe("big-diff routing (#142)", () => {
  test("isBigDiff: over 1,000 notes or over 5% of the vault", () => {
    const diff = (add: number, remove = 0) => ({
      toAdd: Array.from({ length: add }, (_, i) => ({
        file: "f" + i + ".md",
        mtime: 0,
        size: 0,
      })),
      toRemove: Array.from({ length: remove }, (_, i) => "r" + i + ".md"),
      unchanged: false,
    });
    expect(isBigDiff(diff(0), 100_000)).toBe(false);
    expect(isBigDiff(diff(1_000), 100_000)).toBe(false);
    expect(isBigDiff(diff(1_001), 100_000)).toBe(true);
    expect(isBigDiff(diff(50), 1_000)).toBe(false);
    expect(isBigDiff(diff(51), 1_000)).toBe(true);
    expect(isBigDiff(diff(500, 600), 10_000)).toBe(true);
    // A vault of unknown size: only the absolute cap applies.
    expect(isBigDiff(diff(1_001), 0)).toBe(true);
  });
});

describe("oversized notes (#149 A4)", () => {
  test("a note past the cap is truncated, and still findable by its head", () => {
    const headword = "headwordalpha";
    const tailword = "tailwordomega";
    const filler = "filler ".repeat(Math.ceil((FTS_MAX_NOTE_BYTES + 1024) / 7));
    const big = "# Big note\n\n" + headword + " " + filler + " " + tailword;
    expect(big.length).toBeGreaterThan(FTS_MAX_NOTE_BYTES);
    const v = vault({ "notes/big.md": big, "notes/small.md": "# Small\n\n" });

    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    let result: ReturnType<typeof buildSearchGeneration> | null = null;
    try {
      result = buildSearchGeneration({
        configPath: v.vaultPath,
        vaultPath: v.vaultPath,
        isLockOwner: () => true,
      });
    } finally {
      lock?.release();
    }
    expect(result?.truncated).toBe(1);
    expect(result?.notes).toBe(2);

    const store = acquireQueryStore(v.vaultPath);
    expect(store).not.toBeNull();
    try {
      const head = store?.ftsSearch('"headwordalpha"', null, 5) ?? [];
      expect(head.map((h) => h.file)).toEqual(["notes/big.md"]);
      // Past the cap: not indexed, never read.
      const tail = store?.ftsSearch('"tailwordomega"', null, 5) ?? [];
      expect(tail).toEqual([]);
    } finally {
      if (store !== null) releaseQueryStore(store);
    }
  }, 40_000);

  test("links past the cap still reach the metadata (N4)", () => {
    // The cap bounds the INDEXED BODY. Links are metadata: a cold build and
    // the scan path must agree about a big note's outgoing links, or a
    // rebuild silently drops backlinks.
    const chunk = 1024 * 1024;
    // "[[straddle]]" starts 3 chars into the stream's first 1 MiB read, so it
    // is split across two chunks and must still be found once.
    const head = "# Big\n\n" + "x".repeat(chunk - 10);
    const big =
      head +
      "[[straddle]]" +
      "y".repeat(FTS_MAX_NOTE_BYTES) +
      "\n\n[[targetpastcap]]\n";
    expect(big.length).toBeGreaterThan(FTS_MAX_NOTE_BYTES);
    const v = vault({
      "notes/big.md": big,
      "notes/small.md": "# Small\n\n[[targetpastcap]]\n",
    });

    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    let result: ReturnType<typeof buildSearchGeneration> | null = null;
    try {
      result = buildSearchGeneration({
        configPath: v.vaultPath,
        vaultPath: v.vaultPath,
        isLockOwner: () => true,
      });
    } finally {
      lock?.release();
    }
    expect(result?.truncated).toBe(1);

    const store = acquireQueryStore(v.vaultPath);
    expect(store).not.toBeNull();
    try {
      // Both notes name the target past the cap; the split link is found once.
      const counts = store?.linkCountsForTests() ?? {};
      expect(counts.targetpastcap).toBe(2);
      expect(counts.straddle).toBe(1);
    } finally {
      if (store !== null) releaseQueryStore(store);
    }
  }, 40_000);
});

describe("napkin index build (#149 F7, F10)", () => {
  const main = path.join(process.cwd(), "src", "main.ts");
  // cwd stays the repo: the child needs tsx resolvable from it.
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", main, ...args], {
      encoding: "utf-8",
      timeout: 60_000,
    });

  test("publishes a generation, and refuses a directory that is not a vault", () => {
    const v = ftsVault();
    const ok = run(["index", "build", "--vault", v.vaultPath, "--json"]);
    expect(ok.status, ok.stderr).toBe(0);
    const parsed = JSON.parse(ok.stdout) as { built: boolean; notes: number };
    expect(parsed.built).toBe(true);
    expect(parsed.notes).toBe(3);
    expect(currentGeneration(v.vaultPath)).not.toBeNull();

    // A directory with no marker must NOT fall back to the default vault:
    // the build writes the vault's cache (#149 F10).
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-notavault-"));
    try {
      const bad = run(["index", "build", "--vault", outside, "--json"]);
      expect(bad.status).not.toBe(0);
      expect(String(bad.stderr) + String(bad.stdout)).toMatch(
        /No napkin vault/,
      );
      expect(fs.existsSync(path.join(outside, "cache"))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }, 90_000);
});
