// SPDX-License-Identifier: MIT
// napkin - frontmatter validation.

import { parseFrontmatter } from "./frontmatter.js";

/**
 * One problem found in a note's frontmatter.
 *
 * severity splits the two verdicts the gate makes:
 *
 *   - "error"   - a tool cannot read the note as intended: the YAML does
 *                 not parse (Obsidian shows invalid properties, napkin
 *                 overview skips the note), a tag is not a tag in either
 *                 tool, or a reference is malformed. Refuse.
 *   - "warning" - the note still opens everywhere; something is thinner
 *                 than it looks: an all-numeric tag is a tag in
 *                 SilverBullet but not in Obsidian, or a wikilink points
 *                 at a note that does not exist (notes are routinely
 *                 written before their target). Never refuse.
 */
export interface NoteIssue {
  severity: "error" | "warning";
  /** Stable machine code: "fence", "yaml", "tag", "reference", "size". */
  code: "fence" | "yaml" | "tag" | "reference" | "size";
  /** The offending value, named. */
  message: string;
  /** What to write instead - the fix, not the complaint. */
  hint: string;
  /** 1-based line in the file. */
  line: number;
  /** 1-based column in the file. */
  column: number;
}

export interface NoteValidation {
  /** True when the note carries no error-class issue. */
  ok: boolean;
  errors: NoteIssue[];
  warnings: NoteIssue[];
}

const TAG_CHAR = /^[\p{L}\p{N}\p{M}_/-]$/u;
const ALL_NUMERIC = /^[0-9]+$/;
const ONE_WIKILINK = /^!?\[\[[^[\]|]+(\|[^[\]|]+)?\]\]$/;
const OPEN_FENCE = /^---[ \t]*$/;

function normalize(content: string): string {
  let s = content.startsWith("\uFEFF") ? content.slice(1) : content;
  if (s.includes("\r\n")) s = s.replace(/\r\n/g, "\n");
  return s;
}

interface Split {
  raw: string;
  closeIndex: number;
  lines: string[];
}

function split(content: string): Split | null {
  const lines = content.split("\n");
  if (!OPEN_FENCE.test(lines[0])) return null;
  for (let i = 1; i < lines.length; i += 1) {
    if (OPEN_FENCE.test(lines[i])) {
      return { raw: lines.slice(1, i).join("\n"), closeIndex: i, lines };
    }
  }
  return { raw: lines.slice(1).join("\n"), closeIndex: -1, lines };
}

/** Locate the first line/column that carries the token (1-based, file lines). */
function locate(sp: Split, token: string): { line: number; column: number } {
  const needle = token.length > 60 ? token.slice(0, 60) : token;
  for (let i = 1; i < sp.lines.length; i += 1) {
    const at = sp.lines[i].indexOf(needle);
    if (at >= 0) return { line: i + 1, column: at + 1 };
  }
  return { line: 2, column: 1 };
}

function yamlIssue(sp: Split, err: unknown): NoteIssue {
  const mark = (err as { mark?: { line?: number; column?: number } }).mark;
  const reason = (err as { reason?: string }).reason;
  const problem = (err as { problem?: string }).problem;
  const message =
    reason !== undefined
      ? reason
      : problem !== undefined
        ? problem
        : err instanceof Error
          ? err.message.split("\n")[0]
          : String(err);
  const line =
    mark !== undefined && typeof mark.line === "number" ? mark.line + 1 : 2;
  const column =
    mark !== undefined && typeof mark.column === "number" ? mark.column + 1 : 1;
  return {
    severity: "error",
    code: "yaml",
    message: "frontmatter is not valid YAML: " + message,
    hint: "single-quote the whole value ('...') when it carries a colon-space, a regex, a backslash, or another quote. Inside double quotes a backslash must start a real YAML escape - an unknown one (a backtick, '\\Z') hides every field in the note. A wikilink must be the whole value: '[[x]] - an explainer' is two YAML nodes, so write '[[x|the explainer]]' or move the prose into the body. Then run: napkin check <file>.",
    line,
    column,
  };
}

interface RawTag {
  text: string;
  /** YAML type the entry really had, so a Date or a number is named as such. */
  original: unknown;
}

