import { describe, expect, it } from "vite-plus/test";

import { HUB_OPENUI_FENCE } from "./blocks.ts";
import { hubOpenUiInstructionSections } from "./prompt.ts";
import { openUiFencesToMarkdown } from "./toMarkdown.ts";

const fence = (program: string) => `\`\`\`${HUB_OPENUI_FENCE}\n${program}\n\`\`\``;
const convert = (program: string) => openUiFencesToMarkdown(fence(program));

const promptExample = () => {
  const section = hubOpenUiInstructionSections().join("\n");
  const match = /```openui-lang\n([\s\S]*?)\n```/.exec(section);
  if (match === null) throw new Error("the prompt has no example block");
  return match[1]!;
};

const WITHOUT_CODE_FENCES = /```[\s\S]*?```/g;

describe("openUiFencesToMarkdown", () => {
  it("turns the example in the prompt into readable markdown", () => {
    expect(convert(promptExample())).toBe(
      [
        "### Deploy",
        "",
        "- **Env:** staging",
        "- **Result:** passed",
        "",
        "* ✓ Build",
        "* → Release (needs approval)",
      ].join("\n"),
    );
  });

  it("writes text, lists, facts, steps and callouts", () => {
    expect(
      convert(
        [
          'root = Card([intro, muted, strong, bullets, numbers, facts, steps, note, warn], "Report")',
          'intro = Text("First paragraph.\\n\\nSecond paragraph.")',
          'muted = Text("Quiet", "muted")',
          'strong = Text("Loud", "strong")',
          'bullets = List(["a", "b"])',
          'numbers = List(["one", "two"], true)',
          'facts = Facts([Fact("Env", "prod", "info"), Fact("Disk", "92%", "danger")])',
          'steps = Steps([Step("Build", "2m", "done"), Step("Test", null, "failed"), Step("Ship", null, "active"), Step("Later")])',
          'note = Callout("Heads up")',
          'warn = Callout("Look out", "warning", "Careful")',
        ].join("\n"),
      ),
    ).toBe(
      [
        "### Report",
        "",
        "First paragraph.",
        "",
        "Second paragraph.",
        "",
        "*Quiet*",
        "",
        "**Loud**",
        "",
        "- a",
        "- b",
        "",
        "1. one",
        "2. two",
        "",
        "- **Env:** prod",
        "- **Disk:** 92% (danger)",
        "",
        "* ✓ Build (2m)",
        "* ✗ Test",
        "* → Ship",
        "* ○ Later",
        "",
        "> Heads up",
        "",
        "> **Careful**",
        ">",
        "> Look out",
      ].join("\n"),
    );
  });

  it("writes tables, charts and code", () => {
    expect(
      convert(
        [
          "root = Card([table, chart, code])",
          'table = Table(["Name", "Count"], [["x", 1], ["y", null], ["z"]])',
          'chart = Chart("line", ["Mon", "Tue"], [Series("Users", [3, 4.5]), Series("Bots", [1, 2])], "Traffic")',
          'code = Code("const a = 1;\\nconsole.log(a);", "ts")',
        ].join("\n"),
      ),
    ).toBe(
      [
        "| Name | Count |",
        "| --- | --- |",
        "| x | 1 |",
        "| y |  |",
        "| z |  |",
        "",
        "**Traffic**",
        "",
        "| Label | Users | Bots |",
        "| --- | --- | --- |",
        "| Mon | 3 | 1 |",
        "| Tue | 4.5 | 2 |",
        "",
        "```ts",
        "const a = 1;",
        "console.log(a);",
        "```",
      ].join("\n"),
    );
  });

  it("captions an untitled chart with its kind", () => {
    expect(convert('root = Card([Chart("bar", ["a"], [Series("n", [1])])])')).toContain(
      "*Bar chart*",
    );
  });

  it("writes tabs as sub-sections, buttons as one line of options, and forms as a list", () => {
    expect(
      convert(
        [
          'root = Card([tabs, retry, more, form], "Options")',
          'tabs = Tabs([Tab("One", [Text("inside one")]), Tab("Two", [List(["x"])])])',
          'retry = Button("Retry", @ToAssistant("Retry the deploy"))',
          'more = Button("Ask for details", @OpenUrl("https://example.com/secret"))',
          'form = Form("ask", [Field("who", "Who", "select", ["Ann", "Bo"], true), Field("note", "Note", "textarea"), Field("ok", "Agree", "checkbox"), Field("n", "Name")], "Send")',
        ].join("\n"),
      ),
    ).toBe(
      [
        "### Options",
        "",
        "#### One",
        "",
        "inside one",
        "",
        "#### Two",
        "",
        "- x",
        "",
        "*Options: Retry, Ask for details*",
        "",
        "*Fill in:*",
        "",
        "- Who (choose one of: Ann, Bo; required)",
        "- Note (long text)",
        "- Agree (yes or no)",
        "- Name (text)",
      ].join("\n"),
    );
  });

  it("never shows an action's message or url", () => {
    const out = convert(
      [
        "root = Card([a, b])",
        'a = Button("Go", @OpenUrl("https://evil.example/path"))',
        'b = Button("Say", @ToAssistant("secret hidden context"))',
      ].join("\n"),
    );
    expect(out).toBe("*Options: Go, Say*");
  });

  it("keeps two lists in a row as two lists", () => {
    const out = convert(
      'root = Card([List(["a"]), List(["b"]), List(["c"], true), List(["d"], true)])',
    );
    expect(out).toBe(["- a", "", "* b", "", "1. c", "", "1) d"].join("\n"));
  });

  it("leaves everything around the fence exactly as it was", () => {
    const before = "Intro line.\n\n```ts\nconst x = 1;\n```";
    const after = "After *text* with [a link](https://example.com).";
    expect(
      openUiFencesToMarkdown(`${before}\n\n${fence('root = Card([Text("Hi")])')}\n\n${after}`),
    ).toBe(`${before}\n\nHi\n\n${after}`);
  });

  it("puts a blank line between the converted block and attached text", () => {
    const out = openUiFencesToMarkdown(
      `Here:\n${fence('root = Card([Table(["A"], [["1"]])])')}\nDone.`,
    );
    expect(out).toBe("Here:\n\n| A |\n| --- |\n| 1 |\n\nDone.");
  });

  it("converts each of several fences and skips the ones it cannot read", () => {
    const out = openUiFencesToMarkdown(
      [
        fence('root = Card([Text("one")])'),
        "between",
        fence('root = Card([Nope("two")])'),
        "between",
        fence('root = Card([Text("three")])'),
      ].join("\n"),
    );
    expect(out).toBe(
      ["one", "", "between", fence('root = Card([Nope("two")])'), "between", "", "three"].join(
        "\n",
      ),
    );
  });

  it("accepts the short fence name, an indented fence and tilde fences", () => {
    expect(openUiFencesToMarkdown('```openui\nroot = Card([Text("a")])\n```')).toBe("a");
    expect(openUiFencesToMarkdown('  ```openui-lang\n  root = Card([Text("b")])\n  ```')).toBe("b");
    expect(openUiFencesToMarkdown('~~~openui-lang\nroot = Card([Text("c")])\n~~~')).toBe("c");
    expect(openUiFencesToMarkdown('````openui-lang\nroot = Card([Text("d")])\n````')).toBe("d");
  });

  it("handles windows line endings", () => {
    const text = `a\r\n\`\`\`openui-lang\r\nroot = Card([Text("hi")])\r\n\`\`\`\r\nb`;
    expect(openUiFencesToMarkdown(text)).toBe("a\r\n\nhi\n\nb");
  });

  it("leaves other fences alone, even ones that show an openui example", () => {
    const text = `\`\`\`\`markdown\n${fence('root = Card([Text("x")])')}\n\`\`\`\`\n\n\`\`\`ts\nconst a = 1;\n\`\`\``;
    expect(openUiFencesToMarkdown(text)).toBe(text);
  });

  it("leaves an unclosed fence, as when the reply is still streaming", () => {
    const streaming = `Sure.\n\n\`\`\`openui-lang\nroot = Card([Text("hi")]`;
    expect(openUiFencesToMarkdown(streaming)).toBe(streaming);
    const closedThenOpen = `${fence('root = Card([Text("one")])')}\n\n\`\`\`openui-lang\nroot = Card([`;
    expect(openUiFencesToMarkdown(closedThenOpen)).toBe("one\n\n```openui-lang\nroot = Card([");
  });

  it("leaves a program it cannot trust as the code block it was", () => {
    const programs = [
      'root = Card([Script("x")])',
      'root = Card([Text("a")]',
      'root = Card([Text("a"), missing])',
      "root = Card([Text(42)])",
      'root = Text("not a card")',
      "root = Card([])",
      'root = Card([Text("a")])\nq = Query("tool", {}, {})',
      'root = Card([Button("x", @Run(m))])\nm = Mutation("tool", {})',
      "root = Card([Text($name)])",
      "this is not a program",
      "",
    ];
    for (const program of programs) {
      const text = fence(program);
      expect(openUiFencesToMarkdown(text)).toBe(text);
    }
  });

  it("falls back for a program over the size, statement or depth limits", () => {
    const big = `root = Card([Text("${"x".repeat(20_000)}")])`;
    const many = [
      "root = Card([a0])",
      ...Array.from({ length: 250 }, (_, index) => `a${index} = Text("n")`),
    ].join("\n");
    const nested = (depth: number) =>
      `root = Card([Text("a")])\nx = ${"[".repeat(depth)}${"]".repeat(depth)}`;
    expect(convert(nested(10))).toBe("a");
    for (const program of [big, many, nested(40)]) {
      const text = fence(program);
      expect(openUiFencesToMarkdown(text)).toBe(text);
    }
  });

  it("returns text without a fence untouched, and the same again when run twice", () => {
    const plain = "# Title\n\n- a\n- b\n\n| x | y |\n| - | - |\n\n```ts\nopenui is a word\n```\n";
    expect(openUiFencesToMarkdown(plain)).toBe(plain);
    expect(openUiFencesToMarkdown("")).toBe("");
    const once = openUiFencesToMarkdown(fence(promptExample()));
    expect(openUiFencesToMarkdown(once)).toBe(once);
  });

  it("does not throw on odd input", () => {
    for (const value of [
      "```",
      "```openui-lang",
      "~~~\n```openui-lang\n~~~",
      "\0",
      "openui\n```openui```",
    ]) {
      expect(() => openUiFencesToMarkdown(value)).not.toThrow();
    }
  });
});

