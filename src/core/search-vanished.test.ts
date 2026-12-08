import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ListFilesOptions } from "../utils/files.js";
import { loadIgnorer } from "../utils/ignore.js";
import {
  indexStoreFailureCountForTests,
  resetIndexStoresForTests,
} from "../utils/index-store.js";
import { statAllFiles, statAllFilesAsync } from "../utils/search-cache.js";
import {
  createTempVault,
  dropSearchStoreFiles,
} from "../utils/test-helpers.js";
import {
  hasMemoryIndexForTests,
  resetSearchIndexForTests,
  searchVault,
} from "./search.js";
import { searchVaultAsync } from "./search-async.js";

/**
 * A note deleted between the vault listing and its stat (#140, F2).
 *
 * The walk used to let the ENOENT escape, so one unrelated unlink during a
 * search turned the query into the whole-vault synchronous fallback (5-14 s on
 * a 35k vault) and counted a strike toward pinning the process to
 * `JsonStore`. The sync window is ~0.2 s, the async walk widens it to ~1-2 s.
 *
 * The listing is stubbed to keep a path the filesystem no longer has — the
 * exact state a mid-walk unlink produces — because the gap is otherwise not
 * reachable deterministically from a test.
 */

const ghost = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("../utils/files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/files.js")>();
  const withGhost = (files: string[]) => [...files, ...ghost.paths];
  return {
    ...actual,
    listFiles: (vaultPath: string, opts?: ListFilesOptions) =>
      withGhost(actual.listFiles(vaultPath, opts)),
    listFilesAsync: async (vaultPath: string, opts?: ListFilesOptions) =>
      withGhost(await actual.listFilesAsync(vaultPath, opts)),
  };
});

type TempVault = { path: string; vaultPath: string; cleanup: () => void };
const vaults: TempVault[] = [];

afterEach(() => {
  ghost.paths = [];
  resetSearchIndexForTests();
  for (const v of vaults.splice(0)) v.cleanup();
});

function vault(files: Record<string, string>): TempVault {
  const v = createTempVault(files);
  vaults.push(v);
  const fixed = new Date(2025, 0, 2);
  for (const entry of fs.readdirSync(v.vaultPath, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      fs.utimesSync(path.join(entry.parentPath, entry.name), fixed, fixed);
    }
  }
  return v;
}

const CORPUS = {
  "Projects/alpha.md": "# Alpha\nquarterly planning\n",
  "Projects/beta-notes.md": "# Beta\nmeeting notes quarterly\n",
};

describe("a note deleted between listing and stat (#140, F2)", () => {
  test("the walk skips a vanished note but still throws real errors", async () => {
    const v = vault(CORPUS);
    const { ignorer } = loadIgnorer(v.vaultPath, v.vaultPath);
    // The listing still names a note the filesystem no longer has.
    ghost.paths = ["Projects/vanished.md", "Gone/also-vanished.md"];
    expect(
      statAllFiles(v.vaultPath, undefined, ignorer).map((e) => e.file),
    ).toEqual(["Projects/alpha.md", "Projects/beta-notes.md"]);
    expect(
      (await statAllFilesAsync(v.vaultPath, undefined, ignorer)).map(
        (e) => e.file,
      ),
    ).toEqual(["Projects/alpha.md", "Projects/beta-notes.md"]);

    // ENAMETOOLONG is not a vanish: it still reaches the caller, which is what
    // keeps the whole-vault fallback for a vault that cannot be walked.
    ghost.paths = [`${"x".repeat(300)}.md`];
    expect(() => statAllFiles(v.vaultPath, undefined, ignorer)).toThrow();
    await expect(
      statAllFilesAsync(v.vaultPath, undefined, ignorer),
    ).rejects.toThrow();
  });

  test("sync: the note is dropped, nothing falls back, the counter stays 0", () => {
    const v = vault(CORPUS);
    resetIndexStoresForTests();
    dropSearchStoreFiles(v.vaultPath);
    expect(
      searchVault(v.vaultPath, v.vaultPath, "meeting").map((r) => r.file),
    ).toEqual(["Projects/beta-notes.md"]);

    fs.rmSync(path.join(v.vaultPath, "Projects/beta-notes.md"));
    // What a mid-walk unlink leaves behind: a listing entry with no file.
    ghost.paths = ["Projects/beta-notes.md"];
    const walked = searchVault(v.vaultPath, v.vaultPath, "meeting");
    expect(walked).toEqual([]);
    // Same answer as a search that lists after the delete, no fallback, and
    // no strike toward pinning the process to JsonStore.
    ghost.paths = [];
    expect(searchVault(v.vaultPath, v.vaultPath, "meeting")).toEqual(walked);
    expect(indexStoreFailureCountForTests(v.vaultPath)).toBe(0);
    expect(hasMemoryIndexForTests(v.vaultPath)).toBe(false);
  });

  test("async: the note is dropped, nothing falls back, the counter stays 0", async () => {
    const v = vault(CORPUS);
    resetIndexStoresForTests();
    dropSearchStoreFiles(v.vaultPath);
    expect(
      (await searchVaultAsync(v.vaultPath, v.vaultPath, "meeting")).map(
        (r) => r.file,
      ),
    ).toEqual(["Projects/beta-notes.md"]);

    fs.rmSync(path.join(v.vaultPath, "Projects/beta-notes.md"));
    ghost.paths = ["Projects/beta-notes.md"];
    const walked = await searchVaultAsync(v.vaultPath, v.vaultPath, "meeting");
    expect(walked).toEqual([]);
    ghost.paths = [];
    expect(await searchVaultAsync(v.vaultPath, v.vaultPath, "meeting")).toEqual(
      walked,
    );
    expect(indexStoreFailureCountForTests(v.vaultPath)).toBe(0);
    expect(hasMemoryIndexForTests(v.vaultPath)).toBe(false);
  });
});
