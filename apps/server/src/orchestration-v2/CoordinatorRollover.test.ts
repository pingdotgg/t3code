import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  decodeCloudEnv,
  EnvironmentId,
  EventId,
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
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectContextService from "../project/ProjectContextService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { makeManualActions } from "./ProjectManualActions.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import {
  buildCoordinatorRolloverSeed,
  deduplicateMemoryCandidates,
  evaluateCoordinatorContextStatus,
  isCoordinatorThread,
  isRollingSummaryInvalidatedByRollback,
  selectCheapestSummaryModel,
  shouldAutoRefreshRollingSummary,
  type CoordinatorRolloverRecords,
} from "./CoordinatorRollover.ts";
import * as CoordinatorRolloverService from "./CoordinatorRolloverService.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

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
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom | null;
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
      ...(overrides?.delegatedFrom === undefined ? {} : { delegatedFrom: overrides.delegatedFrom }),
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
      contextUsage: { usedTokens: 160_000, maxTokens: 400_000 },
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 150_000,
        outputTokens: 2_000,
        cachedInputTokens: 120_000,
      },
    });

    // 10 minutes later -> Antigravity 15m default TTL is still warm -> no rollover
    const warm = evaluateCoordinatorContextStatus({
      records,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 10 * 60_000,
    });
    expect(warm.isCoordinator).toBe(true);
    expect(warm.cacheState).toBe("warm");
    expect(warm.cacheHitRatio).toBeCloseTo(0.8, 3);
    expect(warm.rolloverReason).toBeNull();

    // 16 minutes later -> cold cache + 160k >= 150k soft threshold -> cold_cache_threshold
    const cold = evaluateCoordinatorContextStatus({
      records,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 16 * 60_000,
    });
    expect(cold.cacheState).toBe("cold");
    expect(cold.rolloverReason).toBe("cold_cache_threshold");
  });

  it("excludes remotely delegated workers even when they inherit a Coordinator title or provider", () => {
    const delegatedFrom: OrchestrationV2DelegatedFrom = {
      environmentId: EnvironmentId.make("env-coordinator-host"),
      threadId: ThreadId.make("thread-parent-coordinator"),
      title: "[Coordinator] Demo",
      projectId,
    };
    const remoteWorker = makeRecords({
      title: "[Coordinator] Demo",
      driver: "codex",
      instanceId: "codex-coordinator",
      delegatedFrom,
      contextUsage: { usedTokens: 350_000, maxTokens: 400_000 },
    });

    expect(isCoordinatorThread(remoteWorker.thread, "Codex Coordinator")).toBe(false);
    const status = evaluateCoordinatorContextStatus({
      records: remoteWorker,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 60 * 60_000,
    });
    expect(status.isCoordinator).toBe(false);
    expect(status.rolloverRecommended).toBe(false);
    expect(status.rolloverReason).toBeNull();

    // Runtime null delegatedFrom on non-delegated root threads remains eligible.
    const mcpRoot = makeRecords({
      title: "[Coordinator] Demo",
      delegatedFrom: null,
    });
    expect(isCoordinatorThread(mcpRoot.thread)).toBe(true);
  });

  it("gates background rolling summary refreshes until near threshold and batches subsequent updates", () => {
    const baseSettings = DEFAULT_SERVER_SETTINGS.coordinatorRollover;
    expect(
      shouldAutoRefreshRollingSummary({
        status: {
          isCoordinator: true,
          usedTokens: 40_000,
          rolloverRecommended: false,
          effectiveSettings: baseSettings,
        },
        existingSummary: null,
        newTurnCount: 1,
      }),
    ).toBe(false);

    expect(
      shouldAutoRefreshRollingSummary({
        status: {
          isCoordinator: true,
          usedTokens: 120_000,
          rolloverRecommended: false,
          effectiveSettings: baseSettings,
        },
        existingSummary: null,
        newTurnCount: 1,
      }),
    ).toBe(true);

    const existingSummary: CoordinatorRollingSummary = {
      threadId,
      projectId,
      summaryText: "Existing summary",
      openItems: [],
      keyDecisions: [],
      userPreferences: [],
      lastSummarizedRunOrdinal: NonNegativeInt.make(4),
      pendingManualRollover: false,
      source: "llm",
      summaryModelSelection: null,
      updatedAt: IsoDateTime.make("2026-12-13T10:05:00.000Z"),
    };
    expect(
      shouldAutoRefreshRollingSummary({
        status: {
          isCoordinator: true,
          usedTokens: 120_000,
          rolloverRecommended: false,
          effectiveSettings: baseSettings,
        },
        existingSummary,
        newTurnCount: 2,
      }),
    ).toBe(false);

    expect(
      shouldAutoRefreshRollingSummary({
        status: {
          isCoordinator: true,
          usedTokens: 120_000,
          rolloverRecommended: false,
          effectiveSettings: baseSettings,
        },
        existingSummary,
        newTurnCount: 3,
      }),
    ).toBe(true);
  });

  it("uses protocol promptCacheExpiresAt for Claude and 15m TTL for Codex", () => {
    const claudeExpires = IsoDateTime.make("2026-12-13T11:00:00.000Z");
    const claudeRecords = makeRecords({
      driver: "claudeAgent",
      instanceId: "claude-coordinator",
      tokenUsage: {
        usedTokens: 165_000,
        maxTokens: 400_000,
        inputTokens: 160_000,
        cachedInputTokens: 120_000,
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
        usedTokens: 165_000,
        maxTokens: 400_000,
        inputTokens: 164_000,
        cachedInputTokens: 130_000,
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
      contextUsage: { usedTokens: 160_000, maxTokens: 400_000 },
      turnItems: [appOwnedSubagentItem],
    });
    const delegatedStatus = evaluateCoordinatorContextStatus({
      records: withDelegatedWorker,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 20 * 60_000,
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
      contextUsage: { usedTokens: 160_000, maxTokens: 400_000 },
      turnItems: [nativeBackgroundCommand],
    });
    const nativeCmdStatus = evaluateCoordinatorContextStatus({
      records: withNativeCmd,
      settings: DEFAULT_SERVER_SETTINGS,
      rollingSummary: null,
      nowMs: DateTime.toEpochMillis(t0) + 20 * 60_000,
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

    const pickedSkippingHidden = selectCheapestSummaryModel({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
          },
        },
        providerModelPreferences: {
          [ProviderInstanceId.make("antigravity")]: {
            hiddenModels: ["gemini-2.5-flash-lite"],
            modelOrder: [],
          },
        },
      },
      providers,
      projectId,
      effectiveSettings: DEFAULT_SERVER_SETTINGS.coordinatorRollover,
    });
    expect(pickedSkippingHidden).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-2.5-pro",
    });

    const codexProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-6-luna", name: "GPT-6 Luna", supportsTextGeneration: true }],
    } as unknown as ServerProvider;
    const pickedNextProviderWhenAllHidden = selectCheapestSummaryModel({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: {},
          },
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: {},
          },
        },
        providerModelPreferences: {
          [ProviderInstanceId.make("codex")]: {
            hiddenModels: ["gpt-6-luna"],
            modelOrder: [],
          },
        },
      },
      providers: [codexProvider, ...providers],
      projectId,
      effectiveSettings: DEFAULT_SERVER_SETTINGS.coordinatorRollover,
    });
    expect(pickedNextProviderWhenAllHidden).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-2.5-flash-lite",
    });
  });

  it("persists rolling summaries, writes Option A memories, and arms/prepares/disarms rollover in SQLite", async () => {
    const turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        id: TurnItemId.make("item-u1"),
        threadId,
        runId,
        nodeId: NodeId.make("node-u1"),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: msgId,
        inputIntent: "turn_start",
        text: "Always keep project memory sorted chronologically.",
        attachments: [],
        status: "completed",
        title: null,
        startedAt: t0,
        completedAt: t0,
        updatedAt: t0,
      },
      {
        id: TurnItemId.make("item-a1"),
        threadId,
        runId,
        nodeId: NodeId.make("node-a1"),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "assistant_message",
        messageId: MessageId.make("msg-a1"),
        text: "Locked in: project memory renders in createdAt ASC order.",
        phase: "final_answer",
        streaming: false,
        status: "completed",
        title: null,
        startedAt: t0,
        completedAt: t0,
        updatedAt: t0,
      },
    ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>;

    const records = makeRecords({
      driver: "antigravity",
      contextUsage: { usedTokens: 70_000, maxTokens: 200_000 },
      turnItems,
    });

    const sqliteLayer = Layer.effectDiscard(runMigrations()).pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    const projectContextLayer = ProjectContextService.layer.pipe(
      Layer.provideMerge(sqliteLayer),
      Layer.provideMerge(NodeCrypto.layer),
    );
    const serviceLayer = CoordinatorRolloverService.layer.pipe(
      Layer.provideMerge(projectContextLayer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Orchestrator.OrchestratorV2, {} as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadRecords: () => Effect.succeed(records as never),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("antigravity")]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                config: {},
              },
            },
          }),
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed([
              {
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated" },
                models: [
                  {
                    slug: "gemini-2.5-flash-lite",
                    name: "Gemini 2.5 Flash Lite",
                    supportsTextGeneration: true,
                  },
                ],
              } as unknown as ServerProvider,
            ]),
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          Layer.succeed(TextGeneration.TextGeneration, {
            generateCoordinatorSummary: () =>
              Effect.succeed({
                summaryText: "Coordinator rolling session design confirmed.",
                openItems: ["Finish Hub status pill"],
                keyDecisions: ["Append-only project memory ordering"],
                userPreferences: ["Concise Chinese replies"],
                memoryCandidates: [
                  {
                    category: "decision",
                    title: "Append-only project memory ordering",
                    content:
                      "Sort active project memories by createdAt ASC for cache prefix stability.",
                  },
                ],
              }),
          } as unknown as TextGeneration.TextGeneration["Service"]),
        ),
      ),
    );

    await Effect.gen(function* () {
      const rollover = yield* CoordinatorRolloverService.CoordinatorRolloverService;
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const sql = yield* SqlClient.SqlClient;

      // 1. Arm manual rollover + refresh summary
      const armed = yield* rollover.triggerRollover({
        threadId,
        armed: true,
        refreshSummary: true,
      });
      expect(armed.summaryRefreshed).toBe(true);
      expect(armed.status.pendingManualRollover).toBe(true);
      expect(armed.status.hasRollingSummary).toBe(true);
      expect(armed.status.summarySource).toBe("llm");

      // Option A durable memory written to ProjectContextService
      const memories = yield* projectContext.listMemories({ projectId });
      expect(memories.map((m) => m.title)).toEqual(["Append-only project memory ordering"]);

      // 2. Disarm reverses cleanly
      const disarmed = yield* rollover.triggerRollover({ threadId, armed: false });
      expect(disarmed.status.pendingManualRollover).toBe(false);

      // 3. Re-arm and prepare dispatch rollover
      yield* rollover.triggerRollover({ threadId, armed: true, refreshSummary: false });
      const nextMessageId = MessageId.make("msg-next");
      const prepared = yield* rollover.prepareDispatchRollover({
        threadId,
        messageId: nextMessageId,
        text: "Proceed to verification",
        createdBy: "user",
      });
      expect(prepared?.freshContext).toBe(true);
      expect(prepared?.coordinatorRollover.reason).toBe("manual");
      expect(prepared?.coordinatorRollover.beforeTokenCount).toBe(70_000);

      // Seed persisted in SQLite and readable by ProviderTurnStartService helper
      const storedSeed = yield* CoordinatorRolloverService.readCoordinatorRolloverSeed(
        sql,
        nextMessageId,
      );
      expect(storedSeed).toContain("<coordinator_handoff>");
      expect(storedSeed).toContain("Coordinator rolling session design confirmed.");
      expect(storedSeed).toContain(
        `t3_thread_read({ threadId: "${threadId}", query: "<keywords>" })`,
      );

      // Pending manual rollover flag cleared after consumption
      const afterStatus = yield* rollover.getStatus(threadId);
      expect(afterStatus.pendingManualRollover).toBe(false);
    }).pipe(Effect.provide(serviceLayer), Effect.runPromise);
  });

  it("injects project context and rollover seed into provider startTurn across Coordinator rollover", async () => {
    const coordInstanceId = ProviderInstanceId.make("antigravity_anticoordinator");
    const coordDriver = ProviderDriverKind.make("antigravity");
    const coordThreadId = ThreadId.make("thread-coord-e2e");
    const coordProjectId = ProjectId.make("project-coord-e2e");
    const modelSelection = { instanceId: coordInstanceId, model: "gemini-4-neon" };
    const assistantReplies = [
      "桌面端构建工作流已就绪。",
      "需要我现在帮你把这次的新增内容提交并推送到 `origin/main`，立刻触发第一次云端出包吗？",
      "收到，马上委派提交并推送到 origin/main。",
    ];
    const startedTurns: Array<{
      readonly text: string;
      readonly inlineContextLength: number | undefined;
      readonly nativeThreadId: string | undefined;
    }> = [];
    let nativeThreadCounter = 0;
    let turnCounter = 0;

    const fakeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId: coordInstanceId,
      driver: coordDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: Effect.fn("CoordinatorRolloverTest.openSession")(function* (session) {
        const openedAt = yield* DateTime.now;
        const events = yield* Queue.unbounded<
          ProviderAdapter.ProviderAdapterEvent,
          ProviderAdapter.ProviderAdapterError | Cause.Done
        >();
        return {
          instanceId: coordInstanceId,
          driver: coordDriver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver: coordDriver,
            providerInstanceId: coordInstanceId,
            status: "ready",
            cwd: session.runtimePolicy.cwd ?? "/test",
            model: session.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: openedAt,
            updatedAt: openedAt,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          ensureThread: Effect.fn("CoordinatorRolloverTest.ensureThread")(function* (input) {
            const now = yield* DateTime.now;
            const existing = input.existingProviderThread;
            if (!input.forceNewNativeThread && existing?.nativeThreadRef != null) {
              return existing;
            }
            nativeThreadCounter += 1;
            return {
              id:
                existing?.id ??
                ProviderThreadId.make(`provider-thread:coord:${nativeThreadCounter}`),
              appThreadId: input.threadId,
              providerSessionId: input.providerSessionId ?? session.providerSessionId,
              providerInstanceId: coordInstanceId,
              driver: coordDriver,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: coordDriver,
                nativeId: `native-coord-${nativeThreadCounter}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: existing?.firstRunOrdinal ?? null,
              lastRunOrdinal: existing?.lastRunOrdinal ?? null,
              handoffIds: existing?.handoffIds ?? [],
              forkedFrom: existing?.forkedFrom ?? null,
              contextUsage: null,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            };
          }),
          startTurn: Effect.fn("CoordinatorRolloverTest.startTurn")(function* (turn) {
            const now = yield* DateTime.now;
            const index = turnCounter;
            turnCounter += 1;
            startedTurns.push({
              text: turn.message.text,
              inlineContextLength: turn.inlineContextLength,
              nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId ?? undefined,
            });
            const providerTurnId = ProviderTurnId.make(`pturn-coord-${turnCounter}`);
            const assistantMsgId = MessageId.make(`assistant-coord-${turnCounter}`);
            const assistantItemId = TurnItemId.make(`item-assistant-coord-${turnCounter}`);
            const replyText = assistantReplies[index] ?? "OK";
            const baseTurn: OrchestrationV2ProviderTurn = {
              id: providerTurnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: coordDriver,
                nativeId: `native-turn-${turnCounter}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt: now,
              completedAt: null,
            };
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver: coordDriver,
              providerTurn: baseTurn,
            });
            yield* Queue.offer(events, {
              type: "message.updated",
              driver: coordDriver,
              message: {
                id: assistantMsgId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                role: "assistant",
                text: replyText,
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            });
            yield* Queue.offer(events, {
              type: "turn_item.updated",
              driver: coordDriver,
              turnItem: {
                id: assistantItemId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: turnCounter * 100 + 1,
                type: "assistant_message",
                status: "completed",
                title: null,
                messageId: assistantMsgId,
                text: replyText,
                streaming: false,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver: coordDriver,
              providerTurn: {
                ...baseTurn,
                status: "completed",
                completedAt: now,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver: coordDriver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          applyModelSelection: () => Effect.void,
          applyThreadTitle: () => Effect.void,
          stopSubagent: () => Effect.void,
          unloadThread: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
    };

    const layerDatabase = SqlitePersistence.layerMemory;
    const runtimeLayer = Layer.mergeAll(
      layerDatabase,
      ProjectContextService.layer.pipe(
        Layer.provide(layerDatabase),
        Layer.provide(NodeCrypto.layer),
      ),
      ProviderReplayHarness.layerWithRegistry(
        { name: "coordinator-rollover-turn-start" },
        ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: true,
          settings: {
            providerInstances: {
              [coordInstanceId]: {
                driver: coordDriver,
                enabled: true,
                displayName: "AntiCoordinator",
              },
            },
          },
        },
      ),
    );

    await Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* projectContext.setInstructions({
        projectId: coordProjectId,
        instructions: "Always reply concisely in Chinese for Solidworks Mod.",
      });

      yield* threadManagement.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-coord-create"),
        threadId: coordThreadId,
        projectId: coordProjectId,
        title: "[Coordinator] Solidworks Mod",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const dispatchAndWaitForRunCompleted = Effect.fn(
        "CoordinatorRolloverTest.dispatchAndWaitForRunCompleted",
      )(function* (
        expectedRunOrdinal: number,
        command: Parameters<typeof threadManagement.dispatch>[0],
      ) {
        const done = yield* eventSink.stream({ afterSequence: 0 }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.threadId === coordThreadId &&
              stored.event.payload.ordinal === expectedRunOrdinal &&
              (stored.event.payload.status === "completed" ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* threadManagement.dispatch(command);
        const matched = yield* Fiber.join(done).pipe(Effect.timeoutOption("3 seconds"));
        if (matched._tag === "None") {
          const proj = yield* orchestrator.getThreadProjection(coordThreadId);
          throw new Error(
            `Timed out waiting for run ${expectedRunOrdinal}. startedTurns=${startedTurns.length} runs=${JSON.stringify(proj.runs)} turns=${JSON.stringify(proj.providerTurns)} items=${JSON.stringify(proj.turnItems)}`,
          );
        }
        const finalEvent = matched.value[0]?.event;
        if (finalEvent?.type === "run.updated" && finalEvent.payload.status !== "completed") {
          const proj = yield* orchestrator.getThreadProjection(coordThreadId);
          throw new Error(
            `Run ${expectedRunOrdinal} ended in ${finalEvent.payload.status}: ${JSON.stringify(proj.turnItems)}`,
          );
        }
      });

      const actions = makeManualActions(
        orchestrator,
        Effect.succeed(DEFAULT_SERVER_SETTINGS),
        (command) => dispatchAndWaitForRunCompleted(4, command),
      );
      const otherProject = ProjectId.make("project-no-coordinator");
      yield* actions.memory(otherProject, "Added", "Unrelated");
      expect(yield* actions.notify(otherProject, CommandId.make("no-target"))).toBe(false);
      const spec = decodeCloudEnv({
        projectSlug: "demo",
        displayName: "Demo",
        repositories: [{ url: "https://github.com/owner/repo" }],
        runtime: {
          baseImage: "debian",
          aptPackages: ["jq"],
          npmPackages: [],
          pythonPackages: [],
          envVarNames: ["EXAMPLE"],
          setupCommands: ["echo private-setup"],
        },
        persistence: { workspace: "named-volume" },
      });
      yield* actions.cloud({ projectId: coordProjectId, action: "save", expected: null, spec });
      yield* actions.instructions(coordProjectId);
      yield* actions.memory(coordProjectId, "Edited", "Release");
      yield* actions.library(coordProjectId, "Pinned", "Checklist");
      yield* actions.delegate(
        DEFAULT_SERVER_SETTINGS,
        {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [coordProjectId]: { defaultDelegateModelSelection: modelSelection },
          },
        },
        [coordProjectId],
      );
      yield* actions.delegate(DEFAULT_SERVER_SETTINGS, DEFAULT_SERVER_SETTINGS, [coordProjectId]);
      const silent = yield* orchestrator.getThreadProjection(coordThreadId);
      expect(silent.runs).toHaveLength(0);
      expect(startedTurns).toHaveLength(0);
      expect(
        silent.turnItems.flatMap((item) =>
          item.type === "system_notice" ? [item.manualAction] : [],
        ),
      ).toEqual(["cloud", "instructions", "memory", "library", "delegate"]);
      // Turn 1: fresh Coordinator thread receives <project_context> even with zero handoffs.
      yield* dispatchAndWaitForRunCompleted(1, {
        type: "message.dispatch",
        commandId: CommandId.make("cmd-coord-turn-1"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-coord-1"),
        text: "准备提交桌面端构建工作流",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      expect(startedTurns).toHaveLength(1);
      expect(startedTurns[0]?.text).toContain("<project_context>");
      expect(startedTurns[0]?.text).toContain("<project_manual_actions>");
      expect(startedTurns[0]?.text).toContain("Pinned reference · Checklist");
      expect(startedTurns[0]?.text).toContain("added repo owner/repo");
      expect(startedTurns[0]?.text).toContain("added apt jq");
      expect(startedTurns[0]?.text).toContain(modelSelection.model);
      expect(startedTurns[0]?.text).not.toContain("private-setup");
      expect(startedTurns[0]?.text).not.toContain("Unrelated");
      expect(startedTurns[0]?.text).toContain(
        "Always reply concisely in Chinese for Solidworks Mod.",
      );
      expect(startedTurns[0]?.text.endsWith("User message:\n准备提交桌面端构建工作流")).toBe(true);
      expect(startedTurns[0]?.inlineContextLength).toBe(
        startedTurns[0]!.text.length - "准备提交桌面端构建工作流".length,
      );

      // Turn 2: same session with unchanged project context sends raw user text without resending.
      yield* dispatchAndWaitForRunCompleted(2, {
        type: "message.dispatch",
        commandId: CommandId.make("cmd-coord-turn-2"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-coord-2"),
        text: "帮我检查一下提交清单",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      expect(startedTurns).toHaveLength(2);
      expect(startedTurns[1]?.text).toBe("帮我检查一下提交清单");
      expect(startedTurns[1]?.inlineContextLength).toBeUndefined();
      expect(startedTurns[1]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);

      // Arm manual rollover (simulating the pre-rollover rolling summary state).
      yield* sql`
        INSERT INTO coordinator_rolling_summaries (
          thread_id, project_id, summary_text, open_items_json, key_decisions_json,
          user_preferences_json, last_summarized_run_ordinal, pending_manual_rollover,
          source, summary_model_json, updated_at
        )
        VALUES (
          ${coordThreadId},
          ${coordProjectId},
          ${"Solidworks Mod Personal CAD Studio 云端构建已就绪，等待用户确认提交推送至 origin/main。"},
          ${JSON.stringify(["等待用户确认提交并推送到 origin/main"])},
          ${JSON.stringify(["使用 GitHub Actions 云端编译 Windows EXE"])},
          ${JSON.stringify(["默认中文简洁回复"])},
          ${2},
          ${1},
          ${"llm"},
          ${null},
          ${IsoDateTime.make("2026-12-15T14:07:38.000Z")}
        )
      `;

      // Turn 3: user replies "可以" -> prepareDispatchRollover sets freshContext: true & writes seed.
      yield* dispatchAndWaitForRunCompleted(3, {
        type: "message.dispatch",
        commandId: CommandId.make("cmd-coord-turn-3"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-coord-3"),
        text: "可以",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      const projection = yield* orchestrator.getThreadProjection(coordThreadId);
      const run3 = projection.runs.find((run) => run.ordinal === 3);
      expect(run3?.freshContext).toBe(true);

      expect(startedTurns).toHaveLength(3);
      const rolloverTurn = startedTurns[2]!;
      expect(rolloverTurn.nativeThreadId).not.toBe(startedTurns[1]?.nativeThreadId);
      expect(rolloverTurn.text).toContain("<project_context>");
      expect(rolloverTurn.text).toContain("<coordinator_handoff>");
      expect(rolloverTurn.text.indexOf("<project_context>")).toBeLessThan(
        rolloverTurn.text.indexOf("<coordinator_handoff>"),
      );
      expect(rolloverTurn.text).toContain(
        "Solidworks Mod Personal CAD Studio 云端构建已就绪，等待用户确认提交推送至 origin/main。",
      );
      expect(rolloverTurn.text).toContain(
        "需要我现在帮你把这次的新增内容提交并推送到 `origin/main`，立刻触发第一次云端出包吗？",
      );
      expect(rolloverTurn.text.endsWith("User message:\n可以")).toBe(true);
      expect(rolloverTurn.inlineContextLength).toBe(rolloverTurn.text.length - "可以".length);
      yield* actions.cloud({
        projectId: coordProjectId,
        action: "reconcile",
        expected: spec,
        spec: { ...spec, repositories: [{ url: "https://github.com/owner/api" }] },
      });
      expect(startedTurns).toHaveLength(3);
      expect(yield* actions.notify(coordProjectId, CommandId.make("cmd-coord-notify"))).toBe(true);
      expect(startedTurns).toHaveLength(4);
      expect(startedTurns[3]?.text).toContain("<project_manual_actions>");
      expect(startedTurns[3]?.text).toContain("added repo owner/api");
      expect(startedTurns[3]?.text).not.toContain("Pinned reference · Checklist");
      // P1-3: Turn 2 after rollover must NOT misfire a compaction re-anchor for the rollover's own compaction item.
      expect(startedTurns[3]?.text).not.toContain("<project_context_reanchor");

      // P1-3: An idle compaction (runId: null) on the rolled-over provider thread triggers L0-only re-anchor once.
      const rolledOverProviderThreadId = run3?.providerThreadId ?? null;
      expect(rolledOverProviderThreadId).not.toBeNull();
      const idleCompactAt = DateTime.add(yield* DateTime.now, { minutes: 1 });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt-idle-compaction-after-rollover"),
            type: "turn-item.updated",
            threadId: coordThreadId,
            driver: coordDriver,
            providerInstanceId: coordInstanceId,
            occurredAt: idleCompactAt,
            payload: {
              id: TurnItemId.make("item-idle-compaction-after-rollover"),
              threadId: coordThreadId,
              runId: null,
              nodeId: null,
              providerThreadId: rolledOverProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 99,
              status: "completed",
              title: "Idle compaction",
              startedAt: idleCompactAt,
              completedAt: idleCompactAt,
              updatedAt: idleCompactAt,
              type: "compaction",
              driver: coordDriver,
              summary: "Compacted while idle",
            },
          },
        ],
      });

      yield* dispatchAndWaitForRunCompleted(5, {
        type: "message.dispatch",
        commandId: CommandId.make("cmd-coord-after-idle-compact"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-coord-after-idle-compact"),
        text: "继续下一步",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      expect(startedTurns).toHaveLength(5);
      expect(startedTurns[4]?.text).toContain('<project_context_reanchor reason="compaction">');
      expect(startedTurns[4]?.text).not.toContain("<project_context_index>");

      yield* dispatchAndWaitForRunCompleted(6, {
        type: "message.dispatch",
        commandId: CommandId.make("cmd-coord-after-reanchor"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-coord-after-reanchor"),
        text: "再确认一下",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      expect(startedTurns).toHaveLength(6);
      expect(startedTurns[5]?.text).toBe("再确认一下");
    }).pipe(Effect.provide(runtimeLayer), Effect.runPromise);
  });

  it("defers rollover seed generation for queued freshContext turns until the active foreground turn completes", async () => {
    const coordInstanceId = ProviderInstanceId.make("antigravity_anticoordinator_queued");
    const coordDriver = ProviderDriverKind.make("antigravity");
    const coordThreadId = ThreadId.make("thread-coord-queued-rollover");
    const coordProjectId = ProjectId.make("project-coord-queued-rollover");
    const modelSelection = { instanceId: coordInstanceId, model: "gemini-4-neon" };
    const assistantReplies = [
      "已完成首轮环境巡检。",
      "远端节点 /var/cache 占用了 48GB，建议优先清理构建缓存。",
      "收到，马上基于 /var/cache 48GB 巡检结果执行清理。",
    ];
    const startedTurns: Array<{
      readonly text: string;
      readonly inlineContextLength: number | undefined;
      readonly nativeThreadId: string | undefined;
    }> = [];
    let nativeThreadCounter = 0;
    let turnCounter = 0;

    const turn2Started = Deferred.makeUnsafe<void>();
    const releaseTurn2 = Deferred.makeUnsafe<void>();

    const fakeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId: coordInstanceId,
      driver: coordDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: Effect.fn("CoordinatorRolloverQueuedTest.openSession")(function* (session) {
        const openedAt = yield* DateTime.now;
        const events = yield* Queue.unbounded<
          ProviderAdapter.ProviderAdapterEvent,
          ProviderAdapter.ProviderAdapterError | Cause.Done
        >();
        return {
          instanceId: coordInstanceId,
          driver: coordDriver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver: coordDriver,
            providerInstanceId: coordInstanceId,
            status: "ready",
            cwd: session.runtimePolicy.cwd ?? "/test",
            model: session.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: openedAt,
            updatedAt: openedAt,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          ensureThread: Effect.fn("CoordinatorRolloverQueuedTest.ensureThread")(function* (input) {
            const now = yield* DateTime.now;
            const existing = input.existingProviderThread;
            if (!input.forceNewNativeThread && existing?.nativeThreadRef != null) {
              return existing;
            }
            nativeThreadCounter += 1;
            return {
              id:
                existing?.id ??
                ProviderThreadId.make(`provider-thread:queued:${nativeThreadCounter}`),
              appThreadId: input.threadId,
              providerSessionId: input.providerSessionId ?? session.providerSessionId,
              providerInstanceId: coordInstanceId,
              driver: coordDriver,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: coordDriver,
                nativeId: `native-queued-${nativeThreadCounter}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: existing?.firstRunOrdinal ?? null,
              lastRunOrdinal: existing?.lastRunOrdinal ?? null,
              handoffIds: existing?.handoffIds ?? [],
              forkedFrom: existing?.forkedFrom ?? null,
              contextUsage: null,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            };
          }),
          startTurn: Effect.fn("CoordinatorRolloverQueuedTest.startTurn")(function* (turn) {
            const startedAt = yield* DateTime.now;
            const index = turnCounter;
            turnCounter += 1;
            startedTurns.push({
              text: turn.message.text,
              inlineContextLength: turn.inlineContextLength,
              nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId ?? undefined,
            });
            const providerTurnId = ProviderTurnId.make(`pturn-queued-${turnCounter}`);
            const assistantMsgId = MessageId.make(`assistant-queued-${turnCounter}`);
            const assistantItemId = TurnItemId.make(`item-assistant-queued-${turnCounter}`);
            const replyText = assistantReplies[index] ?? "OK";
            const baseTurn: OrchestrationV2ProviderTurn = {
              id: providerTurnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: coordDriver,
                nativeId: `native-queued-turn-${turnCounter}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            };
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver: coordDriver,
              providerTurn: baseTurn,
            });
            const finishTurn = Effect.gen(function* () {
              const completedAt = yield* DateTime.now;
              yield* Queue.offer(events, {
                type: "message.updated",
                driver: coordDriver,
                message: {
                  id: assistantMsgId,
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  role: "assistant",
                  text: replyText,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: completedAt,
                  updatedAt: completedAt,
                },
              });
              yield* Queue.offer(events, {
                type: "turn_item.updated",
                driver: coordDriver,
                turnItem: {
                  id: assistantItemId,
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turnCounter * 100 + 1,
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  messageId: assistantMsgId,
                  text: replyText,
                  streaming: false,
                  startedAt,
                  completedAt,
                  updatedAt: completedAt,
                },
              });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver: coordDriver,
                providerTurn: {
                  ...baseTurn,
                  status: "completed",
                  completedAt,
                },
              });
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver: coordDriver,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            });
            if (index === 1) {
              yield* Deferred.succeed(turn2Started, undefined);
              yield* Deferred.await(releaseTurn2).pipe(
                Effect.andThen(finishTurn),
                Effect.forkDetach,
              );
              return;
            }
            yield* finishTurn;
          }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          applyModelSelection: () => Effect.void,
          applyThreadTitle: () => Effect.void,
          stopSubagent: () => Effect.void,
          unloadThread: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
    };

    const layerDatabase = SqlitePersistence.layerMemory;
    const runtimeLayer = Layer.mergeAll(
      layerDatabase,
      ProjectContextService.layer.pipe(
        Layer.provide(layerDatabase),
        Layer.provide(NodeCrypto.layer),
      ),
      ProviderReplayHarness.layerWithRegistry(
        { name: "coordinator-rollover-queued-seed" },
        ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: true,
          settings: {
            providerInstances: {
              [coordInstanceId]: {
                driver: coordDriver,
                enabled: true,
                displayName: "AntiCoordinator",
              },
            },
          },
        },
      ),
    );

    await Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* projectContext.setInstructions({
        projectId: coordProjectId,
        instructions: "Track remote worker disk hygiene.",
      });

      yield* threadManagement.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-queued-create"),
        threadId: coordThreadId,
        projectId: coordProjectId,
        title: "[Coordinator] Remote Ops",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const waitForRunCompleted = (expectedRunOrdinal: number) =>
        eventSink.stream({ afterSequence: 0 }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.threadId === coordThreadId &&
              stored.event.payload.ordinal === expectedRunOrdinal &&
              (stored.event.payload.status === "completed" ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );

      const done1 = yield* waitForRunCompleted(1);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-queued-turn-1"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-queued-1"),
        text: "先做一轮环境巡检",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done1).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 1 timed out"),
        }),
      );

      // Start foreground Turn 2 and hold it in-flight.
      const done2 = yield* waitForRunCompleted(2);
      const done3 = yield* waitForRunCompleted(3);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-queued-turn-2"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-queued-2"),
        text: "检查远程工作节点的磁盘空间",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Deferred.await(turn2Started).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("turn 2 start timed out"),
        }),
      );

      // Arm manual rollover while Turn 2 is still running, then queue Turn 3.
      yield* sql`
        INSERT INTO coordinator_rolling_summaries (
          thread_id, project_id, summary_text, open_items_json, key_decisions_json,
          user_preferences_json, last_summarized_run_ordinal, pending_manual_rollover,
          source, summary_model_json, updated_at
        )
        VALUES (
          ${coordThreadId},
          ${coordProjectId},
          ${"已完成首轮环境巡检，等待磁盘空间检查结果。"},
          ${JSON.stringify(["检查远端节点磁盘"])},
          ${JSON.stringify([])},
          ${JSON.stringify([])},
          ${1},
          ${1},
          ${"deterministic"},
          ${null},
          ${IsoDateTime.make("2026-12-15T14:00:00.000Z")}
        )
      `;

      const msg3Id = MessageId.make("msg-queued-3");
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-queued-turn-3"),
        threadId: coordThreadId,
        messageId: msg3Id,
        text: "基于刚查到的结果继续清理",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });

      const midProjection = yield* orchestrator.getThreadProjection(coordThreadId);
      const queuedRun3 = midProjection.runs.find((run) => run.userMessageId === msg3Id);
      expect(queuedRun3?.status).toBe("queued");
      expect(queuedRun3?.freshContext).toBe(true);
      // Seed must not be prematurely materialized before Turn 2 finishes.
      expect(yield* CoordinatorRolloverService.readCoordinatorRolloverSeed(sql, msg3Id)).toBeNull();

      // Complete foreground Turn 2 -> queued rollover Turn 3 starts and materializes a fresh seed.
      yield* Deferred.succeed(releaseTurn2, undefined);
      yield* Fiber.join(done2).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 2 timed out"),
        }),
      );
      const run3Result = yield* Fiber.join(done3).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 3 timed out"),
        }),
      );
      const run3Event = run3Result[0]?.event;
      expect(run3Event?.type === "run.updated" ? run3Event.payload.status : null).toBe("completed");

      expect(startedTurns).toHaveLength(3);
      const rolloverTurn = startedTurns[2]!;
      expect(rolloverTurn.nativeThreadId).not.toBe(startedTurns[1]?.nativeThreadId);
      expect(rolloverTurn.text).toContain("<project_context>");
      expect(rolloverTurn.text).toContain("<coordinator_handoff>");
      expect(rolloverTurn.text.indexOf("<project_context>")).toBeLessThan(
        rolloverTurn.text.indexOf("<coordinator_handoff>"),
      );
      expect(rolloverTurn.text).toContain("检查远程工作节点的磁盘空间");
      expect(rolloverTurn.text).toContain(
        "远端节点 /var/cache 占用了 48GB，建议优先清理构建缓存。",
      );
      expect(rolloverTurn.text.endsWith("User message:\n基于刚查到的结果继续清理")).toBe(true);

      const persistedSeed = yield* CoordinatorRolloverService.readCoordinatorRolloverSeed(
        sql,
        msg3Id,
      );
      expect(persistedSeed).toContain("远端节点 /var/cache 占用了 48GB，建议优先清理构建缓存。");
    }).pipe(Effect.provide(runtimeLayer), Effect.runPromise);
  });

  it("delivers project instruction and memory updates made while the previous turn was still replying", async () => {
    const coordInstanceId = ProviderInstanceId.make("antigravity_anticoordinator_ctx");
    const coordDriver = ProviderDriverKind.make("antigravity");
    const coordThreadId = ThreadId.make("thread-coord-ctx-watermark");
    const coordProjectId = ProjectId.make("project-coord-ctx-watermark");
    const modelSelection = { instanceId: coordInstanceId, model: "gemini-4-neon" };
    const startedTurns: Array<{
      readonly text: string;
      readonly inlineContextLength: number | undefined;
      readonly nativeThreadId: string | undefined;
    }> = [];
    let nativeThreadCounter = 0;
    let turnCounter = 0;

    const turn1Started = Deferred.makeUnsafe<void>();
    const releaseTurn1 = Deferred.makeUnsafe<void>();
    const turn2Started = Deferred.makeUnsafe<void>();
    const releaseTurn2 = Deferred.makeUnsafe<void>();

    const fakeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId: coordInstanceId,
      driver: coordDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: Effect.fn("CoordinatorProjectContextWatermarkTest.openSession")(
        function* (session) {
          const openedAt = yield* DateTime.now;
          const events = yield* Queue.unbounded<
            ProviderAdapter.ProviderAdapterEvent,
            ProviderAdapter.ProviderAdapterError | Cause.Done
          >();
          return {
            instanceId: coordInstanceId,
            driver: coordDriver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
              driver: coordDriver,
              providerInstanceId: coordInstanceId,
              status: "ready",
              cwd: session.runtimePolicy.cwd ?? "/test",
              model: session.modelSelection.model,
              capabilities: CodexProviderCapabilities,
              createdAt: openedAt,
              updatedAt: openedAt,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            ensureThread: Effect.fn("CoordinatorProjectContextWatermarkTest.ensureThread")(
              function* (input) {
                const now = yield* DateTime.now;
                const existing = input.existingProviderThread;
                if (!input.forceNewNativeThread && existing?.nativeThreadRef != null) {
                  return existing;
                }
                nativeThreadCounter += 1;
                return {
                  id:
                    existing?.id ??
                    ProviderThreadId.make(`provider-thread:ctx:${nativeThreadCounter}`),
                  appThreadId: input.threadId,
                  providerSessionId: input.providerSessionId ?? session.providerSessionId,
                  providerInstanceId: coordInstanceId,
                  driver: coordDriver,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: coordDriver,
                    nativeId: `native-ctx-${nativeThreadCounter}`,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: existing?.firstRunOrdinal ?? null,
                  lastRunOrdinal: existing?.lastRunOrdinal ?? null,
                  handoffIds: existing?.handoffIds ?? [],
                  forkedFrom: existing?.forkedFrom ?? null,
                  contextUsage: null,
                  createdAt: existing?.createdAt ?? now,
                  updatedAt: now,
                };
              },
            ),
            startTurn: Effect.fn("CoordinatorProjectContextWatermarkTest.startTurn")(
              function* (turn) {
                const startedAt = yield* DateTime.now;
                const index = turnCounter;
                turnCounter += 1;
                startedTurns.push({
                  text: turn.message.text,
                  inlineContextLength: turn.inlineContextLength,
                  nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId ?? undefined,
                });
                const providerTurnId = ProviderTurnId.make(`pturn-ctx-${turnCounter}`);
                const assistantMsgId = MessageId.make(`assistant-ctx-${turnCounter}`);
                const assistantItemId = TurnItemId.make(`item-assistant-ctx-${turnCounter}`);
                const baseTurn: OrchestrationV2ProviderTurn = {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver: coordDriver,
                    nativeId: `native-ctx-turn-${turnCounter}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt,
                  completedAt: null,
                };
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver: coordDriver,
                  providerTurn: baseTurn,
                });
                const finishTurn = Effect.gen(function* () {
                  const completedAt = DateTime.add(yield* DateTime.now, { seconds: 5 });
                  yield* Queue.offer(events, {
                    type: "message.updated",
                    driver: coordDriver,
                    message: {
                      id: assistantMsgId,
                      threadId: turn.threadId,
                      runId: turn.runId,
                      nodeId: turn.rootNodeId,
                      role: "assistant",
                      text: `Reply #${index + 1}`,
                      attachments: [],
                      streaming: false,
                      createdBy: "agent",
                      creationSource: "provider",
                      createdAt: completedAt,
                      updatedAt: completedAt,
                    },
                  });
                  yield* Queue.offer(events, {
                    type: "turn_item.updated",
                    driver: coordDriver,
                    turnItem: {
                      id: assistantItemId,
                      threadId: turn.threadId,
                      runId: turn.runId,
                      nodeId: turn.rootNodeId,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: turnCounter * 100 + 1,
                      type: "assistant_message",
                      status: "completed",
                      title: null,
                      messageId: assistantMsgId,
                      text: `Reply #${index + 1}`,
                      streaming: false,
                      startedAt,
                      completedAt,
                      updatedAt: completedAt,
                    },
                  });
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver: coordDriver,
                    providerTurn: {
                      ...baseTurn,
                      status: "completed",
                      completedAt,
                    },
                  });
                  yield* Queue.offer(events, {
                    type: "turn.terminal",
                    driver: coordDriver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId,
                    runOrdinal: turn.runOrdinal,
                    status: "completed",
                    failure: null,
                    threadDisposition: "reusable",
                  });
                });
                if (index === 0) {
                  yield* Deferred.succeed(turn1Started, undefined);
                  yield* Deferred.await(releaseTurn1).pipe(
                    Effect.andThen(finishTurn),
                    Effect.forkDetach,
                  );
                  return;
                }
                if (index === 1) {
                  yield* Deferred.succeed(turn2Started, undefined);
                  yield* Deferred.await(releaseTurn2).pipe(
                    Effect.andThen(finishTurn),
                    Effect.forkDetach,
                  );
                  return;
                }
                yield* finishTurn;
              },
            ),
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            applyModelSelection: () => Effect.void,
            applyThreadTitle: () => Effect.void,
            stopSubagent: () => Effect.void,
            unloadThread: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: (input) =>
              Effect.succeed({
                providerThread: input.providerThread,
                messages: [],
                runtimeRequests: [],
              }),
            forkThread: () => Effect.die("unused"),
          };
        },
      ),
    };

    const layerDatabase = SqlitePersistence.layerMemory;
    const runtimeLayer = Layer.mergeAll(
      layerDatabase,
      ProjectContextService.layer.pipe(
        Layer.provide(layerDatabase),
        Layer.provide(NodeCrypto.layer),
      ),
      ProviderReplayHarness.layerWithRegistry(
        { name: "coordinator-project-context-watermark" },
        ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: true,
          settings: {
            providerInstances: {
              [coordInstanceId]: {
                driver: coordDriver,
                enabled: true,
                displayName: "AntiCoordinator",
              },
            },
          },
        },
      ),
    );

    await Effect.gen(function* () {
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* projectContext.setInstructions({
        projectId: coordProjectId,
        instructions: "Rule v1: reply concisely in Chinese.",
      });

      yield* threadManagement.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-ctx-create"),
        threadId: coordThreadId,
        projectId: coordProjectId,
        title: "[Coordinator] Context Watermark",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const waitForRunCompleted = (expectedRunOrdinal: number) =>
        eventSink.stream({ afterSequence: 0 }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.threadId === coordThreadId &&
              stored.event.payload.ordinal === expectedRunOrdinal &&
              (stored.event.payload.status === "completed" ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );

      // Turn 1 starts with Rule v1.
      const done1 = yield* waitForRunCompleted(1);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-1"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-1"),
        text: "第一轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Deferred.await(turn1Started).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("turn 1 start timed out"),
        }),
      );
      expect(startedTurns[0]?.text).toContain("Rule v1: reply concisely in Chinese.");

      // Modify project instructions while Turn 1 is still replying (before completedAt).
      yield* projectContext.setInstructions({
        projectId: coordProjectId,
        instructions: "Rule v2: run vp run check:changed before committing.",
      });
      yield* Deferred.succeed(releaseTurn1, undefined);
      yield* Fiber.join(done1).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 1 timed out"),
        }),
      );

      // Turn 2 must receive the updated instructions even though Turn 1 completedAt is later.
      const done2 = yield* waitForRunCompleted(2);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-2"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-2"),
        text: "第二轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Deferred.await(turn2Started).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("turn 2 start timed out"),
        }),
      );
      expect(startedTurns[1]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[1]?.text).toContain("<project_context_delta>");
      expect(startedTurns[1]?.text).toContain("<project_instructions>");
      expect(startedTurns[1]?.text).toContain(
        "Rule v2: run vp run check:changed before committing.",
      );

      // Add a project memory while Turn 2 is still replying (instructions unchanged).
      const addedMemory = yield* projectContext.upsertMemory({
        projectId: coordProjectId,
        category: "decision",
        title: "Build target",
        content: "Target Windows x64 Electron installer.",
        actor: { kind: "user" },
      });
      yield* Deferred.succeed(releaseTurn2, undefined);
      yield* Fiber.join(done2).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 2 timed out"),
        }),
      );

      // Turn 3 must incrementally deliver the new memory without repeating unchanged instructions.
      const done3 = yield* waitForRunCompleted(3);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-3"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-3"),
        text: "第三轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done3).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 3 timed out"),
        }),
      );
      expect(startedTurns[2]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[2]?.text).toContain("<project_context_delta>");
      expect(startedTurns[2]?.text).toContain("<project_context_index>");
      expect(startedTurns[2]?.text).toContain(`Build target (id=${addedMemory.id}, rev=1)`);
      expect(startedTurns[2]?.text).not.toContain("Target Windows x64 Electron installer.");
      expect(startedTurns[2]?.text).not.toContain("<project_instructions>");

      // Turn 4 with no further changes sends raw user text without repeating project context.
      const done4 = yield* waitForRunCompleted(4);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-4"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-4"),
        text: "第四轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done4).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 4 timed out"),
        }),
      );
      expect(startedTurns[3]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[3]?.text).toBe("第四轮任务");
      expect(startedTurns[3]?.inlineContextLength).toBeUndefined();

      // Clear instructions and archive the last active memory -> Turn 5 delivers removal notices.
      yield* projectContext.setInstructions({
        projectId: coordProjectId,
        instructions: "",
      });
      yield* projectContext.setMemoryStatus({
        projectId: coordProjectId,
        memoryId: addedMemory.id,
        status: "archived",
        actor: { kind: "user" },
      });
      const done5 = yield* waitForRunCompleted(5);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-5"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-5"),
        text: "第五轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done5).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 5 timed out"),
        }),
      );
      expect(startedTurns[4]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[4]?.text).toContain("<project_context_delta>");
      expect(startedTurns[4]?.text).toContain("Project instructions were cleared.");
      expect(startedTurns[4]?.text).toContain(
        "All active project memories were archived or cleared.",
      );

      // Turn 6 sends raw user text again without repeating the removal notices.
      const done6 = yield* waitForRunCompleted(6);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-6"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-6"),
        text: "第六轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done6).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 6 timed out"),
        }),
      );
      expect(startedTurns[5]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[5]?.text).toBe("第六轮任务");
      expect(startedTurns[5]?.inlineContextLength).toBeUndefined();

      // Deliver a new rule in Turn 7, roll Turn 7 back (retaining the same native thread ID),
      // and verify Turn 8 resends the reverted rule instead of treating Turn 7 as delivered.
      yield* projectContext.setInstructions({
        projectId: coordProjectId,
        instructions: "Rule v3: resend after rollback.",
      });
      const done7 = yield* waitForRunCompleted(7);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-7"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-7"),
        text: "第七轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done7).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 7 timed out"),
        }),
      );
      expect(startedTurns[6]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[6]?.text).toContain("Rule v3: resend after rollback.");

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const beforeRollback = yield* projections.getThreadRecords(coordThreadId, [
        "checkpoints",
        "checkpointScopes",
      ]);
      const targetCheckpoint = beforeRollback.checkpoints.find(
        (cp) => cp.appRunOrdinal === 6 && cp.status === "ready",
      );
      const targetScope = beforeRollback.checkpointScopes.find(
        (scope) => scope.id === targetCheckpoint?.scopeId,
      );
      expect(targetCheckpoint).toBeDefined();
      expect(targetScope).toBeDefined();
      const rolledBack7 = yield* eventSink.stream({ afterSequence: 0 }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.threadId === coordThreadId &&
            stored.event.payload.ordinal === 7 &&
            stored.event.payload.status === "rolled_back",
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* threadManagement.dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make("cmd-ctx-rollback-7"),
        threadId: coordThreadId,
        checkpointId: targetCheckpoint!.id,
        scopeId: targetScope!.id,
        restoreFiles: false,
      });
      yield* Fiber.join(rolledBack7).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("rollback 7 timed out"),
        }),
      );

      const done8 = yield* waitForRunCompleted(8);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-ctx-turn-8"),
        threadId: coordThreadId,
        messageId: MessageId.make("msg-ctx-8"),
        text: "第八轮任务",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done8).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("run 8 timed out"),
        }),
      );
      expect(startedTurns[7]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[7]?.text).toContain("<project_context_delta>");
      expect(startedTurns[7]?.text).toContain("Rule v3: resend after rollback.");
    }).pipe(Effect.provide(runtimeLayer), Effect.runPromise);
  });

  it("delivers initial pre-existing project context when an ordinary thread with completed turns is attached as Coordinator", async () => {
    const ordinaryInstanceId = ProviderInstanceId.make("codex");
    const ordinaryDriver = ProviderDriverKind.make("codex");
    const attachProjectId = ProjectId.make("project-attach-initial-ctx");
    const attachThreadId = ThreadId.make("thread-attach-initial-ctx");
    const modelSelection = { instanceId: ordinaryInstanceId, model: "gpt-5.4" };
    const startedTurns: Array<{
      readonly text: string;
      readonly inlineContextLength: number | undefined;
      readonly nativeThreadId: string | undefined;
    }> = [];
    let nativeThreadCounter = 0;
    let turnCounter = 0;

    const fakeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId: ordinaryInstanceId,
      driver: ordinaryDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: Effect.fn("AttachInitialProjectContextTest.openSession")(function* (session) {
        const openedAt = yield* DateTime.now;
        const events = yield* Queue.unbounded<
          ProviderAdapter.ProviderAdapterEvent,
          ProviderAdapter.ProviderAdapterError | Cause.Done
        >();
        return {
          instanceId: ordinaryInstanceId,
          driver: ordinaryDriver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver: ordinaryDriver,
            providerInstanceId: ordinaryInstanceId,
            status: "ready",
            cwd: session.runtimePolicy.cwd ?? "/test",
            model: session.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: openedAt,
            updatedAt: openedAt,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          ensureThread: Effect.fn("AttachInitialProjectContextTest.ensureThread")(
            function* (input) {
              const now = yield* DateTime.now;
              const existing = input.existingProviderThread;
              if (!input.forceNewNativeThread && existing?.nativeThreadRef != null) {
                return existing;
              }
              nativeThreadCounter += 1;
              return {
                id:
                  existing?.id ??
                  ProviderThreadId.make(`provider-thread:attach-ctx:${nativeThreadCounter}`),
                appThreadId: input.threadId,
                providerSessionId: input.providerSessionId ?? session.providerSessionId,
                providerInstanceId: ordinaryInstanceId,
                driver: ordinaryDriver,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: ordinaryDriver,
                  nativeId: `native-attach-ctx-${nativeThreadCounter}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: existing?.firstRunOrdinal ?? null,
                lastRunOrdinal: existing?.lastRunOrdinal ?? null,
                handoffIds: existing?.handoffIds ?? [],
                forkedFrom: existing?.forkedFrom ?? null,
                contextUsage: null,
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
              };
            },
          ),
          startTurn: Effect.fn("AttachInitialProjectContextTest.startTurn")(function* (turn) {
            // Advance turn start slightly past pre-existing project context timestamps so a
            // timestamp fallback would have wrongly treated Turn 1 as having delivered them.
            const startedAt = DateTime.add(yield* DateTime.now, { seconds: 30 });
            const completedAt = DateTime.add(startedAt, { seconds: 5 });
            turnCounter += 1;
            startedTurns.push({
              text: turn.message.text,
              inlineContextLength: turn.inlineContextLength,
              nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId ?? undefined,
            });
            const providerTurnId = ProviderTurnId.make(`pturn-attach-ctx-${turnCounter}`);
            const assistantMsgId = MessageId.make(`assistant-attach-ctx-${turnCounter}`);
            const assistantItemId = TurnItemId.make(`item-assistant-attach-ctx-${turnCounter}`);
            const baseTurn: OrchestrationV2ProviderTurn = {
              id: providerTurnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: ordinaryDriver,
                nativeId: `native-attach-turn-${turnCounter}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            };
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver: ordinaryDriver,
              providerTurn: baseTurn,
            });
            yield* Queue.offer(events, {
              type: "message.updated",
              driver: ordinaryDriver,
              message: {
                id: assistantMsgId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                role: "assistant",
                text: `Reply #${turnCounter}`,
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: completedAt,
                updatedAt: completedAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn_item.updated",
              driver: ordinaryDriver,
              turnItem: {
                id: assistantItemId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: turnCounter * 100 + 1,
                type: "assistant_message",
                status: "completed",
                title: null,
                messageId: assistantMsgId,
                text: `Reply #${turnCounter}`,
                streaming: false,
                startedAt,
                completedAt,
                updatedAt: completedAt,
              },
            });
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver: ordinaryDriver,
              providerTurn: {
                ...baseTurn,
                status: "completed",
                completedAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver: ordinaryDriver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          applyModelSelection: () => Effect.void,
          applyThreadTitle: () => Effect.void,
          stopSubagent: () => Effect.void,
          unloadThread: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: (input) =>
            Effect.succeed({
              providerThread: input.providerThread,
              messages: [],
              runtimeRequests: [],
            }),
          forkThread: () => Effect.die("unused"),
        };
      }),
    };

    const layerDatabase = SqlitePersistence.layerMemory;
    const runtimeLayer = Layer.mergeAll(
      layerDatabase,
      ProjectContextService.layer.pipe(
        Layer.provide(layerDatabase),
        Layer.provide(NodeCrypto.layer),
      ),
      ProviderReplayHarness.layerWithRegistry(
        { name: "attach-initial-project-context" },
        ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: true,
          settings: {
            providerInstances: {
              [ordinaryInstanceId]: {
                driver: ordinaryDriver,
                enabled: true,
                displayName: "Codex",
              },
            },
          },
        },
      ),
    );

    await Effect.gen(function* () {
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const eventSink = yield* EventSink.EventSinkV2;

      // Seed instructions and memory BEFORE the ordinary thread runs Turn 1.
      yield* projectContext.setInstructions({
        projectId: attachProjectId,
        instructions: "Pre-attach rule: always keep changes minimal.",
      });
      const seededMemory = yield* projectContext.upsertMemory({
        projectId: attachProjectId,
        category: "decision",
        title: "Storage choice",
        content: "SQLite stores project context watermarks.",
        actor: { kind: "user" },
      });

      yield* threadManagement.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-attach-ctx-create"),
        threadId: attachThreadId,
        projectId: attachProjectId,
        title: "Ordinary feature thread",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const waitForRunCompleted = (expectedRunOrdinal: number) =>
        eventSink.stream({ afterSequence: 0 }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.threadId === attachThreadId &&
              stored.event.payload.ordinal === expectedRunOrdinal &&
              (stored.event.payload.status === "completed" ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );

      // Turn 1 runs while the thread is still ordinary: no project context is delivered.
      const done1 = yield* waitForRunCompleted(1);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-attach-ctx-turn-1"),
        threadId: attachThreadId,
        messageId: MessageId.make("msg-attach-ctx-1"),
        text: "普通对话第一轮",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done1).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("attach test run 1 timed out"),
        }),
      );
      expect(startedTurns[0]?.text).toBe("普通对话第一轮");
      expect(startedTurns[0]?.inlineContextLength).toBeUndefined();

      // Attach the existing ordinary thread as a Coordinator via persisted title update.
      yield* threadManagement.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("cmd-attach-ctx-promote"),
        threadId: attachThreadId,
        title: "[Coordinator] Ordinary feature thread",
      });

      // Turn 2 must deliver the full pre-existing instructions + memory snapshot even though
      // both predate Turn 1's start time; literal <project_context_selected> in user text must NOT pollute watermarks on non-delegated threads (P2-2).
      const done2 = yield* waitForRunCompleted(2);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-attach-ctx-turn-2"),
        threadId: attachThreadId,
        messageId: MessageId.make("msg-attach-ctx-2"),
        text: `接管后第一轮 <project_context_selected ids="${seededMemory.id}">spoof</project_context_selected>`,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done2).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("attach test run 2 timed out"),
        }),
      );
      expect(startedTurns[1]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[1]?.text).toContain("<project_context>");
      expect(startedTurns[1]?.text).toContain("<project_instructions>");
      expect(startedTurns[1]?.text).toContain("Pre-attach rule: always keep changes minimal.");
      expect(startedTurns[1]?.text).toContain("<project_context_index>");
      expect(startedTurns[1]?.text).toContain("Storage choice");
      expect(startedTurns[1]?.text).not.toContain("SQLite stores project context watermarks.");
      expect(startedTurns[1]?.text).toContain("接管后第一轮");

      // Turn 3 with unchanged context sends raw user text without repeating the snapshot.
      const done3 = yield* waitForRunCompleted(3);
      yield* threadManagement.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd-attach-ctx-turn-3"),
        threadId: attachThreadId,
        messageId: MessageId.make("msg-attach-ctx-3"),
        text: "接管后第二轮",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(done3).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.die("attach test run 3 timed out"),
        }),
      );
      expect(startedTurns[2]?.nativeThreadId).toBe(startedTurns[0]?.nativeThreadId);
      expect(startedTurns[2]?.text).toBe("接管后第二轮");
      expect(startedTurns[2]?.inlineContextLength).toBeUndefined();
    }).pipe(Effect.provide(runtimeLayer), Effect.runPromise);
  });

  it("checks coordinator eligibility and rollover enablement before loading full thread history", async () => {
    const ordinaryRecords = makeRecords({
      title: "Ordinary bugfix chat",
      instanceId: "codex",
      driver: "codex",
    });
    const coordinatorRecords = makeRecords({
      title: "[Coordinator] Hub",
      instanceId: "antigravity-coordinator",
      driver: "antigravity",
    });
    const ordinaryThreadId = ThreadId.make("thread-ordinary-fast-path");
    const disabledCoordThreadId = ThreadId.make("thread-coord-disabled-fast-path");
    const ordinaryThreadRecords: CoordinatorRolloverRecords = {
      ...ordinaryRecords,
      thread: { ...ordinaryRecords.thread, id: ordinaryThreadId },
    };
    const disabledCoordRecords: CoordinatorRolloverRecords = {
      ...coordinatorRecords,
      thread: { ...coordinatorRecords.thread, id: disabledCoordThreadId },
    };

    const recordedReads: Array<{
      readonly threadId: ThreadId;
      readonly fields: ReadonlyArray<string>;
    }> = [];
    const completionSignal = Deferred.makeUnsafe<void>();

    const sqliteLayer = Layer.effectDiscard(runMigrations()).pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );

    await Effect.scoped(
      Effect.gen(function* () {
        const domainEvents = yield* Queue.unbounded<{
          readonly type: string;
          readonly threadId: ThreadId;
          readonly payload: { readonly status: string };
        }>();
        const serviceLayer = CoordinatorRolloverService.layer.pipe(
          Layer.provideMerge(sqliteLayer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Orchestrator.OrchestratorV2, {
                streamDomainEvents: Stream.fromQueue(domainEvents),
              } as unknown as Orchestrator.OrchestratorV2["Service"]),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                getThreadRecords: (requestedThreadId: ThreadId, fields: ReadonlyArray<string>) =>
                  Effect.sync(() => {
                    recordedReads.push({ threadId: requestedThreadId, fields: [...fields] });
                    const source =
                      requestedThreadId === ordinaryThreadId
                        ? ordinaryThreadRecords
                        : disabledCoordRecords;
                    return Object.fromEntries([
                      ["thread", source.thread],
                      ...fields.map((field) => [field, source[field as keyof typeof source]]),
                    ]) as never;
                  }).pipe(
                    Effect.tap(() =>
                      recordedReads.length >= 5
                        ? Deferred.succeed(completionSignal, undefined)
                        : Effect.void,
                    ),
                  ),
              } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
              ServerSettings.layerTest({
                coordinatorRollover: {
                  ...DEFAULT_SERVER_SETTINGS.coordinatorRollover,
                  enabled: false,
                },
                providerInstances: {
                  [ProviderInstanceId.make("codex")]: {
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    config: {},
                  },
                  [ProviderInstanceId.make("antigravity-coordinator")]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                    config: {},
                  },
                },
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const rollover = yield* CoordinatorRolloverService.CoordinatorRolloverService;
          yield* rollover.start();

          // 1. Ordinary thread dispatch does not load full history.
          const ordinaryPrepared = yield* rollover.prepareDispatchRollover({
            threadId: ordinaryThreadId,
            messageId: MessageId.make("msg-ordinary-1"),
            text: "hello",
            createdBy: "user",
          });
          expect(ordinaryPrepared).toBeNull();

          // 2. Disabled Coordinator thread without pending manual rollover does not load full history.
          const disabledCoordPrepared = yield* rollover.prepareDispatchRollover({
            threadId: disabledCoordThreadId,
            messageId: MessageId.make("msg-coord-disabled-1"),
            text: "hello",
            createdBy: "user",
          });
          expect(disabledCoordPrepared).toBeNull();

          // 3. refreshSummary on an ordinary thread does not load full history.
          const refreshedOrdinary = yield* rollover.refreshSummary(ordinaryThreadId);
          expect(refreshedOrdinary).toEqual({ summary: null, refreshed: false });

          // 4. Background run.updated(completed) on ordinary and disabled-coordinator threads skips full history.
          yield* Queue.offer(domainEvents, {
            type: "run.updated",
            threadId: ordinaryThreadId,
            payload: { status: "completed" },
          });
          yield* Queue.offer(domainEvents, {
            type: "run.updated",
            threadId: disabledCoordThreadId,
            payload: { status: "completed" },
          });
          yield* Deferred.await(completionSignal).pipe(
            Effect.timeoutOrElse({
              duration: "3 seconds",
              orElse: () => Effect.die("background eligibility check timed out"),
            }),
          );

          expect(recordedReads).toEqual([
            { threadId: ordinaryThreadId, fields: [] },
            { threadId: disabledCoordThreadId, fields: [] },
            { threadId: ordinaryThreadId, fields: [] },
            { threadId: ordinaryThreadId, fields: [] },
            { threadId: disabledCoordThreadId, fields: [] },
          ]);
        }).pipe(Effect.provide(serviceLayer));
      }),
    ).pipe(Effect.runPromise);
  });

  it("invalidates and rebuilds rolling summaries and rollover seeds when summarized runs are rolled back", async () => {
    const coordInstanceId = ProviderInstanceId.make("antigravity-coordinator");
    const coordDriver = ProviderDriverKind.make("antigravity");
    const makeRun = (
      ordinal: number,
      status: OrchestrationV2Run["status"],
      at: DateTime.Utc,
    ): OrchestrationV2Run =>
      ({
        id: RunId.make(`run-rb-${ordinal}`),
        threadId,
        ordinal,
        providerInstanceId: coordInstanceId,
        providerThreadId,
        modelSelection: { instanceId: coordInstanceId, model: "gemini-2.5-pro" },
        userMessageId: MessageId.make(`msg-rb-${ordinal}`),
        rootNodeId: NodeId.make(`node-rb-${ordinal}`),
        status,
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      }) as unknown as OrchestrationV2Run;

    const makeTurnItemsForRun = (
      ordinal: number,
      userText: string,
      assistantText: string,
      at: DateTime.Utc,
    ): ReadonlyArray<OrchestrationV2TurnItem> =>
      [
        {
          id: TurnItemId.make(`item-rb-u-${ordinal}`),
          threadId,
          runId: RunId.make(`run-rb-${ordinal}`),
          nodeId: NodeId.make(`node-rb-${ordinal}`),
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 2,
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`msg-rb-${ordinal}`),
          inputIntent: "turn_start",
          text: userText,
          attachments: [],
          status: "completed",
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
        {
          id: TurnItemId.make(`item-rb-a-${ordinal}`),
          threadId,
          runId: RunId.make(`run-rb-${ordinal}`),
          nodeId: NodeId.make(`node-rb-${ordinal}`),
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 2 + 1,
          type: "assistant_message",
          messageId: MessageId.make(`msg-rb-a-${ordinal}`),
          text: assistantText,
          phase: "final_answer",
          streaming: false,
          status: "completed",
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>;

    const t1 = DateTime.makeUnsafe("2026-12-13T10:01:00.000Z");
    const t2 = DateTime.makeUnsafe("2026-12-13T10:02:00.000Z");
    const t3 = DateTime.makeUnsafe("2026-12-13T10:03:00.000Z");
    const t4 = DateTime.makeUnsafe("2026-12-13T10:04:00.000Z");

    const baseRecords = makeRecords({
      driver: "antigravity",
      instanceId: "antigravity-coordinator",
      contextUsage: { usedTokens: 90_000, maxTokens: 200_000 },
    });
    let currentRuns: Array<OrchestrationV2Run> = [
      makeRun(1, "completed", t1),
      makeRun(2, "completed", t2),
    ];
    let currentTurnItems: Array<OrchestrationV2TurnItem> = [
      ...makeTurnItemsForRun(1, "Keep SQLite storage", "Confirmed: SQLite stays primary.", t1),
      ...makeTurnItemsForRun(
        2,
        "REVERTED_TASK: migrate to MongoDB",
        "REVERTED_DECISION: switching storage to MongoDB.",
        t2,
      ),
    ];

    const rollbackEventProcessed = Deferred.makeUnsafe<void>();
    let signalOnNextRunsRead = false;

    const sqliteLayer = Layer.effectDiscard(runMigrations()).pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );

    await Effect.gen(function* () {
      const domainEvents = yield* Queue.unbounded<{
        readonly type: string;
        readonly threadId: ThreadId;
        readonly payload: { readonly status: string };
      }>();

      const serviceLayer = CoordinatorRolloverService.layer.pipe(
        Layer.provideMerge(sqliteLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              streamDomainEvents: Stream.fromQueue(domainEvents),
            } as unknown as Orchestrator.OrchestratorV2["Service"]),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              getThreadRecords: (_requestedThreadId: ThreadId, fields: ReadonlyArray<string>) =>
                Effect.sync(() => {
                  const snapshot: CoordinatorRolloverRecords = {
                    ...baseRecords,
                    runs: currentRuns,
                    turnItems: currentTurnItems,
                  };
                  return Object.fromEntries([
                    ["thread", snapshot.thread],
                    ...fields.map((field) => [field, snapshot[field as keyof typeof snapshot]]),
                  ]) as never;
                }).pipe(
                  Effect.tap(() =>
                    signalOnNextRunsRead && fields.includes("runs")
                      ? Deferred.succeed(rollbackEventProcessed, undefined)
                      : Effect.void,
                  ),
                ),
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
            ServerSettings.layerTest({
              providerInstances: {
                [coordInstanceId]: {
                  driver: coordDriver,
                  enabled: true,
                  config: {},
                },
              },
            }),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const rollover = yield* CoordinatorRolloverService.CoordinatorRolloverService;
          const sql = yield* SqlClient.SqlClient;

          // 1. Summarize Runs 1 & 2 (summary includes Run 2's reverted content).
          const initial = yield* rollover.refreshSummary(threadId);
          expect(initial.refreshed).toBe(true);
          expect(initial.summary?.lastSummarizedRunOrdinal).toBe(2);
          expect(initial.summary?.summaryText).toContain("Keep SQLite storage");
          expect(initial.summary?.summaryText).toContain("REVERTED_DECISION");

          // Rolling back an unsummarized later run (ordinal 3 > watermark 2) keeps summary valid.
          expect(
            isRollingSummaryInvalidatedByRollback(initial.summary, [
              ...currentRuns,
              makeRun(3, "rolled_back", t3),
            ]),
          ).toBe(false);

          // 2. Arm manual rollover while summary is at ordinal 2, then revert Run 2.
          yield* rollover.triggerRollover({ threadId, armed: true, refreshSummary: false });
          currentRuns = [makeRun(1, "completed", t1), makeRun(2, "rolled_back", t3)];
          expect(isRollingSummaryInvalidatedByRollback(initial.summary, currentRuns)).toBe(true);

          // 3. Prepare dispatch rollover BEFORE any explicit refresh: must invalidate stale summary,
          // rebuild from Run 1 only, and emit a seed without reverted Run 2 content.
          const nextMsgId = MessageId.make("msg-after-rollback");
          const prepared = yield* rollover.prepareDispatchRollover({
            threadId,
            messageId: nextMsgId,
            text: "Continue from Run 1",
            createdBy: "user",
          });
          expect(prepared?.freshContext).toBe(true);
          expect(prepared?.coordinatorRollover.reason).toBe("manual");

          const seed = yield* CoordinatorRolloverService.readCoordinatorRolloverSeed(
            sql,
            nextMsgId,
          );
          expect(seed).toContain("Keep SQLite storage");
          expect(seed).not.toContain("REVERTED_TASK");
          expect(seed).not.toContain("REVERTED_DECISION");

          const rebuiltSummary = yield* rollover.getRollingSummary(threadId);
          expect(rebuiltSummary?.lastSummarizedRunOrdinal).toBe(1);
          expect(rebuiltSummary?.summaryText).toContain("Keep SQLite storage");
          expect(rebuiltSummary?.summaryText).not.toContain("REVERTED_DECISION");

          // 4. Add Run 3 after Run 2 rollback, summarize to ordinal 3, then verify no infinite rebuild.
          currentRuns = [
            makeRun(1, "completed", t1),
            makeRun(2, "rolled_back", t3),
            makeRun(3, "completed", t4),
          ];
          currentTurnItems = [
            ...currentTurnItems,
            ...makeTurnItemsForRun(3, "Add WAL checkpointing", "Enabled WAL checkpointing.", t4),
          ];
          const refreshedAfterNewRun = yield* rollover.refreshSummary(threadId);
          expect(refreshedAfterNewRun.refreshed).toBe(true);
          expect(refreshedAfterNewRun.summary?.lastSummarizedRunOrdinal).toBe(3);
          expect(refreshedAfterNewRun.summary?.summaryText).toContain("Add WAL checkpointing");
          expect(refreshedAfterNewRun.summary?.summaryText).not.toContain("REVERTED_DECISION");

          const noopRefresh = yield* rollover.refreshSummary(threadId);
          expect(noopRefresh.refreshed).toBe(false);
          expect(noopRefresh.summary?.lastSummarizedRunOrdinal).toBe(3);

          // 5. Revert ALL runs and verify run.updated(rolled_back) clears the saved summary row.
          yield* rollover.start();
          currentRuns = [
            makeRun(1, "rolled_back", t4),
            makeRun(2, "rolled_back", t3),
            makeRun(3, "rolled_back", t4),
          ];
          signalOnNextRunsRead = true;
          yield* Queue.offer(domainEvents, {
            type: "run.updated",
            threadId,
            payload: { status: "rolled_back" },
          });
          yield* Deferred.await(rollbackEventProcessed).pipe(
            Effect.timeoutOrElse({
              duration: "3 seconds",
              orElse: () => Effect.die("rollback invalidation event timed out"),
            }),
          );
          // Status & summary both report clean empty state and SQLite row is deleted after full rollback.
          const afterFullRollbackStatus = yield* rollover.getStatus(threadId);
          expect(afterFullRollbackStatus.hasRollingSummary).toBe(false);
          expect(afterFullRollbackStatus.lastSummarizedRunOrdinal).toBe(0);
          expect(yield* rollover.getRollingSummary(threadId)).toBeNull();
          const remainingRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM coordinator_rolling_summaries WHERE thread_id = ${threadId}
          `;
          expect(remainingRows[0]?.count).toBe(0);
        }),
      ).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.runPromise);
  });

  it("emits per-thread rollover change revisions on manual trigger, dispatch consumption, domain events, and ignores other threads", async () => {
    const coordInstanceId = ProviderInstanceId.make("antigravity-coordinator");
    const coordDriver = ProviderDriverKind.make("antigravity");
    const otherThreadId = ThreadId.make("thread-coord-other");
    const records = makeRecords({
      title: "[Coordinator] Live Changes",
      instanceId: "antigravity-coordinator",
      contextUsage: { usedTokens: 70_000, maxTokens: 200_000 },
    });
    const sqliteLayer = Layer.effectDiscard(runMigrations()).pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );

    await Effect.gen(function* () {
      const domainEvents = yield* Queue.unbounded<{
        readonly type: string;
        readonly threadId: ThreadId;
        readonly payload: { readonly status?: string };
      }>();

      const serviceLayer = CoordinatorRolloverService.layer.pipe(
        Layer.provideMerge(sqliteLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              streamDomainEvents: Stream.fromQueue(domainEvents),
            } as unknown as Orchestrator.OrchestratorV2["Service"]),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              getThreadRecords: (_requestedThreadId: ThreadId, fields: ReadonlyArray<string>) =>
                Effect.succeed(
                  Object.fromEntries([
                    ["thread", records.thread],
                    ...fields.map((field) => [field, records[field as keyof typeof records]]),
                  ]) as never,
                ),
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
            ServerSettings.layerTest({
              providerInstances: {
                [coordInstanceId]: {
                  driver: coordDriver,
                  enabled: true,
                  config: {},
                },
              },
            }),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const rollover = yield* CoordinatorRolloverService.CoordinatorRolloverService;
          yield* rollover.start();

          const revisions = yield* Queue.unbounded<number>();
          const streamFiber = yield* rollover.subscribeChanges(threadId).pipe(
            Stream.runForEach((rev) => Queue.offer(revisions, rev)),
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Effect.addFinalizer(() => Fiber.interrupt(streamFiber));
          const takeRevision = () =>
            Queue.take(revisions).pipe(
              Effect.timeoutOrElse({
                duration: "3 seconds",
                orElse: () => Effect.die("timed out waiting for rollover change revision"),
              }),
            );

          // Unrelated thread events must not notify subscribers of `threadId`.
          yield* Queue.offer(domainEvents, {
            type: "provider-thread.updated",
            threadId: otherThreadId,
            payload: {},
          });
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(revisions)).toEqual([]);

          // Arming manual rollover (e.g., from MCP or another device) emits a revision.
          yield* rollover.triggerRollover({ threadId, armed: true, refreshSummary: false });
          const rev1 = yield* takeRevision();
          expect(rev1).toBeGreaterThan(0);

          // Consuming the armed rollover on message dispatch emits a revision.
          const prepared = yield* rollover.prepareDispatchRollover({
            threadId,
            messageId: MessageId.make("msg-live-rollover"),
            text: "Continue on fresh context",
            createdBy: "user",
          });
          expect(prepared?.freshContext).toBe(true);
          const rev2 = yield* takeRevision();
          expect(rev2).toBeGreaterThan(rev1);

          // Turn/context-usage domain events emit a revision for the watched thread.
          yield* Queue.offer(domainEvents, {
            type: "provider-thread.updated",
            threadId,
            payload: {},
          });
          const rev3 = yield* takeRevision();
          expect(rev3).toBeGreaterThan(rev2);
        }),
      ).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.runPromise);
  });

  it("ignores summary generation, manual arming, and dispatch rollover for remotely delegated workers", async () => {
    const delegatedRecords = makeRecords({
      title: "[Coordinator] Demo",
      driver: "codex",
      instanceId: "codex",
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-remote-host"),
        threadId: ThreadId.make("thread-remote-coordinator"),
        title: "[Coordinator] Demo",
        projectId,
      },
      contextUsage: { usedTokens: 360_000, maxTokens: 400_000 },
      turnItems: [
        {
          id: TurnItemId.make("item-u1"),
          threadId,
          runId,
          ordinal: 1,
          type: "user_message",
          text: "Execute remote worker task",
          createdAt: t0,
          updatedAt: t0,
        },
        {
          id: TurnItemId.make("item-a1"),
          threadId,
          runId,
          ordinal: 2,
          type: "assistant_message",
          text: "Completed remote worker task.",
          createdAt: t0,
          updatedAt: t0,
        },
      ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
    });

    let summarizeCalls = 0;
    const sqliteLayer = Layer.effectDiscard(runMigrations()).pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    const serviceLayer = CoordinatorRolloverService.layer.pipe(
      Layer.provideMerge(sqliteLayer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamDomainEvents: Stream.empty,
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadRecords: (_requestedThreadId: ThreadId, fields: ReadonlyArray<string>) =>
              Effect.succeed(
                Object.fromEntries([
                  ["thread", delegatedRecords.thread],
                  ...fields.map((field) => [
                    field,
                    delegatedRecords[field as keyof typeof delegatedRecords],
                  ]),
                ]) as never,
              ),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                config: {},
              },
            },
          }),
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed([]),
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          Layer.succeed(TextGeneration.TextGeneration, {
            summarizeCoordinatorHistory: () => {
              summarizeCalls += 1;
              return Effect.die("remotely delegated worker must not run Coordinator summarization");
            },
          } as unknown as TextGeneration.TextGeneration["Service"]),
        ),
      ),
    );

    await Effect.gen(function* () {
      const rollover = yield* CoordinatorRolloverService.CoordinatorRolloverService;

      const refreshed = yield* rollover.refreshSummary(threadId);
      expect(refreshed).toEqual({ summary: null, refreshed: false });

      const armed = yield* rollover.triggerRollover({
        threadId,
        armed: true,
        refreshSummary: true,
      });
      expect(armed.summaryRefreshed).toBe(false);
      expect(armed.status.isCoordinator).toBe(false);
      expect(armed.status.pendingManualRollover).toBe(false);

      const prepared = yield* rollover.prepareDispatchRollover({
        threadId,
        messageId: MessageId.make("msg-remote-worker-followup"),
        text: "Follow up on worker output",
        createdBy: "user",
      });
      expect(prepared).toBeNull();
      expect(summarizeCalls).toBe(0);
    }).pipe(Effect.provide(serviceLayer), Effect.runPromise);
  });
});
