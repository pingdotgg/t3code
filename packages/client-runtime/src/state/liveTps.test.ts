import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  createLiveTpsTracker,
  estimateTextTokens,
  formatLiveTps,
  observeLiveTpsProjection,
  sampleLiveTps,
  selectActiveProcessingRunId,
  type LiveTpsProjectionSlice,
} from "./liveTps.ts";
import { v2Now, v2ThreadId } from "./orchestrationV2TestFixtures.ts";

const run1 = RunId.make("run-1");
const run2 = RunId.make("run-2");
const attempt1 = RunAttemptId.make("attempt-1");
const providerThread1 = ProviderThreadId.make("provider-thread-1");
const providerTurn1 = ProviderTurnId.make("provider-turn-1");

function makeRun(
  id: RunId,
  status: OrchestrationV2Run["status"],
  activeAttemptId: OrchestrationV2Run["activeAttemptId"] = null,
): Pick<OrchestrationV2Run, "id" | "status" | "activeAttemptId"> {
  return { id, status, activeAttemptId };
}

function makeAssistantItem(
  id: string,
  runId: RunId,
  text: string,
  options?: {
    readonly startedAtMs?: number;
    readonly updatedAtMs?: number;
    readonly streaming?: boolean;
  },
): OrchestrationV2TurnItem {
  const startedAt =
    options?.startedAtMs === undefined ? v2Now : DateTime.makeUnsafe(options.startedAtMs);
  const updatedAt =
    options?.updatedAtMs === undefined ? v2Now : DateTime.makeUnsafe(options.updatedAtMs);
  return {
    id: TurnItemId.make(id),
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: options?.streaming === false ? "completed" : "running",
    title: null,
    startedAt,
    completedAt: options?.streaming === false ? updatedAt : null,
    updatedAt,
    type: "assistant_message",
    messageId: MessageId.make(`msg-${id}`),
    text,
    streaming: options?.streaming ?? true,
  };
}

function makeReasoningItem(
  id: string,
  runId: RunId,
  text: string,
  options?: {
    readonly startedAtMs?: number;
    readonly updatedAtMs?: number;
    readonly streaming?: boolean;
  },
): OrchestrationV2TurnItem {
  const startedAt =
    options?.startedAtMs === undefined ? v2Now : DateTime.makeUnsafe(options.startedAtMs);
  const updatedAt =
    options?.updatedAtMs === undefined ? v2Now : DateTime.makeUnsafe(options.updatedAtMs);
  return {
    id: TurnItemId.make(id),
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: options?.streaming === false ? "completed" : "running",
    title: null,
    startedAt,
    completedAt: options?.streaming === false ? updatedAt : null,
    updatedAt,
    type: "reasoning",
    text,
    streaming: options?.streaming ?? true,
  };
}

function makeCommandItem(
  id: string,
  runId: RunId,
  status: OrchestrationV2TurnItem["status"],
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    status,
    title: null,
    startedAt: v2Now,
    completedAt: status === "completed" ? v2Now : null,
    updatedAt: v2Now,
    type: "command_execution",
    input: "ls",
  };
}

function makeAttempt(): Pick<OrchestrationV2RunAttempt, "id" | "runId" | "providerTurnId"> {
  return {
    id: attempt1,
    runId: run1,
    providerTurnId: providerTurn1,
  };
}

function makeProviderTurn(
  outputTokens: number,
  useTurnTokenUsage = false,
): Pick<OrchestrationV2ProviderTurn, "id" | "runAttemptId" | "tokenUsage" | "turnTokenUsage"> {
  return {
    id: providerTurn1,
    runAttemptId: attempt1,
    ...(useTurnTokenUsage
      ? {
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 100,
            outputTokens,
          },
        }
      : {
          tokenUsage: {
            usedTokens: 100 + outputTokens,
            outputTokens,
            updatedAt: DateTime.formatIso(v2Now),
          },
        }),
  };
}

