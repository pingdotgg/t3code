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
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectContextService from "../project/ProjectContextService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  buildCoordinatorRolloverSeed,
  deduplicateMemoryCandidates,
  evaluateCoordinatorContextStatus,
  selectCheapestSummaryModel,
  shouldAutoRefreshRollingSummary,
  type CoordinatorRolloverRecords,
} from "./CoordinatorRollover.ts";
import * as CoordinatorRolloverService from "./CoordinatorRolloverService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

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
});
