import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { listFiles } from "../utils/files.js";
import { type Ignorer, loadIgnorer } from "../utils/ignore.js";
import { type FileDiff, statAllFiles } from "../utils/search-cache.js";
import { SqliteStore } from "../utils/sqlite-store.js";
import { createTempVault } from "../utils/test-helpers.js";
import { walkStoreDiff } from "./search.js";
import { walkStoreDiffAsync } from "./search-async.js";

/**
 * The per-directory freshness walk is only worth its memory if it detects
 * exactly what the whole-vault diff detected (#148).
 *
 * On a fixture vault with nested, empty and root-level folders, random sets of
 * add / edit / delete / rename / folder-delete mutations are applied, and the
 * per-directory walk diff must equal SqliteStore.diffAgainst — the reference
 * the walk replaced — after every one of them.
 */

let vault: { path: string; vaultPath: string; cleanup: () => void } | null =
  null;
let store: SqliteStore | null = null;

afterEach(() => {
  store?.close();
  store = null;
  vault?.cleanup();
  vault = null;
});

const FIXTURE: Record<string, string> = {
  "Root.md": "# Root\nsee [[alpha]]\n",
  "Projects/alpha.md": "# Alpha\nalpha body\n",
  "Projects/beta.md": "# Beta\nbeta body\n",
  "Projects/Archive/old.md": "# Old\narchived body\n",
  "Projects/Archive/deeper/deep.md": "# Deep\nvery deep body\n",
  "Areas/health/run.md": "# Run\nrunning notes\n",
  "Templates/Daily.md": "# {{date}}\n",
};

/** Open a store and index the vault as it is now, like a cold build. */
function buildStore(vaultPath: string, ignorer: Ignorer): SqliteStore {
  const opened = SqliteStore.open(vaultPath);
  if (opened === null) throw new Error("no SQLite store in this runtime");
  const docs = listFiles(vaultPath, { ext: "md", ignore: ignorer }).map(
    (file) => {
      const stat = fs.statSync(path.join(vaultPath, file));
      return {
        file,
        basename: path.basename(file, ".md"),
        mtime: stat.mtimeMs,
        size: stat.size,
        outgoingLinks: [],
      };
    },
  );
  opened.replaceAll(docs, "fixture-fp");
  return opened;
}

/** A diff as a comparable value: the per-directory walk may order it. */
function canon(diff: FileDiff): {
  add: string[];
  remove: string[];
  unchanged: boolean;
} {
  return {
    add: diff.toAdd.map((entry) => entry.file).sort(),
    remove: [...diff.toRemove].sort(),
    unchanged: diff.unchanged,
  };
}

