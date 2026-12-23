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

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { listFiles } from "./files.js";
import {
  acquireBuildLock,
  BUILD_LOCK_HEARTBEAT_MS,
  currentGeneration,
  ensureSearchDir,
  generationDbPath,
  generationPartialPath,
  newGenerationId,
  ownsBuildLock,
  publishGeneration,
  removeStalePartials,
  resolveGenerationDb,
} from "./fts-index.js";
import { loadIgnorer } from "./ignore.js";
import { wikilinksFromText } from "./markdown.js";
import { loadSqlite } from "./sqlite-loader.js";
import { SqliteStore } from "./sqlite-store.js";

/** Notes written per transaction (the design's 500). */
export const BUILD_CHUNK = 500;

/**
 * Note text held by one transaction, in UTF-8 bytes.
 *
 * The note cap alone does not bound a batch: 500 notes of a few MB are a GB.
 * A batch closes on whichever bound is hit first, so the build's peak is one
 * batch plus the note being read (#149 A4).
 *
 * Measured with `Buffer.byteLength`, not with `String.length`: the latter
 * counts UTF-16 code units, so this "byte" budget was really 8-16 MB of text
 * depending on the note (#149 r2 N6).
 */
export const BUILD_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Largest slice of one note that reaches the index.
 *
 * A note can be a generated dump or an embedded blob; indexing it whole put
 * the child's peak at 1.8 GB on a 400 MB note (#149 A4). The head plus a
 * marker keeps such a note findable by its title and opening text, and the
 * metadata row (mtime, size) is unchanged — the note still appears in results.
 */
export const FTS_MAX_NOTE_BYTES = 4 * 1024 * 1024;

/** Heap cap of the builder child, in MB. */
export const BUILD_MAX_OLD_SPACE_MB = 256;

/**
 * How long a failed build is remembered, in ms.
 *
 * A vault that cannot build (a permission problem, a broken note, no disk)
 * must not be re-walked on every search: the scan engine answers meanwhile
 * and the next attempt is a minute later (#149 A5).
 */
export const BUILD_FAILURE_BACKOFF_MS = 60_000;

let lastBuildFailureAt = 0;
let inProcessBuilds = false;

/** Record that a build attempt failed (see {@link buildBackoffActive}). */
export function noteBuildFailure(now: number = Date.now()): void {
  lastBuildFailureAt = now;
}

/** True while a recent failed build suppresses another attempt. */
export function buildBackoffActive(now: number = Date.now()): boolean {
  return (
    lastBuildFailureAt !== 0 &&
    now - lastBuildFailureAt < BUILD_FAILURE_BACKOFF_MS
  );
}

/**
 * Allow builds in THIS process — the one-shot CLI only.
 *
 * A CLI exits after its command, so an in-process build costs nothing it was
 * not already paying for. A long-lived host (the SDK, pi-napkin) must never
 * build inline: the walk and the note text land in the host's heap and freeze
 * its loop for the length of a build (#149 A5). Opt-in, from main.ts.
 */
export function allowInProcessBuilds(): void {
  inProcessBuilds = true;
}

/** True when this process may build inline (see {@link allowInProcessBuilds}). */
export function inProcessBuildsAllowed(): boolean {
  return inProcessBuilds;
}

/** Test seam: restore the default policy and forget a recorded failure. */
export function resetBuildPolicyForTests(): void {
  inProcessBuilds = false;
  lastBuildFailureAt = 0;
}

/** A finished build. */
export interface BuildResult {
  gen: string;
  dbPath: string;
  notes: number;
  /** Notes whose indexed text was capped at {@link FTS_MAX_NOTE_BYTES}. */
  truncated: number;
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
  /**
   * Touch the build lock. Called after every committed batch because the
   * build is one synchronous stage: a setInterval can never fire inside it,
   * so an idle timer would let a takeover believe the build died (#149 A1).
   */
  heartbeat?: () => void;
  /**
   * Still the lock owner? Checked after every batch and before the publish,
   * so a build that lost a (correctly or incorrectly) reclaimed lock never
   * publishes over the winner (#149 A1).
   */
  isLockOwner?: () => boolean;
  /** Publish even when the walk found no notes (tests, an empty vault). */
  allowEmpty?: boolean;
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
  // .partial still on disk is the debris of a killed build — and a stale one
  // is old, because a live builder writes its own on every batch. Deleting a
  // young .partial killed the live owner at its rename (#149 A1).
  removeStalePartials(configPath);
  // What the generation being replaced holds, for the empty-walk guard.
  const published = publishedNoteCount(configPath);

