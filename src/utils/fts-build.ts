/**
 * The cold build of the FTS5 search index (#142, #96 step 2).
 *
 * One build = one fresh generation: walk the vault, read every note, write
 * the metadata row and the FTS row in the same transaction (500 notes per
 * transaction), optimize the FTS index, switch the file to WAL, fsync it,
 * rename it into place and swap CURRENT. Nothing is ever written into a
 * published generation, so a `kill -9` at any moment leaves either the old
 * generation or the new one — never a half-written database CURRENT points
 * at.
 *
 * ## Why a child PROCESS and not a worker thread
 *
 * A worker shares the host's heap and its address space: its OOM is the
 * host's OOM, and glibc keeps freed worker memory in the host's RSS
 * (pi-napkin #139 measured ~330 MB resident after a worker exited). A child
 * process is capped with `--max-old-space-size=256`, dies alone, and gives
 * all of its memory back to the OS when it exits. The host only waits.
 *
 * The build is also niced ({@link niceSelf}): a 40k-note vault is a few
 * seconds of I/O and CPU the host should lose to, not win against.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { listFiles } from "./files.js";
import {
  acquireBuildLock,
  BUILD_LOCK_HEARTBEAT_MS,
  ensureSearchDir,
  generationDbPath,
  generationPartialPath,
  newGenerationId,
  publishGeneration,
  removeStalePartials,
} from "./fts-index.js";
import { loadIgnorer } from "./ignore.js";
import { extractLinks } from "./markdown.js";
import { SqliteStore } from "./sqlite-store.js";

/** Notes written per transaction (the design's 500). */
export const BUILD_CHUNK = 500;

/** Heap cap of the builder child, in MB. */
export const BUILD_MAX_OLD_SPACE_MB = 256;

/** A finished build. */
export interface BuildResult {
  gen: string;
  dbPath: string;
  notes: number;
  bytes: number;
  durationMs: number;
}

/** Options of {@link buildSearchGeneration}. */
export interface BuildOptions {
  configPath: string;
  vaultPath: string;
  /** Notes per transaction (tests shrink it). */
  chunk?: number;
  /** Progress callback, called after each committed chunk. */
  onProgress?: (progress: { notes: number; total: number }) => void;
}

/**
 * Build and publish one generation, synchronously.
 *
 * Callers: `napkin index build` (the CLI and the spawned child), and the
 * sync search path when a vault has no usable generation at all. The async
 * path never calls this in-process — it spawns {@link spawnFtsBuild} so the
 * host's event loop and heap stay out of it.
 */
export function buildSearchGeneration(opts: BuildOptions): BuildResult {
  const startedAt = Date.now();
  const { configPath, vaultPath } = opts;
  const chunkSize = Math.max(1, opts.chunk ?? BUILD_CHUNK);

  ensureSearchDir(configPath);
  // Only one builder runs at a time (the caller holds build.lock), so any
  // .partial still on disk is the debris of a killed build.
  removeStalePartials(configPath);

  const { ignorer, fingerprint } = loadIgnorer(vaultPath, configPath);
  const files = listFiles(vaultPath, { ext: "md", ignore: ignorer });
  const gen = newGenerationId();
  const partial = generationPartialPath(configPath, gen);
  const store = SqliteStore.openAt(configPath, partial, "OFF");
  if (store === null)
    throw new Error("cannot create the search index database");

  let notes = 0;
  try {
    let docs: BatchDoc[] = [];
    for (const file of files) {
      const doc = readNote(vaultPath, file);
      if (doc === null) continue;
      docs.push(doc);
      if (docs.length >= chunkSize) {
        flushBatch(store, docs, fingerprint);
        notes += docs.length;
        docs = [];
        opts.onProgress?.({ notes, total: files.length });
      }
    }
    if (docs.length > 0) {
      flushBatch(store, docs, fingerprint);
      notes += docs.length;
    }
    // Verify, then claim: markFtsComplete refuses to publish when a note is
    // missing its FTS row, so a build that silently skipped notes can never
    // be served as complete.
    store.finalizeBuild();
  } finally {
    store.close();
  }

  commitGeneration(configPath, partial, gen);
  const dbPath = generationDbPath(configPath, gen);
  let bytes = 0;
  try {
    bytes = fs.statSync(dbPath).size;
  } catch {
    // A vanished file is reported by the caller's own stat.
  }
  return { gen, dbPath, notes, bytes, durationMs: Date.now() - startedAt };
}

