import * as os from "node:os";
import * as path from "node:path";
import {
  canonicalPath,
  continueCommand,
  continueOptions,
  LandConflictError,
  LandError,
  type LandOptions,
  type LandResult,
  landPaths,
  landStatus,
  runLand,
} from "../land/land.js";
import {
  EXIT_CONFLICT,
  EXIT_ERROR,
  EXIT_USER_ERROR,
} from "../utils/exit-codes.js";
import {
  error,
  hint,
  jsonOutput,
  nextStep,
  type OutputOptions,
  output,
  warn,
} from "../utils/output.js";
import { hasControlCharacter } from "../utils/text.js";
import { findVault } from "../utils/vault.js";

/**
 * `napkin land`: the CLI half of #175. The engine lives in src/land/land.ts;
 * this file owns argv defaults, the human report, the conflict hand-back and
 * the progressive disclosure (`--explain`, `--help <topic>`).
 */
export interface LandCommandOptions extends OutputOptions {
  vault?: string;
  ops?: string;
  run?: string;
  through?: string;
  summary?: string;
  label?: string;
  scratch?: string;
  continue?: boolean;
  status?: boolean;
  explain?: string;
  origin?: string;
  /** commander camel-cases --default-branch and --skip-recent-seconds. */
  defaultBranch?: string;
  skipRecentSeconds?: string;
  "default-branch"?: string;
  "skip-recent-seconds"?: string;
}

