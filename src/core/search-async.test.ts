import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Napkin } from "../sdk.js";
import {
  peakInFlightBytes,
  READ_BUDGET_ENV,
  resetReadBudgetForTests,
} from "../utils/async-io.js";
import { listFiles, listFilesAsync } from "../utils/files.js";
import { loadIgnorer } from "../utils/ignore.js";
import { statAllFiles, statAllFilesAsync } from "../utils/search-cache.js";
import { markSearchPathsDirty } from "../utils/search-freshness.js";
import {
  createTempVault,
  dropSearchStoreFiles,
  useJsonIndexStore,
} from "../utils/test-helpers.js";
import {
  getCachedDocForTests,
  resetSearchIndexForTests,
  searchVault,
  searchVaultPaginated,
} from "./search.js";
import {
  searchVaultAsync,
  searchVaultPaginatedAsync,
  setStoreDiffHookForTests,
} from "./search-async.js";

/**
 * The async search path (#102) is an implementation change, not a behaviour
 * change: every case here pins `searchAsync` to `search` — same files, same
 * order, same scores, same snippets — and proves the property the method
 * exists for: the event loop keeps turning while a search is in flight.
 */

type TempVault = { path: string; vaultPath: string; cleanup: () => void };
const vaults: TempVault[] = [];

afterEach(() => {
  setStoreDiffHookForTests(null);
  resetSearchIndexForTests();
  for (const v of vaults.splice(0)) v.cleanup();
});