function tagsOf(properties: Record<string, unknown>): RawTag[] {
  const raw = properties.tags ?? properties.tag;
  if (raw === undefined || raw === null) return [];
  if (typeof raw === "string") {
    return raw
      .split(/[,\s]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
      .map((t) => ({ text: t, original: t }));
  }
  if (Array.isArray(raw)) {
    return raw.map((v) => ({ text: String(v), original: v }));
  }
  return [{ text: String(raw), original: raw }];
}

interface TagVerdict {
  kind: "error" | "warning" | null;
  message: string;
  hint: string;
}

function checkTag(tag: string): TagVerdict {
  const bare = tag.startsWith("#") ? tag.slice(1) : tag;
  if (bare.length === 0) {
    return {
      kind: "error",
      message: "an empty tag",
      hint: "remove it: an empty string is not a tag in Obsidian or SilverBullet.",
    };
  }
  if (/\s/.test(bare)) {
    return {
      kind: "error",
      message: "tag " + JSON.stringify(tag) + " contains a space",
      hint: "a space ends a tag in both tools, so this is two fragments and neither is the tag you meant. Use kebab-case, snake_case, or camelCase.",
    };
  }
  for (const ch of bare) {
    if (!TAG_CHAR.test(ch)) {
      return {
        kind: "error",
        message:
          "tag " +
          JSON.stringify(tag) +
          " contains " +
          JSON.stringify(ch) +
          ", which Obsidian does not allow in a tag",
        hint: "Obsidian accepts letters, numbers, '_', '-', and '/' for nesting only (https://obsidian.md/help/tags). Drop the character or move that detail into the body.",
      };
    }
  }
  if (ALL_NUMERIC.test(bare)) {
    return {
      kind: "warning",
      message:
        "tag " +
        JSON.stringify(tag) +
        " is all digits, so Obsidian does not treat it as a tag (SilverBullet does)",
      hint: "add one letter (Obsidian's own example: '1984' is not a tag, 'y1984' is), or accept that the tag is SilverBullet-only.",
    };
  }
  return { kind: null, message: "", hint: "" };
}

interface StringAt {
  path: string;
  value: string;
}

function walkStrings(value: unknown, path: string, out: StringAt[]): void {
  if (typeof value === "string") {
    out.push({ path, value });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      walkStrings(value[i], path + "[" + i + "]", out);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkStrings(v, path.length > 0 ? path + "." + k : k, out);
    }
  }
}

function checkReference(
  sp: Split,
  prop: string,
  value: string,
): NoteIssue | null {
  const opens = value.split("[[").length - 1;
  const closes = value.split("]]").length - 1;
  const trimmed = value.trim();
  const where = locate(sp, trimmed.length > 0 ? trimmed.slice(0, 60) : "[[");
  if (opens === 0 && closes === 0) return null;
  if (opens !== closes) {
    return {
      severity: "error",
      code: "reference",
      message:
        "'" +
        prop +
        "' has unbalanced wikilink brackets (" +
        opens +
        " '[[' vs " +
        closes +
        " ']]')",
      hint: "every '[[' needs its ']]' in the same scalar: '[[path/to/note]]'.",
      line: where.line,
      column: where.column,
    };
  }
  if (opens > 1) {
    return {
      severity: "error",
      code: "reference",
      message: "'" + prop + "' holds " + opens + " wikilinks in one value",
      hint: "one value, one link. Two or more links need a YAML list with one quoted link per line ('related:' then '  - \"[[a]]\"'): 'related: [[a]], [[b]]' does not parse.",
      line: where.line,
      column: where.column,
    };
  }
  if (!ONE_WIKILINK.test(trimmed)) {
    return {
      severity: "error",
      code: "reference",
      message:
        "'" +
        prop +
        "' holds a wikilink with text around it: " +
        JSON.stringify(trimmed.slice(0, 80)),
      hint: "a wikilink in frontmatter is one quoted scalar and nothing else. Move the explainer into the body, or fold it into the link alias: '[[path/to/note|the explainer]]'.",
      line: where.line,
      column: where.column,
    };
  }
  const inner = trimmed.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
  const parts = inner.split("|");
  const target = parts[0];
  const alias = parts.length > 1 ? parts[1] : undefined;
  if (target.trim().length === 0) {
    return {
      severity: "error",
      code: "reference",
      message: "'" + prop + "' has an empty wikilink target",
      hint: "name the note: '[[path/to/note]]'.",
      line: where.line,
      column: where.column,
    };
  }
  if (target !== target.trim()) {
    return {
      severity: "error",
      code: "reference",
      message: "'" + prop + "' has a wikilink target padded with spaces",
      hint: "trim it: '[[path/to/note]]'. A trailing space names a different file.",
      line: where.line,
      column: where.column,
    };
  }
  if (alias !== undefined && alias.trim().length === 0) {
    return {
      severity: "error",
      code: "reference",
      message: "'" + prop + "' has an empty alias after the '|'",
      hint: "drop the '|', or name the alias: '[[path/to/note|what the reader sees]]'.",
      line: where.line,
      column: where.column,
    };
  }
  return null;
}

