/**
 * The FTS5 search index (#142, #96 step 2): capability, layout, publishing.
 *
 * This module is the pieces of the store-v3 index that are NOT the SQLite
 * schema: detecting whether node:sqlite can build an FTS5 table at runtime,
 * turning a note into the five FTS columns, translating a query into an FTS5
 * MATCH expression, and the on-disk protocol that makes a generation
 * swapable by rename (CURRENT, build.lock, leases) plus the legacy-file
 * cleanup migration #142 asks for.
 *
 * ## Why a runtime check when engines already says 22.16
 *
 * engines is advisory: a host can run napkin on a Node it was not installed
 * for (a bundled binary, a global store built under an older Node,
 * --ignore-engines). FTS5 shipped in Node 22.16 (nodejs/node#57621), so the
 * floor moved with it — but a host that lands here without FTS5 must keep
 * working on the scan engine (the metadata store) with one warning, not fail.
 * hasFts5() probes the actual library, once per process.
 *
 * ## Layout
 *
 * <config>/cache/search-v3/ holds one database per published generation:
 *
 *   CURRENT                the published generation's id (atomic swap)
 *   build.lock             O_EXCL write lock of the process building
 *                          (pid, pid start time, heartbeat mtime)
 *   leases/<gen>.<pid>     a process holding <gen> open right now
 *   <gen>.db               a published generation
 *   <gen>.db.partial       a build in progress (renamed to <gen>.db on success)
 *
 * A generation is only ever REPLACED, never rewritten by a builder: the
 * builder writes '.partial', renames it into place and then swaps CURRENT.
 * A kill -9 at any point therefore leaves either the old CURRENT (and a stale
 * .partial that the next build deletes) or the new one — never a
 * half-written database that CURRENT points at.
 *
 * ## Leases
 *
 * Unlinking a database another process has open (with a live WAL) corrupts
 * its view, so an old generation is deleted only when no lease for it belongs
 * to a live pid. The lease files extend PR #140's in-process lease across
 * processes; the in-process one still decides when the connection closes.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { loadSqlite } from "./sqlite-loader.js";

/** The FTS5 tokenizer pinned by the schema. Stored in meta.tokenizer. */
export const FTS_TOKENIZER = "porter unicode61 remove_diacritics 2";

/** Columns of note_fts, in bm25 weight order (see fts-search). */
export const FTS_COLUMNS = ["title", "path", "meta", "body", "parts"] as const;

/** The cache subdirectory holding the generation databases. */
export const SEARCH_DIR = "search-v3";
/** Name of the pointer file inside SEARCH_DIR. */
export const CURRENT_FILE = "CURRENT";
/** Name of the cross-process build lock inside SEARCH_DIR. */
export const BUILD_LOCK_FILE = "build.lock";
/** Subdirectory of SEARCH_DIR holding per-generation leases. */
export const LEASE_DIR = "leases";

/**
 * Heartbeat interval of a live build lock.
 *
 * The heartbeat is a courtesy, not the staleness rule: the build is one
 * synchronous stage, so a timer can never fire inside it (#149 A1). The lock
 * is touched from inside the build loop instead, and staleness is decided by
 * pid liveness plus identity — an owner that is alive and whose pid still has
 * the recorded start time owns the lock, however long the build takes on a
 * loaded machine. A pid with a different start time is a reused pid, and
 * hours without a touch is debris: see {@link BUILD_LOCK_MAX_AGE_MS}.
 */
export const BUILD_LOCK_HEARTBEAT_MS = 2_000;
/**
 * A build lock whose heartbeat is older than this is stale even when its pid
 * is alive.
 *
 * Liveness alone is not identity: a builder killed by SIGKILL leaves a lock
 * naming a pid the kernel is free to reuse, and after a reboot a low pid can
 * belong to an unrelated long-lived process. Without this backstop such a
 * lock is "live" forever, `index build` prints built:false and exits 0, and
 * every search keeps serving the stale generation (#149 r2 N1). A live
 * builder touches its lock once per committed batch (seconds, not hours), so
 * this only ever fires on debris.
 */
export const BUILD_LOCK_MAX_AGE_MS = 2 * 60 * 60 * 1000;
/**
 * A .partial file untouched for this long is the debris of a killed build.
 *
 * A live builder's .partial is written on every committed batch, so it is
 * never this old; a takeover must never delete one that is. The cost of the
 * window is deliberate (#149 r2 N6): a build killed moments ago leaves a
 * .partial nobody can prove is dead, so it stays for up to five minutes and
 * the next build deletes it. Leaving it is free — CURRENT never points at a
 * .partial, so nothing serves it.
 */
export const PARTIAL_STALE_MS = 5 * 60 * 1000;
/** A parked (`.corrupt-*`) database is collected after this long. */
export const CORRUPT_TTL_MS = 24 * 60 * 60 * 1000;

/** index-v2.db (and search-cache.json) survive this long untouched. */
export const LEGACY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ── FTS5 capability ──────────────────────────────────────────────

let detected: boolean | null = null;
/** Test seam: force the capability on/off (null = detect for real). */
let forced: boolean | null = null;