const EXPLAIN: Readonly<Record<string, string>> = {
  ops: `The ops file is one JSON document the run writes inside its scratch
directory:

  {"version": 1, "summary": "...", "ops": [
    {"op": "append", "path": "notes/x.md", "heading": "Log", "text": "- done"},
    {"op": "replace", "path": "notes/y.md", "old": "status: open", "new": "status: closed"},
    {"op": "create", "path": "notes/z.md", "template": "Debugging",
     "frontmatter": {"tags": ["x"]}, "body": "# z"},
    {"op": "daily", "namespace": "work", "text": "- landed"}
  ]}

create's \`template\` seeds the note from <templates.folder>/<name>.md with
{{title}} (the basename), {{date}} and {{time}} resolved, its frontmatter
kept in one block with the op's keys winning; a daily note uses the Daily
Note template the same way. Ops apply in array order to the tree of commit (a). An append replays cleanly
on a moved file; a replace conflicts when its anchor is gone or ambiguous; a
create on a path that now exists degrades to an append. An append whose text
is already at the end of the file or section is reported already-present, so
a retry cannot double the line. A note with max_chars in its frontmatter, and
NAPKIN.md in the vault's root (1,200 when it says nothing), may not end up
longer than that. Paths are vault-relative markdown, never
absolute and never above the vault.

topics: ops, commits, conflicts, status, retry`,
  commits: `A land makes at most two commits, never squashed.

  (a) autocommit: <n> files written by session <label>
      Every modified and untracked (not ignored) file in the main checkout,
      from any session. Each path is a 3-way merge: base = the checkout's
      HEAD blob, ours = origin's blob, theirs = the file on disk. Paths
      modified in the last --skip-recent-seconds (default 3) are skipped.
      Deletions, renames, symlinks, the run's scratch and .napkin/ are never
      carried.

  (b) distill: <summary>
      The ops applied to (a)'s tree, with a Distill-Run trailer (required)
      and Distill-Through when --through is given. $NAPKIN_DISTILL_CHAT and
      $NAPKIN_DISTILL_CHAT_ID, the distilled chat's name and id, become
      Distill-Chat and Distill-Chat-Id. (b) is absent when the
      ops change nothing; a carry-only land therefore ends at (a), and its
      tip carries no Distill-* trailer.

Both are built from blobs with a per-run GIT_INDEX_FILE, so landing never
commits on the checkout's branch and never leaves a stale copy behind.

topics: ops, commits, conflicts, status, retry`,
  conflicts: `A conflict hands the run back to the agent; nothing is reset.

  merge  both sides changed a path commit (a) would carry. The three sides
         and the zdiff3 hunks are in <scratch>/land/conflicts/:
           <path>.base     the checkout's HEAD blob (where the session started)
           <path>.ours     origin's blob (where the base tree is now)
           <path>.theirs   the file on disk in the main checkout
           <path>.hunks    zdiff3, labelled base / origin / checkout
         A side land could not read through the path's git filters (a
         missing git-lfs object, a filter program that is not installed) is
         written as <path>.<side>.unavailable, never as an empty file that
         reads like the real side; the hunks carry git's own report. Restore
         the object (git lfs pull) and land again.
         Write <path>.resolved, then run the printed napkin land
         --continue command (it carries --run, which names the private state,
         and --through when the run pinned one; the child-writable scratch is
         never the source of a boundary). A binary path carries raw bytes,
         and its resolution is written raw too.

  ops    an op cannot be applied: path missing, heading missing or not
         unique, anchor missing or ambiguous, template missing, or the note
         would be longer than its max_chars (shorten the text, or cut lines
         with replace ops in the same file). Fix the ops file (<scratch>/ops.json) and run the printed napkin land
         --continue command (it carries --run).

--continue re-fetches, rebuilds (a) and replays the ops on the fresh base.
For merge and delete-modify, a resolution must be inside the vault, valid
UTF-8, and contain no <<<<<<< / ======= / >>>>>>> markers; for binary it is
raw bytes, written raw. A resolution is stamped with the base and worktree
bytes it saw: if either moved, land re-conflicts and refuses the same bytes
until the file is rewritten. The authoritative state is private:
<git-common-dir>/napkin-land/<run>-<hash>/state.json, which the fenced child
cannot write; the scratch holds only the sides and the .resolved files. The
exit code is 13.

A land that succeeds keeps no state: the run's directory is removed with it,
and re-running the same ops reports already-present instead of doubling a
line. A state left behind by a run that never came back is reclaimed by a
later land once its last attempt is 14 days old.

topics: ops, commits, conflicts, status, retry`,
  status: `napkin land --status reports what a land would use and do, without
writing:

  base        the sha a land would build on (fresh origin/<branch>)
  checkout    branch, HEAD, how many commits it is behind, how many dirty
  carry       the files commit (a) would carry
  skipped     the files it would not carry, and why
  conflicts   merge conflicts already visible
  previous    the newest commit with Distill-Run / Distill-Through
              trailers (of the run in --run, when one is given): the
              previous distill commit and the boundary entry it recorded
  pending     a blocked run for --run, from the private state under the git
              common dir (no --run, no pending: the run id names the file).
              A state is kept for 14 days after its last attempt, then the
              next land reclaims it; a landed run keeps none.

--json returns the same payload.

topics: ops, commits, conflicts, status, retry`,
  retry: `Landing is a plain git push, never --force and never
--force-with-lease: the push itself is the compare-and-swap.

If the remote moved, the push is rejected. Land then fetches, RE-READS the
main checkout, rebuilds (a) (already-landed paths drop out), replays the ops
on the new tip and pushes again — up to 5 attempts, with 50-250 ms jitter and
no model in the loop. No lock: a stale lock would outlive a dead run.

A real content conflict at any attempt goes to the conflict protocol, not to
a retry. Without an origin remote the base is the local branch and the same
two commits reach it through a local fast-forward.

topics: ops, commits, conflicts, status, retry`,
};

const TOPICS = Object.keys(EXPLAIN).join(", ");

function printExplain(topic: string): void {
  const text = EXPLAIN[topic];
  console.log(text);
}

/** The scratch directory: flag, env, or the ops file's own directory. */
function resolveScratch(
  options: LandCommandOptions,
  opsPath: string | undefined,
): string | undefined {
  const fromFlag = options.scratch;
  const fromEnv = process.env.NAPKIN_DISTILL_SCRATCH;
  const chosen =
    fromFlag ??
    fromEnv ??
    (opsPath === undefined ? undefined : path.dirname(opsPath));
  return chosen === undefined ? undefined : path.resolve(chosen);
}

