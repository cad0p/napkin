import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT_USER_ERROR } from "../utils/exit-codes.js";
import { buildSearchGeneration } from "../utils/fts-build.js";
import {
  acquireBuildLock,
  hasFts5,
  ownsBuildLock,
  warnOnce,
} from "../utils/fts-index.js";
import {
  bold,
  dim,
  error,
  type OutputOptions,
  output,
} from "../utils/output.js";
import {
  findAncestorConfigDir,
  findVault,
  NAPKIN_MARKER,
  type VaultInfo,
} from "../utils/vault.js";

export interface RequireVaultAtOptions {
  /**
   * Also accept a path INSIDE a vault, not only the vault root. Off by
   * default: a write command must see the marker under the path it was
   * given. On for a read-only caller whose documented contract is "the
   * vault directory, or a path inside one" (`search-eval --vault`, #152).
   */
  allowInside?: boolean;
}

/**
 * The vault marker directly under `dir`: `.napkin/`, the nested
 * `.obsidian/.napkin/`, or `dir` itself when it names the marker directory.
 * Returns null when `dir` is not a vault root in either layout.
 */
function markerAt(dir: string): string | null {
  for (const candidate of [
    path.join(dir, NAPKIN_MARKER),
    path.join(dir, ".obsidian", NAPKIN_MARKER),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  // --vault may also name the .napkin dir itself.
  if (
    path.basename(dir) === NAPKIN_MARKER &&
    fs.existsSync(path.join(dir, "config.json"))
  ) {
    return dir;
  }
  return null;
}

/**
 * Resolve the vault a command was pointed at through `--vault`, never the
 * default one (#149 F10, #152).
 *
 * `findVault --vault <dir>` walks UP from the directory, and falls back to
 * the user's global vault when it finds nothing — so a typo'd path resolved,
 * indexed and wrote an unrelated vault. A caller that must see the vault it
 * was given uses this instead: it requires a marker at (or, with
 * `allowInside`, above) the path and refuses a `findVault` result that is a
 * different vault.
 *
 * Exits the process with {@link EXIT_USER_ERROR} when the path is not a
 * vault; it is a CLI guard, not a library helper.
 */
export function requireVaultAt(
  dir: string,
  opts: RequireVaultAtOptions = {},
): VaultInfo {
  const resolved = path.resolve(dir);
  const marker =
    markerAt(resolved) ??
    (opts.allowInside ? findAncestorConfigDir(resolved) : null);
  if (marker === null) {
    error(
      `No napkin vault at ${resolved}: expected ${path.join(resolved, NAPKIN_MARKER)}. ` +
        (opts.allowInside
          ? "Pass the directory that contains .napkin/, or a path inside one."
          : "A build writes the vault's cache, so it will not fall back to another vault."),
    );
    process.exit(EXIT_USER_ERROR);
  }
  const vault = findVault(resolved);
  // findVault walks up and would fall back to the global config: refuse a
  // result that is not the marker we found at (or above) the given path.
  if (path.resolve(vault.configPath) !== path.resolve(marker)) {
    error(`${resolved} is not a napkin vault root (${vault.configPath} is)`);
    process.exit(EXIT_USER_ERROR);
  }
  return vault;
}

/**
 * \`napkin index build\` (#142, #96 step 2): build and publish the FTS5
 * search index for the vault.
 *
 * This is the same code path the async search spawns as a child process
 * (fts-build-entry.ts), run in process — a one-shot CLI has no event loop to
 * protect and no host heap to leak into. It takes the cross-process build
 * lock, so a second invocation (or a search's child) waits for CURRENT
 * instead of starting a second build.
 */
export async function indexBuild(
  opts: OutputOptions & { vault?: string; chunk?: string },
) {
  const vault =
    opts.vault === undefined
      ? findVault(process.cwd())
      : requireVaultAt(opts.vault);
  const fts5 = hasFts5();
  if (!fts5) {
    warnOnce(
      "fts-unavailable",
      'the SQLite in this Node build has no FTS5 module, so search.engine "fts" ' +
        "cannot be served; using the scan engine instead. Napkin needs " +
        "Node >= 22.16 for the FTS5 index (the engines floor).",
    );
  }
  const lock = acquireBuildLock(vault.configPath);
  if (lock === null) {
    // Another process is building. Report it instead of racing it: the
    // vault's CURRENT keeps serving the generation it already has.
    output(opts, {
      json: () => ({ built: false, reason: "another build is running" }),
      human: () => {
        console.log(dim("another napkin process is building the index"));
      },
    });
    return;
  }
  try {
    const chunk =
      opts.chunk === undefined ? undefined : Number.parseInt(opts.chunk, 10);
    const result = buildSearchGeneration({
      configPath: vault.configPath,
      vaultPath: vault.contentPath,
      chunk: Number.isFinite(chunk) ? chunk : undefined,
      // The build is one synchronous stage: a timer cannot heartbeat the lock
      // inside it, so the loop does (#149 A1).
      heartbeat: () => lock.heartbeat(),
      isLockOwner: () => ownsBuildLock(vault.configPath),
    });
    output(opts, {
      json: () => ({ built: true, fts5, ...result }),
      human: () => {
        const truncated =
          result.truncated > 0 ? `, ${result.truncated} truncated` : "";
        console.log(
          `${bold("built")} ${result.gen} ${dim(
            `${result.notes} notes${truncated}, ${Math.round(result.bytes / 1024 / 1024)} MB, ${result.durationMs} ms`,
          )}`,
        );
        if (!fts5) {
          console.log(
            dim("this host has no FTS5, so only the scan engine serves"),
          );
        }
      },
    });
  } finally {
    lock.release();
  }
}