/**
 * True when this process's SQLite can create an FTS5 table.
 *
 * Detected once: sqlite_compileoption_used('ENABLE_FTS5') answers for a build
 * that compiles it in, and the 'no such module' path catches a build that
 * does not (or one where FTS5 was compiled out but the option is reported).
 * Both are cheap; the result never changes within a process.
 */
export function hasFts5(): boolean {
  if (forced !== null) return forced;
  if (detected !== null) return detected;
  detected = detectFts5();
  return detected;
}

function detectFts5(): boolean {
  const sqlite = loadSqlite();
  if (sqlite === null) return false;
  let db: import("node:sqlite").DatabaseSync | undefined;
  try {
    db = new sqlite.DatabaseSync(":memory:");
    const row = db
      .prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled")
      .get() as { enabled: number } | undefined;
    if (Number(row?.enabled) === 1) return true;
    // Compiled out but reported? The module is only there if the table can be
    // created.
    db.exec("CREATE VIRTUAL TABLE temp.__fts5_probe USING fts5(x)");
    db.exec("DROP TABLE temp.__fts5_probe");
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // In-memory handle; nothing to flush.
    }
  }
}

/** Test seam: force the FTS5 capability (null restores detection). */
export function setFts5AvailableForTests(value: boolean | null): void {
  forced = value;
  if (value !== null) detected = null;
}

/** Test seam: forget the cached detection. */
export function resetFts5DetectionForTests(): void {
  forced = null;
  detected = null;
}

// ── Warnings (one per process) ───────────────────────────────────

const warned = new Set<string>();

/**
 * Emit a warning once per process.
 *
 * The no-FTS5 fallback has to be loud enough to explain a slow search and
 * quiet enough that a host searching 400 times prints it once.
 */
export function warnOnce(key: string, message: string): boolean {
  if (warned.has(key)) return false;
  warned.add(key);
  process.stderr.write("napkin: warning: " + message + "\n");
  return true;
}

/** Test seam: forget every warning already emitted. */
export function resetWarningsForTests(): void {
  warned.clear();
}

// ── Note → columns ───────────────────────────────────────────────

/** The five indexed columns of one note. */
export interface FtsColumns {
  title: string;
  path: string;
  meta: string;
  body: string;
  parts: string;
}

/** Letters, numbers, marks and private-use code points: what a token is. */
const TOKEN_RE = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;
/**
 * A letter or digit directly followed by a capital: the only place a
 * camelCase identifier can be split. The left side is not restricted to
 * lowercase, or an acronym handing over to a word (URLParser) would have no
 * signal at all.
 *
 * The scan is driven by SIGNALS, not by words. Iterating every word of a
 * note allocates a match array per word (1,300 per note on the owner vault),
 * which measured 5 s for 36,000 notes; a signal appears a few dozen times per
 * note, and the identifier around it is then sliced directly.
 */
const CAMEL_SIGNAL_RE = /[A-Za-z0-9](?=[A-Z])/g;

/** True for the characters an identifier is made of (A-Z, a-z, 0-9, _). */
function isIdentChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}
/** Bound on the parts column of ONE note, in characters. */
const PARTS_MAX_CHARS = 64 * 1024;
/**
 * Longest identifier segment copied into parts. A real identifier is short;
 * a 200k-character run of one case is a minified blob or a base64 payload,
 * and indexing it would both blow the bound and index noise.
 */
const MAX_PART_CHARS = 128;
/** Bound on the H1 scan, in lines. */
const H1_SCAN_LINES = 200;

/**
 * Split a note into the five FTS columns.
 *
 * - title: the basename plus the note's first H1 (an Obsidian basename is
 *   often an id, the H1 is the prose title);
 * - path: the folder segments, space separated (the separators are replaced
 *   before they reach the tokenizer so no path segment is read as one token);
 * - meta: the frontmatter block, verbatim;
 * - body: everything after the frontmatter;
 * - parts: the camelCase identifiers of the note, split in JS
 *   (searchVaultAsync → search vault async), because unicode61 cannot split
 *   an identifier with no separator. Only identifiers with an internal
 *   capital are copied and the column is bounded, so this stays small: a
 *   verbatim copy of a 1.7 MB note would double the write for no recall.
 */
export function ftsColumns(content: string, file: string): FtsColumns {
  const basename = path.basename(file, ".md");
  const dir = path.posix.dirname(file);
  const folder = dir === "." ? "" : dir.replaceAll("/", " ");
  const { meta, body } = splitFrontmatter(content);
  const h1 = firstHeading(body);
  const title = h1 === null ? basename : basename + " " + h1;
  // Collected in two passes instead of one concatenation: 'basename dir body'
  // would COPY the note (2.9 GB over an owner vault) just to run a regex over
  // it, which is the builder's largest avoidable allocation.
  const seen = new Set<string>();
  const tokens: string[] = [];
  const headingChars = collectCamel(basename + " " + folder, seen, tokens);
  collectCamel(body, seen, tokens, PARTS_MAX_CHARS - headingChars);
  return {
    title,
    path: folder,
    meta,
    body,
    parts: tokens.join(" "),
  };
}