/** One note's row, held only until its chunk commits. */
interface BatchDoc {
  file: string;
  basename: string;
  mtime: number;
  size: number;
  outgoingLinks: string[];
  content: string;
}

/** Read one note and its stat, or null when it vanished mid-build. */
function readNote(vaultPath: string, file: string): BatchDoc | null {
  const full = path.join(vaultPath, file);
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile()) return null;
    const content = fs.readFileSync(full, { encoding: "utf-8" });
    return {
      file,
      basename: path.basename(file, ".md"),
      mtime: stat.mtimeMs,
      size: stat.size,
      // Own the strings: extractLinks returns slices of the note text, and a
      // slice keeps the whole note alive (see ownString in search.ts).
      outgoingLinks: extractLinks(content).wikilinks.map(detach),
      content,
    };
  } catch {
    return null;
  }
}

/** Copy a string so it does not retain its parent's buffer (V8 slices). */
function detach(value: string): string {
  return (" " + value).slice(1);
}

/** One transaction: the chunk's metadata rows and FTS rows together. */
function flushBatch(
  store: SqliteStore,
  docs: BatchDoc[],
  ignoreFingerprint: string,
): void {
  store.saveDiff(
    { upsert: docs, remove: [], ignoreFingerprint },
    { bulk: true },
  );
}

/**
 * Switch to WAL and fsync, rename the .partial file into place, then swap
 * CURRENT. Separate so the failure modes stay readable: everything before
 * the rename leaves a .partial the next build deletes.
 */
