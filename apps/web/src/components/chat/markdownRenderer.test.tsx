import type { Element } from "hast";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { authoredMarkdownLinkSource, createMarkdownRenderer } from "./markdownRenderer";

// Visible in the markup, so every URL attribute must pass through it.
const urlTransform = (url: string) => `${url}#seen`;

describe("createMarkdownRenderer", () => {
  const options = {
    markdown: { math: false, breaks: false, escapeHtml: false, insights: false, extensions: {} },
    components: {},
    urlTransform,
  };
  const renderer = createMarkdownRenderer(options);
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

  it("keeps the nodes a streamed update did not change", () => {
    // A list stays one open block, so each update parses it whole.
    const streamed = "- one [a](b.ts)\n- two\n- thr";
    const items = (text: string, parser = renderer) => {
      const list = parser.parse(text).tree.children[0];
      return list?.type === "element"
        ? list.children.filter((node) => node.type === "element")
        : [];
    };
    const before = items(streamed);
    const after = items(`${streamed}ee\n- four`);
    expect(after.map((item, index) => item === before[index])).toEqual([true, true, false, false]);
    expect(after).toEqual(items(`${streamed}ee\n- four`, createMarkdownRenderer(options)));
  });

  it("keeps authored link markdown for clipboard copy across streamed updates", () => {
    const parser = createMarkdownRenderer(options);
    const findLink = (text: string): Element | undefined => {
      const list = parser.parse(text).tree.children[0];
      if (list?.type !== "element") return undefined;
      const item = list.children.find((node) => node.type === "element");
      if (item?.type !== "element") return undefined;
      return item.children.find(
        (node): node is Element => node.type === "element" && node.tagName === "a",
      );
    };
    const streamed = "- [**Guide**](src/guide.md) and [`a.ts`](src/a.ts)\n- next";
    const beforeLink = findLink(streamed);
    const afterLink = findLink(`${streamed} item`);
    expect(afterLink).toBe(beforeLink);
    expect(authoredMarkdownLinkSource(afterLink)).toBe("[**Guide**](src/guide.md)");
  });

  it("adds speech offsets only when requested", () => {
    const text = "- Item";
    const withSpeech = createMarkdownRenderer({
      ...options,
      markdown: { ...options.markdown, speechOffsets: true },
    });
    expect(renderToStaticMarkup(render(text))).not.toContain("data-speech-");
    const html = renderToStaticMarkup(withSpeech.element(withSpeech.parse(text)));
    expect(html).toContain('data-speech-start="0"');
    expect(html).toContain('data-speech-end="6"');
  });
});
