import { splitPullRequestBody } from "@t3tools/client-runtime/pull-request-markdown";
import type { Element, Root } from "hast";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import { pullRequestAttachmentFromNode } from "~/markdown/pullRequestMedia";
import {
  pullRequestCommentPreview,
  pullRequestFootnoteExtensions,
  pullRequestInlineMediaExtensions,
  pullRequestMarkdownExtensions,
  withPullRequestFootnotes,
} from "./pullRequestMarkdown.logic";

function links(markdown: string) {
  const extensions = pullRequestMarkdownExtensions({
    provider: "github",
    url: "https://github.com/team/repo/pull/8",
  });
  const tree = wordsHast(markdown, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions,
  });
  const found: Array<[string, unknown, unknown]> = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "a") {
        const label = child.children[0];
        found.push([
          label?.type === "text" ? label.value : "",
          child.properties.href,
          child.properties.dataPullRequestAutolink,
        ]);
      }
      visit(child);
    }
  };
  visit(tree);
  return found;
}

describe("withPullRequestFootnotes", () => {
  it("numbers footnotes across lifted video once, from one trailing section", () => {
    const body = [
      "See[^a].",
      "https://example.com/demo.mp4",
      "    npm test",
      "Also[^b] and[^a] [docs](https://example.com).",
      "> [^a]: First note",
      "- [^b]: Second note",
    ].join("\n\n");
    const segments = withPullRequestFootnotes(body, splitPullRequestBody(body));
    expect(segments.map((segment) => [segment.kind, segment.footnotes])).toEqual([
      ["markdown", "omit"],
      ["attachment", undefined],
      ["markdown", "omit-seeded"],
      ["markdown", "only"],
    ]);
    const rendered = segments.map((segment) => {
      if (segment.kind !== "markdown") return { anchors: [], text: "" };
      const tree = wordsHast(segment.text, {
        math: false,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: pullRequestFootnoteExtensions(undefined, segment.footnotes!),
      });
      const anchors: Array<[unknown, unknown]> = [];
      let text = "";
      const visit = (node: Root | Element) => {
        for (const child of node.children) {
          if (child.type === "text") text += child.value;
          if (child.type !== "element") continue;
          if (child.tagName === "a") anchors.push([child.properties.id, child.properties.href]);
          visit(child);
        }
      };
      visit(tree);
      return { anchors, text };
    });
    expect(rendered[0]!.anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(rendered[2]!.anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
      ["user-content-user-content-fnref-1-2", "#user-content-fn-1"],
      [undefined, "https://example.com"],
    ]);
    expect(rendered[2]!.text).toContain("npm test");
    expect(rendered[3]!.anchors.map(([, href]) => href)).toEqual([
      "#user-content-fnref-1",
      "#user-content-fnref-1-2",
      "#user-content-fnref-2",
    ]);
    expect(rendered[3]!.text).toContain("First note");
    expect(rendered[3]!.text).toContain("Second note");

    const after = segments[2];
    const offset =
      after?.kind === "markdown" ? after.sourceOffset + after.text.indexOf("Also") : -1;
    expect(offset).toBe(body.indexOf("Also"));
  });
});

describe("inline PR media", () => {
  it("lifts only standalone media links and retains footnotes and task positions in the same tree", () => {
    const media = "https://example.com/demo.mp4";
    const signedMedia = `${media}?token=abc_`;
    const body = [
      "Before[^note].",
      `[**Demo**][video]\nAfter the demo.`,
      `${signedMedia}\nAfter the signed demo.`,
      "- [ ] Verify playback",
      `See [the recording](${media}) for context.\n\n\`\`\`md\n${media}\n\`\`\``,
      `[video]: ${media}\n[^note]: First note`,
    ].join("\n\n");
    const tree = wordsHast(body, {
      math: false,
      breaks: true,
      escapeHtml: false,
      insights: false,
      extensions: pullRequestInlineMediaExtensions(),
    });
    const blocks = tree.children.filter((node): node is Element => node.type === "element");
    expect(blocks.map((node) => node.tagName)).toEqual([
      "p",
      "div",
      "p",
      "div",
      "p",
      "ul",
      "p",
      "pre",
      "section",
    ]);
    expect(pullRequestAttachmentFromNode(blocks[1])).toEqual({
      kind: "attachment",
      media: "video",
      url: media,
      label: "Demo",
    });
    expect(blocks[2]?.children).toEqual([{ type: "text", value: "After the demo." }]);
    expect(pullRequestAttachmentFromNode(blocks[3])?.url).toBe(signedMedia);
    expect(blocks[4]?.children).toEqual([{ type: "text", value: "After the signed demo." }]);
    expect(
      blocks[5]?.children.find((node) => node.type === "element")?.position?.start.offset,
    ).toBe(body.indexOf("- [ ]"));
  });
});

describe("pullRequestMarkdownExtensions", () => {
  it("links the host's references in prose and leaves links and code alone", () => {
    expect(links("Fixes #12 in **abcdef1**. [#13](https://example.com) `#14`")).toEqual([
      ["#12", "https://github.com/team/repo/issues/12", "reference"],
      ["abcdef1", "https://github.com/team/repo/commit/abcdef1", "commit"],
      ["#13", "https://example.com", undefined],
    ]);
  });
});

describe("pullRequestCommentPreview", () => {
  it.each([
    ["<!-- hidden -->\n> [!WARNING]\n**Guard** [this](https://example.com).", "Guard this."],
    [
      '<a href="https://example.com"><img src="badge.svg" /></a>\n<strong>Tasks keep the wrong computer</strong>',
      "Tasks keep the wrong computer",
    ],
  ])("extracts readable text from %s", (body, expected, provider = "github") => {
    expect(pullRequestCommentPreview(body, provider)).toBe(expected);
  });
});
