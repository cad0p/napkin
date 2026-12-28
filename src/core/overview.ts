import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../utils/config.js";
import { listFiles } from "../utils/files.js";
import { parseFrontmatter } from "../utils/frontmatter.js";
import { type Ignorer, loadIgnorer } from "../utils/ignore.js";
import { extractHeadings, extractTags } from "../utils/markdown.js";
import {
  dropOldFoldersCache,
  loadOverviewCache,
  OVERVIEW_CACHE_VERSION,
  saveOverviewCache,
} from "../utils/overview-cache.js";
import {
  createOverviewStore,
  FolderRowsBuilder,
  isOverviewStoreBusy,
  isOverviewStoreCorrupt,
  ORD_GAP,
  SqliteOverviewStore,
  type StoredFolderRow,
  type StoredNoteMeta,
  type StoredNoteRecord,
  waitForOverviewStore,
} from "../utils/overview-store.js";
import {
  folderDepth,
  folderKeywordTokens,
  stripNoise,
  termFlags,
  tokenize,
} from "../utils/overview-terms.js";

export interface OverviewFolder {
  path: string;
  notes: number;
  keywords: string[];
  tags: string[];
  /** Number of subfolders rolled up into this row (homogeneous-sibling collapse). */
  collapsedFolders?: number;
}

export interface VaultOverview {
  context?: string;
  overview: OverviewFolder[];
  /** Present only when maxRows capped the listing; rows/notes of dropped entries. */
  truncated?: { rows: number; notes: number };
  warnings?: string[];
  /** Set when the overview's database failed in this run; never cached. */
  problem?: OverviewProblem;
}

export interface OverviewProblem {
  /**
   * rebuilt: the stored data was unusable and was built again; all is well.
   * outdated: another process holds the database, so this is the last saved
   * overview.
   * unsaved: the overview is current, but the next change builds it all again.
   */
  state: "rebuilt" | "outdated" | "unsaved";
  /** The error, as the database gave it. */
  reason: string;
}

// Homogeneous-sibling collapse: parents with at least this many children
// whose term distributions are at least this similar (mean pairwise cosine
// over top terms) are rendered as a single aggregate row. Tuned against a
// corpus of real-world agent vaults — imported document dumps sit at ~0.15–0.25
// similarity, curated folder structures below ~0.05.
const COLLAPSE_MIN_CHILDREN = 5;
const COLLAPSE_SIMILARITY = 0.15;
const COLLAPSE_COSINE_TOP_TERMS = 60;
const COLLAPSE_PAIRWISE_CAP = 20;
/** Notes tokenized per SQL interning round of a whole-folder build (#131). */
let COLD_BATCH = 256;
/** A batch closes early once it holds this many distinct terms: the batch
 *  map is the cold build's largest live structure, and V8 sizes the next
 *  heap limit as a multiple of the live set. */
let COLD_BATCH_TERMS = 1 << 16;

/** Test seam: whole-folder batch bounds (notes, distinct terms); no
 *  arguments restores the defaults. */
export function setOverviewColdBatchForTests(
  notes = 256,
  terms = 1 << 16,
): void {
  // A bound of 0 would never close a batch with anything in it.
  COLD_BATCH = Math.max(1, notes);
  COLD_BATCH_TERMS = Math.max(1, terms);
}
const FRONTMATTER_RE = /^---[\s\S]*?---\n?/;
const ATX_HEADING_LINE_RE = /^#{1,6}\s+.+$/gm;
const WIKILINK_ONLY_RE = /^\[\[[^\]]+(?:\|[^\]]+)?\]\]$/;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;

/**
 * Term → occurrence count for one text, from a single tokenize() pass.
 * Unigrams are inserted before bigrams, each in first-occurrence order —
 * the same insertion order occurrence-wise accumulation produced, so
 * downstream keyword tie-breaking (stable sort over Map order) is unchanged.
 */
function termCounts(text: string): Map<string, number> {
  const tokens = tokenize(text);
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const bigram = `${tokens[i]} ${tokens[i + 1]}`;
    counts.set(bigram, (counts.get(bigram) || 0) + 1);
  }
  return counts;
}

/** Merge per-text counts into an accumulator, scaled by an integer weight. */
function mergeCounts(
  target: Map<string, number>,
  counts: Map<string, number>,
  weight: number,
): void {
  for (const [term, count] of counts) {
    target.set(term, (target.get(term) || 0) + count * weight);
  }
}

function shouldSkipOverviewFile(
  file: string,
  folder: string,
  templatesFolder: string,
): boolean {
  const basename = path.basename(file);
  const topLevelFolder = folder === "/" ? "" : folder.split("/")[0];

  return (
    topLevelFolder === templatesFolder ||
    (folder === "/" && basename === "NAPKIN.md") ||
    basename === "_about.md"
  );
}

function frontmatterText(properties: Record<string, unknown>): string[] {
  const values: string[] = [];

  const visit = (value: unknown) => {
    if (typeof value === "string") values.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
  };

  for (const [key, value] of Object.entries(properties)) {
    if (key === "title" || key === "tags") continue;
    visit(value);
  }

  return values.filter((value) => {
    const trimmed = value.trim();
    return (
      trimmed.length > 0 &&
      !WIKILINK_ONLY_RE.test(trimmed) &&
      !ISO_DATE_PREFIX_RE.test(trimmed)
    );
  });
}

function markdownBodyText(content: string): string {
  return content.replace(FRONTMATTER_RE, "").replace(ATX_HEADING_LINE_RE, "");
}

function isCandidateKeyword(
  term: string,
  tf: number,
  folderTokens: Set<string>,
  headingLineCount: Map<string, number>,
  headingOnly: Set<string>,
): boolean {
  if (term.includes(" ")) {
    const [a, b] = term.split(" ");
    if (tf < 2 || a === b) return false;
  } else if (folderTokens.has(term)) {
    return false;
  }

  // Require corroboration: real keywords either appear outside headings or in
  // multiple heading lines. Single heading-only terms are usually section labels.
  // Every candidate term comes from `tf`, and `headingOnly` is exactly the
  // subset of `tf` with no non-heading occurrence, so this is the same test
  // the old full key-set membership was — without materializing that set
  // (2.7M entries on a real vault) per folder.
  return !headingOnly.has(term) || (headingLineCount.get(term) || 0) >= 2;
}

function groupFilesByFolder(
  files: string[],
  templatesFolder: string,
): Map<string, string[]> {
  const folderFiles = new Map<string, string[]>();

  for (const file of files) {
    const dir = path.dirname(file);
    const folder = dir === "." ? "/" : dir;
    if (shouldSkipOverviewFile(file, folder, templatesFolder)) continue;

    if (!folderFiles.has(folder)) folderFiles.set(folder, []);
    folderFiles.get(folder)?.push(file);
  }

  return folderFiles;
}

