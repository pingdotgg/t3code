import { describe, expect, it } from "vite-plus/test";

import {
  collectComposerInlineTokens as collectWithoutMath,
  type CollectComposerInlineTokensOptions,
  composerFileLinksToPlainText,
  composerMathRanges,
  restoreTrailingTokenSpace,
} from "./composerInlineTokens.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { serializeComposerFileLink } from "./composerTrigger.ts";

const collectComposerInlineTokens = (
  text: string,
  options: CollectComposerInlineTokensOptions = {},
) => collectWithoutMath(text, { findMath: markdownMathRanges, ...options });

describe("collectComposerInlineTokens", () => {
  it("collects file links, mentions, and skills with source ranges", () => {
    const text = "Use $ui and inspect [Chat.tsx](src/Chat.tsx) with @AGENTS.md please";

    expect(collectComposerInlineTokens(text)).toEqual([
      {
        type: "skill",
        value: "ui",
        source: "$ui",
        start: 4,
        end: 7,
      },
      {
        type: "mention",
        value: "src/Chat.tsx",
        source: "[Chat.tsx](src/Chat.tsx)",
        start: 20,
        end: 44,
      },
      {
        type: "mention",
        value: "AGENTS.md",
        source: "@AGENTS.md",
        start: 50,
        end: 60,
      },
    ]);
  });

  it.each(["$", "€", "𑿝"])("collects %s skill names that begin with a digit", (prefix) => {
    expect(collectComposerInlineTokens(`Use ${prefix}2spec next`)).toEqual([
      {
        type: "skill",
        value: "2spec",
        source: `${prefix}2spec`,
        start: 4,
        end: 9 + prefix.length,
      },
    ]);
  });

  it("leaves digits-only dollar amounts and compact monetary expressions as text", () => {
    expect(collectComposerInlineTokens("I'll pay $20 tomorrow")).toEqual([]);
    expect(collectComposerInlineTokens("Budget is $1_000 total")).toEqual([]);
    expect(collectComposerInlineTokens("Budget is $20k tomorrow")).toEqual([]);
    expect(collectComposerInlineTokens("Cost is $100M total")).toEqual([]);
    expect(collectComposerInlineTokens("Limit is $1e6 here")).toEqual([]);
    expect(collectComposerInlineTokens("Raised $40mn and €40mn, then £1bn and $3tn now")).toEqual(
      [],
    );
    expect(collectComposerInlineTokens("Budget is $50-100k, or $5k-10k now")).toEqual([]);
    // A stashed or recalled prompt ending in a price range comes back without a stray space.
    expect(restoreTrailingTokenSpace("Budget is $50-100k", collectComposerInlineTokens)).toBe(
      "Budget is $50-100k",
    );
  });

  it("reads skills after full-width punctuation or spaces as skills, not as a formula", () => {
    const sources = (text: string) => collectComposerInlineTokens(text).map(({ source }) => source);
    expect(sources("请用 $review，$council ")).toEqual(["$review", "$council"]);
    expect(sources("请用（$review）和（$council） ")).toEqual(["$review", "$council"]);
    expect(sources("预算$100，$review ")).toEqual(["$review"]);
    expect(sources("请用 €review ")).toEqual(["€review"]);
    expect(sources("请用 $review\u3000$council ")).toEqual(["$review", "$council"]);
    const formulas = composerMathRanges(
      "   （$a + b$）和（$c + d$），$x$，$y$，$（¥z）$",
      markdownMathRanges,
    );
    expect(formulas.map(({ source }) => source)).toEqual([
      "$a + b$",
      "$c + d$",
      "$x$",
      "$y$",
      "$（¥z）$",
    ]);
  });

  it("ignores `$` in file links and context references wherever they sit", () => {
    const text =
      "$a$ [cost $a+b$](t3-context://v1/image/ctx_abc) [posts.$id.tsx](posts.$id.tsx) and $x$ ok";
    expect(
      composerMathRanges(text, markdownMathRanges).map(({ source, start }) => [source, start]),
    ).toEqual([
      ["$a$", 0],
      ["$x$", text.indexOf("$x$")],
    ]);
  });

  it("does not convert incomplete trailing tokens", () => {
    expect(collectComposerInlineTokens("Use $ui")).toEqual([]);
    expect(collectComposerInlineTokens("Inspect @AGENTS.md")).toEqual([]);
  });

  it("preserves a confirmed pill when only its trailing delimiter is removed", () => {
    const withDelimiter = "[package.json](package.json) ";
    const confirmed = collectComposerInlineTokens(withDelimiter);

    expect(
      collectComposerInlineTokens(withDelimiter.trimEnd(), { preserveTrailingFrom: confirmed }),
    ).toEqual([
      {
        type: "mention",
        value: "package.json",
        source: "[package.json](package.json)",
        start: 0,
        end: 28,
      },
    ]);
  });

  it("does not preserve a pill after its source is edited", () => {
    const confirmed = collectComposerInlineTokens("[package.json](package.json) ");

    expect(
      collectComposerInlineTokens("[package.json](package-json)", {
        preserveTrailingFrom: confirmed,
      }),
    ).toEqual([]);
  });

  it.each(["@expo/ui", "@jane/foo.js", "@scope/pkg/sub/path"])(
    "keeps scoped package reference %s as plain text",
    (reference) => {
      expect(collectComposerInlineTokens(`Install ${reference} next`)).toEqual([]);
    },
  );

  it.each(["@namespace.foo(bar)", "@écrire(option)", "@e\u0301crire(option)"])(
    "keeps decorator call %s as plain text",
    (reference) => {
      expect(collectComposerInlineTokens(`${reference}\nclass Example {}`)).toEqual([]);
    },
  );

  it.each(['@"foo(bar)"', "[foo(bar)](foo%28bar%29)"])(
    "keeps an explicit decorator-shaped file reference as a mention: %s",
    (reference) => {
      expect(collectComposerInlineTokens(`${reference} `)).toEqual([
        {
          type: "mention",
          value: "foo(bar)",
          source: reference,
          start: 0,
          end: reference.length,
        },
      ]);
    },
  );

  it("keeps bare file mentions before whitespace-separated parentheses", () => {
    expect(collectComposerInlineTokens("Inspect @README.md (notes)")).toEqual([
      {
        type: "mention",
        value: "README.md",
        source: "@README.md",
        start: 8,
        end: 18,
      },
    ]);
  });

  it("keeps canonical file links for scoped paths as mentions", () => {
    expect(collectComposerInlineTokens("Inspect [sub](@scope/pkg/sub) next")).toEqual([
      {
        type: "mention",
        value: "@scope/pkg/sub",
        source: "[sub](@scope/pkg/sub)",
        start: 8,
        end: 29,
      },
    ]);
  });

  it("allows ambiguous scoped paths through explicit quoted mentions", () => {
    expect(collectComposerInlineTokens('Inspect @"expo/ui" next')).toEqual([
      {
        type: "mention",
        value: "expo/ui",
        source: '@"expo/ui"',
        start: 8,
        end: 18,
      },
    ]);
  });

  it.each([
    [String.raw`@"C:\My Files\notes.md"`, String.raw`C:\My Files\notes.md`],
    [String.raw`@"C:\\My Files\\notes.md"`, String.raw`C:\My Files\notes.md`],
    [String.raw`@"docs/My \"draft\".md"`, 'docs/My "draft".md'],
  ])("decodes quoted file mention %s without losing path characters", (source, value) => {
    expect(collectComposerInlineTokens(`${source} `)).toEqual([
      {
        type: "mention",
        value,
        source,
        start: 0,
        end: source.length,
      },
    ]);
  });

  it("still collects a file link whose label is at the length cap", () => {
    const label = `${"a".repeat(508)}.tsx`;
    const tokens = collectComposerInlineTokens(`see [${label}](src/${label}) ok`);

    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.value).toBe(`src/${label}`);
  });

  it("leaves a file link past the label cap as plain text", () => {
    const label = `${"a".repeat(509)}.tsx`;
    expect(collectComposerInlineTokens(`see [${label}](src/${label}) ok`)).toEqual([]);
  });

  it("collects a file link after an unclosed bracket", () => {
    expect(collectComposerInlineTokens("See [WIP and [app.ts](src/app.ts) please")).toEqual([
      {
        type: "mention",
        value: "src/app.ts",
        source: "[app.ts](src/app.ts)",
        start: 13,
        end: 33,
      },
    ]);
  });

  it("drops trailing sentence punctuation from unquoted file mentions", () => {
    expect(collectComposerInlineTokens("Read @AGENTS.md. Thanks")).toEqual([
      {
        type: "mention",
        value: "AGENTS.md",
        source: "@AGENTS.md",
        start: 5,
        end: 15,
      },
    ]);
    expect(collectComposerInlineTokens("see @AGENTS.md, please")).toEqual([
      {
        type: "mention",
        value: "AGENTS.md",
        source: "@AGENTS.md",
        start: 4,
        end: 14,
      },
    ]);
    expect(collectComposerInlineTokens("(see @AGENTS.md). Next")).toEqual([
      {
        type: "mention",
        value: "AGENTS.md",
        source: "@AGENTS.md",
        start: 5,
        end: 15,
      },
    ]);
    expect(collectComposerInlineTokens("Check @dir/file(1). Next")).toEqual([
      {
        type: "mention",
        value: "dir/file(1)",
        source: "@dir/file(1)",
        start: 6,
        end: 18,
      },
    ]);
    expect(collectComposerInlineTokens('Read @"AGENTS.md." Thanks')).toEqual([
      {
        type: "mention",
        value: "AGENTS.md.",
        source: '@"AGENTS.md."',
        start: 5,
        end: 18,
      },
    ]);
    expect(collectComposerInlineTokens("Ignore @... and @expo/ui, next")).toEqual([]);
    for (const [text, value, start] of [
      ["看 @AGENTS.md。 谢谢", "AGENTS.md", 2],
      ["（看 @AGENTS.md）。 谢谢", "AGENTS.md", 3],
      ["See @AGENTS.md… then", "AGENTS.md", 4],
      ["看 @文档（旧）。 谢谢", "文档（旧）", 2],
      ["(see @foo（1) next", "foo（1", 5],
    ] as const) {
      const end = start + 1 + value.length;
      expect(collectComposerInlineTokens(text)).toEqual([
        { type: "mention", value, source: `@${value}`, start, end },
      ]);
    }
  });

  it("keeps a file link chip when sentence punctuation follows it", () => {
    expect(collectComposerInlineTokens("Check [a.md](a.md). Thanks")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 6, end: 18 },
    ]);
    expect(collectComposerInlineTokens("(see [a.md](a.md)), next")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 5, end: 17 },
    ]);
    expect(collectComposerInlineTokens("Check [a.md](a.md).x next")).toEqual([]);
    expect(collectComposerInlineTokens("看 [a.md](a.md)。谢谢")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 2, end: 14 },
    ]);
    for (const mark of ["…", "’", "”", "»"]) {
      expect(collectComposerInlineTokens(`See [a.md](a.md)${mark} then`)).toEqual([
        { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 4, end: 16 },
      ]);
    }
    expect(collectComposerInlineTokens("看（[a.md](a.md)）谢谢")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 2, end: 14 },
    ]);
  });

  it("keeps raw full-width punctuation in file link paths", () => {
    expect(collectComposerInlineTokens("[a.md](資料（[旧]/a.md) ")).toEqual([
      {
        type: "mention",
        value: "資料（[旧]/a.md",
        source: "[a.md](資料（[旧]/a.md)",
        start: 0,
        end: 19,
      },
    ]);
    expect(collectComposerInlineTokens("[報告（~旧）.md](報告（~旧）.md) ")).toEqual([
      {
        type: "mention",
        value: "報告（~旧）.md",
        source: "[報告（~旧）.md](報告（~旧）.md)",
        start: 0,
        end: 22,
      },
    ]);
  });

  it("finds a file link after unclosed ones in full-width text", () => {
    const unclosed = "（[a.md](aaaaaaaa".repeat(30_000);
    expect(collectComposerInlineTokens(`${unclosed} （[b.md](b.md)）`)).toEqual([
      {
        type: "mention",
        value: "b.md",
        source: "[b.md](b.md)",
        start: unclosed.length + 2,
        end: unclosed.length + 14,
      },
    ]);
  });

  it("keeps a file link chip inside bold, italic or strikethrough markers", () => {
    expect(collectComposerInlineTokens("Look **at [a.md](a.md)** now")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 10, end: 22 },
    ]);
    expect(collectComposerInlineTokens("*[a.md](a.md) is new* now")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 1, end: 13 },
    ]);
    expect(collectComposerInlineTokens("~~[a.md](a.md)~~ now")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 2, end: 14 },
    ]);
  });

  it("keeps a skill chip inside bold, italic or strikethrough markers", () => {
    expect(collectComposerInlineTokens("Look **at $review** now")).toEqual([
      { type: "skill", value: "review", source: "$review", start: 10, end: 17 },
    ]);
    expect(collectComposerInlineTokens("*$review is new* now")).toEqual([
      { type: "skill", value: "review", source: "$review", start: 1, end: 8 },
    ]);
    expect(collectComposerInlineTokens("~~$review~~ now")).toEqual([
      { type: "skill", value: "review", source: "$review", start: 2, end: 9 },
    ]);
  });

  it("does not read an earlier skill through an emphasised one as a formula", () => {
    for (const text of [
      "Plain $review ok, italic *$review is new*, strike $review end",
      "Plain $review ok, italic $review is new, strike ~~$review~~ end",
    ]) {
      expect(collectComposerInlineTokens(text).map((token) => token.source)).toEqual([
        "$review",
        "$review",
        "$review",
      ]);
    }
    expect(collectComposerInlineTokens("Sum **$a + b$** now")).toEqual([]);
    expect(
      collectComposerInlineTokens("Use $review on [a.md](a.md) and **$council").map(
        (token) => token.source,
      ),
    ).toEqual(["$review", "[a.md](a.md)"]);
    for (const text of ["Use $review and *$council", "Costs $10, try ~~$review"]) {
      expect(composerMathRanges(text, markdownMathRanges)).toEqual([]);
    }
  });

  it.each([
    ["I paid $20 ($x$)", ["$x$"], []],
    ["I paid $20 ($x$ per unit)", ["$x$"], []],
    ["花了$20（$x$）和$30（$y$）", ["$x$", "$y$"], []],
    ["Use $review on [a.md](a.md) and ($x$) now", ["$x$"], ["$review", "[a.md](a.md)"]],
    ["Use $review on [a.md](a.md) and *$x$* now", ["$x$"], ["$review", "[a.md](a.md)"]],
    ["Paid $20 for [a.md](a.md) ($x$+$y$)", ["$x$", "$y$"], ["[a.md](a.md)"]],
    ["Costs $20 or **$a + b$** now", ["$a + b$"], []],
    ["Use $review and ~~$a + b$~~ now", ["$a + b$"], ["$review"]],
    ["Paid $20 ($$x$$) and ($y$)", ["$$x$$", "$y$"], []],
    ["Paid $20 ($a + *$) ok", ["$a + *$"], []],
    ["Use $review *$x$* and *$council", ["$x$"], ["$review"]],
  ])("keeps wrapped math after an amount or skill: %s", (text, formulas, tokens) => {
    expect(composerMathRanges(text, markdownMathRanges).map(({ source }) => source)).toEqual(
      formulas,
    );
    expect(collectComposerInlineTokens(text).map((token) => token.source)).toEqual(tokens);
  });

  it.each([
    ["$a + *$是，$b$ 也是", ["$a + *$", "$b$"]],
    ["$20 then $a + *$b$", ["$a + *$"]],
    ["$2 + *$是 $x$", ["$2 + *$", "$x$"]],
    ["$2 + *$是$*x$", ["$2 + *$", "$*x$"]],
    ["$2 + ($是$x$", ["$2 + ($", "$x$"]],
    ["$2 + \\text{ @README.md } + ($是$x$", ["$2 + \\text{ @README.md } + ($", "$x$"]],
  ])("keeps a formula that ends in a marker before another: %s", (text, formulas) => {
    expect(composerMathRanges(text, markdownMathRanges).map(({ source }) => source)).toEqual(
      formulas,
    );
    expect(collectComposerInlineTokens(`${text} `)).toEqual([]);
  });

  it("reads math once however many emphasised skills follow a stray dollar", () => {
    let parses = 0;
    const text = `$review ${"*$review text ".repeat(750)}`;
    const tokens = collectWithoutMath(text, {
      findMath: (source) => {
        parses += 1;
        return markdownMathRanges(source);
      },
    });
    expect(parses).toBe(1);
    expect(tokens).toHaveLength(751);
  });

  it("keeps a file link chip wrapped in parentheses", () => {
    expect(collectComposerInlineTokens("See ([a.md](a.md)) ")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 5, end: 17 },
    ]);
    expect(composerFileLinksToPlainText("See ([a.md](a.md))")).toBe("See (a.md)");
  });

  it.each(['"', "'", "“”", "‘’", "«»", "»«", "„“", "‚‘", "‹›", "›‹"])(
    "keeps a file link chip wrapped in %s quotes",
    (quotes) => {
      const [open = "", close = open] = [...quotes];
      expect(collectComposerInlineTokens(`See ${open}[a.md](a.md)${close} `)).toEqual([
        { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 5, end: 17 },
      ]);
      expect(composerFileLinksToPlainText(`See ${open}[a.md](a.md)${close}`)).toBe(
        `See ${open}a.md${close}`,
      );
    },
  );

  it("leaves a context reference link alone", () => {
    expect(
      collectComposerInlineTokens("see [checkout.png](t3-context://v1/image/ctx_abc) ok"),
    ).toEqual([]);
    expect(collectComposerInlineTokens("see ![ctx_abc](t3-context://v1/image/ctx_abc) ok")).toEqual(
      [],
    );
  });

  it("keeps skill and mention sources inside TeX out of the context chip list", () => {
    const source = "\\[\\text{use $browser and @README.md here}\\] then $real-skill ";
    expect(collectComposerInlineTokens(source).map((token) => token.source)).toEqual([
      "$real-skill",
    ]);
  });

  it.each([
    "app/routes/posts.$postId.tsx",
    "src/routes/_chat.$environmentId.$threadId.tsx",
    "pages/posts/[id].tsx",
    "app/blog/[...slug].tsx",
    "notes/[TODO].md",
    "notes/~~draft~~.md",
    "notes/&#91;TODO&#93;.md",
    `notes/${"[".repeat(120)}].md`,
  ])("keeps a file link whose name looks like TeX as one mention: %s", (path) => {
    const link = serializeComposerFileLink(path);
    expect(collectComposerInlineTokens(`fix ${link} please`)).toMatchObject([
      { type: "mention", value: path, source: link },
    ]);
  });

  it("still reads legacy backslash-escaped bracket file links as mentions", () => {
    const link = String.raw`[\[TODO\].md](notes/%5BTODO%5D.md)`;
    expect(collectComposerInlineTokens(`fix ${link} please`)).toMatchObject([
      { type: "mention", value: "notes/[TODO].md", source: link },
    ]);
  });

  // regression: #41223 the composer's `./` is not part of the mention's path
  it.each([
    "C#/Program.cs",
    "docs/R&D/notes.md",
    "docs/Bob's notes.md",
    "docs/a,b.ts",
    "docs/100%.md",
    "docs/why?.md",
    "icon@2x.png",
    "reports:final.md",
    "file:notes.md",
  ])("reads a link to the punctuated file %s as that file's path", (path) => {
    const link = serializeComposerFileLink(path);
    expect(collectComposerInlineTokens(`fix ${link} please`)).toMatchObject([
      { type: "mention", value: path, source: link },
    ]);
  });

  it("keeps external links out of file chips even with matching labels", () => {
    for (const link of [
      "[docs](https://example.com/docs)",
      "[reports:final.md](reports:final.md)",
      "[guide.md](//example.com/docs/guide.md)",
    ]) {
      expect(collectComposerInlineTokens(`${link} `)).toEqual([]);
      expect(composerFileLinksToPlainText(`${link} `)).toBe(`${link} `);
    }
  });

  it("keeps a UNC path, whose leading slashes are encoded, as a file chip", () => {
    const path = "\\\\server\\docs\\guide.md";
    const link = serializeComposerFileLink(path);
    expect(collectComposerInlineTokens(`${link} `)).toMatchObject([
      { type: "mention", value: path, source: link },
    ]);
  });

  // regression: #41223 a `./` the author wrote keeps its meaning, even where the parser rejects the rest
  it.each([
    ["[scratch](./%2Fscratch)", ".//scratch"],
    ["[a.ts](./src/a.ts)", "./src/a.ts"],
  ])("keeps the authored link %s as its own path", (link, value) => {
    expect(collectComposerInlineTokens(`fix ${link} please`)).toMatchObject([
      { type: "mention", value, source: link },
    ]);
  });

  it.each(["docs/🧪 @abc final.md", "docs/use $ui kit.md"])(
    "does not emit nested tokens inside a file link label: %s",
    (path) => {
      const link = serializeComposerFileLink(path);
      expect(collectComposerInlineTokens(`${link} remainder`)).toEqual([
        {
          type: "mention",
          value: path,
          source: link,
          start: 0,
          end: link.length,
        },
      ]);
    },
  );

  it("keeps only the preserved trailing file link when its label contains a bare mention", () => {
    const path = "docs/🧪 @abc final.md";
    const link = serializeComposerFileLink(path);
    const confirmed = collectComposerInlineTokens(`${link} `);

    expect(collectComposerInlineTokens(link, { preserveTrailingFrom: confirmed })).toEqual([
      {
        type: "mention",
        value: path,
        source: link,
        start: 0,
        end: link.length,
      },
    ]);
  });

  it.each(["app/routes/posts.$postId.tsx", "pages/posts/[id].tsx"])(
    "preserves a confirmed TeX-like pill when its trailing delimiter is removed: %s",
    (path) => {
      const link = serializeComposerFileLink(path);
      const confirmed = collectComposerInlineTokens(`fix ${link} `);

      expect(confirmed).toMatchObject([{ type: "mention", value: path, source: link }]);
      expect(
        collectComposerInlineTokens(`fix ${link}`, { preserveTrailingFrom: confirmed }),
      ).toEqual(confirmed);
      expect(collectComposerInlineTokens(`fix ${link}`)).toEqual([]);
    },
  );

  it.each([
    "before $x + @README.md$ after",
    "before \\(x + @README.md\\) after",
    "\\[x + @README.md\\] after",
    "\\[\\text{use @README.md}\\] then go ",
  ])("keeps a mention that ends a formula inside the formula: %s", (source) => {
    expect(collectComposerInlineTokens(source)).toEqual([]);
  });

  it.each([
    [`${serializeComposerFileLink("app/routes/posts.$postId.tsx")} sets $x_i$`, ["$x_i$"]],
    ["[Fix $x$ parsing](t3-context://v1/thread/thread_1) sets $x_i$", ["$x_i$"]],
    ["Use $ui with [posts.$b.tsx](t3-context://v1/file/ctx_1) ", []],
  ])("ignores TeX delimiters inside file links and context references: %s", (text, formulas) => {
    expect(composerMathRanges(text, markdownMathRanges).map((formula) => formula.source)).toEqual(
      formulas,
    );
  });
});