function vault(files: Record<string, string>): TempVault {
  const v = createTempVault(files);
  vaults.push(v);
  // One whole-second mtime for every note: recency is normalised across the
  // result set and scores are rounded, so notes written a millisecond apart
  // could flip a score at a rounding edge. Both paths run on this same vault
  // anyway; fixing the times keeps the corpus readable as a fixture.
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

/** Duplicate basenames, links, folders, hyphens: the shapes ranking touches. */
function corpus(extra = 0): Record<string, string> {
  const files: Record<string, string> = {
    "Projects/alpha-roadmap.md":
      "# Alpha roadmap\nquarterly planning [[beta-notes]]\n",
    "Projects/beta-notes.md":
      "# Beta\nmeeting notes quarterly [[alpha-roadmap]] [[index]]\n",
    "Projects/deep/index.md":
      "# Deep index\nzzmarker [[Projects/alpha-roadmap]]\n",
    "index.md": "# Index\n[[alpha-roadmap]] [[beta-notes]] [[beta-notes]]\n",
    "foo/inside.md": "# inside\nscoped zzmarker\n",
    "foo/bar/nested-note.md": "# nested\nscoped zzmarker nested\n",
    "foobar/outside.md": "# outside\nscoped zzmarker\n",
    "Journal/2026-01-02 daily.md": "# daily\nproject planning\n",
    "Journal/2026-01-03 daily.md": "# daily\nproject review [[index]]\n",
    "Reference/passkey-webauthn-guide.md": "# Passkeys\nwebauthn enroll\n",
    "Reference/long-note.md": `# Long\n${"filler line\n".repeat(50)}webauthn\n`,
  };
  for (let i = 0; i < 25 + extra; i++) {
    files[`Misc/note-${i} project-${i % 5}.md`] =
      `# note ${i}\nproject filler quarterly ${i % 3 === 0 ? "[[index]]" : ""}\n`;
  }
  return files;
}

const QUERIES = [
  "alpha",
  "alpha roadmap",
  "roadmp", // fuzzy
  "quart", // prefix
  "quarterly planning",
  "project",
  "daily",
  "index",
  "webauthn passkey",
  "zzmarker",
  "nonexistentterm",
  "note-3 project",
  "2026-01-02",
];

const OPTION_SETS = [
  undefined,
  { limit: 100, snippets: false },
  { limit: 5, contextLines: 1 },
  { path: "foo" },
];

/** Run one query through both paths, returning what must match. */
async function both(
  v: TempVault,
  query: string,
  opts?: Parameters<typeof searchVault>[3],
) {
  const sync = searchVault(v.vaultPath, v.vaultPath, query, opts);
  const async = await searchVaultAsync(v.vaultPath, v.vaultPath, query, opts);
  return { sync, async };
}

describe("searchAsync identity (#102)", () => {
  test("cold index build: same results as the sync path", async () => {
    const v = vault(corpus());
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    for (const query of QUERIES) {
      for (const opts of OPTION_SETS) {
        const { sync, async } = await both(v, query, opts);
        expect(async).toEqual(sync);
      }
    }
  });

  test("cold async build: same results as a cold sync build", async () => {
    const syncVault = vault(corpus());
    resetSearchIndexForTests();
    dropSearchStoreFiles(syncVault.vaultPath);
    const sync = QUERIES.map((query) =>
      searchVault(syncVault.vaultPath, syncVault.vaultPath, query),
    );

    // A different vault path, so the async run really cold-builds its own
    // store instead of answering from the one the sync run just wrote.
    const asyncVault = vault(corpus());
    resetSearchIndexForTests();
    dropSearchStoreFiles(asyncVault.vaultPath);
    const asyncResults = [];
    for (const query of QUERIES) {
      asyncResults.push(
        await searchVaultAsync(
          asyncVault.vaultPath,
          asyncVault.vaultPath,
          query,
        ),
      );
    }
    expect(asyncResults).toEqual(sync);
  });

  test("warm store: same results as the sync path", async () => {
    const v = vault(corpus());
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    for (const query of QUERIES) {
      for (const opts of OPTION_SETS) {
        const { sync, async } = await both(v, query, opts);
        expect(async).toEqual(sync);
      }
    }
  });

  test("inside the freshness window, and after a write", async () => {
    const v = vault(corpus());
    const n = new Napkin(v.path, { searchFreshnessMs: 600_000 });
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);

    for (const query of QUERIES) {
      expect(await n.searchAsync(query)).toEqual(n.search(query));
    }

    // Read-your-writes: a note created through napkin is found by the async
    // search inside the window (the dirty-path re-stat, async stat and all).
    n.create({
      path: "Inbox/fresh-note.md",
      content: "# fresh\nfreshlycoined\n",
    });
    expect(
      await n.searchAsync("freshlycoined", { freshnessMs: 600_000 }),
    ).toEqual(n.search("freshlycoined", { freshnessMs: 600_000 }));
    expect((await n.searchAsync("freshlycoined")).map((r) => r.file)).toContain(
      "Inbox/fresh-note.md",
    );
  });

  test("a changed note is re-read by both paths after the walk", async () => {
    const v = vault(corpus());
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    await both(v, "project");

    fs.writeFileSync(
      path.join(v.vaultPath, "Misc/note-1 project-1.md"),
      "# note 1\nproject retitledmarker\n",
    );
    const { sync, async } = await both(v, "retitledmarker");
    expect(async).toEqual(sync);
    expect(async.map((r) => r.file)).toContain("Misc/note-1 project-1.md");
  });

  test("JSON fallback store: same results as the sync path", async () => {
    const v = vault(corpus());
    useJsonIndexStore(v.vaultPath);
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    for (const query of QUERIES) {
      for (const opts of OPTION_SETS) {
        const { sync, async } = await both(v, query, opts);
        expect(async).toEqual(sync);
      }
    }
  });

  test("paginated: same pages, totals and page errors", async () => {
    const v = vault(corpus());
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);

    for (const page of [1, 2, 3]) {
      expect(
        await searchVaultPaginatedAsync(v.vaultPath, v.vaultPath, "project", {
          limit: 100,
          page,
        }),
      ).toEqual(
        searchVaultPaginated(v.vaultPath, v.vaultPath, "project", {
          limit: 100,
          page,
        }),
      );
    }

    await expect(
      searchVaultPaginatedAsync(v.vaultPath, v.vaultPath, "project", {
        page: 99,
      }),
    ).rejects.toThrow("Page 99 exceeds total pages");
    expect(() =>
      searchVaultPaginated(v.vaultPath, v.vaultPath, "project", { page: 99 }),
    ).toThrow("Page 99 exceeds total pages");
  });
});

