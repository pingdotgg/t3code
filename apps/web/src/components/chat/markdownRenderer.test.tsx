import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { createMarkdownRenderer } from "./markdownRenderer";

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
    renderer.remember(text, entry);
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
