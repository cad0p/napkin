import * as fs from "node:fs";
import * as path from "node:path";
import { Napkin } from "../sdk.js";
import {
  EXIT_ERROR,
  EXIT_NOT_FOUND,
  EXIT_USER_ERROR,
} from "../utils/exit-codes.js";
import { resolveFile, suggestFile } from "../utils/files.js";
import { loadIgnorer } from "../utils/ignore.js";
import { noteTooLong } from "../utils/note-limit.js";
import {
  formatIssue,
  type NoteIssue,
  referencesOf,
  validateNote,
} from "../utils/note-validate.js";
import {
  error,
  fileNotFound,
  type OutputOptions,
  output,
} from "../utils/output.js";

/**
 * 'napkin check <file...>' - the one command a writer runs before a note
 * is committed, and the call the pi steering gate and the vault's commit
 * helper both make.
 *
 * Exit codes: 0 = every note valid (warnings never fail), 1 = at least
 * one note carries an error, 3 = the file does not exist.
 */
export async function check(
  files: string[],
  opts: OutputOptions & { vault?: string },
): Promise<void> {
  if (files.length === 0) {
    error("No file specified. Usage: napkin check <file> [file...]");
    process.exit(EXIT_USER_ERROR);
  }
  const n = new Napkin(opts.vault || process.cwd());
  const { ignorer: ignore } = loadIgnorer(
    n.vault.contentPath,
    n.vault.configPath,
  );

  const report: {
    file: string;
    ok: boolean;
    errors: NoteIssue[];
    warnings: NoteIssue[];
  }[] = [];
  let failed = false;

  for (const ref of files) {
    let resolved: string | null = null;
    const direct = path.join(n.vault.contentPath, ref);
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
      resolved = path.relative(n.vault.contentPath, direct);
    } else {
      const r = resolveFile(n.vault.contentPath, ref, ignore);
      resolved = r === null ? null : r.path;
    }
    if (resolved === null) {
      if (opts.json) {
        report.push({ file: ref, ok: false, errors: [], warnings: [] });
        failed = true;
        continue;
      }
      fileNotFound(ref, suggestFile(n.vault.contentPath, ref, ignore));
      process.exit(EXIT_NOT_FOUND);
    }

    const content = fs.readFileSync(
      path.join(n.vault.contentPath, resolved),
      "utf-8",
    );
    const result = validateNote(content);
    const warnings: NoteIssue[] = [...result.warnings];
    const tooLong = noteTooLong(resolved, content);
    if (tooLong !== undefined) {
      result.ok = false;
      result.errors.push({
        severity: "error",
        code: "size",
        message: tooLong,
        hint: "it is put into every chat that reads it, so keep what every reader needs and move the rest into a note it links to.",
        line: 1,
        column: 1,
      });
    }

    for (const target of referencesOf(content)) {
      const candidates = [
        path.join(n.vault.contentPath, target),
        path.join(n.vault.contentPath, target + ".md"),
      ];
      if (!candidates.some((p) => fs.existsSync(p))) {
        warnings.push({
          severity: "warning",
          code: "reference",
          message:
            "wikilink target does not exist yet: " + JSON.stringify(target),
          hint: "fine when the note is written before its target; the link resolves once that note lands.",
          line: 1,
          column: 1,
        });
      }
    }

    report.push({
      file: resolved,
      ok: result.ok,
      errors: result.errors,
      warnings,
    });
    if (!result.ok) failed = true;

    if (!opts.json) {
      for (const e of result.errors) console.error(formatIssue(resolved, e));
      for (const w of warnings) console.error(formatIssue(resolved, w));
      if (result.ok) {
        const tail =
          warnings.length > 0 ? " (" + warnings.length + " warning(s))" : "";
        process.stdout.write(resolved + ": ok" + tail + "\n");
      }
    }
  }

  output(opts, {
    json: () => report,
    human: () => {
      if (failed) error("note check failed");
      else process.stdout.write("every note checked is valid\n");
    },
  });

  if (failed) process.exit(EXIT_ERROR);
}
