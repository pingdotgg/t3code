import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { hasDismissedResumeCompaction } from "@t3tools/client-runtime/state/context-window";
import { contextWindowSegments, hasAvailableCompactionProvider } from "./compaction.logic";

describe("contextWindowSegments", () => {
  const usage = {
    usedTokens: 1_000,
    inputTokens: 800,
    cachedInputTokens: 600,
    outputTokens: 200,
    reasoningOutputTokens: 150,
  };
  const breakdown = (input: Parameters<typeof contextWindowSegments>[0]) =>
    contextWindowSegments(input).map(({ label, tokens }) => [label, tokens]);

  it("counts cache and reasoning once within their parent totals", () => {
    expect(breakdown(usage)).toEqual([
      ["Cached input", 600],
      ["New input", 200],
      ["Output", 50],
      ["Reasoning", 150],
    ]);
  });

  it("shows one segment when only used context is reported, including after compaction", () => {
    expect(
      breakdown({
        usedTokens: 1_000,
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        reasoningOutputTokens: null,
      }),
    ).toEqual([["Used context", 1_000]]);
    expect(
      breakdown({
        ...usage,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      }),
    ).toEqual([["Used context", 1_000]]);
  });

  it("keeps unclassified context instead of inflating reported categories", () => {
    expect(breakdown({ ...usage, usedTokens: 1_200 })).toEqual([
      ["Cached input", 600],
      ["New input", 200],
      ["Output", 50],
      ["Reasoning", 150],
      ["Other context", 200],
    ]);
  });

  it("caps subsets at their parent and total context", () => {
    expect(
      breakdown({ ...usage, usedTokens: 900, cachedInputTokens: 900, reasoningOutputTokens: 300 }),
    ).toEqual([
      ["Cached input", 800],
      ["Reasoning", 100],
    ]);
  });

  it("keeps carried categories and their message growth equal to the running total", () => {
    const segments = contextWindowSegments({
      ...usage,
      usedTokens: 1_250,
      breakdown: [
        { kind: "system_prompt", tokens: 300 },
        { kind: "messages", tokens: 950 },
      ],
    });
    expect(segments.map(({ label, tokens }) => [label, tokens])).toEqual([
      ["Messages", 950],
      ["System prompt", 300],
    ]);
    expect(segments.reduce((sum, segment) => sum + segment.tokens, 0)).toBe(1_250);
    expect(breakdown({ ...usage, breakdown: [] })).toEqual(breakdown(usage));
    expect(breakdown({ ...usage, breakdown: null })).toEqual(breakdown(usage));
  });
});

function claudeProvider(input: {
  instanceId: string;
  continuationGroupKey: string;
  enabled?: boolean;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    continuation: { groupKey: input.continuationGroupKey },
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-24T12:00:00.000Z",
    models: [],
    slashCommands: [{ name: "compact", description: "" }],
    skills: [],
  };
}