// ─── SQLite-backed pipeline (#118) ─────────────────────────────────
//
// Collect → collapse → TF-IDF. The per-folder
// data lives in .napkin/cache/overview-v3.db (SqliteOverviewStore): one row
// PER NOTE holding that note's term data as an Int32 blob, plus one derived
// row per folder. A miss re-tokenizes only notes whose (mtime, size)
// changed and re-aggregates each touched folder from its notes' blobs in
// sorted path order — which keeps the term order of a cold build exactly
// (the file list is sorted path order, and the folder Map's insertion order
// is (note rank, first-seen position within the note)). Document frequency
// is recomputed on every miss from the folders' tfids blobs, so it is exact
// by construction — no stored df to keep in sync.
//
// Byte-identity invariants, checked against the in-memory pipeline kept in
// src/core/__tests__/overview-original.ts:
//  - note blob order: non-heading weighted terms then body terms, each in
//    the note's own first-seen order (filename, title, frontmatter, body;
//    then heading lines, then body).
//  - folder tf order: non-heading terms in (note rank, note position), then
//    heading-only terms in (note rank, heading-text rank, term position).
//  - candidate order: the tf order filtered by isCandidateKeyword — every
//    input is folder-local, so the filter runs at aggregation time.
//  - merge order: collapse children merge in folder-listing order, parent
//    row first.

/**
 * Reinterpret a SQLite blob as Int32 pairs. node:sqlite returns Uint8Arrays
 * whose pool offset need not be 4-aligned; copy when it is not.
 */
function i32(u: Uint8Array): Int32Array {
  if (u.byteOffset % 4 === 0) {
    return new Int32Array(u.buffer, u.byteOffset, u.byteLength >> 2);
  }
  const copy = u.slice();
  return new Int32Array(copy.buffer, 0, copy.byteLength >> 2);
}

/** Int32Array → the Uint8Array view sqlite stores as a BLOB. */
function u8(a: Int32Array): Uint8Array {
  return new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
}

/** One note's extracted record: the form notes.data + heads + tags persist. */
interface NoteRecord {
  skip: boolean;
  tags: string[];
  /** [trimmed heading text, term ids] per unique heading text, in order. */
  heads: [string, number[]][];
  /** [nNh,(id,count)×nNh, nBody,(id,count)×nBody] — null when skipped. */
  data: Int32Array | null;
}

/** One note tokenized but not yet interned (the batch interning input). */
interface NoteTokens {
  skip: boolean;
  tags: string[];
  nh: Map<string, number>;
  body: Map<string, number>;
  headingCache: Map<string, Map<string, number>>;
  headingOrder: string[];
}

const SKIPPED_TOKENS: NoteTokens = {
  skip: true,
  tags: [],
  nh: new Map(),
  body: new Map(),
  headingCache: new Map(),
  headingOrder: [],
};

/**
 * One note's term data: non-heading weighted counts (filename ×2, title ×2, frontmatter ×2,
 * body ×1) in first-seen order, body counts (heading lines then body text)
 * in first-seen order, the note's tags, and per-unique-heading-text term
 * lists in first-seen order. Term text only: encodeNote maps it to ids.
 */
function tokenizeNote(vaultPath: string, file: string): NoteTokens {
  const content = fs.readFileSync(path.join(vaultPath, file), "utf-8");
  let properties: Record<string, unknown> = {};
  try {
    ({ properties } = parseFrontmatter(content));
  } catch {
    return SKIPPED_TOKENS;
  }

  const tags = new Set<string>();
  for (const tag of extractTags(content)) tags.add(tag);
  if (Array.isArray(properties.tags)) {
    for (const tag of properties.tags) tags.add(String(tag));
  }

  // Per-unique-heading-text counts (per note; the folder-level dedup is a
  // set at aggregation time). Body counts fold every heading occurrence.
  const body = new Map<string, number>();
  const headingCache = new Map<string, Map<string, number>>();
  const headingOrder: string[] = [];
  for (const heading of extractHeadings(content)) {
    const key = heading.text.trim();
    let counts = headingCache.get(key);
    if (!counts) {
      counts = termCounts(heading.text);
      headingCache.set(key, counts);
      headingOrder.push(key);
    }
    mergeCounts(body, counts, 1);
  }

  const nh = new Map<string, number>();
  mergeCounts(nh, termCounts(path.basename(file, ".md")), 2);
  if (properties.title) {
    mergeCounts(nh, termCounts(String(properties.title)), 2);
  }
  for (const value of frontmatterText(properties)) {
    mergeCounts(nh, termCounts(value), 2);
  }
  const bodyCounts = termCounts(markdownBodyText(content));
  mergeCounts(nh, bodyCounts, 1);
  mergeCounts(body, bodyCounts, 1);
  return { skip: false, tags: [...tags], nh, body, headingCache, headingOrder };
}

/** Add a tokenized note's distinct terms to a vocabulary set. */
function addVocab(tok: NoteTokens, vocab: Set<string>): void {
  for (const term of tok.nh.keys()) vocab.add(term);
  for (const term of tok.body.keys()) vocab.add(term);
  for (const counts of tok.headingCache.values()) {
    for (const term of counts.keys()) vocab.add(term);
  }
}

/** Int32 length of a tokenized note's data blob. */
function noteDataLength(tok: NoteTokens): number {
  return 2 + tok.nh.size * 2 + tok.body.size * 2;
}

/**
 * A tokenized note's record, each term mapped through idOf. The data blob
 * is written into `into` when given (noteDataLength long), else into a
 * fresh array.
 */
function encodeNote(
  tok: NoteTokens,
  idOf: (term: string) => number,
  into?: Int32Array,
): NoteRecord {
  if (tok.skip) return { skip: true, tags: [], heads: [], data: null };
  const { nh, body, headingCache } = tok;
  const data = into ?? new Int32Array(noteDataLength(tok));
  let p = 0;
  data[p++] = nh.size;
  for (const [term, count] of nh) {
    data[p++] = idOf(term);
    data[p++] = count;
  }
  data[p++] = body.size;
  for (const [term, count] of body) {
    data[p++] = idOf(term);
    data[p++] = count;
  }

  const heads: [string, number[]][] = tok.headingOrder.map((key) => [
    key,
    [...(headingCache.get(key) as Map<string, number>).keys()].map(idOf),
  ]);
  return { skip: false, tags: tok.tags, heads, data };
}

/** Tokenize and intern one note (the per-note delta path). */
function extractNoteRecord(
  vaultPath: string,
  file: string,
  store: SqliteOverviewStore,
): NoteRecord {
  const tok = tokenizeNote(vaultPath, file);
  if (tok.skip) return encodeNote(tok, () => 0);
  const vocab = new Set<string>();
  addVocab(tok, vocab);
  const ids = store.intern(vocab);
  return encodeNote(tok, (term) => ids.get(term) as number);
}

/**
 * One batch of a whole-folder build (#131): notes are tokenized and
 * encoded at once over batch-local term indices, so the batch holds one
 * term → index map and packed Int32 blobs rather than every note's term
 * maps. After the batch is interned (one SQL round per CHUNK terms),
 * globalize() rewrites a note's record over dictionary ids.
 */
class TermBatch {
  private index = new Map<string, number>();
  readonly terms: string[] = [];
  private arena = new Int32Array(1 << 16);
  private used = 0;
  readonly idOf = (term: string): number => {
    let i = this.index.get(term);
    if (i === undefined) {
      i = this.terms.length;
      this.terms.push(term);
      this.index.set(term, i);
    }
    return i;
  };

  /** Encode a tokenized note over local indices (its blob in the arena). */
  add(tok: NoteTokens): NoteRecord {
    if (tok.skip) return encodeNote(tok, this.idOf);
    const len = noteDataLength(tok);
    if (this.used + len > this.arena.length) {
      // Earlier records keep views on the old buffer; it stays alive until
      // the batch is done.
      this.arena = new Int32Array(Math.max(len, this.arena.length * 2));
      this.used = 0;
    }
    const into = this.arena.subarray(this.used, this.used + len);
    this.used += len;
    return encodeNote(tok, this.idOf, into);
  }

