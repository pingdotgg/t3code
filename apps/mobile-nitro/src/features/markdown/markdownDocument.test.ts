import {
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  INLINE_CODE_FILE_LINK_REGEX,
  isInlineCodeFileLink,
} from "@t3tools/shared/markdownLinks";
import { markdownWithProseFileLinks } from "@t3tools/shared/markdownProseFileLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  androidMathJson,
  extractInlineMarkdownImageUrls,
  inlineVideoLinks,
  markdownAppLink,
  markdownLinksJson,
  markdownLinkUrls,
  markdownParts,
  markdownPartsWithTemplates,
  markdownCitationRange,
  markdownWithMultilineFileLinks,
  markdownWithNativeAutolinks,
  markdownWithReadOnlyTasks,
  markdownWithHtmlImages,
  markdownWithoutFileLinks,
  markdownWithHtmlScriptNumbers,
  preparedMarkdown,
  rewriteInlineMarkdownImageUrls,
} from "./markdownDocument.ts";

it("locates the selected copy of repeated text across an image", () => {
  const parts = markdownParts("same\n\n![](https://example.com/a.png)\n\nsame");
  const range = markdownCitationRange(parts, 2, () => "same", 0, 4);
  expect(range).toEqual({ text: "same\nsame", start: 5, end: 9 });
});

it("keeps a badge above an image a link when its address comes after the image", () => {
  const [badge] = markdownParts(
    "[![CI][a]](https://x.dev) <kbd>x</kbd>\n\n![](https://x.dev/b.png)\n\n[a]: a.png",
  );
  expect(badge?.kind === "markdown" && preparedMarkdown(badge.text, false)).toContain(
    "[CI](https://x.dev) x",
  );
});

it("splits a reply around a saved template, keeping its links, images and quotes", () => {
  const directive =
    '::artifact-template{skill_name="artifact-template-memo" skill_directory="/skills/memo" display_name="Memo" artifact_kind="document"}';
  const fenced = `~~~\n${directive}\n~~~`;
  const parts = markdownPartsWithTemplates(
    `See [docs][d].\n\n${fenced}\n\n${directive}\n\n![](https://example.com/a.png)\n\n${directive}\nDone.\n\n[d]: https://example.com`,
  );
  expect(
    parts.map((part) => [part.line, part.kind === "markdown" ? part.text.trim() : part.kind]),
  ).toEqual([
    [0, `[d]: https://example.com\n\nSee [docs][d].\n\n${fenced}`],
    [6, "template"],
    [8, "image"],
    [10, "template"],
    [11, "[d]: https://example.com\n\nDone.\n\n[d]: https://example.com"],
  ]);
  expect(markdownCitationRange(parts, 4, () => "same", 0, 4)).toEqual({
    text: "same\nsame",
    start: 5,
    end: 9,
  });
});

it("keeps artifact tasks read-only without changing links or code examples", () => {
  const example = "\n\n~~~md\n- [ ] example\n~~~";
  expect(
    markdownWithReadOnlyTasks("- [ ] [Plan](https://example.com)\n  - [X] Done" + example),
  ).toBe("- ☐ [Plan](https://example.com)\n  - ☑ Done" + example);
});

