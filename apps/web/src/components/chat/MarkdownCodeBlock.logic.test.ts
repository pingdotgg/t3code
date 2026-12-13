import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import { describe, expect, it } from "vite-plus/test";

import { markdownTree } from "../../markdown/wordsHast";

import { highlighterLanguageOf, isClosedCodeFence } from "./MarkdownCodeBlock.logic";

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

describe("shader highlighting", () => {
  it("maps shader fences and files to a bundled grammar", () => {
    expect(highlighterLanguageOf("metal")).toBe("cpp");
    expect(highlighterLanguageOf("slang")).toBe("hlsl");
    expect(getFiletypeFromFileName("Shaders.metal")).toBe("cpp");
    expect(getFiletypeFromFileName("bloom.comp")).toBe("glsl");
    expect(getFiletypeFromFileName("Lighting.hlsli")).toBe("hlsl");
  });
});