  /** A local record over dictionary ids g (data in one reused buffer). */
  globalize(rec: NoteRecord, g: Int32Array): NoteRecord {
    if (rec.data === null) return rec;
    const a = rec.data;
    if (globalScratch.length < a.length) {
      globalScratch = new Int32Array(
        Math.max(a.length, globalScratch.length * 2),
      );
    }
    const data = globalScratch.subarray(0, a.length);
    const nn = a[0];
    data[0] = nn;
    let p = 1;
    for (let k = 0; k < nn; k++, p += 2) {
      data[p] = g[a[p]];
      data[p + 1] = a[p + 1];
    }
    const nb = a[p];
    data[p++] = nb;
    for (let k = 0; k < nb; k++, p += 2) {
      data[p] = g[a[p]];
      data[p + 1] = a[p + 1];
    }
    const heads: [string, number[]][] = rec.heads.map(([text, ids]) => [
      text,
      ids.map((i) => g[i]),
    ]);
    return { skip: false, tags: rec.tags, heads, data };
  }
}

/**
 * globalize's output buffer: a record is consumed (blob bound — the bind
 * copies it — and aggregated) before the next one is globalized, so a cold
 * build does not leave one ArrayBuffer per note for the GC to find.
 */
let globalScratch = new Int32Array(0);

/**
 * A term's candidate-flag byte resolved lazily from the dictionary — the v1
 * store kept this as a dense persisted array; v2 computes it from the term
 * text (bit 0 = contains a space, bit 1 = "x x" self-pair).
 */
function flagOfId(
  store: SqliteOverviewStore,
  cache: Map<number, number>,
  id: number,
): number {
  let flag = cache.get(id);
  if (flag === undefined) {
    flag = termFlags(store.termTexts([id]).get(id) ?? "");
    cache.set(id, flag);
  }
  return flag;
}

interface FolderAggregate {
  /** tf term ids in tf order (the df input). */
  tfids: Int32Array;
  /** (id, tf) keyword-candidate pairs in tf order. */
  cand: Int32Array;
  tags: string[];
  warn: string[];
  notes: number;
}

/**
 * The reference aggregation: re-aggregate one folder from its notes'
 * records — in file order — with dense per-id accumulators. In production
 * the same result is produced by streaming each note into the SQL row
 * tables (SqliteOverviewStore.streamFolderNote + the cand INSERT); this JS
 * implementation is kept as the test oracle the row tables are verified
 * against (#125). Its semantics:
 *
 *   tf order   = non-heading terms (note rank, note position), then
 *                heading-only terms (note rank, heading rank, position)
 *   tf values  = non-heading weight + 3 when the term occurs in a heading
 *   headingOnly = heading terms absent from the non-heading counts
 *   lineCount   = distinct heading texts containing the term
 */
export function _aggregateFolder(
  store: SqliteOverviewStore,
  folder: string,
  files: string[],
  records: (file: string) => NoteRecord,
): FolderAggregate {
  const size = store.maxTermId() + 16;
  const w = new Int32Array(size);
  const lc = new Int32Array(size);
  const seen = new Uint8Array(size);
  const flagCache = new Map<number, number>();
  const nhOrder: number[] = [];
  const hOrder: number[] = [];
  const tags = new Set<string>();
  const texts = new Set<string>();
  const warn: string[] = [];

  for (const file of files) {
    const rec = records(file);
    if (rec.skip) {
      warn.push(`Skipping ${file} (malformed YAML frontmatter)`);
      continue;
    }
    for (const tag of rec.tags) tags.add(tag);
    const a = rec.data as Int32Array;
    const nn = a[0];
    for (let k = 0, p = 1; k < nn; k++, p += 2) {
      const id = a[p];
      if (w[id] === 0) nhOrder.push(id);
      w[id] += a[p + 1];
    }
    for (const [text, ids] of rec.heads) {
      for (const id of ids) {
        if (!seen[id]) {
          seen[id] = 1;
          hOrder.push(id);
        }
      }
      if (!texts.has(text)) {
        texts.add(text);
        for (const id of ids) lc[id]++;
      }
    }
  }

  // tf order: non-heading terms, then heading terms never seen outside
  // headings (w[id] === 0 marks those).
  const tfOrder = nhOrder.slice();
  for (const id of hOrder) if (w[id] === 0) tfOrder.push(id);

  // Resolved AFTER the record loop: cold-mode interning only populates the
  // dictionary as records are consumed, so an earlier lookup could miss.
  const folderTokenIds = new Set(
    store.idsForTerms([...folderKeywordTokens(folder)]).values(),
  );
  const cand: number[] = [];
  for (const id of tfOrder) {
    const tf = w[id] + (lc[id] > 0 ? 3 : 0);
    const flag = flagOfId(store, flagCache, id);
    if (flag & 1) {
      if (tf < 2 || flag & 2) continue;
    } else if (folderTokenIds.has(id)) {
      continue;
    }
    // headingOnly (w === 0, in hOrder) needs corroboration: >= 2 heading
    // lines — the same isCandidateKeyword check, run at write time.
    if (w[id] === 0 && lc[id] < 2) continue;
    cand.push(id, tf);
  }

  return {
    tfids: Int32Array.from(tfOrder),
    cand: Int32Array.from(cand),
    tags: [...tags],
    warn,
    notes: files.length,
  };
}

/** Stable top-60 of a flat (id, count) pair list. */
function topTermPairsArray(pairs: number[] | Int32Array): Int32Array {
  const idx: number[] = [];
  for (let i = 0; i < pairs.length; i += 2) idx.push(i);
  idx.sort((x, y) => pairs[y + 1] - pairs[x + 1] || x - y);
  const out = new Int32Array(
    Math.min(COLLAPSE_COSINE_TOP_TERMS, idx.length) * 2,
  );
  for (let i = 0; i < out.length; i += 2) {
    out[i] = pairs[idx[i >> 1]];
    out[i + 1] = pairs[idx[i >> 1] + 1];
  }
  return out;
}

/** A folder's complete term data keyed by term id — the collapse form of
 *  FolderData. tf/bodyTF/top are flat (id, count) pair arrays. */
interface IdFolderData {
  tf: Int32Array;
  bodyTF: Int32Array;
  head: Map<number, number>;
  headOnly: Set<number>;
  top: Int32Array;
  tags: Set<string>;
  noteCount: number;
}

/**
 * Derive a folder's complete term data from the row tables — the v2 form of
 * the v1 `full` blob (#125). tf comes from the ft rows in tf order,
 * head/headOnly from the lc/w columns, and bodyTF is accumulated from the
 * body section of the folder's note blobs in ord order — the same data and
 * order the aggregation encoded. Runs only for collapse candidates, so the
 * common path never reads a note blob.
 */
