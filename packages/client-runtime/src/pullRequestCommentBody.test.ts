import { describe, expect, it } from "vite-plus/test";

import {
  commentPreviewMarkdown,
  commentPreviewText,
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

  it("keeps the code of a fenced example whose line has an unfinished tag", () => {
    const body = `\`\`\`xml\n<configuration name="production" value="${"abc".repeat(500)}"/>\n\`\`\``;
    expect(commentPreviewMarkdown(body)).toBe(body.slice(0, 1200));
  });

  it("drops an HTML tag the cut would leave unfinished", () => {
    const image = '<img src="https://example.com/a/long/path.png" alt="shot">';
    expect(commentPreviewMarkdown(`${"x".repeat(1190)}${image} tail`)).toBe("x".repeat(1190));
    const code = `${"x".repeat(1190)}\`${image}\` tail`;
    expect(commentPreviewMarkdown(code)).toBe(code.slice(0, 1200));
  });

  it("does not cut inside a surrogate pair", () => {
    expect(commentPreviewMarkdown(`${"x".repeat(1199)}😀 tail`)).toBe("x".repeat(1199));
  });
});

describe("commentPreviewText", () => {
  it("shows what the card shows instead of hidden metadata and tags", () => {
    expect(
      commentPreviewText("<!-- bot -->\n<details><summary>Checks</summary>Failed</details>"),
    ).toBe("**Checks**\n\nFailed");
    expect(commentPreviewText("Limit 10<sup>6</sup> requests")).toBe("Limit 10⁶ requests");
  });

  it("keeps deletion marks and code as written", () => {
    expect(commentPreviewText("~~Merge now~~ <del>ship</del>")).toBe("~~Merge now~~ ~~ship~~");
    const code = "Use `<details>`:\n\n```html\n<!-- kept -->\n\n\n<b>bold</b>\n```";
    expect(commentPreviewText(code)).toBe(code);
  });

  it("returns a comment without HTML unchanged", () => {
    expect(commentPreviewText("Plain **text**\n\n- item")).toBe("Plain **text**\n\n- item");
  });
});
