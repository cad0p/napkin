import { describe, expect, test } from "vitest";
import {
  appendText,
  applyOps,
  checkNotePath,
  countOccurrences,
  parseOpsFile,
  renderFrontmatter,
} from "./ops.js";

/**
 * The pure half of `napkin land`: the ops model and its replay semantics
 * (#175). No repository, no clock: every rule the deterministic replay
 * promises is pinned here.
 */

const templates = new Map([
  ["Templates/Debugging.md", "# {{title}}\n\n## Log\n"],
  ["Templates/Daily Note.md", "# {{date}}\n\n- morning\n"],
]);

function options(overrides: Record<string, unknown> = {}) {
  return {
    formatDaily: () => "daily/2026-12-05.md",
    today: new Date(2026, 11, 5),
    templateFolder: "Templates",
    templates,
    dailyTemplate: templates.get("Templates/Daily Note.md"),
    ...overrides,
  };
}

describe("checkNotePath", () => {
  test("accepts a vault-relative markdown path", () => {
    expect(checkNotePath("notes/a.md")).toBeUndefined();
  });

  test("refuses absolute, climbing, .git and non-markdown paths", () => {
    expect(checkNotePath("/etc/passwd.md")).toMatch(/absolute/);
    expect(checkNotePath("../outside.md")).toMatch(/climbs out/);
    expect(checkNotePath("notes/../../x.md")).toMatch(/climbs out/);
    expect(checkNotePath(".git/config.md")).toMatch(/inside .git/);
    expect(checkNotePath("notes/image.png")).toMatch(/not a markdown note/);
    expect(checkNotePath("")).toMatch(/empty/);
  });
});

describe("parseOpsFile", () => {
  test("parses every op kind", () => {
    const parsed = parseOpsFile(
      JSON.stringify({
        version: 1,
        summary: "s",
        ops: [
          { op: "create", path: "a.md", template: "Debugging", body: "# a" },
          { op: "append", path: "a.md", heading: "Log", text: "- x" },
          { op: "replace", path: "a.md", old: "x", new: "y" },
          { op: "daily", namespace: "work", text: "- d", date: "2026-01-02" },
        ],
      }),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.file?.ops).toHaveLength(4);
  });

  test("reports every error rather than throwing", () => {
    const parsed = parseOpsFile(
      JSON.stringify({
        version: 2,
        ops: [
          { op: "append", path: "/abs.md", text: "" },
          {
            op: "daily",
            namespace: "../escape",
            text: "- x",
            date: "05-12-2026",
          },
          { op: "nope" },
        ],
      }),
    );
    expect(parsed.file).toBeUndefined();
    const all = parsed.errors.join("\n");
    expect(all).toContain("version must be 1");
    expect(all).toContain("is absolute");
    expect(all).toContain("text is empty");
    expect(all).toContain("is not a label");
    expect(all).toContain("is not a real YYYY-MM-DD date");
    expect(all).toContain("op must be one of");
  });

  test("an unknown field is a closed-schema error, not a silent default", () => {
    const parsed = parseOpsFile(
      JSON.stringify({
        version: 1,
        ops: [{ op: "append", path: "a.md", headingg: "Log", text: "- x" }],
      }),
    );
    expect(parsed.errors.join("\n")).toContain('unknown field "headingg"');
  });

  test("rejects a non-object and invalid JSON", () => {
    expect(parseOpsFile("[]").errors[0]).toMatch(/JSON object/);
    expect(parseOpsFile("{").errors[0]).toMatch(/not JSON/);
  });

  test("a summary or a frontmatter key with a control character is refused", () => {
    const summary = parseOpsFile(
      JSON.stringify({
        version: 1,
        summary: "x\u001eDistill-Through: forged",
        ops: [],
      }),
    );
    expect(summary.errors.join("\n")).toContain("control character");
    const unicodeLine = parseOpsFile(
      JSON.stringify({
        version: 1,
        summary: "x\u2028Distill-Through: forged",
        ops: [],
      }),
    );
    expect(unicodeLine.errors.join("\n")).toContain("control character");
    const key = parseOpsFile(
      JSON.stringify({
        version: 1,
        ops: [
          {
            op: "create",
            path: "notes/x.md",
            body: "# x",
            frontmatter: { "bad: key": "x", "bad\nkey": "y" },
          },
        ],
      }),
    );
    expect(key.errors.join("\n")).toContain("is not a plain key");
  });
});

