import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import { describe, expect, it } from "vite-plus/test";

import { reconcileCursorLocalRuns } from "./localSdkUsage.ts";

const MINUTE_MS = 60 * 1000;

const record = (input: {
  readonly timestampMs: number;
  readonly outputTokens: number;
  readonly sessionId: string;
}): UsageRecord => ({
  provider: "cursor",
  timestampMs: input.timestampMs,
  model: "grok-4.7",
  rateModel: "grok-4.7",
  sessionId: input.sessionId,
  totals: {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: input.outputTokens,
    reasoningTokens: 0,
  },
  reportedCostUsd: null,
  speed: "standard",
  dedupeKey: null,
});

describe("reconcileCursorLocalRuns", () => {
  it("offsets a delegated run nested inside its parent by its own remote events", () => {
    const parent = {
      startedAtMs: 0,
      record: record({ timestampMs: 10 * MINUTE_MS, outputTokens: 100, sessionId: "parent" }),
    };
    const child = {
      startedAtMs: 4 * MINUTE_MS,
      record: record({ timestampMs: 6 * MINUTE_MS, outputTokens: 40, sessionId: "child" }),
    };
    const remote = [
      record({ timestampMs: 1 * MINUTE_MS, outputTokens: 30, sessionId: "conversation-parent" }),
      record({ timestampMs: 5 * MINUTE_MS, outputTokens: 40, sessionId: "conversation-child" }),
      record({ timestampMs: 9 * MINUTE_MS, outputTokens: 70, sessionId: "conversation-parent" }),
    ];

    const [file] = reconcileCursorLocalRuns(
      [{ path: "index.db", runs: [parent, child] }],
      remote,
      0,
    );

    expect(file?.records).toEqual([]);
  });
});
