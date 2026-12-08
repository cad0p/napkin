import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  acquireBuildLock,
  BUILD_LOCK_FILE,
  camelParts,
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
  publishGeneration,
  readBuildLock,
  releaseLease,
  resetFts5DetectionForTests,
  resetWarningsForTests,
  searchDir,
  setFts5AvailableForTests,
  splitFrontmatter,
  splitIdentifier,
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
    expect(
      camelParts("x".repeat(10) + "Y".repeat(200_000)).length,
    ).toBeLessThanOrEqual(64 * 1024 + 200);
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
      '("pc" "host") OR ("guide"*)',
    );
  });

  test("the last token of the last group gets a prefix", () => {
    expect(translateFtsQuery("alpha roadmap")).toBe(
      '("alpha") OR ("roadmap"*)',
    );
    // Short tokens and numbers never do.
    expect(translateFtsQuery("foo 123")).toBe('("foo") OR ("123")');
  });

  test("a quoted group is a phrase and gets no prefix", () => {
    expect(translateFtsQuery('"alpha roadmap"')).toBe(
      '("alpha") OR ("roadmap")',
    );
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
    expect(match as string).toContain('"body" "x"');
    expect(match as string).toContain('"NEAR" "2"');
    expect(match as string).toContain('"beta"');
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

  test("a lock without a heartbeat for 30 s is stale even if the pid lives", () => {
    const v = vault();
    fs.mkdirSync(searchDir(v.vaultPath), { recursive: true });
    const file = path.join(searchDir(v.vaultPath), BUILD_LOCK_FILE);
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: 1 }));
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(file, old, old);
    expect(readBuildLock(v.vaultPath)?.stale).toBe(true);
    const lock = acquireBuildLock(v.vaultPath);
    expect(lock).not.toBeNull();
    lock?.release();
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

describe("schema constants", () => {
  test("the tokenizer is the one the design measured", () => {
    expect(FTS_TOKENIZER).toBe("porter unicode61 remove_diacritics 2");
  });
});