function folderDataOf(
  store: SqliteOverviewStore,
  row: StoredFolderRow,
): IdFolderData {
  const tf = store.folderTfPairs(row.fid);
  const head = store.folderHeadCounts(row.fid);
  const headOnly = store.folderHeadOnlyIds(row.fid);
  const body = new Map<number, number>();
  for (const blob of store.folderNoteBodies(row.path)) {
    if (blob === null) continue;
    const a = i32(blob);
    let p = 1 + a[0] * 2;
    const nb = a[p++];
    for (let k = 0; k < nb; k++, p += 2) {
      body.set(a[p], (body.get(a[p]) || 0) + a[p + 1]);
    }
  }
  const bodyTF = new Int32Array(body.size * 2);
  let q = 0;
  for (const [id, count] of body) {
    bodyTF[q++] = id;
    bodyTF[q++] = count;
  }
  return {
    tf,
    bodyTF,
    head,
    headOnly,
    top: topTermPairsArray(bodyTF),
    tags: new Set(JSON.parse(row.tags) as string[]),
    noteCount: row.notes,
  };
}

/** Merge id-space folder data: counts add up, tags and terms unite. */
function mergeIdFolderData(items: IdFolderData[]): IdFolderData {
  const head = new Map<number, number>();
  const headOnly = new Set<number>();
  const tags = new Set<string>();
  let noteCount = 0;
  for (const d of items) {
    for (const [k, v] of d.head) head.set(k, (head.get(k) || 0) + v);
    for (const k of d.headOnly) headOnly.add(k);
    for (const t of d.tags) tags.add(t);
    noteCount += d.noteCount;
  }
  const mergePairs = (parts: Int32Array[]): Int32Array => {
    const totals = new Map<number, number>();
    for (const pairs of parts) {
      for (let i = 0; i < pairs.length; i += 2) {
        totals.set(pairs[i], (totals.get(pairs[i]) || 0) + pairs[i + 1]);
      }
    }
    const merged = new Int32Array(totals.size * 2);
    let i = 0;
    for (const [id, count] of totals) {
      merged[i++] = id;
      merged[i++] = count;
    }
    return merged;
  };
  const tf = mergePairs(items.map((d) => d.tf));
  const bodyTF = mergePairs(items.map((d) => d.bodyTF));
  return {
    tf,
    bodyTF,
    head,
    headOnly,
    top: topTermPairsArray(bodyTF),
    tags,
    noteCount,
  };
}

/** Cosine over two flat top-N (id, count) pair lists. */
function topPairsCosine(a: Int32Array, b: Int32Array): number {
  const bMap = new Map<number, number>();
  for (let i = 0; i < b.length; i += 2) bMap.set(b[i], b[i + 1]);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 2) na += a[i + 1] * a[i + 1];
  for (let i = 0; i < b.length; i += 2) nb += b[i + 1] * b[i + 1];
  for (let i = 0; i < a.length; i += 2) {
    const w = bMap.get(a[i]);
    if (w) dot += a[i + 1] * w;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Score a folder's (id, tf) pairs (TF-IDF) and select keywords. The pairs arrive in first-occurrence order, which
 * is behavior: the score sort is stable, so ties break identically to the
 * Map-order pipeline. Term text is resolved only for the ~maxKeywords
 * selected ids and the unigram parts of selected bigrams.
 *
 * filter (optional) is the id-space isCandidateKeyword: stored folders pass
 * their persisted candidate list (already filtered at aggregation time),
 * merged parents pass a filter over their merged heading signals.
 */
function selectKeywordsById(
  store: SqliteOverviewStore,
  pairs: Int32Array,
  dfOf: (id: number) => number,
  totalFolders: number,
  maxKeywords: number,
  filter: ((id: number, tf: number) => boolean) | null,
): string[] {
  const scored: { id: number; score: number }[] = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const id = pairs[i];
    const tf = pairs[i + 1];
    if (filter !== null && !filter(id, tf)) continue;
    const docFreq = Math.max(1, dfOf(id));
    scored.push({ id, score: tf * Math.log(1 + totalFolders / docFreq) });
  }
  scored.sort((a, b) => b.score - a.score);
  return pickKeywords(store, scored, maxKeywords);
}

/**
 * selectKeywordsById for a stored folder, as a SQL top-k (#126): the folder's
 * cand rows are joined with dft (plus the collapse correction) and the JS-
 * computed idf table, and only the best 3·maxKeywords by (score desc, then
 * candidate order) come back — no candidate list, no dense df array.
 *
 * The LIMIT is exact: pickKeywords visits at most maxKeywords selected
 * entries plus the unigram parts each selected bigram suppresses (at most
 * two each), so it never reads past the first 3·maxKeywords entries of the
 * stable score sort, and ORDER BY score DESC, sec, o1, o2 is that sort (the
 * candidate order is the stable sort's tie order). The score is the same
 * IEEE product: SQLite multiplies the integer tf by the double idf that V8
 * computed (SqliteOverviewStore.prepareScoring).
 */
function selectStoredKeywords(
  store: SqliteOverviewStore,
  fid: number,
  maxKeywords: number,
): string[] {
  const ids = store.topCandidates(fid, Math.max(1, 3 * maxKeywords));
  return pickKeywords(
    store,
    ids.map((id) => ({ id })),
    maxKeywords,
  );
}

/**
 * The selection walk over score-sorted candidates: take ids in order until
 * maxKeywords are selected, skipping the unigram parts of an already
 * selected bigram. Term text is resolved only for the selected ids and the
 * parts of selected bigrams.
 */
function pickKeywords(
  store: SqliteOverviewStore,
  scored: readonly { id: number }[],
  maxKeywords: number,
): string[] {
  const flagCache = new Map<number, number>();
  const selected: number[] = [];
  const suppressed = new Set<number>();
  for (const { id } of scored) {
    if (selected.length >= maxKeywords) break;
    if (suppressed.has(id)) continue;
    selected.push(id);
    if (flagOfId(store, flagCache, id) & 1) {
      // Suppress the bigram's unigram parts, by term id — the same test the
      // string-keyed path performs; a part absent from the dictionary
      // suppresses nothing.
      const term = store.termTexts([id]).get(id);
      if (term === undefined) continue;
      const partIds = store.idsForTerms(term.split(" "));
      for (const part of term.split(" ")) {
        const pid = partIds.get(part);
        if (pid !== undefined) suppressed.add(pid);
      }
    }
  }
  const texts = store.termTexts(selected);
  return selected.map((id) => texts.get(id) ?? "");
}

/** A changed note's role in its folder's delta (#126). */
type NoteOp = "add" | "edit" | "del";

/** What the last store sync did — a test seam (#126): which folders were
 *  aggregated whole vs updated by per-note deltas, how many later notes
 *  the orphan scans read, and how many folder renumbers ran. */
const syncStats = nothingSynced();

function nothingSynced() {
  return {
    whole: [] as string[],
    delta: [] as string[],
    orphanScans: 0,
    renumbers: 0,
  };
}

/** Test-only: the last store sync's statistics (see syncStats). */
export function _lastOverviewSyncStats(): Readonly<typeof syncStats> {
  return syncStats;
}

/** A stored note row decoded into the record form. */
function storedRecord(stored: StoredNoteRecord): NoteRecord {
  return {
    skip: stored.skip === 1,
    tags: JSON.parse(stored.tags) as string[],
    heads: JSON.parse(stored.heads) as [string, number[]][],
    data: stored.data === null ? null : i32(stored.data),
  };
}