describe("markdownWithHtmlScriptNumbers", () => {
  it("converts numeric sup and sub tags while preserving code, comments, attributes, and non-numeric markup", () => {
    const markdown = [
      "Cache holds 10<sup>6</sup> entries and H<sub>2</sub>O.",
      "Signed: 10<sup>-3</sup>, 10<sup>&minus;3</sup>, 10<sup>&plus;2</sup>, 10<sup>&#54;</sup>, x<SUB>12</SUB>.",
      'Unchanged: 10<sup>&amp;minus;3</sup>, 10<sup>&MINUS;3</sup>, note<sup>[2](#n2)</sup>, note<sup><a href="#n2">2</a></sup>, Q<sup>th</sup>, 10<sup>6</sub>, 10<sup/>6</sup>, 10\\<sup>6</sup>.',
      "In link and table: [10<sup>6</sup> rows](https://example.com) and | 10<sup>6</sup> |.",
      'In attributes: <a title="10<sup>6</sup>" href="https://example.com">10<sup>6</sup></a> and <img alt="10<sup>6</sup>" src="/a.png">.',
      "In code: `10<sup>6</sup>`, `` `10<sup>6</sup>` ``, and `multi\n10<sup>6</sup>\nline`.",
      "<!-- 10<sup>6</sup> -->",
      "```html",
      "10<sup>6</sup>",
      "```",
      "    10<sup>6</sup>",
    ].join("\n");
    const expected = [
      "Cache holds 10⁶ entries and H₂O.",
      "Signed: 10⁻³, 10⁻³, 10⁺², 10⁶, x₁₂.",
      'Unchanged: 10<sup>&amp;minus;3</sup>, 10<sup>&MINUS;3</sup>, note<sup>[2](#n2)</sup>, note<sup><a href="#n2">2</a></sup>, Q<sup>th</sup>, 10<sup>6</sub>, 10<sup/>6</sup>, 10\\<sup>6</sup>.',
      "In link and table: [10⁶ rows](https://example.com) and | 10⁶ |.",
      'In attributes: <a title="10<sup>6</sup>" href="https://example.com">10⁶</a> and <img alt="10<sup>6</sup>" src="/a.png">.',
      "In code: `10<sup>6</sup>`, `` `10<sup>6</sup>` ``, and `multi\n10<sup>6</sup>\nline`.",
      "<!-- 10<sup>6</sup> -->",
      "```html",
      "10<sup>6</sup>",
      "```",
      "    10<sup>6</sup>",
    ].join("\n");
    expect(markdownWithHtmlScriptNumbers(markdown)).toBe(expected);
    for (const nativeAutolinks of [true, false]) {
      expect(preparedMarkdown("10<sup>6</sup> and H<sub>2</sub>O", nativeAutolinks)).toBe(
        "10⁶ and H₂O",
      );
    }
  });

  it("preserves link destinations, titles, reference definitions, comments with fences or indented closers, and multiline HTML attributes", () => {
    expect(
      markdownWithHtmlScriptNumbers(
        [
          '[10<sup>6</sup>](https://example.com/?q=<sup>6</sup> "10<sup>6</sup>")',
          "[search](https://example.com/ '10<sup>6</sup>') and [p](https://example.com/ (10<sup>6</sup>))",
          '[search](\nhttps://example.com/?q=<sup>6</sup>\n"10<sup>6</sup>"\n)',
          "[10<sup>6</sup>][<sup>6</sup>]",
          "",
          '[<sup>6</sup>]: https://example.com/?q=<sup>6</sup> "10<sup>6</sup>"',
          '[ref]:\n  https://example.com/?q=<sup>6</sup>\n  "10<sup>6</sup>"',
        ].join("\n"),
      ),
    ).toBe(
      [
        '[10⁶](https://example.com/?q=<sup>6</sup> "10<sup>6</sup>")',
        "[search](https://example.com/ '10<sup>6</sup>') and [p](https://example.com/ (10<sup>6</sup>))",
        '[search](\nhttps://example.com/?q=<sup>6</sup>\n"10<sup>6</sup>"\n)',
        "[10⁶][<sup>6</sup>]",
        "",
        '[<sup>6</sup>]: https://example.com/?q=<sup>6</sup> "10<sup>6</sup>"',
        '[ref]:\n  https://example.com/?q=<sup>6</sup>\n  "10<sup>6</sup>"',
      ].join("\n"),
    );

    expect(markdownWithHtmlScriptNumbers("<!--\n```\n-->\n10<sup>6</sup>")).toBe(
      "<!--\n```\n-->\n10⁶",
    );
    expect(markdownWithHtmlScriptNumbers("<!--\n\n    -->\n\n10<sup>6</sup>")).toBe(
      "<!--\n\n    -->\n\n10⁶",
    );
    expect(markdownWithHtmlScriptNumbers("> <!--\n> ```\n> -->\n> 10<sup>6</sup>")).toBe(
      "> <!--\n> ```\n> -->\n> 10⁶",
    );
    expect(markdownWithHtmlScriptNumbers("```html\n<!--\n```\n10<sup>6</sup>")).toBe(
      "```html\n<!--\n```\n10⁶",
    );
    expect(
      markdownWithHtmlScriptNumbers(
        '<a title="\n10<sup>6</sup>\n" href="https://example.com">10<sup>6</sup></a>',
      ),
    ).toBe('<a title="\n10<sup>6</sup>\n" href="https://example.com">10⁶</a>');
    expect(
      markdownWithHtmlScriptNumbers(
        '<a\n  title="10<sup>6</sup>"\n  href="https://example.com">10<sup>6</sup></a>',
      ),
    ).toBe('<a\n  title="10<sup>6</sup>"\n  href="https://example.com">10⁶</a>');
    expect(markdownWithHtmlScriptNumbers("Compare x <a and\n10<sup>6</sup>")).toBe(
      "Compare x <a and\n10⁶",
    );
    expect(markdownWithHtmlScriptNumbers("10<sup @>6</sup>")).toBe("10<sup @>6</sup>");
    expect(markdownWithHtmlScriptNumbers('10<sup\nclass="x">6</sup> and 10<sup>7</sup>')).toBe(
      "10⁶ and 10⁷",
    );
    expect(markdownWithHtmlScriptNumbers('> 10<sup\n> class="x">6</sup> and 10<sup>7</sup>')).toBe(
      "> 10⁶ and 10⁷",
    );
    expect(markdownWithHtmlScriptNumbers("<!-- `\n-->\n10<sup>6</sup>\n`")).toBe(
      "<!-- `\n-->\n10⁶\n`",
    );
    expect(markdownWithHtmlScriptNumbers("<!-- comment -->\n    10<sup>6</sup>")).toBe(
      "<!-- comment -->\n    10<sup>6</sup>",
    );
    expect(markdownWithHtmlScriptNumbers("foo <!-- comment -->\n    10<sup>6</sup>")).toBe(
      "foo <!-- comment -->\n    10⁶",
    );
    expect(markdownWithHtmlScriptNumbers("- <!--\n-->\n\n    10<sup>6</sup>")).toBe(
      "- <!--\n-->\n\n    10<sup>6</sup>",
    );
    expect(markdownWithHtmlScriptNumbers("> <!--\n10<sup>6</sup>")).toBe("> <!--\n10⁶");
    expect(
      markdownWithHtmlScriptNumbers("[10<sup>6</sup>]\n\n<!--\n\n[10<sup>6</sup>]: /hidden\n-->"),
    ).toBe("[10⁶]\n\n<!--\n\n[10<sup>6</sup>]: /hidden\n-->");
    expect(markdownWithHtmlScriptNumbers("- text <!--\n10<sup>6</sup> -->")).toBe(
      "- text <!--\n10<sup>6</sup> -->",
    );
    expect(markdownWithHtmlScriptNumbers("Intro <!--\n~~~\n-->\n`10<sup>6</sup>\nmore`")).toBe(
      "Intro <!--\n~~~\n-->\n`10<sup>6</sup>\nmore`",
    );
    expect(markdownWithHtmlScriptNumbers("Intro <!--\n```\n-->\n`10<sup>6</sup>\nmore`")).toBe(
      "Intro <!--\n```\n-->\n`10<sup>6</sup>\nmore`",
    );
    expect(markdownWithHtmlScriptNumbers("Use `<!--` here\n~~~\n`\n~~~\n10<sup>6</sup>\n`")).toBe(
      "Use `<!--` here\n~~~\n`\n~~~\n10⁶\n`",
    );
    expect(
      markdownWithHtmlScriptNumbers("Literal \\<!-- here\n~~~\n`\n~~~\n10<sup>6</sup>\n`"),
    ).toBe("Literal \\<!-- here\n~~~\n`\n~~~\n10⁶\n`");
    expect(
      markdownWithHtmlScriptNumbers(
        "Use `multi\ntext <!--\nend`\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`",
      ),
    ).toBe("Use `multi\ntext <!--\nend`\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`");
    expect(
      markdownParts(
        "Use `multi\ntext <!--\nend`\n~~~\n`\n~~~\n![alt](https://example.com/a.png)\n`",
      ).filter((part) => part.kind === "image"),
    ).toEqual([
      { kind: "image", line: 6, image: { alt: "alt", url: "https://example.com/a.png" } },
    ]);
    expect(
      markdownWithHtmlScriptNumbers(
        '<span title="<!--">example</span>\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`',
      ),
    ).toBe('<span title="<!--">example</span>\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`');
    expect(
      markdownWithHtmlScriptNumbers(
        "[x](https://example.com/<!--)\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`",
      ),
    ).toBe("[x](https://example.com/<!--)\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`");
    expect(
      markdownWithHtmlScriptNumbers(
        '<span title="<!--">example</span>\n`10<sup>6</sup>\n-->\nmore`',
      ),
    ).toBe('<span title="<!--">example</span>\n`10<sup>6</sup>\n-->\nmore`');
    expect(markdownWithHtmlScriptNumbers("Intro <!--\n\n10<sup>6</sup>")).toBe("Intro <!--\n\n10⁶");
    expect(markdownWithHtmlScriptNumbers("Intro <!--\n~~~\n-->\n~~~\n10<sup>6</sup>")).toBe(
      "Intro <!--\n~~~\n-->\n~~~\n10⁶",
    );
    expect(
      markdownWithHtmlScriptNumbers(
        "Use `multi\n<!--\nend`\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`",
      ),
    ).toBe("Use `multi\n<!--\nend`\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`");
    expect(
      markdownWithHtmlScriptNumbers("<!-- closed --> <!--\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`"),
    ).toBe("<!-- closed --> <!--\n~~~\n-->\n~~~\n`10<sup>6</sup>\nmore`");
    const refLinks = [
      "![<sup>6</sup>][]",
      "![<sup>6</sup>]",
      "[10<sup>6</sup>][]",
      "[10<sup>6</sup>]",
      "[10<sup>6</sup>](https://inline.example)",
      "[10<sup>6</sup>][<sup>6</sup>]",
      "",
      "[<sup>6</sup>]: /plot.png",
      "[10<sup>6</sup>]: https://example.com",
    ].join("\n");
    const convertedRefs = markdownWithHtmlScriptNumbers(refLinks);
    expect(convertedRefs).toBe(
      [
        "![<sup>6</sup>][]",
        "![<sup>6</sup>]",
        "[10<sup>6</sup>][]",
        "[10<sup>6</sup>]",
        "[10⁶](https://inline.example)",
        "[10⁶][<sup>6</sup>]",
        "",
        "[<sup>6</sup>]: /plot.png",
        "[10<sup>6</sup>]: https://example.com",
      ].join("\n"),
    );
    expect(markdownParts(convertedRefs).filter((part) => part.kind === "image")).toEqual([
      { kind: "image", line: 0, image: { alt: "<sup>6</sup>", url: "/plot.png" } },
      { kind: "image", line: 1, image: { alt: "<sup>6</sup>", url: "/plot.png" } },
    ]);
    for (const nativeAutolinks of [true, false]) {
      expect(
        preparedMarkdown("[search](https://example.com/?q=<sup>6</sup>)", nativeAutolinks),
      ).toBe("[search](https://example.com/?q=<sup>6</sup>)");
    }
  });
});

