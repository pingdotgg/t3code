import { describe, expect, it } from "vite-plus/test";

import { markdownTree, wordsHast } from "../../markdown/wordsHast";
import {
  extractFenceTitle,
  extractPreCodeMeta,
  isClosedCodeFence,
} from "./MarkdownCodeBlock.logic";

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
  ])("labels %j as %j", (meta, title) => {
    expect(extractFenceTitle(meta)).toBe(title);
  });
});

describe("Windows paths in a fence title", () => {
  const titleOf = (info: string, eol = "\n") => {
    const source = ["~~~" + info, "x", "~~~"].join(eol);
    const { children } = wordsHast(source, {
      math: false,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: {},
    });
    const pre = children.find((child) => child.type === "element");
    return extractFenceTitle(extractPreCodeMeta(pre, source));
  };

  it.each([
    [String.raw`ts title="C:\Program Files\.env"`, String.raw`C:\Program Files\.env`],
    [String.raw`ts title='C:\_My App\index.ts'`, String.raw`C:\_My App\index.ts`],
    [String.raw`ts title="C:\.env"`, String.raw`C:\.env`],
    [String.raw`ts C:\.env`, String.raw`C:\.env`],
    [String.raw`ts ..\.env`, String.raw`..\.env`],
    [String.raw`ts C:\repo\.github\ci.yml {1,3}`, String.raw`C:\repo\.github\ci.yml`],
    [String.raw`ts title="C:\A &amp; B\.env"`, String.raw`C:\A & B\.env`],
    // The rest of an unquoted path with spaces is not a file name of its own.
    [String.raw`ts C:\Program Files\.env`, null],
    // Another attribute's quoted path does not hide the file name after it.
    [String.raw`ts cwd="C:\Program Files\.config" src\index.ts`, String.raw`src\index.ts`],
    [String.raw`ts cwd="C:\Program Files\tools" a\_b.ts`, "a_b.ts"],
    // An entity that decodes to a space changes the word count after the path.
    [String.raw`ts title="C:\repo\.env" note="A&nbsp;B"`, String.raw`C:\repo\.env`],
    [String.raw`ts C:\repo\.env note="A&nbsp;B"`, String.raw`C:\repo\.env`],
    [
      String.raw`ts title="C:\repo a\.ts a.ts end" note="A&nbsp;B"`,
      String.raw`C:\repo a\.ts a.ts end`,
    ],
    [String.raw`ts title="C:\My&nbsp;Docs\.env"`, "C:\\My\u00a0Docs.env"],
    // A title that only mentions a backslash is not a path.
    [String.raw`ts title="Match \d+ in user\_id.ts"`, String.raw`Match \d+ in user_id.ts`],
    [String.raw`ts title="user\_id.ts: match \d+"`, String.raw`user_id.ts: match \d+`],
    // A bare path before an explicit title does not make the title a path.
    [String.raw`ts C:\repo\app.ts title="Match user\_id.ts"`, "Match user_id.ts"],
    [String.raw`ts src\app.ts title=user\_id.ts`, "user_id.ts"],
    // Not Windows paths: the escapes stay decoded.
    [String.raw`ts a\_b.ts`, "a_b.ts"],
    [String.raw`ts title="a\_b c.ts"`, "a_b c.ts"],
    [String.raw`ts title="C:\\repo\\app.ts"`, String.raw`C:\repo\app.ts`],
  ])("labels %j as %j", (info, title) => {
    expect(titleOf(info)).toBe(title);
  });

  it.each(["\r\n", "\r"])("reads only the opening line with %j line endings", (eol) => {
    expect(titleOf(String.raw`ts title="C:\Program Files\.env"`, eol)).toBe(
      String.raw`C:\Program Files\.env`,
    );
  });
});
