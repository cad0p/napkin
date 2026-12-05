/**
 * True when a value cannot stay on one line: a C0 control, DEL, or a
 * Unicode line/paragraph separator.
 *
 * These values become git commit trailers: a newline forges a trailer line,
 * \x1e/\x1f forge a log record, and U+2028/U+2029 are line terminators to
 * a JavaScript `^...$` with the m flag (the trailer parser). One definition
 * guards every writer and reader (the ops file, the CLI flags, the state and
 * previousDistill).
 */
export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
    if (code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}
