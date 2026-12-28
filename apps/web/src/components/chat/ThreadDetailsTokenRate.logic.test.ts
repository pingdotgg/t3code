import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveThreadTokenRate,
  estimateTextTokens,
  formatElapsedDuration,
  formatTokenRate,
  sumMergedIntervalsMs,
  tokenRateBarPercent,
  type TokenRateProjectionInput,
} from "./ThreadDetailsTokenRate.logic";

const threadId = ThreadId.make("thread-1");
const providerThreadId = ProviderThreadId.make("pt-1");
const nodeId = NodeId.make("node-1");

function at(seconds: number): DateTime.Utc {
  return DateTime.makeUnsafe(
    new Date(Date.UTC(2026, 11, 28, 12, 0, 0) + seconds * 1000).toISOString(),
  );
}

function makeTurn(
  overrides: Omit<Partial<OrchestrationV2ProviderTurn>, "id"> & {
    readonly id: string;
    readonly ordinal: number;
  },
): OrchestrationV2ProviderTurn {
  return {
    providerThreadId,
    nodeId,
    runAttemptId: null,
    nativeTurnRef: null,
    status: "completed",
    startedAt: at(0),
    completedAt: at(5),
    ...overrides,
    id: ProviderTurnId.make(overrides.id),
  };
}

function makeAssistantItem(input: {
  readonly id: string;
  readonly turnId: string;
  readonly text: string;
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
  readonly streaming?: boolean;
}): OrchestrationV2ThreadProjection["turnItems"][number] {
  return {
    type: "assistant_message",
    id: TurnItemId.make(input.id),
    threadId,
    runId: null,
    nodeId,
    providerThreadId,
    providerTurnId: ProviderTurnId.make(input.turnId),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: input.streaming ? "running" : "completed",
    title: null,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    updatedAt: input.updatedAt,
    messageId: MessageId.make(`msg-${input.id}`),
    text: input.text,
    streaming: input.streaming ?? false,
  };
}

function makeCommandItem(input: {
  readonly id: string;
  readonly turnId: string;
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
}): OrchestrationV2ThreadProjection["turnItems"][number] {
  return {
    type: "command_execution",
    id: TurnItemId.make(input.id),
    threadId,
    runId: null,
    nodeId,
    providerThreadId,
    providerTurnId: ProviderTurnId.make(input.turnId),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    updatedAt: input.completedAt,
    input: "pnpm test",
    output: "ok",
    exitCode: 0,
  };
}

function makeProjection(overrides: Partial<TokenRateProjectionInput>): TokenRateProjectionInput {
  return {
    thread: {
      activeProviderThreadId: providerThreadId,
    } as TokenRateProjectionInput["thread"],
    providerTurns: [],
    runs: [],
    attempts: [],
    turnItems: [],
    ...overrides,
  };
}

