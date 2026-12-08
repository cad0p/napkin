import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { LandError, landPaths } from "./land.js";

/**
 * #138: a --vault spelled through a symlink yielded a prefix that climbed out
 * of the checkout ("../../link/vault/"), which no op path and no checkout
 * path could ever match. The prefix is now resolved physically and refused
 * when it still climbs.
 *
 * A real repository cannot produce that shape anymore: git's `--show-toplevel`
 * is always an ancestor of the cwd it ran in, and both sides are physical
 * spellings. So git's answer is stubbed — what is under test is the refusal,
 * not git — and the stub is the internal-error shape the guard names: a vault
 * root that the repository git resolved does not contain.
 */
const gitSays = vi.hoisted(() => ({ root: "" }));

vi.mock("../utils/git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/git.js")>();
  return {
    ...actual,
    resolveRepo: () => ({
      root: gitSays.root,
      prefix: "",
      gitDir: path.join(gitSays.root, ".git"),
      commonDir: path.join(gitSays.root, ".git"),
    }),
  };
});

const roots: string[] = [];

function dir(): string {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-land-escape-"));
  roots.push(made);
  return made;
}

afterEach(() => {
  for (const made of roots.splice(0)) {
    fs.rmSync(made, { recursive: true, force: true });
  }
});

describe("a vault outside the checkout git resolved (#138)", () => {
  test("landPaths refuses the climbing prefix instead of carrying it", () => {
    const root = dir();
    const vault = path.join(root, "checkout");
    fs.mkdirSync(path.join(vault, ".napkin"), { recursive: true });
    gitSays.root = path.join(root, "elsewhere");
    expect(() => landPaths(vault, path.join(vault, ".napkin"))).toThrow(
      LandError,
    );
    expect(() => landPaths(vault, path.join(vault, ".napkin"))).toThrow(
      /is not inside the checkout .*: land commits a vault only from the repository that holds it/,
    );
  });

  test("a vault inside the checkout keeps an empty prefix", () => {
    const root = dir();
    const vault = path.join(root, "checkout");
    fs.mkdirSync(path.join(vault, ".napkin"), { recursive: true });
    fs.mkdirSync(path.join(vault, ".git"), { recursive: true });
    gitSays.root = vault;
    const paths = landPaths(vault, path.join(vault, ".napkin"));
    expect(paths.repoRoot).toBe(vault);
    expect(paths.prefix).toBe("");
    expect(paths.vaultRoot).toBe(fs.realpathSync(vault));
    expect(paths.configPath).toBe(fs.realpathSync(path.join(vault, ".napkin")));
  });
});
