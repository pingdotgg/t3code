import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { createMarkdownRenderer } from "./markdownRenderer";
import { splitMarkdownStreamBlocks } from "./markdownStreamBlocks";

// Visible in the markup, so every URL attribute must pass through it.
const urlTransform = (url: string) => `${url}#seen`;

describe("createMarkdownRenderer", () => {
  const renderer = createMarkdownRenderer({
    markdown: { math: false, breaks: false, escapeHtml: false, insights: false, extensions: {} },
    components: {},
    urlTransform,
  });
  const render = (text: string) => renderer.element(renderer.parse(text));
  const renderAndRemember = (text: string) => {
    const entry = renderer.parse(text);
    renderer.remember(entry);
    return renderer.element(entry);
  };

  it("passes every URL attribute through the transform", () => {
    const html = renderToStaticMarkup(
      render('![shot](./shot.png) and [a link](https://example.com "t") and <img src="b.png">'),
    );
    expect(html).toContain('src="./shot.png#seen"');
    expect(html).toContain('href="https://example.com#seen"');
    expect(html).toContain('src="b.png#seen"');
  });

  it("reuses a remembered message's element", () => {
    const element = renderAndRemember("# Title\n\nText with `code` and **bold**.");
    expect(render("# Title\n\nText with `code` and **bold**.")).toBe(element);
  });

  it.each([
    "```ts\nconst a = 1;",
    "```ts\nconst a = 1;\n",
    '```ts title="foo.ts"\nconst x = "<script>&amp;";\nconst b = 2;',
    "```\nplain\n\n",
    "```ts\n",
    "~~~py\nprint(1)",
  ])("matches wordsHast output for streaming open code fence: %j", (fence) => {
    const prefix = "Intro.\n\n";
    const split = splitMarkdownStreamBlocks(prefix + fence);
    expect(split?.openCodeFence).toBeDefined();
    const fast = renderer.parse(split!.tail, split!.finishedLength, split!.openCodeFence);
    const full = renderer.parse(split!.tail, split!.finishedLength);
    expect(fast.tree).toEqual(full.tree);
  });
});