/** Index of the first element of a JS-sorted list that sorts after p. */
function insertionIndex(sorted: string[], p: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < p) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Apply one stored folder's note changes as per-note deltas (#126, write
 * txn open), in path order. An added note takes the order key midway
 * between its neighbours (last + ORD_GAP when it sorts last); when no gap
 * is left the folder is renumbered first. Each op updates the notes table,
 * then the folder's rows for the note's terms only. The folder row's
 * scalars (notes, tags, warn) are recomputed from the notes' summaries in
 * path order — the order the whole-folder aggregation builds them in.
 */
function applyFolderDeltas(
  store: SqliteOverviewStore,
  vaultPath: string,
  folder: string,
  ops: Map<string, NoteOp>,
  list: string[],
  storedPaths: string[],
  storedNotes: Map<string, StoredNoteMeta>,
  sigs: Map<string, OverviewFileSig>,
): void {
  const fid = store.folderFid(folder);
  let ordOf = new Map<string, number>();
  for (const p of storedPaths) {
    ordOf.set(p, storedNotes.get(p)?.ord as number);
  }
  const sorted = storedPaths.slice().sort();
  const tokens = [...folderKeywordTokens(folder)];
  const slot = (at: number): { prev: number; next: number | null } => ({
    prev: at > 0 ? (ordOf.get(sorted[at - 1]) as number) : 0,
    next: at < sorted.length ? (ordOf.get(sorted[at]) as number) : null,
  });
  for (const p of [...ops.keys()].sort()) {
    const kind = ops.get(p) as NoteOp;
    let oldRec: NoteRecord | null = null;
    let newRec: NoteRecord | null = null;
    let ord: number;
    if (kind === "add") {
      const at = insertionIndex(sorted, p);
      let { prev, next } = slot(at);
      ord = next === null ? prev + ORD_GAP : Math.floor((prev + next) / 2);
      if (ord <= prev || (next !== null && ord >= next)) {
        ordOf = store.renumberFolder(fid, folder);
        syncStats.renumbers++;
        ({ prev, next } = slot(at));
        ord = next === null ? prev + ORD_GAP : Math.floor((prev + next) / 2);
      }
      sorted.splice(at, 0, p);
      ordOf.set(p, ord);
    } else {
      ord = ordOf.get(p) as number;
      const stored = store.getNote(p);
      if (stored !== undefined) oldRec = storedRecord(stored);
    }
    if (kind === "del") {
      store.deleteNote(p, folder);
      sorted.splice(insertionIndex(sorted, p), 1);
      ordOf.delete(p);
    } else {
      const g = sigs.get(p) as OverviewFileSig;
      newRec = extractNoteRecord(vaultPath, p, store);
      store.upsertNote(
        p,
        folder,
        g.mtime,
        g.size,
        newRec.skip ? 1 : 0,
        JSON.stringify(newRec.tags),
        JSON.stringify(newRec.heads),
        newRec.data === null ? null : u8(newRec.data),
        ord,
      );
    }
    // Resolved after the note's terms are interned: a folder token the
    // note introduces must already be excluded from this delta's cand rows.
    const tokenIds = [...store.idsForTerms(tokens).values()];
    syncStats.orphanScans += store.applyNoteDelta(
      fid,
      folder,
      ord,
      oldRec,
      newRec,
      tokenIds,
      true,
    );
  }
  const rows = store
    .folderNoteSummaries(folder)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const tags = new Set<string>();
  const warn: string[] = [];
  for (const r of rows) {
    if (r.skip === 1) {
      warn.push(`Skipping ${r.path} (malformed YAML frontmatter)`);
    } else {
      for (const tag of JSON.parse(r.tags) as string[]) tags.add(tag);
    }
  }
  store.upsertFolder(
    folder,
    list.length,
    JSON.stringify([...tags]),
    JSON.stringify(warn),
  );
}

interface OverviewRows {
  folders: OverviewFolder[];
  warnings: string[];
}

/** A run that writes more notes than this gets the large page cache. */
const BULK_NOTES = 100;

/**
 * A bulk run that updates more than this share of the notes one by one builds
 * the store again instead: an update costs about 9 ms, a rebuilt note 2 ms
 * (#175).
 */
const REBUILD_SHARE = 0.15;

/**
 * Bring the stored rows up to date and read the overview from them.
 *
 * ONE TRANSACTION, from the first read to the last. Every pi session builds
 * the overview in a process of its own: a note that two of them see as new
 * must be added by one, and the folders scored must be the ones just stored.
 */
