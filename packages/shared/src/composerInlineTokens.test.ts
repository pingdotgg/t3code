import { describe, expect, it } from "vite-plus/test";

import {
  collectComposerInlineTokens as collectWithoutMath,
  type CollectComposerInlineTokensOptions,
  composerFileLinksToPlainText,
  composerMathRanges,
  matchSkillMentions,
  replaceSkillMentions,
  restoreTrailingTokenSpace,
  skillLiteralRanges,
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

  it.each([
    "```md\nsee @inside.md and [inside.md](docs/inside.md) here\n```",
    "Write `see @inside.md here` or `open [inside.md](docs/inside.md) here` yourself",
  ])("takes no file mention in code, only one in prose: %s", (code) => {
    expect(collectComposerInlineTokens(`${code} `)).toEqual([]);
    expect(composerFileLinksToPlainText(code)).toBe(code);
    const text = `Read @outside.md then\n\n${code}\n\nand [after.md](src/after.md) too`;
    expect(collectComposerInlineTokens(text).map((token) => token.value)).toEqual([
      "outside.md",
      "src/after.md",
    ]);
    expect(composerFileLinksToPlainText(text)).toBe(
      `Read @outside.md then\n\n${code}\n\nand after.md too`,
    );
  });

  it("keeps a mention whose file name holds backticks", () => {
    const link = serializeComposerFileLink("docs/a`b`c.md");
    expect(
      collectComposerInlineTokens(`See ${link} and @"my \`old\` notes.md" now`).map(
        (token) => token.value,
      ),
    ).toEqual(["docs/a`b`c.md", "my `old` notes.md"]);
  });

  it("pairs no backtick in one file name with a backtick in another", () => {
    const text =
      'Compare @"notes `old.md" with [new.md](docs/new.md) and @"notes `new $deploy file.md" please';
    expect(collectComposerInlineTokens(text).map((token) => token.value)).toEqual([
      "notes `old.md",
      "docs/new.md",
      "notes `new $deploy file.md",
    ]);
    expect(composerFileLinksToPlainText(text)).toBe(
      'Compare @"notes `old.md" with new.md and @"notes `new $deploy file.md" please',
    );
    expect(matchSkillMentions(text)).toEqual([]);
    expect(skillLiteralRanges(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      '@"notes `old.md"',
      "[new.md](docs/new.md)",
      '@"notes `new $deploy file.md"',
    ]);
    // Code around the mentions still holds them, whatever backticks their names have.
    expect(collectComposerInlineTokens(`Run \`cat @"notes \`old.md" now\` here `)).toEqual([]);
  });

  it("closes code on the backtick right after a bare mention", () => {
    const values = (text: string) => collectComposerInlineTokens(text).map((token) => token.value);
    const names = (text: string) => matchSkillMentions(text).map(({ name }) => name);
    expect(values("Run `cat @src/foo.ts` please ")).toEqual([]);

    const code = "Try `echo $deploy [a.md](docs/a.md) @README.md` then $review please";
    expect(values(code)).toEqual(["review"]);
    expect(composerFileLinksToPlainText(code)).toBe(code);
    expect(names(code)).toEqual(["review"]);

    // The prose between two spans stays prose.
    const between = "Run `npm i @types/node` then $deploy and `ls` now ";
    expect(values(between)).toEqual(["deploy"]);
    expect(names(between)).toEqual(["deploy"]);
    expect(skillLiteralRanges(between).map(({ start, end }) => between.slice(start, end))).toEqual([
      "`npm i @types/node`",
      "`ls`",
    ]);
    const link = "Use `cat @src/foo.ts` and [b.md](docs/b.md) with `x` ";
    expect(values(link)).toEqual(["docs/b.md"]);
    expect(composerFileLinksToPlainText(link)).toBe("Use `cat @src/foo.ts` and b.md with `x` ");
  });

  it("takes no skill from a file name, in either spelling of the mention", () => {
    const link = serializeComposerFileLink("docs/my $deploy file.md");
    for (const mention of [link, '@"docs/my $deploy file.md"']) {
      expect(matchSkillMentions(`Review ${mention} please`)).toEqual([]);
      expect(matchSkillMentions(`Review ${mention}`)).toEqual([]);
      expect(matchSkillMentions(`$review ${mention} then $ship`).map(({ name }) => name)).toEqual([
        "review",
        "ship",
      ]);
      // In code the mention is no chip, and its `$name` is a variable there anyway.
      expect(
        matchSkillMentions(`Run \`${mention} now\` then $ship`).map(({ name }) => name),
      ).toEqual(["ship"]);
    }
    expect(replaceSkillMentions(`€review ${link} €deploy`, (name) => `$${name}`)).toBe(
      `$review ${link} $deploy`,
    );
    const prompt = `$review ${link} please`;
    expect(skillLiteralRanges(prompt)).toEqual([{ start: 8, end: 8 + link.length }]);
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
