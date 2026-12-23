import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTempVault } from "./test-helpers.js";
import {
  findAncestorConfigDir,
  findAncestorVault,
  findVault,
  getVaultConfig,
  globalConfigPath,
  NAPKIN_MARKER,
  setGlobalVaultIfUnset,
  VaultNotFoundError,
} from "./vault.js";

let vault: { path: string; vaultPath: string; cleanup: () => void };

beforeEach(() => {
  vault = createTempVault();
});

afterEach(() => {
  vault.cleanup();
});

describe("findVault", () => {
  test("finds vault from project root", () => {
    const result = findVault(vault.path);
    expect(result.configPath).toBe(path.join(vault.path, NAPKIN_MARKER));
  });

  test("finds vault from subdirectory", () => {
    const sub = path.join(vault.path, "some", "nested", "dir");
    fs.mkdirSync(sub, { recursive: true });
    const result = findVault(sub);
    expect(result.configPath).toBe(path.join(vault.path, NAPKIN_MARKER));
  });

  test("throws VaultNotFoundError when none found", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-auto-"));
    const origXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpDir; // isolate from global config
    try {
      expect(() => findVault(tmpDir)).toThrow(
        /No napkin vault found[\s\S]*--vault/,
      );
      // Must not create any stray vault artifacts
      expect(fs.existsSync(path.join(tmpDir, NAPKIN_MARKER))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, "NAPKIN.md"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".obsidian"))).toBe(false);
    } finally {
      if (origXdg !== undefined) process.env.XDG_CONFIG_HOME = origXdg;
      else delete process.env.XDG_CONFIG_HOME;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("falls back to global vault from XDG config", () => {
    const globalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "napkin-global-vault-"),
    );
    const configDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "napkin-global-config-"),
    );
    const napkinConfigDir = path.join(configDir, "napkin");
    fs.mkdirSync(napkinConfigDir, { recursive: true });
    // Create a vault in globalDir
    const napkinDir = path.join(globalDir, NAPKIN_MARKER);
    fs.mkdirSync(path.join(napkinDir, ".obsidian"), { recursive: true });
    fs.writeFileSync(
      path.join(napkinDir, "config.json"),
      JSON.stringify({ vault: { root: "..", obsidian: "../.obsidian" } }),
    );
    // Write global config pointing to globalDir
    fs.writeFileSync(
      path.join(napkinConfigDir, "config.json"),
      JSON.stringify({ vault: globalDir }),
    );
    const origXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
    try {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-fallback-"));
      const result = findVault(tmpDir);
      expect(result.configPath).toBe(path.join(globalDir, NAPKIN_MARKER));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } finally {
      if (origXdg !== undefined) process.env.XDG_CONFIG_HOME = origXdg;
      else delete process.env.XDG_CONFIG_HOME;
      fs.rmSync(globalDir, { recursive: true, force: true });
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("throws when global config is invalid", () => {
    const configDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "napkin-bad-config-"),
    );
    const napkinConfigDir = path.join(configDir, "napkin");
    fs.mkdirSync(napkinConfigDir, { recursive: true });
    fs.writeFileSync(path.join(napkinConfigDir, "config.json"), "not json");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-no-vault-"));
    const origXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
    try {
      // No vault anywhere — must throw, never create one
      expect(() => findVault(tmpDir)).toThrow(VaultNotFoundError);
      expect(fs.existsSync(path.join(tmpDir, NAPKIN_MARKER))).toBe(false);
    } finally {
      if (origXdg !== undefined) process.env.XDG_CONFIG_HOME = origXdg;
      else delete process.env.XDG_CONFIG_HOME;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("throws when .napkin/ exists but config lacks vault.root", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-only-test-"));
    fs.mkdirSync(path.join(tmpDir, NAPKIN_MARKER));
    try {
      // A bare .napkin/ with no config is the legacy embedded layout —
      // refused, not guessed.
      expect(() => findVault(tmpDir)).toThrow(VaultNotFoundError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe("home-folder vault prohibition", () => {
    // A temp dir acts as a FAKE $HOME — tests never touch the real
    // ~/.napkin / real $HOME. The homeDir param is the private test seam.
    let fakeHome: string;
    let configDir: string;
    let origXdg: string | undefined;

    beforeEach(() => {
      fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-home-"));
      configDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-home-config-"));
      origXdg = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = configDir; // isolate from real global config
    });

    afterEach(() => {
      if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = origXdg;
      fs.rmSync(configDir, { recursive: true, force: true });
      fs.rmSync(fakeHome, { recursive: true, force: true });
    });

    function writeGlobalConfig(vault: string): string {
      const napkinConfigDir = path.join(configDir, "napkin");
      fs.mkdirSync(napkinConfigDir, { recursive: true });
      const configPath = path.join(napkinConfigDir, "config.json");
      fs.writeFileSync(configPath, JSON.stringify({ vault }));
      return configPath;
    }

    function makeValidVault(dir: string): void {
      const napkinDir = path.join(dir, NAPKIN_MARKER);
      fs.mkdirSync(path.join(napkinDir, ".obsidian"), { recursive: true });
      fs.writeFileSync(
        path.join(napkinDir, "config.json"),
        JSON.stringify({ vault: { root: "..", obsidian: "../.obsidian" } }),
      );
    }

    function strayHomeMarker(): void {
      fs.mkdirSync(path.join(fakeHome, NAPKIN_MARKER));
    }

    test("skips a stray $HOME/.napkin and resolves the global vault instead", () => {
      strayHomeMarker();
      const globalDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "napkin-home-global-vault-"),
      );
      try {
        makeValidVault(globalDir);
        writeGlobalConfig(globalDir);
        const sub = path.join(fakeHome, "some", "project");
        fs.mkdirSync(sub, { recursive: true });
        const result = findVault(sub, fakeHome);
        expect(result.configPath).toBe(path.join(globalDir, NAPKIN_MARKER));
      } finally {
        fs.rmSync(globalDir, { recursive: true, force: true });
      }
    });

    test("throws with the stray hint when no global vault exists", () => {
      strayHomeMarker();
      const sub = path.join(fakeHome, "some", "project");
      fs.mkdirSync(sub, { recursive: true });
      let msg = "";
      try {
        findVault(sub, fakeHome);
        expect.unreachable("expected VaultNotFoundError");
      } catch (e) {
        expect(e).toBeInstanceOf(VaultNotFoundError);
        msg = (e as Error).message;
      }
      expect(msg).toContain("Found $HOME/.napkin");
      expect(msg).toContain("not supported");
    });

    test("findAncestorVault / findAncestorConfigDir skip the home marker", () => {
      strayHomeMarker();
      const sub = path.join(fakeHome, "some", "project");
      fs.mkdirSync(sub, { recursive: true });
      expect(findAncestorVault(sub, fakeHome)).toBeNull();
      expect(findAncestorConfigDir(sub, fakeHome)).toBeNull();
    });

    test("nested .obsidian/.napkin at home is skipped too", () => {
      fs.mkdirSync(path.join(fakeHome, ".obsidian", NAPKIN_MARKER), {
        recursive: true,
      });
      const sub = path.join(fakeHome, "some", "project");
      fs.mkdirSync(sub, { recursive: true });
      expect(findAncestorVault(sub, fakeHome)).toBeNull();
      expect(findAncestorConfigDir(sub, fakeHome)).toBeNull();
      expect(() => findVault(sub, fakeHome)).toThrow(VaultNotFoundError);
    });

    test("a vault at fakeHome/project still resolves (only the exact home dir is skipped)", () => {
      const project = path.join(fakeHome, "project");
      fs.mkdirSync(project, { recursive: true });
      makeValidVault(project);
      const sub = path.join(project, "notes");
      fs.mkdirSync(sub, { recursive: true });
      const result = findVault(sub, fakeHome);
      expect(result.configPath).toBe(path.join(project, NAPKIN_MARKER));
      expect(findAncestorVault(sub, fakeHome)).toBe(project);
    });

    test("global config vault pointing at fake home is rejected (with hint)", () => {
      strayHomeMarker();
      writeGlobalConfig(fakeHome); // vault: "<fakeHome>" resolves to home
      const sub = path.join(fakeHome, "some", "project");
      fs.mkdirSync(sub, { recursive: true });
      let msg = "";
      try {
        findVault(sub, fakeHome);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain("Found $HOME/.napkin");
      expect(msg).toContain("not supported");
    });

    test('global config vault: "~" never resolves home', () => {
      strayHomeMarker();
      writeGlobalConfig("~");
      const sub = path.join(fakeHome, "some", "project");
      fs.mkdirSync(sub, { recursive: true });
      let threw = false;
      try {
        findVault(sub, fakeHome);
      } catch (e) {
        threw = e instanceof VaultNotFoundError;
      }
      expect(threw).toBe(true);
    });

    test('global config vault: "~/.napkin" is rejected', () => {
      strayHomeMarker();
      writeGlobalConfig("~/.napkin");
      const sub = path.join(fakeHome, "some", "project");
      fs.mkdirSync(sub, { recursive: true });
      expect(() => findVault(sub, fakeHome)).toThrow(VaultNotFoundError);
    });

    test("setGlobalVaultIfUnset refuses home and $HOME/.napkin", () => {
      strayHomeMarker();
      const r1 = setGlobalVaultIfUnset(fakeHome, fakeHome);
      expect(r1.set).toBe(false);
      expect(fs.existsSync(r1.configPath)).toBe(false); // no write happened

      const r2 = setGlobalVaultIfUnset(
        path.join(fakeHome, NAPKIN_MARKER),
        fakeHome,
      );
      expect(r2.set).toBe(false);
      expect(fs.existsSync(r2.configPath)).toBe(false);
    });

    test("end-to-end: findVault from a subdir with global vault = fakeHome throws", () => {
      strayHomeMarker();
      writeGlobalConfig(fakeHome);
      const sub = path.join(fakeHome, "some", "project");
      fs.mkdirSync(sub, { recursive: true });
      expect(() => findVault(sub, fakeHome)).toThrow(VaultNotFoundError);
    });
  });

  describe("layout: embedded (.napkin/.obsidian/)", () => {
    test("contentPath is .napkin/, obsidianPath is .napkin/.obsidian/", () => {
      const result = findVault(vault.path);
      expect(result.contentPath).toBe(path.join(vault.path, NAPKIN_MARKER));
      expect(result.configPath).toBe(path.join(vault.path, NAPKIN_MARKER));
      expect(result.obsidianPath).toBe(
        path.join(vault.path, NAPKIN_MARKER, ".obsidian"),
      );
    });

    test("config without vault field is refused with a migration hint", () => {
      // Simulate a pre-layout vault: config.json has no vault field. The
      // implicit embedded-layout fallback is gone — it must throw and tell
      // the user how to migrate.
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "napkin-existing-test-"),
      );
      const napkinDir = path.join(tmpDir, NAPKIN_MARKER);
      fs.mkdirSync(path.join(napkinDir, ".obsidian"), { recursive: true });
      fs.writeFileSync(
        path.join(napkinDir, "config.json"),
        JSON.stringify({
          overview: { depth: 3, keywords: 8 },
          daily: { folder: "daily", format: "YYYY-MM-DD" },
        }),
      );
      fs.writeFileSync(path.join(napkinDir, "README.md"), "# Hello");

      try {
        try {
          findVault(tmpDir);
          expect.unreachable("expected VaultNotFoundError");
        } catch (e) {
          expect(e).toBeInstanceOf(VaultNotFoundError);
          const msg = (e as Error).message;
          expect(msg).toContain("legacy embedded layout");
          expect(msg).toContain('"root": ".."');
          expect(msg).toContain('"root": "."');
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test("nested layout gets a sibling-root hint pointing two levels up", () => {
      // Legacy vault in the nested position: <dir>/.obsidian/.napkin/
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "napkin-existing-test-"),
      );
      const napkinDir = path.join(tmpDir, ".obsidian", NAPKIN_MARKER);
      fs.mkdirSync(path.join(napkinDir, ".obsidian"), { recursive: true });
      fs.writeFileSync(
        path.join(napkinDir, "config.json"),
        JSON.stringify({
          overview: { depth: 3, keywords: 8 },
          daily: { folder: "daily", format: "YYYY-MM-DD" },
        }),
      );
      fs.writeFileSync(path.join(napkinDir, "README.md"), "# Hello");

      try {
        try {
          findVault(tmpDir);
          expect.unreachable("expected VaultNotFoundError");
        } catch (e) {
          expect(e).toBeInstanceOf(VaultNotFoundError);
          const msg = (e as Error).message;
          expect(msg).toContain("legacy embedded layout");
          expect(msg).toContain('"root": "../.."');
          expect(msg).toContain('"root": "."');
          expect(msg).toContain("missing, unreadable");
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("layout: sibling (.napkin/ alongside .obsidian/)", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-sibling-test-"));
      // Existing Obsidian vault with .obsidian/ at root
      fs.mkdirSync(path.join(tmpDir, ".obsidian"), { recursive: true });
      // napkin adopted — .napkin/ as sibling
      fs.mkdirSync(path.join(tmpDir, NAPKIN_MARKER), { recursive: true });
      // config tells napkin the layout
      fs.writeFileSync(
        path.join(tmpDir, NAPKIN_MARKER, "config.json"),
        JSON.stringify({ vault: { root: "..", obsidian: "../.obsidian" } }),
      );
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test("contentPath is parent dir, obsidianPath is sibling .obsidian/", () => {
      const result = findVault(tmpDir);
      expect(result.contentPath).toBe(tmpDir);
      expect(result.configPath).toBe(path.join(tmpDir, NAPKIN_MARKER));
      expect(result.obsidianPath).toBe(path.join(tmpDir, ".obsidian"));
    });

    test("finds vault from subdirectory", () => {
      const sub = path.join(tmpDir, "notes", "deep");
      fs.mkdirSync(sub, { recursive: true });
      const result = findVault(sub);
      expect(result.contentPath).toBe(tmpDir);
    });
  });

  describe("layout: nested (.obsidian/.napkin/)", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-nested-test-"));
      // Existing Obsidian vault
      fs.mkdirSync(path.join(tmpDir, ".obsidian", NAPKIN_MARKER), {
        recursive: true,
      });
      // config inside .obsidian/.napkin/
      fs.writeFileSync(
        path.join(tmpDir, ".obsidian", NAPKIN_MARKER, "config.json"),
        JSON.stringify({ vault: { root: "../..", obsidian: ".." } }),
      );
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test("contentPath is grandparent, obsidianPath is parent .obsidian/", () => {
      const result = findVault(tmpDir);
      expect(result.contentPath).toBe(tmpDir);
      expect(result.configPath).toBe(
        path.join(tmpDir, ".obsidian", NAPKIN_MARKER),
      );
      expect(result.obsidianPath).toBe(path.join(tmpDir, ".obsidian"));
    });
  });
});

describe("global-config fallback is off in the test run (#152)", () => {
  // src/vitest-setup.ts points XDG_CONFIG_HOME at an empty per-run directory
  // before this file loads. Without it, findVault on a directory with no
  // marker falls back to the developer's real vault — which the run then
  // walks, indexes and can write (#149 review, #151 review).
  test("XDG_CONFIG_HOME names a directory with no napkin config", () => {
    expect(process.env.XDG_CONFIG_HOME).toBeTruthy();
    expect(fs.existsSync(globalConfigPath())).toBe(false);
  });

  test("findVault on a directory with no marker throws VaultNotFoundError", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-guard-"));
    try {
      expect(() => findVault(tmpDir)).toThrow(VaultNotFoundError);
      // No fallback, and no stray vault created in the directory it was given.
      expect(fs.existsSync(path.join(tmpDir, NAPKIN_MARKER))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("findAncestorVault / findAncestorConfigDir (structural walk-up)", () => {
  const tmpDirs: string[] = [];

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-ancestor-"));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves the plain .napkin/ marker: vaultDir = containing dir, configDir = the marker", () => {
    const vault = makeTmpDir();
    fs.mkdirSync(path.join(vault, NAPKIN_MARKER));
    const nested = path.join(vault, "a", "b");
    fs.mkdirSync(nested, { recursive: true });

    expect(findAncestorVault(vault)).toBe(vault);
    expect(findAncestorVault(nested)).toBe(vault);
    expect(findAncestorConfigDir(vault)).toBe(path.join(vault, NAPKIN_MARKER));
    expect(findAncestorConfigDir(nested)).toBe(path.join(vault, NAPKIN_MARKER));
  });

  test("resolves the nested .obsidian/.napkin/ layout", () => {
    const vault = makeTmpDir();
    fs.mkdirSync(path.join(vault, ".obsidian", NAPKIN_MARKER), {
      recursive: true,
    });
    const nested = path.join(vault, "notes", "deep");
    fs.mkdirSync(nested, { recursive: true });

    expect(findAncestorVault(vault)).toBe(vault);
    expect(findAncestorVault(nested)).toBe(vault);
    expect(findAncestorConfigDir(vault)).toBe(
      path.join(vault, ".obsidian", NAPKIN_MARKER),
    );
    expect(findAncestorConfigDir(nested)).toBe(
      path.join(vault, ".obsidian", NAPKIN_MARKER),
    );
  });

  test("plain .napkin/ wins over .obsidian/.napkin/ when both exist at the same level (precedence)", () => {
    const vault = makeTmpDir();
    fs.mkdirSync(path.join(vault, NAPKIN_MARKER));
    fs.mkdirSync(path.join(vault, ".obsidian", NAPKIN_MARKER), {
      recursive: true,
    });

    expect(findAncestorVault(vault)).toBe(vault);
    expect(findAncestorConfigDir(vault)).toBe(path.join(vault, NAPKIN_MARKER));
  });

  test("returns null for a non-vault tree", () => {
    const tree = makeTmpDir();
    const nested = path.join(tree, "x", "y");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "notes.md"), "# hi");

    expect(findAncestorVault(tree)).toBeNull();
    expect(findAncestorVault(nested)).toBeNull();
    expect(findAncestorConfigDir(tree)).toBeNull();
    expect(findAncestorConfigDir(nested)).toBeNull();
  });

  test("a FILE named .napkin is not a marker (isDirectory guard)", () => {
    const vault = makeTmpDir();
    fs.writeFileSync(path.join(vault, NAPKIN_MARKER), "not a dir");
    const nested = path.join(vault, "sub");
    fs.mkdirSync(nested);

    expect(findAncestorVault(vault)).toBeNull();
    expect(findAncestorVault(nested)).toBeNull();
    expect(findAncestorConfigDir(vault)).toBeNull();
    expect(findAncestorConfigDir(nested)).toBeNull();
  });

  test("walking from the filesystem root terminates with null", () => {
    const root = path.parse(process.cwd()).root;
    expect(findAncestorVault(root)).toBeNull();
    expect(findAncestorConfigDir(root)).toBeNull();
  });
});

describe("getVaultConfig", () => {
  test("reads existing config file", () => {
    const obsidianPath = path.join(vault.path, NAPKIN_MARKER, ".obsidian");
    const config = getVaultConfig(obsidianPath, "app.json");
    expect(config).not.toBeNull();
    expect(config?.alwaysUpdateLinks).toBe(true);
  });

  test("returns null for missing config", () => {
    const obsidianPath = path.join(vault.path, NAPKIN_MARKER, ".obsidian");
    const config = getVaultConfig(obsidianPath, "nonexistent.json");
    expect(config).toBeNull();
  });
});