function syncAndRead(
  store: SqliteOverviewStore,
  vaultPath: string,
  ignoreFingerprint: string,
  templatesFolder: string,
  maxDepth: number,
  maxKeywords: number,
  collapse: boolean,
  collapseDepth: number,
  maxRows: number,
  folderFiles: Map<string, string[]>,
  sigs: Map<string, OverviewFileSig>,
  rebuild: boolean,
): OverviewRows {
  const meta = store.metaState();
  // A format, ignore-state, or templates-folder change discards the whole
  // store: it shapes every stored record.
  const wipe =
    rebuild ||
    meta.format !== OVERVIEW_CACHE_VERSION ||
    meta.ignoreFp !== ignoreFingerprint ||
    meta.templatesFolder !== templatesFolder;

  const live = new Set(folderFiles.keys());
  const parentOf = (folder: string): string => {
    const idx = folder.lastIndexOf("/");
    return idx === -1 ? "/" : folder.slice(0, idx);
  };

  // ── Sync phase: re-tokenize changed notes, re-aggregate touched ─────
  const storedNotes = wipe
    ? new Map<string, StoredNoteMeta>()
    : new Map(store.noteMeta().map((m) => [m.path, m]));
  const storedByFolder = new Map<string, string[]>();
  for (const m of storedNotes.values()) {
    let list = storedByFolder.get(m.folder);
    if (!list) {
      list = [];
      storedByFolder.set(m.folder, list);
    }
    list.push(m.path);
  }
  const storedFolders = wipe
    ? new Set<string>()
    : new Set(store.storedFolderPaths());

  // A stored folder applies per-note deltas to its rows (#126): each added,
  // edited or deleted note touches only its own terms' rows. A folder with
  // no stored rows (new, or a wipe) is aggregated whole by streaming every
  // note — the same rows "every note added" produces. A note whose stored
  // folder attribution differs (or that has no order key) sends both of its
  // folders down the whole-folder path.
  const whole = new Set<string>();
  const deltas = new Map<string, Map<string, NoteOp>>();
  for (const [folder, list] of folderFiles) {
    if (!storedFolders.has(folder)) {
      whole.add(folder);
      continue;
    }
    const ops = new Map<string, NoteOp>();
    for (const f of list) {
      const s = storedNotes.get(f);
      const g = sigs.get(f);
      if (!s) {
        ops.set(f, "add");
      } else if (s.folder !== folder) {
        whole.add(folder);
        whole.add(s.folder);
      } else if (s.mtime !== g?.mtime || s.size !== g?.size) {
        ops.set(f, "edit");
      }
    }
    const listSet = new Set(list);
    for (const p of storedByFolder.get(folder) ?? []) {
      if (storedNotes.get(p)?.ord == null) whole.add(folder);
      if (!listSet.has(p)) ops.set(p, "del");
    }
    if (ops.size > 0) deltas.set(folder, ops);
  }
  for (const folder of whole) deltas.delete(folder);
  let updates = 0;
  for (const ops of deltas.values()) updates += ops.size;
  let notes = 0;
  for (const list of folderFiles.values()) notes += list.length;
  if (updates > BULK_NOTES && updates > notes * REBUILD_SHARE) {
    return syncAndRead(
      store,
      vaultPath,
      ignoreFingerprint,
      templatesFolder,
      maxDepth,
      maxKeywords,
      collapse,
      collapseDepth,
      maxRows,
      folderFiles,
      sigs,
      true,
    );
  }
  const toAggregate = [...folderFiles.keys()].filter((f) => whole.has(f));
  Object.assign(syncStats, nothingSynced());
  const foldersToDelete: string[] = [];
  for (const folder of storedFolders.keys()) {
    // Beyond-depth rows are carried over: the bounded walk cannot verify
    // them and a deeper run reuses them untouched.
    if (!live.has(folder) && folderDepth(folder) <= maxDepth) {
      foldersToDelete.push(folder);
    }
  }

  // dft counts stored folders at depth ≤ df_depth; when the run's
  // bound differs the table is rebuilt under it before applying this run's
  // incremental adjustments.
  const dfDepthMismatch = !wipe && meta.dfDepth !== maxDepth;
  if (
    wipe ||
    toAggregate.length > 0 ||
    deltas.size > 0 ||
    foldersToDelete.length > 0 ||
    dfDepthMismatch
  ) {
    let writes = updates;
    for (const f of toAggregate) writes += folderFiles.get(f)?.length ?? 0;
    const bulk = writes > BULK_NOTES;
    if (bulk) store.beginBulkWrite();
    if (wipe) {
      store.resetData(
        OVERVIEW_CACHE_VERSION,
        ignoreFingerprint,
        templatesFolder,
      );
      store.beginColdBuild();
    } else {
      store.setMeta(ignoreFingerprint, templatesFolder);
      if (dfDepthMismatch) store.rebuildDft(maxDepth);
    }
    store.setDfDepth(maxDepth);
    const rows = new FolderRowsBuilder();
    for (const folder of toAggregate) {
      const list = folderFiles.get(folder) ?? [];
      const listSet = new Set(list);
      // Notes attributed to this folder that no longer belong to it
      // (deleted, moved, or newly scaffold-skipped). The folder guard in
      // the DELETE makes a row re-attributed by another folder's upsert
      // this run immune.
      for (const p of storedByFolder.get(folder) ?? []) {
        if (!listSet.has(p)) store.deleteNote(p, folder);
      }
      const fid = store.folderFid(folder);
      store.clearFolderAggregation(fid);
      const tags = new Set<string>();
      const warn: string[] = [];
      // Notes aggregate in path order, ord spaced 2^20 — the first-seen
      // keys (nord/npos, hord/hpos) reproduce that tf order
      // exactly. Batches of up to COLD_BATCH notes (or COLD_BATCH_TERMS
      // distinct terms) are tokenized, then interned through SQL in one
      // lookup (#131): no whole-vault dictionary.
      for (let b = 0; b < list.length; ) {
        // Per note: a stored record (dictionary ids) or a fresh one over
        // the batch's local term indices.
        const recs: [NoteRecord, boolean][] = [];
        const terms = new TermBatch();
        const batch: string[] = [];
        for (
          let k = 0;
          b + k < list.length &&
          k < COLD_BATCH &&
          terms.terms.length < COLD_BATCH_TERMS;
          k++
        ) {
          const file = list[b + k];
          batch.push(file);
          const s = storedNotes.get(file);
          const g = sigs.get(file) as OverviewFileSig;
          const stored =
            s && s.mtime === g.mtime && s.size === g.size
              ? store.getNote(file)
              : undefined;
          if (stored && s) {
            const ord = (b + k + 1) * ORD_GAP;
            if (s.folder !== folder) {
              // Same file, different folder attribution (moved): the
              // blob is still valid — re-attribute it, no re-tokenizing.
              store.upsertNote(
                file,
                folder,
                s.mtime,
                s.size,
                stored.skip,
                stored.tags,
                stored.heads,
                stored.data,
                ord,
              );
            } else {
              store.noteSetOrd(file, ord);
            }
            recs.push([
              {
                skip: stored.skip === 1,
                tags: JSON.parse(stored.tags) as string[],
                heads: JSON.parse(stored.heads) as [string, number[]][],
                data: stored.data === null ? null : i32(stored.data),
              },
              false,
            ]);
          } else {
            recs.push([terms.add(tokenizeNote(vaultPath, file)), true]);
          }
        }
        const ids = store.internList(terms.terms);
        const start = b;
        b += batch.length;
        for (let k = 0; k < batch.length; k++) {
          const file = batch[k];
          const i = start + k;
          let [rec, fresh] = recs[k];
          if (fresh) {
            rec = terms.globalize(rec, ids);
            const g = sigs.get(file) as OverviewFileSig;
            store.upsertNote(
              file,
              folder,
              g.mtime,
              g.size,
              rec.skip ? 1 : 0,
              JSON.stringify(rec.tags),
              JSON.stringify(rec.heads),
              rec.data === null ? null : u8(rec.data),
              (i + 1) * ORD_GAP,
            );
          }
          if (rec.skip) {
            warn.push(`Skipping ${file} (malformed YAML frontmatter)`);
            continue;
          }
          for (const tag of rec.tags) tags.add(tag);
          rows.add(i, rec);
        }
      }
      store.writeFolderRows(fid, rows, [...folderKeywordTokens(folder)]);
      // A cold build counts dft once at the end (one GROUP BY).
      if (!wipe) store.bumpFolderDft(fid);
      store.upsertFolder(
        folder,
        list.length,
        JSON.stringify([...tags]),
        JSON.stringify(warn),
      );
    }
    for (const [folder, ops] of deltas) {
      applyFolderDeltas(
        store,
        vaultPath,
        folder,
        ops,
        folderFiles.get(folder) ?? [],
        storedByFolder.get(folder) ?? [],
        storedNotes,
        sigs,
      );
    }
    for (const folder of foldersToDelete) store.deleteFolder(folder);
    if (wipe) store.rebuildDft(maxDepth);
    store.endColdBuild();
    if (bulk) store.endBulkWrite();
    globalScratch = new Int32Array(0);
    syncStats.whole = toAggregate;
    syncStats.delta = [...deltas.keys()];
  }

  // ── Read phase: df from dft, collapse, score ─────────────────────
  const rowByPath = new Map(
    store.folderRows().map((r) => [r.path, r] as const),
  );
  const run: StoredFolderRow[] = [];
  for (const folder of live) {
    const row = rowByPath.get(folder);
    if (row === undefined) {
      throw new Error(`overview store missing folder row: ${folder}`);
    }
    run.push(row);
  }
  const runSet = new Set(run.map((r) => r.path));

  // Document frequency over the run's folders — exact by construction:
  // dft counts every stored folder at depth ≤ df_depth, which is exactly
  // the live set after the sync phase. It is read per scored folder (cand
  // joined with dft), never materialised as a dictionary-sized array;
  // dfDelta holds the collapse correction on top of it.
  const dfDelta = new Map<number, number>();
  const bump = (id: number, by: number): void => {
    dfDelta.set(id, (dfDelta.get(id) ?? 0) + by);
  };

  // ── Collapse decision ──
  const removed = new Set<string>();
  const mergedData = new Map<string, IdFolderData>();
  const collapsedCounts = new Map<string, number>();
  // Run folders whose stored df contribution is replaced by a merged
  // row: absorbed children and merge-target parents.
  const dfAdjusted = new Set<string>();

  const dataOf = (p: string): IdFolderData | undefined => {
    const merged = mergedData.get(p);
    if (merged) return merged;
    if (removed.has(p)) return undefined;
    const row = rowByPath.get(p);
    if (!row || !runSet.has(p)) return undefined;
    // v2 derives the collapse merge input from the row tables — every
    // folder supplies it, no stored blob to miss.
    return folderDataOf(store, row);
  };

  if (collapse) {
    const byParent = new Map<string, string[]>();
    for (const r of run) {
      if (r.path === "/") continue;
      const parent = parentOf(r.path);
      let list = byParent.get(parent);
      if (!list) {
        list = [];
        byParent.set(parent, list);
      }
      list.push(r.path);
    }
    // Deepest parents first so collapses can cascade upward.
    const parents = [...byParent.keys()].sort(
      (a, b) => b.split("/").length - a.split("/").length,
    );

    for (const parent of parents) {
      if (parent === "/" || folderDepth(parent) < collapseDepth) continue;
      const children = (byParent.get(parent) || []).filter(
        (c) => runSet.has(c) && !removed.has(c),
      );
      if (children.length < COLLAPSE_MIN_CHILDREN) continue;

      const cap = Math.min(children.length, COLLAPSE_PAIRWISE_CAP);
      const tops: Int32Array[] = [];
      for (let i = 0; i < cap; i++) {
        const d = dataOf(children[i]);
        tops.push(d ? d.top : new Int32Array(0));
      }
      let sum = 0;
      let pairs = 0;
      for (let i = 0; i < cap; i++) {
        for (let j = i + 1; j < cap; j++) {
          sum += topPairsCosine(tops[i], tops[j]);
          pairs++;
        }
      }
      if (pairs === 0 || sum / pairs < COLLAPSE_SIMILARITY) continue;

      const toMerge: IdFolderData[] = [];
      let mergedFolderCount = 0;
      for (const child of children) {
        const d = dataOf(child);
        if (!d) continue;
        toMerge.push(d);
        mergedFolderCount += 1 + (collapsedCounts.get(child) || 0);
        removed.add(child);
        mergedData.delete(child);
        collapsedCounts.delete(child);
        dfAdjusted.add(child);
      }
      const existing = dataOf(parent);
      if (existing && runSet.has(parent) && !mergedData.has(parent)) {
        dfAdjusted.add(parent);
      }
      const merged = existing
        ? mergeIdFolderData([existing, ...toMerge])
        : mergeIdFolderData(toMerge);
      mergedData.set(parent, merged);
      collapsedCounts.set(
        parent,
        (collapsedCounts.get(parent) || 0) + mergedFolderCount,
      );
    }
  }

  // Apply the collapse correction to df: stored contributions of removed
  // children and replaced parents out, merged unions in.
  for (const folder of dfAdjusted) {
    const row = rowByPath.get(folder);
    if (!row) continue;
    const ids = store.folderTfIds(row.fid);
    for (let i = 0; i < ids.length; i++) bump(ids[i], -1);
  }
  for (const data of mergedData.values()) {
    for (let i = 0; i < data.tf.length; i += 2) bump(data.tf[i], 1);
  }

  // ── Final row list ──
  interface Entry {
    path: string;
    notes: number;
    row?: StoredFolderRow;
    data?: IdFolderData;
  }
  const entries: Entry[] = [];
  for (const r of run) {
    if (removed.has(r.path)) continue;
    const merged = mergedData.get(r.path);
    entries.push(
      merged
        ? { path: r.path, notes: merged.noteCount, data: merged }
        : { path: r.path, notes: r.notes, row: r },
    );
  }
  for (const [p, d] of mergedData) {
    if (!runSet.has(p)) {
      entries.push({ path: p, notes: d.noteCount, data: d });
    }
  }
  entries.sort((a, b) => {
    if (maxRows > 0) {
      const depthDiff = folderDepth(a.path) - folderDepth(b.path);
      if (depthDiff !== 0) return depthDiff;
      if (a.notes !== b.notes) return b.notes - a.notes;
    }
    return a.path.localeCompare(b.path);
  });
  const totalFolders = entries.length;
  // The SQL top-k inputs: idf per df value (computed here, in V8) and
  // the collapse correction on top of dft.
  store.prepareScoring(totalFolders, mergedData.size, dfDelta);

  // Warnings replay in cold order: folder listing order, then file order —
  // exactly what each folder stored when it was (re)aggregated.
  const warnings: string[] = [];
  for (const r of run) {
    for (const w of JSON.parse(r.warn) as string[]) warnings.push(w);
  }

  // A capped listing only needs keywords on the rows that survive the
  // cut: the sort keys (depth, notes, path) are known without scoring.
  const scored =
    maxRows > 0 ? Math.min(maxRows, entries.length) : entries.length;
  const flagCache = new Map<number, number>();
  const folders: OverviewFolder[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    let keywords: string[] = [];
    if (i < scored) {
      if (e.data) {
        // Merged parent: candidacy is recomputed over merged heading
        // signals (folder-local checks on the merged data).
        const folderTokenIds = new Set(
          store.idsForTerms([...folderKeywordTokens(e.path)]).values(),
        );
        const head = e.data.head;
        const headOnly = e.data.headOnly;
        const filter = (id: number, tf: number): boolean => {
          const flag = flagOfId(store, flagCache, id);
          if (flag & 1) {
            if (tf < 2 || flag & 2) return false;
          } else if (folderTokenIds.has(id)) {
            return false;
          }
          return !headOnly.has(id) || (head.get(id) || 0) >= 2;
        };
        const ids: number[] = [];
        for (let k = 0; k < e.data.tf.length; k += 2) ids.push(e.data.tf[k]);
        const base = store.dfOfIds(ids);
        keywords = selectKeywordsById(
          store,
          e.data.tf,
          (id) => (base.get(id) ?? 0) + (dfDelta.get(id) ?? 0),
          totalFolders,
          maxKeywords,
          filter,
        );
      } else if (e.row) {
        keywords = selectStoredKeywords(store, e.row.fid, maxKeywords);
      }
    }
    const tags = e.data
      ? [...e.data.tags].sort()
      : [...(JSON.parse(e.row?.tags ?? "[]") as string[])].sort();
    folders.push({
      path: e.path,
      notes: e.notes,
      keywords,
      tags,
      ...(collapsedCounts.has(e.path)
        ? { collapsedFolders: collapsedCounts.get(e.path) }
        : {}),
    });
  }

  return { folders, warnings };
}

