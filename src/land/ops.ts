import { extractHeadings } from "../utils/markdown.js";
import { noteTooLong } from "../utils/note-limit.js";
import { resolveTemplateVariables } from "../utils/template-variables.js";
import { hasControlCharacter } from "../utils/text.js";

/**
 * The ops file a distill run returns (r3 §9 Q1 (a'), Q2, Q7 (c)).
 *
 * One JSON document. Ops apply IN ARRAY ORDER to the tree of commit (a), so
 * an op sees the effect of the ops before it. The format is deliberately
 * small: it is the whole model-facing contract of `napkin land`, and every
 * shape it does not carry is a shape the deterministic path cannot replay.
 */
export interface OpsFile {
  version: 1;
  summary?: string;
  ops: LandOp[];
}

export interface CreateOp {
  op: "create";
  path: string;
  /** A note template name: <templates.folder>/<template>.md seeds the body. */
  template?: string;
  frontmatter?: Record<string, unknown>;
  body?: string;
}

export interface AppendOp {
  op: "append";
  path: string;
  heading?: string;
  text: string;
}

export interface ReplaceOp {
  op: "replace";
  path: string;
  old: string;
  new: string;
}

export interface DailyOp {
  op: "daily";
  namespace: string;
  text: string;
  heading?: string;
  /** YYYY-MM-DD; defaults to the local date of the run. */
  date?: string;
}

export type LandOp = CreateOp | AppendOp | ReplaceOp | DailyOp;

export type OpKind = LandOp["op"];

/** One op's outcome, reported by every land that touches it. */
export interface AppliedOp {
  index: number;
  op: OpKind;
  path: string;
  /** "created", "appended", "replaced", "already-present", "degraded:append" */
  outcome: string;
}

/**
 * A conflict land cannot resolve deterministically. `kind` decides what the
 * agent must write before `napkin land --continue`:
 *   - "ops": fix <scratch>/ops.json (re-anchor, add the heading, use create);
 *   - "merge": write <scratch>/land/conflicts/<path>.resolved.
 */
export interface Conflict {
  kind: "ops" | "merge";
  path: string;
  /** The failing op, when the conflict is an op. */
  opIndex?: number;
  reason:
    | "path-missing"
    | "heading-missing"
    | "anchor-missing"
    | "anchor-ambiguous"
    | "template-missing"
    | "too-long"
    | "invalid-path"
    | "not-text"
    | "filter-failed"
    | "merge";
  /** What the agent needs to see: both sides, the headings, the anchor. */
  detail: string;
}

export interface ApplyResult {
  files: Map<string, string>;
  applied: AppliedOp[];
  conflicts: Conflict[];
}

export interface ApplyOptions {
  /** `daily` path for a date, from the vault config: "daily/2026-12-05.md". */
  formatDaily: (date: Date) => string;
  /** The local date ops default to. */
  today: Date;
  /** Templates folder, from the vault config ("Templates"). */
  templateFolder: string;
  /** Template bodies by path, read from the base tree ("Templates/X.md"). */
  templates: Map<string, string>;
  /** The daily-note template body, when the vault has one. */
  dailyTemplate?: string;
}

const NOTE_EXTENSION = /\.md$/i;

