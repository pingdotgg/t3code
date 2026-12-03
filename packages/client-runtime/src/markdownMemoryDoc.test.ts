import { describe, expect, it } from "vite-plus/test";

import {
  hasExternalMemoryConflict,
  insertMarkdownMemoryBlock,
  markdownMemoryByteLength,
  moveMarkdownMemoryBlock,
  parseMarkdownMemoryDoc,
  parseMarkdownMemoryInline,
  parseMarkdownMemoryListItems,
  parseMarkdownMemoryTable,
  removeMarkdownMemoryBlock,
  serializeMarkdownMemoryDoc,
  toggleMarkdownChecklistLine,
  updateMarkdownMemoryBlock,
} from "./markdownMemoryDoc.ts";

const roundTrip = (source: string) => {
  const doc = parseMarkdownMemoryDoc(source);
  expect(serializeMarkdownMemoryDoc(doc)).toBe(source);
  return doc;
};

describe("round-trip byte-identical invariant", () => {
  it.each([
    ["empty", ""],
    ["whitespace only", "   \r\n\t\n"],
    ["utf8 bom + crlf", "\uFEFF# Title\r\n\r\nBody\r\n"],
    ["mixed endings", "# Head\n\ntext\r\nmore\n"],
    ["front matter", "---\ntitle: Notes\n---\n\n# Body\n"],
    ["table", "| a | b |\n| :- | -: |\n| ș | ț |\n\ndone\n"],
    ["nested lists", "- one\n  - two\n    - [ ] task\n  - three\n1. ordered\n2. next\n"],
    ["checklist", "- [x] done\n- [ ] todo\n"],
    ["fenced backticks", "```ts\nconst a = 1;\n```\n\nafter\n"],
    ["fenced tildes", "~~~\ncode\n~~~\n"],
    ["html block", "<details><summary>Hi</summary></details>\n\nafter\n"],
    ["html comment", "<!-- keep -->\n\ntext\n"],
    ["blockquote", "> quoted\n> more\n\nafter\n"],
    ["hr", "above\n\n---\n\nbelow\n"],
    ["unicode", "# Ăâîșț\n\n日本語のテキスト\n\nemoji 🚀🎉\n"],
    ["duplicate blocks", "same\n\nsame\n\nsame\n"],
    ["no trailing newline", "# end"],
    ["leading blank lines", "\n\n\ntext\n"],
  ])("serialize(parse(s)) === s for %s", (_name, source) => {
    roundTrip(source);
  });

  it("treats a leading --- without a closing fence as a horizontal rule", () => {
    const source = "---\n\n# Title\n\nbody\n";
    const doc = roundTrip(source);
    expect(doc.blocks[0]!.kind).toBe("hr");
    expect(doc.blocks[1]!.kind).toBe("heading");
    expect(serializeMarkdownMemoryDoc(doc)).toBe(source);
  });

  it("still parses real front matter with a closing fence", () => {
    const doc = roundTrip("---\nkey: val\n---\n\nbody\n");
    expect(doc.blocks[0]!.kind).toBe("frontmatter");
  });

  it("parses headings with levels", () => {
    const doc = roundTrip("# one\n\n## two\n");
    expect(doc.blocks[0]!.kind).toBe("heading");
    expect(doc.blocks[0]!.level).toBe(1);
    expect(doc.blocks[1]!.level).toBe(2);
  });

  it("detects crlf as dominant line ending", () => {
    const doc = roundTrip("# a\r\n\r\nb\r\n");
    expect(doc.lineEnding).toBe("\r\n");
  });
});

describe("block edits", () => {
  it("editing one block preserves untouched blocks byte-for-byte", () => {
    const source = "---\r\nkey: val\r\n---\r\n\r\n# Title\r\n\r\n| a |\r\n| - |\r\n| 1 |\r\n";
    const doc = parseMarkdownMemoryDoc(source);
    const heading = doc.blocks.find((block) => block.kind === "heading")!;
    const next = updateMarkdownMemoryBlock(doc, heading.id, "# Renamed");
    const out = serializeMarkdownMemoryDoc(next);
    expect(out).toBe("---\r\nkey: val\r\n---\r\n\r\n# Renamed\r\n\r\n| a |\r\n| - |\r\n| 1 |\r\n");
    // untouched blocks byte identical
    expect(next.blocks[0]!.raw).toBe(doc.blocks[0]!.raw);
    expect(next.blocks[2]!.raw).toBe(doc.blocks[2]!.raw);
    expect(next.blocks[2]!.gap).toBe(doc.blocks[2]!.gap);
  });

  it("update normalizes mixed endings inside the edited block to crlf", () => {
    const doc = parseMarkdownMemoryDoc("# a\r\n\r\nlong para\r\n");
    const para = doc.blocks[1]!;
    const next = updateMarkdownMemoryBlock(doc, para.id, "one\ntwo\n");
    expect(serializeMarkdownMemoryDoc(next)).toBe("# a\r\n\r\none\r\ntwo\r\n");
  });

  it("inserts a block after a given block with separation", () => {
    const doc = parseMarkdownMemoryDoc("# a\n\ntext\n");
    const next = insertMarkdownMemoryBlock(doc, "inserted\n", doc.blocks[0]!.id);
    const out = serializeMarkdownMemoryDoc(next);
    expect(out).toContain("inserted");
    expect(next.blocks.length).toBe(3);
  });

  it("inserts at the start when afterId is omitted", () => {
    const doc = parseMarkdownMemoryDoc("# a\ntext\n");
    const next = insertMarkdownMemoryBlock(doc, "new\n");
    expect(next.blocks[0]!.raw).toBe("new\n");
    expect(serializeMarkdownMemoryDoc(next)).toContain("# a");
  });

  it("removes a block", () => {
    const doc = parseMarkdownMemoryDoc("# a\n\nmiddle\n\nend\n");
    const next = removeMarkdownMemoryBlock(doc, doc.blocks[1]!.id);
    const out = serializeMarkdownMemoryDoc(next);
    expect(out).not.toContain("middle");
    expect(out).toContain("end");
  });

  it("moves a block down and up", () => {
    const doc = parseMarkdownMemoryDoc("# a\n\nfirst\n\nsecond\n");
    const moved = moveMarkdownMemoryBlock(doc, doc.blocks[1]!.id, "down");
    expect(moved.blocks[1]!.raw).toBe("second\n");
    expect(moved.blocks[2]!.raw).toBe("first\n");
    const back = moveMarkdownMemoryBlock(moved, moved.blocks[2]!.id, "up");
    expect(back.blocks[1]!.raw).toBe("first\n");
    // no-op at edges
    expect(moveMarkdownMemoryBlock(doc, doc.blocks[0]!.id, "up")).toBe(doc);
  });

  it("toggles a checklist line preserving line endings", () => {
    const raw = "- [ ] todo\r\n- [x] done\r\n";
    const on = toggleMarkdownChecklistLine(raw, 0);
    expect(on).toBe("- [x] todo\r\n- [x] done\r\n");
    const off = toggleMarkdownChecklistLine(on, 1);
    expect(off).toBe("- [x] todo\r\n- [ ] done\r\n");
    // non-checklist line unchanged
    expect(toggleMarkdownChecklistLine("plain\n", 0)).toBe("plain\n");
  });
});