  const { ignorer, fingerprint } = loadIgnorer(vaultPath, configPath);
  const files = listFiles(vaultPath, { ext: "md", ignore: ignorer });
  const gen = newGenerationId();
  const partial = generationPartialPath(configPath, gen);
  const store = SqliteStore.openAt(configPath, partial, "OFF");
  if (store === null)
    throw new Error("cannot create the search index database");

  let notes = 0;
  let truncated = 0;
  try {
    // One batch at a time, read as the loop reaches it: the walk never holds
    // the vault, only the batch being written (#149 A4, A11).
    for (const batch of noteBatches(vaultPath, files, chunkSize)) {
      store.saveDiff(
        { upsert: batch.docs, remove: [], ignoreFingerprint: fingerprint },
        { bulk: true },
      );
      notes += batch.docs.length;
      truncated += batch.truncated;
      opts.onProgress?.({ notes, total: files.length });
      // The lock heartbeat and the ownership check live HERE: a timer cannot
      // run inside this loop (#149 A1).
      opts.heartbeat?.();
      if (opts.isLockOwner !== undefined && !opts.isLockOwner()) {
        throw new Error("lost the build lock: another process took it over");
      }
    }
    if (
      notes === 0 &&
      !opts.allowEmpty &&
      published !== null &&
      published > 0
    ) {
      // A walk that found nothing must not replace a generation that holds
      // notes: a wrong --vault or a broken ignore rule would otherwise wipe
      // every result the vault has (#149 F4).
      throw new Error(
        "refusing to publish an empty index over " +
          published +
          " indexed notes: the vault walk found no notes",
      );
    }
    // Verify, then claim: markFtsComplete refuses to publish when a note is
    // missing its FTS row, so a build that silently skipped notes can never
    // be served as complete.
    store.finalizeBuild();
  } catch (error) {
    store.close();
    // Our own debris, not the next build's: remove the partial we just wrote.
    try {
      fs.rmSync(partial, { force: true });
    } catch {
      // A leftover partial is collected by age on the next build.
    }
    throw error;
  } finally {
    try {
      store.close();
    } catch {
      // Already closed by the catch above.
    }
  }

  commitGeneration(configPath, partial, gen, opts.isLockOwner);
  const dbPath = generationDbPath(configPath, gen);
  let bytes = 0;
  try {
    bytes = fs.statSync(dbPath).size;
  } catch {
    // A vanished file is reported by the caller's own stat.
  }
  return {
    gen,
    dbPath,
    notes,
    truncated,
    bytes,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * The published generation's note count, or null when it cannot be read.
 *
 * Used only to refuse publishing an empty walk over a generation that has
 * notes; an unreadable CURRENT is not a reason to block a build.
 */
function publishedNoteCount(configPath: string): number | null {
  const gen = currentGeneration(configPath);
  if (gen === null) return null;
  const dbPath = resolveGenerationDb(configPath, gen);
  if (dbPath === null) return null;
  const sqlite = loadSqlite();
  if (sqlite === null) return null;
  let db: import("node:sqlite").DatabaseSync | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const row = db.prepare("SELECT COUNT(*) AS n FROM files").get() as
      | { n: number }
      | undefined;
    return typeof row?.n === "number" ? row.n : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Read-only handle.
    }
  }
}

/** One note's row, held only until its chunk commits. */
interface BatchDoc {
  file: string;
  basename: string;
  mtime: number;
  size: number;
  outgoingLinks: string[];
  content: string;
  /** The indexed text is the note's head, not the whole note. */
  truncated: boolean;
}

/** One transaction's worth of notes, produced lazily by the walk. */
interface NoteBatch {
  docs: BatchDoc[];
  truncated: number;
}

/**
 * Read the vault one batch at a time.
 *
 * The batch is the unit a transaction needs, and it closes on notes OR bytes:
 * the note cap alone would still let 500 links-of-a-few-MB make a batch of a
 * gigabyte (#149 A4).
 */
function* noteBatches(
  vaultPath: string,
  files: readonly string[],
  maxNotes: number,
): Generator<NoteBatch> {
  let docs: BatchDoc[] = [];
  let bytes = 0;
  let truncated = 0;
  for (const file of files) {
    const doc = readNote(vaultPath, file);
    if (doc === null) continue;
    docs.push(doc);
    bytes += Buffer.byteLength(doc.content, "utf-8");
    if (doc.truncated) truncated += 1;
    if (docs.length >= maxNotes || bytes >= BUILD_CHUNK_BYTES) {
      yield { docs, truncated };
      docs = [];
      bytes = 0;
      truncated = 0;
    }
  }
  if (docs.length > 0) yield { docs, truncated };
}

