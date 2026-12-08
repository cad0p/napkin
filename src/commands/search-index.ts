import { buildSearchGeneration } from "../utils/fts-build.js";
import { acquireBuildLock, hasFts5, warnOnce } from "../utils/fts-index.js";
import { bold, dim, type OutputOptions, output } from "../utils/output.js";
import { findVault } from "../utils/vault.js";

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
  const vault = findVault(opts.vault || process.cwd());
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
    });
    output(opts, {
      json: () => ({ built: true, fts5, ...result }),
      human: () => {
        console.log(
          `${bold("built")} ${result.gen} ${dim(
            `${result.notes} notes, ${Math.round(result.bytes / 1024 / 1024)} MB, ${result.durationMs} ms`,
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
