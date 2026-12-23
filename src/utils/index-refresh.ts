/**
 * The background index refresh (#188): the freshness walk, in a child process.
 *
 * ## Why the walk cannot stay on the search's path
 *
 * A search validates the generation it is about to answer from by walking the
 * vault — one `readdir` per folder and one stat per note. That walk is O(vault)
 * file I/O, and it is what makes the FIRST search of a process expensive: the
 * process has no freshness state yet, so the window is closed and the walk
 * lands on the call the caller is waiting for.
 *
 * Measured on the owner vault (48,844 notes, `search.engine` fts, one fresh pi
 * session per run, `kb_search` timed by the host):
 *
 *   load 13: walk 5.4 s, FTS query 0.99 s, store open 0.11 s — 6.8 s total
 *   load 32: walk 14.1 s, FTS query 1.44 s, store open 0.17 s — 17.2 s total
 *
 * A bare `statSync` of the same notes took 14.6 s during the second run, so
 * the walk is not napkin's overhead: the file I/O floor alone is over the
 * budget, and no amount of slicing reaches a sub-second first answer. The
 * generation on disk is a COMPLETE index of the same vault, so the first
 * answer comes from it and the walk moves here, off the caller's path.
 *
 * ## What the child does
 *
 * The same work `refreshStoreAsync` does after the window: walk, compare
 * against the stored signatures, and apply the diff. Two properties are worth
 * the extra process:
 *
 *  - it is DETACHED and unref'd, so it never keeps a one-shot host (`pi -p`,
 *    a script) alive waiting for maintenance work, and never competes with the
 *    host's foreground work (it nices itself, like the builder);
 *  - it takes the SAME build lock the builder takes, because it writes the
 *    published generation. A refresh and a build never interleave, and two
 *    sessions starting together spawn two children of which one exits at once.
 *
 * A diff too large to apply is handed to the builder rather than applied note
 * by note, exactly like the search path does.
 */
import {
  applyFtsDiffAsync,
  isBigDiff,
  walkStoreDiffAsync,
} from "../core/search-async.js";
import { buildSearchGeneration, niceSelf } from "./fts-build.js";
import {
  acquireBuildLock,
  BUILD_LOCK_HEARTBEAT_MS,
  currentGeneration,
} from "./fts-index.js";
import { loadIgnorer } from "./ignore.js";
import { acquireQueryStore, releaseQueryStore } from "./index-store.js";
import { setBusyTimeoutProfile } from "./sqlite-store.js";

/** Exit code of a refresh another process was already running (skipped). */
export const REFRESH_SKIPPED = 3;
/** Exit code of a refresh that found no generation to walk. */
export const REFRESH_NO_GENERATION = 4;

interface RefreshArgs {
  configPath: string;
  vaultPath: string;
}

/** `--config <dir> --vault <dir>`, the same pair the builder takes. */
function parseRefreshArgv(argv: readonly string[]): RefreshArgs | null {
  let configPath: string | undefined;
  let vaultPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") configPath = argv[++i];
    else if (argv[i] === "--vault") vaultPath = argv[++i];
  }
  if (!configPath || !vaultPath) return null;
  return { configPath, vaultPath };
}

/** What one refresh did, printed as one JSON line for the caller. */
export interface RefreshResult {
  applied?: boolean;
  unchanged?: boolean;
  rebuilt?: boolean;
  /** The generation was replaced while this child walked: nothing applied. */
  superseded?: boolean;
  notes?: number;
  removed?: number;
}

/**
 * Entry point of the refresh child.
 *
 * Returns the process exit code: 0 on a completed walk (changed or not), {@link
 * REFRESH_SKIPPED} when another process holds the build lock, {@link
 * REFRESH_NO_GENERATION} when there is no FTS generation to walk (the next
 * search builds one), 2 on a usage error.
 */
export async function runRefreshFromArgv(
  argv: readonly string[],
): Promise<number> {
  niceSelf();
  const args = parseRefreshArgv(argv);
  if (args === null) {
    process.stderr.write(
      "napkin: index refresh needs --config <dir> and --vault <dir>\n",
    );
    return 2;
  }
  const { configPath, vaultPath: contentPath } = args;
  // The walk writes the published generation, so it serialises with the
  // builder on the builder's own lock: a refresh never races a publish.
  const lock = acquireBuildLock(configPath);
  if (lock === null) {
    process.stdout.write(JSON.stringify({ skipped: true }) + "\n");
    return REFRESH_SKIPPED;
  }
  const heartbeat = setInterval(
    () => lock.heartbeat(),
    BUILD_LOCK_HEARTBEAT_MS,
  );
  heartbeat.unref();
  // A child has no event loop to protect: a contended write should wait
  // rather than fall back, which is the CLI profile.
  setBusyTimeoutProfile("cli");
  const store = acquireQueryStore(configPath);
  try {
    if (store === null) {
      process.stdout.write(JSON.stringify({ skipped: true }) + "\n");
      return REFRESH_NO_GENERATION;
    }
    store.refreshGeneration();
    const { ignorer, fingerprint } = loadIgnorer(contentPath, configPath);
    if (!store.isReady(fingerprint) || !store.ftsPopulated()) {
      // Nothing a walk can fix: the generation was built under another ignore
      // state, or its FTS columns are incomplete. The next search builds it.
      process.stdout.write(JSON.stringify({ skipped: true }) + "\n");
      return REFRESH_NO_GENERATION;
    }
    // Pin the generation this walk describes. A build can publish a NEW
    // generation while the walk runs; applying this diff would then write the
    // generation that just stopped being current, and report success for a
    // refresh nobody will read (#154 step 3 asks for the same pin). A replaced
    // generation is not a lost refresh — the builder built it from disk, so it
    // is at least as fresh as this walk — so the child says so and exits 0.
    const givenGen = currentGeneration(configPath);
    const diff = await walkStoreDiffAsync(store, contentPath, ignorer);
    if (currentGeneration(configPath) !== givenGen) {
      process.stdout.write(JSON.stringify({ superseded: true }) + "\n");
      return 0;
    }
    if (diff.unchanged) {
      process.stdout.write(JSON.stringify({ unchanged: true }) + "\n");
      return 0;
    }
    if (isBigDiff(diff, store.fileCount())) {
      const result = buildSearchGeneration({
        configPath,
        vaultPath: contentPath,
      });
      process.stdout.write(
        JSON.stringify({ rebuilt: true, notes: result.notes }) + "\n",
      );
      return 0;
    }
    await applyFtsDiffAsync(store, contentPath, fingerprint, diff);
    process.stdout.write(
      JSON.stringify({
        applied: true,
        notes: diff.toAdd.length,
        removed: diff.toRemove.length,
      }) + "\n",
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write("napkin: index refresh failed: " + message + "\n");
    return 1;
  } finally {
    clearInterval(heartbeat);
    if (store !== null) releaseQueryStore(store);
    lock.release();
  }
}
