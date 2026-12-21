import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  detectComposerTrigger,
  parseSideChatCommand,
  sideChatCommandIn,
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

  it("finds the last space before a mention in long unbroken text", () => {
    const lengths = [1, 1022, 1023, 1024, 1025, 2047, 2048, 2049];
    for (const before of lengths) {
      for (const after of lengths) {
        const prefix = `${"b".repeat(before)} `;
        const text = `${prefix}@${"a".repeat(after)}`;
        expect(detectComposerTrigger(text, text.length)?.rangeStart).toBe(prefix.length);
      }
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

  it.each([
    "https://example.com/review",
    "@app/_components/table.tsx:266-271???",
    "Check @terminal-1:12",
    "See @app.ts:42.",
  ])("does not trigger for %j", (text) =>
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

  it("detects a pull request right after full-width punctuation", () => {
    for (const [text, query] of [
      ["请看，#", ""],
      ["请看，#123", "123"],
      ["请看，#123，#456", "456"],
    ] as const) {
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind: "pull-request",
        query,
        rangeStart: text.lastIndexOf("#"),
        rangeEnd: text.length,
      });
    }
    for (const text of ["请看，#123，再看", "color:#fff", "foo#123"]) {
      expect(detectComposerTrigger(text, text.length)).toBeNull();
    }
  });

  it.each(["$", ":"])("detects %s skill prefixes and their source range", (prefix) => {
    const text = `Use ${prefix}review`;
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it("detects a skill right after full-width punctuation", () => {
    const text = "请用，$review";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: "请用，".length,
      rangeEnd: text.length,
    });
    expect(detectComposerTrigger("价格，$5", "价格，$5".length)).toBeNull();
    const colon = "请用，:review";
    expect(detectComposerTrigger(colon, colon.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: "请用，".length,
      rangeEnd: colon.length,
    });
    expect(detectComposerTrigger("请用，:review，再看", "请用，:review，再看".length)).toBeNull();
  });

  it("detects a path right after full-width punctuation", () => {
    const text = "请看，@src";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "path",
      query: "src",
      rangeStart: "请看，".length,
      rangeEnd: text.length,
    });
  });

  it("starts a new path query at a second mention after full-width punctuation", () => {
    const text = "请看，@src/a.ts，@b";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "path",
      query: "b",
      rangeStart: "请看，@src/a.ts，".length,
      rangeEnd: text.length,
    });
    const named = "@docs/说明，草稿";
    expect(detectComposerTrigger(named, named.length)).toMatchObject({ query: "docs/说明，草稿" });
  });

  it.each([
    "budget $9.99",
    "[budget $50]",
    "*about $20/month*",
    "**Total: $5**",
    "~~was $10~~",
    'it costs "around $5k"',
    "it costs “around $5k”",
    "budget $5k…",
    "es kostet „rund €50“",
    "es kostet »rund €50«",
    "a £1.2bn",
    "about $40mn",
    "worth $3tn.",
    "only $5+tax",
    "£20+VAT/month",
    "at 12:30",
    "smile :)",
    "pause :...",
  ])("does not open the skill menu for the amount in %j", (text) =>
    expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each(["$", ":", ":2fa", ":123"])("still detects the skill prefix %j", (text) => {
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
    expect(parseSideChatCommand("/side")).toEqual({ prompt: "", mainText: "" });
    expect(parseSideChatCommand("  /SIDE  why does this fail?\nline two ")).toEqual({
      prompt: "why does this fail?\nline two",
      mainText: "",
    });
    expect(parseSideChatCommand("/btw check @src/a.ts")).toEqual({
      prompt: "check @src/a.ts",
      mainText: "",
    });
    expect(parseSideChatCommand("/btw /BTW why?")).toEqual({ prompt: "why?", mainText: "" });
    expect(parseSideChatCommand("/side /btw returns 404")).toEqual({
      prompt: "/btw returns 404",
      mainText: "",
    });
    expect(parseSideChatCommand("fix it\n/btw /btw why?")).toEqual({
      prompt: "why?",
      mainText: "fix it",
    });
    expect(sideChatCommandIn("fix it\n/btw /btw why?")).toBe("/btw");
  });

  it("keeps the first line's indentation of a fragment on the lines after /side", () => {
    expect(parseSideChatCommand('/side\n    if ready:\n        print("go")\n')).toEqual({
      prompt: '    if ready:\n        print("go")',
      mainText: "",
    });
    expect(parseSideChatCommand("/btw \n\n  retries: 3\n  timeout: 30")).toEqual({
      prompt: "  retries: 3\n  timeout: 30",
      mainText: "",
    });
  });

  it("splits at a /side line after the thread's text", () => {
    expect(
      parseSideChatCommand("add the utm to the agent link\n\n  /side what was that\nabout?"),
    ).toEqual({ prompt: "what was that\nabout?", mainText: "add the utm to the agent link" });
    expect(parseSideChatCommand("fix it\n/btw")).toEqual({ prompt: "", mainText: "fix it" });
    expect(parseSideChatCommand("    if ready:\n        go()\n/side why?")).toEqual({
      prompt: "why?",
      mainText: "    if ready:\n        go()",
    });
  });

  it("keeps a split's chips with the thread and their labels in the side question", () => {
    const chip = "[notes.md](t3-context://v1/file/ctx_3)";
    expect(parseSideChatCommand(`fix the link\n/side what is in ${chip}?`)).toEqual({
      prompt: "what is in notes.md?",
      mainText: `fix the link\n\n${chip}`,
    });
    // A whole-message `/side` keeps its chips, which go to the side chat.
    expect(parseSideChatCommand(`/side what is in ${chip}?`)?.prompt).toBe(`what is in ${chip}?`);
  });

  it("never splits at a /side line inside fenced code", () => {
    expect(parseSideChatCommand("Commands:\n```\n/side ask\n/btw alias\n```")).toBeNull();
    expect(sideChatCommandIn("Commands:\n```\n/side ask\n```")).toBeNull();
    expect(parseSideChatCommand("Commands:\n```\n/side ask\n```\n/btw real?")).toEqual({
      prompt: "real?",
      mainText: "Commands:\n```\n/side ask\n```",
    });
  });

  it("moves a chip the thread's text already has only once", () => {
    const chip = "[notes.md](t3-context://v1/file/ctx_3)";
    expect(parseSideChatCommand(`see ${chip}\n/side what is in ${chip}?`)).toEqual({
      prompt: "what is in notes.md?",
      mainText: `see ${chip}`,
    });
  });

  it("ignores /side inside a line", () => {
    expect(parseSideChatCommand("rename /side to /aside")).toBeNull();
    expect(parseSideChatCommand("open\n/side/panel.ts")).toBeNull();
  });
});