describe("ThreadDetailsTokenRate.logic", () => {
  it("estimates mixed ASCII and CJK tokens without undercounting Chinese text", () => {
    expect(estimateTextTokens("hello world!")).toBeCloseTo(3, 1);
    expect(estimateTextTokens("侧边栏显示速率")).toBeGreaterThan(5);
  });

  it("merges overlapping intervals before summing duration", () => {
    expect(
      sumMergedIntervalsMs([
        [0, 3000],
        [2000, 5000],
        [10000, 12000],
      ]),
    ).toBe(7000);
  });

  it("computes exact decode speed for a completed turn with visible streamed output", () => {
    const text = "a".repeat(960); // ~240 estimated tokens
    const reading = deriveThreadTokenRate(
      makeProjection({
        providerTurns: [
          makeTurn({
            id: "turn-1",
            ordinal: 1,
            startedAt: at(0),
            completedAt: at(5),
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 1000,
              outputTokens: 240,
              hasSubagents: false,
            },
          }),
        ],
        turnItems: [
          makeAssistantItem({
            id: "item-1",
            turnId: "turn-1",
            text,
            startedAt: at(1),
            completedAt: at(5),
            updatedAt: at(5),
          }),
        ],
      }),
    );

    expect(reading).toEqual({
      tokensPerSecond: 60,
      outputTokens: 240,
      reasoningTokens: null,
      durationMs: 4000,
      totalDurationMs: 5000,
      streaming: false,
      estimated: false,
    });
  });

  it("falls back to non-tool turn duration when hidden reasoning dominates output tokens", () => {
    const reading = deriveThreadTokenRate(
      makeProjection({
        providerTurns: [
          makeTurn({
            id: "turn-1",
            ordinal: 1,
            startedAt: at(0),
            completedAt: at(10),
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 1000,
              outputTokens: 1000,
              reasoningTokens: 900,
              hasSubagents: false,
            },
          }),
        ],
        turnItems: [
          makeAssistantItem({
            id: "item-1",
            turnId: "turn-1",
            text: "a".repeat(200), // ~50 visible tokens, << 1000 reported
            startedAt: at(9),
            completedAt: at(10),
            updatedAt: at(10),
          }),
        ],
      }),
    );

    expect(reading).toEqual({
      tokensPerSecond: 100,
      outputTokens: 1000,
      reasoningTokens: 900,
      durationMs: 10_000,
      totalDurationMs: null,
      streaming: false,
      estimated: false,
    });
  });

  it("excludes long tool execution intervals when calculating agentic turn speed", () => {
    const reading = deriveThreadTokenRate(
      makeProjection({
        providerTurns: [
          makeTurn({
            id: "turn-1",
            ordinal: 1,
            startedAt: at(0),
            completedAt: at(25),
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 2000,
              outputTokens: 500,
              hasSubagents: false,
            },
          }),
        ],
        turnItems: [
          makeAssistantItem({
            id: "item-1",
            turnId: "turn-1",
            text: "a".repeat(800),
            startedAt: at(0),
            completedAt: at(2.5),
            updatedAt: at(2.5),
          }),
          makeCommandItem({
            id: "cmd-1",
            turnId: "turn-1",
            startedAt: at(2.5),
            completedAt: at(22.5),
          }),
          makeAssistantItem({
            id: "item-2",
            turnId: "turn-1",
            text: "a".repeat(1200),
            startedAt: at(22.5),
            completedAt: at(25),
            updatedAt: at(25),
          }),
        ],
      }),
    );

    expect(reading).toEqual({
      tokensPerSecond: 100,
      outputTokens: 500,
      reasoningTokens: null,
      durationMs: 5000,
      totalDurationMs: 25_000,
      streaming: false,
      estimated: false,
    });
  });

  it("estimates live streaming speed from streamed text and skips rolled-back or local-command turns", () => {
    const rolledBackRunId = RunId.make("run-rolled-back");
    const rolledBackAttemptId = RunAttemptId.make("attempt-rolled-back");
    const reading = deriveThreadTokenRate(
      makeProjection({
        runs: [
          {
            id: rolledBackRunId,
            status: "rolled_back",
          } as TokenRateProjectionInput["runs"][number],
        ],
        attempts: [
          {
            id: rolledBackAttemptId,
            runId: rolledBackRunId,
          } as TokenRateProjectionInput["attempts"][number],
        ],
        providerTurns: [
          makeTurn({
            id: "turn-live",
            ordinal: 1,
            status: "running",
            startedAt: at(0),
            completedAt: null,
          }),
          makeTurn({
            id: "turn-local",
            ordinal: 2,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 0,
              outputTokens: 10,
              hasSubagents: false,
              localCommand: true,
            },
          }),
          makeTurn({
            id: "turn-rolled-back",
            ordinal: 3,
            runAttemptId: rolledBackAttemptId,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 100,
              outputTokens: 999,
              hasSubagents: false,
            },
          }),
        ],
        turnItems: [
          makeAssistantItem({
            id: "item-live",
            turnId: "turn-live",
            text: "a".repeat(800), // 200 estimated tokens over 4s => 50 tok/s
            startedAt: at(1),
            completedAt: null,
            updatedAt: at(5),
            streaming: true,
          }),
        ],
      }),
    );

    expect(reading).toEqual({
      tokensPerSecond: 50,
      outputTokens: 200,
      reasoningTokens: null,
      durationMs: 4000,
      totalDurationMs: 5000,
      streaming: true,
      estimated: true,
    });
  });

  it("formats speed values, progress bar fill, and elapsed durations cleanly", () => {
    expect(formatTokenRate(64.24, false)).toBe("64.2 tok/s");
    expect(formatTokenRate(128.6, false)).toBe("129 tok/s");
    expect(formatTokenRate(42.3, true)).toBe("~42.3 tok/s");
    expect(tokenRateBarPercent(0)).toBe(0);
    expect(tokenRateBarPercent(75)).toBe(50);
    expect(tokenRateBarPercent(300)).toBe(100);
    expect(formatElapsedDuration(3200)).toBe("3.2s");
    expect(formatElapsedDuration(19_400)).toBe("19s");
    expect(formatElapsedDuration(72_000)).toBe("1m 12s");
  });
});
