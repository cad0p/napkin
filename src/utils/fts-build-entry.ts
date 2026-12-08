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

process.exitCode = runBuildFromArgv(process.argv.slice(2));
