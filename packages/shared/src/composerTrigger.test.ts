import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  detectComposerTrigger,
  parseHandoffCommand,
  parseSideChatCommand,
  serializeComposerFileLink,
} from "./composerTrigger.ts";

interface MarkdownNode {
  readonly type: string;
  readonly value?: string;
  readonly children?: ReadonlyArray<MarkdownNode>;
}

function parsedLinkLabel(markdown: string): string | undefined {
  const find = (node: MarkdownNode): MarkdownNode | undefined =>
    node.type === "link" ? node : node.children?.map(find).find(Boolean);
  const link = find(unified().use(remarkParse).use(remarkGfm).parse(markdown) as MarkdownNode);
  const children = link?.children ?? [];
  return children.length === 1 && children[0]?.type === "text" ? children[0].value : undefined;
}

describe("detectComposerTrigger", () => {
  it.each(["\u3000"])("detects completion after Unicode space %j", (space) => {
    for (const [token, kind, query] of [
      ["@src", "path", "src"],
      ["#123", "pull-request", "123"],
      ["$review", "skill", "review"],
      ["/model", "slash-command", "model"],
    ]) {
      const prefix = `日本語${space}`;
      const text = `${prefix}${token}`;
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind,
        query,
        rangeStart: prefix.length,
        rangeEnd: text.length,
      });
    }
  });

  it.each([
    ["Run /tmp/build.sh", "Run /tmp/build.sh".length],
    ["/etc/hosts", "/etc/hosts".length],
  ])("keeps the path in %j out of the slash menu", (text, cursor) => {
    expect(detectComposerTrigger(text, cursor)).toBeNull();
  });

  it.each([["/model", 0]])("offers typed %j as a slash command", (text, rangeStart) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "slash-command",
      query: text.slice(rangeStart + 1),
      rangeStart,
      rangeEnd: text.length,
    });
  });

  it.each(["Use /review"])("detects the inline slash token in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "slash-command",
      query: text.slice(5),
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it.each(["https://example.com/review"])("does not trigger for %j", (text) =>
    expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each([["Compare ", "8737", ""]])(
    "keeps brackets outside the PR range after %j",
    (prefix, query, suffix) => {
      const text = `${prefix}#${query}`;
      expect(detectComposerTrigger(`${text}${suffix}`, text.length)).toEqual({
        kind: "pull-request",
        query,
        rangeStart: prefix.length,
        rangeEnd: text.length,
      });
    },
  );

  it.each(["# Heading", "https://example.com/#123"])(
    "does not detect a pull request in %j",
    (text) => {
      expect(detectComposerTrigger(text, text.length)).toBeNull();
    },
  );

  it.each(["$"])("detects %s skill prefixes and their source range", (prefix) => {
    const text = `Use ${prefix}review`;
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it.each(["budget $9.99"])("does not open the skill menu for the amount in %j", (text) =>
    expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each(["$"])("still detects the skill prefix %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toMatchObject({
      kind: "skill",
      query: text.slice(1),
    });
  });
});

describe("serializeComposerFileLink", () => {
  it("encodes markdown-sensitive destination characters", () => {
    expect(serializeComposerFileLink("docs/My File (draft).md")).toBe(
      "[My File (draft).md](docs/My%20File%20%28draft%29.md)",
    );
  });

  it("supports windows paths", () => {
    expect(serializeComposerFileLink("C:\\repo\\src\\index.ts")).toBe(
      "[index.ts](C:%5Crepo%5Csrc%5Cindex.ts)",
    );
  });

  it.each([["pkg/__init__.py", "__init__.py"]])(
    "renders the mention of %j with its file name as the label",
    (path, basename) => {
      expect(parsedLinkLabel(serializeComposerFileLink(path))).toBe(basename);
    },
  );
});

describe("parseSideChatCommand", () => {
  it("reads an optional prompt after /side or /btw", () => {
    expect(parseSideChatCommand("/side")).toEqual({ prompt: "" });
    expect(parseSideChatCommand("  /SIDE  why does this fail?\nline two ")).toEqual({
      prompt: "why does this fail?\nline two",
    });
    expect(parseSideChatCommand("/btw check @src/a.ts")).toEqual({ prompt: "check @src/a.ts" });
  });

  it("keeps the first line's indentation of a fragment on the lines after /side", () => {
    expect(parseSideChatCommand('/side\n    if ready:\n        print("go")\n')).toEqual({
      prompt: '    if ready:\n        print("go")',
    });
    expect(parseSideChatCommand("/btw \n\n  retries: 3\n  timeout: 30")).toEqual({
      prompt: "  retries: 3\n  timeout: 30",
    });
  });
});

describe("parseHandoffCommand", () => {
  it.each([
    { text: "/handoff", note: "", regression: "requires a note" },
    { text: "/handoff \t\n", note: "", regression: "requires non-whitespace after the command" },
    { text: "/handoff  finish the tests", note: "finish the tests", regression: "drops the note" },
    { text: "  /handoff x \t", note: "x", regression: "leaves surrounding whitespace" },
    { text: "/HaNdOfF", note: "", regression: "requires lowercase" },
    { text: "/handoff\tfirst\nsecond", note: "first\nsecond", regression: "drops the second line" },
    { text: "/handoff\nnext", note: "next", regression: "requires a space before the note" },
  ])("parses $text (regression: parser $regression)", ({ text, note }) => {
    expect(parseHandoffCommand(text)).toEqual({ note });
  });

  it.each([
    { text: "/handoffs", regression: "accepts a command prefix" },
    { text: "/handoffs finish the tests", regression: "accepts a longer command with a note" },
    { text: "please /handoff", regression: "looks for a command at the end" },
    { text: "please /handoff finish the tests", regression: "looks for a command anywhere" },
    { text: "/handoff:next", regression: "accepts punctuation as a separator" },
    { text: "handoff", regression: "makes the slash optional" },
    { text: "", regression: "accepts an empty message" },
    { text: " \t\n", regression: "accepts a whitespace-only message" },
  ])("rejects $text (regression: parser $regression)", ({ text }) => {
    expect(parseHandoffCommand(text)).toBeNull();
  });
});
