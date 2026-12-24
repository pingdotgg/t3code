import { describe, expect, it } from "vite-plus/test";

import { markdownTree } from "../../markdown/wordsHast";
import { extractFenceTitle, isClosedCodeFence } from "./MarkdownCodeBlock.logic";

describe("isClosedCodeFence", () => {
  it.each(["\n", "\r\n", "\r"])("tells closed from unclosed fences with %j line endings", (eol) => {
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
  ])("labels %j as %j", (meta, title) => {
    expect(extractFenceTitle(meta)).toBe(title);
  });
});
