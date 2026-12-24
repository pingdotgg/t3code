import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { composerMathRanges } from "@t3tools/shared/composerInlineTokens";
import { describe, expect, it } from "vite-plus/test";

import {
  selectionTouchesMentionBoundary,
  splitPromptIntoComposerSegments,
} from "@t3tools/client-runtime/composer-editor/mentions";
import { formatTerminalContextReference } from "./lib/terminalContext";
import { markdownMathRanges } from "./markdown/wordsHast";

const citation: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("remote/環境"),
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  text: 'Use @AGENTS.md, $review and "雪 ❄️" (carefully).',
  start: 4,
  end: 50,
  prefix: "前: ",
  suffix: " 後",
};

describe("splitPromptIntoComposerSegments", () => {
  it("splits mention tokens followed by whitespace into mention segments", () => {
    expect(splitPromptIntoComposerSegments("Inspect @AGENTS.md please")).toEqual([
      { type: "text", text: "Inspect " },
      { type: "mention", path: "AGENTS.md", source: "@AGENTS.md" },
      { type: "text", text: " please" },
    ]);
  });

  it("splits quoted mention tokens containing whitespace", () => {
    expect(splitPromptIntoComposerSegments('Inspect @"My File.md" please')).toEqual([
      { type: "text", text: "Inspect " },
      { type: "mention", path: "My File.md", source: '@"My File.md"' },
      { type: "text", text: " please" },
    ]);
  });

  it("splits generated markdown file links into mention segments", () => {
    expect(
      splitPromptIntoComposerSegments(
        "Inspect [package.json](path/to/package.json) before continuing",
      ),
    ).toEqual([
      { type: "text", text: "Inspect " },
      {
        type: "mention",
        path: "path/to/package.json",
        source: "[package.json](path/to/package.json)",
      },
      { type: "text", text: " before continuing" },
    ]);
  });

  it("collapses the entire saved key reference without turning the file into a link", () => {
    const file = "/home/me/.t3/userdata/secrets/files/0439a05833b753350439a05833b75335";
    const prompt = `Use ${pastedSecretReference("OPENROUTER_API_KEY", file)} and ${pastedSecretReference("EXAMPLE", "/etc/hosts")}`;
    const segments = splitPromptIntoComposerSegments(prompt);
    expect(segments.filter((segment) => segment.type !== "text")).toEqual([
      {
        type: "secret",
        name: "OPENROUTER_API_KEY",
        source: pastedSecretReference("OPENROUTER_API_KEY", file),
      },
    ]);
    expect(
      segments.map((segment) => (segment.type === "text" ? segment.text : segment.source)).join(""),
    ).toBe(prompt);
  });

  it("splits bare URLs of known services, leaving their punctuation and the rest as text", () => {
    const url = "https://github.com/pingdotgg/t3code/pull/1";
    expect(splitPromptIntoComposerSegments(`See ${url}, then https://example.com/a now`)).toEqual([
      { type: "text", text: "See " },
      { type: "link", source: url },
      { type: "text", text: ", then https://example.com/a now" },
    ]);
  });

  it.each([["\uff0c\u7136\u540e\u4fee\u590d \u767b\u5f55"], ["** now"], [") now"]])(
    "ends a URL before %j",
    (after) => {
      const url = "https://github.com/pingdotgg/t3code/pull/1";
      expect(splitPromptIntoComposerSegments(`See ${url}${after}`)).toEqual([
        { type: "text", text: "See " },
        { type: "link", source: url },
        { type: "text", text: after },
      ]);
    },
  );

  it.each([
    ["still being typed", "https://github.com/pingdotgg/t3code/pull/1"],
    ["in a Markdown link", "[fix](https://github.com/pingdotgg/t3code/pull/1) now"],
    ["in inline code", "`curl https://github.com/pingdotgg/t3code/pull/1 now`"],
    ["in a spaced Markdown link", "[fix]( https://github.com/pingdotgg/t3code/pull/1 ) now"],
    ["of a reference link", "See [fix].\n\n[fix]: https://github.com/pingdotgg/t3code/pull/1\n"],
    ["in a code block", "```\ncurl https://github.com/pingdotgg/t3code/pull/1 now\n```"],
    ["in a tilde code block", "~~~\ncurl https://github.com/pingdotgg/t3code/pull/1 now\n~~~"],
    ["in a code block being typed", "```\ncurl https://github.com/pingdotgg/t3code/pull/1 now"],
    ["running into words", "https://github.com/pingdotgg/t3code/pull/1\u2014exactly as drawn"],
  ])("keeps a known service's URL %s as text", (_name, prompt) => {
    expect(splitPromptIntoComposerSegments(prompt)).toEqual([{ type: "text", text: prompt }]);
  });

  it("does not turn normal web links into file mention segments", () => {
    expect(
      splitPromptIntoComposerSegments("Read [the docs](https://example.com/docs) first"),
    ).toEqual([{ type: "text", text: "Read [the docs](https://example.com/docs) first" }]);
  });

  it("parses citations alongside file mentions, skills, and context references", () => {
    const source = serializeAssistantCitation(citation);
    const reference = formatTerminalContextReference({
      id: "ctx-1",
      terminalLabel: "Terminal 1",
      lineStart: 3,
      lineEnd: 4,
    });

    expect(
      splitPromptIntoComposerSegments(`@AGENTS.md ${source}\n$review ${reference}${source}`),
    ).toEqual([
      { type: "mention", path: "AGENTS.md", source: "@AGENTS.md" },
      { type: "text", text: " " },
      { type: "citation", citation, source },
      { type: "text", text: "\n" },
      { type: "skill", name: "review", source: "$review" },
      { type: "text", text: " " },
      {
        type: "context-reference",
        kind: "terminal",
        contextId: "terminal_ctx-1",
        label: "Terminal 1 lines 3-4",
        source: reference,
      },
      { type: "citation", citation, source },
    ]);
  });

  it("splits skill tokens followed by whitespace into skill segments", () => {
    expect(splitPromptIntoComposerSegments("Use $review-follow-up please")).toEqual([
      { type: "text", text: "Use " },
      { type: "skill", name: "review-follow-up", source: "$review-follow-up" },
      { type: "text", text: " please" },
    ]);
  });

  it.each([
    ["Paid $20 for [a.md](a.md) ($$x$$) ok", ["$$x$$"], ["mention"]],
    ["Use $review on [a.md](a.md) and **$$x$$** now", ["$$x$$"], ["skill", "mention"]],
    ["Use $review on [a.md](a.md) and ($x$) now", ["$x$"], ["skill", "mention"]],
    ["$2 + ($$是$$x$$ and [a.md](a.md) ok", ["$2 + ($", "$是$", "$x$"], ["mention"]],
  ])("keeps wrapped math after an amount or skill: %s", (text, formulas, chips) => {
    expect(composerMathRanges(text, markdownMathRanges).map(({ source }) => source)).toEqual(
      formulas,
    );
    expect(
      splitPromptIntoComposerSegments(text)
        .map((segment) => segment.type)
        .filter((type) => type !== "text"),
    ).toEqual(chips);
  });
});

describe("selectionTouchesMentionBoundary", () => {
  it("returns true when selection includes the whitespace after a mention", () => {
    expect(
      selectionTouchesMentionBoundary(
        "hi @package.json there",
        "hi @package.json".length,
        "hi @package.json there".length,
      ),
    ).toBe(true);
  });

  it("returns false when selection starts after the mention boundary whitespace", () => {
    expect(
      selectionTouchesMentionBoundary(
        "hi @package.json there",
        "hi @package.json ".length,
        "hi @package.json there".length,
      ),
    ).toBe(false);
  });
});
