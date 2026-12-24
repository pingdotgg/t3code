import { describe, expect, it } from "@effect/vitest";

import { hasUnwritableWiki, markdownToWiki, wikiToMarkdown } from "./wikiMarkup.ts";

/** What Jira holds after someone opens a description in Markdown and saves it unchanged. */
const saved = (wiki: string) => markdownToWiki(wikiToMarkdown(wiki));

describe("wikiToMarkdown", () => {
  it("reads headings, emphasis, inline code and links", () => {
    expect(
      wikiToMarkdown(
        "h2. Plan\nSome *bold*, _italic_, -gone- and *_both_* text with {{code}} and [the docs|https://docs.example.com/a_b_c].\nsee [https://example.com/x]",
      ),
    ).toBe(
      "## Plan\nSome **bold**, _italic_, ~~gone~~ and **_both_** text with `code` and [the docs](https://docs.example.com/a_b_c).\nsee <https://example.com/x>",
    );
  });

  it("reads nested lists, with what follows an item inside it, and block quotes", () => {
    expect(wikiToMarkdown("* one\n** two\n*# three\n# first\n## second\n\nbq. quoted *x*")).toBe(
      "- one\n   - two\n   1. three\n1. first\n   1. second\n\n> quoted **x**",
    );
    // Jira takes a hyphen for a bullet, and an indented marker for a list all the same.
    expect(wikiToMarkdown("- a\n  * b")).toBe("- a\n- b");
    // Out of the item, the block would end the list and restart its numbering.
    expect(wikiToMarkdown("# a\n{code}\nx\n{code}\n# b")).toBe("1. a\n   ```\n   x\n   ```\n1. b");
    // Without a blank line Markdown would read the next line into the quote.
    expect(wikiToMarkdown("bq. one\ntwo\n{quote}\nthree\n\n* four\n{quote}")).toBe(
      "> one\n\ntwo\n> three\n>\n> - four",
    );
  });

  it("keeps literal text that Markdown would read as markup", () => {
    expect(
      wikiToMarkdown("2026. *rollout*\n1) step\n+ note\n> x\n    *indented*\na `x` <b> __init__"),
    ).toBe(
      "2026\\. **rollout**\n1\\) step\n\\+ note\n\\> x\n**indented**\na \\`x\\` \\<b> \\_\\_init\\_\\_",
    );
  });

  it("keeps code blocks and snake_case untouched, with the language", () => {
    expect(
      wikiToMarkdown(
        "{code:java|title=A.java}\nint my_var = 1; // *not bold* h1. no\n{code}\nmy_var_name is fine\n{noformat}\n* raw\n{noformat}",
      ),
    ).toBe(
      "```java\nint my_var = 1; // *not bold* h1. no\n```\nmy_var_name is fine\n```\n* raw\n```",
    );
    expect(
      wikiToMarkdown(
        "{code:title=App.java|language=java}\nint a;\n{code}\n{noformat}\nUse {code}foo{code}\n{noformat}",
      ),
    ).toBe("```java\nint a;\n```\n```\nUse {code}foo{code}\n```");
    // A fence in the code needs a longer one around it.
    expect(wikiToMarkdown("{noformat}\n```\nx\n```\n{noformat}")).toBe("````\n```\nx\n```\n````");
    expect(wikiToMarkdown("See {code}x{code} here")).toBe("See\n```\nx\n```\nhere");
  });

  it("reads inline code as Jira shows it", () => {
    expect(wikiToMarkdown("See [{{IssueService.ts}}|https://example.com/a]")).toBe(
      "See [`IssueService.ts`](https://example.com/a)",
    );
    // Backticks inside inline code need a longer delimiter, padded when they touch it.
    expect(wikiToMarkdown("{{a`b`c}} and {{`x}}")).toBe("``a`b`c`` and `` `x ``");
    expect(wikiToMarkdown("{{fn({a: 1}, *b*)}} and {{x = {a: 1}}}")).toBe(
      "`fn({a: 1}, *b*)` and `x = {a: 1}`",
    );
    // Jira's own editor writes the first two forms.
    expect(wikiToMarkdown("{{\\_\\_init\\_\\_}} {{{}a_b{}}} {{&#123;id&#125;}}")).toBe(
      "`__init__` `a_b` `{id}`",
    );
  });

  it("reads a table with a header row, and leaves any other as it is", () => {
    expect(
      wikiToMarkdown("||Name||Link||\n|*a*|[docs|https://example.com]|\n|{{x\\|y}}| |\nafter"),
    ).toBe(
      "| Name | Link |\n| --- | --- |\n| **a** | [docs](https://example.com) |\n| `x\\|y` |  |\n\nafter",
    );
    const plain = "|a|b|\n|c|d|";
    expect(wikiToMarkdown(plain)).toBe(plain);
  });

  it("leaves macros it does not know as they are", () => {
    expect(wikiToMarkdown("{panel:title=Note}\nbody *bold*\n{panel}\n{color:red}x{color}")).toBe(
      "{panel:title=Note}\nbody **bold**\n{panel}\n{color:red}x{color}",
    );
  });
});

