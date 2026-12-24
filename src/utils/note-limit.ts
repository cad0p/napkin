import { parseFrontmatter } from "./frontmatter.js";

/**
 * A note that is put into every chat is paid for in every chat, so it can
 * carry its own limit: `max_chars` in its frontmatter. The vault's root
 * NAPKIN.md has one even when it says nothing.
 */
export const NAPKIN_MAX_CHARS = 1200;

export interface NoteSize {
  /** The note without its frontmatter: what a chat gets, and what counts. */
  text: string;
  /** Characters in `text` (code points: an emoji is one). */
  length: number;
  /** The most it may have; undefined when the note has no limit. */
  limit?: number;
}

/** A note's text and its limit. `file` is vault-relative. Never throws. */
export function noteSize(file: string, content: string): NoteSize {
  const source = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const block = /^---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/.exec(source);
  const text = source.slice(block === null ? 0 : block[0].length).trim();
  let limit = file === "NAPKIN.md" ? NAPKIN_MAX_CHARS : undefined;
  // Parsed only when the key is there: this runs on every note of a land.
  if (block?.[0].includes("max_chars")) {
    try {
      const value = parseFrontmatter(source).properties.max_chars;
      if (typeof value === "number" && value > 0) limit = value;
    } catch {
      // Broken YAML is validateNote's to report.
    }
  }
  return { text, length: [...text].length, limit };
}

/**
 * What is wrong with the size of `content`, or undefined. A change that
 * doesn't make a note longer always passes: one that is over its limit today
 * can still be corrected, and brought down in steps.
 */
export function noteTooLong(
  file: string,
  content: string,
  previous?: string,
): string | undefined {
  const { length, limit } = noteSize(file, content);
  if (limit === undefined || length <= limit) return undefined;
  if (previous !== undefined && length <= noteSize(file, previous).length) {
    return undefined;
  }
  return `${file} would be ${length} characters and may have ${limit} (max_chars, without the frontmatter): shorten it by ${length - limit}, or move what not every reader needs into a note it links to`;
}

/** The write boundary of create, append and prepend. */
export function assertNoteSize(
  file: string,
  content: string,
  previous?: string,
): void {
  const problem = noteTooLong(file, content, previous);
  if (problem !== undefined) throw new Error("refusing to write: " + problem);
}
