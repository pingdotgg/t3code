import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import { mSource } from "gt-i18n";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { formatHostedThreadLink, formatThreadLink, guessThreadLinkRef, hostedThreadLink, parseThreadLinkHref, replaceThreadLinks, threadLinkCandidates, threadLinkLabelText, threadLinkRefs } from "./threadLinks.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import { relabelThreadLinks } from "./threadLinksCopy.ts";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});
const v1 = (threadId: string) => ({ environmentId: null, threadId: ThreadId.make(threadId) });
const local = EnvironmentId.make("local");
const titlesIn =
  (titles: Record<string, Record<string, string>>) =>
  ({ environmentId, threadId }: ScopedThreadRef) =>
    titles[environmentId]?.[threadId];
const japanese: M = (encodedMsg, options) => {
  const english = mSource(encodedMsg, options);
  return (
    english === "Thread no longer available" ? "スレッドは利用できなくなりました" : english
  ) as typeof english;
};

describe("thread link destinations", () => {
  it("names a v1 link's thread in the message's environment, as written and then decoded", () => {
    expect(threadLinkCandidates(v1("provider%3A1"), local)).toEqual([
      ref("local", "provider%3A1"),
      ref("local", "provider:1"),
    ]);
  });

  it("opens the unique matching chat in another environment for a v1 link", () => {
    const destination = ref("remote");
    expect(guessThreadLinkRef(v1("chat-1"), [ref("local", "other-chat"), destination])).toEqual(
      destination,
    );
  });

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there, ref("there", "a:1")]);
    expect(guessThreadLinkRef(there, [ref("elsewhere", "a%3A1"), ref("elsewhere", "a:1")])).toBe(
      null,
    );
  });

  it("leaves ambiguous or missing destinations unresolved", () => {
    const link = v1("provider%3A1");
    const literal = ref("remote", "provider%3A1");
    const decoded = ref("remote", "provider:1");
    expect(
      guessThreadLinkRef(link, [literal, ref("other-remote", literal.threadId), decoded]),
    ).toBeNull();
    expect(guessThreadLinkRef(link, [decoded, ref("other-remote", decoded.threadId)])).toBeNull();
    expect(guessThreadLinkRef(link, [ref("remote", "other-chat")])).toBeNull();
  });
});

