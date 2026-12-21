import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeRendering,
  resolveNativeMarkdownSegments,
  splitNativeMarkdownImages,
} from "./markdownDocument";
const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

const split = (markdown: string) => splitNativeMarkdownImages(render(markdown));
const kinds = (markdown: string) => split(markdown).segments.map((segment) => segment.kind);

describe("bare URLs md4c does not link", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
    [
      "Preview: https://demo--app.example.xyz/path.",
      "Preview: <https://demo--app.example.xyz/path>.",
    ],
    [
      "| Link | Status |\n| --- | --- |\n| https://demo--app.example.xyz|live|",
      "| Link | Status |\n| --- | --- |\n| <https://demo--app.example.xyz>|live|",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    "Control: see https://github.com/pingdotgg/t3code here",
    "参考：<https://example.com>",
    "[demo](https://demo--app.example.xyz) and `https://demo--app.example.xyz`",
  ])("are left alone when md4c already decides them: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});

describe("splitNativeMarkdownImages", () => {
  // A Xiaomi HyperOS reply: rich text, three stacked portrait screenshots, then a blockquote.
  const stackedScreenshots = [
    "部署完成，截图如下：",
    "",
    "![运行结果](shot-1.png)",
    "![运行结果](shot-2.png)",
    "![运行结果](shot-3.png)",
    "",
    "> 已在小米 HyperOS 上验收。",
  ].join("\n");

  it("splits stacked standalone images out of the text around them", () => {
    const { segments, definitions } = split(stackedScreenshots);
    expect(segments.map((segment) => segment.kind)).toEqual([
      "markdown",
      "image",
      "image",
      "image",
      "markdown",
    ]);
    expect(definitions).toEqual([]);
    expect(segments[1]).toMatchObject({ href: "shot-1.png", alt: "运行结果", title: null });
    expect(segments[2]).toMatchObject({ href: "shot-2.png" });
    expect(segments[3]).toMatchObject({ href: "shot-3.png" });
    expect(segments[0]?.kind === "markdown" ? segments[0].markdown : "").toContain(
      "部署完成，截图如下：",
    );
    expect(segments[4]?.kind === "markdown" ? segments[4].markdown : "").toContain(
      "> 已在小米 HyperOS 上验收。",
    );
  });

  it("resolves reference-style images and keeps the definitions in every later chunk", () => {
    const reference = [
      "先看 [指南][guide]。",
      "",
      "![截图][shot]",
      "",
      "后面还有 [指南][guide]。",
      "",
      "[shot]: /tmp/shot.png",
      "[guide]: https://example.com/guide",
    ].join("\n");
    const { segments, definitions } = split(reference);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "image", "markdown"]);
    expect(segments[1]).toMatchObject({
      raw: "![截图][shot]",
      href: "/tmp/shot.png",
      alt: "截图",
    });
    expect(definitions).toEqual(["[shot]: /tmp/shot.png", "[guide]: https://example.com/guide"]);
    const trailing = segments[2];
    expect(trailing?.kind === "markdown" ? trailing.markdown : "").toContain(
      "[shot]: /tmp/shot.png\n[guide]: https://example.com/guide\n\n",
    );
    expect(trailing?.kind === "markdown" ? trailing.markdown : "").toContain(
      "后面还有 [指南][guide]。",
    );
  });

  it("reports an empty alt and title as null, matching the native image block", () => {
    const { segments } = split("![](shot.png)");
    expect(segments).toEqual([
      { kind: "image", raw: "![](shot.png)", href: "shot.png", alt: null, title: null },
    ]);
  });

  it("drops a trailing definition-only slice after the last image", () => {
    const { segments, definitions } = split("![截图][shot]\n\n[shot]: /tmp/shot.png");
    expect(segments.map((segment) => segment.kind)).toEqual(["image"]);
    expect(definitions).toEqual(["[shot]: /tmp/shot.png"]);
  });

  it.each([
    ["blockquote", "> ![截图](shot.png)"],
    ["list", "- ![截图](shot.png)"],
    ["fenced code", "```md\n![截图](shot.png)\n```"],
    ["linked image", "[![截图](shot.png)](https://example.com)"],
    ["inline image with text", "before ![截图](shot.png) after"],
    ["unresolved image reference", "![截图][missing]"],
  ])("leaves %s inside the markdown", (_name, markdown) => {
    expect(kinds(markdown)).toEqual(["markdown"]);
  });

  it("returns the fast path for markdown without images", () => {
    expect(splitNativeMarkdownImages("纯文本，没有图片")).toEqual({
      segments: [{ kind: "markdown", markdown: "纯文本，没有图片", taskIndexOffset: 0 }],
      definitions: [],
    });
  });

  it("counts task list items in document order across split segments", () => {
    const tasks = [
      "- [ ] 第一步",
      "",
      "- [x] 第二步",
      "",
      "![截图](shot.png)",
      "",
      "- [ ] 第三步",
    ].join("\n");
    const { segments } = split(tasks);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "image", "markdown"]);
    expect(segments[0]).toMatchObject({ taskIndexOffset: 0 });
    expect(segments[2]).toMatchObject({ taskIndexOffset: 2 });
    const resolved = resolveNativeMarkdownSegments(split(tasks), () => "rendered");
    expect(resolved.map((segment) => segment.kind)).toEqual(["markdown", "image", "markdown"]);
    expect(resolved[2]).toMatchObject({ taskIndexOffset: 2 });
  });
});