describe("markdownWithNativeAutolinks", () => {
  it("wraps bare URLs whose host md4c rejects, like a preview-branch `--` host", () => {
    expect(
      markdownWithNativeAutolinks("The demo at (https://demo--app.labs.example.xyz/a_(b)) runs."),
    ).toBe("The demo at (<https://demo--app.labs.example.xyz/a_(b)>) runs.");
    expect(markdownWithNativeAutolinks("**https://demo--app.example.xyz**; then")).toBe(
      "**<https://demo--app.example.xyz>**; then",
    );
    expect(markdownWithNativeAutolinks("Siehe https://de.example.org/wiki/Straße.")).toBe(
      "Siehe <https://de.example.org/wiki/Straße>.",
    );
  });

  it.each([
    "See `curl https://demo--app.example.xyz` here",
    "```\nhttps://demo--app.example.xyz\n```",
    "[docs](https://demo--app.example.xyz) and [https://demo--app.example.xyz now](u)",
    "<https://demo--app.example.xyz> as written",
  ])("leaves code and links alone: %s", (markdown) => {
    expect(markdownWithNativeAutolinks(markdown)).toBe(markdown);
  });
});

describe("markdownParts", () => {
  it("splits out images alone on a line, but not ones in code or lists", () => {
    const markdown = [
      "Before",
      "![shot](./shot.png)",
      "```",
      "![code](./code.png)",
      "```",
      "- ![listed](./listed.png)",
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: "Before" },
      { kind: "image", line: 1, image: { alt: "shot", url: "./shot.png" } },
      {
        kind: "markdown",
        line: 2,
        text: "```\n![code](./code.png)\n```\n- ![listed](./listed.png)",
      },
    ]);

    const listedExample = [
      "- ```markdown",
      "  ![code](./code.png)",
      "  ```",
      "![after](./after.png)",
    ].join("\n");
    expect(markdownParts(listedExample).map((part) => part.kind)).toEqual(["markdown", "image"]);

    // A fence left of the item's content column ends the item and opens a new code block.
    const outdentedFence = ["- ```", "  sample", "```", "![code](./code.png)", "```"].join("\n");
    expect(markdownParts(outdentedFence).map((part) => part.kind)).toEqual(["markdown"]);

    // An unclosed list fence ends with its list item.
    const leftList = ["- ```md", "    example", "", "![outside](./outside.png)"].join("\n");
    expect(markdownParts(leftList).map((part) => part.kind)).toEqual(["markdown", "image"]);
    expect(extractInlineMarkdownImageUrls(leftList)).toEqual(["./outside.png"]);
    expect(
      rewriteInlineMarkdownImageUrls(leftList, new Map([["./outside.png", "https://signed"]])),
    ).toContain("![outside](<https://signed>)");
  });

  it("splits consecutive absolute-path images directly under a heading/caption line", () => {
    const markdown = [
      "**Duo Landscape Timeline — Before vs After**",
      "![Before: Duo Landscape](/Users/julius/.t3/scratch/before.png)",
      "![After: Duo Landscape](/Users/julius/.t3/scratch/after.png)",
      "",
      "Follow-up text.",
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: "**Duo Landscape Timeline — Before vs After**" },
      {
        kind: "image",
        line: 1,
        image: { alt: "Before: Duo Landscape", url: "/Users/julius/.t3/scratch/before.png" },
      },
      {
        kind: "image",
        line: 2,
        image: { alt: "After: Duo Landscape", url: "/Users/julius/.t3/scratch/after.png" },
      },
      { kind: "markdown", line: 3, text: "\nFollow-up text." },
    ]);
  });

  it("splits multiple images on the same line, trailing images after prose, and HTML img tags", () => {
    const markdown = [
      "![Before](/tmp/before.png) ![After](/tmp/after.png)",
      "Result: ![Shot](file:///Users/julius/shot(1).png)",
      '<img title="More > less" src="/Users/julius/html.png" alt="HTML Shot" />',
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "image", line: 0, image: { alt: "Before", url: "/tmp/before.png" } },
      { kind: "image", line: 0, slot: 1, image: { alt: "After", url: "/tmp/after.png" } },
      { kind: "markdown", line: 1, text: "Result:" },
      { kind: "image", line: 1, image: { alt: "Shot", url: "file:///Users/julius/shot(1).png" } },
      { kind: "image", line: 2, image: { alt: "HTML Shot", url: "/Users/julius/html.png" } },
    ]);

    // A `>` inside a quoted attribute does not end the tag, in a list item either.
    const listed = `- <img title='a > b' src="/tmp/a.png" data-by=it's alt="Shot"> after`;
    expect(extractInlineMarkdownImageUrls(listed)).toEqual(["/tmp/a.png"]);
    expect(
      rewriteInlineMarkdownImageUrls(listed, new Map([["/tmp/a.png", "https://signed"]])),
    ).toBe("- ![Shot](<https://signed>) after");

    // In a table cell the native renderer would show the raw tag.
    expect(
      markdownWithHtmlImages(
        '| <img src="https://x.dev/a.png?a=1&amp;b=2" width="180"> | <img alt="B|C" src="/b.png"> |',
      ),
    ).toBe("| ![](<https://x.dev/a.png?a=1&b=2>) | ![B\\|C](</b.png>) |");
    expect(
      markdownParts(markdownWithHtmlImages('<img src="https://x.dev/a.png?a=1&amp;b=2">')),
    ).toEqual([{ kind: "image", line: 0, image: { alt: "", url: "https://x.dev/a.png?a=1&b=2" } }]);
  });

  it("resolves reference-style images and preserves linked badges and mid-sentence inline images", () => {
    const markdown = [
      "![Ref Shot][shot]",
      "[![Build](https://img.shields.io/badge/build-passing-green)](https://ci.example.com)",
      "Look at ![inline](./dot.png) inside prose.",
      "",
      "[shot]: /Users/julius/ref.png",
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "image", line: 0, image: { alt: "Ref Shot", url: "/Users/julius/ref.png" } },
      {
        kind: "markdown",
        line: 1,
        text: [
          "[![Build](https://img.shields.io/badge/build-passing-green)](https://ci.example.com)",
          "Look at ![inline](./dot.png) inside prose.",
          "",
          "[shot]: /Users/julius/ref.png",
        ].join("\n"),
      },
    ]);
  });

  it("handles angle-bracketed paths with spaces, titles, and CRLF line endings", () => {
    const markdown = '  ![My Shot](</Users/julius/My Shots/a.png> "Title")\\\r\nNext line';
    expect(markdownParts(markdown)).toEqual([
      { kind: "image", line: 0, image: { alt: "My Shot", url: "/Users/julius/My Shots/a.png" } },
      { kind: "markdown", line: 1, text: "Next line" },
    ]);
  });
});

