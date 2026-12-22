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
  markdownWithHtml,
  markdownWithHtmlImages,
  preparedMarkdown,
  rewriteInlineMarkdownImageUrls,
} from "./markdownDocument.ts";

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
    "comparisons, multiline HTML tags, and comments across fences": [
      "Check a<b and a<b && c>d.",
      'Link: <a\nhref="https://example.com">Docs</a> and [API](\nhttps://example.com/users/<id>/details).',
      "<!-- hide `this\n-->\nlater ` text",
      "<!--\n```\n-->\n<kbd>visible</kbd>",
      "<!--\n[ref]: https://example.com -->\nKEEP ME",
      '<a href="https://example.com">![Logo][logo]</a>\n\n[logo]: https://example.com/logo.png',
    ].join("\n\n"),
  };
  const cases = Object.entries(replies).flatMap(([name, reply]) =>
    [true, false].map((nativeAutolinks) => ({ name, reply, nativeAutolinks })),
  );

  it.each(cases)(
    "is prepared as it would be whole: $name (autolinks $nativeAutolinks)",
    ({ reply, nativeAutolinks }) => {
      for (let end = 0; end <= reply.length; end += 1) {
        const text = reply.slice(0, end);
        const html = markdownWithHtml(text, nativeAutolinks);
        const whole = markdownWithMultilineFileLinks(
          nativeAutolinks ? markdownWithNativeAutolinks(html) : html,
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

  it("rewrites inline HTML edge cases without corrupting comments, links, images, or containers", () => {
    expect(markdownWithHtml("<!--\n[ref]: https://example.com -->\nKEEP ME\n<!-- end -->")).toBe(
      "\nKEEP ME\n",
    );
    expect(markdownWithHtml("<!--\n```js\nconst x = 1;\n```\n-->\nvisible")).toBe("\nvisible");
    expect(markdownWithHtml("[API](https://example.com/users/<id>/details)")).toBe(
      "[API](https://example.com/users/<id>/details)",
    );
    expect(markdownWithHtml('<a href="https://example.com">first\n\nsecond</a>')).toBe(
      "first\n\nsecond",
    );
    expect(markdownWithHtml("A<summary-note>B</summary-note>C <p-label>D</p-label>")).toBe("ABC D");
    expect(markdownWithHtml("> first<br>second")).toBe("> first  \n> second");
    expect(markdownWithHtml("- first<br>second")).toBe("- first  \n  second");
    expect(markdownWithHtml("> first<p>second</p>")).toBe("> first\n>\n> second\n>\n> ");
    expect(markdownWithHtml('<a href="https://example.com">one<br>two</a>')).toBe(
      "[one two](<https://example.com>)",
    );
    expect(markdownWithHtml('<img src="https://example.com/a.png" alt="&lt;br&gt;">')).toBe(
      "![<br>](<https://example.com/a.png>)",
    );
    expect(markdownWithHtml("![<kbd>](https://example.com/a.png)")).toBe(
      "![<kbd>](https://example.com/a.png)",
    );
    expect(markdownWithHtml('Link: <a\nhref="https://example.com">Docs</a>')).toBe(
      "Link: [Docs](<https://example.com>)",
    );
    expect(
      markdownWithHtml(
        '<a data.href="https://wrong.example" href="https://right.example">Docs</a>',
      ),
    ).toBe("[Docs](<https://right.example>)");
    expect(
      markdownWithHtml(
        '<img src="https://right.example/b.png" data.src="https://wrong.example/a.png" alt="Pic">',
      ),
    ).toBe("![Pic](<https://right.example/b.png>)");
    expect(markdownWithHtml("<!-- hide `this\n-->\nlater ` text")).toBe("\nlater ` text");
    expect(markdownWithHtml("<!--\n```\n-->\n<kbd>visible</kbd>")).toBe("\nvisible");
    expect(markdownWithHtml("```\n<!--\n```\n<kbd>visible</kbd>")).toBe("```\n<!--\n```\nvisible");
    expect(markdownWithHtml('<a href="https://example.com">one\ntwo</a>')).toBe(
      "[one two](<https://example.com>)",
    );
    expect(markdownWithHtml('> <a href="https://example.com">one\n> two</a>')).toBe(
      "> [one two](<https://example.com>)",
    );
    expect(markdownWithHtml("> [api]: https://example.com/users/<id>/details")).toBe(
      "> [api]: https://example.com/users/<id>/details",
    );
    expect(markdownWithHtml("[API](\nhttps://example.com/users/<id>/details)")).toBe(
      "[API](\nhttps://example.com/users/<id>/details)",
    );
    expect(markdownWithHtml("![<kbd>](\nhttps://example.com/users/<id>/a.png)")).toBe(
      "![<kbd>](\nhttps://example.com/users/<id>/a.png)",
    );
    expect(extractInlineMarkdownImageUrls("<img src=https://example.com/image/>")).toEqual([
      "https://example.com/image/",
    ]);
    expect(
      rewriteInlineMarkdownImageUrls(
        "<img src=https://example.com/image/> <img src=https://example.com/image />",
        new Map([
          ["https://example.com/image/", "https://signed.example/slash/"],
          ["https://example.com/image", "https://signed.example/plain"],
        ]),
      ),
    ).toBe("![](<https://signed.example/slash/>) ![](<https://signed.example/plain>)");
    expect(
      markdownWithHtml(
        '<a href="https://example.com">![Logo][logo] ![Logo][] ![Logo] [note]</a>\n\n[logo]: https://example.com/logo.png',
      ),
    ).toBe(
      "[Logo Logo Logo \\[note\\]](<https://example.com>)\n\n[logo]: https://example.com/logo.png",
    );
    expect(
      markdownWithHtml(
        '<a href="https://example.com">![Logo][logo] ![Logo][] ![Logo] [note]</a>\n\n[logo]: https://example.com/logo.png',
        true,
      ),
    ).toBe(
      "[![Logo][logo] ![Logo][] ![Logo] \\[note\\]](<https://example.com>)\n\n[logo]: https://example.com/logo.png",
    );
    expect(
      markdownWithHtml(
        '<a href="https://example.com">![Logo][missing] ![Unknown]</a>\n\n[logo]: https://example.com/logo.png',
      ),
    ).toBe(
      "[!\\[Logo\\]\\[missing\\] !\\[Unknown\\]](<https://example.com>)\n\n[logo]: https://example.com/logo.png",
    );
    const quotedCodeRef = "> ~~~\n> [pic]: https://example.com/a.png\n> ~~~\n\n![pic]";
    expect(markdownParts(quotedCodeRef)).toEqual([
      { kind: "markdown", line: 0, text: quotedCodeRef },
    ]);
    expect(extractInlineMarkdownImageUrls(quotedCodeRef)).toEqual([]);
    expect(extractInlineMarkdownImageUrls("> [pic]: https://example.com/a.png\n\n![pic]")).toEqual([
      "https://example.com/a.png",
    ]);
    expect(extractInlineMarkdownImageUrls("- [pic]: https://example.com/a.png\n\n![pic]")).toEqual([
      "https://example.com/a.png",
    ]);
    expect(markdownWithHtml("<h1>A</h1><h2>B</h2>")).toBe("\n\nA\n\n\n\nB\n\n");
    expect(markdownWithHtml("<ul><li>a</li><li>b</li></ul>")).toBe("\n\n\n\na\n\n\n\nb\n\n\n\n");
    expect(markdownWithHtml("![\n![ok\nalt](https://example.com/a.png)\n<kbd>end</kbd>")).toBe(
      "![\n![ok\nalt](https://example.com/a.png)\nend",
    );
    expect(markdownWithHtml("<user@sub.example.com> <https://example.com>")).toBe(
      "<user@sub.example.com> <https://example.com>",
    );
    expect(markdownWithHtml("](](https://example.com/users/<id>) <kbd>end</kbd>")).toBe(
      "](](https://example.com/users/<id>) end",
    );
    expect(markdownWithHtml('<!-- <img alt="x --&gt; y" src="a.png"> -->tail')).toBe("tail");
    expect(
      extractInlineMarkdownImageUrls('<!-- <img alt="x --&gt; y" src="a.png"> -->tail'),
    ).toEqual([]);
    expect(markdownWithHtml('<img alt="a > b" src="a.png">')).toBe("![a > b](<a.png>)");
    expect(markdownWithHtml('<a href="https://example.com">`x]y`</a>')).toBe(
      "[`x\\]y`](<https://example.com>)",
    );
    expect(markdownWithHtml('<a href="https://example.com">`x]y`</a>', true)).toBe(
      "[`x]y`](<https://example.com>)",
    );
    expect(markdownWithHtml('<a href="https://example.com">`x\\]y`</a>')).toBe(
      "[`x\\\\\\]y`](<https://example.com>)",
    );
    expect(markdownWithHtml('<a href="https://example.com">`x\\*y`</a>')).toBe(
      "[`x\\\\*y`](<https://example.com>)",
    );
    expect(markdownWithHtml('<a href="https://example.com">`x\\*y`</a>', true)).toBe(
      "[`x\\*y`](<https://example.com>)",
    );
    expect(markdownWithHtml('<a href="https://example.com">Tom &amp; Jerry</a>')).toBe(
      "[Tom & Jerry](<https://example.com>)",
    );
    expect(markdownWithHtml('<a href="https://example.com">Tom &amp; Jerry</a>', true)).toBe(
      "[Tom &amp; Jerry](<https://example.com>)",
    );
    expect(
      markdownWithHtml('<a href="https://example.com">&#91;note&#93; &#x26; `a&amp;b`</a>'),
    ).toBe("[\\[note\\] & `a&amp;b`](<https://example.com>)");
    expect(
      markdownWithHtml('<a href="https://example.com">&#92;* \\&amp; \\\\&amp; a&#10;b</a>'),
    ).toBe("[\\\\* \\&amp; \\\\& a b](<https://example.com>)");
    expect(markdownWithHtml('| h |\n| - |\n| <a href="https://example.com">a&#124;b</a> |')).toBe(
      "| h |\n| - |\n| [a\\|b](<https://example.com>) |",
    );
    expect(
      markdownWithHtml(
        "> ![\n![ok](https://example.com/a.png)\n> ![ok2](https://example.com/b.png)\n<kbd>end</kbd>",
      ),
    ).toBe("> ![\n![ok](https://example.com/a.png)\n> ![ok2](https://example.com/b.png)\nend");
    expect(markdownWithHtml("<!-- <!-- <kbd>end</kbd>")).toBe("<!-- <!-- end");
    expect(markdownWithHtml('<img-foo src="a.png">hi</img-foo>')).toBe("hi");
    expect(extractInlineMarkdownImageUrls('<img-foo src="a.png">')).toEqual([]);
    expect(markdownWithHtml(`<img a="<img alt=it's src=a.png>`)).toBe(`<img a="![it's](<a.png>)`);
    expect(markdownWithHtml("\\`` \\`` <kbd>end</kbd>")).toBe("\\`` \\`` end");
  });
});