/** The closed field set of each op: anything else is a model typo. */
const OP_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  create: new Set(["op", "path", "template", "frontmatter", "body"]),
  append: new Set(["op", "path", "heading", "text"]),
  replace: new Set(["op", "path", "old", "new"]),
  daily: new Set(["op", "namespace", "text", "heading", "date"]),
};
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** An error message for a malformed ops file, or undefined when it is valid. */
export interface OpsParseResult {
  file?: OpsFile;
  errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(
  record: Record<string, unknown>,
  name: string,
  errors: string[],
  required: boolean,
): string | undefined {
  const value = record[name];
  if (value === undefined) {
    if (required) errors.push(`${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") {
    errors.push(`${name} must be a string`);
    return undefined;
  }
  return value;
}

/**
 * A vault-relative note path, or an error string. Ops never name an absolute
 * path, never climb with "..", never enter .git and are always markdown:
 * land writes blobs, and a binary blob is not a note change it can merge.
 */
export function checkNotePath(value: string): string | undefined {
  if (value.length === 0) return "the path is empty";
  if (value.includes("\0")) return "the path contains a NUL byte";
  if (value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value)) {
    return `${value} is absolute; ops use vault-relative paths`;
  }
  const segments = value.split(/[\\/]+/);
  if (segments.some((segment) => segment === "..")) {
    return `${value} climbs out of the vault with ".."`;
  }
  if (segments.includes(".git")) {
    return `${value} is inside .git`;
  }
  if (segments.includes(".napkin")) {
    return `${value} is inside the vault's .napkin config`;
  }
  if (!NOTE_EXTENSION.test(value)) {
    return `${value} is not a markdown note`;
  }
  return undefined;
}

/** A text note: valid UTF-8 and no NUL byte. */
export function isTextNote(content: Buffer): boolean {
  if (content.subarray(0, 8000).includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(content);
    return true;
  } catch {
    return false;
  }
}

/** A date that round-trips through the calendar (2026-02-30 is refused). */
function isCalendarDate(value: string): boolean {
  if (!DATE_ONLY.test(value)) return false;
  const [year, month, day] = value.split("-").map((part) => Number(part));
  const date = new Date(year, month - 1, day);
  return (
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day
  );
}

/**
 * A vault-relative path's note title: its basename without ".md". The
 * template variables resolve to it, exactly as `napkin template insert`
 * resolves {{title}}.
 */
export function noteTitle(notePath: string): string {
  const base = notePath.split(/[\\/]+/).pop() ?? notePath;
  return base.replace(/\.md$/i, "");
}

/** True when a value is a label: no path separator, no newline, no dot dot. */
function isLabel(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    !value.startsWith("-") &&
    !value.includes("\0") &&
    !/[\n\r]/.test(value) &&
    !value.split(/[\\/]+/).includes("..") &&
    !value.startsWith("/")
  );
}

/** Validate an ops document. Never throws: every failure is a message. */
export function parseOpsFile(raw: string): OpsParseResult {
  const errors: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      errors: [`the ops file is not JSON: ${(error as Error).message}`],
    };
  }
  if (!isPlainObject(parsed)) {
    return { errors: ["the ops file must be a JSON object"] };
  }
  const version = parsed.version;
  if (version !== 1) {
    errors.push("version must be 1");
  }
  if (parsed.summary !== undefined && typeof parsed.summary !== "string") {
    errors.push("summary must be a string");
  }
  const summary =
    typeof parsed.summary === "string" ? parsed.summary : undefined;
  // The summary is commit (b)'s subject and the run's summary in the state:
  // a newline or a record separator would forge a trailer.
  if (summary !== undefined && hasControlCharacter(summary)) {
    errors.push("summary must not hold a control character");
  }
  const rawOps = parsed.ops;
  if (!Array.isArray(rawOps)) {
    errors.push("ops must be an array");
    return { errors };
  }
  const ops: LandOp[] = [];
  const topLevel = new Set(["version", "summary", "ops"]);
  for (const key of Object.keys(parsed)) {
    if (!topLevel.has(key)) errors.push(`unknown field "${key}"`);
  }
  rawOps.forEach((entry, index) => {
    const at = `ops[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${at} must be an object`);
      return;
    }
    const kind = entry.op;
    // Closed schema: a typo (headingg) must fail here, not silently write
    // to the wrong section of a note.
    const allowed = OP_FIELDS[String(kind)];
    if (allowed !== undefined) {
      for (const key of Object.keys(entry)) {
        if (!allowed.has(key)) {
          errors.push(`${at}: unknown field "${key}" for ${String(kind)}`);
        }
      }
    }
    if (kind === "create") {
      const path = stringField(entry, "path", errors, true);
      const template = stringField(entry, "template", errors, false);
      const body = stringField(entry, "body", errors, false);
      if (path !== undefined) {
        const bad = checkNotePath(path);
        if (bad) errors.push(`${at}: ${bad}`);
      }
      if (template !== undefined && !isLabel(template)) {
        errors.push(`${at}: template ${template} is not a template name`);
      }
      if (
        entry.frontmatter !== undefined &&
        !isPlainObject(entry.frontmatter)
      ) {
        errors.push(`${at}: frontmatter must be an object`);
      }
      if (isPlainObject(entry.frontmatter)) {
        // A key is emitted verbatim; a newline or a colon would corrupt the
        // block (and a newline would forge a line in the note).
        for (const key of Object.keys(entry.frontmatter)) {
          if (!/^[A-Za-z0-9_-]+$/.test(key)) {
            errors.push(
              `${at}: frontmatter key ${JSON.stringify(key)} is not a plain key`,
            );
          }
        }
      }
      if (
        body === undefined &&
        entry.frontmatter === undefined &&
        template === undefined
      ) {
        errors.push(`${at}: create needs a body, a frontmatter or a template`);
      }
      ops.push({
        op: "create",
        path: path ?? "",
        template,
        frontmatter: isPlainObject(entry.frontmatter)
          ? entry.frontmatter
          : undefined,
        body,
      });
      return;
    }
    if (kind === "append") {
      const path = stringField(entry, "path", errors, true);
      const heading = stringField(entry, "heading", errors, false);
      const text = stringField(entry, "text", errors, true);
      if (path !== undefined) {
        const bad = checkNotePath(path);
        if (bad) errors.push(`${at}: ${bad}`);
      }
      if (text !== undefined && text.trim().length === 0) {
        errors.push(`${at}: text is empty`);
      }
      ops.push({ op: "append", path: path ?? "", heading, text: text ?? "" });
      return;
    }
    if (kind === "replace") {
      const path = stringField(entry, "path", errors, true);
      const old = stringField(entry, "old", errors, true);
      const next = stringField(entry, "new", errors, true);
      if (path !== undefined) {
        const bad = checkNotePath(path);
        if (bad) errors.push(`${at}: ${bad}`);
      }
      if (old !== undefined && old.length === 0) {
        errors.push(`${at}: old is empty`);
      }
      ops.push({
        op: "replace",
        path: path ?? "",
        old: old ?? "",
        new: next ?? "",
      });
      return;
    }
    if (kind === "daily") {
      const namespace = stringField(entry, "namespace", errors, true);
      const text = stringField(entry, "text", errors, true);
      const heading = stringField(entry, "heading", errors, false);
      const date = stringField(entry, "date", errors, false);
      if (namespace !== undefined) {
        if (!isLabel(namespace)) {
          errors.push(`${at}: namespace ${namespace} is not a label`);
        } else {
          const bad = checkNotePath(`${namespace}/daily.md`);
          if (bad) errors.push(`${at}: namespace ${namespace}: ${bad}`);
        }
      }
      if (date !== undefined && !isCalendarDate(date)) {
        errors.push(`${at}: date ${date} is not a real YYYY-MM-DD date`);
      }
      if (text !== undefined && text.trim().length === 0) {
        errors.push(`${at}: text is empty`);
      }
      ops.push({
        op: "daily",
        namespace: namespace ?? "",
        text: text ?? "",
        heading,
        date,
      });
      return;
    }
    errors.push(`${at}: op must be one of create, append, replace or daily`);
  });
  if (errors.length > 0) return { errors };
  return { file: { version: 1, summary, ops }, errors: [] };
}

