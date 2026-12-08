import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
// The loop-delay sampler the gate rows in scripts/search-eval measure
// "longest event-loop block" with (#102, #148 N1): reused so a block measured
// here means the same thing as the published one.
import { startLoopDelay } from "../../scripts/search-eval/harness.js";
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
/**
 * Set by `afterEach`, i.e. the moment this test's vault and store stop being
 * valid (#148, N3).
 *
 * A test that times out keeps running inside vitest's abandoned promise: with
 * no flag it would dereference the nulled `store` (an unhandled rejection) and
 * keep `mutate`-ing a directory tree the cleanup already removed (a leftover
 * temp dir, and a vault the NEXT test does not own). Long loops check it.
 */
let stopped = false;

afterEach(() => {
  stopped = true;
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
  const folders = notes
    .map((file) => path.dirname(file))
    .filter((dir) => dir !== ".");
  const kind = Math.floor(rnd() * 8);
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
    if (folders.length > 0) {
      const dir = folders[Math.floor(rnd() * folders.length)];
      fs.rmSync(path.join(vaultPath, dir), { recursive: true, force: true });
      return `delete folder ${dir}`;
    }
    const file = `Moved/note-${round}.md`;
    write(vaultPath, file, "# Moved\n");
    return `add ${file}`;
  }
  if (kind === 5 && folders.length > 0) {
    // A directory RENAMES: every note under it changes path at once, so the
    // diff is a batch of removals in the old tree plus additions in the new.
    const dir = folders[Math.floor(rnd() * folders.length)];
    const parent = path.dirname(dir);
    const target =
      parent === "." ? `renamed-${round}` : `${parent}/renamed-${round}`;
    fs.mkdirSync(path.dirname(path.join(vaultPath, target)), {
      recursive: true,
    });
    fs.renameSync(path.join(vaultPath, dir), path.join(vaultPath, target));
    return `rename folder ${dir} -> ${target}`;
  }
  if (kind === 6 && notes.length > 0) {
    // A note MOVES between folders: remove + add, and the new path's folder
    // may be one the index has never seen.
    const file = pick() as string;
    const target = `Moved/${path.basename(file)}`;
    write(vaultPath, target, fs.readFileSync(path.join(vaultPath, file)));
    fs.rmSync(path.join(vaultPath, file));
    return `move ${file} -> ${target}`;
  }
  const file = pick() as string;
  // A same-size rewrite at a new mtime is still a change.
  fs.writeFileSync(path.join(vaultPath, file), "# Same size body\n");
  return `rewrite ${file}`;
}

/** The store's own rows: path -> signature, read folder by folder. */
function storeSignatures(
  opened: SqliteStore,
): Map<string, { mtime: number; size: number }> {
  const out = new Map<string, { mtime: number; size: number }>();
  for (const folder of opened.storedFolders()) {
    for (const row of opened.folderEntries(folder)) {
      out.set(row.file, { mtime: row.mtime, size: row.size });
    }
  }
  return out;
}

/** What the vault really holds, from one whole-vault stat. */
function vaultSignatures(
  vaultPath: string,
): Map<string, { mtime: number; size: number }> {
  return new Map(
    statAllFiles(vaultPath).map((entry) => [
      entry.file,
      { mtime: entry.mtime, size: entry.size },
    ]),
  );
}

/**
 * The store against the vault, both read independently of any diff: the
 * store's per-folder rows versus one fresh stat. A fault shared by the walk
 * and `diffAgainst` would still show up here (#148, F4).
 */
function expectStoreMatchesVault(opened: SqliteStore, vaultPath: string): void {
  const want = vaultSignatures(vaultPath);
  const got = storeSignatures(opened);
  expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
  for (const [file, signature] of want) {
    expect(got.get(file), file).toEqual(signature);
  }
}

/** Apply a diff the way a refresh does: read the notes, then `saveDiff`. */
function applyDiff(
  opened: SqliteStore,
  vaultPath: string,
  diff: FileDiff,
): void {
  if (diff.unchanged) return;
  const upsert = diff.toAdd.map((entry) => {
    const stat = fs.statSync(path.join(vaultPath, entry.file));
    return {
      file: entry.file,
      basename: path.basename(entry.file, ".md"),
      mtime: stat.mtimeMs,
      size: stat.size,
      outgoingLinks: [],
    };
  });
  opened.saveDiff({
    upsert,
    remove: diff.toRemove.map((file) => ({
      file,
      basename: path.basename(file, ".md"),
    })),
    ignoreFingerprint: "fixture-fp",
  });
}

