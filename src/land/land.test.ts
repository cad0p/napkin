import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { land } from "../commands/land.js";
import { __setGitVersionForTest, readAttributes } from "../utils/git.js";

// Land spawns git itself, so the developer's global config (a machine-wide
// git-lfs driver, say) must not reach it: the helper below and the code
// under test then read the same config.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

import {
  ABANDONED_STATE_AGE_MS,
  canonicalPath,
  continueOptions,
  LandConflictError,
  LandError,
  type LandOptions,
  type LandResult,
  landPaths,
  landStatePath,
  landStatus,
  readState,
  reclaimAbandonedStates,
  runLand,
} from "./land.js";

/**
 * #175 acceptance tests: a bare repository as origin, a second checkout as
 * "another session", and the real main checkout. No worktree is created —
 * land never needs one (r3 §9 Q7 (c)).
 */

interface World {
  root: string;
  origin?: string;
  checkout: string;
  scratch: string;
  ops: string;
  cleanup: () => void;
}

interface Proc {
  status: number;
  stdout: string;
  stderr: string;
}

function run(dir: string, args: readonly string[]): Proc {
  const result = spawnSync("git", [...args], {
    cwd: dir,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return {
    status: result.status ?? -1,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function git(dir: string, ...args: string[]): string {
  const result = run(dir, args);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} in ${dir}: ${result.stderr}`);
  }
  return result.stdout;
}

function write(dir: string, rel: string, content: string): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function read(dir: string, rel: string): string {
  return fs.readFileSync(path.join(dir, rel), "utf-8");
}

/** The content of a path at a ref, in a bare repo or a checkout. */
function show(dir: string, ref: string, rel: string): string {
  return git(dir, "show", `${ref}:${rel}`);
}

function initRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
}

/** A second checkout of origin, as another session's working copy. */
function session(world: World, name: string): string {
  const dir = path.join(world.root, name);
  initRepo(dir);
  if (world.origin === undefined) {
    throw new Error("a session needs an origin");
  }
  git(dir, "remote", "add", "origin", world.origin);
  git(dir, "fetch", "-q", "origin", "main");
  git(dir, "merge", "-q", "--ff-only", "FETCH_HEAD");
  return dir;
}

function pushFrom(world: World, dir: string, message: string): void {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  git(dir, "push", "-q", "origin", "HEAD:refs/heads/main");
  void world;
}

function makeWorld(options: { origin?: boolean } = {}): World {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-land-test-"));
  let origin: string | undefined;
  if (options.origin !== false) {
    origin = path.join(root, "origin.git");
    fs.mkdirSync(origin);
    git(origin, "init", "-q", "--bare", "-b", "main");
  }
  const checkout = path.join(root, "checkout");
  initRepo(checkout);
  write(
    checkout,
    ".napkin/config.json",
    JSON.stringify({
      vault: { root: ".." },
      daily: { folder: "daily", format: "YYYY-MM-DD" },
      templates: { folder: "Templates" },
    }),
  );
  write(checkout, "notes/a.md", "# A\nalpha line\nbeta line\n");
  write(checkout, "notes/b.md", "# B\nsecond note\n");
  write(checkout, "Templates/Debugging.md", "# {{title}}\n\n## Log\n");
  write(checkout, "Templates/Daily Note.md", "# {{date}}\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", "seed");
  if (origin !== undefined) {
    git(checkout, "remote", "add", "origin", origin);
    git(checkout, "push", "-q", "-u", "origin", "main");
  }
  const scratch = path.join(root, "scratch");
  fs.mkdirSync(scratch, { recursive: true });
  return {
    root,
    origin,
    checkout,
    scratch,
    ops: path.join(scratch, "ops.json"),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function writeOps(world: World, ops: unknown, file = world.ops): void {
  fs.writeFileSync(file, JSON.stringify(ops, null, 2));
}

function options(
  world: World,
  overrides: Partial<LandOptions> = {},
): LandOptions {
  const paths = landPaths(world.checkout, path.join(world.checkout, ".napkin"));
  return {
    ...paths,
    opsPath: world.ops,
    scratchDir: world.scratch,
    run: "run-1",
    through: "entry-9",
    label: "distill",
    origin: "origin",
    defaultBranch: "main",
    skipRecentSeconds: 0,
    sleep: () => {},
    ...overrides,
  };
}

function landIt(
  world: World,
  overrides: Partial<LandOptions> = {},
): LandResult {
  return runLand(options(world, overrides));
}

function branchHead(dir: string, branch = "main"): string {
  return git(dir, "rev-parse", branch);
}

function subject(dir: string, sha: string): string {
  return git(dir, "log", "-1", "--format=%s", sha);
}

function body(dir: string, sha: string): string {
  return git(dir, "log", "-1", "--format=%B", sha);
}

const worlds: World[] = [];

function world(options: { origin?: boolean } = {}): World {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

afterEach(() => {
  for (const made of worlds.splice(0)) made.cleanup();
});

/** The local date getDailyPath formats (never toISOString, which is UTC). */
function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const appendOps = (rel: string, text: string) => ({
  version: 1,
  summary: `append to ${rel}`,
  ops: [{ op: "append", path: rel, text }],
});

describe("commit (a): the whole checkout", () => {
  test("carries another session's edit and a new note", () => {
    const w = world();
    write(w.checkout, "notes/session2.md", "# Session 2\nwritten by hand\n");
    write(w.checkout, "notes/b.md", "# B\nsecond note, edited\n");
    writeOps(w, appendOps("notes/a.md", "- landed"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.carried.map((file) => file.path).sort()).toEqual([
      "notes/b.md",
      "notes/session2.md",
    ]);
    expect(subject(w.checkout, result.commitA)).toMatch(
      /^autocommit: 2 files written by session distill$/,
    );
    // origin carries (a) and (b): the content is there, and nothing reverted.
    const tip = branchHead(w.origin as string, "main");
    expect(tip).toBe(result.sha);
    expect(show(w.origin as string, "main", "notes/session2.md")).toContain(
      "written by hand",
    );
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "second note, edited",
    );
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "- landed",
    );
    // the checkout is clean at origin's tip
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    expect(branchHead(w.checkout)).toBe(tip);
  });

  test("a file modified after the snapshot stays dirty and lands next time", () => {
    const w = world();
    write(w.checkout, "notes/late.md", "# Late\nnot yet\n");
    writeOps(w, { version: 1, ops: [] });
    const first = landIt(w, { skipRecentSeconds: 3600 });
    expect(first.status).toBe("nothing-to-land");
    expect(first.carried).toEqual([]);
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toContain(
      "notes/late.md",
    );
    const second = landIt(w);
    expect(second.status).toBe("landed");
    expect(second.carried.map((file) => file.path)).toEqual(["notes/late.md"]);
    expect(show(w.origin as string, "main", "notes/late.md")).toContain(
      "not yet",
    );
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });
});

describe("a vault whose content root is .napkin", () => {
  test("carries a dirty note inside .napkin and lands the op", () => {
    const w = world();
    git(w.checkout, "mv", "notes", ".napkin/notes");
    git(w.checkout, "mv", "Templates", ".napkin/Templates");
    write(
      w.checkout,
      ".napkin/config.json",
      JSON.stringify({
        vault: { root: "." },
        daily: { folder: "daily", format: "YYYY-MM-DD" },
        templates: { folder: "Templates" },
      }),
    );
    git(w.checkout, "add", "-A");
    git(w.checkout, "commit", "-q", "-m", "inside layout");
    git(w.checkout, "push", "-q", "origin", "main");
    const inside = landPaths(
      path.join(w.checkout, ".napkin"),
      path.join(w.checkout, ".napkin"),
    );
    expect(inside.prefix).toBe(".napkin/");
    write(w.checkout, ".napkin/notes/new.md", "# New\nsession note\n");
    writeOps(w, appendOps("notes/a.md", "- inside layout op"));
    const status = landStatus({ ...options(w), ...inside });
    expect(status.carry.map((file) => file.path)).toContain(
      ".napkin/notes/new.md",
    );
    const result = landIt(w, { ...inside });
    expect(result.status).toBe("landed");
    expect(show(w.origin as string, "main", ".napkin/notes/new.md")).toContain(
      "session note",
    );
    expect(show(w.origin as string, "main", ".napkin/notes/a.md")).toContain(
      "- inside layout op",
    );
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });
});

describe("a --vault spelled through a symlink (#138)", () => {
  /** <root>/link -> <root>: the vault reached by a path outside the repo. */
  function linked(w: World): { vault: string; config: string } {
    const link = path.join(w.root, "link");
    fs.symlinkSync(w.root, link);
    return {
      vault: path.join(link, "checkout"),
      config: path.join(link, "checkout", ".napkin"),
    };
  }

  function linkedOptions(
    w: World,
    overrides: Partial<LandOptions> = {},
  ): LandOptions {
    const { vault, config } = linked(w);
    return { ...options(w, overrides), ...landPaths(vault, config) };
  }

  test("the prefix is computed from the physical vault", () => {
    const w = world();
    const { vault, config } = linked(w);
    const paths = landPaths(vault, config);
    // git reports --show-toplevel physically, so the caller's spelling is
    // resolved first: otherwise the prefix climbs out through the link.
    expect(paths.vaultRoot).toBe(fs.realpathSync(w.checkout));
    expect(paths.configPath).toBe(
      fs.realpathSync(path.join(w.checkout, ".napkin")),
    );
    expect(paths.repoRoot).toBe(fs.realpathSync(w.checkout));
    expect(paths.prefix).toBe("");
  });

  test("an append op lands", () => {
    const w = world();
    writeOps(w, appendOps("notes/a.md", "- through a link"));
    const result = runLand(linkedOptions(w));
    expect(result.status).toBe("landed");
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "- through a link",
    );
  });

  test("a create op lands instead of dying on an invalid git path", () => {
    const w = world();
    writeOps(w, {
      version: 1,
      ops: [
        {
          op: "create",
          path: "notes/new.md",
          body: "# New\n\nthrough a link\n",
        },
      ],
    });
    const result = runLand(linkedOptions(w));
    expect(result.status).toBe("landed");
    expect(show(w.origin as string, "main", "notes/new.md")).toContain(
      "through a link",
    );
  });

  test("commit (a) reports a real conflict on a dirty note", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/b.md", "# B\nmoved on origin\n");
    pushFrom(w, other, "upstream moves b");
    write(w.checkout, "notes/b.md", "# B\nedited through a link\n");
    writeOps(w, { version: 1, ops: [] });
    // A conflict outside the prefix is skipped as "outside the vault" and
    // land says nothing-to-land: the local edit is never reported.
    let blocked: LandConflictError | undefined;
    try {
      runLand(linkedOptions(w));
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts.map((conflict) => conflict.path)).toEqual([
      "notes/b.md",
    ]);
    expect(blocked?.conflicts[0]?.reason).toBe("merge");
  });

  test("a --scratch spelled through a symlink is never carried", () => {
    const w = world();
    const realScratch = path.join(w.checkout, "run-scratch");
    fs.mkdirSync(realScratch, { recursive: true });
    const scratch = path.join(w.root, "scratch-link");
    fs.symlinkSync(realScratch, scratch);
    const ops = path.join(scratch, "ops.json");
    fs.writeFileSync(ops, JSON.stringify({ version: 1, ops: [] }));
    const result = runLand({
      ...options(w),
      scratchDir: scratch,
      opsPath: ops,
    });
    // Nothing else is dirty, so excluding the scratch is the whole land.
    expect(result.status).toBe("nothing-to-land");
    expect(result.carried).toEqual([]);
    expect(result.skipped).toContainEqual({
      path: "run-scratch/ops.json",
      reason: "inside the run's scratch",
    });
  });

  test("a state whose scratch is a symlink spelling resumes with either spelling", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- alias scratch"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    // The blocked state records the scratch the caller passed, and the
    // --continue the block printed carries it back. A binary that resolves
    // the CLI value must resolve the recorded one too, or a run blocked
    // before the upgrade (macOS: /var/... against /private/var/...) can no
    // longer be resumed — and its .resolved files become unreadable.
    const alias = path.join(w.root, "scratch-alias");
    fs.symlinkSync(w.scratch, alias);
    const privateFile = landStatePath(options(w), "run-1");
    const state = readState(options(w), "run-1");
    const spelled = (scratch: string) =>
      fs.writeFileSync(privateFile, JSON.stringify({ ...state, scratch }));
    spelled(alias);
    // the same run id in the same scratch is not a different workspace
    expect(() => landIt(w)).toThrow(LandConflictError);
    spelled(alias);
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, merged\n",
    );
    const physical = continueOptions(options(w));
    expect(physical.scratchDir).toBe(fs.realpathSync(w.scratch));
    expect(
      continueOptions({ ...options(w), scratchDir: alias }).scratchDir,
    ).toBe(fs.realpathSync(w.scratch));
    // a genuinely different scratch is still refused
    expect(() =>
      continueOptions({
        ...options(w),
        scratchDir: path.join(w.root, "done-scratch"),
      }),
    ).toThrow(/names scratch/);
    const resumed = landIt(w, physical);
    expect(resumed.status).toBe("landed");
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "beta line, merged",
    );
    // the landed run's own state goes with it, alias spelling and all
    expect(readState(options(w), "run-1")).toBeUndefined();
  });
});

describe("canonicalPath", () => {
  function dir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "napkin-land-canonical-"));
  }

  test("a missing leaf under a symlinked parent keeps the physical ancestor", () => {
    const root = dir();
    try {
      const real = path.join(root, "real");
      fs.mkdirSync(real);
      const link = path.join(root, "link");
      fs.symlinkSync(real, link);
      // the scratch land will create: only the existing tail is resolved
      expect(canonicalPath(path.join(link, "not", "yet"))).toBe(
        path.join(fs.realpathSync(real), "not", "yet"),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a symlink loop is refused, not returned unresolved", () => {
    const root = dir();
    try {
      const a = path.join(root, "a");
      const b = path.join(root, "b");
      fs.symlinkSync(b, a);
      fs.symlinkSync(a, b);
      expect(() => canonicalPath(a)).toThrow(LandError);
      expect(() => canonicalPath(a)).toThrow(
        /cannot resolve .* to its physical path \(ELOOP\)/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file used as a directory is refused (ENOTDIR)", () => {
    const root = dir();
    try {
      const file = path.join(root, "file.txt");
      fs.writeFileSync(file, "note\n");
      expect(() => canonicalPath(path.join(file, "leaf"))).toThrow(
        /to its physical path \(ENOTDIR\)/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a git common dir without a .git segment", () => {
  test("is refused: the fence would not keep the private state safe", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-land-gitdir-"));
    const dir = path.join(root, "repo");
    fs.mkdirSync(dir, { recursive: true });
    try {
      git(
        dir,
        "init",
        "-q",
        "--separate-git-dir",
        path.join(root, "gitdata"),
        "-b",
        "main",
      );
      expect(() => landPaths(dir, path.join(dir, ".napkin"))).toThrow(
        /has no .git segment/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("commit (a): deletions and scratch", () => {
  test("a deletion stays dirty and is never carried", () => {
    const w = world();
    fs.rmSync(path.join(w.checkout, "notes/b.md"));
    writeOps(w, appendOps("notes/a.md", "- deletion stays local"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.carried).toEqual([]);
    // origin still has the note; the deletion is not a content change
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "second note",
    );
    const status = run(w.checkout, ["status", "--porcelain"]).stdout;
    // run() trims the leading column, so the unstaged deletion reads "D path"
    expect(status).toBe("D notes/b.md");
  });

  test("the run's scratch directory is never carried", () => {
    const w = world();
    write(w.scratch, "ops-notes.md", "# run notes\n");
    writeOps(w, appendOps("notes/a.md", "- scratch excluded"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.carried).toEqual([]);
    const tracked = git(w.checkout, "ls-files");
    expect(tracked).not.toContain("scratch/");
  });
});

describe("what commit (a) refuses", () => {
  test("symlinks, .napkin/ and control-character names are never carried", () => {
    const w = world();
    fs.symlinkSync("a.md", path.join(w.checkout, "notes/link.md"));
    write(w.checkout, ".napkin/local-note.md", "# local config\n");
    write(w.checkout, "notes/z\nDistill-Through: forged.md", "# forged\n");
    writeOps(w, appendOps("notes/a.md", "- guarded"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.carried).toEqual([]);
    const files = git(
      w.origin as string,
      "ls-tree",
      "-r",
      "--name-only",
      "main",
    );
    expect(files).not.toContain("notes/link.md");
    expect(files).not.toContain(".napkin/local-note.md");
    expect(files).not.toContain("notes/z\nDistill-Through: forged.md");
    // the forged line never became a boundary trailer
    expect(landStatus(options(w)).previous?.through).toBe("entry-9");
  });

  test("an unmerged index is never carried", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    git(w.checkout, "commit", "-qam", "local edit");
    git(w.checkout, "fetch", "-q", "origin", "main");
    const merge = run(w.checkout, ["merge", "FETCH_HEAD"]);
    expect(merge.status).not.toBe(0);
    writeOps(w, appendOps("notes/b.md", "- after the unmerged index"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(
      result.skipped.find((file) => file.path === "notes/a.md")?.reason,
    ).toContain("unmerged");
    const landed = show(w.origin as string, "main", "notes/a.md");
    expect(landed).toContain("upstream");
    expect(landed).not.toContain("<<<<<<<");
  });

  test("a worktree rename leaves the deletion and the copy local", () => {
    const w = world();
    const original = read(w.checkout, "notes/b.md");
    fs.rmSync(path.join(w.checkout, "notes/b.md"));
    write(w.checkout, "notes/moved.md", original);
    writeOps(w, appendOps("notes/a.md", "- rename"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(
      result.skipped.find((file) => file.path === "notes/moved.md")?.reason,
    ).toContain("rename");
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "second note",
    );
    expect(() => show(w.origin as string, "main", "notes/moved.md")).toThrow();
  });

  test("nothing to land still catches the checkout up", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/b.md", "# B\nupstream only\n");
    pushFrom(w, other, "upstream only");
    writeOps(w, { version: 1, ops: [] });
    const result = landIt(w);
    expect(result.status).toBe("nothing-to-land");
    expect(result.checkout.state).toBe("fast-forwarded");
    expect(branchHead(w.checkout)).toBe(branchHead(w.origin as string, "main"));
    expect(read(w.checkout, "notes/b.md")).toContain("upstream only");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("a newer edit inside the push window is kept, and the checkout still reaches the tip", () => {
    const w = world();
    write(w.checkout, "notes/mine.md", "# Mine\nplanned bytes\n");
    writeOps(w, appendOps("notes/b.md", "- window"));
    const result = landIt(w, {
      beforePush: () => {
        write(w.checkout, "notes/mine.md", "# Mine\nnewer bytes\n");
      },
    });
    expect(result.status).toBe("landed");
    // The landed commit holds the planned bytes, the worktree keeps the newer
    // edit — and the checkout no longer stops one snapshot short of the tip:
    // the newer bytes are parked for the ff and put back after it (2026-12-14:
    // every such refusal left the vault checkout another commit behind, 131 of
    // them, with 155 files whose bytes only existed on disk).
    expect(result.checkout.state).toBe("fast-forwarded");
    expect(result.checkout.kept).toEqual(["notes/mine.md"]);
    expect(show(w.origin as string, "main", "notes/mine.md")).toContain(
      "planned bytes",
    );
    expect(read(w.checkout, "notes/mine.md")).toContain("newer bytes");
    expect(branchHead(w.checkout)).toBe(branchHead(w.origin as string, "main"));
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toContain(
      "notes/mine.md",
    );
  });
});

describe("conflicts that are not text", () => {
  test("a non-UTF-8 note both sides changed is a binary conflict, and a raw resolution lands", () => {
    const w = world();
    // the bytes for "café" follow, in latin-1, then a newline
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    fs.writeFileSync(path.join(w.checkout, "notes/latin.md"), latin);
    git(w.checkout, "add", "notes/latin.md");
    git(w.checkout, "commit", "-q", "-m", "latin seed");
    git(w.checkout, "push", "-q", "origin", "main");
    const other = session(w, "session-latin");
    fs.writeFileSync(
      path.join(other, "notes/latin.md"),
      Buffer.concat([latin, Buffer.from("origin line\n")]),
    );
    pushFrom(w, other, "latin origin");
    fs.writeFileSync(
      path.join(w.checkout, "notes/latin.md"),
      Buffer.concat([latin, Buffer.from("local line\n")]),
    );
    writeOps(w, appendOps("notes/b.md", "- latin"));
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts[0]?.reason).toBe("binary");
    // raw bytes are accepted for a binary resolution
    const resolved = Buffer.concat([
      latin,
      Buffer.from("origin line\nlocal line\n"),
    ]);
    fs.writeFileSync(
      path.join(w.scratch, "land/conflicts/notes/latin.md.resolved"),
      resolved,
    );
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    const landed = run(w.origin as string, [
      "show",
      "main:notes/latin.md",
    ]).stdout;
    expect(landed.length).toBeGreaterThan(0);
    expect(read(w.checkout, "notes/latin.md")).toContain("origin line");
  });

  test("a resolution written against an older base is refused, not applied", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream one");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- moved base"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, resolved\n",
    );
    // the base moves again before --continue
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream two\n");
    pushFrom(w, other, "upstream two");
    let blocked: LandConflictError | undefined;
    try {
      landIt(w, continueOptions(options(w)));
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts[0]?.reason).toBe("base-moved");
  });

  test("a modify/delete is a conflict, not a silent resurrection", () => {
    const w = world();
    const other = session(w, "session-other");
    fs.rmSync(path.join(other, "notes/b.md"));
    pushFrom(w, other, "delete b upstream");
    write(w.checkout, "notes/b.md", "# B\nkept locally\n");
    writeOps(w, appendOps("notes/a.md", "- delete modify"));
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts[0]?.reason).toBe("delete-modify");
  });
});

describe("a moved origin", () => {
  test("lands when origin moved on another file", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/b.md", "# B\nchanged upstream\n");
    pushFrom(w, other, "upstream moves b");
    write(w.checkout, "notes/a.md", "# A\nalpha line, locally edited\n");
    writeOps(w, appendOps("notes/b.md", "- local land"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.attempts).toBe(1);
    // the 3-way merge carried the local edit on top of the moved origin
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "locally edited",
    );
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "changed upstream",
    );
    expect(branchHead(w.checkout)).toBe(branchHead(w.origin as string, "main"));
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("a clean same-note merge keeps both edits", () => {
    const w = world();
    const other = session(w, "session-other");
    // origin changes the first line, the checkout the last: no overlap
    write(other, "notes/a.md", "# A, upstream\nalpha line\nbeta line\n");
    pushFrom(w, other, "upstream first line");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- clean merge"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    const merged = show(w.origin as string, "main", "notes/a.md");
    expect(merged).toContain("# A, upstream");
    expect(merged).toContain("beta line, local");
    expect(merged).not.toContain("beta line\n");
  });

  test("a same-note conflict writes the hunk and --continue lands", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream moves a");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- after the conflict"));
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      expect(e).toBeInstanceOf(LandConflictError);
      blocked = e as LandConflictError;
    }
    expect(blocked).toBeDefined();
    expect(blocked?.conflicts[0]?.path).toBe("notes/a.md");
    expect(blocked?.conflicts[0]?.reason).toBe("merge");
    // the instruction names the real resolution file, not a vault-root note
    expect(blocked?.conflicts[0]?.detail).toContain(
      path.join(w.scratch, "land/conflicts/notes/a.md.resolved"),
    );
    const hunks = fs.readFileSync(
      path.join(w.scratch, "land/conflicts/notes/a.md.hunks"),
      "utf-8",
    );
    expect(hunks).toContain("<<<<<<<");
    expect(hunks).toContain("upstream");
    for (const side of ["base", "ours", "theirs"]) {
      expect(
        fs.existsSync(
          path.join(w.scratch, `land/conflicts/notes/a.md.${side}`),
        ),
      ).toBe(true);
    }
    const state = readState(options(w), "run-1");
    expect(state?.phase).toBe("conflict");
    expect(state?.attempt).toBe(1);
    // the agent resolves; nothing was written to the vault or the checkout
    expect(read(w.checkout, "notes/a.md")).toContain("beta line, local");
    expect(git(w.origin as string, "rev-parse", "main")).toBe(
      git(w.checkout, "rev-parse", "origin/main"),
    );
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, merged\n",
    );
    const resumed = landIt(
      w,
      continueOptions({ ...options(w), label: undefined }),
    );
    expect(resumed.status).toBe("landed");
    // the recorded label survives the resume (never "napkin land")
    expect(subject(w.origin as string, resumed.commitA)).toContain(
      "written by session distill",
    );
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "beta line, merged",
    );
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "- after the conflict",
    );
    expect(read(w.checkout, "notes/a.md")).toContain("beta line, merged");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    // the run landed: its private state is gone with it
    expect(readState(options(w), "run-1")).toBeUndefined();
    expect(
      fs.existsSync(path.dirname(landStatePath(options(w), "run-1"))),
    ).toBe(false);
  });

  test("two lands both land and nothing is reverted", () => {
    const w = world();
    const second = path.join(w.scratch, "ops-2.json");
    writeOps(w, appendOps("notes/a.md", "- from the first land"));
    writeOps(w, appendOps("notes/b.md", "- from the second land"), second);
    let injected = false;
    const result = landIt(w, {
      beforePush: (attempt) => {
        if (attempt !== 1 || injected) return;
        injected = true;
        // a fully concurrent land, sequenced just before our push
        runLand(options(w, { opsPath: second, summary: "second land" }));
      },
    });
    expect(result.attempts).toBe(2);
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "- from the first land",
    );
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "- from the second land",
    );
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "alpha line",
    );
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "second note",
    );
    expect(branchHead(w.checkout)).toBe(branchHead(w.origin as string, "main"));
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("a note with two conflicting hunks still takes the conflict protocol", () => {
    const w = world();
    const lines = (marker: string) =>
      Array.from({ length: 31 }, (_, index) =>
        index === 0
          ? `line one, ${marker}`
          : index === 28
            ? `line 29, ${marker}`
            : `line ${index + 1}`,
      ).join("\n") + "\n";
    write(w.checkout, "notes/a.md", lines("seed"));
    git(w.checkout, "add", "-A");
    git(w.checkout, "commit", "-q", "-m", "long note");
    git(w.checkout, "push", "-q", "origin", "main");
    const other = session(w, "session-other");
    write(other, "notes/a.md", lines("upstream"));
    pushFrom(w, other, "upstream moves two hunks");
    write(w.checkout, "notes/a.md", lines("local"));
    writeOps(w, appendOps("notes/b.md", "- two hunks"));
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      expect(e).toBeInstanceOf(LandConflictError);
      blocked = e as LandConflictError;
    }
    expect(blocked).toBeDefined();
    expect(blocked?.conflicts[0]?.path).toBe("notes/a.md");
    const hunks = fs.readFileSync(
      path.join(w.scratch, "land/conflicts/notes/a.md.hunks"),
      "utf-8",
    );
    // one marker per hunk: exactly two means merge-file exited 2
    expect(hunks.match(/^<<<<<<< /gm)?.length).toBe(2);
    write(w.scratch, "land/conflicts/notes/a.md.resolved", lines("merged"));
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    expect(show(w.origin as string, "main", "notes/a.md")).toBe(
      lines("merged").trimEnd(),
    );
    expect(branchHead(w.checkout)).toBe(branchHead(w.origin as string, "main"));
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("carries a dirty note the ops also change and the checkout takes the landed bytes", () => {
    const w = world();
    // the everyday shape: another session left the note dirty in the main
    // checkout, and the ops append to that very note
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/a.md", "- op line"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.checkout.state).toBe("fast-forwarded");
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "beta line, local",
    );
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "- op line",
    );
    expect(read(w.checkout, "notes/a.md")).toContain("- op line");
    expect(branchHead(w.checkout)).toBe(result.sha);
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    // and the next land does not re-conflict on the same note
    writeOps(w, appendOps("notes/b.md", "- second land"));
    expect(landIt(w).status).toBe("landed");
  });

  test("a resolution refused for a moved base cannot land on the next --continue", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream one\n");
    pushFrom(w, other, "upstream one");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- after the conflict"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    expect(
      fs.readFileSync(
        path.join(w.scratch, "land/conflicts/notes/a.md.ours"),
        "utf-8",
      ),
    ).toContain("upstream one");
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, resolved one\n",
    );
    // origin moves the same note again while the resolution sits in scratch
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream two\n");
    pushFrom(w, other, "upstream two");
    expect(() => landIt(w, continueOptions(options(w)))).toThrow(
      LandConflictError,
    );
    // the same bytes are still refused; only a rewritten file may pass
    expect(() => landIt(w, continueOptions(options(w)))).toThrow(
      LandConflictError,
    );
    const state = readState(options(w), "run-1");
    expect(state?.conflicts[0]?.reason).toBe("stale-resolution");
    expect(state?.conflicts[0]?.refusedSha).toBeDefined();
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, upstream two\nbeta line, resolved two\n",
    );
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    const landed = show(w.origin as string, "main", "notes/a.md");
    expect(landed).toContain("upstream two");
    expect(landed).toContain("resolved two");
    expect(landed).not.toContain("resolved one");
  });

  test("a leftover resolution from an earlier conflict is ignored, not fatal", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- first"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, merged\n",
    );
    expect(landIt(w, continueOptions(options(w))).status).toBe("landed");
    // a second conflict under the same run leaves notes/a.md.resolved behind
    git(other, "fetch", "-q", "origin", "main");
    git(other, "merge", "-q", "--ff-only", "FETCH_HEAD");
    write(other, "notes/b.md", "# B\nfrom upstream\n");
    pushFrom(w, other, "upstream moves b");
    write(w.checkout, "notes/b.md", "# B\nlocally edited\n");
    writeOps(w, appendOps("notes/b.md", "- second"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    write(
      w.scratch,
      "land/conflicts/notes/b.md.resolved",
      "# B\nfrom upstream\nlocally edited, resolved\n",
    );
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    expect(resumed.ignoredResolutions).toEqual(["notes/a.md.resolved"]);
  });

  test("a shrunken re-conflict list keeps the accepted resolution blocked", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream a\n");
    write(other, "notes/b.md", "# B\nsecond note, upstream b\n");
    pushFrom(w, other, "upstream moves both");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local a\n");
    write(w.checkout, "notes/b.md", "# B\nsecond note, local b\n");
    writeOps(w, appendOps("notes/a.md", "- both"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, resolved a one\n",
    );
    write(
      w.scratch,
      "land/conflicts/notes/b.md.resolved",
      "# B\nsecond note, resolved b\n",
    );
    // origin moves only a.md: the re-conflict lists a.md, but b.md's
    // accepted resolution must stay in the state for the next continue
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream a two\n");
    pushFrom(w, other, "upstream a again");
    expect(() => landIt(w, continueOptions(options(w)))).toThrow(
      LandConflictError,
    );
    const state = readState(options(w), "run-1");
    expect(state?.conflicts.map((conflict) => conflict.path).sort()).toEqual([
      "notes/a.md",
      "notes/b.md",
    ]);
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, upstream a two\nbeta line, resolved a two\n",
    );
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    expect(resumed.ignoredResolutions).toEqual([]);
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "resolved a two",
    );
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "resolved b",
    );
  });

  test("another scratch cannot take over a run id", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- takeover"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    const original = readState(options(w), "run-1");
    const otherScratch = path.join(w.root, "other-scratch");
    fs.mkdirSync(otherScratch, { recursive: true });
    const otherOps = path.join(otherScratch, "ops.json");
    writeOps(w, appendOps("notes/b.md", "- other"), otherOps);
    expect(() =>
      landIt(w, { scratchDir: otherScratch, opsPath: otherOps }),
    ).toThrow(/may not reuse the id/);
    expect(readState(options(w), "run-1")?.scratch).toBe(original?.scratch);
  });

  test("a fresh land under the same run cannot reset a refused resolution", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream one\n");
    pushFrom(w, other, "upstream one");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- after the reset"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, resolved one\n",
    );
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream two\n");
    pushFrom(w, other, "upstream two");
    expect(() => landIt(w, continueOptions(options(w)))).toThrow(
      LandConflictError,
    );
    const baseMoved = readState(options(w), "run-1");
    expect(baseMoved?.conflicts[0]?.reason).toBe("base-moved");
    expect(baseMoved?.conflicts[0]?.refusedSha).toBeDefined();
    // a plain land (not --continue) under the same run rebuilds the state;
    // the unchanged resolution must still be refused
    expect(() => landIt(w)).toThrow(LandConflictError);
    const fresh = readState(options(w), "run-1");
    expect(fresh?.conflicts[0]?.refusedSha).toBe(
      baseMoved?.conflicts[0]?.refusedSha,
    );
    expect(() => landIt(w, continueOptions(options(w)))).toThrow(
      LandConflictError,
    );
    expect(readState(options(w), "run-1")?.conflicts[0]?.reason).toBe(
      "stale-resolution",
    );
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, upstream two\nbeta line, resolved two\n",
    );
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "upstream two",
    );
  });

  test("an op cannot rewrite a symlink entry", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/target.md", "# Target\n");
    fs.symlinkSync("target.md", path.join(other, "notes/link.md"));
    pushFrom(w, other, "a symlink note");
    writeOps(w, appendOps("notes/link.md", "- never"));
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts[0]?.reason).toBe("not-text");
    expect(blocked?.conflicts[0]?.detail).toContain("mode 120000");
    expect(
      git(w.origin as string, "ls-tree", "main", "notes/link.md"),
    ).toContain("120000");
  });

  test("a hardlink in the push window is replaced, never written through", () => {
    const w = world();
    const victim = path.join(w.root, "victim.md");
    fs.writeFileSync(victim, "# A\nalpha line\nbeta line, local\n");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/a.md", "- op line"));
    const result = landIt(w, {
      beforePush: () => {
        const note = path.join(w.checkout, "notes/a.md");
        fs.rmSync(note);
        fs.linkSync(victim, note);
      },
    });
    expect(result.status).toBe("landed");
    expect(fs.readFileSync(victim, "utf-8")).toBe(
      "# A\nalpha line\nbeta line, local\n",
    );
    expect(read(w.checkout, "notes/a.md")).toContain("- op line");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });
});

describe("the checkout", () => {
  test("catches up from behind origin and ends clean at its tip", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/b.md", "# B\nfrom upstream\n");
    pushFrom(w, other, "upstream moves b");
    write(w.checkout, "notes/mine.md", "# Mine\nlocal work\n");
    writeOps(w, appendOps("notes/a.md", "- landed while behind"));
    const status = landStatus(options(w));
    expect(status.checkout.behind).toBe(1);
    expect(status.carry.map((file) => file.path)).toEqual(["notes/mine.md"]);
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(read(w.checkout, "notes/b.md")).toContain("from upstream");
    expect(read(w.checkout, "notes/a.md")).toContain("- landed while behind");
    expect(read(w.checkout, "notes/mine.md")).toContain("local work");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    expect(branchHead(w.checkout)).toBe(branchHead(w.origin as string, "main"));
    expect(landStatus(options(w)).checkout.behind).toBe(0);
  });

  test("only the carry and the fast-forward touch the checkout", () => {
    const w = world();
    write(w.checkout, "notes/mine.md", "# Mine\n");
    const before = fs.statSync(path.join(w.checkout, "notes/a.md"));
    writeOps(w, appendOps("notes/b.md", "- land"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    const afterUntouched = fs.statSync(path.join(w.checkout, "notes/a.md"));
    expect(afterUntouched.mtimeMs).toBe(before.mtimeMs);
    expect(afterUntouched.ino).toBe(before.ino);
    // the op path was written by the ff, from the commit, not by hand
    expect(read(w.checkout, "notes/b.md")).toContain("- land");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("no origin: local only, the same two commits, fast-forward in place", () => {
    const w = world({ origin: false });
    write(w.checkout, "notes/mine.md", "# Mine\n");
    writeOps(w, appendOps("notes/a.md", "- local"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.baseSource).toBe("local main");
    expect(branchHead(w.checkout)).toBe(result.sha);
    expect(subject(w.checkout, result.sha)).toMatch(/^distill: /);
    expect(subject(w.checkout, result.commitA)).toMatch(/^autocommit: 1 file /);
    expect(git(w.checkout, "rev-parse", "HEAD~1")).toBe(result.commitA);
    expect(read(w.checkout, "notes/a.md")).toContain("- local");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });
});

describe("the commits and the report", () => {
  test("landed <sha> names commit (b), with both trailers", () => {
    const w = world();
    writeOps(w, {
      version: 1,
      summary: "distill summary from the ops file",
      ops: [{ op: "daily", namespace: "notes", text: "- daily line" }],
    });
    const result = landIt(w, { summary: undefined });
    expect(result.status).toBe("landed");
    expect(branchHead(w.origin as string, "main")).toBe(result.sha);
    expect(subject(w.origin as string, result.sha)).toBe(
      "distill: distill summary from the ops file",
    );
    const trailers = body(w.origin as string, result.sha);
    expect(trailers).toMatch(/^Distill-Run: run-1$/m);
    expect(trailers).toMatch(/^Distill-Through: entry-9$/m);
    const daily = show(
      w.origin as string,
      "main",
      `notes/daily/${todayLocal()}.md`,
    );
    expect(daily).toContain("- daily line");
  });

  test("the distilled chat's name and id are trailers; a name that would forge one is left out", () => {
    const w = world();
    writeOps(w, appendOps("notes/b.md", "- one"));
    const named = landIt(w, {
      chat: " Trip to Rome ",
      chatId: "01a2bded-60c6-76dc-9a40-b4931dc32cbc",
    });
    const trailers = body(w.origin as string, named.sha);
    expect(trailers).toMatch(/^Distill-Chat: Trip to Rome$/m);
    expect(trailers).toMatch(
      /^Distill-Chat-Id: 01a2bded-60c6-76dc-9a40-b4931dc32cbc$/m,
    );
    expect(
      git(
        w.origin as string,
        "log",
        "-1",
        "--format=%(trailers:key=Distill-Run,valueonly)",
        named.sha as string,
      ),
    ).toBe("run-1");
    writeOps(w, appendOps("notes/b.md", "- two"));
    const forged = landIt(w, {
      run: "run-2",
      chat: "x\nDistill-Through: forged",
      chatId: "",
    });
    expect(forged.status).toBe("landed");
    expect(body(w.origin as string, forged.sha)).not.toMatch(
      /Distill-Chat|forged/,
    );
  });

  test("a daily op creates the note when the vault has no Daily Note template", () => {
    const w = world();
    fs.rmSync(path.join(w.checkout, "Templates/Daily Note.md"));
    git(w.checkout, "add", "-A");
    git(w.checkout, "commit", "-q", "-m", "no daily template");
    git(w.checkout, "push", "-q", "origin", "HEAD:refs/heads/main");
    writeOps(w, {
      version: 1,
      ops: [{ op: "daily", namespace: "work", text: "- d" }],
    });
    const result = landIt(w);
    expect(result.status).toBe("landed");
    // dailyEnsure creates the note empty; the op's text is its first content
    expect(read(w.checkout, `work/daily/${todayLocal()}.md`)).toBe("- d\n");
  });

  test("--status scopes the previous boundary to --run", () => {
    const w = world();
    writeOps(w, appendOps("notes/a.md", "- first run"));
    const first = landIt(w, { run: "run-a", through: "entry-a" });
    writeOps(w, appendOps("notes/b.md", "- second run"));
    const second = landIt(w, { run: "run-b", through: "entry-b" });
    expect(second.status).toBe("landed");
    expect(landStatus({ ...options(w), run: undefined }).previous).toEqual({
      commit: second.sha,
      run: "run-b",
      through: "entry-b",
    });
    // Q5: four lands may be in flight; each run gets its own boundary back
    expect(landStatus({ ...options(w), run: "run-a" }).previous).toEqual({
      commit: first.sha,
      run: "run-a",
      through: "entry-a",
    });
    expect(landStatus({ ...options(w), run: "run-c" }).previous).toBeNull();
  });

  test("--status reports the base, the carry, the trailers and the pending run", () => {
    const w = world();
    write(w.checkout, "notes/mine.md", "# Mine\n");
    writeOps(w, appendOps("notes/a.md", "- status"));
    const before = landStatus(options(w));
    expect(before.base.sha).toBe(branchHead(w.origin as string, "main"));
    expect(before.base.source).toBe("origin/main");
    expect(before.carry.map((file) => file.path)).toContain("notes/mine.md");
    expect(before.checkout.dirty).toBe(1);
    expect(before.checkout.ahead).toBe(0);
    expect(before.previous).toBeNull();
    // --status writes nothing
    const dirtyBefore = run(w.checkout, ["status", "--porcelain"]).stdout;
    const result = landIt(w);
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    const after = landStatus(options(w));
    expect(after.base.sha).toBe(result.sha);
    expect(after.checkout.behind).toBe(0);
    expect(after.carry).toEqual([]);
    expect(after.previous).toEqual({
      commit: result.sha,
      run: "run-1",
      through: "entry-9",
    });
    // a landed run is not a pending one
    expect(after.pending).toBeUndefined();
    expect(dirtyBefore).toContain("notes/mine.md");
  });

  test("a create and a replace land, and an ops conflict continues after a fix", () => {
    const w = world();
    writeOps(w, {
      version: 1,
      summary: "create and append",
      ops: [
        {
          op: "create",
          path: "notes/new.md",
          template: "Debugging",
          frontmatter: { tags: ["land"] },
          body: "# New\n\nOne line per paragraph.",
        },
        { op: "append", path: "notes/a.md", heading: "A", text: "- headed" },
      ],
    });
    const result = landIt(w);
    expect(result.status).toBe("landed");
    const created = show(w.origin as string, "main", "notes/new.md");
    expect(created.startsWith('---\ntags: ["land"]\n---\n')).toBe(true);
    expect(created).toContain("# new");
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "- headed",
    );

    writeOps(w, {
      version: 1,
      ops: [
        { op: "replace", path: "notes/a.md", old: "no such anchor", new: "x" },
      ],
    });
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts[0]?.reason).toBe("anchor-missing");
    expect(blocked?.conflicts[0]?.kind).toBe("ops");
    // fix the ops file and continue
    writeOps(w, {
      version: 1,
      ops: [
        {
          op: "replace",
          path: "notes/a.md",
          old: "- headed",
          new: "- headed, fixed",
        },
      ],
    });
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "- headed, fixed",
    );
  });
});

const lfsAvailable =
  spawnSync("git-lfs", ["version"], { encoding: "utf-8" }).status === 0;
const lfsTest = test.skipIf(!lfsAvailable);

describe("a path under a clean filter (#139)", () => {
  /** A filter driver local to one checkout, plus its gitattributes line. */
  function addFilter(
    dir: string,
    name: string,
    attributes: string,
    clean: string,
    smudge: string,
  ): void {
    git(dir, "config", `filter.${name}.clean`, clean);
    git(dir, "config", `filter.${name}.smudge`, smudge);
    git(dir, "config", `filter.${name}.required`, "true");
    fs.appendFileSync(path.join(dir, ".gitattributes"), attributes);
  }

  /** `clean:` is prefixed on the way in and stripped on the way out. */
  const wrapAttributes = "wrapped/** filter=wrap\n";
  function wrap(dir: string): void {
    addFilter(
      dir,
      "wrap",
      wrapAttributes,
      "sed 's/^/clean:/'",
      "sed 's/^clean://'",
    );
  }

  /** What `git lfs install --local` configures, without its hooks. */
  function lfs(dir: string): void {
    addFilter(
      dir,
      "lfs",
      "assets/** filter=lfs diff=lfs merge=lfs -text\n",
      "git lfs clean -- %f",
      "git lfs smudge -- %f",
    );
    git(dir, "config", "filter.lfs.process", "git lfs filter-process");
  }

  test("carries an untracked file through its clean filter and keeps the checkout clean", () => {
    const w = world();
    wrap(w.checkout);
    pushFrom(w, w.checkout, "filter attributes");
    write(w.checkout, "wrapped/a.md", "# A\n\nbody\n");
    writeOps(w, { version: 1, ops: [] });
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.carried.map((file) => file.path)).toEqual(["wrapped/a.md"]);
    // Stored as the clean filter emits it, not as the worktree holds it.
    const landed = show(w.origin as string, "main", "wrapped/a.md");
    expect(landed).toBe("clean:# A\nclean:\nclean:body");
    // The worktree keeps its own spelling, and the checkout is not dirty.
    expect(read(w.checkout, "wrapped/a.md")).toBe("# A\n\nbody\n");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("a text eol=crlf path is stored with LF and the checkout keeps CRLF", () => {
    const w = world();
    fs.writeFileSync(
      path.join(w.checkout, ".gitattributes"),
      "crlf/** text eol=crlf\n",
    );
    pushFrom(w, w.checkout, "eol attributes");
    write(w.checkout, "crlf/a.md", "# A\r\n\r\nbody\r\n");
    writeOps(w, { version: 1, ops: [] });
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(show(w.origin as string, "main", "crlf/a.md")).toBe("# A\n\nbody");
    expect(read(w.checkout, "crlf/a.md")).toBe("# A\r\n\r\nbody\r\n");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  test("an append op edits the note, not the stored bytes", () => {
    const w = world();
    wrap(w.checkout);
    pushFrom(w, w.checkout, "filter attributes");
    write(w.checkout, "wrapped/n.md", "# N\n\n## Log\n\n- one\n");
    pushFrom(w, w.checkout, "a wrapped note");
    writeOps(w, appendOps("wrapped/n.md", "- two"));
    const result = landIt(w);
    expect(result.status).toBe("landed");
    const landed = show(w.origin as string, "main", "wrapped/n.md");
    expect(landed).toContain("clean:- one");
    expect(landed).toContain("clean:- two");
    expect(read(w.checkout, "wrapped/n.md")).toBe(
      "# N\n\n## Log\n\n- one\n\n- two\n",
    );
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
  });

  lfsTest(
    "carries an untracked asset as an LFS pointer, not its raw bytes",
    () => {
      const w = world();
      lfs(w.checkout);
      pushFrom(w, w.checkout, "lfs attributes");
      const body = `# Big\n\n${"lorem ipsum ".repeat(600)}\n`;
      write(w.checkout, "assets/a.md", body);
      writeOps(w, { version: 1, ops: [] });
      const result = landIt(w);
      expect(result.status).toBe("landed");
      const landed = show(w.origin as string, "main", "assets/a.md");
      expect(
        landed.startsWith("version https://git-lfs.github.com/spec/v1\n"),
      ).toBe(true);
      expect(landed).toContain("oid sha256:");
      // The checkout keeps the note's content, never the pointer text.
      expect(read(w.checkout, "assets/a.md")).toBe(body);
      expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    },
  );

  lfsTest(
    "an append op on an LFS note lands a pointer to the appended note",
    () => {
      const w = world();
      lfs(w.checkout);
      pushFrom(w, w.checkout, "lfs attributes");
      write(w.checkout, "assets/n.md", "# N\n\n## Log\n\n- one\n");
      pushFrom(w, w.checkout, "an LFS note");
      writeOps(w, appendOps("assets/n.md", "- two"));
      const result = landIt(w);
      expect(result.status).toBe("landed");
      const pointer = show(w.origin as string, "main", "assets/n.md");
      expect(
        pointer.startsWith("version https://git-lfs.github.com/spec/v1"),
      ).toBe(true);
      const smudged = git(
        w.checkout,
        "cat-file",
        "--filters",
        `${result.sha}:assets/n.md`,
      );
      expect(smudged).toContain("## Log");
      expect(smudged).toContain("- one\n\n- two");
      expect(read(w.checkout, "assets/n.md")).toContain("- two");
      expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    },
  );

  lfsTest(
    "a tracked LFS note modified on disk merges with a moved origin",
    () => {
      const w = world();
      lfs(w.checkout);
      pushFrom(w, w.checkout, "lfs attributes");
      write(w.checkout, "assets/c.md", "# C\nline one\nline two\nline three\n");
      pushFrom(w, w.checkout, "an LFS note");
      const other = session(w, "session-other");
      lfs(other);
      write(
        other,
        "assets/c.md",
        "# C, upstream\nline one\nline two\nline three\n",
      );
      pushFrom(w, other, "upstream moves the first line");
      write(
        w.checkout,
        "assets/c.md",
        "# C\nline one\nline two\nline three, local\n",
      );
      writeOps(w, { version: 1, ops: [] });
      const result = landIt(w);
      expect(result.status).toBe("landed");
      const smudged = git(
        w.checkout,
        "cat-file",
        "--filters",
        `${result.sha}:assets/c.md`,
      );
      expect(smudged).toContain("# C, upstream");
      expect(smudged).toContain("line three, local");
      expect(read(w.checkout, "assets/c.md")).toContain("line three, local");
      expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    },
  );

  lfsTest(
    "a missing LFS object is refused as a conflict, never merged as a pointer",
    () => {
      const w = world();
      lfs(w.checkout);
      pushFrom(w, w.checkout, "lfs attributes");
      write(w.checkout, "assets/d.md", "# D\nbody\n");
      pushFrom(w, w.checkout, "an LFS note");
      const before = branchHead(w.origin as string, "main");
      // The object is gone everywhere: the local store is emptied and the
      // endpoint cannot serve it (a checkout with a reachable remote would
      // download it again on smudge).
      fs.rmSync(path.join(w.checkout, ".git", "lfs", "objects"), {
        recursive: true,
        force: true,
      });
      git(
        w.checkout,
        "config",
        "lfs.url",
        `file://${path.join(w.root, "no-such-lfs-endpoint")}`,
      );
      write(w.checkout, "assets/d.md", "# D\nbody, local\n");
      writeOps(w, { version: 1, ops: [] });
      let blocked: LandConflictError | undefined;
      try {
        landIt(w);
      } catch (e) {
        blocked = e as LandConflictError;
      }
      expect(blocked?.conflicts.map((conflict) => conflict.path)).toEqual([
        "assets/d.md",
      ]);
      expect(blocked?.conflicts[0]?.reason).toBe("filter-failed");
      // Nothing was pushed, and the checkout keeps the session's bytes.
      expect(branchHead(w.origin as string, "main")).toBe(before);
      expect(read(w.checkout, "assets/d.md")).toBe("# D\nbody, local\n");
      // A side the filters could not read is a marker, never a 0-byte file
      // documented as the real side (#139 LOW).
      const sides = fs
        .readdirSync(path.join(w.scratch, "land", "conflicts", "assets"))
        .sort();
      expect(sides).toEqual([
        "d.md.base.unavailable",
        "d.md.hunks",
        "d.md.ours.unavailable",
        "d.md.theirs",
      ]);
      const state = readState(options(w), "run-1");
      expect(state?.conflicts[0]?.sideSha?.base).toBeUndefined();
      expect(state?.conflicts[0]?.sideSha?.ours).toBeUndefined();
      expect(state?.conflicts[0]?.sideSha?.theirs).toBeDefined();
      // The marker says what it is; the hunks carry git's own report.
      expect(
        fs.readFileSync(
          path.join(
            w.scratch,
            "land",
            "conflicts",
            "assets",
            "d.md.ours.unavailable",
          ),
          "utf-8",
        ),
      ).toContain("could not be read through its git filters");
    },
  );

  test("a base that adds a clean filter is applied to the carried bytes", () => {
    const w = world();
    // The driver exists in this checkout; only the base commit adds the
    // attribute, and this checkout has not fetched it.
    git(w.checkout, "config", "filter.wrap.clean", "sed 's/^/clean:/'");
    git(w.checkout, "config", "filter.wrap.smudge", "sed 's/^clean://'");
    git(w.checkout, "config", "filter.wrap.required", "true");
    write(w.checkout, "wrapped/n.md", "# N\nbody\n");
    pushFrom(w, w.checkout, "a plain note");
    const other = session(w, "session-filter");
    git(other, "config", "filter.wrap.clean", "sed 's/^/clean:/'");
    git(other, "config", "filter.wrap.smudge", "sed 's/^clean://'");
    git(other, "config", "filter.wrap.required", "true");
    fs.writeFileSync(
      path.join(other, ".gitattributes"),
      "wrapped/** filter=wrap\n",
    );
    pushFrom(w, other, "origin adds the filter");
    write(w.checkout, "wrapped/n.md", "# N\nbody, local\n");
    writeOps(w, { version: 1, ops: [] });
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.checkout.state).toBe("fast-forwarded");
    // Stored through the filter the base declares, not raw.
    expect(show(w.origin as string, "main", "wrapped/n.md")).toBe(
      "clean:# N\nclean:body, local",
    );
    // The checkout holds the note, never the cleaned bytes, and is clean.
    expect(read(w.checkout, "wrapped/n.md")).toBe("# N\nbody, local\n");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    // Nothing is left to carry: the worktree's clean form is the landed blob.
    expect(landIt(w).status).toBe("nothing-to-land");
  });

  test("a base that adds text=auto eol=lf stores LF, never CRLF", () => {
    const w = world();
    write(w.checkout, "crlf/a.md", "# A\r\n\r\nbody\r\n");
    pushFrom(w, w.checkout, "a CRLF note, no attributes yet");
    const other = session(w, "session-eol");
    fs.writeFileSync(
      path.join(other, ".gitattributes"),
      "* text=auto eol=lf\n",
    );
    pushFrom(w, other, "origin turns on text=auto");
    write(w.checkout, "crlf/a.md", "# A\r\n\r\nbody, local\r\n");
    writeOps(w, { version: 1, ops: [] });
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.checkout.state).toBe("fast-forwarded");
    const landed = show(w.origin as string, "main", "crlf/a.md");
    expect(landed).toBe("# A\n\nbody, local");
    expect(landed).not.toContain("\r");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    expect(landIt(w).status).toBe("nothing-to-land");
  });

  test("a filtered path is synced by clean id, never by smudging the landed blob", () => {
    const w = world();
    const log = path.join(w.root, "smudge.log");
    git(w.checkout, "config", "filter.wrap.clean", "sed 's/^/clean:/'");
    git(
      w.checkout,
      "config",
      "filter.wrap.smudge",
      `sh -c 'echo smudge >> ${log}; cat'`,
    );
    git(w.checkout, "config", "filter.wrap.required", "true");
    fs.writeFileSync(
      path.join(w.checkout, ".gitattributes"),
      "wrapped/** filter=wrap\n",
    );
    pushFrom(w, w.checkout, "filter attributes");
    write(w.checkout, "wrapped/a.md", "# A\n\nbody\n");
    writeOps(w, { version: 1, ops: [] });
    const result = landIt(w);
    expect(result.status).toBe("landed");
    expect(result.checkout.state).toBe("fast-forwarded");
    expect(show(w.origin as string, "main", "wrapped/a.md")).toBe(
      "clean:# A\nclean:\nclean:body",
    );
    expect(read(w.checkout, "wrapped/a.md")).toBe("# A\n\nbody\n");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    // The landed blob was never read back through its smudge: the sync
    // compared clean blob ids, so no smudge ran at all. A blob over the
    // 64 MiB spawn cap would otherwise fail the sync after the push landed.
    const smudges = fs.existsSync(log) ? fs.readFileSync(log, "utf-8") : "";
    expect(smudges).toBe("");
  });

  test("a filter that cannot run is refused, never stored raw", () => {
    const w = world();
    git(
      w.checkout,
      "config",
      "filter.lfs.clean",
      "/nonexistent/git-lfs clean -- %f",
    );
    git(
      w.checkout,
      "config",
      "filter.lfs.smudge",
      "/nonexistent/git-lfs smudge -- %f",
    );
    // required=false makes git fall back to the raw bytes and exit 0.
    git(w.checkout, "config", "filter.lfs.required", "false");
    fs.writeFileSync(
      path.join(w.checkout, ".gitattributes"),
      "assets/** filter=lfs\n",
    );
    pushFrom(w, w.checkout, "a filter that cannot run");
    const before = branchHead(w.origin as string, "main");
    write(w.checkout, "assets/new.md", "# New\nbody\n");
    writeOps(w, { version: 1, ops: [] });
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts.map((conflict) => conflict.path)).toEqual([
      "assets/new.md",
    ]);
    expect(blocked?.conflicts[0]?.reason).toBe("filter-failed");
    expect(blocked?.conflicts[0]?.detail).toContain("lfs");
    // The raw bytes never reached origin, and the checkout keeps them.
    expect(branchHead(w.origin as string, "main")).toBe(before);
    expect(
      run(w.origin as string, ["cat-file", "-e", "main:assets/new.md"]).status,
    ).not.toBe(0);
    expect(read(w.checkout, "assets/new.md")).toBe("# New\nbody\n");
  });

  test("a filter the base adds is refused when its clean cannot run", () => {
    const w = world();
    write(w.checkout, "wrapped/n.md", "# N\nbody\n");
    pushFrom(w, w.checkout, "a plain note");
    const other = session(w, "session-broken");
    // The smudge is an identity, so the read succeeds; the clean is missing
    // and not required, so git would store the raw bytes and exit 0.
    git(other, "config", "filter.wrap.clean", "/nonexistent/cleaner -- %f");
    git(other, "config", "filter.wrap.smudge", "cat");
    git(other, "config", "filter.wrap.required", "false");
    fs.writeFileSync(
      path.join(other, ".gitattributes"),
      "wrapped/** filter=wrap\n",
    );
    pushFrom(w, other, "origin adds a filter that cannot clean");
    git(
      w.checkout,
      "config",
      "filter.wrap.clean",
      "/nonexistent/cleaner -- %f",
    );
    git(w.checkout, "config", "filter.wrap.smudge", "cat");
    git(w.checkout, "config", "filter.wrap.required", "false");
    const before = branchHead(w.origin as string, "main");
    write(w.checkout, "wrapped/n.md", "# N\nbody, local\n");
    writeOps(w, { version: 1, ops: [] });
    let blocked: LandConflictError | undefined;
    try {
      landIt(w);
    } catch (e) {
      blocked = e as LandConflictError;
    }
    expect(blocked?.conflicts.map((conflict) => conflict.path)).toEqual([
      "wrapped/n.md",
    ]);
    expect(blocked?.conflicts[0]?.reason).toBe("filter-failed");
    expect(blocked?.conflicts[0]?.detail).toContain("cleaner");
    // No raw blob reached origin.
    expect(branchHead(w.origin as string, "main")).toBe(before);
    expect(read(w.checkout, "wrapped/n.md")).toBe("# N\nbody, local\n");
  });

  describe("the git floor (#139)", () => {
    afterEach(() => __setGitVersionForTest(undefined));

    test("a git without cat-file --filters refuses a filtered path, naming the version", () => {
      const w = world();
      wrap(w.checkout);
      pushFrom(w, w.checkout, "filter attributes");
      write(w.checkout, "wrapped/a.md", "# A\n\nbody\n");
      writeOps(w, { version: 1, ops: [] });
      __setGitVersionForTest("2.10.0");
      let blocked: LandConflictError | undefined;
      try {
        landIt(w);
      } catch (e) {
        blocked = e as LandConflictError;
      }
      expect(blocked?.conflicts.map((conflict) => conflict.path)).toEqual([
        "wrapped/a.md",
      ]);
      expect(blocked?.conflicts[0]?.reason).toBe("filter-failed");
      expect(blocked?.conflicts[0]?.detail).toContain("2.10");
      expect(blocked?.conflicts[0]?.detail).toContain("2.11");
      expect(read(w.checkout, "wrapped/a.md")).toBe("# A\n\nbody\n");
    });

    test("a git without cat-file --filters still lands an unfiltered path byte for byte", () => {
      const w = world();
      write(w.checkout, "notes/mine.md", "# Mine\nbody\n");
      writeOps(w, { version: 1, ops: [] });
      __setGitVersionForTest("2.10.0");
      const result = landIt(w);
      expect(result.status).toBe("landed");
      expect(result.checkout.state).toBe("fast-forwarded");
      expect(show(w.origin as string, "main", "notes/mine.md")).toBe(
        "# Mine\nbody",
      );
      expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    });

    // git 2.39 is Apple Git on macOS and Debian 12; the string form proves
    // the probe parses a vendor suffix, not only a bare number.
    const oldGits = ["2.40.0", "git version 2.39.5 (Apple Git-154)"];

    test.each(oldGits)(
      "below the attribute floor, %s lands a behind checkout with no .gitattributes",
      (version) => {
        const w = world();
        const other = session(w, "session-no-attrs");
        write(other, "notes/b.md", "# B\nsecond note, origin\n");
        pushFrom(w, other, "origin moves ahead");
        write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
        writeOps(w, { version: 1, ops: [] });
        __setGitVersionForTest(version);
        const status = landStatus(options(w));
        expect(status.carry.map((file) => file.path)).toEqual(["notes/a.md"]);
        const result = landIt(w);
        expect(result.status).toBe("landed");
        expect(result.checkout.state).toBe("fast-forwarded");
        expect(show(w.origin as string, "main", "notes/a.md")).toContain(
          "beta line, local",
        );
        expect(show(w.origin as string, "main", "notes/b.md")).toContain(
          "second note, origin",
        );
        expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
      },
    );

    test.each(oldGits)(
      "below the attribute floor, %s lands an .md change when .gitattributes are identical",
      (version) => {
        const w = world();
        wrap(w.checkout);
        pushFrom(w, w.checkout, "filter attributes");
        write(w.checkout, "wrapped/n.md", "# N\nbody\n");
        pushFrom(w, w.checkout, "a wrapped note");
        const other = session(w, "session-same-attrs");
        write(other, "notes/b.md", "# B\nsecond note, origin\n");
        pushFrom(w, other, "origin moves ahead");
        write(w.checkout, "wrapped/n.md", "# N\nbody, local\n");
        writeOps(w, { version: 1, ops: [] });
        __setGitVersionForTest(version);
        const result = landIt(w);
        expect(result.status).toBe("landed");
        expect(result.checkout.state).toBe("fast-forwarded");
        // The stale-attribute read would merge origin's pointer as note text;
        // the worktree's identical attributes smudge it back to the note.
        expect(show(w.origin as string, "main", "wrapped/n.md")).toBe(
          "clean:# N\nclean:body, local",
        );
        expect(read(w.checkout, "wrapped/n.md")).toBe("# N\nbody, local\n");
        expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
      },
    );

    test.each(oldGits)(
      "below the attribute floor, %s refuses a base that changes .gitattributes in land and --status",
      (version) => {
        const w = world();
        write(w.checkout, "wrapped/n.md", "# N\nbody\n");
        pushFrom(w, w.checkout, "a plain note");
        const other = session(w, "session-eol-floor");
        fs.writeFileSync(
          path.join(other, ".gitattributes"),
          "wrapped/** text eol=lf\n",
        );
        pushFrom(w, other, "origin adds an attribute");
        writeOps(w, { version: 1, ops: [] });
        const before = branchHead(w.origin as string, "main");
        __setGitVersionForTest(version);
        // Both the land and the preview are LandError (user exit), with the
        // one remedy that works, never a bare Error before planning.
        let landFailure: LandError | undefined;
        try {
          landIt(w);
        } catch (error) {
          landFailure = error as LandError;
        }
        expect(landFailure).toBeInstanceOf(LandError);
        expect(landFailure?.message).toMatch(/fast-forward/);
        let statusFailure: LandError | undefined;
        try {
          landStatus(options(w));
        } catch (error) {
          statusFailure = error as LandError;
        }
        expect(statusFailure).toBeInstanceOf(LandError);
        expect(statusFailure?.message).toMatch(/fast-forward/);
        expect(branchHead(w.origin as string, "main")).toBe(before);
      },
    );

    test("an attribute-source read below the floor is a LandError with the remedy", () => {
      const w = world();
      __setGitVersionForTest("2.40.0");
      expect(() =>
        readAttributes(w.checkout, ["notes/a.md"], { source: "HEAD" }),
      ).toThrow(LandError);
      expect(() =>
        readAttributes(w.checkout, ["notes/a.md"], { source: "HEAD" }),
      ).toThrow(/Fast-forward the checkout/);
    });

    test("a filter attribute whose driver is unconfigured is refused, never stored raw", () => {
      const w = world();
      // The .gitattributes of a git-lfs vault, on a machine that never ran
      // `git lfs install`: git silently ignores the undefined driver, so
      // hash-object would store the raw bytes (#139 itself).
      fs.writeFileSync(
        path.join(w.checkout, ".gitattributes"),
        "assets/** filter=lfs diff=lfs merge=lfs -text\n",
      );
      pushFrom(w, w.checkout, "lfs attributes without the driver");
      write(w.checkout, "assets/new.bin", "raw payload one\n");
      writeOps(w, { version: 1, ops: [] });
      const before = branchHead(w.origin as string, "main");
      let blocked: LandConflictError | undefined;
      try {
        landIt(w);
      } catch (error) {
        blocked = error as LandConflictError;
      }
      expect(blocked?.conflicts.map((conflict) => conflict.path)).toEqual([
        "assets/new.bin",
      ]);
      expect(blocked?.conflicts[0]?.reason).toBe("filter-failed");
      expect(blocked?.conflicts[0]?.detail).toContain('"lfs"');
      expect(blocked?.conflicts[0]?.detail).toContain("git lfs install");
      expect(branchHead(w.origin as string, "main")).toBe(before);
      expect(read(w.checkout, "assets/new.bin")).toBe("raw payload one\n");
      // The same vault, .md only: the attribute names nothing on that path,
      // so the unconfigured driver must not block every land.
      fs.rmSync(path.join(w.checkout, "assets/new.bin"));
      write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
      writeOps(w, { version: 1, ops: [] });
      const result = landIt(w, { run: "run-2" });
      expect(result.status).toBe("landed");
      expect(show(w.origin as string, "main", "notes/a.md")).toContain(
        "beta line, local",
      );
    });

    test("git status failing on a missing filter program is a LandError naming it", () => {
      const w = world();
      // The driver is configured, its program is gone: the first spawn
      // (status) dies before any path is planned.
      addFilter(w.checkout, "wrap", "wrapped/** filter=wrap\n", "cat", "cat");
      write(w.checkout, "wrapped/a.md", "# A\nbody\n");
      pushFrom(w, w.checkout, "a wrapped note");
      git(
        w.checkout,
        "config",
        "filter.wrap.clean",
        "/nonexistent/clean -- %f",
      );
      // Clear the index stat cache: status must hash the worktree file and
      // therefore run the (missing) clean program.
      git(w.checkout, "read-tree", "HEAD");
      writeOps(w, { version: 1, ops: [] });
      const before = branchHead(w.origin as string, "main");
      let failure: LandError | undefined;
      try {
        landIt(w);
      } catch (error) {
        failure = error as LandError;
      }
      expect(failure).toBeInstanceOf(LandError);
      expect(failure?.message).toContain('"wrap"');
      expect(failure?.message).toMatch(/install/i);
      expect(branchHead(w.origin as string, "main")).toBe(before);
    });

    test("core.autocrlf with no attributes stores and keeps the bytes base did", () => {
      const w = world();
      git(w.checkout, "config", "core.autocrlf", "true");
      write(w.checkout, "notes/crlf.md", "line one\r\nline two\r\n");
      writeOps(w, { version: 1, ops: [] });
      const result = landIt(w);
      expect(result.status).toBe("landed");
      // #139 R4: --path would normalize the blob to LF; an attribute-less
      // path stays byte-for-byte, as on base 3956db0.
      expect(show(w.origin as string, "main", "notes/crlf.md")).toContain(
        "\r\n",
      );
      expect(read(w.checkout, "notes/crlf.md")).toContain("\r\n");
    });
  });
});

