import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const CACHE_FILE = "overview-cache.json";

/**
 * Cache format version, stored in the result cache and in the store. Bump
 * when the persisted shape or the computation behind it changes: an unknown
 * version is a miss, never an error. One constant for both on purpose: the
 * stored rows feed the result, so a tokenizer change invalidates both.
 *
 * v3 (#117): the vault walk is bounded to the configured overview depth, so
 * fingerprints cover only the files the overview can use — a v2 fingerprint
 * (whole vault) must never be compared against a v3 one (bounded).
 */
export const OVERVIEW_CACHE_VERSION = 3;

// ─── Whole-result cache ─────────────────────────────────────────────

export interface OverviewCacheKey {
  /** Whole-vault fingerprint (paths + mtimes), see vaultFingerprint. */
  fingerprint: string;
  /** Resolved options the result was computed with (depth, keywords, ...). */
  optionsKey: string;
  /** Ignore-relevant state (config flags + ignore file signatures). */
  ignoreFingerprint: string;
}

export interface OverviewCacheData<T> extends OverviewCacheKey {
  version: number;
  result: T;
}

/**
 * Load the cached overview result if the vault fingerprint, the resolved
 * options, and the ignore state all match. Returns null on miss, mismatch,
 * or corruption. Without a fingerprint: the last saved result, however old.
 *
 * Single-entry cache, same trade-off as the search cache: the stored result
 * is a few KB, and the dominant call pattern (agents re-running `napkin
 * overview` with default options between reads) hits one variant. This is
 * the only check on the warm/no-change path — the (much larger) per-folder
 * data file is not even opened.
 */
export function loadOverviewCache<T>(
  configPath: string,
  key: Omit<OverviewCacheKey, "fingerprint"> & { fingerprint?: string },
): T | null {
  try {
    const raw = fs.readFileSync(path.join(configPath, CACHE_FILE), "utf-8");
    const data = JSON.parse(raw) as Partial<OverviewCacheData<T>>;
    if (data.version !== OVERVIEW_CACHE_VERSION) return null;
    if (key.fingerprint !== undefined && data.fingerprint !== key.fingerprint) {
      return null;
    }
    if (data.optionsKey !== key.optionsKey) return null;
    if (data.ignoreFingerprint !== key.ignoreFingerprint) return null;
    return data.result ?? null;
  } catch {
    return null;
  }
}

export function saveOverviewCache<T>(
  configPath: string,
  data: OverviewCacheData<T>,
): void {
  writeAtomic(path.join(configPath, CACHE_FILE), JSON.stringify(data));
}

// ─── Shared helpers ─────────────────────────────────────────────────

/**
 * Delete what napkin kept per folder in JSON before the store was the only
 * one (#175), the temp files of interrupted writes included.
 */
export function dropOldFoldersCache(configPath: string): void {
  try {
    for (const name of fs.readdirSync(configPath)) {
      if (!name.startsWith("overview-folders-cache.json")) continue;
      fs.rmSync(path.join(configPath, name), { force: true });
    }
  } catch {
    // They only take up space: the next run tries again.
  }
}

/** Write via a same-directory temp file + rename (never a torn cache). */
function writeAtomic(filePath: string, payload: string): void {
  // pid + random suffix: two writers (or a run that crashed mid-write) never
  // share a temp path, so one cannot clobber the other's half-written file.
  const tmpPath = path.join(
    path.dirname(filePath),
    `${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, payload);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup; the write error below is the one that matters.
    }
    throw err;
  }
}
