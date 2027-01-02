import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { renderHastWithIslands } from "./markdownIslands";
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

  it("prunes static subtrees inside container islands while mounting nested interactive islands", () => {
    const { tree } = renderer.parse(
      "| Col | Mid | Val |\n|:---|:---:|---:|\n| static | mid | **bold** |\n| linked | center | [site](https://example.com) |\n",
    );
    const rendered = renderHastWithIslands(tree, {
      components: {
        table: ({ children }) => <table data-container="true">{children}</table>,
        a: ({ href, children }) => (
          <a data-island="true" href={href}>
            {children}
          </a>
        ),
      },
      isContainerIsland: (node) => node.tagName === "table",
      isIsland: (node) => node.tagName === "a",
      staticElement: (node) => node,
      variant: "0",
      islandInputs: [],
    });

    const html = renderToStaticMarkup(rendered);
    expect(html).toContain('<table data-container="true"><thead>');
    expect(html).toContain('<th style="text-align:left">Col</th>');
    expect(html).toContain('<th style="text-align:center">Mid</th>');
    expect(html).toContain('<th style="text-align:right">Val</th>');
    expect(html).toContain('<td style="text-align:right"><strong>bold</strong></td>');
    expect(html).toContain(
      '<td style="text-align:right"><a data-island="true" href="https://example.com#seen">site</a></td>',
    );
    expect(html).not.toContain(' align="');

    // Verify the static header and static body row were serialized as HTML rather than React cell trees.
    const staticHtmlElements: Array<string> = [];
    const collectStaticHtml = (node: ReactNode): void => {
      if (Array.isArray(node)) {
        for (const item of node) collectStaticHtml(item);
        return;
      }
      if (!isValidElement<Record<string, unknown>>(node)) return;
      if (node.props.dangerouslySetInnerHTML !== undefined && typeof node.type === "string") {
        staticHtmlElements.push(node.type);
      }
      collectStaticHtml(node.props.children as ReactNode);
    };
    collectStaticHtml(rendered);
    expect(staticHtmlElements).toContain("tr");
    expect(staticHtmlElements).not.toContain("tbody");
    expect(staticHtmlElements).not.toContain("thead");
  });

  it("drops untrusted table cell align values to prevent CSS injection", () => {
    const { tree } = renderer.parse(
      '<table><tr><td align="left;position:fixed;inset:0;z-index:99999;background:#fff">Session expired</td><td align="RIGHT">ok</td></tr></table>',
    );
    const rendered = renderHastWithIslands(tree, {
      components: {
        table: ({ children }) => <table>{children}</table>,
      },
      isContainerIsland: (node) => node.tagName === "table",
      isIsland: () => false,
      staticElement: (node) => node,
      variant: "0",
      islandInputs: [],
    });

    const html = renderToStaticMarkup(rendered);
    expect(html).toContain("<td>Session expired</td>");
    expect(html).toContain('<td style="text-align:right">ok</td>');
    expect(html).not.toContain("position:fixed");
    expect(html).not.toContain(' align="');
  });
});
