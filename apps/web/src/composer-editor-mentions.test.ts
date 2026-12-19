import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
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

  it("splits model mentions followed by punctuation and whitespace, not unfinished references", () => {
    expect(
      splitPromptIntoComposerSegments(
        "Use model:codex/gpt-5.4, then ask (model:codex/gpt-6.1). Next",
      ),
    ).toEqual([
      { type: "text", text: "Use " },
      {
        type: "model",
        instanceId: "codex",
        model: "gpt-5.4",
        source: "model:codex/gpt-5.4",
      },
      { type: "text", text: ", then ask (" },
      {
        type: "model",
        instanceId: "codex",
        model: "gpt-6.1",
        source: "model:codex/gpt-6.1",
      },
      { type: "text", text: "). Next" },
    ]);
    expect(splitPromptIntoComposerSegments("Use model:codex/gpt-5.")).toEqual([
      { type: "text", text: "Use model:codex/gpt-5." },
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
