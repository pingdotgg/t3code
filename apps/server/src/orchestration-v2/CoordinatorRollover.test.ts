import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type CoordinatorRollingSummary,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCoordinatorRolloverSeed,
  deduplicateMemoryCandidates,
  evaluateCoordinatorContextStatus,
  selectCheapestSummaryModel,
  type CoordinatorRolloverRecords,
} from "./CoordinatorRollover.ts";

const projectId = ProjectId.make("project-coord");
const threadId = ThreadId.make("thread-coord");
const sessionId = ProviderSessionId.make("psess-1");
const providerThreadId = ProviderThreadId.make("pthread-1");
const runId = RunId.make("run-1");
const msgId = MessageId.make("msg-1");
const t0 = DateTime.makeUnsafe("2026-12-13T10:00:00.000Z");

function makeRecords(overrides?: {
  readonly title?: string;
  readonly driver?: "antigravity" | "claudeAgent" | "codex";
  readonly instanceId?: string;
  readonly completedAt?: DateTime.Utc;
  readonly contextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly tokenUsage?: OrchestrationV2ProviderTurn["tokenUsage"];
  readonly turnTokenUsage?: OrchestrationV2ProviderTurn["turnTokenUsage"];
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
}): CoordinatorRolloverRecords {
  const driver = ProviderDriverKind.make(overrides?.driver ?? "antigravity");
  const instanceId = ProviderInstanceId.make(overrides?.instanceId ?? "antigravity-coordinator");
  const completedAt = overrides?.completedAt ?? t0;
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    providerThreadId,
    modelSelection: { instanceId, model: "gemini-2.5-pro" },
    userMessageId: msgId,
    rootNodeId: NodeId.make("node-root"),
    status: "completed",
    requestedAt: t0,
    startedAt: t0,
    completedAt,
    updatedAt: completedAt,
  } as unknown as OrchestrationV2Run;
  const providerThread = {
    id: providerThreadId,
    appThreadId: threadId,
    providerSessionId: sessionId,
    providerInstanceId: instanceId,
    driver,
    nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    contextUsage: overrides?.contextUsage ?? null,
    nativeMetadata: null,
    createdAt: t0,
    updatedAt: completedAt,
  } as unknown as OrchestrationV2ProviderThread;
  const providerTurn = {
    id: ProviderTurnId.make("pturn-1"),
    threadId,
    runId,
    runAttemptId: null,
    providerThreadId,
    driver,
    status: "completed",
    ...(overrides?.tokenUsage === undefined ? {} : { tokenUsage: overrides.tokenUsage }),
    ...(overrides?.turnTokenUsage === undefined
      ? {}
      : { turnTokenUsage: overrides.turnTokenUsage }),
    startedAt: t0,
    completedAt,
    updatedAt: completedAt,
  } as unknown as OrchestrationV2ProviderTurn;

  return {
    thread: {
      id: threadId,
      projectId,
      title: overrides?.title ?? "[Coordinator] Demo",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId, model: "gemini-2.5-pro" },
      providerInstanceId: instanceId,
      activeProviderThreadId: providerThreadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      archivedAt: null,
      deletedAt: null,
      createdAt: t0,
      updatedAt: completedAt,
    } as unknown as CoordinatorRolloverRecords["thread"],
    runs: [run],
    messages: [],
    providerThreads: [providerThread],
    providerTurns: [providerTurn],
    runtimeRequests: [],
    turnItems: [...(overrides?.turnItems ?? [])],
    contextTransfers: [],
    subagents: [...(overrides?.subagents ?? [])],
  };
}