function makeSlice(partial: Partial<LiveTpsProjectionSlice> = {}): LiveTpsProjectionSlice {
  return {
    runs: [makeRun(run1, "running", attempt1)],
    attempts: [],
    providerTurns: [],
    turnItems: [],
    ...partial,
  };
}

describe("estimateTextTokens", () => {
  it("estimates empty, ASCII, CJK, and mixed code accurately", () => {
    expect(estimateTextTokens("")).toBe(0);
    // 20 ASCII chars -> 5 tokens
    expect(estimateTextTokens("12345678901234567890")).toBe(5);
    // 4 CJK chars -> 4 tokens
    expect(estimateTextTokens("你好世界")).toBe(4);
    // Mixed 4 CJK (4) + 8 ASCII (2) -> 6 tokens
    expect(estimateTextTokens("你好世界abcd1234")).toBe(6);
    // Avoid unused import warnings while keeping shared contract references explicit
    expect(NodeId.make("n")).toBe("n");
    expect(ProviderInstanceId.make("codex")).toBe("codex");
    expect(providerThread1).toBe("provider-thread-1");
  });
});

describe("selectActiveProcessingRunId", () => {
  it("returns the newest active run and ignores waiting or terminal runs", () => {
    expect(selectActiveProcessingRunId([])).toBeNull();
    expect(selectActiveProcessingRunId([makeRun(run1, "completed")])).toBeNull();
    expect(selectActiveProcessingRunId([makeRun(run1, "waiting")])).toBeNull();
    expect(selectActiveProcessingRunId([makeRun(run1, "preparing")])).toBe(run1);
    expect(selectActiveProcessingRunId([makeRun(run1, "starting")])).toBe(run1);
    expect(
      selectActiveProcessingRunId([makeRun(run1, "completed"), makeRun(run2, "running")]),
    ).toBe(run2);
    expect(selectActiveProcessingRunId([makeRun(run1, "running"), makeRun(run2, "waiting")])).toBe(
      run1,
    );
  });
});

