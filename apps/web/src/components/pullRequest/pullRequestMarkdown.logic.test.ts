import type { Element, Root } from "hast";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import {
  pullRequestCommentPreview,
  pullRequestFootnoteExtensions,
  pullRequestMarkdownExtensions,
  splitPullRequestBody,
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

describe("splitPullRequestBody", () => {
  it("numbers footnotes across lifted video once, from one trailing section", () => {
    const body = [
      "See[^a].",
      "https://example.com/demo.mp4",
      "    npm test",
      "Also[^b] and[^a] [docs](https://example.com).",
      "> [^a]: First note",
      "- [^b]: Second note",
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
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

describe("pullRequestMarkdownExtensions", () => {
  it("links the host's references in prose and leaves links and code alone", () => {
    expect(links("Fixes #12 in **abcdef1**. [#13](https://example.com) `#14`")).toEqual([
      ["#12", "https://github.com/team/repo/issues/12", "reference"],
      ["abcdef1", "https://github.com/team/repo/commit/abcdef1", "commit"],
      ["#13", "https://example.com", undefined],
    ]);
  });
});

describe("forge Markdown", () => {
  // Hosts strike `~one~`; only chat keeps a single tilde as text.
  it.each([
    ["a GitHub change request", { provider: "github", url: "https://github.com/team/repo/pull/8" }],
    [
      "a GitLab change request",
      { provider: "gitlab", url: "https://gitlab.com/team/repo/-/merge_requests/8" },
    ],
    ["an unrecognized URL", { provider: "github", url: "https://example.com/nothing" }],
    ["no change request", null],
  ])("strikes a single tilde pair for %s", (_name, changeRequest) => {
    const extensions = pullRequestMarkdownExtensions(changeRequest);
    for (const each of [extensions, pullRequestFootnoteExtensions(extensions, "omit")]) {
      const tree = wordsHast("this is ~old~ text", {
        math: false,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: each,
      });
      expect(JSON.stringify(tree)).toContain('"tagName":"del"');
    }
  });

  it("strikes a single tilde pair in a body rendered outside a change request", () => {
    expect(pullRequestFootnoteExtensions(undefined, "omit").singleTilde).toBe(true);
  });

  it.each(["github", "gitlab"])("drops struck tildes from a %s comment preview", (provider) => {
    expect(pullRequestCommentPreview("this is ~old~ text", provider)).toBe("this is old text");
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
