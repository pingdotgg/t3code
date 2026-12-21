import {
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  INLINE_CODE_FILE_LINK_REGEX,
  isInlineCodeFileLink,
} from "@t3tools/shared/markdownLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  extractInlineMarkdownImageUrls,
  inlineVideoLinks,
  markdownLinksJson,
  markdownLinkUrls,
  markdownParts,
  markdownCitationRange,
  markdownWithMultilineFileLinks,
  markdownWithNativeAutolinks,
  markdownWithReadOnlyTasks,
  markdownWithHtmlImages,
  preparedMarkdown,
  rewriteInlineMarkdownImageUrls,
} from "./markdownDocument.ts";
import {
  forgeMarkdownWithHtml,
  hasVisibleForgeMarkdown,
  stripHtmlComments,
} from "./markdownHtml.ts";

it("locates the selected copy of repeated text across an image", () => {
  const parts = markdownParts("same\n\n![](https://example.com/a.png)\n\nsame");
  const range = markdownCitationRange(parts, 2, () => "same", 0, 4);
  expect(range).toEqual({ text: "same\nsame", start: 5, end: 9 });
});

it("keeps artifact tasks read-only without changing links or code examples", () => {
  const example = "\n\n~~~md\n- [ ] example\n~~~";
  expect(
    markdownWithReadOnlyTasks("- [ ] [Plan](https://example.com)\n  - [X] Done" + example),
  ).toBe("- ☐ [Plan](https://example.com)\n  - ☑ Done" + example);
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
});