/** Split a note into its frontmatter text and the rest (no YAML parse). */
export function splitFrontmatter(content: string): {
  meta: string;
  body: string;
} {
  if (!content.startsWith("---")) return { meta: "", body: content };
  const firstBreak = content.indexOf("\n");
  if (firstBreak < 0) return { meta: "", body: content };
  if (content.slice(0, firstBreak).trimEnd() !== "---") {
    return { meta: "", body: content };
  }
  // Scanned by index, not by splitting the note into lines: an 80 KB note is
  // 1,000 line strings, and the builder does this 36,000 times.
  let lineStart = firstBreak + 1;
  while (lineStart <= content.length) {
    const lineEnd = content.indexOf("\n", lineStart);
    const end = lineEnd === -1 ? content.length : lineEnd;
    const line = content.slice(lineStart, end).trimEnd();
    if (line === "---" || line === "...") {
      const metaEnd = Math.max(firstBreak + 1, lineStart - 1);
      return {
        meta: content.slice(firstBreak + 1, metaEnd),
        body: content.slice(end + 1),
      };
    }
    if (lineEnd === -1) break;
    lineStart = end + 1;
  }
  return { meta: "", body: content };
}

/** The note's first H1 line, or null. Scans at most H1_SCAN_LINES lines. */
export function firstHeading(body: string): string | null {
  const lines = body.split("\n", H1_SCAN_LINES + 1);
  for (const line of lines) {
    if (!line.startsWith("# ")) continue;
    const text = line.slice(2).trim();
    if (text !== "") return text;
  }
  return null;
}

/**
 * The camelCase identifiers of a note, split at case boundaries and
 * deduplicated, space separated and bounded by PARTS_MAX_CHARS.
 *
 * Only identifiers with an internal capital are considered: those are the
 * ones unicode61 cannot split, and copying the whole note here would double
 * the bytes the builder writes per note.
 */
export function camelParts(text: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  collectCamel(text, seen, out);
  return out.length === 0 ? "" : out.join(" ");
}

/**
 * Append the split identifiers of `text` to `out`, deduplicated through
 * `seen`, stopping once `maxChars` characters have been collected. Returns
 * the number of characters added, so a caller can share one budget across
 * several strings.
 */
function collectCamel(
  text: string,
  seen: Set<string>,
  out: string[],
  maxChars: number = PARTS_MAX_CHARS,
): number {
  let chars = 0;
  let full = maxChars <= 0;
  // End of the identifier the previous signal resolved to: every signal
  // inside it is the same identifier, and re-widening it was quadratic
  // (#149 F2: 105 s on a 200 KB base64 blob, on the host's loop).
  let consumedUntil = 0;
  for (const match of text.matchAll(CAMEL_SIGNAL_RE)) {
    if (full) break;
    const at = match.index;
    if (at < consumedUntil) continue;
    // Widen the signal to the identifier that contains it, at most
    // MAX_PART_CHARS either way: an identifier longer than that is a blob,
    // not a name, and the bound is what keeps one huge run linear.
    let start = at;
    let steps = 0;
    while (
      start > 0 &&
      steps < MAX_PART_CHARS &&
      isIdentChar(text.charCodeAt(start - 1))
    ) {
      start--;
      steps++;
    }
    let end = at + 1;
    steps = 0;
    while (
      end < text.length &&
      steps < MAX_PART_CHARS &&
      isIdentChar(text.charCodeAt(end))
    ) {
      end++;
      steps++;
    }
    consumedUntil = end;
    const ident = text.slice(start, end);
    if (ident.length < 2) continue;
    if (seen.has(ident)) continue;
    seen.add(ident);
    const parts = splitIdentifier(ident);
    if (parts.length < 2) continue;
    for (const part of parts) {
      if (part.length > MAX_PART_CHARS) continue;
      // The budget is checked per part: one long identifier must not blow the
      // bound before the outer loop can stop.
      if (chars >= maxChars) {
        full = true;
        break;
      }
      out.push(part);
      chars += part.length + 1;
    }
  }
  return chars;
}

/**
 * Split one identifier at its case boundaries: searchVaultAsync becomes
 * ["search","Vault","Async"], and an acronym hands over to a word
 * (URLParser becomes ["URL","Parser"]). Digits and lowercase stay with the
 * segment they follow, so utf8Decode becomes ["utf8","Decode"]. Underscores
 * are left for unicode61 to split.
 */
export function splitIdentifier(ident: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < ident.length; i++) {
    const ch = ident[i];
    const prev = i === 0 ? "" : ident[i - 1];
    const upper = ch >= "A" && ch <= "Z";
    const prevUpper = prev >= "A" && prev <= "Z";
    const next = i + 1 < ident.length ? ident[i + 1] : "";
    const nextLower = next >= "a" && next <= "z";
    // A boundary is: lower→upper, or an acronym handing over to a word.
    if (i > 0 && upper && (!prevUpper || nextLower)) {
      if (current !== "") parts.push(current);
      current = "";
    }
    current += ch;
  }
  if (current !== "") parts.push(current);
  return parts;
}

// ── Query translation ────────────────────────────────────────────

/** Groups per query, matching the design's cap. */
const MAX_QUERY_GROUPS = 32;
/**
 * Longest phrase that reaches the MATCH expression, in tokens.
 *
 * A quoted span is ONE group, so without a per-phrase cap the group bound
 * stopped bounding anything: a 20,000-word quoted query built an 80 KB MATCH
 * that took SQLite a second to reject (#149 r2 N3).
 */