describe("inline markdown image extraction and rewriting", () => {
  it("keeps factorial notation in math while resolving adjacent images", () => {
    const formula = "\\[\nn![x^n](f)\n\\]";
    const markdown = formula + "\n![plot](./plot.png)";
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: formula },
      { kind: "image", line: 3, image: { alt: "plot", url: "./plot.png" } },
    ]);
    expect(extractInlineMarkdownImageUrls(markdown)).toEqual(["./plot.png"]);
    expect(rewriteInlineMarkdownImageUrls(markdown, new Map([["f", "signed"]]))).toBe(markdown);
  });

  it("extracts and rewrites nested images in lists and tables without touching code", () => {
    const markdown = [
      "- ![Shot](/Users/julius/a.png)",
      "| ![Table](./b.png) | `![Ignored](/Users/julius/c.png)` |",
      "```md",
      "![Code](/Users/julius/d.png)",
      "```",
    ].join("\n");
    expect(extractInlineMarkdownImageUrls(markdown)).toEqual(["/Users/julius/a.png", "./b.png"]);
    const rewritten = rewriteInlineMarkdownImageUrls(
      markdown,
      new Map([
        ["/Users/julius/a.png", "http://127.0.0.1:4100/api/assets/signed-a"],
        ["./b.png", "http://127.0.0.1:4100/api/assets/signed-b"],
      ]),
    );
    expect(rewritten).toContain("- ![Shot](<http://127.0.0.1:4100/api/assets/signed-a>)");
    expect(rewritten).toContain("| ![Table](<http://127.0.0.1:4100/api/assets/signed-b>) |");
    expect(rewritten).toContain("`![Ignored](/Users/julius/c.png)`");
    expect(rewritten).toContain("![Code](/Users/julius/d.png)");

    const clips = [
      "    ![Demo](./clip.mp4)",
      "\t![Tab](./clip.mp4)",
      "",
      "Watch ![Demo](./clip.mp4) here. ![Demo](./clip.mp4)",
      "- ![](./clip.mp4)",
      "    - ![Nested](./clip.mp4)",
      "      ![More](./clip.mp4)",
      "`![Demo](./clip.mp4)` and [![Demo](./clip.mp4)](https://example.com)",
      "Try `video:\n![Demo](./clip.mp4)` then ![Demo](./clip.mp4) here.",
    ];
    expect(
      inlineVideoLinks(clips.join("\n"), new Map([["./clip.mp4", { name: "clip.mp4" }]])).text,
    ).toBe(
      [
        ...clips.slice(0, 3),
        "Watch [Demo](<./clip.mp4>) here. ![Demo](./clip.mp4)",
        "- [clip.mp4](<./clip.mp4>)",
        "    - [Nested](<./clip.mp4>)",
        "      [More](<./clip.mp4>)",
        clips[7],
        "Try `video:\n![Demo](./clip.mp4)` then [Demo](<./clip.mp4>) here.",
      ].join("\n"),
    );
    const sample = "Write ``example:\n![Demo](./clip.mp4)\nend``.";
    expect(markdownParts(sample)).toEqual([{ kind: "markdown", line: 0, text: sample }]);
    expect(extractInlineMarkdownImageUrls(sample)).toEqual([]);
  });

  it("routes escaped video links separately from authored URLs", () => {
    const raw = "https://example.com/a|b.mp4";
    const escaped = "https://example.com/a%7Cb.mp4";
    const videos = new Map([[raw, { name: "Demo" }]]);
    const list = `- ![Demo](${raw})`;
    const plain = inlineVideoLinks(list, videos);
    expect(plain.text).toBe(`- [Demo](<${escaped}>)`);
    expect(plain.targets.get(escaped)?.href).toBe(raw);

    videos.set(escaped, { name: "Second" });
    const browser = `[Browser](${escaped})`;
    const mixed = inlineVideoLinks(`${list} ![](${escaped}) ${browser}`, videos);
    const [first, second] = mixed.targets.keys();
    expect(mixed.text).toBe(`- [Demo](<${first}>) [Second](<${second}>) ${browser}`);
    expect([...mixed.targets.values()].map((target) => target.href)).toEqual([raw, escaped]);
    expect(mixed.targets.has(escaped)).toBe(false);

    const reference = inlineVideoLinks(
      `- ![Demo][clip]\n\n[Browser][clip]\n\n[clip]: ${escaped}`,
      new Map([[escaped, { name: "Demo" }]]),
    );
    const [alias] = reference.aliases;
    expect(reference.targets.has(escaped)).toBe(false);
    expect(reference.targets.get(alias!)?.href).toBe(escaped);
    expect(reference.text).toBe(`- [Demo](<${alias}>)\n\n[Browser][clip]\n\n[clip]: ${escaped}`);
  });

  it("keeps fenced images literal after a fence line with trailing text", () => {
    for (const fence of ["~~~", "```"]) {
      const markdown = [fence, `${fence}not-a-close`, "![code](./code.png)", fence].join("\n");
      expect(markdownParts(markdown)).toEqual([{ kind: "markdown", line: 0, text: markdown }]);
      expect(extractInlineMarkdownImageUrls(markdown)).toEqual([]);
      expect(
        rewriteInlineMarkdownImageUrls(markdown, new Map([["./code.png", "https://signed"]])),
      ).toBe(markdown);
    }
  });

  it("still opens a fence with an info string and closes it with trailing spaces", () => {
    const markdown = ["~~~md", "![code](./code.png)", "~~~ \t", "![shot](./shot.png)"].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: "~~~md\n![code](./code.png)\n~~~ \t" },
      { kind: "image", line: 3, image: { alt: "shot", url: "./shot.png" } },
    ]);
    expect(extractInlineMarkdownImageUrls(markdown)).toEqual(["./shot.png"]);
  });
});