describe("live TPS tracker", () => {
  it("tracks steady streaming without startup spikes across warm-up and steady state", () => {
    let tracker = createLiveTpsTracker(run1, 0);
    // Initial empty observation at t = 0
    tracker = observeLiveTpsProjection(tracker, makeSlice(), 0);
    let sampled = sampleLiveTps(tracker, 0);
    expect(sampled.snapshot).toEqual({
      tps: null,
      isStreaming: false,
      totalTokens: 0,
      source: "estimated",
    });

    // Anchor chunk at t = 100ms (20 ASCII chars = 5 tokens)
    let text = "a".repeat(20);
    tracker = observeLiveTpsProjection(
      sampled.tracker,
      makeSlice({ turnItems: [makeAssistantItem("i1", run1, text)] }),
      100,
    );
    sampled = sampleLiveTps(tracker, 200);
    // Too early (< 250ms since anchor) to show unstable 1-chunk spike
    expect(sampled.snapshot.tps).toBeNull();

    // Stream 50 tok/s (20 ASCII chars = 5 tokens every 100ms) up to t = 3100ms
    tracker = sampled.tracker;
    for (let t = 200; t <= 3100; t += 100) {
      text += "a".repeat(20);
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({ turnItems: [makeAssistantItem("i1", run1, text)] }),
        t,
      );
      if (t % 250 === 0 || t === 600 || t === 3100) {
        sampled = sampleLiveTps(tracker, t);
        tracker = sampled.tracker;
      }
    }

    const warmCheck = sampleLiveTps(tracker, 3100);
    expect(warmCheck.snapshot.isStreaming).toBe(true);
    expect(warmCheck.snapshot.source).toBe("estimated");
    expect(warmCheck.snapshot.tps).not.toBeNull();
    expect(warmCheck.snapshot.tps!).toBeGreaterThan(45);
    expect(warmCheck.snapshot.tps!).toBeLessThan(55);
  });

  it("seeds baseline when mounted mid-run so pre-existing text does not spike TPS", () => {
    let tracker = createLiveTpsTracker(run1, 1_000);
    const initialText = "x".repeat(2_000); // 500 pre-existing tokens
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ turnItems: [makeAssistantItem("i1", run1, initialText)] }),
      1_000,
    );
    const initialSample = sampleLiveTps(tracker, 1_250);
    expect(initialSample.snapshot).toEqual({
      tps: null,
      isStreaming: false,
      totalTokens: 500,
      source: "estimated",
    });

    // Subsequent chunks stream at 40 tok/s (16 chars = 4 tokens per 100ms)
    tracker = initialSample.tracker;
    let text = initialText;
    for (let t = 1_300; t <= 2_300; t += 100) {
      text += "x".repeat(16);
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({ turnItems: [makeAssistantItem("i1", run1, text)] }),
        t,
      );
      if (t % 250 === 0) {
        const res = sampleLiveTps(tracker, t);
        tracker = res.tracker;
      }
    }
    const finalSample = sampleLiveTps(tracker, 2_300);
    expect(finalSample.snapshot.tps!).toBeGreaterThan(35);
    expect(finalSample.snapshot.tps!).toBeLessThan(48);
  });

  it("decays smoothly toward zero during tool-call pauses and recovers when streaming resumes", () => {
    let tracker = createLiveTpsTracker(run1, 0);
    tracker = observeLiveTpsProjection(tracker, makeSlice(), 0);
    let text = "a".repeat(20);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ turnItems: [makeReasoningItem("r1", run1, text)] }),
      100,
    );
    for (let t = 200; t <= 1_000; t += 100) {
      text += "a".repeat(20);
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({ turnItems: [makeReasoningItem("r1", run1, text)] }),
        t,
      );
    }
    let res = sampleLiveTps(tracker, 1_000);
    tracker = res.tracker;
    expect(res.snapshot.tps!).toBeGreaterThan(40);
    expect(res.snapshot.isStreaming).toBe(true);

    // Pause for > 2.5s rolling window + multiple decay ticks -> decays to 0
    for (let t = 3_750; t <= 6_000; t += 250) {
      res = sampleLiveTps(tracker, t);
      tracker = res.tracker;
    }
    expect(res.snapshot.isStreaming).toBe(false);
    expect(res.snapshot.tps).toBe(0);

    // Resume streaming at 60 tok/s across 100ms chunks with 250ms UI ticks
    let nextTick = 6_250;
    for (let t = 6_100; t <= 7_000; t += 100) {
      while (nextTick <= t) {
        res = sampleLiveTps(tracker, nextTick);
        tracker = res.tracker;
        nextTick += 250;
      }
      text += "a".repeat(24); // 60 tok/s
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({ turnItems: [makeReasoningItem("r1", run1, text)] }),
        t,
      );
    }
    res = sampleLiveTps(tracker, 7_000);
    expect(res.snapshot.isStreaming).toBe(true);
    expect(res.snapshot.tps!).toBeGreaterThan(45);
  });

  it("uses provider-reported outputTokens without double counting streamed text", () => {
    let tracker = createLiveTpsTracker(run1, 0);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ attempts: [makeAttempt()], providerTurns: [makeProviderTurn(0)] }),
      0,
    );
    // Anchor on step report (40 hidden output tokens after 1s)
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ attempts: [makeAttempt()], providerTurns: [makeProviderTurn(40)] }),
      1_000,
    );
    const singleReport = sampleLiveTps(tracker, 1_500);
    expect(singleReport.snapshot.source).toBe("reported");
    expect(singleReport.snapshot.tps).toBeCloseTo(40, 1);

    // Streamed text of 40 tokens + matching turnTokenUsage 42 tokens should use max (42), not sum (82)
    const afterTextAndUsage = observeLiveTpsProjection(
      singleReport.tracker,
      makeSlice({
        attempts: [makeAttempt()],
        providerTurns: [makeProviderTurn(42, true)],
        turnItems: [makeAssistantItem("a1", run1, "z".repeat(160))],
      }),
      1_750,
    );
    const afterSample = sampleLiveTps(afterTextAndUsage, 2_000);
    expect(afterSample.snapshot.totalTokens).toBe(42);
    expect(afterSample.snapshot.source).toBe("reported");
  });

  it("measures server-buffered paragraph and code-fence flushes accurately via item timestamps", () => {
    const baseMs = 1_700_000_000_000;
    let tracker = createLiveTpsTracker(run1, baseMs);
    tracker = observeLiveTpsProjection(tracker, makeSlice(), baseMs);

    // 10s of TTFT + tool execution pass before assistant starts streaming at baseMs + 10_000.
    // Paragraph 1 (80 tokens = 320 ASCII chars) flushes at +11_000 (1.0s generation -> 80 tok/s).
    const para1 = "a".repeat(320);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({
        turnItems: [
          makeAssistantItem("a1", run1, para1, {
            startedAtMs: baseMs + 10_000,
            updatedAtMs: baseMs + 11_000,
            streaming: true,
          }),
        ],
      }),
      baseMs + 11_020,
    );
    let sampled = sampleLiveTps(tracker, baseMs + 11_250);
    tracker = sampled.tracker;
    expect(sampled.snapshot.isStreaming).toBe(true);
    expect(sampled.snapshot.tps).toBeCloseTo(80, 1);

    // While a 3.0s code fence (240 tokens = 960 ASCII chars) is buffered on the server,
    // intermediate UI ticks within the hold window must NOT drag TPS down.
    sampled = sampleLiveTps(tracker, baseMs + 12_500);
    tracker = sampled.tracker;
    expect(sampled.snapshot.isStreaming).toBe(true);
    expect(sampled.snapshot.tps).toBeCloseTo(80, 1);

    // Code fence flushes at +14_000 (3.0s after Paragraph 1 -> 240 / 3.0 = 80 tok/s).
    const withFence = para1 + "b".repeat(960);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({
        turnItems: [
          makeAssistantItem("a1", run1, withFence, {
            startedAtMs: baseMs + 10_000,
            updatedAtMs: baseMs + 14_000,
            streaming: true,
          }),
        ],
      }),
      baseMs + 14_020,
    );
    sampled = sampleLiveTps(tracker, baseMs + 14_250);
    expect(sampled.snapshot.isStreaming).toBe(true);
    expect(sampled.snapshot.tps).toBeCloseTo(80, 1);
  });

  it("does not depress TPS on UI ticks between coarse streaming chunks", () => {
    let tracker = createLiveTpsTracker(run1, 0);
    tracker = observeLiveTpsProjection(tracker, makeSlice(), 0);

    // Stream 60 tok/s delivered in 400ms chunks (24 tokens = 96 ASCII chars per chunk)
    let text = "a".repeat(96);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ turnItems: [makeAssistantItem("i1", run1, text)] }),
      100,
    );

    for (let t = 500; t <= 2_500; t += 400) {
      text += "a".repeat(96);
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({ turnItems: [makeAssistantItem("i1", run1, text)] }),
        t,
      );
      // Sample mid-gap (250ms after chunk arrival, before next chunk)
      const midGap = sampleLiveTps(tracker, t + 250);
      tracker = midGap.tracker;
      expect(midGap.snapshot.isStreaming).toBe(true);
      expect(midGap.snapshot.tps).toBeCloseTo(60, 1);
    }
  });

  it("keeps measuring streamed text TPS when earlier reported outputTokens exceed visible text", () => {
    let tracker = createLiveTpsTracker(run1, 0);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ attempts: [makeAttempt()], providerTurns: [makeProviderTurn(0)] }),
      0,
    );

    // Step 1 reports 500 hidden reasoning/tool output tokens
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ attempts: [makeAttempt()], providerTurns: [makeProviderTurn(500)] }),
      2_000,
    );

    // Step 2 streams 80 tokens of visible reply at 80 tok/s (still far below 500 reported tokens)
    let text = "a".repeat(32); // 8 tokens anchor
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({
        attempts: [makeAttempt()],
        providerTurns: [makeProviderTurn(500)],
        turnItems: [makeAssistantItem("a1", run1, text)],
      }),
      3_000,
    );
    for (let t = 3_100; t <= 4_000; t += 100) {
      text += "a".repeat(32); // 8 tokens per 100ms = 80 tok/s
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({
          attempts: [makeAttempt()],
          providerTurns: [makeProviderTurn(500)],
          turnItems: [makeAssistantItem("a1", run1, text)],
        }),
        t,
      );
      if (t % 250 === 0 || t === 4_000) {
        const res = sampleLiveTps(tracker, t);
        tracker = res.tracker;
      }
    }

    const res = sampleLiveTps(tracker, 4_000);
    expect(res.snapshot.isStreaming).toBe(true);
    expect(res.snapshot.tps!).toBeGreaterThan(70);
    expect(res.snapshot.tps!).toBeLessThan(90);
    expect(res.snapshot.totalTokens).toBe(500);
  });

  it("re-anchors after a short tool-call pause and ignores dropped earlier items", () => {
    let tracker = createLiveTpsTracker(run1, 0);
    tracker = observeLiveTpsProjection(tracker, makeSlice(), 0);

    // Stream reasoning at 50 tok/s
    let reasoning = "r".repeat(20);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ turnItems: [makeReasoningItem("r1", run1, reasoning)] }),
      100,
    );
    for (let t = 200; t <= 1_000; t += 100) {
      reasoning += "r".repeat(20);
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({ turnItems: [makeReasoningItem("r1", run1, reasoning)] }),
        t,
      );
    }
    let res = sampleLiveTps(tracker, 1_000);
    tracker = res.tracker;
    expect(res.snapshot.tps).toBeCloseTo(50, 1);

    // Tool call runs for 1.5s (< 2.5s window), and reasoning item r1 is replaced/dropped
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ turnItems: [makeCommandItem("cmd1", run1, "running")] }),
      1_200,
    );
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({ turnItems: [makeCommandItem("cmd1", run1, "completed")] }),
      2_400,
    );

    // Assistant streams at 80 tok/s starting at t = 2_500 (1.5s after last text delta)
    let reply = "a".repeat(32);
    tracker = observeLiveTpsProjection(
      tracker,
      makeSlice({
        turnItems: [
          makeCommandItem("cmd1", run1, "completed"),
          makeAssistantItem("a1", run1, reply),
        ],
      }),
      2_500,
    );
    for (let t = 2_600; t <= 3_500; t += 100) {
      reply += "a".repeat(32); // 80 tok/s
      tracker = observeLiveTpsProjection(
        tracker,
        makeSlice({
          turnItems: [
            makeCommandItem("cmd1", run1, "completed"),
            makeAssistantItem("a1", run1, reply),
          ],
        }),
        t,
      );
      if (t % 250 === 0 || t === 3_500) {
        res = sampleLiveTps(tracker, t);
        tracker = res.tracker;
      }
    }
    res = sampleLiveTps(tracker, 3_500);
    expect(res.snapshot.isStreaming).toBe(true);
    expect(res.snapshot.tps!).toBeGreaterThan(70);
    expect(res.snapshot.tps!).toBeLessThan(90);
  });
});

describe("formatLiveTps", () => {
  it("formats null, fractional, and high-rate values stably", () => {
    expect(formatLiveTps(null)).toBe("--");
    expect(formatLiveTps(-3)).toBe("0.0");
    expect(formatLiveTps(0)).toBe("0.0");
    expect(formatLiveTps(42.36)).toBe("42.4");
    expect(formatLiveTps(99.94)).toBe("99.9");
    expect(formatLiveTps(100)).toBe("100");
    expect(formatLiveTps(245.7)).toBe("246");
  });
});