describe("a streaming reply", () => {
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
  };
  const cases = Object.entries(replies).flatMap(([name, reply]) =>
    [true, false].map((nativeAutolinks) => ({ name, reply, nativeAutolinks })),
  );

  it.each(cases)(
    "is prepared as it would be whole: $name (autolinks $nativeAutolinks)",
    ({ reply, nativeAutolinks }) => {
      for (let end = 0; end <= reply.length; end += 1) {
        const text = reply.slice(0, end);
        const images = markdownWithHtmlImages(text);
        const whole = markdownWithMultilineFileLinks(
          nativeAutolinks ? markdownWithNativeAutolinks(images) : images,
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

describe("forgeMarkdownWithHtml", () => {
  it("converts CodeRabbit and Macroscope bot HTML while hiding comment-only reviews", () => {
    const coderabbit = [
      "<!-- coderabbit-ai-generated:v1 -->",
      "",
      '<a href="https://app.coderabbit.ai/change-stack/pingdotgg/t3code/pull/62071?scope=abc&amp;cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.svg"><img src="https://example.com/light.svg" alt="Explain Change →" height="32"></picture></a>',
      "",
      "> [!IMPORTANT]",
      "> <details>",
      '> <summary><strong><picture><img src="https://example.com/cog.svg" width="16" height="16" align="absmiddle" alt=""></picture> Run configuration</strong></summary>',
      "> <dl><dd><br>",
      "> - **Repository**: [pingdotgg/t3code](<https://github.com/pingdotgg/t3code>)",
      '> - [ ] <!-- {"checkboxId":"e9bb8d72"} --> Trigger review',
      "> </dd></dl></details>",
      "",
      '<strong>Merge Risk:</strong> <strong><picture><img src="https://example.com/risk.svg" width="16" height="16" align="absmiddle" alt=""></picture> Minimal</strong> · previous review <code>c145c</code>',
      "",
      "<!-- final_review_risk_label",
      "**Merge Risk:** up to `c145c`",
      "-->",
      "",
      "|Layer|Summary|",
      "|:---|:---|",
      '|**Icons** <br> `modelOptions.ts`|<a href="https://example.com">A | B</a>|',
      "",
      "<details>",
      '<summary><strong>Pre-merge checks: <sup><picture><img src="https://example.com/pass.svg" width="14" height="14" align="middle" alt="Passed"></picture></sup> 4</strong></summary>',
      "</details>",
    ].join("\n");

    const result = forgeMarkdownWithHtml(coderabbit);
    expect(result).toContain(
      "[Explain Change →](<https://app.coderabbit.ai/change-stack/pingdotgg/t3code/pull/62071?scope=abc&cs_source=review_comment>)",
    );
    expect(result).toContain("> **Run configuration**");
    expect(result).toContain(
      "> - **Repository**: [pingdotgg/t3code](<https://github.com/pingdotgg/t3code>)",
    );
    expect(result).toContain("> - [ ] Trigger review");
    expect(result).toContain("**Merge Risk:** **Minimal** · previous review `c145c`");
    expect(result).toContain(
      "|**Icons** &#10; `modelOptions.ts`|[A \\| B](<https://example.com>)|",
    );
    expect(result).toContain("**Pre-merge checks: Passed 4**");
    expect(result).not.toMatch(
      /<!--|<\/?(?:a|picture|source|img|details|summary|dl|dd|strong|code|sup|br)\b/i,
    );
    expect(result).not.toContain("final_review_risk_label");

    const approvalOnly = [
      "<!-- Macroscope (Approvability) review body marker -->",
      "<!-- MURMUR_IGNORE -->",
      '<!-- macroscope-meta: {"kind":"approvability"} -->',
    ].join("\n");
    expect(forgeMarkdownWithHtml(approvalOnly)).toBe("");
    expect(hasVisibleForgeMarkdown(approvalOnly)).toBe(false);
    expect(
      forgeMarkdownWithHtml(
        "<!-- MURMUR_IGNORE -->\n#### Approvability\n\n<sup>[Learn more](https://docs.macroscope.com).</sup>",
      ),
    ).toBe("#### Approvability\n\n[Learn more](https://docs.macroscope.com).");
  });

  it("preserves fenced, indented, quoted-fence, generated HTML code, escaped comments, autolinks, and media", () => {
    const preserved = [
      "See <https://example.com>, <user@example.com>, <ModelOption>, and \\<!-- keep -->.",
      "",
      "    <strong>indented</strong>",
      "",
      "",
      "    <!-- indented comment -->",
      "",
      "```html",
      "> ```",
      "<strong>still inside top fence</strong>",
      "```",
      "",
      "> ```md",
      "> <b>quoted fence</b>",
      "```html",
      "<strong>next fence after depth exit</strong>",
      "```",
    ].join("\n");
    expect(forgeMarkdownWithHtml(preserved)).toBe(preserved);

    expect(forgeMarkdownWithHtml("<code><span></code>")).toBe("`<span>`");
    expect(forgeMarkdownWithHtml("<code>use `x`</code>")).toBe("`` use `x` ``");
    expect(forgeMarkdownWithHtml("<pre><code><span>\n```\n</span></code></pre>")).toBe(
      "````\n<span>\n```\n</span>\n````",
    );
    expect(forgeMarkdownWithHtml('Run <a href="javascript:alert(1)">this</a> now')).toBe(
      "Run this now",
    );
    expect(
      forgeMarkdownWithHtml('<a href="https://example.com/docs"><strong>Docs</strong></a>'),
    ).toBe("**[Docs](<https://example.com/docs>)**");
    expect(
      forgeMarkdownWithHtml(
        '<a href="https://example.com/full.png"><img src="https://example.com/preview.png" width="600"></a>',
      ),
    ).toBe("![](<https://example.com/preview.png>)");
    expect(hasVisibleForgeMarkdown("<!-- unterminated metadata\nstill hidden")).toBe(false);
    expect(forgeMarkdownWithHtml("inline <!-- stays literal")).toBe("inline <!-- stays literal");
    expect(stripHtmlComments("<!-- meta -->\n\n```\nA\n\n\nB\n```")).toBe("```\nA\n\n\nB\n```");
    expect(forgeMarkdownWithHtml(`<strong ${" ".repeat(4000)}"`)).toBe(
      `<strong ${" ".repeat(4000)}"`,
    );
    expect(hasVisibleForgeMarkdown('<video src="https://example.com/demo.mp4"></video>')).toBe(
      true,
    );
    expect(
      stripHtmlComments(
        '<!-- meta -->\n<table><tr><td><img src="https://example.com/a.png" width="260"></td></tr></table>',
      ),
    ).toBe('<table><tr><td><img src="https://example.com/a.png" width="260"></td></tr></table>');
  });
});
