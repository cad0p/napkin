import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  SqliteOverviewStore,
  setOverviewBusyTimeoutForTests,
} from "../utils/overview-store.js";
import { loadSqlite } from "../utils/sqlite-loader.js";
import {
  createTempVault,
  dropOverviewStoreFiles,
  resetOverviewIndexForTests,
} from "../utils/test-helpers.js";
import { _lastOverviewSyncStats, getOverview } from "./overview.js";

/**
 * What a run does when the overview's database fails (#175): it repairs it,
 * or answers without it, and says so.
 */

type TempVault = { path: string; vaultPath: string; cleanup: () => void };
const vaults: TempVault[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  setOverviewBusyTimeoutForTests(5000);
  resetOverviewIndexForTests();
  for (const v of vaults.splice(0)) v.cleanup();
});

const NOTES = {
  "a/one.md": "# One\nshared words here",
  "a/two.md": "# Two\nzebrafish genome atlas",
  "b/three.md": "# Three\nkubernetes ingress routing",
};

function vault(): TempVault {
  const v = createTempVault(NOTES);
  vaults.push(v);
  return v;
}

const overview = (v: TempVault) => getOverview(v.vaultPath, v.vaultPath);

function cold(v: TempVault) {
  resetOverviewIndexForTests();
  dropOverviewStoreFiles(v.vaultPath);
  return overview(v);
}

function openDb(v: TempVault) {
  const sqlite = loadSqlite();
  if (sqlite === null) throw new Error("node:sqlite unavailable");
  return new sqlite.DatabaseSync(
    path.join(v.vaultPath, "cache", "overview-v3.db"),
    { timeout: 0 },
  );
}

function change(v: TempVault, sql: string): void {
  const db = openDb(v);
  db.exec(sql);
  db.close();
}

/** A term counted twice: what two processes adding one note left behind. */
const COUNTED_TWICE =
  "UPDATE ft SET w = w + 1 WHERE tid = (SELECT id FROM terms WHERE term = 'zebrafish')";

describe("the overview's database fails", () => {
  test("rows that contradict each other are built again, and it says so", () => {
    const v = vault();
    overview(v);
    change(v, COUNTED_TWICE);
    fs.rmSync(path.join(v.vaultPath, "a/two.md"));

    const { problem, ...repaired } = overview(v);
    expect(problem?.state).toBe("rebuilt");
    expect(problem?.reason).toMatch(/inconsistent/);

    // The rebuilt store is the one the next run updates, note by note.
    fs.writeFileSync(path.join(v.vaultPath, "b/four.md"), "# Four\npayroll");
    const next = overview(v);
    expect(next.problem).toBeUndefined();
    expect(_lastOverviewSyncStats()).toMatchObject({ whole: [], delta: ["b"] });
    expect(next).toEqual(cold(v));

    fs.rmSync(path.join(v.vaultPath, "b/four.md"));
    expect(repaired).toEqual(cold(v));
  });

  test("the problem is told once, not saved with the overview", () => {
    const v = vault();
    overview(v);
    change(v, COUNTED_TWICE);
    fs.rmSync(path.join(v.vaultPath, "a/two.md"));
    const { problem, ...repaired } = overview(v);
    expect(problem).toBeDefined();
    expect(overview(v)).toEqual(repaired);
  });

  test("a store of another format is built again without a problem", () => {
    const v = vault();
    const first = overview(v);
    change(v, "UPDATE meta SET v = 1 WHERE k = 'format'");
    fs.rmSync(path.join(v.vaultPath, "overview-cache.json"));
    expect(overview(v)).toEqual(first);
    expect(_lastOverviewSyncStats().whole).toEqual(["a", "b"]);
  });

  test("a store that can't be written still gives the overview", () => {
    const v = vault();
    const expected = cold(v);
    resetOverviewIndexForTests();
    fs.rmSync(path.join(v.vaultPath, "overview-cache.json"));
    const dir = path.join(v.vaultPath, "cache");
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, "a file where the directory should be");

    const { problem, ...built } = overview(v);
    expect(problem?.state).toBe("unsaved");
    expect(problem?.reason).toContain(dir);
    expect(built).toEqual(expected);
  });

  test("a note that can't be read is not the store's fault", () => {
    const v = vault();
    overview(v);
    const added = path.join(v.vaultPath, "a/gone.md");
    fs.writeFileSync(added, "# Gone\nsoon");
    const beginWrite = SqliteOverviewStore.prototype.beginWrite;
    vi.spyOn(SqliteOverviewStore.prototype, "beginWrite").mockImplementation(
      function (this: SqliteOverviewStore) {
        fs.rmSync(added, { force: true });
        return beginWrite.call(this);
      },
    );
    expect(() => overview(v)).toThrow(/ENOENT/);

    fs.writeFileSync(path.join(v.vaultPath, "b/four.md"), "# Four\npayroll");
    expect(overview(v).problem).toBeUndefined();
    expect(_lastOverviewSyncStats()).toMatchObject({ whole: [], delta: ["b"] });
  });
});