describe("the CLI", () => {
  test("--json maps carried files to path/size, never a Buffer", async () => {
    const w = world();
    write(w.checkout, "notes/mine.md", "# Mine\njson\n");
    writeOps(w, appendOps("notes/a.md", "- json"));
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      await land({
        json: true,
        vault: w.checkout,
        ops: w.ops,
        scratch: w.scratch,
        run: "run-json",
        "skip-recent-seconds": "0",
      } as never);
    } finally {
      console.log = original;
    }
    const raw = logs.join("\n");
    expect(raw).not.toContain('"Buffer"');
    const payload = JSON.parse(raw);
    expect(payload.carried).toEqual([
      { path: "notes/mine.md", mode: "100644", bytes: 12 },
    ]);
    expect(payload.checkout.state).toBe("fast-forwarded");
  });

  test("--status works with no scratch and reports no pending run", async () => {
    const w = world();
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      await land({
        json: true,
        vault: w.checkout,
        status: true,
      } as never);
    } finally {
      console.log = original;
    }
    const payload = JSON.parse(logs.join("\n"));
    expect(payload.base.sha).toBe(branchHead(w.origin as string, "main"));
    expect(payload.pending).toBeUndefined();
  });

  test("prints landed <sha> and a --status payload", async () => {
    const w = world();
    write(w.checkout, "notes/mine.md", "# Mine\n");
    writeOps(w, appendOps("notes/a.md", "- cli"));
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      await land({
        json: false,
        vault: w.checkout,
        ops: w.ops,
        scratch: w.scratch,
        run: "run-cli",
        through: "entry-cli",
        label: "distill",
        "skip-recent-seconds": "0",
      } as never);
      expect(logs.length).toBeGreaterThan(0);
      const sha = branchHead(w.origin as string, "main");
      expect(logs).toContain(`landed ${sha}`);
      logs.length = 0;
      await land({
        json: true,
        vault: w.checkout,
        ops: w.ops,
        scratch: w.scratch,
        status: true,
      } as never);
      const payload = JSON.parse(logs.join("\n"));
      expect(payload.base.sha).toBe(sha);
      expect(payload.previous.run).toBe("run-cli");
    } finally {
      console.log = original;
    }
  });

  test("the scratch cannot retarget or forge anything but .resolved", () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- state"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    const privateFile = landStatePath(options(w), "run-1");
    const state = readState(options(w), "run-1");
    expect(state?.through).toBe("entry-9");
    expect(privateFile.startsWith(path.join(w.checkout, ".git"))).toBe(true);
    const conflicts = path.join(w.scratch, "land/conflicts");
    // A forged scratch state (the old location) decides nothing: the
    // private file supplies the boundary, run, origin, branch and ops.
    fs.writeFileSync(
      path.join(w.scratch, "land/state.json"),
      JSON.stringify({
        ...state,
        through: "ENTRY-EVIL",
        run: "other-run",
        origin: "elsewhere",
        defaultBranch: "trunk",
        ops: path.join(w.root, "faraway", "ops.json"),
      }),
    );
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, merged\n",
    );
    const resumed = continueOptions(options(w));
    expect(resumed.through).toBe("entry-9");
    expect(resumed.run).toBe("run-1");
    expect(resumed.origin).toBe("origin");
    expect(resumed.defaultBranch).toBe("main");
    expect(resumed.opsPath).toBe(w.ops);
    expect(resumed.scratchDir).toBe(w.scratch);
    // a bare --continue restores the boundary from the private state, and
    // --status finds the pending run by its id alone
    expect(continueOptions({ ...options(w), through: undefined }).through).toBe(
      "entry-9",
    );
    expect(landStatus(options(w)).pending?.phase).toBe("conflict");
    // A re-conflict without the refused digest is not trusted.
    const stashState = fs.readFileSync(privateFile);
    fs.writeFileSync(
      privateFile,
      JSON.stringify({
        ...state,
        conflicts: state?.conflicts.map((conflict) => ({
          ...conflict,
          reason: "base-moved",
          refusedSha: undefined,
        })),
      }),
    );
    expect(() => continueOptions(options(w))).toThrow(
      /refused resolution digest/,
    );
    fs.writeFileSync(privateFile, stashState);
    // A side changed after the conflict was recorded is refused.
    const oursPath = path.join(conflicts, "notes/a.md.ours");
    const ours = fs.readFileSync(oursPath);
    fs.appendFileSync(oursPath, "\ntampered\n");
    expect(() => continueOptions(options(w))).toThrow(
      /side for notes\/a.md changed/,
    );
    fs.writeFileSync(oursPath, ours);
    // A .resolved the private conflict list never asked for is ignored
    // (never read) and reported; the fence has no rm, so it cannot be fatal.
    write(w.scratch, "land/conflicts/notes/forged.md.resolved", "# forged\n");
    expect(continueOptions(options(w)).ignoredResolutions).toEqual([
      "notes/forged.md.resolved",
    ]);
    // A symlinked .resolved is not a regular file: refused, not followed.
    const resolvedFile = path.join(conflicts, "notes/a.md.resolved");
    const savedResolution = fs.readFileSync(resolvedFile);
    const victim = path.join(w.root, "victim.md");
    fs.writeFileSync(victim, "# victim\n");
    fs.rmSync(resolvedFile);
    fs.symlinkSync(victim, resolvedFile);
    expect(() => continueOptions(options(w))).toThrow(/not a regular file/);
    fs.rmSync(resolvedFile);
    fs.writeFileSync(resolvedFile, savedResolution);
    // A deleted or corrupt private state fails closed by name.
    fs.rmSync(privateFile);
    expect(() => continueOptions(options(w))).toThrow(
      /no private land state .* cannot be resumed/,
    );
    fs.mkdirSync(path.dirname(privateFile), { recursive: true });
    fs.writeFileSync(privateFile, "{not json");
    expect(readState(options(w), "run-1")).toBeUndefined();
    fs.writeFileSync(privateFile, stashState);
    expect(() => continueOptions({ ...options(w), run: "other-run" })).toThrow(
      /no private land state/,
    );
    // and the halted run still lands with the private facts, not the forge
    const result = landIt(w, continueOptions(options(w)));
    expect(result.status).toBe("landed");
    expect(result.ignoredResolutions).toEqual(["notes/forged.md.resolved"]);
    const landedBody = body(w.origin as string, result.sha);
    expect(landedBody).toMatch(/^Distill-Run: run-1$/m);
    expect(landedBody).toMatch(/^Distill-Through: entry-9$/m);
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "beta line, merged",
    );
  });

  test("--continue prints one ignored-resolution line", async () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- ignored line"));
    const originalExit = process.exit;
    (process as unknown as Record<string, unknown>).exit = () => {
      throw new Error("exit");
    };
    try {
      await land({
        json: false,
        vault: w.checkout,
        ops: w.ops,
        scratch: w.scratch,
        run: "run-ignored",
        "skip-recent-seconds": "0",
      } as never);
    } catch {
      // the stubbed exit throws on the conflict
    } finally {
      process.exit = originalExit;
    }
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, merged\n",
    );
    write(w.scratch, "land/conflicts/notes/forged.md.resolved", "# forged\n");
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      await land({
        json: false,
        vault: w.checkout,
        scratch: w.scratch,
        run: "run-ignored",
        continue: true,
      } as never);
    } finally {
      console.log = original;
    }
    expect(logs.join("\n")).toContain(
      "ignored 1 stale resolution file(s): notes/forged.md.resolved",
    );
    expect(logs.join("\n")).toMatch(/landed [0-9a-f]{40}/);
  });

  test("--json on a conflict prints only the payload", async () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- json conflict"));
    const logs: string[] = [];
    const original = console.log;
    const originalExit = process.exit;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let code: number | undefined;
    (process as unknown as Record<string, unknown>).exit = (value: number) => {
      code = value;
      throw new Error("exit");
    };
    try {
      await land({
        json: true,
        vault: w.checkout,
        ops: w.ops,
        scratch: w.scratch,
        run: "run-json-conflict",
        "skip-recent-seconds": "0",
      } as never);
    } catch {
      // the stubbed exit throws
    } finally {
      console.log = original;
      process.exit = originalExit;
    }
    expect(code).toBe(13);
    const payload = JSON.parse(logs.join("\n"));
    expect(payload.status).toBe("conflict");
    expect(payload.next).toContain("--continue");
  });

  test("refuses trailer newlines and option-shaped refs", async () => {
    const w = world();
    writeOps(w, appendOps("notes/a.md", "- never lands"));
    const originalError = console.error;
    const originalExit = process.exit;
    const messages: string[] = [];
    const codes: number[] = [];
    console.error = (...args: unknown[]) =>
      messages.push(args.map(String).join(" "));
    (process as unknown as Record<string, unknown>).exit = (value: number) => {
      codes.push(value);
      throw new Error("exit");
    };
    const attempt = async (extra: Record<string, unknown>) => {
      try {
        await land({
          json: false,
          vault: w.checkout,
          ops: w.ops,
          scratch: w.scratch,
          ...extra,
        } as never);
      } catch {
        // the stubbed exit throws
      }
    };
    try {
      await attempt({ run: "run-1\nDistill-Through: forged" });
      await attempt({ run: "run-1", origin: "--force" });
      await attempt({ run: "run-1", "default-branch": "-x" });
      await attempt({ run: "" });
      await attempt({ run: "run-1\u2028Distill-Through: forged" });
    } finally {
      console.error = originalError;
      process.exit = originalExit;
    }
    expect(codes).toEqual([2, 2, 2, 2, 2]);
    expect(messages.join("\n")).toContain(
      "--run must not hold a control character",
    );
    expect(messages.join("\n")).toContain("--run <id> is required");
    expect(messages.join("\n")).toContain("not a git ref or remote name");
    // nothing was pushed by a refused invocation
    expect(branchHead(w.origin!, "main")).toBe(
      git(w.checkout, "rev-parse", "main"),
    );
  });

  test("--continue needs no --ops when the scratch names the state", async () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- env continue"));
    const originalExit = process.exit;
    (process as unknown as Record<string, unknown>).exit = () => {
      throw new Error("exit");
    };
    try {
      await land({
        json: false,
        vault: w.checkout,
        ops: w.ops,
        scratch: w.scratch,
        run: "run-env",
        through: "entry-cli-continue",
        "skip-recent-seconds": "0",
      } as never);
    } catch {
      // the stubbed exit throws on the conflict
    } finally {
      process.exit = originalExit;
    }
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, resolved\n",
    );
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    const previous = process.env.NAPKIN_DISTILL_SCRATCH;
    process.env.NAPKIN_DISTILL_SCRATCH = w.scratch;
    try {
      await land({
        json: false,
        vault: w.checkout,
        continue: true,
        run: "run-env",
        through: "entry-cli-continue",
        label: "distill",
        "skip-recent-seconds": "0",
      } as never);
    } finally {
      console.log = original;
      if (previous === undefined) delete process.env.NAPKIN_DISTILL_SCRATCH;
      else process.env.NAPKIN_DISTILL_SCRATCH = previous;
    }
    expect(logs.join("\n")).toMatch(/landed [0-9a-f]{40}/);
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "beta line, resolved",
    );
    // the printed command supplies the boundary the blocked run pinned
    expect(
      body(w.origin as string, git(w.origin as string, "rev-parse", "main")),
    ).toMatch(/^Distill-Through: entry-cli-continue$/m);
  });

  test("exits 13 on a conflict and prints the hunk and the next command", async () => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- x"));
    const originalLog = console.log;
    const originalError = console.error;
    const originalExit = process.exit;
    const out: string[] = [];
    const err: string[] = [];
    console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) =>
      err.push(args.map(String).join(" "));
    let code: number | undefined;
    (process as unknown as Record<string, unknown>).exit = (value: number) => {
      code = value;
      throw new Error("exit");
    };
    try {
      await land({
        json: false,
        vault: w.checkout,
        ops: w.ops,
        scratch: w.scratch,
        run: "run-conflict",
        origin: "origin",
        "skip-recent-seconds": "0",
      } as never);
    } catch {
      // the stubbed exit throws
    } finally {
      console.log = originalLog;
      console.error = originalError;
      process.exit = originalExit;
    }
    expect(code).toBe(13);
    expect(err.join("\n")).toContain("<<<<<<<");
    const printed = [...out, ...err].join("\n");
    expect(printed).toContain("napkin land --ops");
    expect(printed).toContain("--continue");
    expect(read(w.checkout, "notes/a.md")).toContain("beta line, local");
  });
});

