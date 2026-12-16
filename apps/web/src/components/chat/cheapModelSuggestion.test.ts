import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { findCheapModelSuggestion, looksLikeSmallPrompt } from "./cheapModelSuggestion";

const claude = {
  instanceId: ProviderInstanceId.make("claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  models: [{ slug: "claude-haiku-5-5", name: "Haiku 5.5", isCustom: false }],
} as unknown as ServerProvider;

describe("cheap model suggestion", () => {
  it("flags short single-line or small-verb prompts only", () => {
    expect(looksLikeSmallPrompt("rename foo to bar")).toBe(true);
    expect(looksLikeSmallPrompt("")).toBe(false);
    expect(looksLikeSmallPrompt("a\nb")).toBe(false);
    expect(looksLikeSmallPrompt("where is x\nused")).toBe(true);
    expect(looksLikeSmallPrompt("x".repeat(200))).toBe(false);
  });

  it("suggests the provider's cheap model unless already selected", () => {
    const base = {
      prompt: "fix typo",
      hasAttachments: false,
      selectedInstanceId: claude.instanceId,
      providerStatuses: [claude],
    };
    expect(findCheapModelSuggestion({ ...base, selectedModel: "claude-opus-5-5" })).toEqual({
      instanceId: claude.instanceId,
      model: "claude-haiku-5-5",
      name: "Haiku 5.5",
    });
    expect(findCheapModelSuggestion({ ...base, selectedModel: "claude-haiku-5-5" })).toBeNull();
    expect(
      findCheapModelSuggestion({ ...base, selectedModel: "x", hasAttachments: true }),
    ).toBeNull();
  });
});