describe("overlapping searches and the read budget (#140)", () => {
  const MiB = 1024 * 1024;

  test("a write made while another search walks is visible to the next (F1)", async () => {
    const v = vault(corpus(200));
    const n = new Napkin(v.path, { searchFreshnessMs: 600_000 });
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    // Warm store and an open freshness window.
    expect((await n.searchAsync("alpha")).length).toBeGreaterThan(0);

    // The write happens while the window is open, then two searches start
    // together: A forces a walk and takes the dirty set; B overlaps A.
    // Without per-vault serialization B takes an empty set, sees the window
    // open and skips — 0 hits for a note created before B started.
    n.create({
      path: "Inbox/race-note.md",
      content: "# race\nracemarkeronly\n",
    });
    const a = n.searchAsync("alpha", { freshnessMs: 0 });
    const b = n.searchAsync("racemarkeronly");
    const [aResults, bResults] = await Promise.all([a, b]);

    expect(aResults.length).toBeGreaterThan(0);
    expect(bResults.map((r) => r.file)).toContain("Inbox/race-note.md");
    expect(n.search("racemarkeronly").map((r) => r.file)).toContain(
      "Inbox/race-note.md",
    );
  });

  test("a sync write during an async walk survives the walk's stale diff (R2-2)", async () => {
    const v = vault({
      ...corpus(50),
      // Both at the vault root: the FIRST directory the walk visits, whose diff
      // the seam has already folded in by the time the hook runs (#148, F1).
      "keep-me.md": "# Keep\nkeepmarkeronly\n",
      "gone.md": "# Gone\ngonemarkeronly\n",
    });
    const n = new Napkin(v.path, { searchFreshnessMs: 600_000 });
    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    // Warm store and an open freshness window.
    expect((await n.searchAsync("alpha")).length).toBeGreaterThan(0);

    // Deterministic form of the interleaving: delete the FILES and keep the
    // ROWS, so the walk's first directory reports two removals. The sync path
    // (which cannot take the async mutex) then restores one of the notes and
    // re-indexes it while the walk is still running. Only the per-removal
    // re-stat can tell the two apart:
    //   - with no re-stat (\`return files\`) the restored note's row is deleted;
    //   - with no removals at all (\`return []\`) the deleted note stays indexed.
    fs.rmSync(path.join(v.vaultPath, "keep-me.md"));
    fs.rmSync(path.join(v.vaultPath, "gone.md"));

    let wrote = false;
    setStoreDiffHookForTests(() => {
      if (wrote) return;
      wrote = true;
      fs.writeFileSync(
        path.join(v.vaultPath, "keep-me.md"),
        "# Keep\nkeepmarkeronly restored\n",
      );
      markSearchPathsDirty(v.vaultPath, "keep-me.md");
      expect(n.search("keepmarkeronly").map((r) => r.file)).toEqual([
        "keep-me.md",
      ]);
    });
    try {
      await n.searchAsync("alpha", { freshnessMs: 0 });
    } finally {
      setStoreDiffHookForTests(null);
    }

    expect(wrote).toBe(true);
    // The re-stat saw the restored file, so the walk's removal did not delete
    // the row the sync search had just written...
    expect(getCachedDocForTests(v.vaultPath, "keep-me.md")).toBeDefined();
    expect(n.search("keepmarkeronly").map((r) => r.file)).toEqual([
      "keep-me.md",
    ]);
    // ...and the note that really is gone lost its row instead of living on.
    expect(getCachedDocForTests(v.vaultPath, "gone.md")).toBeUndefined();
    expect(n.search("gonemarkeronly")).toEqual([]);
  });

  test("the refresh, content scan and snippets stay inside the read budget (F3)", async () => {
    const note = (i: number) =>
      `# big ${i}\nneedle\n${"filler ".repeat((2 * MiB) / 7)}`;
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) files[`Notes/big-${i}.md`] = note(i);
    const v = vault(files);
    const opts = { limit: 10 };

    process.env[READ_BUDGET_ENV] = "5";
    resetReadBudgetForTests();
    try {
      resetSearchIndexForTests();
      dropSearchStoreFiles(v.vaultPath);
      const cold = await searchVaultAsync(
        v.vaultPath,
        v.vaultPath,
        "needle",
        opts,
      );
      expect(cold).toHaveLength(6);
      // 6 x 2 MiB notes, a 5 MiB budget: at most two resident at a time for
      // the cold build, the content scan and snippet rendering alike.
      expect(peakInFlightBytes()).toBeGreaterThan(0);
      expect(peakInFlightBytes()).toBeLessThanOrEqual(5 * MiB);
      // The bound is not a different answer.
      expect(cold).toEqual(
        searchVault(v.vaultPath, v.vaultPath, "needle", opts),
      );
    } finally {
      delete process.env[READ_BUDGET_ENV];
      resetReadBudgetForTests();
    }
  });
});