/** A value that becomes a commit trailer must stay on one clean line. */
function singleLineOption(value: string | undefined, name: string): void {
  if (value !== undefined && hasControlCharacter(value)) {
    throw new LandError(`${name} must not hold a control character`);
  }
}

/** A remote or branch name, shaped like the fence's land-value check. */
function refOption(value: string, name: string): void {
  if (
    value.length === 0 ||
    value.length > 200 ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.split(/[\\/]+/).includes("..") ||
    !/^[A-Za-z0-9._/-]+$/.test(value)
  ) {
    throw new LandError(`${name} "${value}" is not a git ref or remote name`);
  }
}

function integerOption(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) {
    throw new LandError(
      `${name} must be a non-negative integer, got "${value}"`,
    );
  }
  return Number.parseInt(value, 10);
}

function baseOptions(
  options: LandCommandOptions,
  vault: { contentPath: string; configPath: string },
  opsPath: string,
  scratchDir: string,
): LandOptions {
  const paths = landPaths(vault.contentPath, vault.configPath);
  singleLineOption(options.run, "--run");
  singleLineOption(options.through, "--through");
  singleLineOption(options.summary, "--summary");
  singleLineOption(options.label, "--label");
  // The wrapper names the remote and the branch; a flag may not silently
  // retarget what the environment already pinned (the fence shape-checks
  // these two but does not pin them).
  const envOrigin = process.env.NAPKIN_DISTILL_ORIGIN;
  if (
    envOrigin !== undefined &&
    options.origin !== undefined &&
    options.origin !== envOrigin
  ) {
    throw new LandError(
      `--origin "${options.origin}" disagrees with $NAPKIN_DISTILL_ORIGIN "${envOrigin}"`,
    );
  }
  const origin = options.origin ?? envOrigin ?? "origin";
  refOption(origin, "--origin");
  const flagBranch = options.defaultBranch ?? options["default-branch"];
  const envBranch = process.env.NAPKIN_DISTILL_DEFAULT_BRANCH;
  if (
    envBranch !== undefined &&
    flagBranch !== undefined &&
    flagBranch !== envBranch
  ) {
    throw new LandError(
      `--default-branch "${flagBranch}" disagrees with $NAPKIN_DISTILL_DEFAULT_BRANCH "${envBranch}"`,
    );
  }
  // Never inferred from a local tracking ref: the push target must not move
  // under the run.
  const defaultBranch = flagBranch ?? envBranch ?? "main";
  refOption(defaultBranch, "--default-branch");
  const through = options.through ?? process.env.NAPKIN_DISTILL_THROUGH;
  // The env value is a trailer exactly like the flag.
  singleLineOption(through, "--through");
  return {
    ...paths,
    opsPath,
    // One physical spelling for the scratch: land compares it with git's
    // paths (neverCarried) and records it in the private state a --continue
    // reads back, and a symlinked --scratch must not read as a second dir.
    scratchDir: canonicalPath(scratchDir),
    run: options.run,
    // The wrapper pins the boundary in the environment (the fence refuses a
    // --through it did not name); the flag wins when it is given.
    through,
    // Only from the environment: the distill that starts the run knows which
    // chat it is, the agent that writes the notes does not decide it.
    chat: process.env.NAPKIN_DISTILL_CHAT,
    chatId: process.env.NAPKIN_DISTILL_CHAT_ID,
    summary: options.summary,
    label: options.label,
    origin,
    defaultBranch,
    skipRecentSeconds: integerOption(
      options.skipRecentSeconds ?? options["skip-recent-seconds"],
      "--skip-recent-seconds",
      3,
    ),
  };
}

/**
 * The --json payload: the bytes stay internal. A carried note is a path and
 * a size, never a Buffer's {type,data} array.
 */