describe("another process holds the overview's database", () => {
  test("the last saved overview is given, marked outdated", () => {
    const v = vault();
    const first = overview(v);
    fs.writeFileSync(path.join(v.vaultPath, "b/four.md"), "# Four\npayroll");
    resetOverviewIndexForTests();
    setOverviewBusyTimeoutForTests(20);
    const holder = openDb(v);
    holder.exec("BEGIN IMMEDIATE");
    const { problem, ...saved } = overview(v);
    holder.exec("ROLLBACK");
    holder.close();
    expect(problem?.state).toBe("outdated");
    expect(saved).toEqual(first);

    const next = overview(v);
    expect(next.problem).toBeUndefined();
    expect(next).toEqual(cold(v));
  });

  test("with no saved overview, the run waits for the other process", async () => {
    const v = vault();
    const first = overview(v);
    resetOverviewIndexForTests();
    fs.rmSync(path.join(v.vaultPath, "overview-cache.json"));
    setOverviewBusyTimeoutForTests(200);
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("BEGIN IMMEDIATE");
         console.log("held");
         setTimeout(() => db.close(), 1000);`,
        path.join(v.vaultPath, "cache", "overview-v3.db"),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const exited = once(holder, "exit");
    await once(holder.stdout, "data");
    expect(overview(v)).toEqual(first);
    await exited;

    // The long wait was that run's alone.
    fs.writeFileSync(path.join(v.vaultPath, "b/four.md"), "# Four\npayroll");
    setOverviewBusyTimeoutForTests(20);
    const next = openDb(v);
    next.exec("BEGIN IMMEDIATE");
    const start = Date.now();
    expect(overview(v).problem?.state).toBe("outdated");
    expect(Date.now() - start).toBeLessThan(1000);
    next.exec("ROLLBACK");
    next.close();
  });

  test("nobody can write between this run's changes and its scoring", () => {
    const v = vault();
    const folderRows = SqliteOverviewStore.prototype.folderRows;
    let refused: unknown;
    vi.spyOn(SqliteOverviewStore.prototype, "folderRows").mockImplementation(
      function (this: SqliteOverviewStore) {
        try {
          change(v, "DELETE FROM folders");
        } catch (err) {
          refused = err;
        }
        return folderRows.call(this);
      },
    );
    expect(overview(v).overview.map((f) => f.path)).toEqual(["a", "b"]);
    expect(String(refused)).toMatch(/locked/);
  });
});

test("many updated notes: a large page cache, and past 15% a rebuild", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 700; i++) {
    files[`${i % 2 ? "a" : "b"}/n${i}.md`] = `# Note ${i}\nshared word${i}`;
  }
  const v = createTempVault(files);
  vaults.push(v);
  // Templates are not among the overview's notes, so not in the share either.
  fs.mkdirSync(path.join(v.vaultPath, "Templates"));
  for (let i = 0; i < 100; i++) {
    fs.writeFileSync(path.join(v.vaultPath, `Templates/t${i}.md`), "# T");
  }
  overview(v);
  const bulk = vi.spyOn(SqliteOverviewStore.prototype, "beginBulkWrite");
  const names = Object.keys(files);
  const edit = (count: number, word: string) => {
    for (const name of names.slice(0, count)) {
      fs.appendFileSync(path.join(v.vaultPath, name), ` ${word}`);
    }
    return overview(v);
  };

  edit(100, "first");
  expect(bulk).not.toHaveBeenCalled();
  expect(_lastOverviewSyncStats().whole).toEqual([]);

  // 14.4% of the notes
  edit(101, "second");
  expect(bulk).toHaveBeenCalledTimes(1);
  expect(_lastOverviewSyncStats().whole).toEqual([]);

  // 15.7%
  const rebuilt = edit(110, "third");
  expect(bulk).toHaveBeenCalledTimes(2);
  expect(_lastOverviewSyncStats()).toMatchObject({ delta: [] });
  expect([..._lastOverviewSyncStats().whole].sort()).toEqual(["a", "b"]);
  expect(rebuilt.problem).toBeUndefined();
  expect(rebuilt).toEqual(cold(v));
});

test("the JSON files of older versions are deleted once the store works", () => {
  const v = vault();
  const old = ["", ".123.abc.tmp"].map((suffix) =>
    path.join(v.vaultPath, `overview-folders-cache.json${suffix}`),
  );
  const left = () => old.filter((file) => fs.existsSync(file));
  for (const file of old) fs.writeFileSync(file, "{}");
  overview(v);
  expect(left()).toEqual([]);

  // A repaired store works too.
  for (const file of old) fs.writeFileSync(file, "{}");
  change(v, COUNTED_TWICE);
  fs.rmSync(path.join(v.vaultPath, "a/two.md"));
  expect(overview(v).problem?.state).toBe("rebuilt");
  expect(left()).toEqual([]);
});