describe("markdownLinksJson", () => {
  it("marks inline code and formatted app links as tappable without replacing their text", () => {
    const url = "/Applications/Foo.app";
    const color = "#0096af";
    for (const text of ["`/Applications/Foo.app`", "[**Launch**](/Applications/Foo.app)"]) {
      expect(JSON.parse(markdownLinksJson(text, color))).toEqual([
        { url, color, appLink: true, icon: "context-chip-icons/app-window.png", iconTint: color },
      ]);
    }
    expect([
      ...markdownLinkUrls("`/Applications/Foo XL.app` and `/Applications/tool run.sh`"),
    ]).toEqual(["/Applications/Foo XL.app"]);
    const icon = "https://host.test/icon.png";
    expect(markdownAppLink(url, color, icon)).toEqual({ url, color, appLink: true, icon });
  });

  it("turns file links and file path code spans into pills, leaving web links alone", () => {
    const entries = JSON.parse(
      markdownLinksJson(
        "See [the view](apps/web/src/View.tsx:12), `packages/shared/src/path.ts`, [report](sandbox:C:/Users/test/report.md#L7) and [docs](https://example.com).",
        "#0096af",
      ),
    );
    expect(
      entries.map((entry: { url: string; pill: { label: string } }) => entry.pill.label),
    ).toEqual(["View.tsx · L12", "report.md · L7", "path.ts"]);
    expect(entries[0].icon).toBe("file-icons/pierre_react.png");
    expect(entries[1].icon).toBe("file-icons/pierre_markdown.png");
  });

  it("pills root file names with a line suffix, not URL schemes", () => {
    const entries = JSON.parse(
      markdownLinksJson("See `Makefile:3`, `index.ts:3` and [mail](mailto:a@b.co).", "#0096af"),
    );
    expect(entries.map((entry: { pill: { label: string } }) => entry.pill.label)).toEqual([
      "Makefile · L3",
      "index.ts · L3",
    ]);
  });

  it("uses the default file icon for filenames matching Object.prototype keys", () => {
    const entries = JSON.parse(
      markdownLinksJson(
        "See [proto](src/foo.constructor) and [toString](src/toString).",
        "#0096af",
      ),
    );
    expect(entries.map((entry: { icon: string }) => entry.icon)).toEqual([
      "file-icons/pierre_default.png",
      "file-icons/pierre_default.png",
    ]);
  });

  it("leaves split drive paths as code on a host that cannot open them", () => {
    const markdown = "Open `C:\\Program\nFiles\\app\\a.exe` now";
    expect(markdownWithMultilineFileLinks(markdown, false)).toBe(markdown);
    expect(markdownWithMultilineFileLinks(markdown)).toContain("](<C:");
    expect(markdownLinksJson("Open `C:/src/app.ts` and `C:\\src\\app.ts`", "#0096af")).toBe("");
  });

  it("links file paths split across lines inside inline code spans and blockquotes", () => {
    const markdown = [
      "Open `/Users/me/Mobile",
      "Documents/spec.md` and:",
      "> Check `/Users/me/My",
      "> Folder/notes.md:10`",
      "```",
      "`/Users/me/Fenced",
      "Code/ignored.md`",
      "```",
    ].join("\n");
    const prepared = markdownWithMultilineFileLinks(markdown);
    expect(prepared).toContain(
      "[/Users/me/Mobile Documents/spec.md](</Users/me/Mobile Documents/spec.md>)",
    );
    expect(prepared).toContain(
      "[/Users/me/My Folder/notes.md:10](</Users/me/My Folder/notes.md:10>)",
    );
    expect(prepared).toContain("`/Users/me/Fenced\nCode/ignored.md`");
    const entries = JSON.parse(markdownLinksJson(prepared, "#0096af"));
    expect(entries.map((entry: { pill: { label: string } }) => entry.pill.label)).toEqual([
      "spec.md",
      "notes.md · L10",
    ]);
  });

  it("links bare file paths and file URLs in prose, as apps/mobile does", () => {
    const markdown = [
      "Saved to file:///home/user/a%20b.md and /home/user/c%20d.md, not /api/users.json.",
      "Kept: `/home/user/code.md`, [named](/home/user/named.md) and C:\\src\\app.ts",
      "```",
      "/home/user/fenced.md",
      "```",
    ].join("\n");
    const prepared = preparedMarkdown(markdown, false, false);
    expect(prepared).toBe(
      markdown
        .replace("file:///home/user/a%20b.md", "[$&](<$&>)")
        .replace("/home/user/c%20d.md", "[$&](</home/user/c%2520d.md>)"),
    );
    expect(preparedMarkdown(markdown, false)).toContain(
      "[C:\\\\src\\\\app.ts](<C:\\\\src\\\\app.ts>)",
    );
    const emphasized = "Saved **/home/user/report.md**.";
    expect(preparedMarkdown(emphasized, false, false)).toBe(
      "Saved **[/home/user/report.md](</home/user/report.md>)**.",
    );
    expect([...markdownLinkUrls(emphasized)]).toEqual(["/home/user/report.md"]);
    const formula = "$$\n\\text{saved at /home/user/report.md today}\n$$";
    expect(preparedMarkdown(formula, false, false)).toBe(formula);
    expect(preparedMarkdown("Saved /tmp/my_report.md.", false, false)).toBe(
      "Saved [/tmp/my_report.md](</tmp/my_report.md>).",
    );
    expect(preparedMarkdown("Saved /tmp/report.md with $x$.", false, false)).toBe(
      "Saved [/tmp/report.md](</tmp/report.md>) with $x$.",
    );
    const labels = (text: string) =>
      JSON.parse(markdownLinksJson(text, "#0096af")).map(
        (entry: { pill: { label: string } }) => entry.pill.label,
      );
    expect(labels(prepared)).toContain("a b.md");
    expect(labels(prepared)).toContain("c%20d.md");
    // The link menus read the message as written.
    expect([...markdownLinkUrls(markdown)]).toEqual(
      expect.arrayContaining(["file:///home/user/a%20b.md", "/home/user/c%2520d.md"]),
    );
  });
});