describe("the private state is reclaimed", () => {
  const napkinLand = (w: World): string =>
    path.join(options(w).commonDir, "napkin-land");

  const stateDir = (w: World, run: string): string =>
    path.dirname(landStatePath(options(w), run));

  const contents = (dir: string): string[] =>
    fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];

  /** Move a state's `at` and its directory's mtime into the past. */
  const age = (w: World, run: string, ms: number): void => {
    const file = landStatePath(options(w), run);
    const state = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<
      string,
      unknown
    >;
    fs.writeFileSync(
      file,
      JSON.stringify({ ...state, at: new Date(Date.now() - ms).toISOString() }),
    );
    const when = (Date.now() - ms) / 1000;
    fs.utimesSync(path.dirname(file), when, when);
  };

  /** A world with one blocked run: origin and the checkout both move a.md. */
  const blocked = (): { w: World; dir: string } => {
    const w = world();
    const other = session(w, "session-other");
    write(other, "notes/a.md", "# A\nalpha line\nbeta line, upstream\n");
    pushFrom(w, other, "upstream moves a");
    write(w.checkout, "notes/a.md", "# A\nalpha line\nbeta line, local\n");
    writeOps(w, appendOps("notes/b.md", "- after the conflict"));
    expect(() => landIt(w)).toThrow(LandConflictError);
    return { w, dir: stateDir(w, "run-1") };
  };

  test("a landed run keeps no state and re-landing it is not a duplicate", () => {
    const w = world();
    writeOps(w, appendOps("notes/a.md", "- once"));
    const first = landIt(w);
    expect(first.status).toBe("landed");
    expect(readState(options(w), "run-1")).toBeUndefined();
    expect(contents(napkinLand(w))).toEqual([]);
    // the same ops on the same run id: already-present, never a second line,
    // and still no state
    const again = landIt(w);
    expect(again.status).toBe("nothing-to-land");
    expect(again.applied.map((op) => op.outcome)).toEqual(["already-present"]);
    expect(
      show(w.origin as string, "main", "notes/a.md").match(/- once/g),
    ).toHaveLength(1);
    expect(contents(napkinLand(w))).toEqual([]);
    // a landed run's boundary comes from the commit trailers: --status still
    // finds it, and --continue has nothing to resume
    const status = landStatus(options(w));
    expect(status.previous).toEqual({
      commit: first.sha,
      run: "run-1",
      through: "entry-9",
    });
    expect(status.pending).toBeUndefined();
    expect(() => continueOptions(options(w))).toThrow(
      /no private land state .* cannot be resumed/,
    );
  });

  test("a hundred successful lands leave no state directory", () => {
    const w = world();
    for (let index = 0; index < 100; index += 1) {
      writeOps(w, appendOps("notes/a.md", `- land ${index}`));
      expect(landIt(w, { run: `run-${index}` }).status).toBe("landed");
    }
    expect(contents(napkinLand(w))).toEqual([]);
    expect(
      show(w.origin as string, "main", "notes/a.md").match(/^- land \d+$/gm),
    ).toHaveLength(100);
  }, 300_000);

  test("a blocked run keeps its state inside the limit and --continue lands it", () => {
    const { w, dir } = blocked();
    expect(readState(options(w), "run-1")?.phase).toBe("conflict");
    // another run's land reclaims nothing this fresh
    expect(reclaimAbandonedStates(options(w), { run: "run-2" })).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
    // one hour short of the limit is still inside it
    age(w, "run-1", ABANDONED_STATE_AGE_MS - 60 * 60 * 1000);
    expect(reclaimAbandonedStates(options(w), { run: "run-2" })).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
    // --continue still reads it, lands, and takes the state with it
    write(
      w.scratch,
      "land/conflicts/notes/a.md.resolved",
      "# A\nalpha line\nbeta line, merged\n",
    );
    expect(landIt(w, continueOptions(options(w))).status).toBe("landed");
    expect(fs.existsSync(dir)).toBe(false);
    expect(contents(napkinLand(w))).toEqual([]);
  });

  test("an abandoned state is reclaimed by the next land, the current run's never", () => {
    const { w, dir } = blocked();
    age(w, "run-1", ABANDONED_STATE_AGE_MS + 24 * 60 * 60 * 1000);
    // the run being landed keeps its own state, however old it is
    expect(reclaimAbandonedStates(options(w), { run: "run-1" })).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
    // a land of another run reclaims it, and keeps the state it blocks on
    const second = path.join(w.scratch, "ops-2.json");
    writeOps(w, appendOps("notes/b.md", "- second run"), second);
    expect(() => landIt(w, { opsPath: second, run: "run-2" })).toThrow(
      LandConflictError,
    );
    expect(fs.existsSync(dir)).toBe(false);
    expect(readState(options(w), "run-2")?.phase).toBe("conflict");
    expect(contents(napkinLand(w))).toEqual([
      path.basename(stateDir(w, "run-2")),
    ]);
  });

  test("a state.json that is missing or unparsable ages by its mtime", () => {
    const w = world();
    const root = napkinLand(w);
    const old = (name: string, state: string | undefined): string => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      if (state !== undefined) {
        fs.writeFileSync(path.join(dir, "state.json"), state);
      }
      const when = (Date.now() - ABANDONED_STATE_AGE_MS - 60_000) / 1000;
      fs.utimesSync(dir, when, when);
      return name;
    };
    const junk = old("junk-0000000000000000", "{not json");
    const missing = old("missing-0000000000000000", undefined);
    const fresh = path.join(root, "fresh-0000000000000000");
    fs.mkdirSync(fresh, { recursive: true });
    fs.writeFileSync(path.join(fresh, "state.json"), "{not json");
    expect(reclaimAbandonedStates(options(w), { run: "run-1" }).sort()).toEqual(
      [junk, missing].sort(),
    );
    expect(contents(root)).toEqual([path.basename(fresh)]);
  });

  test("a land with no state directory never fails on a reclaim", () => {
    const w = world();
    expect(fs.existsSync(napkinLand(w))).toBe(false);
    expect(reclaimAbandonedStates(options(w), { run: "run-1" })).toEqual([]);
    writeOps(w, { version: 1, ops: [] });
    expect(landIt(w).status).toBe("nothing-to-land");
  });
});
