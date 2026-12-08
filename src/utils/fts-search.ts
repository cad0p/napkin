/**
 * One FTS5 query against the store (#142, #96 step 2).
 *
 * The translation lives in fts-index.ts; this module is the thin,
 * failure-tolerant seam the two search paths share, so the sync and the async
 * engine branch cannot disagree about what a query means or when to fall
 * back. Ranking (bm25 weights, the fallback chain) is #96 step 3's; here a
 * query either yields candidates or reports that FTS5 cannot answer it and
 * the scan engine takes over.
 */

import { translateFtsQuery } from "./fts-index.js";
import type { QueryableIndexStore } from "./index-store.js";

/** One FTS hit, before the per-hit facts (links) are attached. */
export interface FtsCandidate {
  file: string;
  /** Negated bm25: higher is better. */
  score: number;
  mtime: number;
}

/**
 * Query the index, or null when FTS5 cannot answer this one.
 *
 * Null is the fallback signal: the query has no token to search for, or the
 * MATCH expression was rejected (it never can be, given the tokenizer and the
 * quoting, so a throw here means the database, not the query). Callers answer
 * that search from the scan engine rather than showing an error.
 */
export function ftsQuery(
  store: QueryableIndexStore,
  query: string,
  folderScope: string | null,
  limit: number,
): FtsCandidate[] | null {
  const match = translateFtsQuery(query);
  if (match === null) return null;
  try {
    return store.ftsSearch(match, folderScope, Math.max(1, limit));
  } catch {
    return null;
  }
}

/**
 * bm25 scores can be arbitrarily small (a two-note vault scores in micro
 * units), so the scan engine's one-decimal rounding would collapse a whole
 * result list into ties. Six decimals keeps the ordering the SQL produced
 * without publishing float noise.
 */
export function roundFtsScore(score: number): number {
  return Math.round(score * 1e6) / 1e6;
}
