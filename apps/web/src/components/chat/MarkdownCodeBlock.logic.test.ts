import { describe, expect, it } from "vite-plus/test";

import { markdownTree } from "../../markdown/wordsHast";
import { extractFenceTitle, isClosedCodeFence } from "./MarkdownCodeBlock.logic";

describe("isClosedCodeFence", () => {
  it.each(["\n"])("tells closed from unclosed fences with %j line endings", (eol) => {
    for (const closed of [false, true]) {
      const source = ["```sh", "echo hi", ...(closed ? ["```"] : [])].join(eol);
      const [pre] = markdownTree(source).children;
      const code = pre?.type === "element" ? pre.children[0] : undefined;
      const content = code?.type === "element" ? code.children[0] : undefined;
      if (pre?.type !== "element" || content?.type !== "text") {
        throw new Error("Expected a parsed code block");
      }
      expect(isClosedCodeFence(pre, source, content.value)).toBe(closed);
    }
  });

  it("does not treat a lone opener as its own closer", () => {
    const source = "```";
    const [pre] = markdownTree(source).children;
    if (pre?.type !== "element") throw new Error("Expected a parsed code block");
    expect(isClosedCodeFence(pre, source, "")).toBe(false);
  });
});

describe("isClosedCodeFence in a blockquote", () => {
  const quotedPre = (source: string) => {
    const quote = markdownTree(source).children.find(
      (child) => child.type === "element" && child.tagName === "blockquote",
    );
    const quoted =
      quote?.type === "element" ? quote.children.find((c) => c.type === "element") : undefined;
    const code = quoted?.type === "element" ? quoted.children[0] : undefined;
    const content = code?.type === "element" ? code.children[0] : undefined;
    if (quoted?.type !== "element" || content?.type !== "text") {
      throw new Error("Expected a quoted code block");
    }
    return isClosedCodeFence(quoted, source, content.value);
  };
  const body = ["> ```mermaid", "> graph TD", ">   A --> B"];

  it("does not treat the next outer fence opener as the quote's closer", () => {
    expect(quotedPre([...body, "```"].join("\n"))).toBe(false);
    expect(quotedPre([...body, "```text"].join("\n"))).toBe(false);
  });

  it("recognizes a genuine quoted closing fence", () => {
    expect(quotedPre([...body, "> ```"].join("\n"))).toBe(true);
  });
});

describe("extractFenceTitle", () => {
  it.each([
    ['title="   " app.ts', "app.ts"],
    ["title=' ' file=src/main.ts", "src/main.ts"],
    ['title="" app.ts', "app.ts"],
    ['title="My file"', "My file"],
    ["./src/index.ts", "./src/index.ts"],
    ["../../package.json", "../../package.json"],
    ["/home/me/app/src/index.ts", "/home/me/app/src/index.ts"],
    ["/Users/me/app/package.json {1,3}", "/Users/me/app/package.json"],
    ["src/日本語.ts", "src/日本語.ts"],
    ["docs/cafe\u0301.md", "docs/cafe\u0301.md"],
    [".gitignore", ".gitignore"],
    ["./.npmrc {2}", "./.npmrc"],
    [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
    [".NET app.cs", "app.cs"],
    ["(auth)/[slug]/page.tsx", "(auth)/[slug]/page.tsx"],
    ["[[...slug]].tsx", "[[...slug]].tsx"],
    ["+page.svelte", "+page.svelte"],
    ["$postId.tsx", "$postId.tsx"],
    ["(Next.js 15) [Node.js 22] +1.5 $1.5M app/page.tsx", "app/page.tsx"],
    ["... metadata", null],
    ["C:\\repo\\src\\App.tsx {1,3}", "C:\\repo\\src\\App.tsx"],
    ["src/app.ts:12", "src/app.ts:12"],
    ["src/app.ts:12:5", "src/app.ts:12:5"],
    ["src/app.ts:12-20", "src/app.ts:12-20"],
    ["src/app.ts#L12-L20", "src/app.ts#L12-L20"],
    ["C:\\repo\\src\\App.tsx:12", "C:\\repo\\src\\App.tsx:12"],
    ["./.npmrc:2", "./.npmrc:2"],
    ["src/driver.68k:12", "src/driver.68k:12"],
    ["my.app/src/main.ts:12", "my.app/src/main.ts:12"],
    ["src/app.ts:1:1:1", null],
    ["example.com:8080 app.ts", "app.ts"],
    ["example.com:8080 src/app.ts:12", "src/app.ts:12"],
    ["example.com:8080", null],
    ["key:12 12:30 127.0.0.1:3000 v1.2:3 {12:20} https://example.com/file.js:12", null],
  ])("labels %j as %j", (meta, title) => {
    expect(extractFenceTitle(meta)).toBe(title);
  });
});
