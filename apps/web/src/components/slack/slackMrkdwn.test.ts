import { describe, expect, it } from "vite-plus/test";

import { parseSlackMrkdwn } from "./slackMrkdwn";

describe("parseSlackMrkdwn", () => {
  it("keeps plain text as one text node", () => {
    expect(parseSlackMrkdwn("ship it")).toEqual([{ type: "text", text: "ship it" }]);
  });

  it("returns nothing for empty text", () => {
    expect(parseSlackMrkdwn("")).toEqual([]);
  });

  it("reads a labelled link and a bare link", () => {
    expect(
      parseSlackMrkdwn("see <https://example.slack.com/a|the doc> or <https://example.com>"),
    ).toEqual([
      { type: "text", text: "see " },
      { type: "link", url: "https://example.slack.com/a", label: "the doc" },
      { type: "text", text: " or " },
      { type: "link", url: "https://example.com", label: "https://example.com" },
    ]);
  });

  it("links mailto and http URLs", () => {
    expect(parseSlackMrkdwn("<mailto:ada@example.com|Ada> <http://example.com>")).toEqual([
      { type: "link", url: "mailto:ada@example.com", label: "Ada" },
      { type: "text", text: " " },
      { type: "link", url: "http://example.com", label: "http://example.com" },
    ]);
  });

  it("renders a javascript: URL as plain text, never a link", () => {
    expect(parseSlackMrkdwn("<javascript:alert(1)|click me>")).toEqual([
      { type: "text", text: "click me" },
    ]);
    expect(parseSlackMrkdwn("<javascript:alert(1)>")).toEqual([
      { type: "text", text: "javascript:alert(1)" },
    ]);
  });

  it("renders other non-http schemes as text", () => {
    expect(parseSlackMrkdwn("<ftp://example.com/file|file>")).toEqual([
      { type: "text", text: "file" },
    ]);
  });

  it("names user, channel and special mentions", () => {
    expect(parseSlackMrkdwn("<@U0000000001|ada> in <#C0000000001|deploys> <!here>")).toEqual([
      { type: "text", text: "@ada" },
      { type: "text", text: " in " },
      { type: "text", text: "#deploys" },
      { type: "text", text: " " },
      { type: "text", text: "@here" },
    ]);
  });

  it.each([
    ["a known user", "<@U0000000001>", "@Ada Park"],
    ["a label over the lookup", "<@U0000000001|ada>", "@ada"],
    ["an unknown user", "<@U0000000009>", "@U0000000009"],
    ["a known user inside emphasis", "*<@U0000000001>*", "@Ada Park"],
  ])("names %s in a mention", (_name, text, expected) => {
    const names = new Map([["U0000000001", "Ada Park"]]);
    const flat = (nodes: ReturnType<typeof parseSlackMrkdwn>): string =>
      nodes
        .map((node) =>
          node.type === "text" ? node.text : "children" in node ? flat(node.children) : "",
        )
        .join("");
    expect(flat(parseSlackMrkdwn(text, names))).toBe(expected);
  });

  it("reads inline code without formatting inside it", () => {
    expect(parseSlackMrkdwn("run `*not bold*` now")).toEqual([
      { type: "text", text: "run " },
      { type: "code", text: "*not bold*" },
      { type: "text", text: " now" },
    ]);
  });

  it("reads fenced code across lines and drops the fence's own newlines", () => {
    expect(parseSlackMrkdwn("before\n```\nconst a = 1;\n*b*\n```\nafter")).toEqual([
      { type: "text", text: "before" },
      { type: "break" },
      { type: "pre", text: "const a = 1;\n*b*" },
      { type: "break" },
      { type: "text", text: "after" },
    ]);
  });

  it("reads bold, italic and strike", () => {
    expect(parseSlackMrkdwn("*bold* _italic_ ~gone~")).toEqual([
      { type: "bold", children: [{ type: "text", text: "bold" }] },
      { type: "text", text: " " },
      { type: "italic", children: [{ type: "text", text: "italic" }] },
      { type: "text", text: " " },
      { type: "strike", children: [{ type: "text", text: "gone" }] },
    ]);
  });

  it("nests emphasis", () => {
    expect(parseSlackMrkdwn("*very _much_ so*")).toEqual([
      {
        type: "bold",
        children: [
          { type: "text", text: "very " },
          { type: "italic", children: [{ type: "text", text: "much" }] },
          { type: "text", text: " so" },
        ],
      },
    ]);
  });

  it("keeps unclosed markers literal", () => {
    expect(parseSlackMrkdwn("*half done and `open")).toEqual([
      { type: "text", text: "*half done and `open" },
    ]);
    expect(parseSlackMrkdwn("```never closed")).toEqual([
      { type: "text", text: "```never closed" },
    ]);
    expect(parseSlackMrkdwn("a <b")).toEqual([{ type: "text", text: "a <b" }]);
  });

  const run = (unit: string) => unit.repeat(5_000);
  it.each([
    ["stars", run("*a ")],
    ["underscores", run("_a ")],
    ["tildes", run("~a ")],
    ["all three", run("*a _a ~a ")],
  ])("keeps a long run of unclosed %s literal", (_name, text) => {
    expect(parseSlackMrkdwn(text)).toEqual([{ type: "text", text }]);
  });

  it("still reads emphasis around and inside a long unclosed run", () => {
    expect(parseSlackMrkdwn(`_it_ ${run("*a ")}~gone~`)).toEqual([
      { type: "italic", children: [{ type: "text", text: "it" }] },
      { type: "text", text: ` ${run("*a ")}` },
      { type: "strike", children: [{ type: "text", text: "gone" }] },
    ]);
    expect(parseSlackMrkdwn(`*b ${run("_x ")}end*`)).toEqual([
      { type: "bold", children: [{ type: "text", text: `b ${run("_x ")}end` }] },
    ]);
  });

  it("does not close emphasis across a line break", () => {
    expect(parseSlackMrkdwn("*one\ntwo*")).toEqual([
      { type: "text", text: "*one" },
      { type: "break" },
      { type: "text", text: "two*" },
    ]);
  });

  it("leaves markers inside words alone", () => {
    expect(parseSlackMrkdwn("snake_case_name and 2*3*4")).toEqual([
      { type: "text", text: "snake_case_name and 2*3*4" },
    ]);
  });

  it("decodes entities in text, code and link labels", () => {
    expect(
      parseSlackMrkdwn("a &lt;b&gt; &amp; `x &amp;&amp; y` <https://example.com|R&amp;D>"),
    ).toEqual([
      { type: "text", text: "a <b> & " },
      { type: "code", text: "x && y" },
      { type: "text", text: " " },
      { type: "link", url: "https://example.com", label: "R&D" },
    ]);
  });

  it("does not treat an encoded angle bracket as a link", () => {
    expect(parseSlackMrkdwn("&lt;https://example.com&gt;")).toEqual([
      { type: "text", text: "<https://example.com>" },
    ]);
  });

  it("turns newlines into breaks", () => {
    expect(parseSlackMrkdwn("one\ntwo")).toEqual([
      { type: "text", text: "one" },
      { type: "break" },
      { type: "text", text: "two" },
    ]);
  });
});
