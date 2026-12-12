import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownWithInlineFileLinks,
  markdownWithLiteralTildes,
  markdownWithTableBreaks,
  parseMarkdownDocument,
} from "./markdownDocument";
import { parseEnrichedMarkdown as parseMarkdown } from "./parseEnrichedMarkdown.test-support";

const BOM = "\uFEFF";
const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);
const embed = (markdown: string) =>
  markdownWithFileEmbeds(markdown, (href) => (href.endsWith(".pdf") ? "report.pdf" : null))
    .markdown;
const parseNative = (markdown: string, latexMath = false) =>
  parseMarkdown(markdown, { latexMath, preserveWindowsPaths: true });
const nativeText = (content: string) => ({ type: "Text", content });

describe("literal tildes in native Markdown", () => {
  it.each([
    "Latency is around 10~20ms (about 80~90% faster), saved under com~apple~CloudDocs.",
    "Install the skill as ~/folder-a/skills/x, then follow the guide (~/folder-a/guide.md).",
    "About ~10ms to ~20ms and ~$0.48 vs ~$0.65.",
  ])("renders %s verbatim in both parsers", async (source) => {
    expect(parseMarkdownDocument(source).children).toMatchObject([
      { type: "paragraph", children: [{ type: "text", value: source }] },
    ]);
    for (const latexMath of [false, true]) {
      const native = markdownForNativeRendering(source, ENRICHED_INLINE_FILE_LINK_REGEX, latexMath);
      expect(native).toBe(source.replaceAll("~", "&#126;"));
      expect((await parseNative(native, latexMath)).children?.[0]?.children).toEqual([
        nativeText(source),
      ]);
    }
  });

  it("retains double-tilde strikethrough and literal longer runs", async () => {
    const source = "~10 ~~old~~ a~~b~~c ~~nested 10~20 *em*~~ x~~~y~~~z x~~~~y~~~~z ~20";
    expect((await parseNative(render(source))).children?.[0]?.children).toEqual([
      nativeText("~10 "),
      { type: "Strikethrough", children: [nativeText("old")] },
      nativeText(" a"),
      { type: "Strikethrough", children: [nativeText("b")] },
      nativeText("c "),
      {
        type: "Strikethrough",
        children: [nativeText("nested 10~20 "), { type: "Emphasis", children: [nativeText("em")] }],
      },
      nativeText(" x~~~y~~~z x~~~~y~~~~z ~20"),
    ]);
  });

  it("respects escape parity and is idempotent on already escaped output", async () => {
    const source = String.raw`Already \~10; after a backslash \\~20; mixed \~~a\~~.`;
    const native = String.raw`Already \~10; after a backslash \\&#126;20; mixed \~&#126;a\~&#126;.`;
    expect(render(source)).toBe(native);
    expect(render(native)).toBe(native);
    expect((await parseNative(native)).children?.[0]?.children).toEqual([
      nativeText(String.raw`Already ~10; after a backslash \~20; mixed ~~a~~.`),
    ]);
  });

  it("leaves inline code, fenced code and indented code byte-for-byte intact", () => {
    const source = "Use `10~20` or `com~apple~CloudDocs`.\n\n~~~ts\n10~20\n~~~\n\n    1~2\n";
    expect(render(source)).toBe(source);
  });

  it("protects links and image URLs, including bare, uppercase, ftp, trailing-tilde and reference links", async () => {
    const url = "https://example.com/~user/a~b";
    const signedUrl = `${url}?Key=1&Token=2&name=&amp;value&sig=a%2fb`;
    const ftpUrl = "ftp://example.com/~user/a~b";
    const trailingUrl = "https://example.com/foo~";
    const source = [
      url,
      signedUrl,
      ftpUrl,
      trailingUrl,
      "www.example.com/~Alice/a~b",
      `<${url}>`,
      `[10~20](${url})`,
      `[${url}](https://other.example.com)`,
      "[10~20]",
      "[10~20][]",
      "[10~20][ref~x]",
      `![a~b~c](${url})`,
      `![${BOM}a~b~c](${url})`,
      "![a `1~2~3` b~c~d](https://example.com/img.png)",
      "![10~20]",
      "![10~20][]",
      "![10~20][ref~x]",
      `\n\n[10~20]: ${url}`,
      `\n[ref~x]: ${url}`,
    ].join(" ");
    const native = render(source);
    const blocks = (await parseNative(native)).children ?? [];
    const nodes = blocks[0]?.children ?? [];
    expect(
      nodes
        .filter((node) => node.type === "Link")
        .map((node) => [node.attributes?.url, node.children?.[0]?.content]),
    ).toEqual([
      [url, url],
      [signedUrl, signedUrl],
      [ftpUrl, ftpUrl],
      [trailingUrl, trailingUrl],
      ["http://www.example.com/~Alice/a~b", "www.example.com/~Alice/a~b"],
      [url, url],
      [url, "10~20"],
      ["https://other.example.com", url],
      ...Array.from({ length: 3 }, () => [url, "10~20"]),
    ]);
    expect(
      [...blocks, ...blocks.flatMap((block) => block.children ?? [])]
        .filter((node) => node.type === "Image")
        .map((node) => [node.attributes?.url, node.children]),
    ).toEqual([
      [url, [nativeText("a~b~c")]],
      [url, [nativeText(`${BOM}a~b~c`)]],
      [
        "https://example.com/img.png",
        [nativeText("a "), { type: "Code", children: [nativeText("1~2~3")] }, nativeText(" b~c~d")],
      ],
      ...Array.from({ length: 3 }, () => [url, [nativeText("10~20")]]),
    ]);
  });

  it("keeps md4c autolink boundaries for JSON, CJK, and paragraphs with bracketed URLs or emails", async () => {
    const bracketedCases: Array<readonly [source: string, expectedLinks: readonly string[]]> = [
      [
        "[source: https://example.com/docs] Latency is 10~20ms (about 80~90% faster).",
        ["https://example.com/docs"],
      ],
      ['Visit "www.example.com" in about 10~20 minutes (80~90% sure).', []],
      [
        "Contact [john@example.com] about the 10~20ms and 80~90% numbers.",
        ["mailto:john@example.com"],
      ],
      [
        "array[0 is at https://example.com/x and takes 10~20ms or 80~90%",
        ["https://example.com/x"],
      ],
    ];
    for (const [source, expectedLinks] of bracketedCases) {
      const nodes = (await parseNative(render(source))).children?.[0]?.children ?? [];
      expect(nodes.some((node) => node.type === "Strikethrough")).toBe(false);
      expect(
        nodes.filter((node) => node.type === "Link").map((node) => node.attributes?.url),
      ).toEqual(expectedLinks);
      const flatText = nodes
        .map((node) =>
          node.type === "Link" ? (node.children?.[0]?.content ?? "") : (node.content ?? ""),
        )
        .join("");
      expect(flatText).toBe(source);
    }

    const json = '{"url":"https://example.com/~user","name":"x"} and ~10';
    expect((await parseNative(render(json))).children?.[0]?.children).toEqual([nativeText(json)]);

    const cjk = "见https://example.com/~user。以及 10~20ms";
    expect((await parseNative(render(cjk))).children?.[0]?.children).toEqual([
      nativeText("见"),
      {
        type: "Link",
        attributes: { url: "https://example.com/~user" },
        children: [nativeText("https://example.com/~user")],
      },
      nativeText("。以及 10~20ms"),
    ]);

    const cjkTwoTildes = "参考链接：https://example.com/~user/a~b。";
    expect((await parseNative(render(cjkTwoTildes))).children?.[0]?.children).toEqual([
      nativeText("参考链接："),
      {
        type: "Link",
        attributes: { url: "https://example.com/~user/a~b" },
        children: [nativeText("https://example.com/~user/a~b")],
      },
      nativeText("。"),
    ]);

    const cjkWww = "见www.example.com/~user。以及 10~20ms";
    expect((await parseNative(render(cjkWww))).children?.[0]?.children).toEqual([
      nativeText(cjkWww),
    ]);

    const withCode = "www.example.com/~A`x and `y` and ~10";
    const withCodeNodes = (await parseNative(render(withCode))).children?.[0]?.children ?? [];
    expect(withCodeNodes.some((node) => node.type === "Link")).toBe(false);
    expect(withCodeNodes.some((node) => node.type === "Strikethrough")).toBe(false);

    // Nested autolinks inside generated labels and drive-path context stay clean and inert.
    const commaAmpUrl = "https://example.com/a?b=1,&c=~2";
    expect((await parseNative(render(`${commaAmpUrl} and ~d`))).children?.[0]?.children).toEqual([
      { type: "Link", attributes: { url: commaAmpUrl }, children: [nativeText(commaAmpUrl)] },
      nativeText(" and ~d"),
    ]);

    const nestedWww = "www.trusted.example/~docs?a=(www.evil.example)";
    expect((await parseNative(render(`see ${nestedWww} and ~x`))).children?.[0]?.children).toEqual([
      nativeText("see "),
      {
        type: "Link",
        attributes: { url: `http://${nestedWww}` },
        children: [nativeText(nestedWww)],
      },
      nativeText(" and ~x"),
    ]);

    const nestedEmail = "https://example.com/a?b=1&(bob@evil.example)&c=~2";
    expect((await parseNative(render(`${nestedEmail} and ~x`))).children?.[0]?.children).toEqual([
      { type: "Link", attributes: { url: nestedEmail }, children: [nativeText(nestedEmail)] },
      nativeText(" and ~x"),
    ]);

    const driveWithUrl = "C:/dir/(https://example.com/a~b?x=1&y=2) and ~z";
    expect((await parseNative(render(driveWithUrl))).children?.[0]?.children).toEqual([
      nativeText("C:/dir/("),
      {
        type: "Link",
        attributes: { url: "https://example.com/a~b?x=1&y=2" },
        children: [nativeText("https://example.com/a~b?x=1&y=2")],
      },
      nativeText(") and ~z"),
    ]);

    expect(
      (await parseNative(render("https://example.com~10 and ~20"))).children?.[0]?.children,
    ).toEqual([
      {
        type: "Link",
        attributes: { url: "https://example.com" },
        children: [nativeText("https://example.com")],
      },
      nativeText("~10 and ~20"),
    ]);

    expect(
      (await parseNative(render("http://localhost:3000~ or ~x"))).children?.[0]?.children,
    ).toEqual([
      {
        type: "Link",
        attributes: { url: "http://localhost:3000" },
        children: [nativeText("http://localhost:3000")],
      },
      nativeText("~ or ~x"),
    ]);

    const tightQuote = (await parseNative(render(">https://example.com/~u/a~b"))).children?.[0]
      ?.children?.[0]?.children;
    expect(tightQuote).toEqual([
      {
        type: "Link",
        attributes: { url: "https://example.com/~u/a~b" },
        children: [nativeText("https://example.com/~u/a~b")],
      },
    ]);

    const afterAngleLink = "<https://first.example>https://second.example/~u/a~b";
    expect((await parseNative(render(afterAngleLink))).children?.[0]?.children).toEqual([
      {
        type: "Link",
        attributes: { url: "https://first.example" },
        children: [nativeText("https://first.example")],
      },
      nativeText("https://second.example/~u/a~b"),
    ]);

    const quoteAfterAngleLink = "> <https://first.example>https://second.example/~u/a~b";
    expect(
      (await parseNative(render(quoteAfterAngleLink))).children?.[0]?.children?.[0]?.children,
    ).toEqual([
      {
        type: "Link",
        attributes: { url: "https://first.example" },
        children: [nativeText("https://first.example")],
      },
      nativeText("https://second.example/~u/a~b"),
    ]);

    const tightTable = (await parseNative(render("| URL |\n|---|\n|https://example.com/~u/a~b|")))
      .children?.[0];
    expect(JSON.stringify(tightTable)).toContain('"type":"Link"');
    expect(JSON.stringify(tightTable)).toContain('"url":"https://example.com/~u/a~b"');

    // Resolved spoilers bound bare URLs in md4c, while unmatched `||` pipes stay literal.
    expect(
      (await parseNative(render("||https://example.com/x~y|| and 10~20"))).children?.[0]?.children,
    ).toEqual([
      {
        type: "Spoiler",
        children: [
          {
            type: "Link",
            attributes: { url: "https://example.com/x~y" },
            children: [nativeText("https://example.com/x~y")],
          },
        ],
      },
      nativeText(" and 10~20"),
    ]);
    expect(
      (await parseNative(render("||https://example.com/x~y and 10~20"))).children?.[0]?.children,
    ).toEqual([nativeText("||https://example.com/x~y and 10~20")]);
    expect(
      (await parseNative(render("|| **https://example.com/a~b||** and ~10"))).children?.[0]
        ?.children,
    ).toEqual([
      { type: "Spoiler", children: [nativeText(" **https://example.com/a~b")] },
      nativeText("** and ~10"),
    ]);

    // Invalid angle-email domains in tables stay prose (escaping tildes); valid ones stay links.
    for (const badHost of ["-host", "host-", "a".repeat(64)]) {
      const cell = `| A |\n|---|\n| <a~b~c@${badHost}> |`;
      const badNative = render(cell);
      expect(badNative).toBe(cell.replace("a~b~c", "a&#126;b&#126;c"));
      expect(JSON.stringify(await parseNative(badNative))).not.toContain('"Strikethrough"');
    }
    const validEmailCell = "| A |\n|---|\n| <a~b~c@host> |";
    expect(render(validEmailCell)).toBe(validEmailCell);
    expect(JSON.stringify(await parseNative(validEmailCell))).toContain(
      '"url":"mailto:a~b~c@host"',
    );
  });

  it("leaves inline code with unescaped pipes inside table cells intact", async () => {
    const source = [
      "Run it from ~/work.",
      "",
      "| Command | Note |",
      "|---|---|",
      "| `cat ~/.ssh/config | grep Host` | Lists hosts |",
    ].join("\n");
    const native = render(source);
    expect(native).toContain("`cat ~/.ssh/config | grep Host`");
    const tableAst = (await parseNative(native)).children?.[1];
    expect(JSON.stringify(tableAst)).toContain("cat ~/.ssh/config | grep Host");
    expect(JSON.stringify(tableAst)).not.toContain("&#126;");
  });

  it("preserves math with its own tildes and escapes the prices beside it", async () => {
    const source = String.raw`~$0.48 vs ~$0.65, $a~b~c$, $$d~e~f$$, \(g~h~i\), and \[j~k~l\].`;
    const native = markdownForNativeRendering(source, ENRICHED_INLINE_FILE_LINK_REGEX, true);
    expect(native).toBe(
      String.raw`&#126;$0.48 vs &#126;$0.65, $a~b~c$, $$d~e~f$$, \(g~h~i\), and \[j~k~l\].`,
    );
    const nodes = (await parseNative(native, true)).children?.flatMap(
      (node) => node.children ?? [],
    );
    expect(
      nodes?.filter((node) => node.type === "LatexMathInline").map((node) => node.children),
    ).toEqual([[nativeText("a~b~c")], [nativeText("g~h~i")]]);
    expect(render("$a~b~c$")).toBe("$a&#126;b&#126;c$");
    const nextToSymbol = "🚀$a~b~c$";
    expect(markdownForNativeRendering(nextToSymbol, ENRICHED_INLINE_FILE_LINK_REGEX, true)).toBe(
      nextToSymbol,
    );
    expect(
      markdownForNativeRendering("~10\n\n$$\na~b~c\n$$", ENRICHED_INLINE_FILE_LINK_REGEX, true),
    ).toBe("&#126;10\n\n$$\na~b~c\n$$");
    // md4c pairs bracket math before it splits a table row at pipes, but splits cells before dollar math.
    const tableMath = String.raw`| Formula | Note |
|---|---|
| \(\left|a~b~c\right|\) | n~m |`;
    expect(markdownForNativeRendering(tableMath, ENRICHED_INLINE_FILE_LINK_REGEX, true)).toBe(
      tableMath.replace("n~m", "n&#126;m"),
    );

    const tableDollarAcross = "| A | B |\n|---|---|\n| $5 | a~b~c $ |";
    const tableDollarNative = markdownForNativeRendering(
      tableDollarAcross,
      ENRICHED_INLINE_FILE_LINK_REGEX,
      true,
    );
    expect(tableDollarNative).toBe(tableDollarAcross.replace("a~b~c", "a&#126;b&#126;c"));
    expect(JSON.stringify(await parseNative(tableDollarNative, true))).not.toContain(
      '"Strikethrough"',
    );
    // Double pipes in a table cell are reserved for spoilers, keeping an enclosing dollar formula open.
    const tableDollarDoublePipe = "| A |\n|---|\n| $a||b~c~d$ |";
    expect(
      markdownForNativeRendering(tableDollarDoublePipe, ENRICHED_INLINE_FILE_LINK_REGEX, true),
    ).toBe(tableDollarDoublePipe);
    expect(JSON.stringify(await parseNative(tableDollarDoublePipe, true))).toContain(
      '"content":"a||b~c~d"',
    );

    // Closing emphasis or spoiler pops any pending dollar opener inside it, while matching dollars inside stay math.
    for (const crossed of ["**$5** and a~b~c $", "*$5* and a~b~c $", "||$5|| and a~b~c $"]) {
      const renderedCrossed = markdownForNativeRendering(
        crossed,
        ENRICHED_INLINE_FILE_LINK_REGEX,
        true,
      );
      expect(renderedCrossed).toBe(crossed.replace("a~b~c", "a&#126;b&#126;c"));
      expect(JSON.stringify(await parseNative(renderedCrossed, true))).not.toContain(
        '"Strikethrough"',
      );
    }
    expect(markdownForNativeRendering("**$a~b~c$**", ENRICHED_INLINE_FILE_LINK_REGEX, true)).toBe(
      "**$a~b~c$**",
    );
    expect(
      markdownForNativeRendering("$1 **$2** a~b~c $", ENRICHED_INLINE_FILE_LINK_REGEX, true),
    ).toBe("$1 **$2** a~b~c $");
    // A strong span popped by an earlier spoiler or math span does not discard a later dollar opener.
    for (const [poppedSpan, expectedMath] of [
      ["|| **x|| $a~b~c** d$", "a~b~c** d"],
      ["$a **b$ $5** c~d~e $", "5** c~d~e "],
    ] as const) {
      const renderedPopped = markdownForNativeRendering(
        poppedSpan,
        ENRICHED_INLINE_FILE_LINK_REGEX,
        true,
      );
      expect(renderedPopped).toBe(poppedSpan);
      const poppedNodes = (await parseNative(renderedPopped, true)).children?.[0]?.children ?? [];
      expect(
        poppedNodes
          .filter((node) => node.type === "LatexMathInline")
          .map((node) => node.children?.[0]?.content),
      ).toContain(expectedMath);
    }

    // md4c scans bracket-math closers before backticks, while a code span before `\(` still wins.
    const bracketCloserInCode = "\\(a~b~c `\\)` d~e~f";
    const bracketCloserNative = markdownForNativeRendering(
      bracketCloserInCode,
      ENRICHED_INLINE_FILE_LINK_REGEX,
      true,
    );
    expect(bracketCloserNative).toBe(bracketCloserInCode.replace("d~e~f", "d&#126;e&#126;f"));
    expect((await parseNative(bracketCloserNative, true)).children?.[0]?.children).toEqual([
      { type: "LatexMathInline", children: [nativeText("a~b~c `")] },
      nativeText("` d~e~f"),
    ]);

    const bracketConsumedOpener = "\\(a~b~c `\\) d~e~f`";
    const bracketConsumedNative = markdownForNativeRendering(
      bracketConsumedOpener,
      ENRICHED_INLINE_FILE_LINK_REGEX,
      true,
    );
    expect(bracketConsumedNative).toBe(bracketConsumedOpener.replace("d~e~f", "d&#126;e&#126;f"));
    expect((await parseNative(bracketConsumedNative, true)).children?.[0]?.children).toEqual([
      { type: "LatexMathInline", children: [nativeText("a~b~c `")] },
      nativeText(" d~e~f`"),
    ]);

    const codeBeforeBracket = "`\\(a~b~c` \\) d~e~f";
    expect(
      markdownForNativeRendering(codeBeforeBracket, ENRICHED_INLINE_FILE_LINK_REGEX, true),
    ).toBe(codeBeforeBracket.replace("d~e~f", "d&#126;e&#126;f"));
  });

  it("preserves authored Windows paths, cross-emphasis drive paths, and their destinations", async () => {
    const path = String.raw`C:\docs\~old~new~more`;
    const source = String.raw`See ${path} and [10~20](C:\work\~dir\notes.md).`;
    expect((await parseNative(render(source))).children?.[0]?.children).toEqual([
      nativeText(`See ${path} and `),
      {
        type: "Link",
        attributes: { url: String.raw`C:\work\~dir\notes.md` },
        children: [nativeText("10~20")],
      },
      nativeText("."),
    ]);

    const acrossStrong = "C:/Users/**me**/a~b and c~d";
    expect((await parseNative(render(acrossStrong))).children?.[0]?.children).toEqual([
      nativeText("C:/Users/"),
      { type: "Strong", children: [nativeText("me")] },
      nativeText("/a~b and c~d"),
    ]);

    const twoDrivePaths = String.raw`Compare C:\docs\~old and C:\docs\~new.`;
    expect((await parseNative(render(twoDrivePaths))).children?.[0]?.children).toEqual([
      nativeText(twoDrivePaths),
    ]);
  });

  it("composes with HTML normalization, file embeds, file links and table breaks", () => {
    const source =
      BOM +
      '<details data-path="~a~b">\n<summary>~10ms</summary>\n\n' +
      "Intro 10~20\n| Time | Files |\n|---|---|\n| ~20ms | `./a~b.ts` ![file](files/report.pdf) |\n</details>";
    const parsed = markdownForNativeParsing(source);
    const files = embed(markdownWithInlineFileLinks(parsed, ENRICHED_INLINE_FILE_LINK_REGEX));
    const native = markdownWithLiteralTildes(markdownWithTableBreaks(files), false);
    expect(native).toMatch(/^\uFEFF\n+\*\*&#126;10ms\*\*/);
    expect(native).toContain("Intro 10&#126;20\n\n| Time | Files |");
    expect(native).toContain(
      "| &#126;20ms | [./a&#126;b.ts](<./a~b.ts>) [report.pdf](<files/report.pdf>) |",
    );
    const htmlBlock = '<div title="~a~b">\n~old~new\n</div>';
    expect(markdownWithLiteralTildes(htmlBlock, false)).toBe(htmlBlock);
    expect(markdownWithLiteralTildes('Time <span title="~a~b">~10</span>', false)).toBe(
      'Time <span title="~a~b">&#126;10</span>',
    );
  });

  it("keeps display text and the BOM at each streaming prefix", async () => {
    const source = "com~apple~CloudDocs and ~/folder-a (~/guide.md)";
    for (let length = 1; length <= source.length; length += 1) {
      const prefix = source.slice(0, length);
      const tildeCount = (prefix.match(/~/g) ?? []).length;
      const expected = tildeCount >= 2 ? prefix.replaceAll("~", "&#126;") : prefix;
      expect(render(BOM + prefix)).toBe(BOM + expected);
      expect((await parseNative(render(prefix))).children?.[0]?.children).toEqual([
        nativeText(prefix.trimEnd()),
      ]);
    }
  });
});

describe("bare URLs next to CJK text", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each(["Control: see https://github.com/pingdotgg/t3code here", "参考：<https://example.com>"])(
    "are left alone when md4c already decides them: %s",
    (markdown) => {
      expect(render(markdown)).toBe(markdown);
    },
  );
});