const MAX_PHRASE_TOKENS = 32;
/**
 * Tokens per query, across all groups.
 *
 * Same number as the group cap: a query of N single-word groups already has N
 * tokens, so this only bites when quoted spans would otherwise multiply it.
 */
const MAX_QUERY_TOKENS = MAX_QUERY_GROUPS;
/** Shortest token that gets a prefix * on the last group. */
const MIN_PREFIX_TOKEN = 4;

/** One group of a query: a bare word, or a "quoted span" kept whole. */
export interface QueryGroup {
  text: string;
  quoted: boolean;
}

/**
 * Split a query into groups: whitespace-separated words, with a "quoted
 * span" kept as ONE group even when it holds spaces (#149 F5).
 *
 * An unbalanced quote is tolerated — the rest of the query becomes one quoted
 * group — because a search box must answer something rather than throw.
 */
export function splitQueryGroups(query: string): QueryGroup[] {
  const groups: QueryGroup[] = [];
  let i = 0;
  const n = query.length;
  while (i < n) {
    while (i < n && /\s/.test(query[i])) i++;
    if (i >= n) break;
    if (query[i] === '"') {
      const end = query.indexOf('"', i + 1);
      if (end === -1) {
        groups.push({ text: query.slice(i + 1), quoted: true });
        break;
      }
      groups.push({ text: query.slice(i + 1, end), quoted: true });
      i = end + 1;
      continue;
    }
    const start = i;
    while (i < n && !/\s/.test(query[i])) i++;
    groups.push({ text: query.slice(start, i), quoted: false });
  }
  return groups;
}

/**
 * Translate a user query into an FTS5 MATCH expression, or null when it has
 * no token to search for.
 *
 * This is the step-2 translation, enough to serve search.engine "fts": every
 * whitespace group becomes a phrase of its tokens, joined with OR, and the
 * last token of the last (unquoted) group gets a prefix star. The ranking PR
 * (#96 step 3) owns grouping, stopwords, bm25 weights and the fallback chain.
 *
 * A group's tokens go into ONE quoted string: '"alpha roadmap"', never
 * '("alpha" "roadmap")' — the second is FTS5's implicit AND and matches a
 * note that has the two words apart, so a quoted span would not be a phrase
 * at all (#149 r2 N2). Both sizes are bounded (MAX_PHRASE_TOKENS,
 * MAX_QUERY_TOKENS) so a pasted document cannot build a MATCH of megabytes
 * (#149 r2 N3).
 *
 * Safety: every token is quoted and can only hold letters, numbers, marks
 * and private-use code points — the pattern that produced it cannot emit a
 * quote, a brace or an FTS5 operator, so a user query can never inject MATCH
 * syntax, and joining tokens with a space inside one pair of quotes cannot
 * escape it either.
 */
export function translateFtsQuery(query: string): string | null {
  const groups = splitQueryGroups(query);
  const phrases: string[] = [];
  let lastTokens: string[] | null = null;
  let lastQuoted = false;
  let totalTokens = 0;
  for (let i = 0; i < groups.length && phrases.length < MAX_QUERY_GROUPS; i++) {
    const matched = groups[i].text.match(TOKEN_RE);
    if (matched === null || matched.length === 0) continue;
    const budget = MAX_QUERY_TOKENS - totalTokens;
    if (budget <= 0) break;
    const tokens = matched.slice(
      0,
      Math.min(matched.length, MAX_PHRASE_TOKENS, budget),
    );
    totalTokens += tokens.length;
    lastTokens = tokens;
    lastQuoted = groups[i].quoted;
    phrases.push('"' + tokens.join(" ") + '"');
  }
  if (lastTokens === null) return null;
  if (!lastQuoted) {
    const token = lastTokens[lastTokens.length - 1];
    if (token.length >= MIN_PREFIX_TOKEN && !/^\d+$/.test(token)) {
      phrases[phrases.length - 1] += "*";
    }
  }
  return phrases.map((p) => "(" + p + ")").join(" OR ");
}

// ── Generation layout ────────────────────────────────────────────

/** <config>/cache — shared with the legacy files and the overview store. */
export function cacheDir(configPath: string): string {
  return path.join(configPath, "cache");
}

/** <config>/cache/search-v3 — the generation directory. */
export function searchDir(configPath: string): string {
  return path.join(cacheDir(configPath), SEARCH_DIR);
}

/** Absolute path of one generation's database. */
export function generationDbPath(configPath: string, gen: string): string {
  return path.join(searchDir(configPath), gen + ".db");
}

/** Absolute path of the partial file a build writes before publishing. */
export function generationPartialPath(configPath: string, gen: string): string {
  return generationDbPath(configPath, gen) + ".partial";
}

/** Absolute path of the CURRENT pointer. */
export function currentFilePath(configPath: string): string {
  return path.join(searchDir(configPath), CURRENT_FILE);
}

/** Per-process counter: two builds in the same millisecond stay distinct. */
let generationCounter = 0;

/**
 * A fresh generation id: sortable by age, unique per process and call.
 *
 * The counter matters: the async path can spend two builds in one
 * millisecond, and two generations with one name would overwrite each
 * other's database.
 */
