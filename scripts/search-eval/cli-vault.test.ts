import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// `--vault` resolution for the eval harness (#152). The harness resolves the
// vault through `requireVaultAt`, so a path with no marker fails instead of
// falling back to the developer's global vault — the run that built a
// `search-v3` generation into a real vault's cache and the two scratch tests
// that walked one. The documented contract survives: the vault directory, or
// a path inside one.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(repoRoot, "scripts/search-eval/cli.ts");
const fixtureDir = path.join(repoRoot, "scripts/fixtures/search-eval");
const fixtureVault = path.join(fixtureDir, "vault");
const fixtureQueries = path.join(fixtureDir, "queries.txt");

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-152-vault-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

/** Run the harness with `XDG_CONFIG_HOME` pinned to `xdg`, as a user's would be. */
function run(args: string[], xdg: string): Run {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", cli, ...args],
    {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
      env: { ...process.env, XDG_CONFIG_HOME: xdg },
    },
  );
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Every path under `root` with its size and mtime: a run that touched it shows. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(root, rel);
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = path.join(rel, entry.name);
      if (entry.isDirectory()) {
        out.push(`${childRel}/`);
        walk(childRel);
      } else {
        const stat = fs.statSync(path.join(root, childRel));
        out.push(`${childRel} ${stat.size} ${stat.mtimeMs}`);
      }
    }
  };
  walk("");
  return out.sort();
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The developer's global config, naming `vault` as the default. */
function globalConfig(name: string, vault: string): string {
  const xdg = path.join(dir, name);
  writeJson(path.join(xdg, "napkin", "config.json"), { vault });
  return xdg;
}

describe("search-eval --vault resolution (#152)", () => {
  test("a directory with no marker exits non-zero and never opens the global vault", () => {
    // A sentinel standing in for the developer's real vault: a valid one, so
    // the global fallback would resolve it, plus a note to index.
    const sentinel = path.join(dir, "sentinel-vault");
    fs.mkdirSync(path.join(sentinel, "notes"), { recursive: true });
    writeJson(path.join(sentinel, ".napkin", "config.json"), {
      search: { limit: 10 },
      vault: { root: ".." },
    });
    fs.writeFileSync(
      path.join(sentinel, "notes", "sentinel.md"),
      "# sentinel\n",
    );
    const before = snapshot(sentinel);
    const xdg = globalConfig("xdg-sentinel", sentinel);

    // The path the run is pointed at: a real directory, no vault marker.
    const notAVault = path.join(dir, "not-a-vault");
    fs.mkdirSync(notAVault);
    fs.writeFileSync(path.join(notAVault, "notes.md"), "# not a vault\n");
    const out = path.join(dir, "recorded.json");

    const result = run(
      ["--vault", notAVault, "--queries", fixtureQueries, "--record", out],
      xdg,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/No napkin vault/);
    // Nothing opened, nothing written: no recording, no marker in the path
    // it was given, and the sentinel exactly as it was (no dropped cache, no
    // built generation, no search).
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(path.join(notAVault, ".napkin"))).toBe(false);
    expect(snapshot(sentinel)).toEqual(before);
  }, 120_000);

  test("a path inside a vault is still accepted, and searches that vault", () => {
    // The documented contract: "dir containing .napkin/, or a path inside one".
    const vault = path.join(dir, "vault");
    fs.cpSync(fixtureVault, vault, { recursive: true });
    const inside = path.join(vault, "notes");
    const xdg = globalConfig("xdg-empty", path.join(dir, "somewhere-else"));
    const out = path.join(dir, "recorded.json");

    const result = run(
      ["--vault", inside, "--queries", fixtureQueries, "--record", out],
      xdg,
    );

    expect(result.stderr).not.toMatch(/No napkin vault/);
    expect(result.status, result.stderr).toBe(0);
    const recorded = JSON.parse(fs.readFileSync(out, "utf-8")) as {
      vault: { contentPath: string; fileCount: number };
      queries: unknown[];
    };
    // Resolved to the vault ABOVE the given path, not to the global config.
    expect(recorded.vault.contentPath).toBe(vault);
    expect(recorded.vault.fileCount).toBeGreaterThan(0);
    expect(recorded.queries.length).toBeGreaterThan(0);
  }, 120_000);

  test("accepts the nested .obsidian/.napkin/ layout", () => {
    // requireVaultAt sees the same two marker positions findVault does, so a
    // nested-layout vault is not refused for being at the root.
    const root = path.join(dir, "nested-vault");
    fs.mkdirSync(path.join(root, "notes"), { recursive: true });
    writeJson(path.join(root, ".obsidian", ".napkin", "config.json"), {
      search: { limit: 10 },
      vault: { root: "../..", obsidian: ".." },
    });
    fs.writeFileSync(
      path.join(root, "notes", "alpha.md"),
      "# alpha\nalpha doc\n",
    );
    const xdg = globalConfig("xdg-empty", path.join(dir, "somewhere-else"));
    const out = path.join(dir, "recorded.json");

    const result = run(
      ["--vault", root, "--queries", fixtureQueries, "--record", out],
      xdg,
    );

    expect(result.stderr).not.toMatch(/No napkin vault/);
    expect(result.status, result.stderr).toBe(0);
    const recorded = JSON.parse(fs.readFileSync(out, "utf-8")) as {
      vault: { contentPath: string; configPath: string };
    };
    expect(recorded.vault.contentPath).toBe(root);
    expect(recorded.vault.configPath).toBe(
      path.join(root, ".obsidian", ".napkin"),
    );
  }, 120_000);
});
