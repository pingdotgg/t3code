import { describe, expect, it } from "vite-plus/test";

import {
  isNativeMarkdownTooLarge,
  NATIVE_MARKDOWN_LINE_LIMIT,
  NATIVE_MARKDOWN_SNIPPET_LIMIT,
  NATIVE_MARKDOWN_TOTAL_LIMIT,
  nativeMarkdownSnippet,
} from "./markdownNativeSize.ts";

describe("isNativeMarkdownTooLarge", () => {
  it("accepts ordinary multi-line markdown", () => {
    const markdown = Array.from({ length: 600 }, () => "word ".repeat(15).trim()).join("\n");
    expect(markdown.length).toBeGreaterThan(40_000);
    expect(isNativeMarkdownTooLarge(markdown)).toBe(false);
  });

  it("rejects a document over the total limit even when its lines are short", () => {
    const markdown = Array.from({ length: 1500 }, () => "x".repeat(100)).join("\n");
    expect(markdown.length).toBeGreaterThan(NATIVE_MARKDOWN_TOTAL_LIMIT);
    expect(isNativeMarkdownTooLarge(markdown)).toBe(true);
  });

  it("rejects a single line over the line limit", () => {
    expect(isNativeMarkdownTooLarge("x".repeat(NATIVE_MARKDOWN_LINE_LIMIT))).toBe(false);
    expect(isNativeMarkdownTooLarge("x".repeat(NATIVE_MARKDOWN_LINE_LIMIT + 1))).toBe(true);
  });

  it("counts each CRLF line separately", () => {
    const line = "x".repeat(NATIVE_MARKDOWN_LINE_LIMIT);
    expect(isNativeMarkdownTooLarge(`${line}\r\n${line}`)).toBe(false);
  });
});

describe("nativeMarkdownSnippet", () => {
  it("leaves a short document unchanged", () => {
    expect(nativeMarkdownSnippet("hello\nworld")).toBe("hello\nworld");
  });

  it("truncates to the snippet limit and appends an ellipsis", () => {
    const markdown = "x".repeat(NATIVE_MARKDOWN_SNIPPET_LIMIT + 50);
    expect(nativeMarkdownSnippet(markdown)).toBe(`${"x".repeat(NATIVE_MARKDOWN_SNIPPET_LIMIT)}…`);
  });

  it("does not leave half of a surrogate pair at the cut", () => {
    const markdown = `${"a".repeat(NATIVE_MARKDOWN_SNIPPET_LIMIT - 1)}😀tail`;
    expect(nativeMarkdownSnippet(markdown)).toBe(
      `${"a".repeat(NATIVE_MARKDOWN_SNIPPET_LIMIT - 1)}…`,
    );
  });
});
