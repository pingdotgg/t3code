import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import {
  selectionTouchesMentionBoundary,
  splitPromptIntoComposerSegments,
} from "./composer-editor-mentions";
import { formatTerminalContextReference } from "./lib/terminalContext";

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

  it("splits model mentions bounded by CJK punctuation or curly quotes without truncating custom slugs", () => {
    expect(
      splitPromptIntoComposerSegments(
        "对比（model:codex/gpt-5.4）、“model:claude/opus”和‘model:codex/gpt-5.4’〘model:codex/gpt-5.4〙〚model:claude/opus〛",
      ),
    ).toEqual([
      { type: "text", text: "对比（" },
      { type: "model", instanceId: "codex", model: "gpt-5.4", source: "model:codex/gpt-5.4" },
      { type: "text", text: "）、“" },
      { type: "model", instanceId: "claude", model: "opus", source: "model:claude/opus" },
      { type: "text", text: "”和‘" },
      { type: "model", instanceId: "codex", model: "gpt-5.4", source: "model:codex/gpt-5.4" },
      { type: "text", text: "’〘" },
      { type: "model", instanceId: "codex", model: "gpt-5.4", source: "model:codex/gpt-5.4" },
      { type: "text", text: "〙〚" },
      { type: "model", instanceId: "claude", model: "opus", source: "model:claude/opus" },
      { type: "text", text: "〛" },
    ]);
    const knownCustom = new Set(["codex/team", "codex/team：preview", "codex/beta’"]);
    const isKnownModel = (instanceId: string, model: string) =>
      knownCustom.has(`${instanceId}/${model}`);
    expect(
      splitPromptIntoComposerSegments(
        "model:codex/team＋preview （model:codex/foo（bar）） model:codex/beta’preview model:codex/team：preview model:codex/beta’ ",
        { isKnownModel },
      ),
    ).toEqual([
      {
        type: "model",
        instanceId: "codex",
        model: "team＋preview",
        source: "model:codex/team＋preview",
      },
      { type: "text", text: " （" },
      {
        type: "model",
        instanceId: "codex",
        model: "foo（bar）",
        source: "model:codex/foo（bar）",
      },
      { type: "text", text: "） " },
      {
        type: "model",
        instanceId: "codex",
        model: "beta’preview",
        source: "model:codex/beta’preview",
      },
      { type: "text", text: " " },
      {
        type: "model",
        instanceId: "codex",
        model: "team：preview",
        source: "model:codex/team：preview",
      },
      { type: "text", text: " " },
      {
        type: "model",
        instanceId: "codex",
        model: "beta’",
        source: "model:codex/beta’",
      },
      { type: "text", text: " " },
    ]);
    expect(splitPromptIntoComposerSegments("use model:codex/gpt-5.")).toEqual([
      { type: "text", text: "use model:codex/gpt-5." },
    ]);
    expect(splitPromptIntoComposerSegments("use model:codex/beta’", { isKnownModel })).toEqual([
      { type: "text", text: "use model:codex/beta’" },
    ]);
    expect(splitPromptIntoComposerSegments("use model:codex/team＋")).toEqual([
      { type: "text", text: "use model:codex/team＋" },
    ]);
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
