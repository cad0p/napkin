/**
 * True when a value holds a C0 control character or DEL.
 *
 * These values become git commit trailers and the log's record framing:
 * a newline forges a trailer line, and \x1e/\x1f are the separators a
 * reader would split a log stream on. One definition guards every writer
 * and reader (the ops file, the CLI flags and the state file).
 */
export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