describe("thread links", () => {
  it("takes the ids verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("t2-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    // Links recorded before the protocol rename still name the same thread.
    expect(parseThreadLinkHref("t2-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("t2-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
    expect(parseThreadLinkHref("t2-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("t2-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://t2.codes")).toBeNull();
    expect(parseThreadLinkHref("t2-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("t2-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("t2-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("t2-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("t2-thread://v2//chat-1")).toBeNull();
  });

  it("resolves a percent-encoded id when the id as written names no thread", () => {
    const title = titlesIn({ local: { "thread:project:1": "Decoded", "provider%3A1": "Literal" } });
    expect(
      relabelThreadLinks(
        "[a](t2-thread://v1/thread%3Aproject%3A1) [b](t2-thread://v1/provider%3A1)",
        local,
        title,
      ),
    ).toBe("[Decoded](t2-thread://v1/thread:project:1) [Literal](t2-thread://v1/provider%3A1)");
    const untitled = titlesIn({ local: { "a%3A1": "", "a:1": "Other" } });
    expect(relabelThreadLinks("[Kept](t2-thread://v1/a%3A1)", local, untitled)).toBe(
      "[Kept](t2-thread://v1/a%3A1)",
    );
  });

  it("titles a v2 link from its own environment and writes it with that title", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "<t2-thread://v2/there/t1> and [old](t2-thread://v2/local/t1)",
        local,
        title,
      ),
    ).toBe("[There](t2-thread://v2/there/t1) and [Here](t2-thread://v2/local/t1)");
  });

  it("reads an angle-bracketed destination as the labeled link, not an autolink", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "[old](<t2-thread://v2/there/t1>) and [older](<t2-thread://v2/local/t1>)",
        local,
        title,
      ),
    ).toBe("[There](t2-thread://v2/there/t1) and [Here](t2-thread://v2/local/t1)");
    expect(
      relabelThreadLinks("[Kept label](<t2-thread://v2/local/t1>)", local, () => undefined),
    ).toBe("Kept label");
    expect(threadLinkRefs("[a](<t2-thread://v2/there/t2>)", local)).toEqual([ref("there", "t2")]);
    for (const threadId of ["mcp:launch:qa(1)", "mcp:launch:qa)"]) {
      const thread = ref("there", threadId);
      const link = formatThreadLink(thread, "Original");
      expect(link).toBe(`[Original](<t2-thread://v2/there/${threadId}>)`);
      expect(threadLinkRefs(link, local)).toEqual([thread]);
      expect(relabelThreadLinks(link, local, () => "Renamed")).toBe(
        `[Renamed](<t2-thread://v2/there/${threadId}>)`,
      );
      expect(relabelThreadLinks(link, local, () => undefined)).toBe("Original");
    }
    for (const threadId of ["mcp:launch:qa(1)", "feature(a(b))"]) {
      const thread = ref("there", threadId);
      const unbracketed = `[Original](t2-thread://v2/there/${threadId})`;
      expect(threadLinkRefs(unbracketed, local)).toEqual([thread]);
      expect(relabelThreadLinks(unbracketed, local, () => "Renamed")).toBe(
        `[Renamed](<t2-thread://v2/there/${threadId}>)`,
      );
      expect(relabelThreadLinks(unbracketed, local, () => undefined)).toBe("Original");
    }
    expect(threadLinkRefs("[Original](t2-thread://v2/there/feature\\(test\\))", local)).toEqual([
      ref("there", "feature(test)"),
    ]);
    expect(
      relabelThreadLinks(
        "[Original](t2-thread://v2/there/feature\\(test\\))",
        local,
        () => undefined,
      ),
    ).toBe("Original");
    const unbalanced = "[Original](t2-thread://v2/there/feature(test)";
    expect(threadLinkRefs(unbalanced, local)).toEqual([]);
    expect(relabelThreadLinks(unbalanced, local, () => "Renamed")).toBe(unbalanced);
  });

  it.each(["Release", "Release [draft]"])("keeps literal thread IDs with label %j", (label) => {
    for (const [href, id] of [
      ["t2-thread://v2/there/a&amp;b", "a&amp;b"],
      ["<t2-thread://v2/there/a&amp;b>", "a&amp;b"],
      [String.raw`t2-thread://v2/there/task\(a\)`, "task(a)"],
    ] as const) {
      expect(threadLinkRefs(`[${label}](${href})`, local)).toEqual([ref("there", id)]);
    }
  });

  it.each(["Release", "Release [draft]"])("keeps titled links with label %j", (label) => {
    for (const href of ["t2-thread://v2/there/t1", "https://app.t2.codes/threads/there/t1"]) {
      const markdown = `[${label}](${href} "Title")`;
      expect(replaceThreadLinks(markdown, () => "linked")).toBe(markdown);
    }
  });

  it.each([
    String.raw`[Example](https://app.t2.codes/threads/there/t1 "say \"hi\"")`,
    String.raw`[https://app.t2.codes/threads/there/t1](https://example.com 'a \'b')`,
    "[https://app.t2.codes/threads/there/t1](t2-thread://v2/there/t2 (My Title))",
    "[https://app.t2.codes/threads/there/t1](t2-thread://v2/there/t2 (first\nsecond))",
    '[Example](https://app.t2.codes/threads/there/t1 "first\r\nsecond")',
  ])("keeps titled Markdown intact: %s", (markdown) => {
    expect(replaceThreadLinks(markdown, () => "[There](t2-thread://v2/there/t1)")).toBe(markdown);
  });

  it.each([
    ["(", ")"],
    ['"', '"'],
    ["'", "'"],
  ])("replaces bare thread URLs after a blank line in a %s...%s title", (open, close) => {
    for (const blankLine of ["\r\r", "\n\n", "\n \t\n", "\r\n\r\n"]) {
      const markdown = `[x](https://example.com ${open}a${blankLine}https://app.t2.codes/threads/there/t1${close})`;
      expect(replaceThreadLinks(markdown, () => "[There](t2-thread://v2/there/t1)")).toBe(
        `[x](https://example.com ${open}a${blankLine}[There](t2-thread://v2/there/t1)${close})`,
      );
    }
  });

  it.each(["", "!"])("rewrites a plain multiline label (%j)", (prefix) => {
    const markdown = `${prefix}[Release\nnotes](https://app.t2.codes/threads/there/t1)`;
    expect(replaceThreadLinks(markdown, (_link, label) => `{${label}}`)).toBe(
      `${prefix}{Release\nnotes}`,
    );
  });

  it.each([
    ["Release [draft]", String.raw`https://app.t2.codes/threads/there/task\.foo`, "task.foo"],
    ["Release [draft]", "https://app.t2.codes/threads/there/task&#46;foo", "task.foo"],
    ['Release <i title="][">', "https://app.t2.codes/threads/there/t1", "t1"],
    ["Release [draft]\nnotes", "https://app.t2.codes/threads/there/t1", "t1"],
    ["Release [draft]", " https://app.t2.codes/threads/there/t1 ", "t1"],
    ["Release `[` notes", "https://app.t2.codes/threads/there/t1", "t1"],
    [String.raw`Release [[draft]] \[notes\]`, "<t2-thread://v2/there/t1>", "t1"],
    ["Release [draft]", "t2-thread://v2/there/task(a)", "task(a)"],
    ["Release [draft]", "<https://app.t2.codes/threads/there/t1>", "t1"],
  ])("rewrites the whole link with nested label %s and destination %s", (label, href, threadId) => {
    expect(
      replaceThreadLinks(`See [${label}](${href}).`, (link, text) => `{${link.threadId}: ${text}}`),
    ).toBe(`See {${threadId}: ${label}}.`);
  });

  it.each(["", "!"])("keeps a thread URL inside an ordinary destination (%j)", (prefix) => {
    const markdown = `${prefix}[Read [draft] https://app.t2.codes/threads/there/t1](https://example.com)`;
    expect(replaceThreadLinks(markdown, () => "linked")).toBe(markdown);
  });

  it("rewrites a thread destination on a nested-bracket image like a flat image", () => {
    const markdown = "![Release [draft]](https://app.t2.codes/threads/there/t1)";
    expect(replaceThreadLinks(markdown, (_link, label) => `{${label}}`)).toBe("!{Release [draft]}");
  });

  it("rewrites a nested label when Markdown nesting exceeds GFM's stack", () => {
    const quotes = ">".repeat(6000);
    const markdown = `${quotes} [Release [draft]](https://app.t2.codes/threads/there/t1)`;
    expect(replaceThreadLinks(markdown, () => "linked")).toBe(`${quotes} linked`);
  });

  it("turns a v2 link it cannot resolve into plain text, never the raw link", () => {
    expect(
      relabelThreadLinks(
        "<t2-thread://v2/there/t1>, <t2-thread://v2/local/t1>, [Old title](t2-thread://v2/there/t1)",
        local,
        () => undefined,
      ),
    ).toBe("Thread on another machine, Thread no longer available, Old title");
    expect(relabelThreadLinks("[Old](t2-thread://v1/t1)", local, () => undefined)).toBe(
      "[Old](t2-thread://v1/t1)",
    );
    expect(relabelThreadLinks("See <t2-thread://v1/gone>", local, () => undefined, japanese)).toBe(
      "See スレッドは利用できなくなりました",
    );
  });
  it("shows a title with square brackets as written", () => {
    const relabeled = relabelThreadLinks(
      "See <t2-thread://v2/local/t1>",
      local,
      () => "[Project] Set up API key",
    );
    const text = (node: Nodes): string =>
      "value" in node ? node.value : "children" in node ? node.children.map(text).join("") : "";
    const links: string[] = [];
    const visit = (node: Nodes) => {
      if (node.type === "link") links.push(text(node));
      else if ("children" in node) node.children.forEach(visit);
    };
    visit(unified().use(remarkParse).parse(relabeled));
    expect(links).toEqual(["[Project] Set up API key"]);
  });


  it.each(["\r", "\r\n", "\n"])(
    "keeps BOM-prefixed thread link examples literal with %j line endings",
    (eol) => {
      const link = "<t2-thread://v2/local/t>";
      for (const fence of ["~~~", "```"]) {
        const example = [`\uFEFF${fence}`, link, fence].join(eol);
        expect(replaceThreadLinks(`${example}${eol}${link}`, () => "linked")).toBe(
          `${example}${eol}linked`,
        );
      }
    },
  );

  it.each([
    ["    ", ""],
    ["\t", ""],
    [">     ", "> "],
    ["-     ", ""],
  ])(
    "rewrites prose links after an indented code line that looks like a fence (%j)",
    (indent, prose) => {
      for (const bom of ["", "\uFEFF"]) {
        const example = `${bom}${indent}~~~\n${prose.trimEnd()}\n${prose}See `;
        expect(replaceThreadLinks(`${example}<t2-thread://v2/local/t>`, () => "linked")).toBe(
          `${example}linked`,
        );
      }
    },
  );

  it.each([
    ["a blank line", "Intro\n\n", "    ", "~~~", ""],
    ["an indented heading", "Intro\n  # Example\n", "    ", "~~~", ""],
    ["a closed fence", "Intro\n```\nexample\n```\n", "    ", "~~~", ""],
    ["a literal list marker", "# Example\n", "    ", "- ```md", ""],
    ["a heading in a quote", "> # Example\n", ">     ", "~~~", "> "],
  ])(
    "keeps indented code literal and rewrites prose after %s",
    (_name, before, indent, fence, quote) => {
      const inside = "<t2-thread://v2/local/code>";
      const outside = "<t2-thread://v2/local/prose>";
      const example = `${before}${indent}${fence}\n${indent}${inside}\n${quote.trimEnd()}\n${quote}See `;
      expect(replaceThreadLinks(`${example}${outside}`, () => "linked")).toBe(`${example}linked`);
    },
  );

  it.each([
    ["a paragraph with four spaces", "Intro\n    ~~~"],
    ["a paragraph with a tab", "Intro\n\t```"],
    ["a list paragraph", "- Intro\n      ~~~"],
    ["an HTML block", "<div>\n    ~~~\n</div>"],
    ["deeply nested quotes", ">".repeat(6000) + " text\n\n    ~~~"],
  ])("rewrites the prose link after %s", (_name, before) => {
    const prose = `${before}\n\nSee `;
    expect(replaceThreadLinks(`${prose}<t2-thread://v2/local/prose>`, () => "linked")).toBe(
      `${prose}linked`,
    );
  });

  it("rewrites a link in footnote prose before an indented fence", () => {
    const footnote = "Note[^n].\n\n[^n]: note\n\n    See ";
    expect(
      replaceThreadLinks(`${footnote}<t2-thread://v2/local/prose>\n\n    ~~~`, () => "linked"),
    ).toBe(`${footnote}linked\n\n    ~~~`);
  });

  it.each([
    ["a paragraph code span", "Intro\n    ```\n    <t2-thread://v2/local/code>\n    ```"],
    [
      "a fence with over-indented markers",
      "~~~\n    ~~~\n    ~~~\n<t2-thread://v2/local/code>\n~~~",
    ],
    [
      "a fence in a footnote",
      "Note[^n].\n\n[^n]: note\n\n    ~~~\n    <t2-thread://v2/local/code>\n    ~~~",
    ],
  ])("keeps links literal inside %s and rewrites the link after it", (_name, code) => {
    const prose = `${code}\n\nSee `;
    expect(replaceThreadLinks(`${prose}<t2-thread://v2/local/prose>`, () => "linked")).toBe(
      `${prose}linked`,
    );
  });

  it.each([
    ["4 spaces", "    ```md\n    <t2-thread://v1/abc>\n    ```", ""],
    ["tab", "\t```md\n\t<t2-thread://v1/abc>\n\t```", ""],
    ["list + 5 spaces", "-     ```md\n      <t2-thread://v1/abc>\n      ```", ""],
    ["nested list", "- a\n  -     ```md\n        <t2-thread://v1/abc>\n        ```", ""],
    ["nested list with tab", "-\t-     ~~~\n          <t2-thread://v1/abc>", ""],
    ["quote + 5 spaces", ">     ```md\n>     <t2-thread://v1/abc>\n>     ```", "> "],
    [
      "spaced nested quote + 5 spaces",
      ">    >     ```md\n>    >     <t2-thread://v1/abc>",
      ">    > ",
    ],
    ["quote + list + 5 spaces", "> -     ```md\n>       <t2-thread://v1/abc>\n>       ```", "> "],
    ["quote + space + tab + list", "> \t-     ```md\n>         <t2-thread://v1/abc>", "> "],
    [
      "quote + list after para",
      "> para\n> -     ```md\n>       <t2-thread://v1/abc>\n>       ```",
      "> ",
    ],
    ["1. after paragraph", "Intro\n1.     ```md\n       <t2-thread://v1/abc>\n       ```", ""],
    ["ordered list >= 2 after blank", "Intro\n\n2.     ```md\n       <t2-thread://v1/abc>", ""],
    [
      "quote after blank line past closer",
      "Example\n\n>       ~~~\n>       ~~~\n>       <t2-thread://v1/abc>",
      "> ",
    ],
    ["quote after autolink", "<https://example.com>\n>     ~~~\n>     <t2-thread://v1/abc>", "> "],
    ["blank line inside indented code", "    ```md\n\n    <t2-thread://v1/abc>", ""],
    ["quote after indented code", "    ```md\n>     ```\n>     <t2-thread://v1/abc>", "> "],
    ["4 spaces after closer", "    ```md\n    a\n    ```\n    <t2-thread://v1/abc>", ""],
    ["4 spaces with U+2028", "    ```\u2028<t2-thread://v1/t1>```", ""],
    ["hosted link", "    ```\n    https://app.t2.codes/threads/env/thr\n    ```", ""],
  ])(
    "keeps links inside fence-looking indented code blocks literal (%s)",
    (_name, block, prose) => {
      expect(replaceThreadLinks(block, () => "linked")).toBe(block);
      const after = `${block}\n${prose.trimEnd()}\n${prose}See `;
      expect(replaceThreadLinks(`${after}<t2-thread://v2/local/t>`, () => "linked")).toBe(
        `${after}linked`,
      );
    },
  );

  it.each([
    ['<span title="`">note</span>', "`code`"],
    [
      '<span title="` > [Hidden](t2-thread://v2/env/attribute)">note</span>',
      "`[Hidden](t2-thread://v2/env/code)`",
    ],
    ['<div title="``">\n', "`[Hidden](t2-thread://v2/env/code)`"],
  ])("rewrites links after HTML attribute backticks (%s)", (html, code) => {
    const markdown = `${html} [Thread](t2-thread://v2/env/id) ${code}`;
    expect(replaceThreadLinks(markdown, (link, label) => `{${link.threadId}: ${label}}`)).toBe(
      `${html} {id: Thread} ${code}`,
    );
  });

  it("keeps an escaped HTML opener's backtick as a code span", () => {
    const markdown = '\\<span title="`"> [Thread](t2-thread://v2/env/id) `';
    expect(replaceThreadLinks(markdown, () => "chip")).toBe(markdown);
  });

  it("leaves tag-like text inside a fence unmasked", () => {
    const markdown = '~~~\n<span title="`\n~~~\n[Live](t2-thread://v2/env/live) `">';
    expect(replaceThreadLinks(markdown, (link) => `{${link.threadId}}`)).toBe(
      '~~~\n<span title="`\n~~~\n{live} `">',
    );
  });

  it("leaves tag-like text inside a code span unmasked", () => {
    const markdown = '`<span title="`"> [Live](t2-thread://v2/env/live) `x`';
    expect(replaceThreadLinks(markdown, (link) => `{${link.threadId}}`)).toBe(
      '`<span title="`"> {live} `x`',
    );
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](t2-thread://v1/t1), literal `[old](t2-thread://v1/t1)`.",
      "```md",
      "<t2-thread://v2/local/t1>",
      "```",
      "After <t2-thread://v2/local/t1>",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](t2-thread://v1/t1), literal `[old](t2-thread://v1/t1)`.",
        "```md",
        "<t2-thread://v2/local/t1>",
        "```",
        "After [New](t2-thread://v2/local/t1)",
      ].join("\n"),
    );
    const nested = [
      "> > ```md",
      ">> <t2-thread://v2/local/t1>",
      ">>```",
      "> > <t2-thread://v2/local/t1>",
    ];
    expect(relabelThreadLinks(nested.join("\n"), local, () => "New")).toBe(
      [...nested.slice(0, 3), "> > [New](t2-thread://v2/local/t1)"].join("\n"),
    );
    const deepNested = "> > > > > ```\n> > > > > <t2-thread://v2/local/t1> ```";
    expect(relabelThreadLinks(deepNested, local, () => "New")).toBe(deepNested);
    const labels: Array<string | undefined> = [];
    const separated = "[Label\u2028> > example](t2-thread://v1/t1)";
    expect(replaceThreadLinks(separated, (_link, label) => void labels.push(label))).toBe(
      separated,
    );
    expect(labels).toEqual(["Label\u2028> > example"]);
    for (const escaped of ["\\``<t2-thread://v2/env-1/t1>`", "\\```<t2-thread://v2/env-1/t1>``"]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
    const indented = "    <t2-thread://v2/local/demo>\n\nSee <t2-thread://v2/local/prose>";
    expect(threadLinkRefs(indented, local)).toEqual([ref("local", "prose")]);
    expect(relabelThreadLinks(indented, local, () => "New")).toBe(
      "    <t2-thread://v2/local/demo>\n\nSee [New](t2-thread://v2/local/prose)",
    );
    expect(relabelThreadLinks("\t<t2-thread://v2/local/demo>", local, () => "New")).toBe(
      "\t<t2-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks(">     <t2-thread://v2/local/demo>", local, () => "New")).toBe(
      ">     <t2-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks("Intro\n    <t2-thread://v2/local/prose>", local, () => "New")).toBe(
      "Intro\n    [New](t2-thread://v2/local/prose)",
    );
    for (const eol of ["\n", "\r\n", "\r"]) {
      const unclosed = `Open \`tick${eol}${eol}See <t3-thread://v2/local/t1> \``;
      expect(threadLinkRefs(unclosed, local)).toEqual([ref("local", "t1")]);
      const closed = `Open \`tick${eol}See <t3-thread://v2/local/t1> \``;
      expect(threadLinkRefs(closed, local)).toEqual([]);
    }
    // Code spans and autolinks bind tighter than link brackets.
    for (const literal of [
      "See [label `](t3-thread://v2/local/t1)`",
      "[see <https://example.com/a](t3-thread://v2/local/t1)>",
    ]) {
      expect(relabelThreadLinks(literal, local, () => "New")).toBe(literal);
    }
    expect(
      relabelThreadLinks(
        "Note [x `a](b)` see <t2-thread://v2/local/t1> in `src/app.ts`",
        local,
        () => "New",
      ),
    ).toBe("Note [x `a](b)` see [New](t2-thread://v2/local/t1) in `src/app.ts`");
  });

  it("reads fences next to lists as Markdown does", () => {
    const link = (id: string) => `<t3-thread://v2/local/${id}>`;
    const refs = (lines: string[]) =>
      threadLinkRefs(lines.join("\n"), local).map(({ threadId }) => threadId);
    expect(refs(["- See " + link("item"), "```", link("code"), "```", link("after")])).toEqual([
      "item",
      "after",
    ]);
    // A list item's own fence ends with the item, so the next column-one fence opens new code.
    expect(refs(["- ```", "  " + link("code"), link("prose"), "```", link("late")])).toEqual([
      "prose",
    ]);
    // An HTML block runs to the next blank line and takes the first fence marker with it.
    expect(refs(["<div>", "```", "</div>", "", "- " + link("item"), "```", link("code")])).toEqual([
      "item",
    ]);
  });

  it("lists the threads a message's links can name, outside code", () => {
    expect(
      threadLinkRefs(
        "<t2-thread://v2/there/t1> [a](t2-thread://v1/t%3A2) `<t2-thread://v2/code/t3>`",
        local,
      ),
    ).toEqual([ref("there", "t1"), ref("local", "t%3A2"), ref("local", "t:2")]);
  });

  it("lists a message's thread links on runtimes whose matchAll omits named groups, such as Hermes", () => {
    const matchAll = String.prototype.matchAll;
    using _hermes = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
      this: string,
      regexp: RegExp,
    ) {
      return matchAll.call(this, regexp).map((match) => {
        delete match.groups;
        return match;
      });
    });
    expect(threadLinkRefs("<t2-thread://v2/local/t1> [a](t2-thread://v2/there/t2)", local)).toEqual(
      [ref("local", "t1"), ref("there", "t2")],
    );
  });
  it("keeps a title's backslashes and markup characters as written", () => {
    const title = String.raw`C:\*draft [x] snake\_case *em* C:\draft*notes*&copy;[x]`;
    const link = String.raw`[C:&#92;&#42;draft \[x\] snake\\\_case \*em\* C:&#92;draft&#42;notes&#42;&#38;copy;&#91;x&#93;](t2-thread://v2/there/t1)`;
    expect(formatThreadLink(ref("there", "t1"), title)).toBe(link);
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
    expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
    expect(relabelThreadLinks("<t2-thread://v2/there/t1>", local, () => title)).toBe(link);
    expect(relabelThreadLinks(link, local, () => title)).toBe(link);
  });
  it("keeps a link whose title ends a drive path with a backslash", () => {
    for (const title of ["C:\\draft\\", "C:\\", "C:\\*draft\\"]) {
      const link = relabelThreadLinks("<t2-thread://v2/there/t1>", local, () => title);
      expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
      expect(threadLinkLabelText(link.slice(1, link.lastIndexOf("](")))).toBe(title);
    }
  });
  it("escapes a written label once when it stands in for the title", () => {
    const written = String.raw`[\*draft\* \[Data\] back\\slash](t2-thread://v2/there/t1)`;
    expect(relabelThreadLinks(written, local, (_ref, label) => label)).toBe(written);
    expect(relabelThreadLinks(written, local, () => "")).toBe(written);
  });
  it("reads a written label as the text it shows when it stands in for the title", () => {
    const title = (_ref: ScopedThreadRef, label: string | undefined) => label;
    expect(
      relabelThreadLinks("[R&amp;D *notes* `v2`](t2-thread://v2/there/t1)", local, title),
    ).toBe("[R\\&D notes v2](t2-thread://v2/there/t1)");
    expect(relabelThreadLinks("[# Plan](t2-thread://v2/there/t1)", local, title)).toBe(
      "[# Plan](t2-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[first\\\nsecond](t2-thread://v2/there/t1)", local, title)).toBe(
      "[first second](t2-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[![Logo](logo.png)](t2-thread://v2/there/t1)", local, title)).toBe(
      "[Logo](t2-thread://v2/there/t1)",
    );
  });





  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<t2-thread://v2/env-1/thread:delegated-task:mcp%3A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
  });

  it("formats a label that would otherwise break the Markdown link", () => {
    expect(formatThreadLink(ref("e", "t1"), "Fix [ci] \\ build")).toBe(
      "[Fix ci build](t2-thread://v2/e/t1)",
    );
    expect(formatThreadLink(ref("e", "t1"), " ] ")).toBe("<t2-thread://v2/e/t1>");
  });
});

