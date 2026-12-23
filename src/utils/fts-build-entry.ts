#!/usr/bin/env node
/**
 * Entry point of the index builder child process (#142, #96 step 2).
 *
 * A separate module on purpose: the child loads the builder and the store and
 * nothing else of napkin (no CLI parser, no SDK), so its heap cap is spent on
 * note text rather than on the host application. `runBuildFromArgv` also
 * nices itself, so a build never competes with the host's foreground work.
 */

import { runBuildFromArgv } from "./fts-build.js";

// One entry, two jobs (#188): a build publishes a new generation, a refresh
// walks the vault and applies the diff to the published one — the walk a
// search used to do on the caller's path, moved off it. The refresh module is
// imported dynamically on purpose: a build keeps the light graph this entry
// was created for (builder + store, no search engine).
const argv = process.argv.slice(2);
if (argv.includes("--refresh")) {
  const { runRefreshFromArgv } = await import("./index-refresh.js");
  process.exitCode = await runRefreshFromArgv(argv);
} else {
  process.exitCode = runBuildFromArgv(argv);
}