/** Render a JSON object as a YAML mapping (JSON is valid YAML 1.2). */
export function renderFrontmatter(values: Record<string, unknown>): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(values)) {
    lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  lines.push("---");
  return lines.join("\n");
}

/** Ensure a document ends with exactly one newline. */
export function normalizeDocument(content: string): string {
  const trimmed = content.replace(/\n+$/, "");
  return `${trimmed}\n`;
}

/**
 * Append text at the end of a heading's section, or at the end of the
 * document when no heading is named. Returns the new content, or the reason
 * it could not be done plus the headings the file does have.
 */
export interface AppendResult {
  content?: string;
  alreadyPresent?: boolean;
  reason?: "heading-missing";
  headings: string[];
}

export function appendText(
  content: string,
  text: string,
  heading?: string,
): AppendResult {
  const headings = extractHeadings(content);
  const headingList = headings.map((h) => `${"#".repeat(h.level)} ${h.text}`);
  if (heading === undefined) {
    if (content.trimEnd().endsWith(text.trimEnd())) {
      return { alreadyPresent: true, headings: headingList };
    }
    const block = text.replace(/\n+$/, "");
    // An empty note (a daily note created without a template) is the text
    // itself: normalizeDocument("") is "\n", and the separator before the
    // first line would leave two blank lines at the top of the note.
    if (content.trim().length === 0) {
      return { content: `${block}\n`, headings: headingList };
    }
    return {
      content: `${normalizeDocument(content)}\n${block}\n`,
      headings: headingList,
    };
  }
  const target = heading.replace(/^#+\s*/, "").trimEnd();
  const matches = headings.filter((h) => h.text === target);
  if (matches.length !== 1) {
    return { reason: "heading-missing", headings: headingList };
  }
  const start = matches[0];
  const lines = content.split("\n");
  const next = headings.find(
    (h) => h.line > start.line && h.level <= start.level,
  );
  const endLine = next === undefined ? lines.length : next.line - 1;
  const section = lines.slice(start.line, endLine);
  if (section.join("\n").trimEnd().endsWith(text.trimEnd())) {
    return { alreadyPresent: true, headings: headingList };
  }
  let insertAt = endLine;
  while (insertAt > start.line && lines[insertAt - 1].trim().length === 0) {
    insertAt -= 1;
  }
  const block = text.replace(/\n+$/, "").split("\n");
  const before = lines.slice(0, insertAt);
  const after = lines.slice(insertAt);
  const separator =
    before.length > 0 && before[before.length - 1].trim().length > 0
      ? [""]
      : [];
  const rebuilt = [...before, ...separator, ...block, ...after];
  return {
    content: normalizeDocument(rebuilt.join("\n")),
    headings: headingList,
  };
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * The one derivation of an op's target path: commit (b)'s base lookup,
 * applyOps and the conflict report all use it, so `daily` cannot resolve
 * to two different files.
 */
export function opTargetPath(op: LandOp, options: ApplyOptions): string {
  if (op.op !== "daily") return op.path;
  const date = dateOf(op, options);
  return `${op.namespace}/${options.formatDaily(date)}`;
}

/** Every path an op list touches, derived once. */
export function opTargets(
  ops: readonly LandOp[],
  options: ApplyOptions,
): Set<string> {
  return new Set(ops.map((op) => opTargetPath(op, options)));
}

/** Split a note's leading frontmatter block off its body. */
function splitFrontmatter(content: string): {
  lines?: string[];
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
  if (match === null) return { body: content };
  return {
    lines: match[1].split(/\r?\n/),
    // The block's own trailing newline is not part of the body.
    body: content.slice(match[0].length).replace(/^\r?\n/, ""),
  };
}

/**
 * One frontmatter block from the template's and the op's. The op wins on a
 * key it names; the template's other top-level keys are kept. A note never
 * carries two frontmatter blocks (the template is a document, not a body).
 */
function mergeFrontmatter(
  templateLines: string[] | undefined,
  values: Record<string, unknown> | undefined,
): string | undefined {
  const lines = [...(templateLines ?? [])];
  if (values !== undefined) {
    const keys = new Set(Object.keys(values));
    // A key's value may be a block (nested map or list): drop the key line
    // AND its indented continuation, never leave an orphan behind.
    const kept: string[] = [];
    let skip = false;
    for (const line of lines) {
      // Block values continue with indentation, an indentless "- " list, or
      // a blank line: a blank line inside a block scalar is part of the
      // value, not a separator (dropping only part leaves an orphan).
      if (
        skip &&
        (/^[ \t]/.test(line) || /^- /.test(line) || line.trim().length === 0)
      ) {
        continue;
      }
      skip = false;
      const key = /^([A-Za-z0-9_-]+):/.exec(line)?.[1];
      if (key !== undefined && keys.has(key)) {
        skip = true;
        continue;
      }
      kept.push(line);
    }
    lines.length = 0;
    lines.push(...kept);
    for (const [key, value] of Object.entries(values)) {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  if (lines.length === 0) return undefined;
  return ["---", ...lines, "---"].join("\n");
}

/**
 * Apply an ops file to a base tree (path -> content). Pure: the caller owns
 * I/O, so the whole replay contract is testable without a repository.
 */
export function applyOps(
  base: Map<string, string>,
  ops: readonly LandOp[],
  options: ApplyOptions,
): ApplyResult {
  const files = new Map(base);
  const applied: AppliedOp[] = [];
  const conflicts: Conflict[] = [];
  ops.forEach((op, index) => {
    if (conflicts.length > 0) return;
    const path = opTargetPath(op, options);
    const bad = checkNotePath(path);
    if (bad !== undefined) {
      conflicts.push({
        kind: "ops",
        path,
        opIndex: index,
        reason: "invalid-path",
        detail: bad,
      });
      return;
    }
    const current = files.get(path);
    if (op.op === "create") {
      if (current !== undefined) {
        const appended = appendText(current, op.body ?? "", undefined);
        files.set(path, appended.content ?? current);
        applied.push({ index, op: "create", path, outcome: "degraded:append" });
        return;
      }
      let templateBody = "";
      let templateLines: string[] | undefined;
      if (op.template !== undefined) {
        const templatePath = `${options.templateFolder}/${op.template}.md`;
        const template = options.templates.get(templatePath);
        if (template === undefined) {
          conflicts.push({
            kind: "ops",
            path,
            opIndex: index,
            reason: "template-missing",
            detail: `template ${templatePath} is not in the vault; available: ${[...options.templates.keys()].filter((name) => name.startsWith(`${options.templateFolder}/`)).join(", ") || "none"}`,
          });
          return;
        }
        const split = splitFrontmatter(template);
        const title = noteTitle(path);
        templateLines = split.lines?.map((line) =>
          resolveTemplateVariables(line, title, options.today),
        );
        templateBody = resolveTemplateVariables(
          split.body,
          title,
          options.today,
        );
      }
      const frontmatter = mergeFrontmatter(templateLines, op.frontmatter);
      const parts: string[] = [];
      if (frontmatter !== undefined) parts.push(frontmatter);
      const body = [templateBody, op.body ?? ""]
        .map((part) => part.replace(/\n+$/, ""))
        .filter((part) => part.length > 0)
        .join("\n\n");
      if (body.length > 0) parts.push(body);
      files.set(path, normalizeDocument(parts.join("\n\n")));
      applied.push({ index, op: "create", path, outcome: "created" });
      return;
    }
    if (op.op === "replace") {
      if (current === undefined) {
        conflicts.push({
          kind: "ops",
          path,
          opIndex: index,
          reason: "path-missing",
          detail: `${path} is not in the base tree; use create`,
        });
        return;
      }
      const count = countOccurrences(current, op.old);
      if (count === 0) {
        // The push may have landed and the reply was lost: a replacement
        // whose `new` already sits in the untouched note is done, not
        // missing. If an earlier op in this list changed the note, a `new`
        // that merely appears somewhere is not proof: report the anchor.
        if (
          op.new.length > 0 &&
          countOccurrences(current, op.new) > 0 &&
          current === base.get(path)
        ) {
          applied.push({
            index,
            op: "replace",
            path,
            outcome: "already-present",
          });
          return;
        }
        conflicts.push({
          kind: "ops",
          path,
          opIndex: index,
          reason: "anchor-missing",
          detail: `the anchor is not in ${path}:\n${op.old}`,
        });
        return;
      }
      if (count > 1) {
        conflicts.push({
          kind: "ops",
          path,
          opIndex: index,
          reason: "anchor-ambiguous",
          detail: `the anchor occurs ${count} times in ${path}:\n${op.old}`,
        });
        return;
      }
      // A function: in a string, replace() reads `$$`, `$&`, `` $` `` and `$'`
      // as patterns, and the note would get other words than the op's.
      files.set(
        path,
        current.replace(op.old, () => op.new),
      );
      applied.push({ index, op: "replace", path, outcome: "replaced" });
      return;
    }
    // append and daily share the append contract. A `daily` op on a missing
    // note creates it, as `dailyEnsure` does: seeded from the vault's
    // Daily Note template when it has one, empty when it does not.
    const createsDaily = op.op === "daily" && current === undefined;
    let seed = current;
    if (createsDaily) {
      if (options.dailyTemplate === undefined) {
        seed = "";
      } else {
        const split = splitFrontmatter(options.dailyTemplate);
        const title = noteTitle(path);
        const date = dateOf(op, options);
        const body = resolveTemplateVariables(split.body, title, date);
        const templateLines = split.lines?.map((line) =>
          resolveTemplateVariables(line, title, date),
        );
        const frontmatter = mergeFrontmatter(templateLines, undefined);
        seed = frontmatter === undefined ? body : `${frontmatter}\n\n${body}`;
      }
    }
    if (seed === undefined) {
      conflicts.push({
        kind: "ops",
        path,
        opIndex: index,
        reason: "path-missing",
        detail: `${path} is not in the base tree; use create`,
      });
      return;
    }
    const appended = appendText(seed, op.text, op.heading);
    if (appended.reason === "heading-missing") {
      conflicts.push({
        kind: "ops",
        path,
        opIndex: index,
        reason: "heading-missing",
        detail: `heading "${op.heading ?? ""}" is not unique in ${path}; headings: ${appended.headings.join(" | ") || "none"}`,
      });
      return;
    }
    files.set(path, appended.content ?? seed);
    applied.push({
      index,
      op: op.op,
      path,
      outcome:
        appended.alreadyPresent === true
          ? "already-present"
          : createsDaily
            ? "created"
            : "appended",
    });
  });
  // After all of them: ops may pass the limit on the way (add, then cut).
  if (conflicts.length === 0) {
    for (const [path, content] of files) {
      const previous = base.get(path);
      if (content === previous) continue;
      const detail = noteTooLong(path, content, previous);
      if (detail === undefined) continue;
      const opIndex = applied.findLast((op) => op.path === path)?.index;
      conflicts.push({
        kind: "ops",
        path,
        opIndex,
        reason: "too-long",
        detail,
      });
    }
  }
  return { files, applied, conflicts };
}

function dateOf(op: DailyOp, options: ApplyOptions): Date {
  if (op.date === undefined) return options.today;
  const [year, month, day] = op.date.split("-").map((part) => Number(part));
  return new Date(year, month - 1, day);
}
