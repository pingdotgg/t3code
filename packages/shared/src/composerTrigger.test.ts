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
  const textOf = (node: MarkdownNode): string =>
    node.value ?? (node.children ?? []).map(textOf).join("");
  const find = (node: MarkdownNode): MarkdownNode | undefined =>
    node.type === "link" ? node : node.children?.map(find).find(Boolean);
  const link = find(unified().use(remarkParse).use(remarkGfm).parse(markdown) as MarkdownNode);
  return link && textOf(link);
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

  it.each([
    "Use/review",
    "https://example.com/review",
    "Use /review ",
    "@app/_components/table.tsx:266-271???",
    "Check @terminal-1:12",
    "See @app.ts:42.",
  ])("does not trigger for %j", (text) =>
    expect(detectComposerTrigger(text, text.length)).toBeNull(),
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

  it.each([
    "# Heading",
    "issue#123",
    "https://example.com/#123",
    "(#123)",
    "[issue#123",
    "[#_fix",
    "]#123",
  ])("does not detect a pull request in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toBeNull();
  });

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

  it.each(["$", ":", "€", "𑿝"])("detects %s skill prefixes and their source range", (prefix) => {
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

  it("opens a path mention after a word-leading parenthesis and closes on an extra )", () => {
    for (const [text, query] of [
      ["see (@src", "src"],
      ["(@app/(home)/a.ts", "app/(home)/a.ts"],
    ] as const) {
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind: "path",
        query,
        rangeStart: text.indexOf("@"),
        rangeEnd: text.length,
      });
    }
    for (const text of ["(@src/app.ts)", "foo(@bar"]) {
      expect(detectComposerTrigger(text, text.length)).toBeNull();
    }
  });

  it.each([
    "budget $9.99",
    "only $.99",
    "about €20",
    "raise $10k",
    "$1,000",
    "£2e6",
    "raise $10k.",
    "予算 ￥１００",
    "price $١٬٢٣٤٫٥٠",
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

  it.each(["$", ":", "$1password", "$2fa", ":2fa", ":123"])(
    "still detects the skill prefix %j",
    (text) => {
      expect(detectComposerTrigger(text, text.length)).toMatchObject({
        kind: "skill",
        query: text.slice(1),
      });
    },
  );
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
    expect(parseSideChatCommand("/btw /BTW why?")).toEqual({ prompt: "why?" });
    expect(parseSideChatCommand("/side /btw returns 404")).toEqual({ prompt: "/btw returns 404" });
  });

  it("ignores other commands and inline mentions", () => {
    expect(parseSideChatCommand("/sidebar")).toBeNull();
    expect(parseSideChatCommand("/btwx")).toBeNull();
    expect(parseSideChatCommand("ask /side later")).toBeNull();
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
