import type { Element, Root } from "hast";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import {
  pullRequestCommentPreview,
  pullRequestFootnoteExtensions,
  pullRequestMarkdownExtensions,
  splitPullRequestBody,
  type PullRequestBodySegment,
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

function renderFootnotes(segment: PullRequestBodySegment) {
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
}

describe("splitPullRequestBody", () => {
  it("numbers footnotes when details is the entire body", () => {
    const body = [
      "<details>",
      "<summary>Videos</summary>",
      "",
      "Before[^a].",
      "",
      "https://example.com/demo.mp4",
      "",
      "After[^b].",
      "",
      "[^a]: First",
      "",
      "[^b]: Second",
      "",
      "</details>",
    ].join("\n");
    const segments = splitPullRequestBody(body);
    const details = segments[0];
    if (details?.kind !== "details") throw new Error("Missing details segment");
    expect(renderFootnotes(details.segments[0]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(details.segments[2]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(segments.at(-1)?.footnotes).toBe("only");
    expect(renderFootnotes(segments.at(-1)!).text).toMatch(/First.*Second/su);
  });

  it("numbers footnotes in details and the surrounding body in reading order", () => {
    const body = [
      "<details>",
      "<summary>Videos</summary>",
      "",
      "Before[^a].",
      "",
      "https://example.com/demo.mp4",
      "",
      "After[^b].",
      "",
      "</details>",
      "",
      "Outside[^a].",
      "",
      "[^a]: First",
      "",
      "[^b]: Second",
    ].join("\n");
    const segments = splitPullRequestBody(body);
    const details = segments[0];
    if (details?.kind !== "details") throw new Error("Missing details segment");
    expect(renderFootnotes(details.segments[0]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(details.segments[2]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1-2", "#user-content-fn-1"],
    ]);
    expect(segments.at(-1)?.footnotes).toBe("only");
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
    const rendered = segments.map(renderFootnotes);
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

  it("numbers a footnote cited in a media table cell where the cell sits", () => {
    const table = ["<table>", "<tr><td>", "", "Before[^a]", "", "</td><td>", ""];
    const video = ["https://example.com/after.mp4", "", "</td></tr>", "</table>", ""];
    const body = [...table, ...video, "Then[^b].", "", "[^a]: First", "", "[^b]: Second"];
    const segments = splitPullRequestBody(body.join("\n"));
    const cell = segments[0]?.kind === "table" ? segments[0].rows[0]![0]!.segments[0]! : null;
    expect(renderFootnotes(cell!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(segments[2]!).text).toMatch(/First.*Second/su);

    const cellOnly = [...table, ...video, "[^a]: First"].join("\n");
    expect(renderFootnotes(splitPullRequestBody(cellOnly).at(-1)!).text).toContain("First");

    // A body made solely of one HTML media table still stubs and numbers footnotes in its cells.
    const tableOnly = [
      ...table,
      "https://example.com/after.mp4\n\nAfter[^b]\n\n[^a]: First\n\n[^b]: Second",
      "",
      "</td></tr>",
      "</table>",
    ].join("\n");
    const tableOnlySegments = splitPullRequestBody(tableOnly);
    const tableOnlyRow = tableOnlySegments[0]?.kind === "table" ? tableOnlySegments[0].rows[0] : [];
    expect(renderFootnotes(tableOnlyRow![0]!.segments[0]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(tableOnlyRow![1]!.segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(tableOnlySegments.at(-1)!).text).toMatch(/First.*Second/su);

    // GitHub reads a cell with no blank lines as raw HTML, so it cites nothing.
    const raw = ["<table>", "<tr><td>Before[^a]</td><td>", "", ...video, "Then[^a] and[^b]."];
    const rawCell = splitPullRequestBody(
      [...raw, "", "[^a]: First", "", "[^b]: Second"].join("\n"),
    );
    expect(rawCell[0]?.kind === "table" && rawCell[0].rows[0]![0]!.segments[0]).toMatchObject({
      text: "Before[^a]",
    });
    expect(renderFootnotes(rawCell[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
  });

  it("keeps a media table cell in Markdown after lifted media", () => {
    const cell = (open: string) =>
      [
        `<table>\n<tr><td>${open}https://example.com/demo.mp4\nAfter[^a]\n\n</td></tr>\n</table>`,
        "Then[^b].",
        "[^a]: First",
        "[^b]: Second",
      ].join("\n\n");
    const segments = splitPullRequestBody(cell("\n\n"));
    const after = segments[0]?.kind === "table" ? segments[0].rows[0]![0]!.segments[1]! : null;
    expect(renderFootnotes(after!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(segments[2]!).text).toMatch(/First.*Second/su);

    // Without a blank line the cell stays raw HTML across the video.
    const raw = splitPullRequestBody(cell("\n"));
    expect(renderFootnotes(raw[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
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
    ["> [!WARNING]\\\n> **Guard** [this](https://example.com).", "Guard this."],
    [
      '<a href="https://example.com"><img src="badge.svg" /></a>\n<strong>Tasks keep the wrong computer</strong>',
      "Tasks keep the wrong computer",
    ],
    [
      ":bulb: *Suggestion:* keep `:bulb:` and :custom_team_icon:",
      "💡 Suggestion: keep :bulb: and :custom_team_icon:",
      "gitlab",
    ],
    ["Guard the null case[^1].\n\n[^1]: Seen in production logs.", "Guard the null case."],
    ['Linux<img src="linux.svg">Windows', "Linux Windows"],
    ['Fixed.<img alt="Screenshot" src="a.png">Done', "Fixed. Screenshot Done"],
    ["Cache holds 10<sup>6</sup> entries, not 106.", "Cache holds 10⁶ entries, not 106."],
    ["Timeout is 10<sup>-3</sup> s; store H<sub>2</sub>O.", "Timeout is 10⁻³ s; store H₂O."],
    ["See note<sup>[2](#n2)</sup> and Q<sup>th</sup>.", "See note2 and Qth."],
    ["- [x] Ran the tests\n- [ ] Update the docs", "[x] Ran the tests [ ] Update the docs"],
  ])("extracts readable text from %s", (body, expected, provider = "github") => {
    expect(pullRequestCommentPreview(body, provider)).toBe(expected);
  });
});
