import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { assert, describe, expect, it } from "vite-plus/test";

import {
  detectComposerTrigger,
  parseSideChatCommand,
  serializeComposerFileLink,
} from "./composerTrigger.ts";
import { resolveMarkdownFileLinkTarget } from "./markdownLinks.ts";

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
  it.each(["\u3000", "\u00a0"])("detects completion after Unicode space %j", (space) => {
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
    ["Use /etc/hosts now", "Use /et".length],
    ["cmd /foo\\bar", "cmd /foo\\bar".length],
    ["/Windows\\System32", "/Windows\\System32".length],
  ])("keeps the path in %j out of the slash menu", (text, cursor) => {
    expect(detectComposerTrigger(text, cursor)).toBeNull();
  });

  it.each([
    ["/model", 0],
    ["Question\n/MODEL", 9],
  ])("offers typed %j as a slash command", (text, rangeStart) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "slash-command",
      query: text.slice(rangeStart + 1),
      rangeStart,
      rangeEnd: text.length,
    });
  });

  it("does not reopen a menu after /model arguments", () => {
    expect(detectComposerTrigger("/Model opus", "/Model opus".length)).toBeNull();
  });

  it.each(["Use /", "Use /review"])("detects the inline slash token in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "slash-command",
      query: text.slice(5),
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it.each(["Use/review", "https://example.com/review", "Use /review "])(
    "does not trigger for %j",
    (text) => expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each([
    ["", "", ""],
    ["Compare ", "8737", ""],
    ["Compare (", "", ")"],
    ["Compare(", "fix-name", ")"],
    ["((", "fix_name", "))"],
    ["[", "8737", "]"],
    ["{", "8737", "}"],
    ["【", "修正", "】"],
  ])("keeps brackets outside the PR range after %j", (prefix, query, suffix) => {
    const text = `${prefix}#${query}`;
    expect(detectComposerTrigger(`${text}${suffix}`, text.length)).toEqual({
      kind: "pull-request",
      query,
      rangeStart: prefix.length,
      rangeEnd: text.length,
    });
  });

  it("keeps pull-request search active for titles with combining marks", () => {
    expect(detectComposerTrigger("#cafe\u0301", 6)).toEqual({
      kind: "pull-request",
      query: "cafe\u0301",
      rangeStart: 0,
      rangeEnd: 6,
    });
    expect(detectComposerTrigger("#नमस्ते", "#नमस्ते".length)).toEqual({
      kind: "pull-request",
      query: "नमस्ते",
      rangeStart: 0,
      rangeEnd: 7,
    });
  });

  it.each([
    "# Heading",
    "#\u0301",
    "issue#123",
    "https://example.com/#123",
    "(#123)",
    "[issue#123",
    "[#_fix",
    "]#123",
  ])("does not detect a pull request in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toBeNull();
  });

  it.each([
    ["@src/(#1", "path", "src/(#1"],
    ["$review(#1", "skill", "review(#1"],
  ])("keeps explicit completion for %j", (token, kind, query) => {
    const text = `Use ${token}`;
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind,
      query,
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it.each(["$", "€", "𑿝"])("detects %s skill prefixes and their source range", (prefix) => {
    const text = `Use ${prefix}review`;
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it.each([
    "budget $9.99",
    "only $.99",
    "about €20",
    "raise $10k",
    "$1,000",
    "£2e6",
    "raise $10k.",
  ])("does not open the skill menu for the amount in %j", (text) =>
    expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each(["$", "$1password", "$2fa"])("still detects the skill prefix %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toMatchObject({
      kind: "skill",
      query: text.slice(1),
    });
  });

  it("supports multi-word @ queries for searching thread titles and content", () => {
    expect(detectComposerTrigger("@sandbox launch", "@sandbox launch".length)).toEqual({
      kind: "path",
      query: "sandbox launch",
      rangeStart: 0,
      rangeEnd: "@sandbox launch".length,
    });
    expect(detectComposerTrigger("check @fix auth token", "check @fix auth token".length)).toEqual({
      kind: "path",
      query: "fix auth token",
      rangeStart: 6,
      rangeEnd: "check @fix auth token".length,
    });
  });

  it.each([
    "@ ",
    "check @fix auth  ",
    "email @alice, please",
    "check @foo\nbar",
    "user@example.com bar",
    "what's in @AGENTS.md ",
    "open @src/app.ts next",
  ])("closes multi-word @ trigger for %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toBeNull();
  });
});

describe("serializeComposerFileLink", () => {
  it.each(["reports:final.md", "file:notes.md"])("disambiguates the colon filename %s", (path) => {
    const link = serializeComposerFileLink(path);
    expect(link).toBe(`[${path}](./${path})`);
    expect(resolveMarkdownFileLinkTarget(`./${path}`, "/workspace")).toBe(`/workspace/${path}`);
  });

  it("encodes markdown-sensitive destination characters", () => {
    expect(serializeComposerFileLink("docs/My File (draft).md")).toBe(
      "[My File (draft).md](docs/My%20File%20%28draft%29.md)",
    );
  });

  it("preserves literal HTML entities in the file label and destination", () => {
    const path = "docs/R&copy;.md";
    const paragraph = unified().use(remarkParse).parse(serializeComposerFileLink(path)).children[0];
    assert(paragraph?.type === "paragraph");
    const link = paragraph.children[0];
    assert(link?.type === "link");
    expect(link.children).toMatchObject([{ type: "text", value: "R&copy;.md" }]);
    expect(resolveMarkdownFileLinkTarget(link.url, "/workspace")).toBe(`/workspace/${path}`);
  });

  it("supports windows paths", () => {
    expect(serializeComposerFileLink("C:\\repo\\src\\index.ts")).toBe(
      "[index.ts](C:%5Crepo%5Csrc%5Cindex.ts)",
    );
  });

  it.each([
    ["pkg/__init__.py", "__init__.py"],
    ["notes/*draft*.md", "*draft*.md"],
    ["notes/[TODO].md", "[TODO].md"],
    ["notes/~~draft~~.md", "~~draft~~.md"],
    ["notes/&#91;TODO&#93;.md", "&#91;TODO&#93;.md"],
    ["src/a` b `.txt", "a` b `.txt"],
    ["src/a<T>.ts", "a<T>.ts"],
    ["src/a<x@y.com>b.ts", "a<x@y.com>b.ts"],
  ])("renders the mention of %j with its file name as the label", (path, basename) => {
    expect(parsedLinkLabel(serializeComposerFileLink(path))).toBe(basename);
  });

  it("preserves paths that legitimately start with an at sign", () => {
    expect(serializeComposerFileLink("@scope/package.json")).toBe(
      "[package.json](@scope/package.json)",
    );
  });
});

describe("parseSideChatCommand", () => {
  it("reads an optional prompt after /side or /btw", () => {
    expect(parseSideChatCommand("/side")).toEqual({ prompt: "" });
    expect(parseSideChatCommand("  /SIDE  why does this fail?\nline two ")).toEqual({
      prompt: "why does this fail?\nline two",
    });
    expect(parseSideChatCommand("/btw check @src/a.ts")).toEqual({ prompt: "check @src/a.ts" });
  });

  it("ignores other commands and inline mentions", () => {
    expect(parseSideChatCommand("/sidebar")).toBeNull();
    expect(parseSideChatCommand("/btwx")).toBeNull();
    expect(parseSideChatCommand("ask /side later")).toBeNull();
  });
});
