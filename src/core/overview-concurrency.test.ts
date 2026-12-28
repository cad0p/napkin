import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SqliteOverviewStore } from "../utils/overview-store.js";
import { loadSqlite } from "../utils/sqlite-loader.js";
import {
  createTempVault,
  dropOverviewStoreFiles,
  resetOverviewIndexForTests,
} from "../utils/test-helpers.js";
import { getOverview } from "./overview.js";

/**
 * Two processes building the overview of one vault. Every pi session forks
 * its own build, so two of them seeing the same new note is the normal case.
 */

type TempVault = { path: string; vaultPath: string; cleanup: () => void };
const vaults: TempVault[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  resetOverviewIndexForTests();
  for (const v of vaults.splice(0)) v.cleanup();
});

function vault(files: Record<string, string>): TempVault {
  const v = createTempVault(files);
  vaults.push(v);
  return v;
}

const overview = (v: TempVault) => getOverview(v.vaultPath, v.vaultPath);

/** A whole overview in a process of its own. */
function overviewInAnotherProcess(v: TempVault): void {
  const entry = pathToFileURL(path.join(import.meta.dirname, "overview.ts"));
  execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { getOverview } from ${JSON.stringify(entry.href)};
       getOverview(process.argv[1], process.argv[1]);`,
      v.vaultPath,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
}

/** Let another process finish its build just before this one's write lock. */
function raceNextWrite(v: TempVault): { ran: () => boolean } {
  let ran = false;
  const beginWrite = SqliteOverviewStore.prototype.beginWrite;
  vi.spyOn(SqliteOverviewStore.prototype, "beginWrite").mockImplementation(
    function (this: SqliteOverviewStore) {
      if (!ran) {
        ran = true;
        overviewInAnotherProcess(v);
      }
      return beginWrite.call(this);
    },
  );
  return { ran: () => ran };
}

/** Every folder term with its counts, by text: ids differ between builds. */
function termRows(v: TempVault): string[] {
  const sqlite = loadSqlite();
  if (sqlite === null) throw new Error("node:sqlite unavailable");
  const db = new sqlite.DatabaseSync(
    path.join(v.vaultPath, "cache", "overview-v3.db"),
    { readOnly: true },
  );
  try {
    const rows = db
      .prepare(
        "SELECT fdir.path, terms.term, ft.w, ft.lc FROM ft JOIN fdir USING(fid) JOIN terms ON terms.id = ft.tid ORDER BY 1, 2",
      )
      .all() as { path: string; term: string; w: number; lc: number }[];
    return rows.map((r) => `${r.path} ${r.term} ${r.w} ${r.lc}`);
  } finally {
    db.close();
  }
}

function rebuiltTermRows(v: TempVault): string[] {
  resetOverviewIndexForTests();
  dropOverviewStoreFiles(v.vaultPath);
  overview(v);
  return termRows(v);
}

describe("two processes building one vault's overview", () => {
  test("a note both of them see as new is counted once", () => {
    const v = vault({
      "a/one.md": "# One\nshared words here",
      "a/two.md": "# Two\nshared words there",
    });
    overview(v);
    const added = path.join(v.vaultPath, "a/three.md");
    fs.writeFileSync(added, "# Zebrafish\nzebrafish genome atlas");
    const race = raceNextWrite(v);
    overview(v);
    expect(race.ran()).toBe(true);
    expect(termRows(v)).toEqual(rebuiltTermRows(v));
  });

  test("a note both of them see as deleted is taken out once", () => {
    const v = vault({
      "a/one.md": "# One\nshared words here",
      "a/two.md": "# Two\nshared words there",
      "a/three.md": "# Three\nshared zebrafish",
    });
    overview(v);
    fs.rmSync(path.join(v.vaultPath, "a/three.md"));
    const race = raceNextWrite(v);
    overview(v);
    expect(race.ran()).toBe(true);
    expect(termRows(v)).toEqual(rebuiltTermRows(v));
  });

  test("the note can still be edited afterwards", () => {
    const v = vault({ "a/one.md": "# One\nshared words here" });
    overview(v);
    const added = path.join(v.vaultPath, "a/two.md");
    fs.writeFileSync(added, "# Zebrafish\nzebrafish genome atlas");
    raceNextWrite(v);
    overview(v);
    fs.writeFileSync(added, "# Two\nnothing of the kind any more");
    overview(v);
    expect(termRows(v)).toEqual(rebuiltTermRows(v));
  });
});