describe("a streaming reply", () => {
  it("keeps Android formula offsets in the full reply as a math fence closes", () => {
    const prefix = "🧮 $x^2$ costs $5 and $10.\n\nCode: `$y$`.\n\n";
    const open = prefix + "```math\n\\frac{1}{2}\n";
    const inline = { start: 3, end: 8, tex: "x^2", display: false };
    expect(JSON.parse(androidMathJson(open))).toEqual([inline]);
    const closed = open + "```";
    expect(JSON.parse(androidMathJson(closed + "\n\nDone"))).toEqual([
      inline,
      { start: prefix.length, end: closed.length, tex: "\\frac{1}{2}", display: true },
    ]);
  });

  const replies = {
    "file links, a fence and a path split across lines": [
      "See `src/index.ts` for details and [the implementation](/tmp/app.ts:12).",
      "```ts\nconst m = new Map<string, number>();\n\nconst path = `src/a.ts`;\n```",
      "Open `/Users/me/Mobile\nDocuments/spec.md` or https://example.com/a_b, then `src/index.ts`.",
    ].join("\n\n"),
    "a backtick an earlier block leaves open": [
      "A stray ` here.",
      "Open `/Users/me/Mobile\nDocuments/spec.md` and `src/a.ts`.",
      "Then `src/b.ts`.",
    ].join("\n\n"),
    "a URL in a tag an earlier block leaves open": [
      "Look at <a title=x",
      'href="https://example.com/a">this</a> and https://example.com/b.',
    ].join("\n\n"),
    "an HTML image": 'See <img src="/tmp/shot.png"> and `src/c.ts`.\n\nDone https://example.com/b.',
    "numeric superscripts, subscripts, and an HTML comment": [
      "Cache holds 10<sup>6</sup> entries and H<sub>2</sub>O.",
      "Timeout is 10<sup>&minus;3</sup> s and [10<sup>6</sup> rows](https://example.com).",
      "See `10<sup>6</sup>`, note<sup>[2](#n2)</sup>, and <!-- 10<sup>6</sup> -->.",
    ].join("\n\n"),
    "an HTML comment an earlier block leaves open": [
      "Note <!-- open comment",
      "10<sup>6</sup> stays literal --> and 10<sup>6</sup> converts.",
    ].join("\n\n"),
    "a fenced comment, indented comment closer, link destination, and multiline HTML attribute": [
      '<!--\n```\n-->\n10<sup>6</sup> and [10<sup>6</sup>](https://example.com/?q=<sup>6</sup> "10<sup>6</sup>").',
      "<!--",
      "    -->",
      '<a title="\n10<sup>6</sup>\n" href="https://example.com">10<sup>6</sup></a>.',
    ].join("\n\n"),
    "collapsed and shortcut reference images and links, comment backticks, and multiline sup tags":
      [
        "![<sup>6</sup>][]",
        "[10<sup>6</sup>][] and [10<sup>6</sup>] and [10<sup>6</sup>][<sup>6</sup>]",
        '<!-- `\n-->\n10<sup\nclass="x">6</sup>\n`',
        "<!-- comment -->\n    10<sup>6</sup>",
        "- <!--\n-->",
        "    10<sup>6</sup>",
        "[<sup>6</sup>]: /plot.png\n[10<sup>6</sup>]: https://example.com",
      ].join("\n\n"),
    "bare file paths": [
      "Saved /home/user/report.md and *file:///home/user/notes.md*.",
      "- then /tmp/out.json:3\n- and `/tmp/code.ts`",
      "Done with [a link](/tmp/linked.ts) and /tmp/last.md",
    ].join("\n\n"),
    "inline HTML, then a block of it":
      'See `src/c.ts`.\n\nPress <kbd>Ctrl</kbd><br>or <a href="https://example.com">read</a>.\n\n- a<br>b\n\nEnd <!-- x -->here.\n\n<p>Block</p>',
  };
  const cases = Object.entries(replies).flatMap(([name, reply]) =>
    [true, false].map((nativeAutolinks) => ({ name, reply, nativeAutolinks })),
  );

  it.each(cases)(
    "is prepared as it would be whole: $name (autolinks $nativeAutolinks)",
    ({ reply, nativeAutolinks }) => {
      for (let end = 0; end <= reply.length; end += 1) {
        const text = reply.slice(0, end);
        const whole = markdownWithProseFileLinks(
          markdownWithMultilineFileLinks(markdownWithoutFileLinks(text, nativeAutolinks)),
        );
        expect(preparedMarkdown(text, nativeAutolinks)).toBe(whole);
        expect([...markdownLinkUrls(whole)]).toEqual([
          ...new Set([
            ...extractMarkdownLinkHrefs(whole),
            ...extractInlineCodeSpans(whole).filter((span) =>
              isInlineCodeFileLink(span, INLINE_CODE_FILE_LINK_REGEX),
            ),
          ]),
        ]);
      }
    },
  );

  it("keeps the URLs of its finished blocks until the open block adds one", () => {
    const finished = "See `src/index.ts` and [the implementation](/tmp/app.ts:12).\n\n";
    const urls = markdownLinkUrls(`${finished}Next`);
    expect(markdownLinkUrls(`${finished}Next comes \`src/index.ts\``)).toBe(urls);
    expect([...markdownLinkUrls(`${finished}Next comes \`src/other.ts\``)]).toEqual([
      "/tmp/app.ts:12",
      "src/index.ts",
      "src/other.ts",
    ]);
  });
});

