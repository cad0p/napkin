import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";
import {
  continueOptions,
  LandConflictError,
  landPaths,
  landStatus,
  readState,
  runLand,
  type LandOptions,
  type LandResult,
} from "./land.js";
import { land } from "../commands/land.js";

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
    const state = readState(w.scratch);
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
    const resumed = landIt(w, continueOptions(options(w)));
    expect(resumed.status).toBe("landed");
    expect(show(w.origin as string, "main", "notes/a.md")).toContain(
      "beta line, merged",
    );
    expect(show(w.origin as string, "main", "notes/b.md")).toContain(
      "- after the conflict",
    );
    expect(read(w.checkout, "notes/a.md")).toContain("beta line, merged");
    expect(run(w.checkout, ["status", "--porcelain"]).stdout).toBe("");
    expect(readState(w.scratch)?.phase).toBe("landed");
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
      `notes/daily/${new Date().toISOString().slice(0, 10)}.md`,
    );
    expect(daily).toContain("- daily line");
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
    expect(after.pending?.phase).toBe("landed");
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
    expect(created).toContain("# {{title}}");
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

describe("the CLI", () => {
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
      await attempt({ origin: "--force" });
      await attempt({ "default-branch": "-x" });
    } finally {
      console.error = originalError;
      process.exit = originalExit;
    }
    expect(codes).toEqual([2, 2, 2]);
    expect(messages.join("\n")).toContain("--run must be a single line");
    expect(messages.join("\n")).toContain("not a git ref or remote name");
    // nothing was pushed by a refused invocation
    expect(branchHead(w.origin!, "main")).toBe(
      git(w.checkout, "rev-parse", "main"),
    );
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
