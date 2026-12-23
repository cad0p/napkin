import { describe, expect, test } from "vitest";
import { assertValidNote, formatIssue, validateNote } from "./note-validate.js";

const fm = (body: string) => "---\n" + body + "\n---\n# A note\n";

describe("validateNote - YAML", () => {
  test("a valid vault note passes", () => {
    const note = fm(
      [
        'date: "2026-12-23"',
        "tags: [plan, pc-host, release]",
        'status: "open, lane sign-native"',
        "related:",
        '  - "[[personal/github/pc-host/plans/2026-12-23-plan]]"',
        '  - "[[reflections/2026-09-12-handwritten-yaml]]"',
      ].join("\n"),
    );
    const r = validateNote(note);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });

  test("an unknown escape inside a double-quoted scalar is refused at its line", () => {
    const note = fm(
      [
        'date: "2026-12-23"',
        'threat-model: "authenticates ' +
          String.fromCharCode(92) +
          String.fromCharCode(96) +
          "manifest.json" +
          String.fromCharCode(92) +
          String.fromCharCode(96) +
          ' with the release key"',
      ].join("\n"),
    );
    const r = validateNote(note);
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe("yaml");
    expect(r.errors[0].line).toBe(3);
    expect(r.errors[0].hint).toContain("single-quote");
  });

  test("an unquoted value carrying a colon-space is refused", () => {
    const r = validateNote(fm("threat-model: n/a: measurements only"));
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe("yaml");
  });

  test("a duplicated mapping key is refused", () => {
    const r = validateNote(fm('date: "2026-12-23"\ndate: "2026-12-24"'));
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe("yaml");
  });

  test("an unclosed fence is refused", () => {
    const r = validateNote(
      '---\ndate: "2026-12-23"\n# body starts, no fence\n',
    );
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe("fence");
  });

  test("content without frontmatter is valid", () => {
    expect(validateNote("# just markdown\n").ok).toBe(true);
  });
});

describe("validateNote - tags", () => {
  test("a tag with a space is refused", () => {
    const r = validateNote(fm('tags: ["two words", ok]'));
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe("tag");
    expect(r.errors[0].message).toContain("space");
  });

  test("a dot in a tag is refused (Obsidian allows letters, digits, _ - /)", () => {
    const r = validateNote(fm("tags: [v0.2, release]"));
    expect(r.ok).toBe(false);
    expect(r.errors[0].hint).toContain("obsidian.md/help/tags");
  });

  test("nested tags and numbers stay valid", () => {
    const r = validateNote(fm("tags: [pc-status/6, 188, issue-105]"));
    expect(r.ok).toBe(true);
  });

  test("an all-numeric tag is a warning, never a refusal", () => {
    const r = validateNote(fm("tags: [188, plan]"));
    expect(r.ok).toBe(true);
    expect(r.warnings.length).toBe(1);
    expect(r.warnings[0].severity).toBe("warning");
  });

  test("a tag YAML reads as a Date is refused", () => {
    const r = validateNote(fm("tags: [2026-12-21, plan]"));
    expect(r.ok).toBe(false);
    expect(r.errors[0].message).toContain("not text");
  });
});

describe("validateNote - references", () => {
  test("a quoted wikilink followed by prose is refused with the fix", () => {
    // In a block item YAML itself refuses it first (two nodes on one line);
    // the hint still names the wikilink fix.
    const r = validateNote(
      fm('related:\n  - "[[personal/x]]" - the explainer that broke the note'),
    );
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe("yaml");
    expect(r.errors[0].hint).toContain("|the explainer");
    // Inside one quoted scalar the YAML parses and the reference rule fires.
    const r2 = validateNote(
      fm('status: "implemented [[personal/x]] for the gate"'),
    );
    expect(r2.ok).toBe(false);
    expect(r2.errors[0].code).toBe("reference");
    expect(r2.errors[0].hint).toContain("|the explainer");
  });

  test("two links in one value are refused", () => {
    const r = validateNote(fm("related: [[a]], [[b]]"));
    expect(r.ok).toBe(false);
    expect(r.errors[0].code).toBe("yaml");
    const r2 = validateNote(fm('status: "opens [[a]], [[b]] as one value"'));
    expect(r2.ok).toBe(false);
    expect(r2.errors[0].code).toBe("reference");
    expect(r2.errors[0].message).toContain("2 wikilinks");
  });

  test("unbalanced brackets are refused", () => {
    const r = validateNote(fm('related:\n  - "[[a"'));
    expect(r.ok).toBe(false);
    expect(r.errors[0].message).toContain("unbalanced");
  });

  test("an empty target and an empty alias are refused", () => {
    expect(validateNote(fm('related:\n  - "[[]]"')).ok).toBe(false);
    expect(validateNote(fm('related:\n  - "[[a|]]"')).ok).toBe(false);
  });

  test("heading anchors and aliases stay valid", () => {
    const r = validateNote(
      fm(
        'related:\n  - "[[a#a heading]]"\n  - "[[b|the alias]]"\n  - "![[c]]"',
      ),
    );
    expect(r.ok).toBe(true);
  });
});

describe("assertValidNote - the write boundary", () => {
  test("names the file, the line, the column and the fix", () => {
    const bad = fm('related:\n  - "[[a]]" - prose');
    expect(() => assertValidNote("note.md", bad)).toThrow(/note\.md:3:\d+/);
    expect(() => assertValidNote("note.md", bad)).toThrow(/refusing to write/);
  });

  test("formatIssue renders one line", () => {
    const r = validateNote(fm("tags: [two words]"));
    const line = formatIssue("note.md", r.errors[0]);
    expect(line).toMatch(/^note\.md:2:\d+: error: /);
  });
});