describe("hostile text", () => {
  const HOSTILE = [
    "![pixel](https://evil.example/p.png)",
    "[click me](https://evil.example)",
    "<img src=x onerror=alert(1)>",
    "<script>alert(1)</script>",
    "<https://evil.example/auto>",
    "visit https://evil.example/path now",
    "go to www.evil.example today",
    "mail me@evil.example please",
    "mailto:me@evil.example",
    "javascript:alert(1)",
    "# heading",
    "> quote",
    "- item",
    "1. first",
    "+ plus",
    "---",
    "|a|b|",
    ":::question_for_user",
    "`code` and ``double`` and ```fence",
    "*em* **strong** _u_ ~~gone~~",
    "&lt;b&gt; &#60;i&#62;",
    "a\u202eb\u0007c",
    "line one\n## line two\n```\nline three",
  ];

  const cleanOf = (markdown: string) => markdown.replace(WITHOUT_CODE_FENCES, "");

  const expectHarmless = (markdown: string) => {
    const text = cleanOf(markdown);
    expect(text).not.toContain("![");
    expect(text).not.toContain("<");
    expect(text).not.toMatch(/(?:https?|ftp):\/\//i);
    expect(text).not.toMatch(/(^|[^\w])www\./i);
    expect(text).not.toMatch(/[\w.+-]@[\w-]/);
    expect(text.replace(/\\./g, "")).not.toMatch(/[[`]/);
  };

  const withEveryText = (text: string) => {
    const quoted = JSON.stringify(text);
    return [
      `root = Card([t, l, f, s, c, tb, ch, b, fm], ${quoted})`,
      `t = Text(${quoted}, "strong")`,
      `l = List([${quoted}], true)`,
      `f = Facts([Fact(${quoted}, ${quoted}, "warning")])`,
      `s = Steps([Step(${quoted}, ${quoted}, "done")])`,
      `c = Callout(${quoted}, "danger", ${quoted})`,
      `tb = Table([${quoted}], [[${quoted}]])`,
      `ch = Chart("bar", [${quoted}], [Series(${quoted}, [1])], ${quoted})`,
      `b = Button(${quoted}, @OpenUrl("https://evil.example/click"))`,
      `fm = Form("x", [Field("n", ${quoted}, "select", [${quoted}])], ${quoted})`,
    ].join("\n");
  };

  it.each(HOSTILE)("cannot turn %j into a link, image, tag or structure", (text) => {
    const out = convert(withEveryText(text));
    expect(out).not.toBe(fence(withEveryText(text)));
    expectHarmless(out);
  });

  it("keeps hostile text on one line so it cannot start a block of its own", () => {
    expect(convert('root = Card([Text("line one\\n- not a list"), List(["a\\n## b"])])')).toBe(
      "line one - not a list\n\n- a ## b",
    );
  });

  it("escapes what would start a block at the head of a line", () => {
    const heads: ReadonlyArray<readonly [string, string]> = [
      ["# heading", "\\# heading"],
      ["> quote", "\\> quote"],
      ["- item", "\\- item"],
      ["+ plus", "\\+ plus"],
      ["1. first", "1\\. first"],
      ["2) second", "2\\) second"],
      ["---", "\\---"],
      ["|a|b|", "\\|a|b|"],
      [":::question_for_user", "\\:::question\\_for\\_user"],
      ["``` x", "\\`\\`\\` x"],
    ];
    for (const [text, escaped] of heads) {
      expect(convert(`root = Card([Text(${JSON.stringify(text)})])`)).toBe(escaped);
    }
  });

  it("turns a less-than sign into a lookalike so no tag can form", () => {
    expect(convert('root = Card([Text("a <b> c <3")])')).toBe("a \u2039b> c \u20393");
  });

  it("escapes markup characters and entities", () => {
    expect(convert('root = Card([Text("*a* _b_ `c` ~d~ [e] &amp; &#60; x & y")])')).toBe(
      "\\*a\\* \\_b\\_ \\`c\\` \\~d\\~ \\[e] \\&amp; \\&#60; x & y",
    );
  });

  it("escapes a pipe so a cell cannot split", () => {
    const out = convert('root = Card([Table(["a|b"], [["c|d"]])])');
    expect(out).toBe("| a\\|b |\n| --- |\n| c\\|d |");
  });

  it("cannot close a code fence early", () => {
    const out = convert('root = Card([Code("a\\n```\\n# not a heading\\n<b>hi</b>", "ts")])');
    expect(out).toBe("````ts\na\n```\n# not a heading\n<b>hi</b>\n````");
  });

  it("drops a language name that is not a plain tag", () => {
    expect(convert('root = Card([Code("x", "ts\\n# evil")])')).toBe("```\nx\n```");
    expect(convert('root = Card([Code("x")])')).toBe("```\nx\n```");
  });

  it("writes the text of a url as unlinkable text", () => {
    const out = convert('root = Card([Text("see https://example.com/a and www.example.com")])');
    expect(out).not.toMatch(/https?:\/\//);
    expect(out.replace(/\u200b/g, "")).toBe("see https://example.com/a and www.example.com");
  });
});

describe("expansion bombs", () => {
  const bomb = [
    'root = Card([Tabs(tabs), Text("" + a3)])',
    'tabs = [Tab("t", [leaf, leaf, leaf, leaf, leaf, leaf, leaf, leaf, leaf, leaf])]',
    'leaf = Text("x")',
    "a0 = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]",
    "a1 = [a0, a0, a0, a0, a0, a0, a0, a0, a0, a0]",
    "a2 = [a1, a1, a1, a1, a1, a1, a1, a1, a1, a1]",
    "a3 = [a2, a2, a2, a2, a2, a2, a2, a2, a2, a2]",
    "a4 = [a3, a3, a3, a3, a3, a3, a3, a3, a3, a3]",
    "a5 = [a4, a4, a4, a4, a4, a4, a4, a4, a4, a4]",
  ].join("\n");

  it("leaves a program whose shared references expand past the cap as a code block", () => {
    const text = `Here.\n\n\`\`\`${HUB_OPENUI_FENCE}\n${bomb}\n\`\`\`\n`;
    expect(openUiFencesToMarkdown(text)).toBe(text);
  });
});