function landJson(result: LandResult): Record<string, unknown> {
  const { carried, ...rest } = result;
  return {
    ...rest,
    carried: carried.map((file) => ({
      path: file.path,
      mode: file.mode,
      bytes: file.content.length,
    })),
  };
}

function printIgnored(result: { ignoredResolutions?: string[] }): void {
  const ignored = result.ignoredResolutions ?? [];
  if (ignored.length === 0) return;
  console.log(
    `ignored ${ignored.length} stale resolution file(s): ${ignored.join(", ")}`,
  );
}

function printCarried(result: {
  carried: Array<{ path: string; content: Buffer }>;
  applied: Array<{ path: string; outcome: string }>;
  checkout: { state: string; detail?: string; kept?: readonly string[] };
  skipped?: Array<{ path: string; reason: string }>;
}): void {
  if (result.carried.length > 0) {
    hint(`carried: ${result.carried.length} file(s)`);
    for (const file of result.carried) hint(`  ${file.path}`);
  }
  // WHAT THIS LAND LEFT OUT, IN ITS OWN WORDS (2027-01-01). A path the machine
  // cannot read or store through its git filters is carried by a later save;
  // without this line the caller sees a clean land and a path that never moves,
  // and nobody can say which file waits.
  const leftOut = result.skipped ?? [];
  if (leftOut.length > 0) {
    hint(`left out: ${leftOut.length} file(s)`);
    for (const one of leftOut) hint(`  ${one.path} (${one.reason})`);
  }
  if (result.applied.length > 0) {
    hint(`ops: ${result.applied.length} applied`);
    for (const op of result.applied) hint(`  ${op.outcome} ${op.path}`);
  }
  if (
    result.checkout.state === "behind" ||
    result.checkout.state === "skipped"
  ) {
    warn(
      `checkout: ${result.checkout.state}${result.checkout.detail ? ` (${result.checkout.detail})` : ""}`,
    );
  }
  if (result.checkout.kept !== undefined && result.checkout.kept.length > 0) {
    // The checkout reached the tip and these paths still hold the bytes their
    // session wrote after the snapshot: dirty on disk, never dropped.
    hint(
      `checkout: at the tip; ${result.checkout.kept.length} path(s) kept their newer bytes`,
    );
    for (const keptPath of result.checkout.kept) hint(`  ${keptPath}`);
  }
}