describe("markdownToWiki", () => {
  it("writes headings, emphasis, inline code and links", () => {
    expect(
      markdownToWiki(
        "## Plan\nSome **bold** and *italic* and __also bold__ but not foo__bar__baz with `code` and [the docs](https://docs.example.com/a_b_c).\n<https://example.com/x>",
      ),
    ).toBe(
      "h2. Plan\nSome *bold* and _italic_ and *also bold* but not foo__bar__baz with {{code}} and [the docs|https://docs.example.com/a_b_c].\n[https://example.com/x]",
    );
    // Jira ends markup at the line's end, needs braces inside a word, and lets a URL take the `*`.
    expect(markdownToWiki("**a\nb** foo**bar**s ***c*** **https://example.com/x**")).toBe(
      "*a b* foo{*}bar{*}s _*c*_ *[https://example.com/x]*",
    );
    expect(markdownToWiki("[docs](https://example.org/a_(b)) [**a** | `b`](https://x.test)")).toBe(
      "[docs|https://example.org/a_(b)] [*a* &#124; {{b}}|https://x.test]",
    );
  });

  it("writes nested lists by indentation, and what an item holds without a blank line", () => {
    expect(markdownToWiki("- one\n  - two\n    1. three\n1. first\n   - second\n\n> quoted")).toBe(
      "* one\n** two\n**# three\n# first\n#* second\n\nbq. quoted",
    );
    expect(
      markdownToWiki("- parent\n  continued\n  - child\n\n    more\n\n        **code**\n- last"),
    ).toBe("* parent\ncontinued\n** child\nmore\n{code}\n**code**\n{code}\n* last");
  });

  it("writes code blocks as macros and leaves their contents alone", () => {
    expect(markdownToWiki("```js\nconst a = **b**; # no\n```\n\n    **plain**\n    x")).toBe(
      "{code:js}\nconst a = **b**; # no\n{code}\n\n{code}\n**plain**\nx\n{code}",
    );
    // Jira prints an error above a block in a language it cannot highlight.
    expect(markdownToWiki("```ts\nx\n```")).toBe("{code}\nx\n{code}");
    expect(markdownToWiki("- ```sh\n  # *glob*\n  ```\n- b")).toBe(
      "* {code:sh}\n# *glob*\n{code}\n* b",
    );
    expect(markdownToWiki("> ```\n> *x*\n> ```")).toBe("{quote}\n{code}\n*x*\n{code}\n{quote}");
    // Only `{noformat}` can show a `{code}` line without closing on it, and nothing can show both.
    expect(markdownToWiki("```\n{code}\nhi\n{code}\n```")).toBe(
      "{noformat}\n{code}\nhi\n{code}\n{noformat}",
    );
    expect(markdownToWiki("```\n{code} {noformat}\n```")).toBeNull();
  });

  it("writes inline code so Jira formats none of it", () => {
    expect(markdownToWiki("`**a**\n**b**` `__init__` `a_b - c` `${ID}` `\\*` ``a`b``")).toBe(
      "{{\\*\\*a\\*\\* \\*\\*b\\*\\*}} {{\\_\\_init\\_\\_}} {{a_b - c}} {{$&#123;ID&#125;}} {{&#92;\\*}} {{a`b}}",
    );
  });

  it("writes a table with its header row", () => {
    expect(markdownToWiki("| a | b |\n| --- | :-: |\n| **c** | `x \\| y` |\n| d | |")).toBe(
      "||a||b||\n|*c*|{{x &#124; y}}|\n|d| |",
    );
  });

  it("keeps an escape, which means the same in Jira", () => {
    expect(markdownToWiki("\\* note \\{panel\\} a\\_b_ &lt;")).toBe(
      "\\* note \\{panel\\} a\\_b_ &lt;",
    );
  });
});

describe("saving a description unchanged", () => {
  it("gives Jira back what it had", () => {
    for (const wiki of [
      "h2. Why\nIt is *broken*, _really_, C#\n\n* a\n** b\n## c\n\n----\n\n||h||\n|`x`|",
      "[~jsmith] see [^log_file_.txt], !shot.png|thumbnail! and {color:#ff0000}*red*{color}",
      "GET /users/\\{id} costs \\*5\\* &nbsp;H~2~O `x` {{it's}}",
      "[*Docs* and {{a_b}}|https://example.com/a)b] {{ x }} https://example.com/a_b_",
      "{noformat}\nUse {code}foo{code}\n{noformat}",
      "\\{code}x\\{code} \\{quote}y\\{quote}\n{code:java}\na\\{code}b\n{code}",
    ]) {
      expect(saved(wiki)?.replace(/\n+/g, "\n")).toBe(
        wiki.replace(/\n+/g, "\n").replace("## c", "*# c"),
      );
      expect(hasUnwritableWiki(wiki)).toBe(false);
    }
    // Other spellings of the same thing are no loss.
    expect(
      hasUnwritableWiki("- a\n- b\n\n{quote}x{quote}\n    *y*\n{code:language=go}z{code}"),
    ).toBe(false);
  });

  it("is refused when it would change what Jira shows", () => {
    for (const wiki of [
      "{code:java|title=A.java}\nx\n{code}",
      "{{*bold* code}}",
      // Jira draws part of pasted Markdown as bold.
      "**Steps:** open it",
    ]) {
      expect(hasUnwritableWiki(wiki), wiki).toBe(true);
    }
    // Only a code block's own opener counts, not one quoted inside another block.
    expect(hasUnwritableWiki("{noformat}\n{code:java|title=A.java}\n{noformat}")).toBe(false);
  });
});