function commitGeneration(
  configPath: string,
  partial: string,
  gen: string,
): void {
  const dbPath = generationDbPath(configPath, gen);
  const fd = fs.openSync(partial, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(partial, dbPath);
  publishGeneration(configPath, gen);
}

// ── Child process ────────────────────────────────────────────────

/**
 * Lower this process's scheduling priority (the design's "niced").
 *
 * Best effort: a container without CAP_SYS_NICE refuses, and a build that
 * runs at normal priority is still correct.
 */
export function niceSelf(priority = 10): boolean {
  try {
    os.setPriority(priority);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run one build from CLI arguments: `--config <dir> --vault <dir>` plus an
 * optional `--chunk <n>`. Returns the process exit code.
 *
 * The child takes the build lock itself, so the lock's heartbeat belongs to
 * the process actually building — a parent that dies leaves a lock the next
 * build can prove stale, and a child that dies leaves one too.
 */
export function runBuildFromArgv(argv: readonly string[]): number {
  niceSelf();
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key.startsWith("--") || value === undefined) continue;
    args.set(key.slice(2), value);
  }
  const configPath = args.get("config");
  const vaultPath = args.get("vault");
  if (!configPath || !vaultPath) {
    process.stderr.write(
      "napkin: index build needs --config <dir> and --vault <dir>\n",
    );
    return 2;
  }
  const lock = acquireBuildLock(configPath);
  if (lock === null) {
    // Another process is building. Not an error: the caller waits for
    // CURRENT instead of starting a second build.
    process.stdout.write(JSON.stringify({ skipped: true }) + "\n");
    return 3;
  }
  const heartbeat = setInterval(
    () => lock.heartbeat(),
    BUILD_LOCK_HEARTBEAT_MS,
  );
  heartbeat.unref();
  try {
    const chunkArg = args.get("chunk");
    const result = buildSearchGeneration({
      configPath,
      vaultPath,
      chunk: chunkArg === undefined ? undefined : Number(chunkArg),
    });
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write("napkin: index build failed: " + message + "\n");
    return 1;
  } finally {
    clearInterval(heartbeat);
    lock.release();
  }
}

/**
 * Resolve the builder entry point and the loader arguments it needs.
 *
 * From source (tests, `--import tsx`) the entry is a .ts file and needs the
 * same loader; from the published package it is the compiled .js next to
 * this module. Resolved relative to this module, so it does not depend on
 * the caller's cwd.
 */
export function resolveBuildEntry(): { file: string; loader: string[] } {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const compiled = path.join(dir, "fts-build-entry.js");
  if (fs.existsSync(compiled)) return { file: compiled, loader: [] };
  return {
    file: path.join(dir, "fts-build-entry.ts"),
    loader: ["--import", "tsx"],
  };
}

/** Options of {@link spawnFtsBuild}. */
export interface SpawnBuildOptions {
  configPath: string;
  vaultPath: string;
  /** Heap cap in MB (default {@link BUILD_MAX_OLD_SPACE_MB}). */
  maxOldSpaceMb?: number;
  /** Give up after this long (default 5 minutes: a 40k-note build is ~10 s). */
  timeoutMs?: number;
}

/** What a spawned build produced. */
export interface SpawnBuildResult {
  /** Exit code, or null when the child was killed. */
  code: number | null;
  /** The child's stdout+stderr, capped. */
  output: string;
  /** True when the child exited 0 (a build happened). */
  built: boolean;
  /** True when another process held the lock (exit 3). */
  skipped: boolean;
}

/** The child's captured output is bounded: a build prints one JSON line. */
const MAX_CHILD_OUTPUT = 8 * 1024;

/**
 * The node arguments of the builder child.
 *
 * Exported so a measurement harness spawns EXACTLY what the product spawns
 * (an argv built by hand in a probe once measured a build without the
 * semi-space flag and reported 252 MB instead of 195 MB, #142).
 */
export function buildChildArgv(opts: SpawnBuildOptions): string[] {
  const { file, loader } = resolveBuildEntry();
  return [
    "--max-old-space-size=" + (opts.maxOldSpaceMb ?? BUILD_MAX_OLD_SPACE_MB),
    // A 16 MB semi-space caps the young generation: without it V8 doubles it
    // to 64 MB under the 256 MB cap, which was +57 MB of RSS on the owner
    // vault (#142).
    "--max-semi-space-size=16",
    ...loader,
    file,
    "--config",
    opts.configPath,
    "--vault",
    opts.vaultPath,
  ];
}

/** Spawn the builder child and wait for it. */
export function spawnFtsBuild(
  opts: SpawnBuildOptions,
): Promise<SpawnBuildResult> {
  const argv = buildChildArgv(opts);
  return new Promise((resolve) => {
    let output = "";
    const collect = (chunk: Buffer): void => {
      if (output.length >= MAX_CHILD_OUTPUT) return;
      output += chunk.toString("utf-8");
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, argv, {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      resolve({ code: null, output: message, built: false, skipped: false });
      return;
    }
    const timer = setTimeout(
      () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      },
      opts.timeoutMs ?? 5 * 60 * 1000,
    );
    timer.unref();
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        code: null,
        output: output + (error instanceof Error ? error.message : ""),
        built: false,
        skipped: false,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        output,
        built: code === 0,
        skipped: code === 3,
      });
    });
  });
}

/**
 * Start a build and do not wait for it: the big-diff path (#142), where the
 * previous generation keeps serving while the builder replaces it.
 *
 * Unref'd, so the host may exit while the child finishes the build; the
 * child then publishes CURRENT and the next search picks it up.
 */
export function spawnFtsBuildDetached(opts: SpawnBuildOptions): boolean {
  try {
    const child = spawn(process.execPath, buildChildArgv(opts), {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {
      // A failed background build is retried by the next search.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