/** Read one note and its stat, or null when it vanished mid-build. */
function readNote(vaultPath: string, file: string): BatchDoc | null {
  const full = path.join(vaultPath, file);
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile()) return null;
    const { content, truncated, wikilinks } = readNoteText(full, stat.size);
    return {
      file,
      basename: path.basename(file, ".md"),
      mtime: stat.mtimeMs,
      size: stat.size,
      // Own the strings: the parser returns slices of the note text, and a
      // slice keeps the whole note alive (see ownString in search.ts).
      outgoingLinks: wikilinks.map(detach),
      content,
      truncated,
    };
  } catch {
    return null;
  }
}

/** Bytes per read in the streaming pass over an oversized note. */
const LINK_STREAM_CHUNK_BYTES = 1024 * 1024;
/**
 * Longest `[[…` fragment carried from one chunk to the next, in bytes.
 *
 * A wikilink target that does not fit here is not a link any reader can
 * follow; the bound is what keeps the carry buffer from growing with a note
 * that opens a bracket and never closes it.
 */
const LINK_CARRY_BYTES = 4096;

/** The two bytes that open a wikilink. */
const WIKI_OPEN = Buffer.from("[[");
/** The two bytes that close one. */
const WIKI_CLOSE = Buffer.from("]]");

/** One note's indexed text, its truncation flag, and every wikilink in it. */
interface NoteText {
  content: string;
  truncated: boolean;
  wikilinks: string[];
}

/**
 * The note's text, capped at {@link FTS_MAX_NOTE_BYTES}, plus its wikilinks.
 *
 * The cap applies to the INDEXED BODY only. Links are metadata, and a link
 * past the cap still belongs in the graph: dropping it made a cold build and
 * the scan path disagree about a big note's backlinks (#149 r2 N4). So an
 * oversized note is walked once, in chunks: the first 4 MiB become the body
 * (head plus a marker, so the indexed text says why it stops) and the whole
 * file is scanned for link BRACKETS as bytes — ASCII never occurs inside a
 * UTF-8 multi-byte sequence, so a byte scan cannot split a code point — with
 * only the `[[…]]` slices decoded. No whole-note string and no whole-note
 * decoding: decoding 400 MB of text just to find links cost 85 MB of young
 * garbage on the reviewer's probe (#149 r2 N4).
 */