async function compareWalkToDiffAgainst(
  opened: SqliteStore,
  vaultPath: string,
  ignorer: Ignorer,
): Promise<void> {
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
    await compareWalkToDiffAgainst(
      store as SqliteStore,
      vault.vaultPath,
      ignorer,
    );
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
      await compareWalkToDiffAgainst(
        store as SqliteStore,
        vault.vaultPath,
        ignorer,
      );
    }
  });

  // 60 rounds, not 120: the fuzz was a one-off file in the review, and this
  // one shares a CI runner with the whole suite (it timed out at the 5 s
  // default). The explicit budget keeps a slow runner from aborting it
  // mid-round — a zombie loop would keep mutating the vault the NEXT test
  // replaced.
  test("an evolving store stays equal to the vault on both walks", {
    timeout: 60_000,
  }, async () => {
    vault = createTempVault(FIXTURE);
    const vaultPath = vault.vaultPath;
    const { ignorer } = loadIgnorer(vaultPath, vaultPath);
    // Captured locally: a zombie loop must not read the module global that
    // `afterEach` nulls, nor write through it (#148, N3).
    const s = buildStore(vaultPath, ignorer);
    store = s;
    stopped = false;
    const rnd = mulberry32(151_000);
    const kinds = { renameFolder: 0, moveNote: 0, deleteFolder: 0 };
    // Ported from the r151-review fuzz (#148, F4): rounds of 1-3 mutations,
    // including directory renames and cross-folder moves, each round's diff
    // APPLIED through saveDiff so the store evolves the way production does,
    // then the store compared to a fresh stat of the vault.
    for (let round = 1; round <= 60; round++) {
      // A timed-out test's loop stops here, before it mutates — and so before
      // it recreates — a temp dir it no longer owns (#148, N3).
      if (stopped) return;
      const applied: string[] = [];
      const count = 1 + Math.floor(rnd() * 3);
      for (let step = 0; step < count; step++) {
        const label = mutate(vaultPath, rnd, round * 10 + step);
        if (label.startsWith("rename folder")) kinds.renameFolder += 1;
        else if (label.startsWith("move ")) kinds.moveNote += 1;
        else if (label.startsWith("delete folder")) kinds.deleteFolder += 1;
        applied.push(label);
      }
      // Both walks must still agree with the whole-vault diff...
      await compareWalkToDiffAgainst(s, vaultPath, ignorer);
      // ...and whichever shape applies, the next walk is empty and the store
      // equals the vault.
      const diff =
        round % 2 === 0
          ? walkStoreDiff(s, vaultPath, ignorer)
          : await walkStoreDiffAsync(s, vaultPath, ignorer);
      applyDiff(s, vaultPath, diff);
      expectStoreMatchesVault(s, vaultPath);
      const idle = { toAdd: [], toRemove: [], unchanged: true };
      expect(walkStoreDiff(s, vaultPath, ignorer), applied.join("; ")).toEqual(
        idle,
      );
      expect(
        await walkStoreDiffAsync(s, vaultPath, ignorer),
        applied.join("; "),
      ).toEqual(idle);
      // The walk above is the round's last await: a loop abandoned by the
      // timeout stops here rather than re-entering with a closed store.
      if (stopped) return;
    }
    // The fuzz is only worth its runtime if it reaches the shapes that make a
    // per-directory diff interesting; a generator that degenerates to "edit a
    // note" would pass without touching any of them.
    expect(kinds.renameFolder).toBeGreaterThan(0);
    expect(kinds.moveNote).toBeGreaterThan(0);
    expect(kinds.deleteFolder).toBeGreaterThan(0);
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
    await compareWalkToDiffAgainst(
      store as SqliteStore,
      vault.vaultPath,
      ignorer,
    );
  });

  // The post-walk pass over `storedFolders()` reads one row per directory
  // the store has ever seen (#148, N1): a directory deleted outside napkin, one
  // a new ignore rule prunes, and the dead `folders` row F2's leak leaves
  // behind (#154 prunes those) are visited by no walk, so each is diffed as an
  // empty directory. That makes the pass the one scale-dependent section of the
  // walk bounded by the FOLDER count rather than the note count, so it has to
  // yield on the walk's own clock like the listing and the stat loop do: before
  // the slice, 10,000 dead folders were one 252 ms block on this fixture.
  test("10,000 stored folders that are gone are diffed in slices, not one block", {
    timeout: 60_000,
  }, async () => {
    const dead = 10_000;
    const files: Record<string, string> = { "root.md": "# root\n" };
    for (let i = 0; i < dead; i++) {
      files[`dead-${i}/note.md`] = `# note ${i}\n`;
    }
    vault = createTempVault(files);
    const { ignorer } = loadIgnorer(vault.vaultPath, vault.vaultPath);
    store = buildStore(vault.vaultPath, ignorer);
    // One folder row per directory, then every directory vanishes from disk
    // and only its rows are left: the vault holds ONE note, the store holds
    // 10,001.
    expect(store.storedFolders()).toHaveLength(dead + 1);
    for (let i = 0; i < dead; i++) {
      fs.rmSync(path.join(vault.vaultPath, `dead-${i}`), {
        recursive: true,
        force: true,
      });
    }

    const [settle, readLoopDelay] = startLoopDelay();
    await settle();
    const diff = await walkStoreDiffAsync(store, vault.vaultPath, ignorer);
    await settle();
    const maxBlockMs = readLoopDelay();

    expect(diff.toAdd).toEqual([]);
    expect(diff.toRemove).toHaveLength(dead);
    // 50 ms is the walk's acceptance criterion: the folder pass must slice on
    // the same 8 ms clock, not turn 10,000 rows into one block.
    expect(
      maxBlockMs,
      "longest event-loop block while closing 10,000 dead folders",
    ).toBeLessThanOrEqual(50);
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