describe("resolveNativeMarkdownSegments", () => {
  it("merges every declined image back into one markdown segment", () => {
    const fallback = "![截图][shot]\n\n文字段落\n\n[shot]: /tmp/shot.png";
    const resolved = resolveNativeMarkdownSegments(split(fallback), () => null);
    expect(resolved).toHaveLength(1);
    const segment = resolved[0];
    expect(segment).toMatchObject({ kind: "markdown", taskIndexOffset: 0 });
    expect(segment?.kind === "markdown" ? segment.markdown : "").toContain("![截图][shot]");
    expect(segment?.kind === "markdown" ? segment.markdown : "").toContain("文字段落");
    expect(segment?.kind === "markdown" ? segment.markdown : "").toContain("[shot]: /tmp/shot.png");
  });

  it("restores definitions a dropped definition-only slice held before the image", () => {
    const fallback = "[shot]: /tmp/shot.png\n\n![截图][shot]\n\n文字段落";
    const resolved = resolveNativeMarkdownSegments(split(fallback), () => null);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toEqual({
      kind: "markdown",
      markdown: "[shot]: /tmp/shot.png\n\n![截图][shot]\n\n文字段落",
      taskIndexOffset: 0,
    });
  });

  it("restores a dropped definition even when a code block repeats its text", () => {
    // A hand-built split skips the chunk-level prepend, leaving a chunk that only *mentions*
    // the definition inside a fence while the declined image still needs the real one.
    const resolved = resolveNativeMarkdownSegments(
      {
        segments: [
          {
            kind: "image",
            raw: "![截图][shot]",
            href: "/tmp/shot.png",
            alt: "截图",
            title: null,
          },
          {
            kind: "markdown",
            markdown: "```md\n[shot]: /tmp/shot.png\n```\n\n文字段落",
            taskIndexOffset: 0,
          },
        ],
        definitions: ["[shot]: /tmp/shot.png"],
      },
      () => null,
    );
    expect(resolved).toHaveLength(1);
    const markdown = resolved[0]?.kind === "markdown" ? resolved[0].markdown : "";
    // The fenced text is not a definition, so the chunk still needs the real one prepended.
    expect(markdown.startsWith("[shot]: /tmp/shot.png\n\n")).toBe(true);
    expect(markdown).toContain("![截图][shot]");
    expect(markdown).toContain("文字段落");
  });

  it("folds a declined image into the neighboring markdown chunk", () => {
    const partial = "![a](a.png)\n\n中间文字\n\n![b](b.png)";
    const resolved = resolveNativeMarkdownSegments(split(partial), (image) =>
      image.href === "a.png" ? "rendered" : null,
    );
    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toEqual({
      kind: "image",
      raw: "![a](a.png)",
      href: "a.png",
      image: "rendered",
    });
    expect(resolved[1]).toEqual({
      kind: "markdown",
      markdown: "中间文字\n\n![b](b.png)",
      taskIndexOffset: 0,
    });
  });

  it("keeps the fast-path markdown unchanged", () => {
    expect(resolveNativeMarkdownSegments(split("纯文本"), () => "rendered")).toEqual([
      { kind: "markdown", markdown: "纯文本", taskIndexOffset: 0 },
    ]);
  });
});