function write(vaultPath: string, file: string, content: string): void {
  const full = path.join(vaultPath, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** Deterministic PRNG, so a failing round is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One mutation that is guaranteed to change the vault. */
function mutate(vaultPath: string, rnd: () => number, round: number): string {
  const notes = listFiles(vaultPath, { ext: "md" });
  const pick = (): string | null =>
    notes.length === 0 ? null : notes[Math.floor(rnd() * notes.length)];
  const kind = Math.floor(rnd() * 6);
  if (kind === 0 || notes.length === 0) {
    const file = `Spawned/round-${round}/note-${round}.md`;
    write(vaultPath, file, `# Spawned ${round}\nnew body ${round}\n`);
    return `add ${file}`;
  }
  if (kind === 1) {
    const file = pick() as string;
    fs.appendFileSync(path.join(vaultPath, file), `\nedit ${round}\n`);
    return `edit ${file}`;
  }
  if (kind === 2) {
    const file = pick() as string;
    fs.rmSync(path.join(vaultPath, file));
    return `delete ${file}`;
  }
  if (kind === 3) {
    const file = pick() as string;
    const target = `${file.slice(0, -3)}-renamed-${round}.md`;
    fs.renameSync(path.join(vaultPath, file), path.join(vaultPath, target));
    return `rename ${file} -> ${target}`;
  }
  if (kind === 4) {
    // A whole directory disappears: its stored rows belong to a folder no
    // walk visits any more, and only the stored folder list finds them.
    const candidates = notes
      .map((file) => path.dirname(file))
      .filter((dir) => dir !== ".");
    if (candidates.length > 0) {
      const dir = candidates[Math.floor(rnd() * candidates.length)];
      fs.rmSync(path.join(vaultPath, dir), { recursive: true, force: true });
      return `delete folder ${dir}`;
    }
    const file = `Moved/note-${round}.md`;
    write(vaultPath, file, "# Moved\n");
    return `add ${file}`;
  }
  const file = pick() as string;
  // A same-size rewrite at a new mtime is still a change.
  fs.writeFileSync(path.join(vaultPath, file), "# Same size body\n");
  return `rewrite ${file}`;
}

async function compareWalkToDiffAgainst(
  vaultPath: string,
  ignorer: Ignorer,
): Promise<void> {
  const opened = store as SqliteStore;
  const perDirectory = walkStoreDiff(opened, vaultPath, ignorer);
  const perDirectoryAsync = await walkStoreDiffAsync(
    opened,
    vaultPath,
    ignorer,
  );
  const wholeVault = opened.diffAgainst(
    statAllFiles(vaultPath, undefined, ignorer),
  );
  expect(canon(perDirectory)).toEqual(canon(wholeVault));
  expect(canon(perDirectoryAsync)).toEqual(canon(wholeVault));
}

describe("the per-directory freshness diff (#148)", () => {
  test("matches diffAgainst for random add / edit / delete / rename sets", async () => {
    vault = createTempVault(FIXTURE);
    const { ignorer } = loadIgnorer(vault.vaultPath, vault.vaultPath);
    store = buildStore(vault.vaultPath, ignorer);
    const rnd = mulberry32(148_000);

    // The untouched vault: nothing to add, nothing to remove.
    await compareWalkToDiffAgainst(vault.vaultPath, ignorer);
    expect(canon(walkStoreDiff(store, vault.vaultPath, ignorer))).toEqual({
      add: [],
      remove: [],
      unchanged: true,
    });

    for (let round = 1; round <= 30; round++) {
      const applied = `${round}: ${mutate(vault.vaultPath, rnd, round)}`;
      const diff = walkStoreDiff(store, vault.vaultPath, ignorer);
      // Every round mutates the vault, so a diff must have something to say.
      expect(diff.unchanged, applied).toBe(false);
      await compareWalkToDiffAgainst(vault.vaultPath, ignorer);
    }
  });

  test("a stored folder deleted on disk is diffed as a removal", async () => {
    vault = createTempVault(FIXTURE);
    const { ignorer } = loadIgnorer(vault.vaultPath, vault.vaultPath);
    store = buildStore(vault.vaultPath, ignorer);
    fs.rmSync(path.join(vault.vaultPath, "Projects", "Archive"), {
      recursive: true,
      force: true,
    });
    const diff = walkStoreDiff(store, vault.vaultPath, ignorer);
    expect(diff.toRemove.sort()).toEqual([
      "Projects/Archive/deeper/deep.md",
      "Projects/Archive/old.md",
    ]);
    expect(diff.toAdd).toEqual([]);
    await compareWalkToDiffAgainst(vault.vaultPath, ignorer);
  });

  test("a note whose mtime and size are unchanged is not re-indexed", () => {
    vault = createTempVault(FIXTURE);
    const { ignorer } = loadIgnorer(vault.vaultPath, vault.vaultPath);
    store = buildStore(vault.vaultPath, ignorer);
    // The index was built from the same stats, so every row matches.
    expect(walkStoreDiff(store, vault.vaultPath, ignorer)).toEqual({
      toAdd: [],
      toRemove: [],
      unchanged: true,
    });
    // ... and one same-size rewrite IS a change, because mtime moved.
    const file = path.join(vault.vaultPath, "Projects", "alpha.md");
    const before = fs.statSync(file);
    fs.writeFileSync(file, "# Alpha\nalpha BODY\n");
    const after = fs.statSync(file);
    if (after.size === before.size) {
      fs.utimesSync(file, after.atime, new Date(after.mtimeMs + 2000));
    }
    expect(
      walkStoreDiff(store, vault.vaultPath, ignorer).toAdd.map(
        (entry) => entry.file,
      ),
    ).toEqual(["Projects/alpha.md"]);
  });
});