describe("async walk parity (#102)", () => {
  test("listFilesAsync lists what listFiles lists", async () => {
    const v = vault({
      ...corpus(3),
      ".napkinignore": "Misc/note-7 project-2.md\n",
      "node_modules/skipme.md": "# skipped\n",
      ".trash/old.md": "# skipped\n",
      "loose.txt": "not a note",
    });
    fs.symlinkSync(
      path.join(v.vaultPath, "Projects"),
      path.join(v.vaultPath, "Linked"),
    );
    fs.symlinkSync(
      path.join(v.vaultPath, "Projects/alpha-roadmap.md"),
      path.join(v.vaultPath, "linked-note.md"),
    );
    // A symlink that points back at an ancestor: walked once, not forever.
    fs.symlinkSync(
      path.join(v.vaultPath, "foo"),
      path.join(v.vaultPath, "foo/bar/loop"),
    );

    const { ignorer } = loadIgnorer(v.vaultPath, v.vaultPath);
    expect(
      await listFilesAsync(v.vaultPath, { ext: "md", ignore: ignorer }),
    ).toEqual(listFiles(v.vaultPath, { ext: "md", ignore: ignorer }));
    expect(await statAllFilesAsync(v.vaultPath, undefined, ignorer)).toEqual(
      statAllFiles(v.vaultPath, undefined, ignorer),
    );
  });
});

describe("the async path keeps the event loop free (#102)", () => {
  /** Count macrotask turns; a synchronous call can never let one through. */
  function startTicks(): { count: () => number; stop: () => void } {
    let count = 0;
    let running = true;
    const tick = () => {
      if (!running) return;
      count++;
      setImmediate(tick);
    };
    setImmediate(tick);
    return {
      count: () => count,
      stop: () => {
        running = false;
      },
    };
  }

  test("a sync search holds the loop, the async one does not", async () => {
    const v = vault(corpus(40));
    const n = new Napkin(v.path);

    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    const syncTicks = startTicks();
    try {
      expect(n.search("project").length).toBeGreaterThan(0);
      // No macrotask boundary could have run while the sync call held the
      // stack: this is the property #102 exists to fix.
      expect(syncTicks.count()).toBe(0);
    } finally {
      syncTicks.stop();
    }

    resetSearchIndexForTests();
    dropSearchStoreFiles(v.vaultPath);
    const asyncTicks = startTicks();
    try {
      const results = await n.searchAsync("project");
      expect(results.length).toBeGreaterThan(0);
      expect(asyncTicks.count()).toBeGreaterThan(0);
    } finally {
      asyncTicks.stop();
    }
  });
});