export function newGenerationId(now: number = Date.now()): string {
  generationCounter = (generationCounter + 1) % 0x100000;
  return (
    now.toString(36) + "-" + process.pid + "-" + generationCounter.toString(36)
  );
}

/**
 * The published generation's id, or null when nothing was ever published.
 *
 * The id is validated before use: it becomes a file name, so a CURRENT
 * written by something else must not point outside the generation directory.
 */
export function currentGeneration(configPath: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(currentFilePath(configPath), "utf-8").trim();
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(raw)) return null;
  if (raw.startsWith(".") || raw.includes("..")) return null;
  return resolveGenerationDb(configPath, raw) === null ? null : raw;
}

/**
 * The absolute path of a generation's database, or null when that name is
 * not a regular file inside the generation directory.
 *
 * The name check in {@link currentGeneration} cannot stop a SYMLINK: the name
 * is legal, but following it opened (and WAL-ified, and migrated) a database
 * outside the cache dir (#149 A3). Every path that opens a generation file
 * goes through here: lstat (never stat, which follows), a regular-file test,
 * and a realpath containment check.
 */
export function resolveGenerationDb(
  configPath: string,
  gen: string,
): string | null {
  const dir = searchDir(configPath);
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return null;
  }
  const file = path.join(dir, gen + ".db");
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    if (path.dirname(fs.realpathSync(file)) !== realDir) return null;
  } catch {
    return null;
  }
  return file;
}

/** Ensure the generation directory exists and the cache ignores itself. */
export function ensureSearchDir(configPath: string): void {
  fs.mkdirSync(searchDir(configPath), { recursive: true });
  const gitignore = path.join(cacheDir(configPath), ".gitignore");
  try {
    if (fs.readFileSync(gitignore, "utf-8") === "*\n") return;
  } catch {
    // Missing or unreadable — (re)write below.
  }
  try {
    fs.writeFileSync(gitignore, "*\n");
  } catch {
    // A read-only cache dir is handled by the caller (JsonStore fallback).
  }
}

/** fsync a file path (fsync needs a descriptor). */
function fsyncFile(file: string): void {
  const fd = fs.openSync(file, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** fsync a directory entry (best effort: not every filesystem allows it). */
function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Directory fsync is a durability nicety, not a requirement.
  }
}

/**
 * Publish <gen>.db: fsync it, atomically swap CURRENT onto it, then clean up
 * what the swap orphaned.
 *
 * Order matters. The database is fsynced BEFORE the pointer moves, so a crash
 * between the two leaves the previous generation published and the new one as
 * an unreferenced file (cleaned up later). The pointer swap itself is a
 * rename, so a reader sees either the old or the new id, never a torn one.
 */
export function publishGeneration(
  configPath: string,
  gen: string,
  opts: { cleanup?: boolean } = {},
): void {
  fsyncFile(generationDbPath(configPath, gen));
  const current = currentFilePath(configPath);
  const tmp = current + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, gen + "\n");
  fsyncFile(tmp);
  fs.renameSync(tmp, current);
  fsyncDir(searchDir(configPath));
  if (opts.cleanup === false) return;
  cleanupGenerations(configPath, gen);
  // Only a REAL build publishes the migration: the first empty generation a
  // process creates must not delete index-v2.db before it has been imported.
  cleanupLegacyFiles(configPath);
}

/**
 * Delete the debris of killed builds: .partial files nobody has written for
 * PARTIAL_STALE_MS.
 *
 * A live builder writes its .partial on every committed batch, so a fresh one
 * belongs to a build in progress — deleting it killed the owner at its rename
 * (#149 A1). Only a build that could prove the lock stale runs this at all.
 */
export function removeStalePartials(
  configPath: string,
  now: number = Date.now(),
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(searchDir(configPath));
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.includes(".db.partial")) continue;
    const file = path.join(searchDir(configPath), name);
    try {
      if (now - fs.statSync(file).mtimeMs < PARTIAL_STALE_MS) continue;
      fs.rmSync(file, { force: true });
      removed.push(name);
    } catch {
      // A transient ENOENT or another process's file: nothing to do.
    }
  }
  return removed;
}

/** True when pid is a live process (EPERM still means alive). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ── Leases ───────────────────────────────────────────────────────

function leaseDir(configPath: string): string {
  return path.join(searchDir(configPath), LEASE_DIR);
}

function leasePath(configPath: string, gen: string, pid: number): string {
  return path.join(leaseDir(configPath), gen + "." + pid);
}

/**
 * A process's start time (Linux `/proc/<pid>/stat` field 22), or null when
 * the platform has no procfs.
 *
 * A bare pid is not an identity: pids are reused, and a lease left by a dead
 * holder must not protect its generation forever once an unrelated process
 * inherits the number (#149 A6).
 *
 * Linux-only by design (#149 r2 N5): the macOS equivalent (`ps -o lstart=`)
 * is a process spawn, and this function is on the lease/lock read path of
 * every search that opens a store, so a spawn per read is not acceptable
 * there. On a platform without procfs this returns null, the callers skip the
 * identity check, and the age backstops cover the wedge instead
 * ({@link BUILD_LOCK_MAX_AGE_MS} for the build lock, the generation TTL for
 * leases).
 */