describe("hosted thread links", () => {
  it("reads either thread route on an app origin, and nothing else there", () => {
    const origins = ["https://t3.example.com:8443"];
    const thread = { environmentId: "env-1", threadId: "thread-1", hosted: true };
    for (const path of ["/threads/env-1/thread-1", "/env-1/thread-1"]) {
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`, origins)).toEqual(thread);
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`)).toBeNull();
      expect(parseThreadLinkHref(`https://t3.example.com:9443${path}`, origins)).toBeNull();
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}?x=1`, origins)).toBeNull();
    }
    for (const path of ["/api/environment", "/settings/about", "/draft/draft-1", "/a/b/c"]) {
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`, origins)).toBeNull();
    }
  });

  it("escapes every id character a sentence or path could claim, and reads it back", () => {
    const thread = ref("env.1", "thread:delegated/mcp%3A1.");
    const link = hostedThreadLink(thread);
    expect(link).toBe("https://app.t2.codes/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E");
    expect(parseThreadLinkHref(link)).toEqual({ ...thread, hosted: true });
    expect(hostedThreadLink(thread, "https://preview.t2.codes/")).toMatch(
      /^https:\/\/preview\.t3\.codes\/threads\//,
    );

    const literal = ref("local", "task%3A1");
    const literalUrl = hostedThreadLink(literal);
    expect(literalUrl).toBe("https://app.t2.codes/threads/local/task%253A1");
    expect(threadLinkCandidates(parseThreadLinkHref(literalUrl)!, local)).toEqual([literal]);
    expect(threadLinkRefs(literalUrl, local)).toEqual([literal]);
    expect(relabelThreadLinks(literalUrl, local, titlesIn({ local: { "task:1": "Other" } }))).toBe(
      "Thread no longer available",
    );
    expect(
      relabelThreadLinks(
        literalUrl,
        local,
        titlesIn({ local: { "task%3A1": "Literal", "task:1": "Other" } }),
      ),
    ).toBe("[Literal](t2-thread://v2/local/task%3A1)");
  });

  it("reads only a bare thread path on the hosted app", () => {
    expect(parseThreadLinkHref("https://app.t2.codes/threads/env-1/thread-1")).toEqual({
      ...ref("env-1", "thread-1"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.t2.codes/threads/env.1/task.foo")).toEqual({
      ...ref("env.1", "task.foo"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.t2.codes/threads/local/task.")).toBeNull();
    expect(parseThreadLinkHref("https://app.t2.codes/threads/env-1/thread-1?prompt=go")).toBeNull();
    expect(parseThreadLinkHref("https://app.t2.codes/threads/env-1/thread-1/extra")).toBeNull();
    expect(parseThreadLinkHref("https://app.t2.codes/threads/env-1")).toBeNull();
    expect(parseThreadLinkHref("https://app.t2.codes/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("https://evil.test/threads/env-1/thread-1")).toBeNull();
  });

  it("writes a copied link a reader can follow, labeled when it has a title", () => {
    expect(formatHostedThreadLink(ref("e", "t1"), "Fix [ci]")).toBe(
      "[Fix ci](https://app.t2.codes/threads/e/t1)",
    );
    expect(formatHostedThreadLink(ref("e", "t1"), " ")).toBe("https://app.t2.codes/threads/e/t1");
  });

  it("titles hosted links in every Markdown form and writes them as v2 links", () => {
    const title = titlesIn({ there: { t1: "There" }, local: { "task.foo": "Dotted" } });
    expect(
      relabelThreadLinks(
        [
          "See https://app.t2.codes/threads/there/t1.",
          "See https://app.t2.codes/threads/local/task.foo.",
          "Did you check https://app.t2.codes/threads/there/t1?",
          "(https://app.t2.codes/threads/there/t1?)",
          "https://app.t2.codes/threads/there/t1?.x",
          "[old](https://app.t2.codes/threads/there/t1)",
          "<https://app.t2.codes/threads/there/t1>",
          "`https://app.t2.codes/threads/there/t1`",
          "https://app.t2.codes/threads/there/t1?prompt=go",
          "https://app.t2.codes/threads/local/task.foo?prompt=go",
          "https://app.t2.codes/threads/local/task.foo/extra",
          "https://app.t2.codes/threads/local/mcp:launch:1234",
          "https://app.t2.codes/threads/there/t1+extra https://app.t2.codes/threads/there/t1&a=1",
          "https://app.t2.codes/threads/there/t1;v=2 https://app.t2.codes/threads/there/t1!v2",
          "[https://app.t2.codes/threads/there/t1] https://app.t2.codes/threads/there/t1。",
          'https://app.t2.codes/threads/there/t1&amp; https://app.t2.codes/threads/there/t1<a title="https://app.t2.codes/threads/there/t1">x</a>',
          "“https://app.t2.codes/threads/there/t1” https://app.t2.codes/threads/there/t1’s https://app.t2.codes/threads/there/t1… https://app.t2.codes/threads/there/t1🎉",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "See [There](t2-thread://v2/there/t1).",
        "See [Dotted](t2-thread://v2/local/task.foo).",
        "Did you check [There](t2-thread://v2/there/t1)?",
        "([There](t2-thread://v2/there/t1)?)",
        "https://app.t2.codes/threads/there/t1?.x",
        "[There](t2-thread://v2/there/t1)",
        "[There](t2-thread://v2/there/t1)",
        "`https://app.t2.codes/threads/there/t1`",
        "https://app.t2.codes/threads/there/t1?prompt=go",
        "https://app.t2.codes/threads/local/task.foo?prompt=go",
        "https://app.t2.codes/threads/local/task.foo/extra",
        "https://app.t2.codes/threads/local/mcp:launch:1234",
        "https://app.t2.codes/threads/there/t1+extra https://app.t2.codes/threads/there/t1&a=1",
        "https://app.t2.codes/threads/there/t1;v=2 https://app.t2.codes/threads/there/t1!v2",
        "[[There](t2-thread://v2/there/t1)] [There](t2-thread://v2/there/t1)。",
        '[There](t2-thread://v2/there/t1)&amp; [There](t2-thread://v2/there/t1)<a title="https://app.t2.codes/threads/there/t1">x</a>',
        "“[There](t2-thread://v2/there/t1)” [There](t2-thread://v2/there/t1)’s [There](t2-thread://v2/there/t1)… [There](t2-thread://v2/there/t1)🎉",
      ].join("\n"),
    );
    expect(
      relabelThreadLinks("https://app.t2.codes/threads/there/t1", local, () => undefined),
    ).toBe("Thread on another machine");
    expect(threadLinkRefs("Open https://app.t2.codes/threads/there/t%3A1", local)).toEqual([
      ref("there", "t:1"),
    ]);
    expect(threadLinkRefs("https://app.t2.codes/threads/local/task.foo", local)).toEqual([
      ref("local", "task.foo"),
    ]);
    expect(threadLinkRefs("|a|\n|-|\n|https://app.t2.codes/threads/local/t1|", local)).toEqual([
      ref("local", "t1"),
    ]);
    expect(threadLinkRefs("https://app.t2.codes/threads/local/task.foo?prompt=go", local)).toEqual(
      [],
    );
  });

  it("leaves a hosted link that is part of another link as written", () => {
    const hosted = "https://app.t2.codes/threads/there/t1";
    const relabeled = "[There](t2-thread://v2/there/t1)";
    const title = titlesIn({ there: { t1: "There" } });
    for (const [markdown, expected] of [
      [`https://example.com/?next=${hosted}`],
      [`[Example](https://example.com/?next=${hosted})`],
      [`[ ${hosted} ](https://example.com)`],
      [`[${hosted}](<https://example.com/a b> "Title")`],
      [`[${hosted}](t2-thread://v2/local/id "Title")`],
      [`[a](https://example.com/x_(y)) ${hosted}`, `[a](https://example.com/x_(y)) ${relabeled}`],
      [`(${hosted}) **${hosted}**`, `(${relabeled}) **${relabeled}**`],
      [`[[[ [old](${hosted})`, `[[[ ${relabeled}`],
      [`\\\\[old](${hosted})`, `\\\\${relabeled}`],
      [`\\\\\\\\[old](${hosted})`, `\\\\\\\\${relabeled}`],
      [`\\[old](${hosted})`, `\\[old](${relabeled})`],
      [`\\[ ${hosted} ](https://example.com)`, `\\[ ${relabeled} ](https://example.com)`],
      ["\\[old](t2-thread://v2/there/t1) \\<t2-thread://v2/there/t1>"],
    ] as const) {
      expect(relabelThreadLinks(markdown, local, title)).toBe(expected ?? markdown);
      expect(threadLinkRefs(markdown, local)).toEqual(
        expected === undefined ? [] : [ref("there", "t1")],
      );
    }
  });

  it("keeps Markdown reference link definitions intact when relabeling", () => {
    const hosted = "https://app.t2.codes/threads/local/demo";
    for (const markdown of [
      `[Review][thread]\n\n[thread]: ${hosted}`,
      `[Review][thread]\n\n[thread]:${hosted}`,
      `[Review][thread]\n\n[thread]: <${hosted}>`,
      `[Review][thread]\n\n[thread]: <t2-thread://v2/local/demo>`,
      `[Review][thread]\n\n[thread]:\n  ${hosted}`,
      `[Review][thread]\n\n  [thread]: ${hosted} "Demo"`,
      `> [Review][thread]\n>\n> [thread]: ${hosted}`,
    ]) {
      for (const title of [() => "Demo", () => undefined]) {
        expect(relabelThreadLinks(markdown, local, title)).toBe(markdown);
      }
    }

    const withLiveAfter = `[Review][thread]\n\n[thread]: ${hosted}\n\nSee ${hosted}`;
    expect(relabelThreadLinks(withLiveAfter, local, () => "Demo")).toBe(
      `[Review][thread]\n\n[thread]: ${hosted}\n\nSee [Demo](t2-thread://v2/local/demo)`,
    );

    for (const markdown of [
      `[${hosted}][site]\n\n[site]: https://example.com`,
      `![${hosted}][site]\n\n[site]: https://example.com`,
    ]) {
      expect(relabelThreadLinks(markdown, local, () => "Demo")).toBe(markdown);
      expect(threadLinkRefs(markdown, local)).toEqual([]);
    }
    const labelWithLiveAfter = `[${hosted}][site]\n\n[site]: https://example.com\n\n${hosted}`;
    expect(relabelThreadLinks(labelWithLiveAfter, local, () => "Demo")).toBe(
      `[${hosted}][site]\n\n[site]: https://example.com\n\n[Demo](t2-thread://v2/local/demo)`,
    );

    const paragraphContinuation = `Intro\n[thread]: ${hosted}`;
    expect(relabelThreadLinks(paragraphContinuation, local, () => "Demo")).toBe(
      `Intro\n[thread]: [Demo](t2-thread://v2/local/demo)`,
    );
  });

  it("keeps relabeled links navigable when the thread id contains a space", () => {
    const linkUrl = (markdown: string) => {
      const paragraph = unified().use(remarkParse).parse(markdown).children[0];
      const node = paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
      return node?.type === "link" ? node.url : undefined;
    };
    const thread = ref("local", "work item");
    const titles = titlesIn({ local: { "work item": "Review", "work%20item": "Encoded" } });

    const relabeled = relabelThreadLinks(hostedThreadLink(thread), local, titles);
    expect(parseThreadLinkHref(linkUrl(relabeled) ?? "")).toEqual({ ...thread, hosted: true });
    expect(threadLinkRefs(relabeled, local)).toEqual([thread]);

    const v1Relabeled = relabelThreadLinks("[old](t2-thread://v1/work%20item)", local, titles);
    expect(linkUrl(v1Relabeled)).toBe("t2-thread://v1/work%20item");
    expect(formatThreadLink(v1("work item"))).toBe("<t2-thread://v1/work%20item>");
  });
});
