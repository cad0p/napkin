import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Test-run setup (#152): point `XDG_CONFIG_HOME` at an empty per-run
 * directory so `globalConfigPath()` names a file that does not exist.
 *
 * `findVault` falls back to the vault registered in the developer's global
 * config when the walk-up finds no `.napkin/`. That is the right behaviour
 * for a read command, and a trap in a test: a fixture path that misses its
 * marker resolved the maintainer's real vault, which the run then walked,
 * indexed and could write (twice on 2026-12-08, #149 review and #151 review).
 * With this setup the fallback finds no config, so `findVault` throws
 * `VaultNotFoundError` instead of opening a real vault.
 *
 * The guard sits at `findVault`, so every caller inherits it: `new Napkin()`,
 * `buildVaultOverview`, `graph`, `land`.
 *
 * Tests that exercise the fallback isolate the config themselves
 * (`src/utils/vault.test.ts`, `src/commands/init.test.ts`): they save
 * `process.env.XDG_CONFIG_HOME`, point it at their own directory and restore
 * the saved value — which is this one. `globalConfigPath` prefers
 * `XDG_CONFIG_HOME` over `homeDir`, so a test may not isolate the fallback
 * through `homeDir` alone: set `XDG_CONFIG_HOME`, or this file wins silently.
 *
 * A test that spawns a child and passes an explicit `env` must carry
 * `XDG_CONFIG_HOME` through — `{ ...process.env, X: "y" }` does, a hand-built
 * env object does not.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-test-xdg-"));

process.env.XDG_CONFIG_HOME = dir;

// One directory per test file (each file runs in its own fork); remove it
// with the process that made it.
process.on("exit", () => {
  fs.rmSync(dir, { recursive: true, force: true });
});
