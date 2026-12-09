import { describe, expect, it } from "vite-plus/test";

import {
  ANTIGRAVITY_LONG_PROMPT_CACHE_TTL_MS,
  ANTIGRAVITY_PROMPT_CACHE_TTL_MS,
  antigravityPromptCacheTtlMs,
  idleCompactionFallbackTtlMs,
} from "./claudeCompaction.ts";

describe("antigravityPromptCacheTtlMs", () => {
  it.each(["neon", "Neon", "gemini-pro-agent", "gemini-3.1-pro-low", "orchestrator"])(
    "gives %s the 1 hour cache",
    (model) => {
      expect(antigravityPromptCacheTtlMs(model)).toBe(ANTIGRAVITY_LONG_PROMPT_CACHE_TTL_MS);
      expect(ANTIGRAVITY_LONG_PROMPT_CACHE_TTL_MS).toBe(60 * 60_000);
    },
  );

  it.each([
    "gemini-3.8-flash-high",
    "gemini-3.7-flash-low",
    "flash-lite",
    "worker",
    "improvement",
    "",
    null,
    undefined,
  ])("gives %s the 5 minute cache", (model) => {
    expect(antigravityPromptCacheTtlMs(model)).toBe(ANTIGRAVITY_PROMPT_CACHE_TTL_MS);
    expect(ANTIGRAVITY_PROMPT_CACHE_TTL_MS).toBe(5 * 60_000);
  });
});

describe("idleCompactionFallbackTtlMs", () => {
  it("follows the Antigravity model and ignores it for Claude", () => {
    expect(idleCompactionFallbackTtlMs("antigravity", "neon")).toBe(60 * 60_000);
    expect(idleCompactionFallbackTtlMs("antigravity")).toBe(5 * 60_000);
    expect(idleCompactionFallbackTtlMs("claudeAgent", "neon")).toBe(70 * 60_000);
  });
});
