import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  acquireBuildLock,
  BUILD_LOCK_FILE,
  BUILD_LOCK_MAX_AGE_MS,
  CORRUPT_TTL_MS,
  camelParts,
  cleanupGenerations,
  cleanupLegacyFiles,
  createLease,
  currentGeneration,
  FTS_TOKENIZER,
  firstHeading,
  ftsColumns,
  generationDbPath,
  hasFts5,
  LEGACY_TTL_MS,
  liveLeasePids,
  newGenerationId,
  PARTIAL_STALE_MS,
  processStartTime,
  publishGeneration,
  readBuildLock,
  releaseLease,
  removeStalePartials,
  resetFts5DetectionForTests,
  resetWarningsForTests,
  resolveGenerationDb,
  searchDir,
  setFts5AvailableForTests,
  splitFrontmatter,
  splitIdentifier,
  splitQueryGroups,
  translateFtsQuery,
  warnOnce,
} from "./fts-index.js";
import { createTempVault } from "./test-helpers.js";

const vaults: { cleanup: () => void }[] = [];

afterEach(() => {
  setFts5AvailableForTests(null);
  resetFts5DetectionForTests();
  resetWarningsForTests();
  for (const v of vaults.splice(0)) v.cleanup();
});

function vault(): { path: string; vaultPath: string } {
  const v = createTempVault();
  vaults.push(v);
  return v;
}

/** A pid that is certainly not running (the kernel's pid_max is far below). */
const DEAD_PID = 4_000_000;

describe("FTS5 capability", () => {
  test("detects FTS5 in this Node and honours the test seam", () => {
    expect(hasFts5()).toBe(true);
    setFts5AvailableForTests(false);
    expect(hasFts5()).toBe(false);
    setFts5AvailableForTests(true);
    expect(hasFts5()).toBe(true);
  });

  test("warns once per process", () => {
    const chunks: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(warnOnce("k", "first")).toBe(true);
      expect(warnOnce("k", "second")).toBe(false);
      expect(warnOnce("other", "third")).toBe(true);
    } finally {
      process.stderr.write = original;
    }
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toContain("first");
    expect(chunks[1]).toContain("third");
  });
});