export function processStartTime(pid: number): string | null {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf-8");
    // The comm field may contain spaces and parentheses: count from the LAST
    // ')' and skip the state field, which is field 3.
    const close = stat.lastIndexOf(")");
    if (close === -1) return null;
    const fields = stat.slice(close + 2).split(" ");
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

/**
 * Record that this process holds gen open, so a publisher does not unlink a
 * database with a live reader. Idempotent; best effort (a read-only cache dir
 * must not fail a search).
 */
export function createLease(configPath: string, gen: string): void {
  try {
    fs.mkdirSync(leaseDir(configPath), { recursive: true });
    const start = processStartTime(process.pid) ?? "";
    fs.writeFileSync(
      leasePath(configPath, gen, process.pid),
      process.pid + " " + Date.now() + " " + start + "\n",
    );
  } catch {
    // No lease: a generation may be deleted later than ideal, never sooner.
  }
}

/** Drop this process's lease on gen (best effort). */
export function releaseLease(configPath: string, gen: string): void {
  try {
    fs.rmSync(leasePath(configPath, gen, process.pid), { force: true });
  } catch {
    // Already gone.
  }
}

/** The process start time a lease file recorded, or null. */
function readLeaseStartTime(file: string): string | null {
  try {
    const fields = fs.readFileSync(file, "utf-8").trim().split(/\s+/);
    return fields[2] ?? null;
  } catch {
    return null;
  }
}

/** Pids (other than ours) still holding gen open. */
export function liveLeasePids(configPath: string, gen: string): number[] {
  let names: string[];
  try {
    names = fs.readdirSync(leaseDir(configPath));
  } catch {
    return [];
  }
  const alive: number[] = [];
  for (const name of names) {
    if (!name.startsWith(gen + ".")) continue;
    const pid = Number(name.slice(gen.length + 1));
    if (!Number.isInteger(pid)) continue;
    // Reused pid: the lease recorded another process's start time.
    const recorded = readLeaseStartTime(path.join(leaseDir(configPath), name));
    const current = processStartTime(pid);
    if (recorded !== null && current !== null && recorded !== current) {
      try {
        fs.rmSync(path.join(leaseDir(configPath), name), { force: true });
      } catch {
        // Another process reaped it first.
      }
      continue;
    }
    if (!isPidAlive(pid)) {
      // Reap the stale lease along the way.
      try {
        fs.rmSync(path.join(leaseDir(configPath), name), { force: true });
      } catch {
        // Another process reaped it first.
      }
      continue;
    }
    if (pid !== process.pid) alive.push(pid);
  }
  return alive;
}

/**
 * Generations younger than this are never deleted without a lease.
 *
 * A reader creates its lease BEFORE it opens the database (see
 * SqliteStore.open), so this only covers the instant between resolving
 * CURRENT and writing the lease — no longer the whole open (#149 A6).
 */
const YOUNG_GENERATION_MS = 60 * 1000;

/**
 * Delete every generation except keep that no live pid holds.
 *
 * A young generation is left alone even without a lease: the window between
 * currentGeneration() returning a path and the reader writing its lease is
 * real, and losing that race would unlink the database it is about to open.
 */
export function cleanupGenerations(
  configPath: string,
  keep: string,
  now: number = Date.now(),
): string[] {
  const dir = searchDir(configPath);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  // One generation = one database AND its sidecars. The lease has to protect
  // all of them: unlinking the -wal of a database another process has open
  // loses the frames it has not checkpointed, which is the corruption the
  // lease exists to prevent (#149 A2).
  const byGeneration = new Map<string, string[]>();
  for (const name of names) {
    // Parked databases are collected by age, not by generation (see below).
    if (/\.corrupt-\d+$/.test(name)) continue;
    const match = /^([A-Za-z0-9._-]+)\.db(-wal|-shm)?$/.exec(name);
    if (match === null) continue;
    const list = byGeneration.get(match[1]);
    if (list === undefined) byGeneration.set(match[1], [name]);
    else list.push(name);
  }
  for (const [gen, files] of byGeneration) {
    if (gen === keep) continue;
    if (liveLeasePids(configPath, gen).length > 0) continue;
    let youngest = Number.POSITIVE_INFINITY;
    for (const name of files) {
      try {
        youngest = Math.min(
          youngest,
          fs.statSync(path.join(dir, name)).mtimeMs,
        );
      } catch {
        // A vanished sidecar cannot be young.
      }
    }
    if (now - youngest < YOUNG_GENERATION_MS) continue;
    for (const name of files) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
        removed.push(name);
      } catch {
        // Vanished or unreadable: the next publish retries.
      }
    }
  }
  // Parked databases (#149 F8): a busy open used to leave a `.corrupt-*` copy
  // of the whole index behind, and nothing ever collected it.
  for (const name of names) {
    if (!/\.corrupt-\d+$/.test(name)) continue;
    const full = path.join(dir, name);
    try {
      if (now - fs.statSync(full).mtimeMs < CORRUPT_TTL_MS) continue;
      fs.rmSync(full, { force: true });
      removed.push(name);
    } catch {
      // Vanished: nothing to collect.
    }
  }
  return removed;
}

