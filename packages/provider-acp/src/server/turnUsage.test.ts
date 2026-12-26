import { assert, describe, it } from "@effect/vitest";

import { acpPerTurnPromptUsage, addAcpUsage } from "./turnUsage.ts";

describe("acpPerTurnPromptUsage", () => {
  it("maps a per-turn sample straight onto TurnTokenUsage", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2453,
          outputTokens: 4,
          totalTokens: 2457,
          cachedReadTokens: 512,
          cachedWriteTokens: 32,
          thoughtTokens: 3,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 2453,
        outputTokens: 4,
        cachedInputTokens: 512,
        cacheCreationTokens: 32,
        reasoningTokens: 3,
      },
    );
  });

  it("adds cached and thought tokens when the total shows the agent left them out", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2181,
          outputTokens: 23,
          totalTokens: 14323,
          cachedReadTokens: 12119,
          cachedWriteTokens: 0,
          thoughtTokens: 19,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 14300,
        outputTokens: 23,
        cachedInputTokens: 12119,
        cacheCreationTokens: 0,
        reasoningTokens: 19,
      },
    );
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 250,
          cachedReadTokens: 80,
          thoughtTokens: 50,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 180,
        outputTokens: 70,
        cachedInputTokens: 80,
        reasoningTokens: 50,
      },
    );
    const totalLeavesOutCache = { inputTokens: 100, cachedReadTokens: 900, outputTokens: 20 };
    assert.equal(
      acpPerTurnPromptUsage({ ...totalLeavesOutCache, totalTokens: 120 }, false, "completed")
        .inputTokens,
      1000,
    );
    const steered = addAcpUsage(
      { ...totalLeavesOutCache, totalTokens: 120 },
      { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 },
    );
    assert.equal(acpPerTurnPromptUsage(steered, false, "completed").inputTokens, 2000);
  });
});
