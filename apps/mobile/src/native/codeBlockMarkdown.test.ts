import { describe, expect, it } from "vite-plus/test";

import { codeFenceRenderer, fencedCodeMarkdown } from "./codeBlockMarkdown";

describe("fencedCodeMarkdown", () => {
  it.each([["a longer fence than the code's", "```\nx\n```", "md", "````md\n```\nx\n```\n````"]])(
    "writes %s",
    (_, code, language, expected) => {
      expect(fencedCodeMarkdown(code, language)).toBe(expected);
    },
  );
});

describe("codeFenceRenderer", () => {
  it.each([
    ["mermaid", true, { kind: "mermaid" }],
    ["math", true, { kind: "math" }],
    ["math", false, { kind: "highlight", language: "text" }],
    ["kotlin", true, { kind: "highlight", language: "kotlin" }],
    ["ts", true, { kind: "highlight", language: "ts" }],
    ["", true, { kind: "highlight", language: "text" }],
  ])("draws %j with math rendering %s as %j", (fence, mathRenderingEnabled, expected) => {
    expect(codeFenceRenderer(fence, mathRenderingEnabled)).toEqual(expected);
  });
});