describe("composerFileLinksToPlainText", () => {
  it("shows file mentions by name and leaves other links as written", () => {
    const mentions = [
      "src/foo.ts",
      ".gitignore",
      "pkg/__init__.py",
      "docs/My File (draft).md",
      "notes/[TODO].md",
      "notes/~~draft~~.md",
      "notes/&#91;TODO&#93;.md",
    ]
      .map(serializeComposerFileLink)
      .join(" ");
    expect(composerFileLinksToPlainText(`Review ${mentions}`)).toBe(
      "Review foo.ts .gitignore __init__.py My File (draft).md [TODO].md ~~draft~~.md &#91;TODO&#93;.md",
    );
    const links = "See [docs](https://example.com) and [the config](src/config.ts)";
    expect(composerFileLinksToPlainText(links)).toBe(links);
    expect(composerFileLinksToPlainText("See [WIP and [app.ts](src/app.ts) please")).toBe(
      "See [WIP and app.ts please",
    );
  });
});
describe("restoreTrailingTokenSpace", () => {
  const collect = (text: string) => collectComposerInlineTokens(text);

  it("gives a sent prompt's trailing skill or mention back the space that makes it a chip", () => {
    expect(restoreTrailingTokenSpace("use $ui-taste $ui-ux-pro-max", collect)).toBe(
      "use $ui-taste $ui-ux-pro-max ",
    );
    expect(restoreTrailingTokenSpace("look at @AGENTS.md", collect)).toBe("look at @AGENTS.md ");
    expect(restoreTrailingTokenSpace("看 @AGENTS.md。", collect)).toBe("看 @AGENTS.md。 ");
    expect(restoreTrailingTokenSpace("See @AGENTS.md…", collect)).toBe("See @AGENTS.md… ");
    expect(restoreTrailingTokenSpace("See [a.md](a.md)…", collect)).toBe("See [a.md](a.md)… ");
    expect(restoreTrailingTokenSpace("Review [package.json](package.json).", collect)).toBe(
      "Review [package.json](package.json). ",
    );
    expect(restoreTrailingTokenSpace("Check **[a.md](a.md)**", collect)).toBe(
      "Check **[a.md](a.md)** ",
    );
    expect(restoreTrailingTokenSpace("Check *[a.md](a.md)*", collect)).toBe(
      "Check *[a.md](a.md)* ",
    );
    expect(restoreTrailingTokenSpace("Check ~~[a.md](a.md)~~", collect)).toBe(
      "Check ~~[a.md](a.md)~~ ",
    );
  });
});