describe("markdownMemoryByteLength", () => {
  it("counts utf-8 bytes accurately", () => {
    expect(markdownMemoryByteLength("abc")).toBe(3);
    expect(markdownMemoryByteLength("ă")).toBe(2);
    expect(markdownMemoryByteLength("🚀")).toBe(4);
    expect(markdownMemoryByteLength("")).toBe(0);
  });
});

describe("hasExternalMemoryConflict", () => {
  it("true only when draft and server both diverged from baseline and each other", () => {
    expect(
      hasExternalMemoryConflict({
        baselineMemory: "a",
        draftMemory: "b",
        latestServerMemory: "c",
      }),
    ).toBe(true);
    expect(
      hasExternalMemoryConflict({
        baselineMemory: "a",
        draftMemory: "a",
        latestServerMemory: "c",
      }),
    ).toBe(false);
    expect(
      hasExternalMemoryConflict({
        baselineMemory: "a",
        draftMemory: "b",
        latestServerMemory: "a",
      }),
    ).toBe(false);
    expect(
      hasExternalMemoryConflict({
        baselineMemory: "a",
        draftMemory: "b",
        latestServerMemory: "b",
      }),
    ).toBe(false);
    expect(
      hasExternalMemoryConflict({
        baselineMemory: "a",
        draftMemory: "b",
        latestServerMemory: undefined,
      }),
    ).toBe(false);
  });
});

describe("parseMarkdownMemoryInline", () => {
  it("parses inline formatting safely", () => {
    const spans = parseMarkdownMemoryInline(
      "plain **bold** *it* `code` ~~strike~~ [link](https://x.dev)",
    );
    expect(spans.map((span) => span.type)).toEqual([
      "text",
      "bold",
      "text",
      "italic",
      "text",
      "code",
      "text",
      "strike",
      "text",
      "link",
    ]);
    const link = spans.find((span) => span.type === "link")!;
    expect(link).toMatchObject({ text: "link", url: "https://x.dev" });
  });

  it("renders images as placeholders without urls", () => {
    const spans = parseMarkdownMemoryInline("look ![diagram](https://evil.example/x.png) end");
    const image = spans.find((span) => span.type === "imagePlaceholder")!;
    expect(image).toMatchObject({ alt: "diagram" });
    expect(JSON.stringify(spans)).not.toContain("evil.example");
  });

  it("drops unsafe link protocols", () => {
    const spans = parseMarkdownMemoryInline("[x](javascript:alert(1))");
    expect(spans.every((span) => span.type !== "link")).toBe(true);
  });
});

describe("parseMarkdownMemoryTable", () => {
  it("parses headers and rows", () => {
    const table = parseMarkdownMemoryTable("| a | b |\n| :- | -: |\n| 1 | 2 |\n| ș | ț |\n");
    expect(table).not.toBeNull();
    expect(table!.headers).toEqual(["a", "b"]);
    expect(table!.rows).toEqual([
      ["1", "2"],
      ["ș", "ț"],
    ]);
    expect(parseMarkdownMemoryTable("not a table\n")).toBeNull();
  });
});

describe("parseMarkdownMemoryListItems", () => {
  it("parses bullets, ordered, and task items", () => {
    const items = parseMarkdownMemoryListItems("- one\n  - [ ] task\n1. ordered\n- [x] done\n");
    expect(items.length).toBe(4);
    expect(items[1]).toMatchObject({ lineIndex: 1, checked: false, indent: 2 });
    expect(items[3]).toMatchObject({ checked: true });
    expect(items[2]!.marker).toBe("1.");
  });
});
