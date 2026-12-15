import { describe, expect, it } from "vite-plus/test";
import {
  markdownReferenceDefinitionsForFragments,
  markdownWithFileEmbeds,
  markdownTableLineRanges,
} from "@t3tools/shared/markdownNativeDocument";

import {
  extractInlineMarkdownImageUrls,
  joinLinksJson,
  nativeMarkdownDocument,
  markdownLinksJson,
  markdownLinkUrls,
  markdownParts,
  markdownWithMultilineFileLinks,
  markdownForNativeRendering,
  rewriteInlineMarkdownImageUrls,
} from "./markdownDocument.ts";

describe("markdownParts", () => {
  it("normalizes retained parenthesized and protocol-relative image destinations", () => {
    {
      for (const embed of [
        "![Source](./src/R&D.ts:42)",
        '<img src="./src/R&D.ts:42" alt="Source">',
      ]) {
        const doc = nativeMarkdownDocument(`- Results\n  | Item |\n  | --- |\n  ${embed}`);
        expect(doc.text).toContain("[Source](<t3-file:0:0>)");
        expect(doc.fileHrefByAlias.get("t3-file:0:0")).toBe("./src/R&D.ts:42");
        expect(doc.text).not.toContain("![Source]");
        expect(markdownLinksJson(doc.text, "#0096af")).toBe("");
      }
      expect(nativeMarkdownDocument("![Report](./report.pdf)").text).toBe(
        "[Report](<t3-file:0:0>)",
      );
      expect(nativeMarkdownDocument("![](./report.pdf)").text).toBe(
        "[report\\.pdf](<t3-file:0:0>)",
      );
      expect(nativeMarkdownDocument("![Plot](./plot.png)").text).toContain("![Plot]");
      const fileTable =
        "- Files\n\n  | File | State |\n  | --- | --- |\n  | ![Report](<./a&#124;b.pdf>) | ready |";
      const file = markdownWithFileEmbeds(fileTable, () => "a|b.pdf");
      expect(file.markdown).toContain("[a\\|b.pdf](<./a\\|b.pdf>)");
      expect([...file.fileHrefs]).toEqual(["./a|b.pdf"]);
      expect(markdownWithFileEmbeds(fileTable, () => null).markdown).toBe(fileTable);
    }
    {
      const source =
        '- Results\n  Plot\n  | --- |\n  <img src="//cdn.example.com/plot.png" alt="Plot">';
      const doc = nativeMarkdownDocument(source);
      expect(doc.text).toContain("![Plot](<https://cdn.example.com/plot.png>)");
      expect(doc.imageHrefByUrl.get("https://cdn.example.com/plot.png")).toBe(
        "//cdn.example.com/plot.png",
      );
      expect(
        rewriteInlineMarkdownImageUrls(
          source,
          new Map([["//cdn.example.com/plot.png", "https://host.test/signed.png?token=1"]]),
        ),
      ).toContain("https://host.test/signed.png?token=1");
    }
    for (const [href, expected] of [
      ["https://example.com/plot(1).png", "https://example.com/plot(1).png"],
      ["//cdn.example.com/plot.png", "https://cdn.example.com/plot.png"],
    ]) {
      for (const title of ["", ' "Plot title"']) {
        const source = `- Results\n  Plot\n  | --- |\n  ![Plot](${href}${title})`;
        const document = nativeMarkdownDocument(source);
        expect(document.text).toContain(`![Plot](<${expected}>${title})`);
        expect(document.imageHrefByUrl.get(expected!)).toBe(href);
        expect(markdownForNativeRendering(document.text)).toBe(document.text);
      }
    }
  });

  it("leaves HTML images inside multiline image titles literal", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const image = [
        '![Cover](https://example.com/cover.png "Caption',
        "<img src='https://example.com/other.png' alt='Nested'>",
        'end")',
      ].join(ending);
      const source = `${image}${ending}${ending}<img src='https://example.com/real.png' alt='Real'>`;
      expect(markdownForNativeRendering(source)).toContain(image.replace(/\r\n|\r/g, "\n"));
      expect(markdownForNativeRendering(source)).toContain(
        "![Real](<https://example.com/real.png>)",
      );
      expect(extractInlineMarkdownImageUrls(source)).not.toContain("https://example.com/other.png");
    }
  });

  it("keeps HTML-contained fenced examples literal across blank lines", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const boundary of ["# Heading", "", "---", "- Item"]) {
        const source = [
          "<details>",
          "Example `",
          boundary,
          '<img src="./visible.png">',
          "Closing `",
          "</details>",
        ].join(ending);
        expect(extractInlineMarkdownImageUrls(source)).toEqual(["./visible.png"]);
      }
      const paragraph = [
        "<details>",
        "Example `",
        '<img src="./literal.png">',
        "Closing `",
        "</details>",
      ].join(ending);
      expect(extractInlineMarkdownImageUrls(paragraph)).toEqual([]);
    }

    {
      const source =
        "Intro\r<details>\n\n- Results\n  Plot\n  | --- |\n  ![Plot](./plot.png)\n\n~~~md\nexample\n~~~";
      expect(markdownParts(source).filter((part) => part.kind === "image")).toEqual([]);
    }
    for (const ending of ["\n", "\r\n", "\r"]) {
      const code = ["    <details>", "", "~~~md", "example", "~~~"].join(ending);
      expect(markdownForNativeRendering(code)).toContain("    <details>");
    }
    {
      const source = "Example \\<details>\n\n```md\nexample\n```";
      expect(markdownForNativeRendering(source)).toBe(source);
      expect(
        markdownForNativeRendering("<details>\n~~~md\nexample\n~~~\n</details>"),
      ).not.toContain("<details>");
    }
    expect(extractInlineMarkdownImageUrls("<span>![Visible](./visible.png)</span>")).toEqual([
      "./visible.png",
    ]);
    for (const ending of ["\n", "\r\n", "\r"]) {
      const source = [
        "<details>",
        "~~~md",
        "Example",
        "",
        "![Literal](./literal.png)",
        "~~~",
        "![Outside](./outside.png)",
        "</details>",
      ].join(ending);
      expect(extractInlineMarkdownImageUrls(source)).toEqual(["./outside.png"]);
      expect(markdownForNativeRendering(source)).not.toContain("<details>");
      expect(markdownForNativeRendering(source)).toContain(
        ["~~~md", "Example", "", "![Literal](./literal.png)", "~~~"].join(ending),
      );
      expect(markdownParts(source).filter((part) => part.kind === "image")).toMatchObject([
        { image: { url: "./outside.png" } },
      ]);
    }
  });

  it("preserves an image title with a pipe inside a retained table cell", () => {
    const source =
      '- Intro\n  | Plot |\n  | --- |\n  ![Plot](https://example.com/plot.png "before|after")';
    const document = nativeMarkdownDocument(source);
    expect(document.text).toContain('"before\\|after"');
    expect(markdownParts(source)).toEqual([expect.objectContaining({ kind: "markdown" })]);
  });

  it("keeps video rows in tables as playable links while preserving image cells", () => {
    const pipeVideo = "https://example.com/demo.mp4?q=a|b";
    for (const embed of [`![Demo](<${pipeVideo}>)`, `<img src="${pipeVideo}" alt="Demo">`]) {
      const doc = nativeMarkdownDocument(`- Clips\n  | Clip |\n  | --- |\n  | ${embed} |`);
      expect([...doc.videoByAlias.values()].map((video) => video.url)).toEqual([pipeVideo]);
      expect(JSON.parse(doc.embeddedLinksJson)[0].destination).toBe(pipeVideo);
    }
    for (const image of [
      "![Demo](https://example.com/demo.mp4)",
      '<img src="https://example.com/demo.mp4" alt="Demo">',
    ]) {
      const source = `- Clips\n  Clip\n  | --- |\n  Watch!${image}`;
      expect(nativeMarkdownDocument(source).text).toContain("Watch\\![Demo](");
    }
    for (const image of [
      "![Demo](https://example.com/demo.mp4)",
      "![Demo][clip]",
      '<img src="https://example.com/demo.mp4" alt="Demo">',
    ]) {
      const source = `- Clips\n  Clip\n  | --- |\n  [${image}](https://example.com/docs)\n\n[clip]: https://example.com/demo.mp4`;
      expect(markdownForNativeRendering(source)).toContain("[Demo](https://example.com/docs)");
      expect(nativeMarkdownDocument(source).videoByAlias.size).toBe(0);
    }
    {
      const url = "https://example.com/demo.mp4?a=1";
      for (const [authored, prepared] of [
        ["&b=2", "&b=2"],
        ["&amp;b=2", "&b=2"],
        ["\\&amp;b=2", "&amp;b=2"],
      ]) {
        const source = `- Clips\n  Clip\n  | --- |\n  ![Demo](${url}${authored})`;
        const doc = nativeMarkdownDocument(source);
        expect(doc.videoByAlias.get("t3-video:0:0")).toEqual({ url: url + prepared, alt: "Demo" });
        const android = nativeMarkdownDocument(source);
        expect(JSON.parse(android.embeddedLinksJson)).toEqual([
          { url: "t3-video:0:0", destination: url + prepared },
        ]);
        for (const caller of ["[]", "[ ]", " \n[\t]\n "]) {
          expect(JSON.parse(joinLinksJson(android.embeddedLinksJson, caller))).toEqual([
            { url: "t3-video:0:0", destination: url + prepared },
          ]);
        }
        const caller = ' \n[{"url":"https://example.com","color":"#0096af"}]\n ';
        expect(JSON.parse(joinLinksJson(android.embeddedLinksJson, caller))).toEqual([
          ...JSON.parse(android.embeddedLinksJson),
          ...JSON.parse(caller),
        ]);
        expect(JSON.parse(joinLinksJson(caller, android.embeddedLinksJson))).toEqual([
          ...JSON.parse(caller),
          ...JSON.parse(android.embeddedLinksJson),
        ]);
        expect(android.text).toContain("[Demo](<t3-video:0:0>)");
      }
      const collision = nativeMarkdownDocument(
        `- Clips\n  Clip\n  | --- |\n  ![Decoded](${url}&b=2)\n  ![Literal](${url}\\&amp;b=2)`,
      );
      expect(collision.videoByAlias.get("t3-video:0:1")?.alt).toBe("Literal");
      const ordinary = `[Docs](${url}&amp;b=2)`;
      const android = nativeMarkdownDocument(`${ordinary}\n\n![Demo](${url}&b=2)`);
      expect(android.text).toContain(ordinary);
      expect(android.text).toContain("[Demo](<t3-video:0:0>)");
      expect(JSON.parse(android.embeddedLinksJson)).toEqual([
        { url: "t3-video:0:0", destination: url + "&b=2" },
      ]);
      const reserved = nativeMarkdownDocument(`t3-video:0:0\n\n![Demo](${url}&b=2)`);
      expect(JSON.parse(reserved.embeddedLinksJson)[0].url).toBe("t3-video:1:0");
    }
    const source =
      "- Clips\n  Clip\n  | --- |\n  ![Walkthrough](https://example.com/demo.mp4)\n  ![Poster](https://example.com/poster.png)";
    expect(markdownParts(source).every((part) => part.kind === "markdown")).toBe(true);
    const native = markdownForNativeRendering(source);
    expect(native).toContain("[Walkthrough](<t3-video:0:0>)");
    expect(native).not.toContain("![Walkthrough]");
    expect(nativeMarkdownDocument(source).videoByAlias.get("t3-video:0:0")).toEqual({
      url: "https://example.com/demo.mp4",
      alt: "Walkthrough",
    });
    expect(native).toContain("![Poster]");
    expect(markdownForNativeRendering(native)).toBe(native);
  });

  it("finds only referenced definitions despite caption entities and escaped or Unicode labels", () => {
    const quoted = "> [a\n> b]\n\n- Result\n\n  | Link |\n  | --- |\n  | [Guide][g] |";
    expect(
      markdownReferenceDefinitionsForFragments(
        `${quoted}\n\n![Outside](./outside.png)\n\n[a b]: /a\n[g]: /guide\n[unused]: /unused`,
        [quoted],
      ),
    ).toEqual([["[a b]: /a", "[g]: /guide"]]);

    for (const ending of ["\n", "\r\n", "\r"]) {
      const definition = "[a\\ b]: https://example.com/guide";
      expect(
        markdownReferenceDefinitionsForFragments(definition, [`- [Guide][a\\${ending}b]`]),
      ).toEqual([[definition]]);
    }
    const escaped = "\\[".repeat(4000) + " [Guide][g]";
    expect(
      markdownReferenceDefinitionsForFragments("[g]: /guide\n[unused]: /unused", [escaped]),
    ).toEqual([["[g]: /guide"]]);

    const source =
      "[plain]: ./plain.png\n[Revenue &amp; cost]: ./entity.png\n[café]: ./unicode.png\n[escaped\\]]: ./escaped.png";
    const fragments = [
      "Revenue & cost: ![Plot][plain]",
      "![Revenue &amp; cost]",
      "![café]",
      "![escaped\\]]",
    ];
    expect(markdownReferenceDefinitionsForFragments(source, fragments)).toEqual([
      ["[plain]: ./plain.png"],
      ["[Revenue &amp; cost]: ./entity.png"],
      ["[café]: ./unicode.png"],
      ["[escaped\\]]: ./escaped.png"],
    ]);
  });

  it("keeps undefined full references literal while resolving shortcut and collapsed images", () => {
    const source =
      "- Intro\n  | Plot |\n  | --- |\n  | ![Plot][missing] |\n\n[Plot]: https://example.com/p.png";
    expect(markdownForNativeRendering(source)).toContain("![Plot][missing]");
    expect(extractInlineMarkdownImageUrls(source)).toEqual([]);
    for (const image of ["![Plot]", "![Plot][]"])
      expect(markdownForNativeRendering(source.replace("![Plot][missing]", image))).toContain(
        "![Plot](<https://example.com/p.png>)",
      );
  });

  it("leaves image syntax in reference-definition titles untouched", () => {
    const source =
      "[Guide][g]\n\n[g]: https://example.com/docs '![Plot][p]'\n[p]: https://example.com/it's.png";
    expect(markdownForNativeRendering(source)).toBe(source);
    expect(extractInlineMarkdownImageUrls(source)).toEqual([]);
  });

  it("keeps reference image syntax inside link titles and destinations literal", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const source = `[Guide](https://example.com/docs "![Plot][p]")${ending}${ending}[p]: https://example.com/p.png`;
      expect(markdownForNativeRendering(source)).toBe(source);
      expect(extractInlineMarkdownImageUrls(source)).toEqual([]);
      const label = `[![Plot][p]](https://example.com/docs)${ending}${ending}[p]: https://example.com/p.png`;
      expect(markdownForNativeRendering(label)).toContain(
        "[![Plot](<https://example.com/p.png>)](https://example.com/docs)",
      );
    }
  });

  it("classifies tables after image destination rewrites without moving source image lines", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const source = [
        "- Intro",
        `  | <img src="https://example.com/head.png?q=a|b"> | Status |`,
        "  | --- | --- |",
        "  ![Plot](https://example.com/plot.png)",
        "",
        "![Outside](https://example.com/outside.png)",
      ].join(ending);
      const parts = markdownParts(source);
      expect(parts.filter((part) => part.kind === "image")).toMatchObject([
        { line: 5, image: { alt: "Outside" } },
      ]);
      const table = parts.find((part) => part.kind === "markdown");
      if (table?.kind !== "markdown") throw new Error("Missing retained table");
      expect(table.text).toContain("![Plot](https://example.com/plot.png)");
      expect(markdownForNativeRendering(table.text)).toContain("head.png?q=a%7Cb");
    }
  });

  it("retains quoted fence bodies with optional space after each quote marker", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const [opener, body, closer] of [
        ["> ", ">", "> "],
        [">", "> ", ">"],
        ["> > ", "> >", "> > "],
        ["> - ", ">   ", ">   "],
        ["- > ", "  >", "  > "],
        ["> - > ", ">   >", ">   > "],
      ]) {
        const source = [
          "<details>",
          opener + "~~~md",
          body + `<img src="https://example.com/example.png">`,
          closer + "~~~",
          "![Outside](./outside.png)",
          "</details>",
        ].join(ending);
        expect(extractInlineMarkdownImageUrls(source)).toEqual(["./outside.png"]);
        expect(markdownForNativeRendering(source)).not.toContain(
          "![](<https://example.com/example.png>)",
        );
      }
      const outdent = [
        "<details>",
        "> ~~~md",
        `<img src="https://example.com/outside.png">`,
        "</details>",
      ].join(ending);
      expect(extractInlineMarkdownImageUrls(outdent)).toEqual(["https://example.com/outside.png"]);
    }
  });

  it("leaves image-like tags in link titles and destinations literal", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const title = `[Guide](https://example.com/docs "<img src='https://example.com/p.png' alt='&quot;'>")`;
      const destination = `[Guide](https://example.com/<img/src='p.png'>)`;
      for (const source of [title, destination]) {
        expect(markdownForNativeRendering(source)).toBe(source);
        expect(extractInlineMarkdownImageUrls(source)).toEqual([]);
        expect(markdownParts(source)).toEqual([{ kind: "markdown", text: source, line: 0 }]);
      }
      const table = [
        "- Intro",
        "  | Plot |",
        "  | --- |",
        "  | <img src='https://example.com/real.png' alt='Real'> |",
      ].join(ending);
      expect(markdownForNativeRendering(table)).toContain(
        "![Real](<https://example.com/real.png>)",
      );
      expect(extractInlineMarkdownImageUrls(table)).toEqual(["https://example.com/real.png"]);
    }
  });

  it("rejects fence openers indented beyond their actual HTML container", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const fence of ["~~~", "```md"]) {
        for (const prefix of ["    ", "\t", ">     ", "-     ", "    - "]) {
          const source = [
            "<details>",
            prefix + fence,
            "![Outside](https://example.com/outside.png)",
            "</details>",
          ].join(ending);
          expect(extractInlineMarkdownImageUrls(source)).toEqual([
            "https://example.com/outside.png",
          ]);
          expect(
            markdownParts(source).some(
              (part) => part.kind === "image" && part.image.alt === "Outside",
            ),
          ).toBe(true);
        }
      }
      for (const prefix of ["", " ", "  ", "   ", "- ", "  - ", "> ", "> - "]) {
        const indent = prefix.includes(">") ? ">   " : prefix.includes("-") ? "    " : "";
        const source = [
          "<details>",
          prefix + "~~~",
          indent + "![Example](./example.png)",
          indent + "~~~",
          "![Outside](./outside.png)",
          "</details>",
        ].join(ending);
        expect(extractInlineMarkdownImageUrls(source)).toEqual(["./outside.png"]);
      }
    }
  });

  it("rejects fence closers more than three columns past their container", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const fence of ["~~~", "```"]) {
        for (const [open, fake, real] of [
          ["- ", "      ", "  "],
          ["> - ", ">       ", ">   "],
          ["  ", "    ", ""],
        ]) {
          const source = [
            "<details>",
            `${open}${fence}md`,
            `${fake}${fence}`,
            `${real}![Example](./example.png)`,
            `${real}${fence}`,
            "![Outside](./outside.png)",
            "</details>",
          ].join(ending);
          expect(extractInlineMarkdownImageUrls(source)).toEqual(["./outside.png"]);
          expect(markdownParts(source).filter((part) => part.kind === "image")).toMatchObject([
            { image: { alt: "Outside", url: "./outside.png" } },
          ]);
        }
      }
    }
  });

  it("retains multiline-header table images after a BOM-prefixed fenced preamble", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const lines = [
        "\uFEFF~~~md",
        "example",
        "~~~",
        "",
        "- Results",
        "  Name | `/Users/me/file.ts",
        "  `",
        "  --- | ---",
        "  ![Plot](./plot.png)",
        "  Following row",
        "",
        "![Outside](./outside.png)",
      ];
      expect(markdownParts(lines.join(ending))).toEqual([
        { kind: "markdown", line: 0, text: lines.slice(0, -1).join("\n") },
        { kind: "image", line: 11, image: { alt: "Outside", url: "./outside.png" } },
      ]);
    }
  });

  it("keeps extra quote markers literal inside an HTML-contained list fence", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const fence of ["~~~", "```"]) {
        for (const [open, inner, fake] of [
          ["- ", "  ", "  > "],
          ["> - ", ">   ", ">   > "],
        ]) {
          const source = [
            "<details>",
            `${open}${fence}md`,
            `${fake}${fence}`,
            `${inner}![Example](./example.png)`,
            `${inner}<img src="./html-example.png">`,
            `${inner}${fence}`,
            "![Outside](./outside.png)",
            "</details>",
          ].join(ending);
          expect(extractInlineMarkdownImageUrls(source)).toEqual(["./outside.png"]);
          expect(markdownParts(source).filter((part) => part.kind === "image")).toMatchObject([
            { image: { alt: "Outside", url: "./outside.png" } },
          ]);
        }
      }
    }
  });

  it("resolves retained image references discovered inside HTML for native rendering", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const source = [
        "- Results",
        "  Plot",
        "  | --- |",
        "  ![Plot][p]",
        "",
        "<details>",
        "[p]: https://example.com/plot.png?first=1&second=2",
        "</details>",
        "",
        "[p]: https://example.com/duplicate.png",
      ].join(ending);
      expect(markdownParts(source).map((part) => part.kind)).toEqual(["markdown"]);
      expect(extractInlineMarkdownImageUrls(source)).toEqual([
        "https://example.com/plot.png?first=1&second=2",
      ]);
      expect(markdownForNativeRendering(source)).toContain(
        "![Plot](<https://example.com/plot.png?first=1&amp;second=2>)",
      );
      expect(markdownForNativeRendering("[p]: https://first.png\n\n" + source)).toContain(
        "![Plot](<https://first.png>)",
      );
    }
    const windows = String.raw`- Results
  Plot
  | --- |
  ![Plot][p]

[p]: <C:\work\plot.png>`;
    expect(markdownForNativeRendering(windows)).toContain(
      String.raw`![Plot](<C:\\work\\plot.png>)`,
    );
  });

  it("ends an unclosed HTML-contained list fence at its outdented image", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const fence of ["~~~", "```"]) {
        for (const [marker, inner, outer] of [
          ["- ", "  ", ""],
          ["2. ", "   ", ""],
          ["> - ", ">   ", "> "],
        ]) {
          const source = [
            "<details>",
            `${marker}${fence}md`,
            `${inner}![Example](./example.png)`,
            `${outer}![Outside](./outside.png)`,
            "</details>",
          ].join(ending);
          expect(extractInlineMarkdownImageUrls(source)).toEqual(["./outside.png"]);
          const rewritten = rewriteInlineMarkdownImageUrls(
            source,
            new Map([
              ["./example.png", "https://wrong"],
              ["./outside.png", "https://signed"],
            ]),
          );
          expect(rewritten).toContain("![Outside](<https://signed>)");
          expect(rewritten).toContain("![Example](./example.png)");
          if (outer === "")
            expect(markdownParts(source).filter((part) => part.kind === "image")).toMatchObject([
              { image: { alt: "Outside", url: "./outside.png" } },
            ]);
        }
        const topLevel = [
          "<details>",
          `${fence}md`,
          "![Example](./example.png)",
          "</details>",
        ].join(ending);
        expect(extractInlineMarkdownImageUrls(topLevel)).toEqual([]);
      }
    }
  });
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

  it("keeps list-fenced HTML examples out of image extraction", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const marker of ["- ", "2. ", "  - "]) {
        const source = [
          "<details>",
          `${marker}~~~md`,
          "    ![Example](./example.png)",
          "    ~~~",
          "</details>",
          "",
          "![Outside](./outside.png)",
        ].join(ending);
        expect(markdownParts(source).filter((part) => part.kind === "image")).toMatchObject([
          { image: { alt: "Outside", url: "./outside.png" } },
        ]);
        expect(extractInlineMarkdownImageUrls(source)).toEqual(["./outside.png"]);
      }
    }
  });

  it("keeps image rows inside confirmed tables while extracting standalone images", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      for (const delimiter of ["| --- |", ":---:"]) {
        const table = [
          "- Results",
          "  Plot",
          `  ${delimiter}`,
          "  ![Plot](https://example.com/plot.png)",
          "  Following row",
        ].join(ending);
        const markdown = `${table}${ending}${ending}![Outside](./outside.png)`;
        expect(markdownParts(markdown)).toEqual([
          { kind: "markdown", line: 0, text: table.replaceAll(ending, "\n") + "\n" },
          { kind: "image", line: 6, image: { alt: "Outside", url: "./outside.png" } },
        ]);
      }
    }
    expect(markdownParts("Not a table\n  ![Shot](./shot.png)")).toEqual([
      { kind: "markdown", line: 0, text: "Not a table" },
      { kind: "image", line: 1, image: { alt: "Shot", url: "./shot.png" } },
    ]);
  });

  it("keeps image rows in tables exposed by multiline file-link rewriting", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const table = [
        "- Results",
        "  Name | `/Users/me/file.ts",
        "  `",
        "  --- | ---",
        "  ![Plot](./plot.png)",
        "  Following row",
      ].join(ending);
      const interrupted = ["Unmatched `", "![Outside](./outside.png)", table].join(ending + ending);
      expect(
        markdownParts(interrupted)
          .filter((part) => part.kind === "image")
          .map((part) => part.image.alt),
      ).toEqual(["Outside"]);
      const markdown = `${table}${ending}${ending}![Outside](./outside.png)`;
      expect(markdownParts(markdown)).toEqual([
        { kind: "markdown", line: 0, text: table.replaceAll(ending, "\n") + "\n" },
        { kind: "image", line: 7, image: { alt: "Outside", url: "./outside.png" } },
      ]);
    }
    const preceding =
      "`/Users/me/before.ts\n`\n\n- Results\n  Plot\n  | --- |\n  ![Cell](./cell.png)\n  Following row\n\n![Outside](./outside.png)";
    expect(markdownParts(preceding).filter((part) => part.kind === "image")).toEqual([
      { kind: "image", line: 9, image: { alt: "Outside", url: "./outside.png" } },
    ]);
  });

  it("retains table image references across outside-image splits", () => {
    const mixed =
      "- Results\n\n  | First | Second |\n  | --- | --- |\n  | ![First][a] | ![Second][b] |\n\n![Outside](./outside.png)\n\n<details>\n[a]: //cdn.test/R&D.png\n</details>\n\n[b]: //cdn.test/R&amp;amp;D.png";
    const repaired = markdownParts(mixed)[0];
    if (repaired?.kind !== "markdown") throw new Error("Missing mixed table");
    expect(repaired.images).toEqual([
      { alt: "First", url: "//cdn.test/R&D.png" },
      { alt: "Second", url: "//cdn.test/R&amp;D.png" },
    ]);
    const repairedDoc = nativeMarkdownDocument(repaired.text);
    for (const href of ["//cdn.test/R&D.png", "//cdn.test/R&amp;D.png"])
      expect(
        repaired.imageHrefByUrl?.get(`https:${href}`) ??
          repairedDoc.canonicalImageHrefByUrl.get(`https:${href}`),
      ).toBe(href);

    for (const destination of [
      String.raw`C:\work\.clips\demo.mp4`,
      String.raw`https://example.com/demo.mp4?q=a\\!b`,
    ]) {
      const list = "- Results\n  | Clip |\n  | --- |\n  | ![Demo][p] |";
      const definition = `<details>\n[p]: ${destination}\n</details>`;
      const unsplit = nativeMarkdownDocument(`${list}\n\n${definition}`);
      const table = markdownParts(`${list}\n\n![Outside](./outside.png)\n\n${definition}`)[0];
      if (table?.kind !== "markdown") throw new Error("Missing retained table");
      const split = nativeMarkdownDocument(table.text);
      const url = [...unsplit.videoByAlias.values()][0]?.url;
      expect(url).toBeDefined();
      expect([...split.videoByAlias.values()][0]?.url).toBe(url);
      expect(markdownLinkUrls(`${list}\n\n${definition}`)).toContain(url);
    }

    const mixedDirect =
      "- Results\n\n  | First | Second |\n  | --- | --- |\n  | ![First][p] | ![Second](<https://example.com/R&amp;.png>) |\n\n![Outside](./outside.png)\n\n<details>\n[p]: https://example.com/R&amp;amp;.png\n</details>";
    const mixedDirectPart = markdownParts(mixedDirect)[0]!;
    if (mixedDirectPart.kind !== "markdown") throw new Error("missing retained table");
    expect(mixedDirectPart.text).toContain("![Second](<https://example.com/R&amp;.png>)");
    expect(mixedDirectPart.images?.map((image) => image.url)).toEqual([
      "https://example.com/R&amp;.png",
      "https://example.com/R&.png",
    ]);
    expect(
      extractInlineMarkdownImageUrls(nativeMarkdownDocument(mixedDirectPart.text).text),
    ).toHaveLength(2);

    const signedDirect = rewriteInlineMarkdownImageUrls(
      mixedDirect,
      new Map([
        ["https://example.com/R&amp;.png", "https://signed.test/first"],
        ["https://example.com/R&.png", "https://signed.test/second"],
      ]),
    );
    expect(signedDirect).toContain("![First](<https://signed.test/first>)");
    expect(signedDirect).toContain("![Second](<https://signed.test/second>)");
    expect(mixedDirectPart.imageHrefByUrl?.get("https://example.com/R&.png")).toBe(
      "https://example.com/R&.png",
    );

    for (const [reference, alt] of [
      ["![Plot][p]", "Plot"],
      ["![p][]", "p"],
      ["![p]", "p"],
    ]) {
      const source = `- Results\n  Plot\n  | --- |\n  ${reference}\n  Following row\n\n![Outside](./outside.png)\n\n[p]: <./plot.png> "Plot title"`;
      const parts = markdownParts(source);
      expect(parts.filter((part) => part.kind === "image")).toEqual([
        { kind: "image", line: 6, image: { alt: "Outside", url: "./outside.png" } },
      ]);
      const table = parts[0];
      if (table?.kind !== "markdown") throw new Error("Expected table fragment");
      expect(table.line).toBe(0);
      expect(extractInlineMarkdownImageUrls(table.text)).toEqual(["./plot.png"]);
      expect(
        rewriteInlineMarkdownImageUrls(
          table.text,
          new Map([["./plot.png", "https://signed.example/plot"]]),
        ),
      ).toContain("(<https://signed.example/plot>)");
      expect(markdownForNativeRendering(table.text)).toContain(
        `| ![${alt}](<./plot.png>) |\n  | Following row |`,
      );
    }
  });

  it("isolates table references from an earlier fragment's unclosed list fence", () => {
    const source =
      "- First\n  | A |\n  | --- |\n  | [Guide](https://example.com/guide) |\n\n  ~~~md\n  fenced\n\n![Outside](./outside.png)\n\n  - Second\n    | Plot |\n    | --- |\n    | ![Plot][p] |\n\n![Tail](./tail.png)\n\n[p]: ./plot.png\n[unused]: ./unused.png";
    const table = markdownParts(source).find(
      (part) => part.kind === "markdown" && part.text.includes("Second"),
    );
    if (table?.kind !== "markdown") throw new Error("Expected second table fragment");
    expect(table.text).toContain("[p]: ./plot.png");
    expect(table.text).not.toContain("[unused]");
    expect(extractInlineMarkdownImageUrls(table.text)).toEqual(["./plot.png"]);
    for (const [definition, reference] of [
      ["[pk]: ./plot.png", "![pK]"],
      ["[a b]: ./plot.png", "![a\n b]"],
      ["[a\\*b]: ./plot.png", "![a\\*b]"],
      ["[p]: ./plot.png", "![P]"],
    ])
      expect(markdownReferenceDefinitionsForFragments(definition!, [reference!])).toEqual([
        [definition],
      ]);
  });

  it("preserves first-definition precedence for a table image after a split", () => {
    const source =
      "[p]: ./first.png\n\n![Outside](./outside.png)\n\n- Results\n  Plot\n  | --- |\n  ![Plot][p]\n  Following row\n\n[p]: ./second.png";
    const table = markdownParts(source).find(
      (part) => part.kind === "markdown" && part.text.includes("- Results"),
    );
    if (table?.kind !== "markdown") throw new Error("Expected table fragment");
    expect(table.line).toBe(3);
    expect(extractInlineMarkdownImageUrls(table.text)).toEqual(["./first.png"]);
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

    const bare = `<span data-by=it's> It's an image <img src="https://example.com/plot.png">`;
    for (const ending of ["\n", "\r\n", "\r"]) {
      const source = `Example <unfinished${ending}${ending}<img src="https://example.com/plot.png">`;
      expect(extractInlineMarkdownImageUrls(source)).toEqual(["https://example.com/plot.png"]);
      expect(
        rewriteInlineMarkdownImageUrls(
          source,
          new Map([["https://example.com/plot.png", "https://signed/plot.png"]]),
        ),
      ).toContain("https://signed/plot.png");
    }
    expect(extractInlineMarkdownImageUrls(bare)).toEqual(["https://example.com/plot.png"]);
    expect(
      rewriteInlineMarkdownImageUrls(
        bare,
        new Map([["https://example.com/plot.png", "https://signed/plot.png"]]),
      ),
    ).toContain("https://signed/plot.png");
    for (const prefix of ["Example \\", "Example \\\\\\"]) {
      const source = `${prefix}<!-- literal <img src="https://example.com/plot.png"> -->`;
      expect(extractInlineMarkdownImageUrls(source)).toEqual(["https://example.com/plot.png"]);
      expect(
        rewriteInlineMarkdownImageUrls(
          source,
          new Map([["https://example.com/plot.png", "https://signed/plot.png"]]),
        ),
      ).toContain("https://signed/plot.png");
    }
    expect(
      extractInlineMarkdownImageUrls(
        'Example <!-- literal <img src="https://example.com/plot.png"> -->',
      ),
    ).toEqual([]);
    expect(
      extractInlineMarkdownImageUrls(
        '<div>\n\\<!-- literal <img src="https://example.com/plot.png"> -->\n</div>',
      ),
    ).toEqual([]);
    // A `>` inside a quoted attribute does not end the tag, in a list item either.
    const listed = `- <img title='a > b' src="/tmp/a.png" data-by=it's alt="Shot"> after`;
    expect(extractInlineMarkdownImageUrls(listed)).toEqual(["/tmp/a.png"]);
    expect(
      rewriteInlineMarkdownImageUrls(listed, new Map([["/tmp/a.png", "https://signed"]])),
    ).toBe("- ![Shot](<https://signed>) after");

    // In a table cell the native renderer would show the raw tag.
    expect(
      markdownForNativeRendering(
        '| <img src="https://x.dev/a.png?a=1&amp;b=2" width="180"> | <img alt="B|C" src="/b.png"> |',
      ),
    ).toBe("| ![](<https://x.dev/a.png?a=1&amp;b=2>) | ![B\\|C](</b.png>) |");
    expect(
      markdownParts(markdownForNativeRendering('<img src="https://x.dev/a.png?a=1&amp;b=2">')),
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
    const parts = markdownParts(clips.join("\n"));
    const standaloneVideo = parts.find((part) => part.kind === "image");
    expect(standaloneVideo).toMatchObject({ image: { url: "./clip.mp4" } });
    const rendered = parts
      .filter((part) => part.kind === "markdown")
      .map((part) => {
        const document = nativeMarkdownDocument(part.text);
        let text = document.text;
        for (const [alias, video] of document.videoByAlias) {
          text = text.replace(alias, video.url);
        }
        return text;
      })
      .join("\n");
    for (const expected of [
      ...clips.slice(0, 2),
      "Watch [Demo](<./clip.mp4>) here.",
      "- [clip\\.mp4](<./clip.mp4>)",
      "    - [Nested](<./clip.mp4>)",
      "      [More](<./clip.mp4>)",
      "`![Demo](./clip.mp4)` and [Demo](https://example.com)",
      "Try `video:\n![Demo](./clip.mp4)` then [Demo](<./clip.mp4>) here.",
    ]) {
      expect(rendered).toContain(expected);
    }
    const sample = "Write ``example:\n![Demo](./clip.mp4)\nend``.";
    expect(markdownParts(sample)).toEqual([{ kind: "markdown", line: 0, text: sample }]);
    expect(extractInlineMarkdownImageUrls(sample)).toEqual([]);
  });

  it("routes escaped video links separately from authored URLs", () => {
    const raw = "https://example.com/a|b.mp4";
    const escaped = "https://example.com/a%7Cb.mp4";
    const list = `- ![Demo](${raw})`;
    const plain = nativeMarkdownDocument(list);
    const [plainAlias] = plain.videoByAlias.keys();
    expect(plain.text).toBe(`- [Demo](<${plainAlias}>)`);
    expect(plain.videoByAlias.get(plainAlias!)?.url).toBe(raw);

    const browser = `[Browser](${escaped})`;
    const mixed = nativeMarkdownDocument(`${list} ![Second](${escaped}) ${browser}`);
    const [first, second] = mixed.videoByAlias.keys();
    expect(mixed.text).toBe(`- [Demo](<${first}>) [Second](<${second}>) ${browser}`);
    expect([...mixed.videoByAlias.values()].map((target) => target.url)).toEqual([raw, escaped]);
    expect(mixed.videoByAlias.has(escaped)).toBe(false);

    const reference = nativeMarkdownDocument(
      `- ![Demo][clip]\n\n[Browser][clip]\n\n[clip]: ${escaped}`,
    );
    const [alias] = reference.videoByAlias.keys();
    expect(reference.videoByAlias.has(escaped)).toBe(false);
    expect(reference.videoByAlias.get(alias!)?.url).toBe(escaped);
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
    {
      const doc = nativeMarkdownDocument("[Open](./report.pdf)\n\n![Report](./report.pdf)");
      const links = JSON.parse(markdownLinksJson(doc.text, "#0096af"));
      expect(links[0].pill.label).toBe("report.pdf");
      expect(doc.text).toContain("[Report](<t3-file:0:0>)");
      expect(doc.fileHrefByAlias.get("t3-file:0:0")).toBe("./report.pdf");
    }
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

describe("native table preparation", () => {
  it("keeps tables inside bullet and ordered list items with or without a blank line", () => {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const source = ["- Item", "", "  A \\| B", "  | --- |", "  cell"].join(ending);
      expect(markdownTableLineRanges(source).length).toBeGreaterThan(0);
      const prepared = markdownForNativeRendering(source);
      expect(prepared).toContain("  | A \\| B |");
      expect(markdownForNativeRendering(prepared)).toBe(prepared);
    }
    const completed = "- Item\n\n  | Name |\n  | --- |\n  Alice |\n  | Bob |";
    const normalized = markdownForNativeRendering(completed);
    expect(normalized).toContain("  | Alice |");
    expect(normalized).toContain("  | Bob |");
    expect(markdownForNativeRendering(normalized)).toBe(normalized);
    expect(
      markdownForNativeRendering("- Item\n\n  | A | B |\n  | --- | --- |\n  Alice | Bo")
        .split("\n")
        .at(-1),
    ).toBe("  | Alice | Bo");

    for (const ending of ["\n", "\r\n", "\r"]) {
      const tail = ["- Item", "  Name", "  :---:", "  Alic"].join(ending);
      expect(
        markdownForNativeRendering(tail)
          .split(/\r\n|[\r\n]/)
          .at(-1),
      ).toBe("  | Alic");
      expect(markdownForNativeRendering(tail + ending)).toContain("| Alic |");
    }

    for (const ending of ["\n", "\r\n", "\r"]) {
      const rows = [
        "- Item",
        "",
        "  | Name | Value |",
        "  | --- | --- |",
        "  Alice | 1",
        "  | Bob | 2 |",
      ].join(ending);
      expect(markdownForNativeRendering(rows)).toContain(
        ["  | Alice | 1 |", "  | Bob | 2 |"].join(ending),
      );
    }

    const sameLine = "1. Name | Value\n   --- | ---\n   Alice | 1";
    expect(nativeMarkdownDocument(sameLine).text).toBe(sameLine.replace("   Alice", "   | Alice"));
    for (const marker of ["-", "3."]) {
      const indent = " ".repeat(marker.length + 1);
      const header = `${indent}| Name | Value |`;
      const rows = `${indent}| --- | --- |\n${indent}| a | 1 |`;
      const expected = `${marker} Intro\n\n${header}\n${rows}`;
      expect(markdownForNativeRendering(`${marker} Intro\n${header}\n${rows}`)).toBe(expected);
      expect(markdownForNativeRendering(expected)).toBe(expected);
    }
  });
});