/**
 * The migration #142 asks for, run after every publish:
 *
 *  - index-v1.db* goes as soon as a v3 generation exists: the v1 import in
 *    the store stops being reachable, and no released napkin writes it.
 *  - index-v2.db* and search-cache.json go only after seven days untouched,
 *    because a still-running older napkin may have them open and is the
 *    reason they still exist.
 */
export function cleanupLegacyFiles(
  configPath: string,
  now: number = Date.now(),
): string[] {
  const removed: string[] = [];
  const cache = cacheDir(configPath);
  const rm = (file: string): void => {
    try {
      fs.rmSync(file, { force: true });
      removed.push(file);
    } catch {
      // Busy or already gone.
    }
  };
  for (const suffix of ["", "-wal", "-shm"]) {
    rm(path.join(cache, "index-v1.db" + suffix));
  }
  const olderThanTtl = (file: string): boolean => {
    try {
      return now - fs.statSync(file).mtimeMs > LEGACY_TTL_MS;
    } catch {
      return false;
    }
  };
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = path.join(cache, "index-v2.db" + suffix);
    if (olderThanTtl(file)) rm(file);
  }
  const json = path.join(configPath, "search-cache.json");
  if (olderThanTtl(json)) rm(json);
  return removed;
}

// ── Build lock ───────────────────────────────────────────────────

/** What a build.lock file says (plus how long ago it was touched). */
export interface BuildLockInfo {
  path: string;
  pid: number;
  startedAt: number;
  /**
   * The owner's process start time, or null when the platform has none.
   *
   * A pid alone is not an identity (#149 r2 N1): the kernel reuses pids, so a
   * lock left by a SIGKILL'd builder can name an unrelated live process.
   */
  startTime: string | null;
  /** Age of the last heartbeat, in ms. */
  ageMs: number;
  stale: boolean;
}

/** A held build lock. */
export interface BuildLock extends BuildLockInfo {
  heartbeat(): void;
  release(): void;
}

/**
 * Read the build lock, or null when there is none.
 *
 * Unreadable content is reported as a stale lock owned by pid 0: a lock file
 * whose writer died before it could name an owner must not block the vault
 * forever. That is the FALLBACK writer's window now — the lock is normally
 * published with its owner already in it (see {@link publishLockFile}), so an
 * ownerless file here is debris, not a live build (#159).
 */
export function readBuildLock(
  configPath: string,
  now: number = Date.now(),
): BuildLockInfo | null {
  const file = path.join(searchDir(configPath), BUILD_LOCK_FILE);
  let stat: fs.Stats;
  let raw: string;
  try {
    stat = fs.statSync(file);
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
  let pid = 0;
  let startedAt = stat.mtimeMs;
  let startTime: string | null = null;
  try {
    const parsed = JSON.parse(raw) as {
      pid?: unknown;
      startedAt?: unknown;
      startTime?: unknown;
    };
    if (typeof parsed.pid === "number") pid = parsed.pid;
    if (typeof parsed.startedAt === "number") startedAt = parsed.startedAt;
    if (typeof parsed.startTime === "string") startTime = parsed.startTime;
  } catch {
    // A torn write: treated as stale below.
  }
  const ageMs = Math.max(0, now - stat.mtimeMs);
  // Liveness, not age: the build is one synchronous stage, so a heartbeat
  // timer cannot fire inside it and a short age rule declared a healthy 40 s
  // build (an E-core, #142's own measurement) stale and took the lock over —
  // which then deleted the live builder's .partial (#149 A1).
  let stale = pid <= 0 || !isPidAlive(pid);
  // A live pid is not a live builder: pid reuse (or a reboot that handed the
  // number to something else) makes a dead builder's lock look healthy, and
  // the vault then never builds again (#149 r2 N1).
  if (!stale && startTime !== null) {
    const current = processStartTime(pid);
    if (current !== null && current !== startTime) stale = true;
  }
  // Backstop for the platforms with no start time (and for anything else that
  // keeps a stale lock's pid alive): a real builder touches this file once per
  // committed batch, so hours of silence are debris (#149 r2 N1).
  if (!stale && ageMs > BUILD_LOCK_MAX_AGE_MS) stale = true;
  return { path: file, pid, startedAt, startTime, ageMs, stale };
}

/**
 * Take the cross-process build lock (O_EXCL), or null when a live build owns
 * it. A stale lock — dead pid, a pid whose start time is not the recorded
 * one, or no heartbeat for {@link BUILD_LOCK_MAX_AGE_MS} — is removed and the
 * acquisition retried.
 *
 * There is no takeover on a short age: a live build's lock is refreshed once
 * per committed batch (#149 A1), so a 30 s-old lock on a loaded machine is a
 * build, not debris.
 */
export function acquireBuildLock(
  configPath: string,
  now: number = Date.now(),
): BuildLock | null {
  ensureSearchDir(configPath);
  const file = path.join(searchDir(configPath), BUILD_LOCK_FILE);
  const owner = {
    pid: process.pid,
    startedAt: now,
    startTime: processStartTime(process.pid),
  };
  const payload = JSON.stringify(owner);
  for (let attempt = 0; attempt < LOCK_CREATE_ATTEMPTS; attempt++) {
    const outcome = publishLockFile(file, payload);
    if (outcome === "created-link" || outcome === "created-write") {
      reapLockTemps(configPath);
      // The lock is visible WITH its owner from here on: that is the whole
      // point of the link below, and what the test hook watches (#159).
      onLockPublishedForTests?.(
        file,
        outcome === "created-link" ? "link" : "write",
      );
      return {
        path: file,
        ...owner,
        ageMs: 0,
        stale: false,
        heartbeat() {
          try {
            const stamp = new Date();
            fs.utimesSync(file, stamp, stamp);
          } catch {
            // Lost the lock (removed as stale): the build still finishes.
          }
        },
        release() {
          try {
            const info = readBuildLock(configPath);
            // Only remove OUR lock: a takeover must not let the loser unlink
            // the winner's file.
            if (info !== null && info.pid === process.pid) {
              fs.rmSync(file, { force: true });
            }
          } catch {
            // Already gone.
          }
        },
      };
    }
    if (outcome === "failed") return null;
    const info = readBuildLock(configPath, now);
    if (info === null) continue;
    if (!info.stale) return null;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Another process removed it first; retry the create.
    }
  }
  return null;
}

