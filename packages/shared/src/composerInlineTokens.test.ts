import { describe, expect, it } from "vite-plus/test";

import {
  collectComposerInlineTokens as collectWithoutMath,
  type CollectComposerInlineTokensOptions,
  composerFileLinksToPlainText,
  composerMathRanges,
  matchSkillMentions,
  restoreTrailingTokenSpace,
} from "./composerInlineTokens.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { serializeComposerFileLink } from "./composerTrigger.ts";

const collectComposerInlineTokens = (
  text: string,
  options: CollectComposerInlineTokensOptions = {},
) => collectWithoutMath(text, { findMath: markdownMathRanges, ...options });

describe("collectComposerInlineTokens", () => {
  it("does not chip file links or mentions inside Markdown code", () => {
    const fencedText = [
      "Use @outside.md",
      "",
      "```",
      "@inside.md [inside.md](inside.md)",
      "```",
    ].join("\n");
    const inlineText = "Use @outside.md with `@inline.md [inline.md](inline.md)` ";
    const setextListCode = "-      $deploy now\n      ---\n@outside.md please";

    expect(collectComposerInlineTokens(fencedText).map(({ value }) => value)).toEqual([
      "outside.md",
    ]);
    expect(collectComposerInlineTokens(inlineText).map(({ value }) => value)).toEqual([
      "outside.md",
    ]);
    expect(collectComposerInlineTokens(setextListCode).map(({ value }) => value)).toEqual([
      "outside.md",
    ]);
    expect(matchSkillMentions(setextListCode)).toEqual([]);
  });

  it("keeps multiline quoted mentions with embedded fence lines outside Markdown code", () => {
    const text = [
      '@"dir',
      "```",
      'file.txt" @outside.md $review ',
      "```",
      "@inside.md $deploy",
      "```",
      "@after.md ",
    ].join("\n");
    const tilde = ['@"dir', "~~~", 'file.txt" $review now', "~~~", "$deploy", "~~~"].join("\n");
    const crlf = ['@"dir', "```", 'file.txt" @outside.md '].join("\r\n");

    expect(collectComposerInlineTokens(text).map(({ value }) => value)).toEqual([
      "dir\n```\nfile.txt",
      "outside.md",
      "review",
      "after.md",
    ]);
    expect(collectComposerInlineTokens(tilde).map(({ value }) => value)).toEqual([
      "dir\n~~~\nfile.txt",
      "review",
    ]);
    expect(matchSkillMentions(tilde).map(({ name }) => name)).toEqual(["review"]);
    expect(collectComposerInlineTokens(crlf).map(({ value }) => value)).toEqual([
      "dir\r\n```\r\nfile.txt",
      "outside.md",
    ]);
  });

  it("keeps quoted mentions containing backticks outside inline code", () => {
    expect(
      collectComposerInlineTokens('Review @"My `draft` file.txt" please').map(({ value }) => value),
    ).toEqual(["My `draft` file.txt"]);
    expect(
      collectComposerInlineTokens('`code` @"a `b` c" `more` ').map(({ value }) => value),
    ).toEqual(["a `b` c"]);
    expect(collectComposerInlineTokens('`@"file.txt"` `open @"quoted` close" ')).toEqual([]);

    const unpairedTick = '@"a`b" $review `real $deploy` ';
    expect(collectComposerInlineTokens(unpairedTick).map(({ value }) => value)).toEqual([
      "a`b",
      "review",
    ]);
    expect(matchSkillMentions(unpairedTick).map(({ name }) => name)).toEqual(["review"]);

    for (const quotedSkill of [
      'Review @"notes ` $deploy ` final.md" please',
      '@"a `run $deploy now` b.txt" ok',
      '@"my $review file" ok',
      '@"dir\n$deploy\nfile.txt" ok',
    ]) {
      expect(
        collectComposerInlineTokens(quotedSkill).filter((token) => token.type === "skill"),
      ).toEqual([]);
      expect(matchSkillMentions(quotedSkill)).toEqual([]);
    }

    for (const eofQuotedSkill of ['Review @"my $deploy file.md"', '@"d\n```\nf" @"my $review f"']) {
      const confirmed = collectComposerInlineTokens(`${eofQuotedSkill} `);
      expect(confirmed.at(-1)).toMatchObject({ type: "mention", end: eofQuotedSkill.length });
      expect(collectComposerInlineTokens(eofQuotedSkill)).toEqual(confirmed.slice(0, -1));
      expect(
        collectComposerInlineTokens(eofQuotedSkill, { preserveTrailingFrom: confirmed }),
      ).toEqual(confirmed);
      expect(matchSkillMentions(eofQuotedSkill)).toEqual([]);
    }

    const rejectedInline = '`foo @"bar` $review " ok';
    expect(
      collectComposerInlineTokens(rejectedInline)
        .filter((token) => token.type === "skill")
        .map(({ value }) => value),
    ).toEqual(["review"]);
    expect(matchSkillMentions(rejectedInline).map(({ name }) => name)).toEqual(["review"]);

    const rejectedFenced = ["```", '@"foo', "```", '$review " ok'].join("\n");
    expect(
      collectComposerInlineTokens(rejectedFenced)
        .filter((token) => token.type === "skill")
        .map(({ value }) => value),
    ).toEqual(["review"]);
    expect(matchSkillMentions(rejectedFenced).map(({ name }) => name)).toEqual(["review"]);
  });

  it.each([
    [
      "plain fence",
      [
        "This fails:",
        "```",
        'git log @"foo',
        "```",
        'Make the 13" layout in [app.ts](src/app.ts), see @b.ts ',
      ].join("\n"),
      ["src/app.ts", "b.ts"],
    ],
    [
      "blockquoted fence",
      ["> ```", '> @"dir', "> ```", '> file.txt"', "> @outside.md "].join("\n"),
      ["outside.md"],
    ],
    ["inline code start", ['Use `foo @"dir`', "```", 'bar"', "@outside.md "].join("\n"), []],
    [
      "chained multiline quote before fenced quote",
      ['@"first', "```", 'one"', "```", '@"second', "```", 'two"', "@outside.md "].join("\n"),
      ["first\n```\none", "outside.md"],
    ],
  ])(
    "does not let a quoted mention opened inside code swallow a closing fence (%s)",
    (_label, text, expected) => {
      expect(collectComposerInlineTokens(text).map(({ value }) => value)).toEqual(expected);
    },
  );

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

  it.each([
    "```sh\necho $deploy now\n```",
    "Why does `echo $deploy now` fail?",
    ">     echo $deploy now",
  ])("takes no variable in code for a skill, only one in prose: %s", (code) => {
    expect(collectComposerInlineTokens(code)).toEqual([]);
    expect(
      collectComposerInlineTokens(`Use $review here\n\n${code}\n\nthen $ship it`).map(
        (token) => token.value,
      ),
    ).toEqual(["review", "ship"]);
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

  it.each(["@expo/ui"])("keeps scoped package reference %s as plain text", (reference) => {
    expect(collectComposerInlineTokens(`Install ${reference} next`)).toEqual([]);
  });

  it.each(["@namespace.foo(bar)"])("keeps decorator call %s as plain text", (reference) => {
    expect(collectComposerInlineTokens(`${reference}\nclass Example {}`)).toEqual([]);
  });

  it.each([[String.raw`@"C:\My Files\notes.md"`, String.raw`C:\My Files\notes.md`]])(
    "decodes quoted file mention %s without losing path characters",
    (source, value) => {
      expect(collectComposerInlineTokens(`${source} `)).toEqual([
        {
          type: "mention",
          value,
          source,
          start: 0,
          end: source.length,
        },
      ]);
    },
  );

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
    expect(collectComposerInlineTokens("看（[a.md](a.md)）谢谢")).toEqual([
      { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 2, end: 14 },
    ]);
    for (const mark of ["…", "’", "”", "»"]) {
      expect(collectComposerInlineTokens(`See [a.md](a.md)${mark} then`)).toEqual([
        { type: "mention", value: "a.md", source: "[a.md](a.md)", start: 4, end: 16 },
      ]);
    }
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

  it("finds the file link that closes an unfinished one without a space between them", () => {
    for (const before of [
      "（[note](一）",
      "（[a.md](还没写完，",
      "[a.md](wip,",
      "（[b.md](说明）",
      "[b.md](draft,",
      "（[a](一，[c](二，",
    ]) {
      expect(collectComposerInlineTokens(`${before}[b.md](src/b.md)）`)).toEqual([
        {
          type: "mention",
          value: "src/b.md",
          source: "[b.md](src/b.md)",
          start: before.length,
          end: before.length + 16,
        },
      ]);
    }
    const unclosed = "（[a.md](aaaaaaaa".repeat(30_000);
    expect(collectComposerInlineTokens(`${unclosed}（[b.md](b.md)）`)).toEqual([
      {
        type: "mention",
        value: "b.md",
        source: "[b.md](b.md)",
        start: unclosed.length + 1,
        end: unclosed.length + 13,
      },
    ]);
  });

  it("finds a file link whose label has a space after a comma in an unfinished one", () => {
    for (const before of ["[a.md](wip,", "[a.md](wip,x,", "（[a.md](一,[b.md](二,("]) {
      const text = `${before}${serializeComposerFileLink("src/my file.md")} `;
      expect(collectComposerInlineTokens(text)).toEqual([
        {
          type: "mention",
          value: "src/my file.md",
          source: "[my file.md](src/my%20file.md)",
          start: before.length,
          end: text.length - 1,
        },
      ]);
      expect(composerFileLinksToPlainText(text)).toBe(`${before}my file.md `);
    }
  });

  it("keeps a pasted path that holds a literal `](` as one file link", () => {
    for (const [source, value] of [
      ["[b.md](src/reports[2026](draft%29/b.md)", "src/reports[2026](draft)/b.md"],
      ["[b.md](src/一、[x](y/b.md)", "src/一、[x](y/b.md"],
      ["[b.md](src/a(b/b.md)", "src/a(b/b.md"],
    ] as const) {
      expect(collectComposerInlineTokens(`${source} `)).toEqual([
        { type: "mention", value, source, start: 0, end: source.length },
      ]);
    }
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

  it.each(["app/routes/posts.$postId.tsx", "pages/posts/[id].tsx"])(
    "keeps a file link whose name looks like TeX as one mention: %s",
    (path) => {
      const link = serializeComposerFileLink(path);
      expect(collectComposerInlineTokens(`fix ${link} please`)).toMatchObject([
        { type: "mention", value: path, source: link },
      ]);
    },
  );

  // regression: #41223 the composer's `./` is not part of the mention's path
  it.each(["C#/Program.cs", "icon@2x.png"])(
    "reads a link to the punctuated file %s as that file's path",
    (path) => {
      const link = serializeComposerFileLink(path);
      expect(collectComposerInlineTokens(`fix ${link} please`)).toMatchObject([
        { type: "mention", value: path, source: link },
      ]);
    },
  );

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
    expect(composerFileLinksToPlainText("（[b.md](说明）[b.md](src/b.md)）")).toBe(
      "（[b.md](说明）b.md）",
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