/**
 * Run the build on the vault's store, and when the store fails, on a store
 * that can't fail the same way: the same one emptied, then a temporary one.
 */
function buildThroughStore(
  configPath: string,
  build: (store: SqliteOverviewStore, rebuild: boolean) => OverviewRows,
): { rows: OverviewRows; problem?: OverviewProblem } {
  const inTransaction = (
    store: SqliteOverviewStore,
    rebuild: boolean,
  ): OverviewRows => {
    try {
      store.beginWrite();
      const rows = build(store, rebuild);
      store.endWrite(true);
      return rows;
    } catch (err) {
      store.endWrite(false);
      globalScratch = new Int32Array(0);
      Object.assign(syncStats, nothingSynced());
      // The connection may still know statements and ids of the undone write.
      if (isOverviewStoreCorrupt(err)) store.discard();
      else store.release();
      throw err;
    }
  };
  /** Not the store's fault, or nothing a rebuild would help with. */
  const passOn = (err: unknown): boolean =>
    isOverviewStoreBusy(err) ||
    (err as NodeJS.ErrnoException | null)?.syscall !== undefined;

  let reason: string;
  try {
    const store = createOverviewStore(configPath);
    const rows = inTransaction(store, false);
    const parked = store.takeParkedReason();
    return parked === null
      ? { rows }
      : { rows, problem: { state: "rebuilt", reason: parked } };
  } catch (err) {
    if (passOn(err)) throw err;
    reason = messageOf(err);
  }
  try {
    const rows = inTransaction(createOverviewStore(configPath), true);
    return { rows, problem: { state: "rebuilt", reason } };
  } catch (err) {
    if (passOn(err)) throw err;
    reason = messageOf(err);
  }
  const temporary = SqliteOverviewStore.openTemporary();
  try {
    const rows = inTransaction(temporary, true);
    return { rows, problem: { state: "unsaved", reason } };
  } finally {
    temporary.close();
  }
}

function messageOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error
    ? `${err.message}: ${err.cause.message}`
    : err.message;
}

interface OverviewFileSig {
  file: string;
  mtime: number;
  size: number;
}

/**
 * Single directory walk + one stat per note — the unavoidable per-call floor,
 * shared by both fingerprints below. Paths + mtimes only: the shared
 * search-cache helper hashes size too (its own tradeoff); the overview cache
 * must treat a frozen-mtime content rewrite as invisible, so it
 * fingerprints independently.
 *
 * The walk is bounded to maxDepth: notes in folders deeper than the
 * configured overview depth can never reach the output (only
 * folders up to maxDepth are built, and the collapse only sees that set),
 * so they are not walked, not statted, and do not feed either fingerprint —
 * a deep write no longer invalidates a shallow result (#117). The bound uses
 * walkDir's shouldEnter, so symlink and ignore semantics are unchanged.
 */
function statOverviewFiles(
  contentPath: string,
  ignore: Ignorer | undefined,
  maxDepth: number,
): OverviewFileSig[] {
  const entries: OverviewFileSig[] = [];
  for (const file of listFiles(contentPath, { ext: "md", ignore, maxDepth })) {
    const stat = fs.statSync(path.join(contentPath, file));
    entries.push({ file, mtime: stat.mtimeMs, size: stat.size });
  }
  return entries;
}

/** Whole-vault fingerprint: every reachable note path + mtime. */
function vaultFingerprint(entries: OverviewFileSig[]): string {
  const hash = crypto.createHash("md5");
  for (const { file, mtime } of entries) hash.update(`${file}:${mtime}\n`);
  return hash.digest("hex");
}

export function getOverview(
  contentPath: string,
  configPath: string,
  opts?: {
    depth?: number;
    keywords?: number;
    collapse?: boolean;
    collapseDepth?: number;
    maxRows?: number;
  },
): VaultOverview {
  const config = loadConfig(configPath);
  const { ignorer, fingerprint: ignoreFingerprint } = loadIgnorer(
    contentPath,
    configPath,
  );
  const maxDepth = opts?.depth ?? config.overview.depth;
  const maxKeywords = opts?.keywords ?? config.overview.keywords;
  const collapse = opts?.collapse ?? config.overview.collapse;
  const collapseDepth = opts?.collapseDepth ?? config.overview.collapseDepth;
  const maxRows = opts?.maxRows ?? config.overview.maxRows;
  const templatesFolder = config.templates.folder;

  // One stat pass feeds both cache layers: the whole-vault fingerprint (does
  // the cached RESULT still apply?) and the per-folder fingerprints (which
  // FolderData must be rebuilt?). Any file add/remove/touch at or within
  // maxDepth changes the whole-vault fingerprint — deeper notes are outside
  // the bounded walk and invisible to the result (#117); NAPKIN.md is a
  // vault .md file at the root, so context changes invalidate too. Resolved
  // options are part of the result key because they change the output.
  const stats = statOverviewFiles(contentPath, ignorer, maxDepth);
  const fingerprint = vaultFingerprint(stats);
  const optionsKey = `${maxDepth}|${maxKeywords}|${collapse}|${collapseDepth}|${maxRows}|${templatesFolder}`;

  // Fast path: nothing changed and the options match, so the previous answer
  // is returned without opening the per-folder data file at all.
  const cachedResult = loadOverviewCache<VaultOverview>(configPath, {
    fingerprint,
    optionsKey,
    ignoreFingerprint,
  });
  if (cachedResult) return cachedResult;

  const sigs = new Map(stats.map((sig) => [sig.file, sig]));
  const folderFiles = groupFilesByFolder(
    stats.map(({ file }) => file),
    templatesFolder,
  );

  const build = () =>
    buildThroughStore(configPath, (store, rebuild) =>
      syncAndRead(
        store,
        contentPath,
        ignoreFingerprint,
        templatesFolder,
        maxDepth,
        maxKeywords,
        collapse,
        collapseDepth,
        maxRows,
        folderFiles,
        sigs,
        rebuild,
      ),
    );
  let built: ReturnType<typeof build>;
  try {
    built = build();
  } catch (err) {
    if (!isOverviewStoreBusy(err)) throw err;
    const saved = loadOverviewCache<VaultOverview>(configPath, {
      optionsKey,
      ignoreFingerprint,
    });
    if (saved) {
      return {
        ...saved,
        problem: { state: "outdated", reason: messageOf(err) },
      };
    }
    built = waitForOverviewStore(build);
  }
  const { rows, problem } = built;
  const { folders, warnings } = rows;

  const contextPath = path.join(contentPath, "NAPKIN.md");
  const context = fs.existsSync(contextPath)
    ? fs.readFileSync(contextPath, "utf-8").trim()
    : undefined;

  // Row cap (fork extension): maxRows > 0 truncates the listing and reports
  // what was dropped; 0/unset is unlimited (upstream behavior).
  let overview = folders;
  let truncated: { rows: number; notes: number } | undefined;
  if (maxRows > 0 && folders.length > maxRows) {
    overview = folders.slice(0, maxRows);
    const dropped = folders.slice(maxRows);
    truncated = {
      rows: dropped.length,
      notes: dropped.reduce((sum, f) => sum + f.notes, 0),
    };
  }

  const result: VaultOverview = {
    ...(context ? { context } : {}),
    overview,
    ...(truncated ? { truncated } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  try {
    saveOverviewCache(configPath, {
      version: OVERVIEW_CACHE_VERSION,
      fingerprint,
      optionsKey,
      ignoreFingerprint,
      result,
    });
  } catch {
    // A read-only vault or a full disk costs the next run a recompute, not
    // this one an error.
  }
  if (problem?.state !== "unsaved") dropOldFoldersCache(configPath);
  return problem ? { ...result, problem } : result;
}

// Exported for differential testing against the pre-optimization oracle
// (src/core/__tests__/overview.equivalence.test.ts). Not public API.
export { stripNoise as _stripNoise, termCounts as _termCounts };
// _aggregateFolder: the #125 row-table verification oracle (tests only).