/**
 * Attempts of the create loop: removing a stale lock it found counts as one.
 */
const LOCK_CREATE_ATTEMPTS = 3;

/** How a lock create ended: the file's owner is in it either way. */
type LockCreate = "created-link" | "created-write" | "held" | "failed";

/**
 * Create the lock file with its owner already in it.
 *
 * `open(path, "wx")` and the write naming the owner are two syscalls, and in
 * between the lock exists and says nothing — which {@link readBuildLock}, by
 * design, calls a stale lock owned by pid 0. A second cold start that read
 * there unlinked a LIVE builder's lock and that builder then exited 1 with
 * "lost the build lock: another process took it over" (#159). Writing the
 * owner to a temp file and hardlinking it into place makes the link both the
 * exclusive create (EEXIST while the lock is held) and the publication, so no
 * reader can ever observe an ownerless lock.
 */
function publishLockFile(file: string, payload: string): LockCreate {
  const tmp =
    file + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  try {
    fs.writeFileSync(tmp, payload);
    try {
      fs.linkSync(tmp, file);
      return "created-link";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "held";
      // Any other failure means this filesystem will not hardlink (EPERM,
      // EOPNOTSUPP, ENOSYS, EXDEV…), so it keeps the create-then-write of
      // before: the window comes back there, but the vault still builds. A
      // create that fails for the real reason (ENOSPC, EROFS, EACCES) fails
      // here too and the acquisition returns null, exactly as it does today.
      try {
        fs.writeFileSync(file, payload, { flag: "wx" });
        return "created-write";
      } catch (fallback) {
        return (fallback as NodeJS.ErrnoException).code === "EEXIST"
          ? "held"
          : "failed";
      }
    }
  } catch {
    return "failed";
  } finally {
    try {
      // Only a kill inside these two syscalls leaves the temp behind; the
      // next acquisition reaps it (see {@link reapLockTemps}).
      fs.rmSync(tmp, { force: true });
    } catch {
      // Nothing to remove.
    }
  }
}

/**
 * Delete lock temps whose writer is gone.
 *
 * A writer unlinks its temp right after the link that publishes the lock, so
 * a temp file is the debris of a writer killed in that window — or of a
 * filesystem on the fallback path. A live pid's temp is left alone: the
 * process is between its write and its link.
 */
function reapLockTemps(configPath: string): void {
  const prefix = BUILD_LOCK_FILE + ".tmp-";
  let names: string[];
  try {
    names = fs.readdirSync(searchDir(configPath));
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const pid = Number(name.slice(prefix.length).split("-")[0]);
    if (pid === process.pid || isPidAlive(pid)) continue;
    try {
      fs.rmSync(path.join(searchDir(configPath), name), { force: true });
    } catch {
      // Another process's reaper got it first.
    }
  }
}

/** True when the build lock is still ours (nothing took it over). */
export function ownsBuildLock(
  configPath: string,
  pid: number = process.pid,
): boolean {
  const info = readBuildLock(configPath);
  return info !== null && info.pid === pid && !info.stale;
}

/** Test seam: drop the build lock file. */
export function clearBuildLockForTests(configPath: string): void {
  try {
    fs.rmSync(path.join(searchDir(configPath), BUILD_LOCK_FILE), {
      force: true,
    });
  } catch {
    // Nothing to clear.
  }
}

/** Test seam: called the instant the lock file is visible with its owner. */
let onLockPublishedForTests:
  | ((file: string, how: "link" | "write") => void)
  | null = null;

/**
 * Test seam: observe the instant `build.lock` becomes visible.
 *
 * The hook runs after the create and before the lock is returned, so what it
 * can read is exactly what a second process can read at the same moment: a
 * lock WITH its owner, never an empty file (#159). `how` says which create
 * ran, so a test can tell the hardlink (atomic) from the fallback (not).
 */
export function setBuildLockPublishedHookForTests(
  hook: ((file: string, how: "link" | "write") => void) | null,
): void {
  onLockPublishedForTests = hook;
}