describe("appendText", () => {
  const note = "# A\n\n## Log\n\n- one\n\n## Next\n\n- two\n";

  test("appends at the end of a heading's section", () => {
    const result = appendText(note, "- two-ish", "Log");
    // the section ends after its last line; a blank line separates the block
    expect(result.content).toBe(
      "# A\n\n## Log\n\n- one\n\n- two-ish\n\n## Next\n\n- two\n",
    );
  });

  test("appends at the end of the document without a heading", () => {
    expect(appendText("# A\n", "- x").content).toBe("# A\n\n- x\n");
  });

  test("an empty note starts with the text, no blank separator", () => {
    expect(appendText("", "- x").content).toBe("- x\n");
    expect(appendText("\n", "- x").content).toBe("- x\n");
  });

  test("is idempotent by content, at the end and in a section", () => {
    expect(appendText(note, "- two", "Next").alreadyPresent).toBe(true);
    expect(appendText(note, "- two").alreadyPresent).toBe(true);
    expect(appendText(note, "- two", "Log").alreadyPresent).not.toBe(true);
    expect(appendText(note, "- one\n- two", "Log").alreadyPresent).not.toBe(
      true,
    );
  });

  test("a missing or ambiguous heading is reported with the headings it saw", () => {
    const missing = appendText(note, "- x", "Nope");
    expect(missing.reason).toBe("heading-missing");
    expect(missing.headings).toEqual(["# A", "## Log", "## Next"]);
    const twice = appendText("## Log\n- a\n## Log\n- b\n", "- x", "Log");
    expect(twice.reason).toBe("heading-missing");
  });
});