function readNoteText(fullPath: string, size: number): NoteText {
  if (size <= FTS_MAX_NOTE_BYTES) {
    const content = fs.readFileSync(fullPath, { encoding: "utf-8" });
    return { content, truncated: false, wikilinks: wikilinksFromText(content) };
  }
  const fd = fs.openSync(fullPath, "r");
  try {
    const headBuffer = Buffer.allocUnsafe(FTS_MAX_NOTE_BYTES);
    const buffer = Buffer.allocUnsafe(LINK_STREAM_CHUNK_BYTES);
    const wikilinks: string[] = [];
    let headRead = 0;
    let carry: Buffer | null = null;
    let position = 0;
    while (position < size) {
      const read = fs.readSync(
        fd,
        buffer,
        0,
        LINK_STREAM_CHUNK_BYTES,
        position,
      );
      if (read <= 0) break;
      position += read;
      if (headRead < FTS_MAX_NOTE_BYTES) {
        const take = Math.min(read, FTS_MAX_NOTE_BYTES - headRead);
        buffer.copy(headBuffer, headRead, 0, take);
        headRead += take;
      }
      const window =
        carry === null
          ? buffer.subarray(0, read)
          : Buffer.concat([carry, buffer.subarray(0, read)]);
      // The carried fragment belongs to the front of this chunk: a link split
      // across two reads is parsed once, whole.
      carry = scanWikilinkBytes(window, wikilinks);
    }
    return {
      content:
        headBuffer.subarray(0, headRead).toString("utf-8") +
        "\n[note truncated for the search index]\n",
      truncated: true,
      wikilinks,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Push every complete wikilink in `window` onto `out` and return the tail
 * that may continue in the next chunk (an unterminated `[[…`, or a lone
 * trailing `[`), or null when nothing dangles.
 *
 * The candidate slices go through the same parser as a whole note, so an
 * alias, a heading ref and the trimming rules are not duplicated here.
 */
function scanWikilinkBytes(window: Buffer, out: string[]): Buffer | null {
  let pos = 0;
  for (;;) {
    const open = window.indexOf(WIKI_OPEN, pos);
    if (open === -1) {
      // A trailing `[` is half of a `[[` in the next read. Copied, not a
      // view: the caller reuses the read buffer, and a subarray would see the
      // next chunk's bytes before they are concatenated.
      return window[window.length - 1] === 0x5b
        ? Buffer.from(window.subarray(window.length - 1))
        : null;
    }
    const close = window.indexOf(WIKI_CLOSE, open + 2);
    if (close === -1) {
      return Buffer.from(
        window.subarray(open, Math.min(open + LINK_CARRY_BYTES, window.length)),
      );
    }
    const candidate = window.subarray(open, close + 2).toString("utf-8");
    for (const link of wikilinksFromText(candidate)) out.push(link);
    pos = close + 2;
  }
}

/** Copy a string so it does not retain its parent's buffer (V8 slices). */
function detach(value: string): string {
  return (" " + value).slice(1);
}

/**
 * Switch to WAL and fsync, rename the .partial file into place, then swap
 * CURRENT. Separate so the failure modes stay readable: everything before
 * the rename leaves a .partial the next build deletes.
 *
 * The lock ownership is re-checked HERE, the last moment before the swap: a
 * builder that lost its lock (a takeover decided the pid was dead, or a human
 * removed the file) must not publish over whoever holds it now (#149 A1).
 */
function commitGeneration(
  configPath: string,
  partial: string,
  gen: string,
  isLockOwner?: () => boolean,
): void {
  if (isLockOwner !== undefined && !isLockOwner()) {
    throw new Error("lost the build lock: refusing to publish");
  }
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
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const value = argv[i + 1];
    // A flag has no value: `--progress` before another `--` (or at the end).
    if (value === undefined || value.startsWith("--")) {
      flags.add(key.slice(2));
      continue;
    }
    args.set(key.slice(2), value);
    i++;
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
    const progress = flags.has("progress");
    const result = buildSearchGeneration({
      configPath,
      vaultPath,
      chunk: chunkArg === undefined ? undefined : Number(chunkArg),
      // One line per committed batch: a parent that watches the build (or a
      // test that must kill it BETWEEN batches) needs to know that a
      // transaction landed, not guess from a file's size.
      onProgress: progress
        ? ({ notes }) => {
            process.stdout.write(JSON.stringify({ progress: notes }) + "\n");
          }
        : undefined,
      // The timer above cannot fire inside the synchronous build; the loop
      // touches the lock per batch (#149 A1).
      heartbeat: () => lock.heartbeat(),
      isLockOwner: () => ownsBuildLock(configPath),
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
  /** Notes per transaction (tests shrink it so a kill lands mid-build). */
  chunk?: number;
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
  return childArgv(opts, []);
}

/** The node arguments of the refresh child (the builder, in refresh mode). */
export function refreshChildArgv(opts: SpawnBuildOptions): string[] {
  return childArgv(opts, ["--refresh"]);
}

/** The node arguments every index child shares. */
function childArgv(
  opts: SpawnBuildOptions,
  extra: readonly string[],
): string[] {
  const { file, loader } = resolveBuildEntry();
  return [
    "--max-old-space-size=" + (opts.maxOldSpaceMb ?? BUILD_MAX_OLD_SPACE_MB),
    // A 16 MB semi-space caps the young generation: without it V8 doubles it
    // to 64 MB under the 256 MB cap, which was +57 MB of RSS on the owner
    // vault (#142).
    "--max-semi-space-size=16",
    ...loader,
    file,
    ...extra,
    "--config",
    opts.configPath,
    "--vault",
    opts.vaultPath,
    ...(opts.chunk === undefined ? [] : ["--chunk", String(opts.chunk)]),
  ];
}

/**
 * Spawn ONE background index refresh and return without waiting (#188).
 *
 * The child walks the vault, diffs it against the published generation and
 * applies the result, under the builder's own lock. It is detached and
 * unref'd on purpose: the host that asked for it gets nothing back, so a
 * one-shot process (`pi -p`, a script) may exit with the refresh still
 * running, and a search never waits for maintenance work. Costs one node
 * start (~40 ms) per host, not per search — the caller schedules at most one
 * per freshness window.
 */
export function spawnIndexRefreshDetached(opts: SpawnBuildOptions): boolean {
  try {
    const child = spawn(process.execPath, refreshChildArgv(opts), {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {
      // A failed refresh is retried by the next host that asks for one.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn the builder child and BLOCK until it exits — the sync API's fallback
 * when this process is not allowed to build inline (#149 A5).
 *
 * Blocking is inherent to a synchronous call; what it must not be is the
 * host's OWN memory and OOM. The child keeps the heap cap and the isolation,
 * and `timeoutMs` bounds it so a hostile vault cannot hang the caller.
 */
export function spawnFtsBuildSync(opts: SpawnBuildOptions): SpawnBuildResult {
  const result = spawnSync(process.execPath, buildChildArgv(opts), {
    stdio: "pipe",
    encoding: "utf-8",
    timeout: opts.timeoutMs ?? 5 * 60 * 1000,
    maxBuffer: MAX_CHILD_OUTPUT,
  });
  const output =
    (result.stdout ?? "") +
    (result.stderr ?? "") +
    (result.error === undefined ? "" : String(result.error));
  return {
    code: result.status,
    output,
    built: result.status === 0,
    skipped: result.status === 3,
  };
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