export async function land(opts: LandCommandOptions): Promise<void> {
  if (opts.explain !== undefined) {
    const topic = opts.explain.trim();
    if (EXPLAIN[topic] === undefined) {
      error(`unknown help topic "${topic}" (topics: ${TOPICS})`);
      process.exit(EXIT_USER_ERROR);
    }
    printExplain(topic);
    return;
  }

  let vault: { contentPath: string; configPath: string };
  try {
    vault = findVault(opts.vault || process.cwd());
  } catch (e) {
    error((e as Error).message);
    process.exit(EXIT_USER_ERROR);
  }

  const opsPath = opts.ops === undefined ? undefined : path.resolve(opts.ops);
  const scratchDir = resolveScratch(opts, opsPath);

  if (opts.status) {
    // --status needs no scratch: only the `pending` field does, and a path
    // that cannot name a private state reports none.
    const statusScratch =
      scratchDir ?? path.join(os.tmpdir(), "napkin-land-status-no-scratch");
    try {
      const status = landStatus(
        baseOptions(opts, vault, opsPath ?? "", statusScratch),
      );
      output(opts, {
        json: () => status,
        quiet: () => {},
        human: () => {
          console.log(`base: ${status.base.sha} (${status.base.source})`);
          if (status.base.error !== undefined) {
            warn(
              `fetch failed, using the last known tip: ${status.base.error}`,
            );
          }
          const checkout = status.checkout;
          console.log(
            `checkout: ${checkout.branch ?? "detached"} at ${checkout.head ?? "none"}, ${checkout.behind} behind, ${checkout.ahead} ahead, ${checkout.dirty} dirty`,
          );
          console.log(`carry: ${status.carry.length} file(s)`);
          for (const file of status.carry) {
            console.log(`  ${file.path} (${file.bytes} bytes)`);
          }
          for (const skipped of status.skipped) {
            console.log(`skip: ${skipped.path} (${skipped.reason})`);
          }
          for (const conflict of status.conflicts) {
            console.log(`conflict: ${conflict.path} (${conflict.reason})`);
          }
          if (status.previous === null) {
            console.log("previous: none");
          } else {
            console.log(
              `previous: ${status.previous.commit} run=${status.previous.run ?? "-"} through=${status.previous.through ?? "-"}`,
            );
          }
          if (status.pending !== undefined) {
            console.log(
              `pending: ${status.pending.phase} at attempt ${status.pending.attempt} (${status.pending.ops})`,
            );
            if (status.pending.phase === "conflict") {
              nextStep(continueCommand(status.pending));
            }
          }
        },
      });
      return;
    } catch (e) {
      error((e as Error).message);
      process.exit(e instanceof LandError ? EXIT_USER_ERROR : EXIT_ERROR);
    }
  }

  if (opsPath === undefined && !opts.continue) {
    error("--ops <file> is required (or use --status / --explain <topic>)");
    process.exit(EXIT_USER_ERROR);
  }
  if (
    !opts.continue &&
    (opts.run === undefined || opts.run.trim().length === 0)
  ) {
    // Every landed distill commit carries its run id: without it the next
    // run's boundary cannot be read back.
    error(
      "--run <id> is required for a land (it becomes the Distill-Run trailer)",
    );
    process.exit(EXIT_USER_ERROR);
  }
  if (scratchDir === undefined) {
    error("no --scratch, $NAPKIN_DISTILL_SCRATCH or --ops directory");
    process.exit(EXIT_USER_ERROR);
  }

  try {
    let options = baseOptions(opts, vault, opsPath ?? "", scratchDir);
    if (opts.continue) {
      if (options.run === undefined || options.run.trim().length === 0) {
        error(
          "--run <id> is required to resume a land; the printed command carries it",
        );
        process.exit(EXIT_USER_ERROR);
      }
      options = continueOptions(options);
    }
    const result = runLand(options);
    if (result.status === "nothing-to-land") {
      output(opts, {
        json: () => landJson(result),
        quiet: () => console.log("nothing to land"),
        human: () => {
          printCarried(result);
          printIgnored(result);
          console.log("nothing to land");
        },
      });
      return;
    }
    output(opts, {
      json: () => landJson(result),
      quiet: () => console.log(`landed ${result.sha}`),
      human: () => {
        printCarried(result);
        printIgnored(result);
        console.log(`landed ${result.sha}`);
      },
    });
  } catch (e) {
    if (e instanceof LandConflictError) {
      if (opts.json) {
        // Exclusive: a human nextStep on stdout after the payload makes
        // stdout unparseable for the child that reads it.
        jsonOutput({
          status: "conflict",
          conflicts: e.conflicts,
          state: e.state,
          next: continueCommand(e.state),
        });
        process.exit(EXIT_CONFLICT);
      }
      error(`land blocked: ${e.conflicts.length} conflict(s)`);
      for (const conflict of e.conflicts) {
        const at =
          conflict.opIndex === undefined ? "" : ` (ops[${conflict.opIndex}])`;
        console.error(`\n${conflict.kind}: ${conflict.path}${at}`);
        console.error(`  ${conflict.reason}: ${conflict.detail}`);
        if (conflict.hunks !== undefined) console.error(conflict.hunks);
      }
      console.error("");
      nextStep(continueCommand(e.state));
      process.exit(EXIT_CONFLICT);
    }
    error((e as Error).message);
    process.exit(e instanceof LandError ? EXIT_USER_ERROR : EXIT_ERROR);
  }
}