it.each([
  ["> one<br>two", "> one  \n> two"],
  ["$a<b>c$ <kbd>x</kbd>", "$a<b>c$ x"],
  ["<p>$a<b>c$ <kbd>x</kbd></p>", "\n\n$a<b>c$ x\n\n"],
  ["[$a*b*c$](https://x.dev) <kbd>x</kbd>", "[$a*b*c$](https://x.dev) x"],
  ["\uE000 [$a*b*c$](https://x.dev) <kbd>x</kbd>", "\uE000 [$a*b*c$](https://x.dev) x"],
  ["[&#xE000;0&#xE001;](https://x.dev) $z$ <kbd>x</kbd>", "[\uE0000\uE001](https://x.dev) $z$ x"],
  ["- one<br>two", "- one  \n  two"],
  ['<a href="https://x.dev/?a=1&amp;b=2">one<br>two</a>', "[one two](<https://x.dev/?a=1&b=2>)"],
  ["[one<br>two](https://x.dev)", "[one two](https://x.dev)"],
  ['> <a href="https://x.dev">\n>   Docs\n>   </a>', "> [Docs](<https://x.dev>)"],
  ['<a href="https://x.dev">`a]b` &amp; c</a>', "[a\\]b & c](<https://x.dev>)"],
  ['<a href="https://x.dev"><img src="a.png" alt="Build"></a>', "[Build](<https://x.dev>)"],
  ['before <a href="https://x.dev"></a>after', "before after"],
  ['<a href="https://x.dev"><img src="/tmp/a.png"></a>', "[https://x.dev](<https://x.dev>)"],
  ['<a href="https://x.dev">**![](a.png)**</a>', "[https://x.dev](<https://x.dev>)"],
  [
    "[![CI][a]](https://x.dev) [![][a]](https://x.dev) <kbd>x</kbd>\n\n[a]: a.png",
    "[CI](https://x.dev) [https://x.dev](https://x.dev) x\n\n[a]: a.png",
  ],
  [
    "[![CI][a]](https://x.dev) <kbd>x</kbd>\n\n- [a]:\n  a.png",
    "[CI](https://x.dev) x\n\n- [a]:\n  a.png",
  ],
  ["<kbd>x</kbd> <https://x.dev/?a=![&b=](1>", "x <https://x.dev/?a=![&b=](1>"],
  ["<kbd>x</kbd> [`![`](https://x.dev)", "x [!\\[](https://x.dev)"],
  ["<kbd>x</kbd> [foo](<https://x.dev/?q=](1>)", "x [foo](<https://x.dev/?q=](1>)"],
  ['<a href="https://x.dev/a\\">one</a> two', "[one](<https://x.dev/a%5C>) two"],
])("writes the HTML in %j for Android's line-based renderer", (markdown, expected) => {
  expect(preparedMarkdown(markdown, false)).toBe(expected);
});

it("prepares a finished block the same whatever HTML follows it", () => {
  const finished = "[one\\&two](<https://x.dev/?a=1\\&b=2>)\n\n";
  for (const later of ["plain", "a <kbd>b</kbd>", "<p>block</p>"])
    expect(preparedMarkdown(finished + later, false).startsWith(finished)).toBe(true);
});
