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

function renderFootnoteSegment(segment: ReturnType<typeof splitPullRequestBody>[number]) {
  if (segment.kind !== "markdown") return { anchors: [] as Array<[unknown, unknown]>, text: "" };
  const tree = wordsHast(segment.text, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: segment.footnotes
      ? pullRequestFootnoteExtensions(undefined, segment.footnotes)
      : {},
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
}

describe("splitPullRequestBody", () => {
  it.each([
    ["caret-prefixed", "^release notes"],
    ["nonbreaking-space", "\u00a0"],
  ])("keeps a %s reference link across lifted video", (_kind, label) => {
    const video = "https://example.com/demo.mp4";
    const href = "https://example.com/notes";
    const body = `[Release notes][${label}]\n\n${video}\n\n[${label}]: ${href}`;
    const expectedLinks = [["Release notes", href, undefined]];
    expect(links(body).filter(([text]) => text === "Release notes")).toEqual(expectedLinks);

    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "attachment", "markdown"]);
    const first = segments[0];
    expect(first?.kind === "markdown" ? links(first.text) : []).toEqual(expectedLinks);
  });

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

  it.each([
    ["escaped opening bracket", "a\\[b"],
    ["escaped closing bracket", "a\\]b"],
    ["escaped trailing backslash", "a\\\\"],
  ])("keeps a footnote with an %s across lifted video", (_kind, label) => {
    const body = [
      `See[^${label}].`,
      "https://github.com/user-attachments/assets/a.mp4",
      `[^${label}]: note`,
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => [segment.kind, segment.footnotes])).toEqual([
      ["markdown", "omit"],
      ["attachment", undefined],
      ["markdown", undefined],
      ["markdown", "only"],
    ]);
    const render = (segment: (typeof segments)[number]) => {
      if (segment.kind !== "markdown") return { refs: [], text: "" };
      const tree = wordsHast(segment.text, {
        math: false,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: segment.footnotes
          ? pullRequestFootnoteExtensions(undefined, segment.footnotes)
          : {},
      });
      const refs: Array<unknown> = [];
      let text = "";
      const visit = (node: Root | Element) => {
        for (const child of node.children) {
          if (child.type === "text") text += child.value;
          if (child.type !== "element") continue;
          if (child.tagName === "a" && child.properties.dataFootnoteRef !== undefined) {
            refs.push(child.properties.href);
          }
          visit(child);
        }
      };
      visit(tree);
      return { refs, text };
    };
    expect(render(segments[0]!).refs).toEqual(["#user-content-fn-1"]);
    expect(render(segments[3]!).text).toContain("note");
  });

  it("ignores fenced footnote text after a leading BOM when numbering across lifted video", () => {
    const body = [
      "\uFEFF```\n[^b] fake\n```",
      "https://github.com/user-attachments/assets/a.mp4",
      "First[^a] then[^b].",
      "[^a]: note a\n[^b]: note b",
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
    expect(renderFootnoteSegment(segments[2]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(segments.map((segment) => [segment.kind, segment.footnotes])).toEqual([
      ["markdown", undefined],
      ["attachment", undefined],
      ["markdown", "omit"],
      ["markdown", "only"],
    ]);
    expect(renderFootnoteSegment(segments[0]!).anchors).toEqual([]);
    const notes = renderFootnoteSegment(segments[3]!);
    expect(notes.anchors.map(([, href]) => href)).toEqual([
      "#user-content-fnref-1",
      "#user-content-fnref-2",
    ]);
    expect(notes.text.indexOf("note a")).toBeLessThan(notes.text.indexOf("note b"));
  });

  it("keeps mid-document U+FEFF literal when numbering footnotes across lifted videos", () => {
    const body = [
      "https://github.com/user-attachments/assets/a.mp4",
      "\uFEFF    First[^b].",
      "Second[^a].",
      "https://github.com/user-attachments/assets/b.mp4",
      "Again[^b].",
      "[^a]: note a\n[^b]: note b",
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => [segment.kind, segment.footnotes])).toEqual([
      ["attachment", undefined],
      ["markdown", "omit"],
      ["attachment", undefined],
      ["markdown", "omit-seeded"],
      ["markdown", "only"],
    ]);
    expect(renderFootnoteSegment(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnoteSegment(segments[3]!).anchors).toEqual([
      ["user-content-user-content-fnref-1-2", "#user-content-fn-1"],
    ]);
    const notes = renderFootnoteSegment(segments[4]!);
    expect(notes.anchors.map(([, href]) => href)).toEqual([
      "#user-content-fnref-1",
      "#user-content-fnref-1-2",
      "#user-content-fnref-2",
    ]);
    expect(notes.text.indexOf("note b")).toBeLessThan(notes.text.indexOf("note a"));
  });

  it("renders a body whose footnote seeds pass the budget as one document", () => {
    const body = Array.from({ length: 400 }, () => "x[^a][^a][^a]\n\nhttps://example.com/demo.mp4")
      .concat("[^a]: note")
      .join("\n\n");
    expect(splitPullRequestBody(body).map((segment) => segment.kind)).toEqual(["markdown"]);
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
  it("renders GitHub emoji shortcodes in prose and leaves code literal", () => {
    const extensions = pullRequestMarkdownExtensions({
      provider: "github",
      url: "https://github.com/team/repo/pull/8",
    });
    const tree = wordsHast("Ship it :tada: :+1: `:tada:`", {
      math: false,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions,
    });
    const text = (node: Root | Element | Root["children"][number]): string => {
      if (node.type === "text") return node.value;
      if (node.type === "element" && node.tagName === "code") {
        return `\`${node.children.map(text).join("")}\``;
      }
      return "children" in node ? node.children.map(text).join("") : "";
    };
    expect(text(tree)).toBe("Ship it 🎉 👍 `:tada:`");
  });
});

describe("pullRequestCommentPreview", () => {
  it.each([
    ["<!-- hidden -->\n> [!WARNING]\n**Guard** [this](https://example.com).", "Guard this."],
    [
      '<a href="https://example.com"><img src="badge.svg" /></a>\n<strong>Tasks keep the wrong computer</strong>',
      "Tasks keep the wrong computer",
    ],
    [
      "<details><summary>Review &amp; fixes</summary><p>First<br>Second</p></details>",
      "Review & fixes First Second",
    ],
    ['<p title="value > limit">Keep <strong>this</strong> readable.</p>', "Keep this readable."],
    [
      "Use `<div>` and `Promise<void>`.\n\n```html\n<span>example</span>\n```",
      "Use <div> and Promise<void>. <span>example</span>",
    ],
    ["![badge](https://example.com/badge.svg) **Review**", "badge Review"],
    ["```md\n[!TIP]\n> [!WARNING]\n```\n\n    [!NOTE]", "[!TIP] > [!WARNING] [!NOTE]"],
    [
      "Review :codex-file-citation{purpose='output'} safely.",
      "Review :codex-file-citation{purpose='output'} safely.",
    ],
    [":codex-followup[Prepare **print** version]", ":codex-followup[Prepare **print** version]"],
    ["Approved :thumbsup: `:warning:`", "Approved 👍 :warning:"],
    ["Approved :thumbsup:", "Approved :thumbsup:", "gitlab"],
  ])("extracts readable text from %s", (body, expected, provider = "github") => {
    expect(pullRequestCommentPreview(body, provider)).toBe(expected);
  });
});