describe("applyOps", () => {
  test("create renders frontmatter, template and body", () => {
    const result = applyOps(
      new Map(),
      [
        {
          op: "create",
          path: "notes/new.md",
          template: "Debugging",
          frontmatter: { tags: ["x"], date: "2026-12-05" },
          body: "# New\n\nBody.",
        },
      ],
      options(),
    );
    expect(result.conflicts).toEqual([]);
    // {{title}} is the note's basename, {{date}} the run's local date: the
    // template seeds a real note, it is not pasted raw.
    expect(result.files.get("notes/new.md")).toBe(
      '---\ntags: ["x"]\ndate: "2026-12-05"\n---\n\n# new\n\n## Log\n\n# New\n\nBody.\n',
    );
    expect(result.applied[0]?.outcome).toBe("created");
  });

  test("create on an existing path degrades to an append", () => {
    const base = new Map([["notes/a.md", "# A\n"]]);
    const result = applyOps(
      base,
      [{ op: "create", path: "notes/a.md", body: "- appended" }],
      options(),
    );
    expect(result.applied[0]?.outcome).toBe("degraded:append");
    expect(result.files.get("notes/a.md")).toBe("# A\n\n- appended\n");
  });

  test("a missing template is a conflict, not a guess", () => {
    const result = applyOps(
      new Map(),
      [{ op: "create", path: "notes/a.md", template: "Nope" }],
      options(),
    );
    expect(result.conflicts[0]).toMatchObject({
      kind: "ops",
      path: "notes/a.md",
      reason: "template-missing",
    });
    expect(result.conflicts[0]?.detail).toContain("Templates/Debugging.md");
  });

  test("a replace keeps every dollar sign of the new text", () => {
    const text = "5$$ and $& and $1 and $` and $' end";
    const result = applyOps(
      new Map([["notes/a.md", "before OLD after\n"]]),
      [{ op: "replace", path: "notes/a.md", old: "OLD", new: text }],
      options(),
    );
    expect(result.applied[0]?.outcome).toBe("replaced");
    expect(result.files.get("notes/a.md")).toBe(`before ${text} after\n`);
  });

  test("a created note's title keeps its dollar signs", () => {
    const result = applyOps(
      new Map(),
      [{ op: "create", path: "notes/5$$ and $&.md", template: "Debugging" }],
      options(),
    );
    expect(result.files.get("notes/5$$ and $&.md")).toBe(
      "# 5$$ and $&\n\n## Log\n",
    );
  });

  test("append replays on a moved file and is idempotent", () => {
    const base = new Map([["notes/a.md", "# A\n\n## Log\n- one\n"]]);
    const first = applyOps(
      base,
      [{ op: "append", path: "notes/a.md", heading: "Log", text: "- two" }],
      options(),
    );
    expect(first.applied[0]?.outcome).toBe("appended");
    const replay = applyOps(
      first.files,
      [{ op: "append", path: "notes/a.md", heading: "Log", text: "- two" }],
      options(),
    );
    expect(replay.applied[0]?.outcome).toBe("already-present");
    expect(replay.files.get("notes/a.md")).toBe(first.files.get("notes/a.md"));
  });

  test("append to a missing path is a conflict", () => {
    const result = applyOps(
      new Map(),
      [{ op: "append", path: "notes/missing.md", text: "- x" }],
      options(),
    );
    expect(result.conflicts[0]?.reason).toBe("path-missing");
    expect(result.conflicts[0]?.detail).toContain("use create");
  });

  test("a template's frontmatter is kept once, and the op wins on a key", () => {
    const templates = new Map([
      [
        "Templates/Decision.md",
        '---\ntitle: "{{title}}"\nstatus: open\n---\n\n# {{title}}\n',
      ],
    ]);
    const result = applyOps(
      new Map(),
      [
        {
          op: "create",
          path: "notes/dec.md",
          template: "Decision",
          frontmatter: { status: "settled", date: "2026-12-05" },
        },
      ],
      { ...options(), templates },
    );
    expect(result.files.get("notes/dec.md")).toBe(
      '---\ntitle: "dec"\nstatus: "settled"\ndate: "2026-12-05"\n---\n\n# dec\n',
    );
  });

  test("a block value with a blank line is dropped whole", () => {
    const templates = new Map([
      [
        "Templates/Block.md",
        "---\nnotes: |\n  first\n\n  second\nkeep: yes\n---\n\n# {{title}}\n",
      ],
    ]);
    const result = applyOps(
      new Map(),
      [
        {
          op: "create",
          path: "notes/block.md",
          template: "Block",
          frontmatter: { notes: "new" },
        },
      ],
      { ...options(), templates },
    );
    const created = result.files.get("notes/block.md") ?? "";
    expect(created).toContain("keep: yes");
    expect(created).toContain('notes: "new"');
    expect(created).not.toContain("second");
  });

  test("a replace replays only on an untouched note", () => {
    const replay = applyOps(
      new Map([["notes/a.md", "status: closed\n"]]),
      [
        {
          op: "replace",
          path: "notes/a.md",
          old: "status: open",
          new: "status: closed",
        },
      ],
      options(),
    );
    expect(replay.applied[0]?.outcome).toBe("already-present");
    // an earlier op put the replacement text there: not proof it is done
    const shadowed = applyOps(
      new Map([["notes/a.md", "# A\n"]]),
      [
        { op: "append", path: "notes/a.md", text: "- status: closed" },
        {
          op: "replace",
          path: "notes/a.md",
          old: "status: open",
          new: "status: closed",
        },
      ],
      options(),
    );
    expect(shadowed.conflicts[0]?.reason).toBe("anchor-missing");
  });

  test("a non-existent date and a config-directory namespace are refused", () => {
    const dated = parseOpsFile(
      JSON.stringify({
        version: 1,
        ops: [
          { op: "daily", namespace: "work", text: "- x", date: "2026-02-30" },
        ],
      }),
    );
    expect(dated.errors.join("\n")).toContain("is not a real YYYY-MM-DD date");
    const namespace = parseOpsFile(
      JSON.stringify({
        version: 1,
        ops: [{ op: "daily", namespace: ".napkin", text: "- x" }],
      }),
    );
    expect(namespace.errors.join("\n")).toContain(
      "inside the vault's .napkin config",
    );
  });

  test("replace is exact-once", () => {
    const base = new Map([["notes/a.md", "status: open\nstatus: open\n"]]);
    const one = applyOps(
      new Map([["notes/a.md", "status: open\n"]]),
      [{ op: "replace", path: "notes/a.md", old: "open", new: "closed" }],
      options(),
    );
    expect(one.files.get("notes/a.md")).toBe("status: closed\n");
    const ambiguous = applyOps(
      base,
      [{ op: "replace", path: "notes/a.md", old: "open", new: "closed" }],
      options(),
    );
    expect(ambiguous.conflicts[0]?.reason).toBe("anchor-ambiguous");
    expect(ambiguous.conflicts[0]?.detail).toContain("occurs 2 times");
    const missing = applyOps(
      base,
      [{ op: "replace", path: "notes/a.md", old: "gone", new: "x" }],
      options(),
    );
    // a retry after a lost push reply: the replacement already happened
    const replayed = applyOps(
      new Map([["notes/a.md", "status: closed\n"]]),
      [
        {
          op: "replace",
          path: "notes/a.md",
          old: "status: open",
          new: "status: closed",
        },
      ],
      options(),
    );
    expect(replayed.applied[0]?.outcome).toBe("already-present");
    expect(replayed.conflicts).toEqual([]);
    expect(missing.conflicts[0]?.reason).toBe("anchor-missing");
  });

  test("ops apply in array order, and a conflict stops the replay", () => {
    const base = new Map([["notes/a.md", "# A\n"]]);
    const result = applyOps(
      base,
      [
        { op: "append", path: "notes/a.md", text: "- one" },
        {
          op: "replace",
          path: "notes/a.md",
          old: "- one",
          new: "- one, renamed",
        },
        { op: "replace", path: "notes/a.md", old: "gone", new: "x" },
        { op: "append", path: "notes/a.md", text: "- never" },
      ],
      options(),
    );
    expect(result.files.get("notes/a.md")).toContain("- one, renamed");
    expect(result.files.get("notes/a.md")).not.toContain("- never");
    expect(result.conflicts).toHaveLength(1);
  });

  test("daily uses the configured folder and date, created from the template", () => {
    const result = applyOps(
      new Map(),
      [{ op: "daily", namespace: "work", text: "- shipped" }],
      options(),
    );
    expect(result.files.get("work/daily/2026-12-05.md")).toBe(
      "# 2026-12-05\n\n- morning\n\n- shipped\n",
    );
    expect(result.applied[0]?.outcome).toBe("created");
    const dated = applyOps(
      new Map(),
      [{ op: "daily", namespace: "work", text: "- x", date: "2026-01-02" }],
      options({
        formatDaily: (date: Date) =>
          `daily/${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}.md`,
      }),
    );
    expect(dated.files.has("work/daily/2026-01-02.md")).toBe(true);
  });

  test("daily creates a missing note without a template, as dailyEnsure does", () => {
    const noTemplate = options({ dailyTemplate: undefined });
    const result = applyOps(
      new Map(),
      [{ op: "daily", namespace: "work", text: "- d" }],
      noTemplate,
    );
    expect(result.conflicts).toEqual([]);
    expect(result.files.get("work/daily/2026-12-05.md")).toBe("- d\n");
    expect(result.applied[0]?.outcome).toBe("created");
    // a retried op finds the text already on the note: it is not doubled
    const replay = applyOps(
      result.files,
      [{ op: "daily", namespace: "work", text: "- d" }],
      noTemplate,
    );
    expect(replay.applied[0]?.outcome).toBe("already-present");
    expect(replay.files.get("work/daily/2026-12-05.md")).toBe("- d\n");
  });

  test("daily appends to an existing note without the template", () => {
    const result = applyOps(
      new Map([["work/daily/2026-12-05.md", "# Day\n"]]),
      [{ op: "daily", namespace: "work", text: "- x" }],
      options(),
    );
    expect(result.files.get("work/daily/2026-12-05.md")).toBe("# Day\n\n- x\n");
  });
});

describe("helpers", () => {
  test("renderFrontmatter is a YAML mapping", () => {
    expect(renderFrontmatter({ tags: ["a"], n: 1 })).toBe(
      '---\ntags: ["a"]\nn: 1\n---',
    );
  });

  test("countOccurrences never overlaps", () => {
    expect(countOccurrences("aaaa", "aa")).toBe(2);
    expect(countOccurrences("abc", "")).toBe(0);
  });
});