describe("CoordinatorRollover", () => {
  it("keeps warm sessions intact and triggers cold_cache_threshold after provider TTL", () => {
    const records = makeRecords({
      driver: "antigravity",
      contextUsage: { usedTokens: 72_000, maxTokens: 200_000 },
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 70_000,
        outputTokens: 2_000,
        cachedInputTokens: 56_000,
      },
    });

    // 2 minutes later -> Antigravity 5m TTL is still warm -> no rollover
    const warm = evaluateCoordinatorContextStatus({
      records,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 2 * 60_000,
    });
    expect(warm.isCoordinator).toBe(true);
    expect(warm.cacheState).toBe("warm");
    expect(warm.cacheHitRatio).toBeCloseTo(0.8, 3);
    expect(warm.rolloverReason).toBeNull();

    // 6 minutes later -> cold cache + 72k >= 60k soft threshold -> cold_cache_threshold
    const cold = evaluateCoordinatorContextStatus({
      records,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 6 * 60_000,
    });
    expect(cold.cacheState).toBe("cold");
    expect(cold.rolloverReason).toBe("cold_cache_threshold");
  });

  it("uses protocol promptCacheExpiresAt for Claude and 15m TTL for Codex", () => {
    const claudeExpires = IsoDateTime.make("2026-12-13T11:00:00.000Z");
    const claudeRecords = makeRecords({
      driver: "claudeAgent",
      instanceId: "claude-coordinator",
      tokenUsage: {
        usedTokens: 85_000,
        maxTokens: 200_000,
        inputTokens: 80_000,
        cachedInputTokens: 60_000,
        outputTokens: 5_000,
        promptCacheTtlMs: 3_600_000,
        promptCacheExpiresAt: claudeExpires,
        updatedAt: "2026-12-13T10:00:00.000Z",
      },
    });
    const claudeStillWarm = evaluateCoordinatorContextStatus({
      records: claudeRecords,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 45 * 60_000,
    });
    expect(claudeStillWarm.cacheState).toBe("warm");
    expect(claudeStillWarm.rolloverReason).toBeNull();

    const claudeCold = evaluateCoordinatorContextStatus({
      records: claudeRecords,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 61 * 60_000,
    });
    expect(claudeCold.cacheState).toBe("cold");
    expect(claudeCold.rolloverReason).toBe("cold_cache_threshold");

    const codexRecords = makeRecords({
      driver: "codex",
      instanceId: "codex-coordinator",
      tokenUsage: {
        usedTokens: 65_000,
        maxTokens: 200_000,
        inputTokens: 64_000,
        cachedInputTokens: 50_000,
        outputTokens: 1_000,
        updatedAt: "2026-12-13T10:00:00.000Z",
      },
    });
    const codexAt10m = evaluateCoordinatorContextStatus({
      records: codexRecords,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 10 * 60_000,
    });
    expect(codexAt10m.cacheState).toBe("warm");
    expect(codexAt10m.rolloverReason).toBeNull();

    const codexAt16m = evaluateCoordinatorContextStatus({
      records: codexRecords,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 16 * 60_000,
    });
    expect(codexAt16m.cacheState).toBe("cold");
    expect(codexAt16m.rolloverReason).toBe("cold_cache_threshold");
  });

  it("triggers hard_limit even when cache is warm", () => {
    const records = makeRecords({
      driver: "antigravity",
      contextUsage: { usedTokens: 155_000, maxTokens: 200_000 },
    });
    const status = evaluateCoordinatorContextStatus({
      records,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 30_000,
    });
    expect(status.cacheState).toBe("warm");
    expect(status.rolloverReason).toBe("hard_limit");
  });

  it("blocks rollover for native background commands but allows app_owned delegate_task subagents", () => {
    const appOwnedSubagentItem = {
      id: TurnItemId.make("item-sub"),
      threadId,
      runId,
      nodeId: NodeId.make("node-sub"),
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "subagent",
      subagentId: NodeId.make("sub-1"),
      origin: "app_owned",
      status: "running",
      title: "Worker task",
      prompt: "Implement feature",
      progress: null,
      result: null,
      startedAt: t0,
      completedAt: null,
      updatedAt: t0,
    } as unknown as OrchestrationV2TurnItem;

    const withDelegatedWorker = makeRecords({
      driver: "antigravity",
      contextUsage: { usedTokens: 80_000, maxTokens: 200_000 },
      turnItems: [appOwnedSubagentItem],
    });
    const delegatedStatus = evaluateCoordinatorContextStatus({
      records: withDelegatedWorker,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 10 * 60_000,
    });
    expect(delegatedStatus.blockedByBackgroundWork).toBe(false);
    expect(delegatedStatus.rolloverReason).toBe("cold_cache_threshold");

    const nativeBackgroundCommand = {
      id: TurnItemId.make("item-cmd"),
      threadId,
      runId,
      nodeId: NodeId.make("node-cmd"),
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      type: "command_execution",
      input: "npm run dev",
      output: null,
      status: "running",
      title: "npm run dev",
      startedAt: t0,
      completedAt: null,
      updatedAt: t0,
    } as unknown as OrchestrationV2TurnItem;

    const withNativeCmd = makeRecords({
      driver: "antigravity",
      contextUsage: { usedTokens: 80_000, maxTokens: 200_000 },
      turnItems: [nativeBackgroundCommand],
    });
    const nativeCmdStatus = evaluateCoordinatorContextStatus({
      records: withNativeCmd,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 10 * 60_000,
    });
    expect(nativeCmdStatus.blockedByBackgroundWork).toBe(true);
    expect(nativeCmdStatus.rolloverReason).toBeNull();
  });

  it("deduplicates Option A long-term memory candidates against active project memories", () => {
    const accepted = deduplicateMemoryCandidates(
      [
        {
          category: "decision",
          title: "Use SQLite for coordinator summaries",
          content: "Persist rolling summaries in SQLite so server restarts preserve them.",
        },
        {
          category: "convention",
          title: "Check changed files only!",
          content: "Run vp run check only on changed files on the 16G GCP devbox.",
        },
        {
          category: "context",
          title: "Short",
          content: "no",
        },
      ],
      [
        {
          status: "active",
          title: "Check changed files only",
          content: "Existing entry",
        },
      ],
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.title).toBe("Use SQLite for coordinator summaries");
  });

  it("builds a structured seed with rolling summary, kanban snapshot, recent turns, and recall hint", () => {
    const rollingSummary: CoordinatorRollingSummary = {
      threadId,
      projectId,
      summaryText: "Building rolling session support for Coordinator Hub.",
      openItems: ["Wire Web UI status pill"],
      keyDecisions: ["Keep project memories in createdAt ASC order"],
      userPreferences: ["Reply concisely in Chinese"],
      lastSummarizedRunOrdinal: NonNegativeInt.make(5),
      pendingManualRollover: false,
      source: "llm",
      summaryModelSelection: null,
      updatedAt: IsoDateTime.make("2026-12-13T10:05:00.000Z"),
    };
    const subagent = {
      id: NodeId.make("sub-1"),
      title: "Add t3_thread_read query",
      prompt: "Implement query",
      status: "running",
      childThreadId: ThreadId.make("thread-worker-1"),
      startedAt: t0,
      completedAt: null,
    } as unknown as OrchestrationV2Subagent;

    const seed = buildCoordinatorRolloverSeed({
      threadId,
      rollingSummary,
      subagents: [subagent],
      recentTurns: [
        { runOrdinal: 4, userText: "Confirm TTLs", assistantText: "Antigravity 5m, Codex 15m." },
        {
          runOrdinal: 5,
          userText: "Start implementation",
          assistantText: "Starting with contracts.",
        },
      ],
      recentTurnsToKeep: 4,
    });
    expect(seed).toContain("<coordinator_handoff>");
    expect(seed).toContain("Building rolling session support");
    expect(seed).toContain("[running] Add t3_thread_read query threadId=thread-worker-1");
    expect(seed).toContain("[Turn #5]");
    expect(seed).toContain(`t3_thread_read({ threadId: "${threadId}", query: "<keywords>" })`);
  });

  it("prefers lightweight cheap models when summaryModelSelection is auto", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      {
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", supportsTextGeneration: true },
          {
            slug: "gemini-2.5-flash-lite",
            name: "Gemini 2.5 Flash Lite",
            supportsTextGeneration: true,
          },
        ],
      } as unknown as ServerProvider,
    ];
    const picked = selectCheapestSummaryModel({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
          },
        },
      },
      providers,
      projectId,
      effectiveSettings: DEFAULT_SERVER_SETTINGS.coordinatorRollover,
    });
    expect(picked).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-2.5-flash-lite",
    });
  });
});
