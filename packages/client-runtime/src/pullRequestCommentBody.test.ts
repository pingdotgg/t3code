import { describe, expect, it } from "vite-plus/test";

import {
  commentPreviewMarkdown,
  isLongCommentBody,
  visibleCommentMarkdown,
} from "./pullRequestCommentBody.ts";

const marker = "<!-- bot metadata -->";

describe("visibleCommentMarkdown", () => {
  it("is empty for a review body that holds only hidden comments", () => {
    expect(visibleCommentMarkdown(`${marker}\n<!-- review\nbody marker -->\n`)).toBe("");
  });

  it("keeps media, code and the indentation of the first line", () => {
    expect(visibleCommentMarkdown(`${marker}\n<img src="shot.png">`)).toBe('<img src="shot.png">');
    expect(visibleCommentMarkdown("```html\n<!-- kept -->\n```")).toBe(
      "```html\n<!-- kept -->\n```",
    );
    expect(visibleCommentMarkdown(`${marker}\n\n    indented code`)).toBe("    indented code");
  });

  it("drops the lines hidden comments leave at either end", () => {
    const lines = `${marker}\n`.repeat(9);
    expect(visibleCommentMarkdown(`${lines}Ready\n${lines}`)).toBe("Ready");
  });
});

describe("isLongCommentBody", () => {
  it("does not count the lines of hidden comments", () => {
    const lines = `${marker}\n`.repeat(9);
    for (const body of [`Ready\n${lines}`, `${lines}Ready`, `Ready\n${lines}Set`]) {
      expect(isLongCommentBody(visibleCommentMarkdown(body), 8)).toBe(false);
    }
  });

  it("counts visible lines, and blank lines inside a code fence", () => {
    expect(isLongCommentBody("line\n".repeat(8).trimEnd(), 8)).toBe(false);
    expect(isLongCommentBody("line\n".repeat(9).trimEnd(), 8)).toBe(true);
    expect(isLongCommentBody(`\`\`\`\n${"\n".repeat(9)}\`\`\``, 8)).toBe(true);
    expect(isLongCommentBody("x".repeat(451), 8)).toBe(true);
  });
});

describe("commentPreviewMarkdown", () => {
  it("spends the preview on visible text, not on leading metadata", () => {
    const body = `<!-- ${"m".repeat(2000)} -->\n${"word ".repeat(300)}`;
    expect(commentPreviewMarkdown(visibleCommentMarkdown(body)).startsWith("word word")).toBe(true);
  });

  it("does not cut inside an HTML tag or a surrogate pair", () => {
    const link = '<a href="https://example.com/a/long/path">link</a>';
    expect(commentPreviewMarkdown(`${"x".repeat(1190)}${link} tail`)).toBe("x".repeat(1190));
    expect(commentPreviewMarkdown(`${"x".repeat(1199)}😀 tail`)).toBe("x".repeat(1199));
    expect(commentPreviewMarkdown(`${"x".repeat(1190)} a < b and more text`)).toHaveLength(1200);
  });
});
