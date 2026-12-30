import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyListContinuationOnNewlineInsert,
  resolveNitroListContinuation,
} from "./listContinuation.ts";

describe("applyListContinuationOnNewlineInsert", () => {
  it("continues bulleted lists and preserves indentation", () => {
    expect(applyListContinuationOnNewlineInsert("- foo", "- foo\n", 6, 6)).toEqual({
      text: "- foo\n- ",
      selection: { start: 8, end: 8 },
    });
    expect(applyListContinuationOnNewlineInsert("  * foo", "  * foo\n", 8, 8)).toEqual({
      text: "  * foo\n  * ",
      selection: { start: 12, end: 12 },
    });
    expect(applyListContinuationOnNewlineInsert("+ foo", "+ foo\n", 6, 6)).toEqual({
      text: "+ foo\n+ ",
      selection: { start: 8, end: 8 },
    });
  });

  it("continues checked tasks unchecked", () => {
    expect(applyListContinuationOnNewlineInsert("- [x] done", "- [x] done\n", 11, 11)).toEqual({
      text: "- [x] done\n- [ ] ",
      selection: { start: 17, end: 17 },
    });
  });

  it("splits mid-item numbered lists and renumbers following items", () => {
    const prev = "1. hello world\n2. next";
    const insertPos = 8; // between "hello" and " world"
    const next = prev.slice(0, insertPos) + "\n" + prev.slice(insertPos);
    expect(applyListContinuationOnNewlineInsert(prev, next, insertPos + 1, insertPos + 1)).toEqual({
      text: "1. hello\n2.  world\n3. next",
      selection: { start: 12, end: 12 },
    });
  });

  it("exits an empty top-level list item cleanly without keeping the extra newline", () => {
    expect(applyListContinuationOnNewlineInsert("- ", "- \n", 3, 3)).toEqual({
      text: "",
      selection: { start: 0, end: 0 },
    });
    expect(applyListContinuationOnNewlineInsert("1. foo\n2. ", "1. foo\n2. \n", 11, 11)).toEqual({
      text: "1. foo\n",
      selection: { start: 7, end: 7 },
    });
    expect(applyListContinuationOnNewlineInsert("- [ ] ", "- [ ] \n", 7, 7)).toEqual({
      text: "",
      selection: { start: 0, end: 0 },
    });
  });

  it("lifts an empty nested item one level before exiting", () => {
    const step1 = applyListContinuationOnNewlineInsert(
      "1. parent\n   1. child\n      1. ",
      "1. parent\n   1. child\n      1. \n",
      32,
      32,
    );
    expect(step1).toEqual({
      text: "1. parent\n   1. child\n   2. ",
      selection: { start: 28, end: 28 },
    });
  });

  it("tracks UTF-16 offsets accurately with emoji before the caret", () => {
    const prev = "- 🚀 ship";
    expect(
      applyListContinuationOnNewlineInsert(prev, `${prev}\n`, prev.length + 1, prev.length + 1),
    ).toEqual({
      text: "- 🚀 ship\n- ",
      selection: { start: prev.length + 3, end: prev.length + 3 },
    });
  });

  it("preserves inline file mentions after a renumbered item", () => {
    const prev = "1. first\n2. check @src/app.ts";
    const insertPos = 8;
    const next = prev.slice(0, insertPos) + "\n" + prev.slice(insertPos);
    expect(applyListContinuationOnNewlineInsert(prev, next, insertPos + 1, insertPos + 1)).toEqual({
      text: "1. first\n2. \n3. check @src/app.ts",
      selection: { start: 12, end: 12 },
    });
  });

  it("skips continuation inside closed/unclosed fenced code blocks and inline code", () => {
    const unclosedFence = "```md\n- item";
    expect(
      applyListContinuationOnNewlineInsert(
        unclosedFence,
        `${unclosedFence}\n`,
        unclosedFence.length + 1,
        unclosedFence.length + 1,
      ),
    ).toBeNull();

    const closedFence = "```\n- item\n```";
    const fencePos = 10;
    expect(
      applyListContinuationOnNewlineInsert(
        closedFence,
        closedFence.slice(0, fencePos) + "\n" + closedFence.slice(fencePos),
        fencePos + 1,
        fencePos + 1,
      ),
    ).toBeNull();

    const inlineCode = "- `code`";
    // Caret inside backticks between "co" and "de"
    const inlinePos = 5;
    expect(
      applyListContinuationOnNewlineInsert(
        inlineCode,
        inlineCode.slice(0, inlinePos) + "\n" + inlineCode.slice(inlinePos),
        inlinePos + 1,
        inlinePos + 1,
      ),
    ).toBeNull();
  });

  it("continues normally after a closed fenced code block", () => {
    const prev = "```ts\nconst x = 1;\n```\n- item";
    expect(
      applyListContinuationOnNewlineInsert(prev, `${prev}\n`, prev.length + 1, prev.length + 1),
    ).toEqual({
      text: `${prev}\n- `,
      selection: { start: prev.length + 3, end: prev.length + 3 },
    });
  });

  it("respects maxChars including following numbered-item width growth (9 -> 10)", () => {
    // 9. a + Return -> 9. a\n10.  (length 4 -> 9)
    expect(applyListContinuationOnNewlineInsert("9. a", "9. a\n", 5, 5, 8)).toBeNull();
    expect(applyListContinuationOnNewlineInsert("9. a", "9. a\n", 5, 5, 9)).toEqual({
      text: "9. a\n10. ",
      selection: { start: 9, end: 9 },
    });
  });

  it("ignores non-Return typing, multi-char pastes, non-collapsed selections, and bundled word changes", () => {
    // Normal character typing
    expect(applyListContinuationOnNewlineInsert("- fo", "- foo", 5, 5)).toBeNull();
    // Multi-char paste ending in newline
    expect(applyListContinuationOnNewlineInsert("- ", "- foo\n", 6, 6)).toBeNull();
    // Non-collapsed selection after edit
    expect(applyListContinuationOnNewlineInsert("- foo", "- foo\n", 5, 6)).toBeNull();
    // Autocorrect bundled with newline in one event
    expect(applyListContinuationOnNewlineInsert("- teh", "- the\n", 6, 6)).toBeNull();
    // Plain paragraph Return (not a list)
    expect(applyListContinuationOnNewlineInsert("hello world", "hello world\n", 12, 12)).toBeNull();
    // Caret before list marker end
    expect(applyListContinuationOnNewlineInsert("- foo", "-\n foo", 2, 2)).toBeNull();
  });

  it("handles large drafts containing backticks on non-Return keys and list Returns", () => {
    const largeDraft = `${"`code` ".repeat(3_000)}\n- last item`;
    for (let i = 0; i < 100; i += 1) {
      expect(
        applyListContinuationOnNewlineInsert(
          largeDraft,
          `${largeDraft}a`,
          largeDraft.length + 1,
          largeDraft.length + 1,
        ),
      ).toBeNull();
    }

    const continued = applyListContinuationOnNewlineInsert(
      largeDraft,
      `${largeDraft}\n`,
      largeDraft.length + 1,
      largeDraft.length + 1,
    );
    expect(continued).toEqual({
      text: `${largeDraft}\n- `,
      selection: { start: largeDraft.length + 3, end: largeDraft.length + 3 },
    });
  });
});