/**
 * Validate a note's frontmatter against the two readers this vault is
 * opened in - Obsidian and SilverBullet - and against YAML itself.
 *
 * This is the ONE definition of "a valid note" in the ecosystem: the
 * CLI ('napkin check'), 'create'/'append', the pi steering gate
 * (@cad0p/pi-napkin/steering) and the vault's commit helper all call it.
 * Nothing re-implements the rules.
 *
 * Content without a frontmatter block is valid: plain markdown is not
 * the thing this checks. A dangling wikilink is never an error here -
 * the pure validator has no vault to resolve against; 'napkin check'
 * adds that as a warning.
 */
export function validateNote(content: string): NoteValidation {
  const text = normalize(content);
  const errors: NoteIssue[] = [];
  const warnings: NoteIssue[] = [];

  const sp = split(text);
  if (sp === null) return { ok: true, errors: [], warnings: [] };
  if (sp.closeIndex < 0) {
    errors.push({
      severity: "error",
      code: "fence",
      message: "frontmatter opens with '---' and is never closed",
      hint: "add a '---' line after the last property; everything after it is body.",
      line: 1,
      column: 1,
    });
    return { ok: false, errors, warnings };
  }

  let properties: Record<string, unknown>;
  try {
    properties = parseFrontmatter(text).properties as Record<string, unknown>;
  } catch (err) {
    errors.push(yamlIssue(sp, err));
    return { ok: false, errors, warnings };
  }

  for (const entry of tagsOf(properties)) {
    const tag = entry.text;
    if (
      typeof entry.original !== "string" &&
      typeof entry.original !== "number"
    ) {
      const where = locate(sp, tag);
      errors.push({
        severity: "error",
        code: "tag",
        message:
          "tag " +
          JSON.stringify(tag) +
          " is not text: YAML reads it as " +
          Object.prototype.toString.call(entry.original) +
          ", so neither tool sees the tag you wrote",
        hint: "quote it ('" + tag + "') so YAML keeps it a string.",
        line: where.line,
        column: where.column,
      });
      continue;
    }
    const verdict = checkTag(tag);
    if (verdict.kind === null) continue;
    const where = locate(sp, tag);
    const issue: NoteIssue = {
      severity: verdict.kind,
      code: "tag",
      message: verdict.message,
      hint: verdict.hint,
      line: where.line,
      column: where.column,
    };
    if (verdict.kind === "error") errors.push(issue);
    else warnings.push(issue);
  }

  const strings: StringAt[] = [];
  walkStrings(properties, "", strings);
  for (const s of strings) {
    const issue = checkReference(sp, s.path, s.value);
    if (issue !== null) errors.push(issue);
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * The wikilink targets a note's frontmatter carries ("tags" excluded:
 * a tag is not a reference). Used by 'napkin check' to warn about a
 * dangling link - never to refuse one, because a note is routinely
 * written before the note it points at.
 */
export function referencesOf(content: string): string[] {
  const text = normalize(content);
  let properties: Record<string, unknown>;
  try {
    properties = parseFrontmatter(text).properties as Record<string, unknown>;
  } catch {
    return [];
  }
  const strings: StringAt[] = [];
  walkStrings(properties, "", strings);
  const targets: string[] = [];
  for (const s of strings) {
    const trimmed = s.value.trim();
    if (!ONE_WIKILINK.test(trimmed)) continue;
    const inner = trimmed.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
    const target = inner.split("|")[0].split("#")[0].trim();
    if (target.length > 0) targets.push(target);
  }
  return targets;
}

/**
 * Render one issue as the single line a refusal shows: file, position,
 * the problem, and the fix.
 */
export function formatIssue(file: string, issue: NoteIssue): string {
  const where = file + ":" + String(issue.line) + ":" + String(issue.column);
  return (
    where + ": " + issue.severity + ": " + issue.message + " - " + issue.hint
  );
}

/**
 * The write boundary. Every path that puts a note on disk -
 * 'create', 'append', the pi steering gate, the vault commit helper -
 * calls this instead of inspecting the parse result itself, so "what a
 * valid note is" is defined once.
 *
 * Throws with every error rendered on its own line: file, position,
 * problem, fix.
 */
export function assertValidNote(file: string, content: string): void {
  const result = validateNote(content);
  if (result.ok) return;
  const rendered = result.errors
    .map((issue) => formatIssue(file, issue))
    .join("\n");
  throw new Error(
    "refusing to write " +
      file +
      ": its frontmatter would not parse, or carries a tag or a link that Obsidian and SilverBullet do not read as one\n" +
      rendered,
  );
}
