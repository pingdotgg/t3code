import { loadMarkdownHtmlParser } from "@t3tools/client-runtime/markdown-html";
import { describe, expect, it } from "vite-plus/test";

import { splitMarkdownDetails as split } from "./markdownDetails";

const html = await loadMarkdownHtmlParser();
const splitMarkdownDetails = (markdown: string) => split(markdown, html);

describe("splitMarkdownDetails", () => {
  // regression: #28059 mobile chat showed every <details> fold open
  it("splits a top-level fold into its summary and hidden body", () => {
    const markdown =
      "Short answer.\n\n<details>\n<summary>Long details</summary>\n\nA long paragraph.\n\n</details>\n\nAfter.";
    expect(splitMarkdownDetails(markdown)).toEqual([
      { kind: "markdown", markdown: "Short answer.\n\n", sourceOffset: 0 },
      {
        kind: "details",
        summary: "Long details",
        body: "\n\nA long paragraph.\n\n",
        open: false,
        sourceOffset: 15,
      },
      { kind: "markdown", markdown: "\n\nAfter.", sourceOffset: 87 },
    ]);
    expect(split(markdown, null)).toEqual([
      { kind: "markdown", markdown: "Short answer.\n\n", sourceOffset: 0 },
    ]);
  });

  it("leaves folds in code and inline tags as markdown", () => {
    for (const markdown of [
      "```html\n<details>\n<summary>Code</summary>\n</details>\n```",
      "Use `<details>` for folds.",
      "Text <details><summary>inline</summary>body</details> more",
      "<!-- <details> -->\n\nVisible answer.",
    ]) {
      expect(splitMarkdownDetails(markdown)).toEqual([
        { kind: "markdown", markdown, sourceOffset: 0 },
      ]);
      expect(split(markdown, null)).toEqual([{ kind: "markdown", markdown, sourceOffset: 0 }]);
    }
  });

  it("folds the rest of a reply whose closing tag has not streamed yet", () => {
    expect(splitMarkdownDetails("<details>\n<summary>Plan</summary>\n\nStep one")).toEqual([
      { kind: "details", summary: "Plan", body: "\n\nStep one", open: false, sourceOffset: 0 },
    ]);
    expect(
      splitMarkdownDetails(
        '<details>\n<summary title="a > b"><b>Step &amp; check</b></summary>\n\n```html\n</details>',
      ),
    ).toMatchObject([
      { kind: "details", summary: "Step & check", body: "\n\n```html\n</details>" },
    ]);
  });

  it("keeps closing tags in code inside the fold", () => {
    const body = "\n`</details>`\n~~~html\n🧪 </details>\n\n~~~\nStill inside.\n";
    expect(
      splitMarkdownDetails(`<details>\n<summary>Example</summary>${body}</details>\n\nOutside.`),
    ).toMatchObject([
      { kind: "details", summary: "Example", body },
      { kind: "markdown", markdown: "\n\nOutside." },
    ]);
  });

  it("finds a wrapped fold and keeps its contents hidden while loading", () => {
    const wrapper = 'Intro.\n\n<div></div><div align="center">\n';
    const markdown = `${wrapper}<details><summary>More</summary>Hidden.</details></div>`;
    expect(split(markdown, null)).toMatchObject([{ kind: "markdown", markdown: "Intro.\n\n" }]);
    expect(splitMarkdownDetails(markdown)).toMatchObject([
      { kind: "markdown", markdown: wrapper },
      { kind: "details", summary: "More", body: "Hidden." },
      { kind: "markdown", markdown: "</div>" },
    ]);
  });
});