describe("resolveNitroListContinuation", () => {
  it("never calls readLiveDocument on non-Return keystrokes or when disabled", () => {
    const readLive = vi.fn(() => ({ text: "- foo", selectionStart: 5, selectionEnd: 5 }));
    expect(
      resolveNitroListContinuation(
        true,
        true,
        "- fo",
        { text: "- foo", selectionStart: 5, selectionEnd: 5 },
        readLive,
      ),
    ).toBeNull();
    expect(
      resolveNitroListContinuation(
        false,
        true,
        "- foo",
        { text: "- foo\n", selectionStart: 6, selectionEnd: 6 },
        readLive,
      ),
    ).toBeNull();
    expect(
      resolveNitroListContinuation(
        true,
        false,
        "- foo",
        { text: "- foo\n", selectionStart: 6, selectionEnd: 6 },
        readLive,
      ),
    ).toBeNull();
    expect(readLive).not.toHaveBeenCalled();
  });

  it("applies continuation when live native document matches incoming snapshot", () => {
    const incoming = { text: "- foo\n", selectionStart: 6, selectionEnd: 6 };
    expect(
      resolveNitroListContinuation(true, true, "- foo", incoming, () => incoming, 120_000),
    ).toEqual({
      text: "- foo\n- ",
      selection: { start: 8, end: 8 },
    });
  });

  it("bails safely if live editor detached, user typed ahead, or user moved the caret", () => {
    const incoming = { text: "- foo\n", selectionStart: 6, selectionEnd: 6 };
    expect(resolveNitroListContinuation(true, true, "- foo", incoming, () => undefined)).toBeNull();
    expect(
      resolveNitroListContinuation(true, true, "- foo", incoming, () => ({
        text: "- foo\na",
        selectionStart: 7,
        selectionEnd: 7,
      })),
    ).toBeNull();
    expect(
      resolveNitroListContinuation(true, true, "- foo", incoming, () => ({
        text: "- foo\n",
        selectionStart: 2,
        selectionEnd: 2,
      })),
    ).toBeNull();
  });
});