describe("note to FTS columns", () => {
  test("splits frontmatter, body and the first H1", () => {
    const note = [
      "---",
      "tags: [project]",
      "status: wip",
      "---",
      "# Auth migration",
      "",
      "The body talks about tokens.",
    ].join("\n");
    const columns = ftsColumns(note, "projects/auth-guide.md");
    expect(columns.title).toBe("auth-guide Auth migration");
    expect(columns.path).toBe("projects");
    expect(columns.meta).toBe("tags: [project]\nstatus: wip");
    expect(columns.body.startsWith("# Auth migration")).toBe(true);
    expect(columns.body).not.toContain("tags:");
  });

  test("a note without frontmatter keeps everything in the body", () => {
    const { meta, body } = splitFrontmatter("# T\n\nbody");
    expect(meta).toBe("");
    expect(body).toBe("# T\n\nbody");
  });

  test("closing fence may be '...' and a missing fence is not frontmatter", () => {
    expect(splitFrontmatter("---\na: 1\n...\nbody").meta).toBe("a: 1");
    expect(splitFrontmatter("---\nno closing fence").meta).toBe("");
  });

  test("the first H1 wins, later headings do not", () => {
    expect(firstHeading("## h2\n# Real\n# Later")).toBe("Real");
    expect(firstHeading("no headings")).toBeNull();
  });

  test("parts splits camelCase identifiers and bounds the column", () => {
    const parts = camelParts("call searchVaultAsync then URLParser");
    expect(parts).toBe("search Vault Async URL Parser");
    // Only identifiers with an internal capital are copied.
    expect(camelParts("plain lowercase words")).toBe("");
    const started = Date.now();
    expect(
      camelParts("x".repeat(10) + "Y".repeat(200_000)).length,
    ).toBeLessThanOrEqual(64 * 1024 + 200);
    // The widening used to be O(n^2): this run took 73 s (#149 F2).
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a 1 MB single-case token stays linear (#149 F2)", () => {
    const blob = "Aa".repeat(500_000);
    const started = Date.now();
    const parts = camelParts(blob);
    const elapsed = Date.now() - started;
    expect(parts.length).toBeLessThanOrEqual(64 * 1024 + 200);
    // 105 s for a 200 KB blob before the fix; a bound that only catches
    // "minutes" would have passed that at 1 MB too.
    expect(elapsed).toBeLessThan(1_000);
  });

  test("splitIdentifier keeps acronyms and digits with their word", () => {
    expect(splitIdentifier("searchVaultAsync")).toEqual([
      "search",
      "Vault",
      "Async",
    ]);
    expect(splitIdentifier("URLParser")).toEqual(["URL", "Parser"]);
    expect(splitIdentifier("utf8Decode")).toEqual(["utf8", "Decode"]);
    expect(splitIdentifier("lowercase")).toEqual(["lowercase"]);
  });
});

describe("query translation", () => {
  test("groups become quoted phrases joined with OR", () => {
    expect(translateFtsQuery("pc-host guide")).toBe(
      '("pc host") OR ("guide"*)',
    );
  });

  test("the last token of the last group gets a prefix", () => {
    expect(translateFtsQuery("alpha roadmap")).toBe(
      '("alpha") OR ("roadmap"*)',
    );
    // Short tokens and numbers never do.
    expect(translateFtsQuery("foo 123")).toBe('("foo") OR ("123")');
  });

  test("a quoted span is ONE phrase group and gets no prefix (#149 F5)", () => {
    // ONE quoted string, not one per token: ("alpha" "roadmap") is FTS5's
    // implicit AND, which matches the words apart (#149 r2 N2).
    expect(translateFtsQuery('"alpha roadmap"')).toBe('("alpha roadmap")');
    expect(translateFtsQuery('"exact phrase" other')).toBe(
      '("exact phrase") OR ("other"*)',
    );
    // An unbalanced quote takes the rest of the query as one phrase.
    expect(translateFtsQuery('"alpha roadmap')).toBe('("alpha roadmap")');
  });

  test("a pasted document is bounded in tokens, not just in groups (N3)", () => {
    const words = Array.from({ length: 20_000 }, (_, i) => "w" + i);
    const match = translateFtsQuery('"' + words.join(" ") + '"');
    expect(match).not.toBeNull();
    // The 20 000-word span used to become an 80 KB MATCH (~1 s in SQLite).
    expect((match as string).length).toBeLessThan(1024);
    expect((match as string).match(/\bw\d+\b/g)?.length).toBe(32);
    // The same cap applies across groups: 32 groups of one token is the whole
    // budget, so a quoted span before them gets nothing left to spend.
    const mixed = translateFtsQuery(
      '"' +
        words.slice(0, 40).join(" ") +
        '" ' +
        words.slice(100, 140).join(" "),
    );
    expect((mixed as string).match(/\bw\d+\b/g)?.length).toBe(32);
  });

  test("no token means no query", () => {
    expect(translateFtsQuery("   ")).toBeNull();
    expect(translateFtsQuery("--- !!! ***")).toBeNull();
  });

  test("an operator-looking query cannot inject FTS5 syntax", () => {
    const match = translateFtsQuery('alpha" OR body:x NEAR/2 "beta');
    expect(match).not.toBeNull();
    // Every token is quoted, and the only operator is the OR we added.
    expect(match as string).not.toMatch(/[A-Z]:[a-z]/);
    expect((match as string).split(" OR ").length).toBe(5);
    expect(match as string).toContain('"alpha"');
    expect(match as string).toContain('"body x"');
    expect(match as string).toContain('"NEAR 2"');
    expect(match as string).toContain('"beta"');
    // The quoted span stayed ONE phrase: the group splitter respects quotes.
    expect(splitQueryGroups('a "b c" d')).toEqual([
      { text: "a", quoted: false },
      { text: "b c", quoted: true },
      { text: "d", quoted: false },
    ]);
  });
});

describe("generations", () => {
  test("nothing is published before the first publish", () => {
    const v = vault();
    expect(currentGeneration(v.vaultPath)).toBeNull();
  });

  test("a published generation is readable through CURRENT and validated", () => {
    const v = vault();
    fs.mkdirSync(searchDir(v.vaultPath), { recursive: true });
    const gen = newGenerationId();
    fs.writeFileSync(generationDbPath(v.vaultPath, gen), "db");
    publishGeneration(v.vaultPath, gen, { cleanup: false });
    expect(currentGeneration(v.vaultPath)).toBe(gen);
    expect(
      fs.readFileSync(path.join(searchDir(v.vaultPath), "CURRENT"), "utf-8"),
    ).toBe(gen + "\n");

    // A CURRENT that points outside the directory is refused.
    fs.writeFileSync(path.join(searchDir(v.vaultPath), "CURRENT"), "../evil\n");
    expect(currentGeneration(v.vaultPath)).toBeNull();
    // So is one whose database is gone.
    fs.writeFileSync(path.join(searchDir(v.vaultPath), "CURRENT"), "absent\n");
    expect(currentGeneration(v.vaultPath)).toBeNull();
  });

  test("generation ids are unique", () => {
    const a = newGenerationId(1_000);
    const b = newGenerationId(1_000);
    expect(a).not.toBe(b);
    expect(a.startsWith("rs-")).toBe(true);
  });

  test("publishing with cleanup deletes index-v1.db and old index-v2.db", () => {
    const v = vault();
    const cache = path.join(v.vaultPath, "cache");
    fs.mkdirSync(cache, { recursive: true });
    const v1 = path.join(cache, "index-v1.db");
    const v2 = path.join(cache, "index-v2.db");
    fs.writeFileSync(v1, "old");
    fs.writeFileSync(v2, "old");
    const old = new Date(Date.now() - LEGACY_TTL_MS - 60_000);
    fs.utimesSync(v2, old, old);
    fs.mkdirSync(searchDir(v.vaultPath), { recursive: true });
    const gen = newGenerationId();
    fs.writeFileSync(generationDbPath(v.vaultPath, gen), "db");
    publishGeneration(v.vaultPath, gen);
    expect(fs.existsSync(v1)).toBe(false);
    expect(fs.existsSync(v2)).toBe(false);
  });

  test("a fresh index-v2.db survives: an older napkin may still use it", () => {
    const v = vault();
    const cache = path.join(v.vaultPath, "cache");
    fs.mkdirSync(cache, { recursive: true });
    const v2 = path.join(cache, "index-v2.db");
    fs.writeFileSync(v2, "in use");
    cleanupLegacyFiles(v.vaultPath);
    expect(fs.existsSync(v2)).toBe(true);
  });
});

describe("build lock", () => {
  test("O_EXCL: a second acquire sees the live lock", () => {
    const v = vault();
    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    expect(acquireBuildLock(v.vaultPath)).toBeNull();
    const info = readBuildLock(v.vaultPath);
    expect(info?.pid).toBe(process.pid);
    expect(info?.stale).toBe(false);
    lock?.release();
    expect(acquireBuildLock(v.vaultPath)).not.toBeNull();
  });

  test("a lock whose pid is dead is stale and taken over", () => {
    const v = vault();
    fs.mkdirSync(searchDir(v.vaultPath), { recursive: true });
    const file = path.join(searchDir(v.vaultPath), BUILD_LOCK_FILE);
    fs.writeFileSync(
      file,
      JSON.stringify({ pid: DEAD_PID, startedAt: Date.now() }),
    );
    expect(readBuildLock(v.vaultPath)?.stale).toBe(true);
    const lock = acquireBuildLock(v.vaultPath);
    expect(lock?.pid).toBe(process.pid);
    lock?.release();
  });

  test("a LIVE owner is never stale, however old the heartbeat (#149 A1)", () => {
    // The build is one synchronous stage, so its heartbeat timer cannot fire
    // inside it: an age rule declared a healthy 40 s build (an E-core) stale,
    // took the lock over and deleted the live builder's .partial.
    const v = vault();
    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    const file = path.join(searchDir(v.vaultPath), BUILD_LOCK_FILE);
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(file, old, old);
    const info = readBuildLock(v.vaultPath);
    expect(info?.ageMs).toBeGreaterThan(30_000);
    expect(info?.stale).toBe(false);
    // A second build refuses instead of taking over.
    expect(acquireBuildLock(v.vaultPath)).toBeNull();
    lock?.release();
  });

  // Linux-only by design (#149 r2 N5): the start time comes from /proc, and
  // the macOS equivalent is a spawn, which this read path cannot pay for. On
  // other platforms the age backstop below is what un-wedges the vault.
  test.skipIf(process.platform !== "linux")(
    "a reused pid does not keep a dead builder's lock alive (N1)",
    () => {
      const v = vault();
      fs.mkdirSync(searchDir(v.vaultPath), { recursive: true });
      const file = path.join(searchDir(v.vaultPath), BUILD_LOCK_FILE);
      const current = processStartTime(process.pid);
      expect(current).not.toBeNull();
      // Our own pid — alive — but a start time that is not this process's: the
      // pid was reused, so the builder that wrote this lock is gone.
      fs.writeFileSync(
        file,
        JSON.stringify({
          pid: process.pid,
          startedAt: Date.now(),
          startTime: "1",
        }),
      );
      expect(readBuildLock(v.vaultPath)?.stale).toBe(true);
      const lock = acquireBuildLock(v.vaultPath);
      expect(lock?.pid).toBe(process.pid);
      expect(lock?.startTime).toBe(current);
      lock?.release();
    },
  );

  test("a lock with no heartbeat for hours is stale even with a live pid (N1)", () => {
    const v = vault();
    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    const file = path.join(searchDir(v.vaultPath), BUILD_LOCK_FILE);
    // A crashed builder whose pid (or a reboot's) is still alive: nothing
    // touched the lock for hours, so it is debris, not a build.
    const old = new Date(Date.now() - BUILD_LOCK_MAX_AGE_MS - 60_000);
    fs.utimesSync(file, old, old);
    expect(readBuildLock(v.vaultPath)?.stale).toBe(true);
    // A second build takes it over instead of refusing forever.
    const taken = acquireBuildLock(v.vaultPath);
    expect(taken?.pid).toBe(process.pid);
    taken?.release();
  });

  test("a young .partial survives a start; an abandoned one does not (#149 A1)", () => {
    const v = vault();
    const dir = searchDir(v.vaultPath);
    fs.mkdirSync(dir, { recursive: true });
    const young = path.join(dir, "a.db.partial");
    const old = path.join(dir, "b.db.partial");
    fs.writeFileSync(young, "x");
    fs.writeFileSync(old, "x");
    const past = new Date(Date.now() - PARTIAL_STALE_MS - 60_000);
    fs.utimesSync(old, past, past);
    removeStalePartials(v.vaultPath);
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
  });

  test("an unparseable lock file does not block the vault forever", () => {
    const v = vault();
    fs.mkdirSync(searchDir(v.vaultPath), { recursive: true });
    fs.writeFileSync(path.join(searchDir(v.vaultPath), BUILD_LOCK_FILE), "{");
    expect(readBuildLock(v.vaultPath)?.stale).toBe(true);
    expect(acquireBuildLock(v.vaultPath)).not.toBeNull();
  });
});

describe("leases", () => {
  test("a lease names this process; a dead pid's lease is reaped", () => {
    const v = vault();
    const gen = "gen-1";
    fs.mkdirSync(searchDir(v.vaultPath), { recursive: true });
    createLease(v.vaultPath, gen);
    expect(
      fs.existsSync(
        path.join(searchDir(v.vaultPath), "leases", gen + "." + process.pid),
      ),
    ).toBe(true);
    // Another live pid is reported; ours is not.
    createLease(v.vaultPath, gen);
    expect(liveLeasePids(v.vaultPath, gen)).toEqual([]);
    releaseLease(v.vaultPath, gen);
    expect(
      fs.existsSync(
        path.join(searchDir(v.vaultPath), "leases", gen + "." + process.pid),
      ),
    ).toBe(false);
  });

  test("a different live pid keeps a lease alive", () => {
    const v = vault();
    const gen = "gen-2";
    const leases = path.join(searchDir(v.vaultPath), "leases");
    fs.mkdirSync(leases, { recursive: true });
    fs.writeFileSync(path.join(leases, gen + "." + process.ppid), "x");
    expect(liveLeasePids(v.vaultPath, gen)).toEqual([process.ppid]);
    // A dead pid's lease is cleaned up instead.
    fs.writeFileSync(path.join(leases, gen + "." + DEAD_PID), "x");
    expect(liveLeasePids(v.vaultPath, gen)).toEqual([process.ppid]);
    expect(fs.existsSync(path.join(leases, gen + "." + DEAD_PID))).toBe(false);
  });
});

describe("generation safety (#149)", () => {
  test("a leased generation keeps its WAL and SHM (A2)", () => {
    const v = vault();
    const dir = searchDir(v.vaultPath);
    fs.mkdirSync(dir, { recursive: true });
    const leased = "gA";
    const other = "gB";
    for (const gen of [leased, other]) {
      for (const suffix of [".db", ".db-wal", ".db-shm"]) {
        fs.writeFileSync(path.join(dir, gen + suffix), "x");
      }
    }
    const old = new Date(Date.now() - 10 * 60 * 1000);
    for (const name of fs.readdirSync(dir)) {
      fs.utimesSync(path.join(dir, name), old, old);
    }
    // Another LIVE process (the test runner's parent, a real second pid)
    // holds gA — through a lease, exactly as a reader would.
    fs.mkdirSync(path.join(dir, "leases"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "leases", leased + "." + process.ppid),
      process.ppid + " " + Date.now(),
    );
    const removed = cleanupGenerations(v.vaultPath, "keep", Date.now());
    // The leased generation keeps every file; the unleased one goes.
    expect(fs.existsSync(path.join(dir, leased + ".db"))).toBe(true);
    expect(fs.existsSync(path.join(dir, leased + ".db-wal"))).toBe(true);
    expect(fs.existsSync(path.join(dir, leased + ".db-shm"))).toBe(true);
    expect(removed).toContain("gB.db");
    expect(removed).toContain("gB.db-wal");
  });

  // Linux-only, same reason as the build-lock test above: /proc is the only
  // start-time source, and a spawn on this path is not acceptable.
  test.skipIf(process.platform !== "linux")(
    "a reused pid does not keep a dead process's lease alive (A6)",
    () => {
      const v = vault();
      const gen = "gen-reuse";
      const leases = path.join(searchDir(v.vaultPath), "leases");
      fs.mkdirSync(leases, { recursive: true });
      // Our own pid, but a start time that is not this process's.
      fs.writeFileSync(
        path.join(leases, gen + "." + process.pid),
        process.pid + " 1 999999999",
      );
      expect(liveLeasePids(v.vaultPath, gen)).toEqual([]);
      expect(fs.existsSync(path.join(leases, gen + "." + process.pid))).toBe(
        false,
      );
    },
  );

  test("a symlinked generation database is refused (A3)", () => {
    const v = vault();
    const dir = searchDir(v.vaultPath);
    fs.mkdirSync(dir, { recursive: true });
    const outside = path.join(v.path, "outside.db");
    fs.writeFileSync(outside, "not ours");
    const gen = newGenerationId();
    fs.symlinkSync(outside, path.join(dir, gen + ".db"));
    expect(resolveGenerationDb(v.vaultPath, gen)).toBeNull();
    // CURRENT refuses to resolve through it, so nothing opens it.
    fs.writeFileSync(path.join(dir, "CURRENT"), gen + "\n");
    expect(currentGeneration(v.vaultPath)).toBeNull();
  });

  test("parked corrupt databases are collected after a day (F8)", () => {
    const v = vault();
    const dir = searchDir(v.vaultPath);
    fs.mkdirSync(dir, { recursive: true });
    const fresh = path.join(dir, "g.db.corrupt-1");
    const old = path.join(dir, "g.db.corrupt-2");
    fs.writeFileSync(fresh, "x");
    fs.writeFileSync(old, "x");
    const past = new Date(Date.now() - CORRUPT_TTL_MS - 60_000);
    fs.utimesSync(old, past, past);
    cleanupGenerations(v.vaultPath, "current", Date.now());
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
  });
});

describe("schema constants", () => {
  test("the tokenizer is the one the design measured", () => {
    expect(FTS_TOKENIZER).toBe("porter unicode61 remove_diacritics 2");
  });
});
