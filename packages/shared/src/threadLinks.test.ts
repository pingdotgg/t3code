import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { mSource } from "gt-i18n";
import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { M } from "gt-i18n";

import {
  bareThreadLinkHref,
  formatThreadLink,
  guessThreadLinkRef,
  hostedThreadLink,
  parseThreadLinkHref,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkLabelText,
  threadLinkRefs,
} from "./threadLinks.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import { remarkEndAutolinksAtScriptPunctuation } from "./markdownScriptPunctuationAutolinks.ts";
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

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there, ref("there", "a:1")]);
    expect(guessThreadLinkRef(there, [ref("elsewhere", "a%3A1"), ref("elsewhere", "a:1")])).toBe(
      null,
    );
  });
});

describe("thread links", () => {
  it("takes the ids verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("t3-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("t3-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("t3-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://t3.codes")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2//chat-1")).toBeNull();
  });

  it("titles a v2 link from its own environment and writes it with that title", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "<t3-thread://v2/there/t1> and [old](t3-thread://v2/local/t1)",
        local,
        title,
      ),
    ).toBe("[There](t3-thread://v2/there/t1) and [Here](t3-thread://v2/local/t1)");
  });

  it("recognizes bare thread URIs in prose without linking code or parts of other URLs", () => {
    const thread = ref("env-1", "thread:mcp:ns:review(1):0");
    expect(threadLinkRefs(bareThreadLinkHref(thread), local)).toEqual([thread]);
    expect(threadLinkRefs(`t3-thread://v2/env-1/${thread.threadId}`, local)).toEqual([]);

    const emphasized = ref("env-1", "thread:mcp:ns:_review_:0");
    expect(threadLinkRefs(`See ${bareThreadLinkHref(emphasized)} for details.`, local)).toEqual([
      emphasized,
    ]);

    const uri = "t3-thread://v2/env-1/thread:a/b.2";
    expect(threadLinkRefs(`_${uri}_ and ${uri}_`, local)).toEqual([
      ref("env-1", "thread:a/b.2"),
      ref("env-1", "thread:a/b.2_"),
    ]);
    expect(threadLinkRefs(`See (${uri}), then t3-thread://v1/task:1.`, local)).toEqual([
      ref("env-1", "thread:a/b.2"),
      ref("local", "task:1"),
    ]);
    expect(replaceThreadLinks(`See(${uri})`, () => "linked")).toBe("See(linked)");
    expect(replaceThreadLinks(String.raw`See t3-thread://v1/t1\!`, () => "linked")).toBe(
      String.raw`See linked\!`,
    );
    const examples = [
      "`" + uri + "`",
      `[${uri}](https://example.org)`,
      `[docs](https://example.org "${uri}")`,
      `[example](${uri} "a title")`,
      `\\[example](${uri}) and \\<${uri}>`,
      `<a href="https://example.org">${uri}</a>`,
      `<!-- ${uri} -->`,
      `https://example.org/?next=${uri}`,
      `https://example.org/?next=(${uri})`,
      `https://example.org/redirect(${uri})`,
      `${uri}?next=other`,
      String.raw`${uri}\?next=other`,
      String.raw`https://example.org/?next=${uri}\!`,
      "t3-thread://v2/missing",
      "t3-thread://v2//invalid",
      "other-t3-thread://v2/env/id",
      "```",
      uri,
      "```",
    ].join("\n");
    expect(threadLinkRefs(examples, local)).toEqual([]);
    const reference = `[reference ${uri}][site]`;
    expect(threadLinkRefs(reference, local)).toEqual([ref("env-1", "thread:a/b.2")]);
    expect(
      threadLinkRefs(
        `${examples}\n${reference}\n\n[site]: https://example.org\n[unused]: ${uri}`,
        local,
      ),
    ).toEqual([]);
  });

  it("rewrites only the parser's link ranges and passes the authored label to the caller", () => {
    const label = "Release [draft] `a](b)`";
    const source = `\uFEFF> **[\u2605 ${label}]( <t3-thread://v2/env/task(a)> )**\r\n> (t3-thread://v1/a_b).\r\n`;
    expect(replaceThreadLinks(source, (link, text) => `{${text ?? link.threadId}}`)).toBe(
      `\uFEFF> **{\u2605 ${label}}**\r\n> ({a_b}).\r\n`,
    );
    expect(threadLinkRefs(String.raw`[a](t3-thread://v1/foo\(a\)&amp;b)`, local)).toEqual([
      ref("local", "foo(a)&amp;b"),
    ]);
  });

  it("turns a v2 link it cannot resolve into plain text, never the raw link", () => {
    expect(
      relabelThreadLinks(
        "<t3-thread://v2/there/t1>, <t3-thread://v2/local/t1>, [Old title](t3-thread://v2/there/t1)",
        local,
        () => undefined,
      ),
    ).toBe("Thread on another machine, Thread no longer available, Old title");
    expect(relabelThreadLinks("[Old](t3-thread://v1/t1)", local, () => undefined)).toBe(
      "[Old](t3-thread://v1/t1)",
    );
    expect(relabelThreadLinks("See <t3-thread://v1/gone>", local, () => undefined, japanese)).toBe(
      "See スレッドは利用できなくなりました",
    );
  });

  it("shows a title with square brackets as written", () => {
    const relabeled = relabelThreadLinks(
      "See <t3-thread://v2/local/t1>",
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

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
      "```md",
      "<t3-thread://v2/local/t1>",
      "```",
      "After <t3-thread://v2/local/t1>",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
        "```md",
        "<t3-thread://v2/local/t1>",
        "```",
        "After [New](t3-thread://v2/local/t1)",
      ].join("\n"),
    );
    const nested = [
      "> > ```md",
      ">> <t3-thread://v2/local/t1>",
      ">>```",
      "> > <t3-thread://v2/local/t1>",
    ];
    expect(relabelThreadLinks(nested.join("\n"), local, () => "New")).toBe(
      [...nested.slice(0, 3), "> > [New](t3-thread://v2/local/t1)"].join("\n"),
    );
    const deepNested = "> > > > > ```\n> > > > > <t3-thread://v2/local/t1> ```";
    expect(relabelThreadLinks(deepNested, local, () => "New")).toBe(deepNested);
    const labels: Array<string | undefined> = [];
    const separated = "[Label\u2028> > example](t3-thread://v1/t1)";
    expect(replaceThreadLinks(separated, (_link, label) => void labels.push(label))).toBe(
      separated,
    );
    expect(labels).toEqual(["Label\u2028> > example"]);
    for (const escaped of ["\\``<t3-thread://v2/env-1/t1>`", "\\```<t3-thread://v2/env-1/t1>``"]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
    const indented = "    <t3-thread://v2/local/demo>\n\nSee <t3-thread://v2/local/prose>";
    expect(threadLinkRefs(indented, local)).toEqual([ref("local", "prose")]);
    expect(relabelThreadLinks(indented, local, () => "New")).toBe(
      "    <t3-thread://v2/local/demo>\n\nSee [New](t3-thread://v2/local/prose)",
    );
    expect(relabelThreadLinks("\t<t3-thread://v2/local/demo>", local, () => "New")).toBe(
      "\t<t3-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks(">     <t3-thread://v2/local/demo>", local, () => "New")).toBe(
      ">     <t3-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks("Intro\n    <t3-thread://v2/local/prose>", local, () => "New")).toBe(
      "Intro\n    [New](t3-thread://v2/local/prose)",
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
        "Note [x `a](b)` see <t3-thread://v2/local/t1> in `src/app.ts`",
        local,
        () => "New",
      ),
    ).toBe("Note [x `a](b)` see [New](t3-thread://v2/local/t1) in `src/app.ts`");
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
        "<t3-thread://v2/there/t1> [a](t3-thread://v1/t%3A2) `<t3-thread://v2/code/t3>`",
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
    expect(threadLinkRefs("<t3-thread://v2/local/t1> [a](t3-thread://v2/there/t2)", local)).toEqual(
      [ref("local", "t1"), ref("there", "t2")],
    );
  });

  it("keeps a title's backslashes and markup characters as written", () => {
    const title = String.raw`C:\*draft [x] snake\_case *em* C:\draft*notes*&copy;[x]`;
    const link = String.raw`[C:&#92;&#42;draft \[x\] snake\\\_case \*em\* C:&#92;draft&#42;notes&#42;&#38;copy;&#91;x&#93;](t3-thread://v2/there/t1)`;
    expect(formatThreadLink(ref("there", "t1"), title)).toBe(link);
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
    expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
    expect(relabelThreadLinks("<t3-thread://v2/there/t1>", local, () => title)).toBe(link);
    expect(relabelThreadLinks(link, local, () => title)).toBe(link);
  });

  it("keeps a title's pipes and dollar signs literal in a table cell with math on", () => {
    const title = "Audit | Fix $x + 1$ bug";
    const link = formatThreadLink(ref("there", "t1"), title);
    const table = parseMarkdownWithMath(`| Thread | Status |\n| --- | --- |\n| ${link} | done |`);
    expect(table.children[0]).toMatchObject({
      type: "table",
      children: [
        {},
        {
          children: [
            { children: [{ type: "link", children: [{ type: "text", value: title }] }] },
            { children: [{ type: "text", value: "done" }] },
          ],
        },
      ],
    });
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
  });

  it("keeps a link whose title ends a drive path with a backslash", () => {
    for (const title of ["C:\\draft\\", "C:\\", "C:\\*draft\\"]) {
      const link = relabelThreadLinks("<t3-thread://v2/there/t1>", local, () => title);
      expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
      expect(threadLinkLabelText(link.slice(1, link.lastIndexOf("](")))).toBe(title);
    }
  });

  it("escapes a written label once when it stands in for the title", () => {
    const written = String.raw`[\*draft\* \[Data\] back\\slash](t3-thread://v2/there/t1)`;
    expect(relabelThreadLinks(written, local, (_ref, label) => label)).toBe(written);
    expect(relabelThreadLinks(written, local, () => "")).toBe(written);
  });

  it("reads a written label as the text it shows when it stands in for the title", () => {
    const title = (_ref: ScopedThreadRef, label: string | undefined) => label;
    expect(
      relabelThreadLinks("[R&amp;D *notes* `v2`](t3-thread://v2/there/t1)", local, title),
    ).toBe("[R\\&D notes v2](t3-thread://v2/there/t1)");
    expect(relabelThreadLinks("[# Plan](t3-thread://v2/there/t1)", local, title)).toBe(
      "[# Plan](t3-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[first\\\nsecond](t3-thread://v2/there/t1)", local, title)).toBe(
      "[first second](t3-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[![Logo](logo.png)](t3-thread://v2/there/t1)", local, title)).toBe(
      "[Logo](t3-thread://v2/there/t1)",
    );
  });

  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<t3-thread://v2/env-1/thread:delegated-task:mcp%3A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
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
    expect(link).toBe("https://app.t3.codes/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E");
    expect(parseThreadLinkHref(link)).toEqual({ ...thread, hosted: true });
    expect(hostedThreadLink(thread, "https://preview.t3.codes/")).toMatch(
      /^https:\/\/preview\.t3\.codes\/threads\//,
    );

    const literal = ref("local", "task%3A1");
    const literalUrl = hostedThreadLink(literal);
    expect(literalUrl).toBe("https://app.t3.codes/threads/local/task%253A1");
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
    ).toBe("[Literal](t3-thread://v2/local/task%3A1)");
  });

  it("reads only a bare thread path on the hosted app", () => {
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1")).toEqual({
      ...ref("env-1", "thread-1"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env.1/task.foo")).toEqual({
      ...ref("env.1", "task.foo"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.t3.codes/threads/local/task.")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1?prompt=go")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1/extra")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1")).toBeNull();
    expect(parseThreadLinkHref("https://app.t3.codes/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("https://evil.test/threads/env-1/thread-1")).toBeNull();
  });

  it("titles hosted links in every Markdown form and writes them as v2 links", () => {
    const title = titlesIn({ there: { t1: "There" }, local: { "task.foo": "Dotted" } });
    expect(
      relabelThreadLinks(
        [
          "See https://app.t3.codes/threads/there/t1.",
          String.raw`See https://app.t3.codes/threads/there/t1\.`,
          "See https://app.t3.codes/threads/local/task.foo.",
          "Did you check https://app.t3.codes/threads/there/t1?",
          "(https://app.t3.codes/threads/there/t1?)",
          "https://app.t3.codes/threads/there/t1?.x",
          "[old](https://app.t3.codes/threads/there/t1)",
          "<https://app.t3.codes/threads/there/t1>",
          "`https://app.t3.codes/threads/there/t1`",
          "https://app.t3.codes/threads/there/t1?prompt=go",
          "https://app.t3.codes/threads/local/task.foo?prompt=go",
          "https://app.t3.codes/threads/local/task.foo/extra",
          "https://app.t3.codes/threads/local/mcp:launch:1234",
          "https://app.t3.codes/threads/there/t1+extra https://app.t3.codes/threads/there/t1&a=1",
          "https://app.t3.codes/threads/there/t1;v=2 https://app.t3.codes/threads/there/t1!v2",
          "[https://app.t3.codes/threads/there/t1] https://app.t3.codes/threads/there/t1。",
          'https://app.t3.codes/threads/there/t1&amp; https://app.t3.codes/threads/there/t1<a title="https://app.t3.codes/threads/there/t1">x</a>',
          "“https://app.t3.codes/threads/there/t1” https://app.t3.codes/threads/there/t1’s https://app.t3.codes/threads/there/t1… https://app.t3.codes/threads/there/t1🎉",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "See [There](t3-thread://v2/there/t1).",
        String.raw`See [There](t3-thread://v2/there/t1)\.`,
        "See [Dotted](t3-thread://v2/local/task.foo).",
        "Did you check [There](t3-thread://v2/there/t1)?",
        "([There](t3-thread://v2/there/t1)?)",
        "https://app.t3.codes/threads/there/t1?.x",
        "[There](t3-thread://v2/there/t1)",
        "[There](t3-thread://v2/there/t1)",
        "`https://app.t3.codes/threads/there/t1`",
        "https://app.t3.codes/threads/there/t1?prompt=go",
        "https://app.t3.codes/threads/local/task.foo?prompt=go",
        "https://app.t3.codes/threads/local/task.foo/extra",
        "https://app.t3.codes/threads/local/mcp:launch:1234",
        "https://app.t3.codes/threads/there/t1+extra https://app.t3.codes/threads/there/t1&a=1",
        "https://app.t3.codes/threads/there/t1;v=2 https://app.t3.codes/threads/there/t1!v2",
        "[[There](t3-thread://v2/there/t1)] [There](t3-thread://v2/there/t1)。",
        '[There](t3-thread://v2/there/t1)&amp; [There](t3-thread://v2/there/t1)<a title="https://app.t3.codes/threads/there/t1">x</a>',
        "“[There](t3-thread://v2/there/t1)” [There](t3-thread://v2/there/t1)’s [There](t3-thread://v2/there/t1)… [There](t3-thread://v2/there/t1)🎉",
      ].join("\n"),
    );
    expect(
      relabelThreadLinks("https://app.t3.codes/threads/there/t1", local, () => undefined),
    ).toBe("Thread on another machine");
    expect(threadLinkRefs("Open https://app.t3.codes/threads/there/t%3A1", local)).toEqual([
      ref("there", "t:1"),
    ]);
    expect(threadLinkRefs("https://app.t3.codes/threads/local/task.foo", local)).toEqual([
      ref("local", "task.foo"),
    ]);
    expect(threadLinkRefs("|a|\n|-|\n|https://app.t3.codes/threads/local/t1|", local)).toEqual([
      ref("local", "t1"),
    ]);
    expect(threadLinkRefs("https://app.t3.codes/threads/local/task.foo?prompt=go", local)).toEqual(
      [],
    );
  });

  it("resolves thread links after CJK, fullwidth, or Arabic punctuation following another URL", () => {
    const title = titlesIn({
      e1: {
        t1: "One",
        t2: "Two",
        t3: "Three",
        "task.foo": "Dotted",
        "thread:_review_:0": "Review",
      },
    });
    expect(
      relabelThreadLinks(
        [
          "请看https://app.t3.codes/threads/e1/t1、https://app.t3.codes/threads/e1/t2。",
          "请看https://example.com、https://app.t3.codes/threads/e1/t2。",
          "见https://example.com（https://app.t3.codes/threads/e1/t2）",
          "انظر https://example.com،https://app.t3.codes/threads/e1/t2؛https://app.t3.codes/threads/e1/t3؟",
          "请看https://example.com/a.b、https://app.t3.codes/threads/e1/task.foo、https://app.t3.codes/threads/e1/t2。",
          "See www.example.com/a.b、https://app.t3.codes/threads/e1/t2。",
          "请看**https://example.com**、https://app.t3.codes/threads/e1/t2。",
          "请看https://example.com、[old label](https://app.t3.codes/threads/e1/t2)。",
          "请看https://example.com、t3-thread://v2/e1/t2。",
          "请看https://example.com、t3-thread://v2/e1/thread:_review_:0。",
          "请看https://example.com、`https://app.t3.codes/threads/e1/t2`。",
          "请看https://example.com、`code with space` and https://app.t3.codes/threads/e1/t2 and `other`",
          '请看https://example.com、<a href="https://other.com">https://app.t3.codes/threads/e1/t2</a>',
          "请看https://example.com、<!-- https://app.t3.codes/threads/e1/t2 -->、https://app.t3.codes/threads/e1/t3",
          "请看https://example.com/?next=https://app.t3.codes/threads/e1/t1、https://app.t3.codes/threads/e1/t2。",
          "请看https://example.com/中文、https://app.t3.codes/threads/e1/t2。",
          "请看https://app.t3.codes/threads/e1/t1?prompt=go、https://app.t3.codes/threads/e1/t2。",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "请看[One](t3-thread://v2/e1/t1)、[Two](t3-thread://v2/e1/t2)。",
        "请看https://example.com、[Two](t3-thread://v2/e1/t2)。",
        "见https://example.com（[Two](t3-thread://v2/e1/t2)）",
        "انظر https://example.com،[Two](t3-thread://v2/e1/t2)؛[Three](t3-thread://v2/e1/t3)؟",
        "请看https://example.com/a.b、[Dotted](t3-thread://v2/e1/task.foo)、[Two](t3-thread://v2/e1/t2)。",
        "See www.example.com/a.b、[Two](t3-thread://v2/e1/t2)。",
        "请看**https://example.com**、[Two](t3-thread://v2/e1/t2)。",
        "请看https://example.com、[Two](t3-thread://v2/e1/t2)。",
        "请看https://example.com、[Two](t3-thread://v2/e1/t2)。",
        "请看https://example.com、[Review](t3-thread://v2/e1/thread:_review_:0)。",
        "请看https://example.com、`https://app.t3.codes/threads/e1/t2`。",
        "请看https://example.com、`code with space` and [Two](t3-thread://v2/e1/t2) and `other`",
        '请看https://example.com、<a href="https://other.com">https://app.t3.codes/threads/e1/t2</a>',
        "请看https://example.com、<!-- https://app.t3.codes/threads/e1/t2 -->、[Three](t3-thread://v2/e1/t3)",
        "请看https://example.com/?next=https://app.t3.codes/threads/e1/t1、[Two](t3-thread://v2/e1/t2)。",
        "请看https://example.com/中文、https://app.t3.codes/threads/e1/t2。",
        "请看https://app.t3.codes/threads/e1/t1?prompt=go、[Two](t3-thread://v2/e1/t2)。",
      ].join("\n"),
    );
    // Document-grammar path (definitions, math, tables) and BOM/CRLF keep the same boundary.
    const withDefinition =
      "\uFEFF> 请看https://example.com、https://app.t3.codes/threads/e1/t2。\r\n\r\n[ref]: https://example.org";
    expect(threadLinkRefs(withDefinition, local)).toEqual([ref("e1", "t2")]);
    expect(relabelThreadLinks(withDefinition, local, title)).toBe(
      "\uFEFF> 请看https://example.com、[Two](t3-thread://v2/e1/t2)。\r\n\r\n[ref]: https://example.org",
    );
    // Non-ASCII URLs stay unbroken across script punctuation in both remark and Words,
    // so a following thread URL stays inside that link rather than rewriting into broken Markdown.
    const afterNonAsciiUrl = "请看https://example.com/中文、https://app.t3.codes/threads/e1/t2。";
    expect(threadLinkRefs(afterNonAsciiUrl, local)).toEqual([]);
    const remarkAutolinks = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkEndAutolinksAtScriptPunctuation);
    expect(
      remarkAutolinks.runSync(remarkAutolinks.parse(afterNonAsciiUrl), afterNonAsciiUrl),
    ).toMatchObject({
      children: [
        {
          children: [
            { type: "text", value: "请看" },
            {
              type: "link",
              url: "https://example.com/中文、https://app.t3.codes/threads/e1/t2。",
            },
          ],
        },
      ],
    });
  });
});
