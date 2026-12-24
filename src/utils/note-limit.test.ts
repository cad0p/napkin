import { describe, expect, test } from "vitest";
import { applyOps, type LandOp } from "../land/ops.js";
import { noteSize, noteTooLong } from "./note-limit.js";

const note = (chars: number, limit = 10) =>
  `---\nmax_chars: ${limit}\n---\n${"x".repeat(chars)}\n`;

describe("a note's own size limit", () => {
  test("counts the text without its frontmatter; NAPKIN.md in the root has 1,200 by itself", () => {
    expect(noteSize("a.md", note(10))).toEqual({
      text: "x".repeat(10),
      length: 10,
      limit: 10,
    });
    expect(noteTooLong("NAPKIN.md", "x".repeat(1201))).toMatch(/by 1,/);
    expect(noteTooLong("NAPKIN.md", "x".repeat(1200))).toBeUndefined();
    expect(noteTooLong("a/NAPKIN.md", "x".repeat(1201))).toBeUndefined();
    expect(noteTooLong("a.md", "x".repeat(9000))).toBeUndefined();
  });

  test("a note that is over today may get shorter in steps, never longer", () => {
    expect(noteTooLong("a.md", note(15), note(20))).toBeUndefined();
    expect(noteTooLong("a.md", note(20), note(20))).toBeUndefined();
    expect(noteTooLong("a.md", note(21), note(20))).toBeDefined();
    expect(noteTooLong("a.md", note(12), note(10))).toBeDefined();
  });

  test("land refuses it, and lets ops pass the limit on the way", () => {
    const land = (ops: LandOp[]) =>
      applyOps(new Map([["a.md", note(9)]]), ops, {
        formatDaily: () => "",
        today: new Date(0),
        templateFolder: "Templates",
        templates: new Map(),
      });
    const append: LandOp = { op: "append", path: "a.md", text: "- new" };
    expect(land([append]).conflicts).toMatchObject([
      { kind: "ops", path: "a.md", opIndex: 0, reason: "too-long" },
    ]);
    const cut: LandOp = {
      op: "replace",
      path: "a.md",
      old: "xxxxxxxxx",
      new: "",
    };
    expect(land([append, cut]).conflicts).toEqual([]);
  });
});
