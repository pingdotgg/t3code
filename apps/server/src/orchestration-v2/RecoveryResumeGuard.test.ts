import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  SpawnScopeKey,
  type OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  classifyRecoverySend,
  countRecoveryResumesForDemand,
  demandKeyForRun,
  evaluateRecoveryResumeGuard,
  evaluateRecoveryScarcity,
  LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD,
  MAX_AUTOMATIC_RESUMES_PER_DEMAND,
  SCARCITY_REMAINING_PERCENT_THRESHOLD,
  threadStartedByUser,
} from "./RecoveryResumeGuard.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

const CLAUDE_A = ProviderInstanceId.make("claudeAgent");
const CODEX_A = ProviderInstanceId.make("codex");
const ANTIGRAVITY_A = ProviderInstanceId.make("antigravity");
const ANTIGRAVITY_B = ProviderInstanceId.make("antigravity_b");

const T0 = DateTime.makeUnsafe("2026-12-08T10:00:00.000Z");
const T0_MS = DateTime.toEpochMillis(T0);

function makeProvider(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly remainingPercent?: number;
  readonly usageAllowed?: boolean;
  readonly resetAt?: string;
  readonly now?: DateTime.Utc;
}): ServerProvider {
  const now = input.now ?? T0;
  const checkedAt = DateTime.formatIso(now);
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    displayName: input.instanceId,
    enabled: true,
    status: "ready",
    installed: true,
    version: "test",
    auth: { status: "authenticated" },
    checkedAt,
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities: null,
      },
    ],
    ...(input.remainingPercent !== undefined || input.usageAllowed !== undefined
      ? {
          usageLimits: {
            checkedAt,
            ...(input.usageAllowed === undefined ? {} : { usageAllowed: input.usageAllowed }),
            windows:
              input.remainingPercent === undefined
                ? []
                : [
                    {
                      id: "weekly",
                      kind: "weekly",
                      label: "Weekly",
                      scope: "account",
                      usedPercent: Math.max(0, Math.min(100, 100 - input.remainingPercent)),
                      resetsAt: input.resetAt ?? DateTime.formatIso(DateTime.add(now, { days: 3 })),
                      observedAt: checkedAt,
                    },
                  ],
          },
        }
      : {}),
  };
}

function makeFakeAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly cwd: string;
  readonly supportsSteeringByInterruptRestart?: boolean;
  readonly turns: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
    readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
  }>;
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  let threadCounter = 0;
  const capabilities =
    input.supportsSteeringByInterruptRestart === true
      ? {
          ...ClaudeProviderCapabilitiesV2,
          turns: {
            ...ClaudeProviderCapabilitiesV2.turns,
            supportsSteeringByInterruptRestart: true,
          },
        }
      : ClaudeProviderCapabilitiesV2;
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession: {
            id: sessionInput.providerSessionId,
            driver: input.driver,
            providerInstanceId: input.instanceId,
            status: "ready",
            cwd: input.cwd,
            model: input.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) => {
            threadCounter += 1;
            return Effect.succeed({
              id: ProviderThreadId.make(
                `provider-thread:${input.instanceId}:${threadId}:${threadCounter}`,
              ),
              driver: input.driver,
              providerInstanceId: input.instanceId,
              providerSessionId: sessionInput.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: input.driver,
                nativeId: `native:${input.instanceId}:${threadId}:${threadCounter}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            });
          },
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              input.turns.push({
                instanceId: input.instanceId,
                driver: input.driver,
                turn,
                events,
              });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver: input.driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
}

function makeMultiProviderHarness(
  name: string,
  initialProviders: ReadonlyArray<ServerProvider>,
  options?: { readonly supportsSteeringByInterruptRestart?: boolean },
) {
  return Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(initialProviders);
    const turns: Array<{
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
    const adapters = new Map<ProviderInstanceId, ProviderAdapter.ProviderAdapterV2["Service"]>([
      [
        CLAUDE_A,
        makeFakeAdapter({
          instanceId: CLAUDE_A,
          driver: CLAUDE_DRIVER,
          model: "claude-opus-4-6",
          cwd,
          ...(options?.supportsSteeringByInterruptRestart === true
            ? { supportsSteeringByInterruptRestart: true }
            : {}),
          turns,
        }),
      ],
      [
        CODEX_A,
        makeFakeAdapter({
          instanceId: CODEX_A,
          driver: CODEX_DRIVER,
          model: "gpt-5.4",
          cwd,
          turns,
        }),
      ],
      [
        ANTIGRAVITY_A,
        makeFakeAdapter({
          instanceId: ANTIGRAVITY_A,
          driver: ANTIGRAVITY_DRIVER,
          model: "gemini-4-neon",
          cwd,
          turns,
        }),
      ],
      [
        ANTIGRAVITY_B,
        makeFakeAdapter({
          instanceId: ANTIGRAVITY_B,
          driver: ANTIGRAVITY_DRIVER,
          model: "gemini-4-neon",
          cwd,
          turns,
        }),
      ],
    ]);
    const layerAdapters = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
      get: (id) => {
        const adapter = adapters.get(id);
        return adapter === undefined
          ? Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
            )
          : Effect.succeed(adapter);
      },
      list: () => Effect.succeed(Array.from(adapters.keys())),
      getMetadata: (id) => {
        const adapter = adapters.get(id);
        return adapter === undefined
          ? Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
            )
          : Effect.succeed({
              driver: adapter.driver,
              continuationKey: `${adapter.driver}:instance:${id}`,
              enabled: true,
              capabilities: ClaudeProviderCapabilitiesV2,
            });
      },
    });
    const layerProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providersRef),
      streamChanges: Stream.never,
    });
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry({ name }, layerAdapters, {
      databaseLayer: layerDatabase,
      providerRegistry: layerProviderRegistry,
      runEffectWorker: false,
      inMemoryCheckpoints: true,
    });
    const layer = Layer.mergeAll(layerOrchestrator, layerDatabase).pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(NodeCrypto.layer),
    );
    return { cwd, turns, providersRef, layer };
  });
}

function makeStubThread(
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: ThreadId.make("thread:stub"),
    projectId: ProjectId.make("project:stub"),
    title: "Stub",
    providerInstanceId: CLAUDE_A,
    modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    historyOrigin: "v2",
    lineage: { parentThreadId: null, relationshipToParent: "root" },
    forkedFrom: null,
    delegatedFrom: null,
    workflowRun: null,
    launchedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    deletedAt: null,
    lastVisitedAt: null,
    settledOverride: null,
    settledAt: null,
    settledReason: null,
    unsettledAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    snoozedUntil: null,
    snoozedAt: null,
    limitRecovery: null,
    ...overrides,
  } as OrchestrationV2AppThread;
}

describe("RecoveryResumeGuard pure policy", () => {
  it("classifies recovery-origin sends and excludes user, delegator, scheduled, and restart sends", () => {
    const threadId = ThreadId.make("thread:classify");
    const parentThreadId = ThreadId.make("thread:parent");
    const failedRun: OrchestrationV2Run = {
      id: RunId.make("run:1"),
      threadId,
      ordinal: 1,
      providerInstanceId: CLAUDE_A,
      modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("msg:1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: T0,
      startedAt: T0,
      completedAt: T0,
      checkpointId: null,
      contextHandoffId: null,
    };
    const thread = makeStubThread({
      id: threadId,
      lineage: {
        parentThreadId,
        rootThreadId: parentThreadId,
        relationshipToParent: "subagent",
      },
    });
    const baseCommand = {
      type: "message.dispatch" as const,
      commandId: CommandId.make("cmd:1"),
      threadId,
      messageId: MessageId.make("msg:2"),
      text: "Continue",
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };

    assert.equal(
      classifyRecoverySend({
        command: { ...baseCommand, usageLimitContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      })?.kind,
      "usage_limit",
    );
    assert.equal(
      classifyRecoverySend({
        command: { ...baseCommand, automaticContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      })?.kind,
      "automatic",
    );
    assert.equal(
      classifyRecoverySend({
        command: { ...baseCommand, manualContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      })?.kind,
      "external_agent",
    );
    assert.deepEqual(
      classifyRecoverySend({
        command: baseCommand,
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
      { kind: "external_agent", targetRunId: failedRun.id, explicitContinuation: false },
    );
    assert.isNull(
      classifyRecoverySend({
        command: {
          ...baseCommand,
          manualContinuationOfRunId: failedRun.id,
          createdBy: "user",
          creationSource: "web",
        },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: { ...baseCommand, senderThreadId: parentThreadId },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: { ...baseCommand, scheduledTaskId: ScheduledTaskId.make("task:1") },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: { ...baseCommand, restartContinuationOfRunId: failedRun.id },
        projection: { thread, runs: [failedRun] },
        hasDelegatedCompletion: false,
      }),
    );
    assert.isNull(
      classifyRecoverySend({
        command: baseCommand,
        projection: { thread, runs: [{ ...failedRun, status: "completed" }] },
        hasDelegatedCompletion: false,
      }),
    );
  });

  it("caps automatic resumes at one per (threadId, demandId) and enforces same-instance reset backoff", () => {
    const threadId = ThreadId.make("thread:cap");
    const demandA = `demand:${"a".repeat(64)}`;
    const demandB = `demand:${"b".repeat(64)}`;
    const thread = makeStubThread({ id: threadId });
    const run1: OrchestrationV2Run = {
      id: RunId.make("run:1"),
      threadId,
      ordinal: 1,
      demandId: demandA,
      providerInstanceId: CLAUDE_A,
      modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("msg:1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: T0,
      startedAt: T0,
      completedAt: T0,
      checkpointId: null,
      contextHandoffId: null,
    };
    const run2: OrchestrationV2Run = {
      ...run1,
      id: RunId.make("run:2"),
      ordinal: 2,
      userMessageId: MessageId.make("msg:2"),
      usageLimitContinuationOfRunId: run1.id,
      recoveryOrigin: true,
    };
    const run3OtherDemand: OrchestrationV2Run = {
      ...run1,
      id: RunId.make("run:3"),
      ordinal: 3,
      demandId: demandB,
      userMessageId: MessageId.make("msg:3"),
    };
    const resetFuture = DateTime.formatIso(DateTime.add(T0, { hours: 2 }));

    const backoff = evaluateRecoveryResumeGuard({
      projection: { thread, runs: [run1], messages: [] },
      targetRun: run1,
      targetInstanceId: CLAUDE_A,
      targetFailureClass: "usage_limit",
      targetResetAt: resetFuture,
      nowMs: T0_MS,
    });
    assert.equal(backoff.kind, "backoff");
    if (backoff.kind === "backoff") {
      assert.equal(backoff.notBeforeMs, Date.parse(resetFuture));
    }

    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [run1], messages: [] },
        targetRun: run1,
        targetInstanceId: ANTIGRAVITY_A,
        targetFailureClass: "usage_limit",
        targetResetAt: resetFuture,
        nowMs: T0_MS,
      }).kind,
      "allow",
    );
    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [run1], messages: [] },
        targetRun: run1,
        targetInstanceId: CLAUDE_A,
        targetFailureClass: "usage_limit",
        targetResetAt: resetFuture,
        nowMs: Date.parse(resetFuture),
      }).kind,
      "allow",
    );

    assert.equal(
      countRecoveryResumesForDemand({ thread, runs: [run1, run2], messages: [] }, demandA),
      1,
    );
    assert.equal(demandKeyForRun(run2, { runs: [run1, run2], messages: [] }), demandA);
    const capped = evaluateRecoveryResumeGuard({
      projection: { thread, runs: [run1, run2], messages: [] },
      targetRun: run2,
      targetInstanceId: ANTIGRAVITY_A,
      targetFailureClass: "usage_limit",
      targetResetAt: resetFuture,
      nowMs: Date.parse(resetFuture),
    });
    assert.deepEqual(capped, {
      kind: "cap_reached",
      demandKey: demandA,
      priorResumes: 1,
      maxResumes: MAX_AUTOMATIC_RESUMES_PER_DEMAND,
    });

    assert.equal(
      evaluateRecoveryResumeGuard({
        projection: { thread, runs: [run1, run2, run3OtherDemand], messages: [] },
        targetRun: run3OtherDemand,
        targetInstanceId: ANTIGRAVITY_A,
        targetFailureClass: "usage_limit",
        targetResetAt: resetFuture,
        nowMs: T0_MS,
      }).kind,
      "allow",
    );
  });

  const weeklyStream = (remainingPercent: number): ServerProvider => {
    const provider = makeProvider({
      instanceId: CLAUDE_A,
      driver: CLAUDE_DRIVER,
      model: "claude-opus-4-6",
      remainingPercent,
      resetAt: DateTime.formatIso(DateTime.add(T0, { days: 7 })),
    });
    return { ...provider, usageLimits: { ...provider.usageLimits!, streamOnly: true } };
  };

  it("does not defer a recovery on projected weekly consumption", () => {
    const decide = (target: ServerProvider, nowMs: number) =>
      evaluateRecoveryScarcity({
        providers: [target],
        targetInstanceId: CLAUDE_A,
        targetModel: "claude-opus-4-6",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs,
        recordedLimits: new Map(),
      });
    const fourDaysLater = DateTime.toEpochMillis(DateTime.add(T0, { days: 4 }));
    // A turn is the only way to refresh this reading. Its routing estimate is below 15%.
    assert.equal(decide(weeklyStream(60), fourDaysLater).kind, "allow");
    const low = weeklyStream(12);
    assert.deepEqual(decide(low, T0_MS + 10 * 60_000), {
      kind: "defer",
      reason: "low_remaining_headroom",
      remainingPercent: 12,
    });
    assert.equal(decide(low, T0_MS + 10 * 60_000 + 1).kind, "allow");
    const spent = weeklyStream(0);
    assert.deepEqual(decide(spent, fourDaysLater), {
      kind: "defer",
      reason: "low_remaining_headroom",
      remainingPercent: 0,
    });
    assert.equal(
      decide(spent, DateTime.toEpochMillis(DateTime.add(T0, { days: 7 }))).kind,
      "allow",
    );
    assert.equal(
      decide(
        {
          ...spent,
          usageLimits: { ...spent.usageLimits!, usageAllowed: true },
        },
        T0_MS,
      ).kind,
      "allow",
    );
    const { resetsAt: _reset, ...withoutReset } = spent.usageLimits!.windows[0]!;
    const bounded = {
      ...spent,
      usageLimits: { ...spent.usageLimits!, windows: [withoutReset] },
    };
    const holdEnd = T0_MS + 5 * 60 * 60_000;
    assert.equal(decide(bounded, holdEnd - 1).kind, "defer");
    assert.equal(decide(bounded, holdEnd).kind, "allow");
  });

  it("requires actual exhaustion on a peer before deferring recovery spillover", () => {
    const now = DateTime.add(T0, { days: 4 });
    const target = makeProvider({
      instanceId: CODEX_A,
      driver: CODEX_DRIVER,
      model: "gpt-5.4",
      remainingPercent: 25,
      now,
    });
    const decide = (peer: ServerProvider) =>
      evaluateRecoveryScarcity({
        providers: [peer, target],
        targetInstanceId: CODEX_A,
        targetModel: "gpt-5.4",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: DateTime.toEpochMillis(now),
        recordedLimits: new Map(),
      });
    assert.equal(decide(weeklyStream(50)).kind, "allow");
    const spent = weeklyStream(0);
    assert.deepEqual(decide(spent), {
      kind: "defer",
      reason: "lockout_spillover_headroom",
      remainingPercent: 25,
    });
    assert.equal(
      decide({
        ...spent,
        usageLimits: { ...spent.usageLimits!, usageAllowed: true },
      }).kind,
      "allow",
    );
    assert.equal(
      decide({
        ...spent,
        usageLimits: {
          ...spent.usageLimits!,
          windows: [
            { ...spent.usageLimits!.windows[0]!, id: "monthly_spend", scope: "spending-cap" },
          ],
        },
      }).kind,
      "allow",
    );
  });

  it("defers unattended resumes under scarcity and exempts chats started by the user", () => {
    const scarceTarget = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: SCARCITY_REMAINING_PERCENT_THRESHOLD,
    });
    const spilloverTarget = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD,
    });
    const limitedClaude = makeProvider({
      instanceId: CLAUDE_A,
      driver: CLAUDE_DRIVER,
      model: "claude-opus-4-6",
      remainingPercent: 0,
      usageAllowed: false,
    });

    assert.equal(
      evaluateRecoveryScarcity({
        providers: [scarceTarget],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: new Map(),
      }).kind,
      "defer",
    );
    assert.deepEqual(
      evaluateRecoveryScarcity({
        providers: [scarceTarget],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: true,
        nowMs: T0_MS,
        recordedLimits: new Map(),
      }),
      { kind: "allow", reason: "user_started_exempt" },
    );
    assert.deepEqual(
      evaluateRecoveryScarcity({
        providers: [limitedClaude, spilloverTarget],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: new Map(),
      }),
      {
        kind: "defer",
        reason: "lockout_spillover_headroom",
        remainingPercent: LOCKOUT_SPILLOVER_REMAINING_PERCENT_THRESHOLD,
      },
    );

    const rootThread = makeStubThread();
    const userMessage = {
      id: MessageId.make("m:user"),
      createdBy: "user",
      creationSource: "web",
    } as OrchestrationV2ConversationMessage;
    const scheduledMessage = {
      id: MessageId.make("m:sched"),
      createdBy: "agent",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make("task:1"),
    } as OrchestrationV2ConversationMessage;
    assert.isTrue(threadStartedByUser({ thread: rootThread, runs: [], messages: [userMessage] }));
    assert.isFalse(
      threadStartedByUser({ thread: rootThread, runs: [], messages: [scheduledMessage] }),
    );
    assert.isFalse(
      threadStartedByUser({
        thread: makeStubThread({
          lineage: {
            parentThreadId: ThreadId.make("thread:p"),
            rootThreadId: ThreadId.make("thread:p"),
            relationshipToParent: "subagent",
          },
        }),
        runs: [],
        messages: [userMessage],
      }),
    );
  });

  it.effect(
    "prepareCompactRecoverySummary omits raw assistant transcript and delivers 0 historical messages",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const threadId = ThreadId.make("thread:compact-summary");
        const toProviderThreadId = ProviderThreadId.make("provider-thread:target");
        const base = {
          threadId,
          runId: RunId.make("run:1"),
          nodeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:old"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed" as const,
          title: null,
          startedAt: T0,
          completedAt: T0,
          updatedAt: T0,
        };
        const items: ReadonlyArray<OrchestrationV2TurnItem> = [
          {
            ...base,
            id: TurnItemId.make("item:1"),
            ordinal: 1,
            type: "user_message",
            messageId: MessageId.make("msg:1"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Implement the compact cross-provider recovery summary.",
            attachments: [],
          },
          {
            ...base,
            id: TurnItemId.make("item:2"),
            ordinal: 2,
            type: "assistant_message",
            messageId: MessageId.make("msg:2"),
            text: "SECRET_RAW_ASSISTANT_TRANSCRIPT_DO_NOT_REPLAY_ACROSS_PROVIDERS",
            streaming: false,
          },
          {
            ...base,
            id: TurnItemId.make("item:3"),
            ordinal: 3,
            type: "proposed_plan",
            planId: PlanId.make("plan:1"),
            streaming: false,
            markdown: "Plan: add RecoveryResumeGuard and wire compact handoff into Orchestrator.",
          },
          {
            ...base,
            id: TurnItemId.make("item:4"),
            ordinal: 4,
            type: "file_change",
            fileName: "apps/server/src/orchestration-v2/RecoveryResumeGuard.ts",
            changes: [
              {
                path: "apps/server/src/orchestration-v2/RecoveryResumeGuard.ts",
                operation: "create",
              },
              { path: "apps/server/src/orchestration-v2/Orchestrator.ts", operation: "edit" },
            ],
          },
          {
            ...base,
            id: TurnItemId.make("item:5"),
            ordinal: 5,
            type: "error",
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "rate_limit",
              message: "You hit your weekly usage limit.",
              retryable: true,
              resetAt: DateTime.formatIso(DateTime.add(T0, { hours: 4 })),
            },
          },
        ];
        const handoff = yield* service.prepareCompactRecoverySummary({
          threadId,
          targetRunId: RunId.make("run:2"),
          transferId: ContextTransferId.make("transfer:1"),
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:old")],
          toProviderThreadId,
          fromProviderInstanceId: CLAUDE_A,
          toProviderInstanceId: ANTIGRAVITY_A,
          coveredRunOrdinals: { from: 1, to: 1 },
          items,
          createdAt: T0,
        });

        assert.equal(handoff.strategy, "checkpoint_summary");
        assert.isUndefined(handoff.history);
        assert.isAtMost(handoff.summaryText.length, 4_000);
        assert.include(
          handoff.summaryText,
          "Implement the compact cross-provider recovery summary.",
        );
        assert.include(handoff.summaryText, "add RecoveryResumeGuard and wire compact handoff");
        assert.include(handoff.summaryText, "RecoveryResumeGuard.ts");
        assert.include(handoff.summaryText, "You hit your weekly usage limit.");
        assert.notInclude(
          handoff.summaryText,
          "SECRET_RAW_ASSISTANT_TRANSCRIPT_DO_NOT_REPLAY_ACROSS_PROVIDERS",
        );

        const delivered = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread: {
            id: toProviderThreadId,
            driver: ANTIGRAVITY_DRIVER,
            providerInstanceId: ANTIGRAVITY_A,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: ANTIGRAVITY_DRIVER,
              nativeId: "native:fresh",
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 2,
            lastRunOrdinal: 2,
            handoffIds: [handoff.id],
            forkedFrom: null,
            createdAt: T0,
            updatedAt: T0,
          },
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          persist: () => Effect.void,
        });
        assert.include(delivered.context, "Cross-provider recovery summary");
        assert.include(delivered.context, "RecoveryResumeGuard.ts");
        assert.notInclude(
          delivered.context,
          "SECRET_RAW_ASSISTANT_TRANSCRIPT_DO_NOT_REPLAY_ACROSS_PROVIDERS",
        );
        assert.notInclude(delivered.context, "[Historical assistant;");
      }).pipe(Effect.provide(ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)))),
  );
});

describe("Orchestrator recovery guards end-to-end", () => {
  it.effect.each(["failed", "interrupted"] as const)(
    "delivers a new MCP demand after a capped %s run without reopening recovery",
    (status) =>
      Effect.gen(function* () {
        const harness = yield* makeMultiProviderHarness(`mcp-demand-${status}`, [
          makeProvider({
            instanceId: CLAUDE_A,
            driver: CLAUDE_DRIVER,
            model: "claude-opus-4-6",
            remainingPercent: 80,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:stopped-demand");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:stopped-demand"),
            projectId: ProjectId.make("project:stopped-demand"),
            threadId,
            title: "Stopped demand",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("task:a"),
            messageId: MessageId.make("message:a"),
            threadId,
            demandId: `demand:${"a".repeat(64)}`,
            text: "Task A",
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const prior = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make("stopped:task:a"),
                type: "run.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...prior,
                  status,
                  recoveryOrigin: true,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });
          const next = {
            type: "message.dispatch" as const,
            commandId: CommandId.make("task:b"),
            messageId: MessageId.make("message:b"),
            threadId,
            senderThreadId: ThreadId.make("thread:coordinator"),
            demandId: `demand:${"b".repeat(64)}`,
            text: "New task B: write the release note.",
            attachments: [],
            dispatchMode: { type: "start_immediately" as const },
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
          };
          const blocked = yield* orchestrator
            .dispatch({
              ...next,
              commandId: CommandId.make("doctor:resume"),
              messageId: MessageId.make("message:doctor"),
              text: "Automatic resume by Chat Doctor. Continue the stopped run.",
            })
            .pipe(Effect.flip);
          assert.equal(blocked._tag, "OrchestratorRecoveryLimitReachedError");
          const retry = yield* orchestrator
            .dispatch({
              ...next,
              commandId: CommandId.make("doctor:silent"),
              messageId: MessageId.make("message:silent"),
              agentRecovery: true,
              text: "Retry the last operation.",
            })
            .pipe(Effect.flip);
          assert.equal(retry._tag, "OrchestratorRecoveryLimitReachedError");
          yield* orchestrator.dispatch(next);
          yield* orchestrator.dispatch(next);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(after.runs, 2);
          assert.equal(after.runs[1]!.demandId, next.demandId);
          assert.notStrictEqual(after.runs[1]!.recoveryOrigin, true);
          assert.lengthOf(harness.turns, 1);
          assert.equal(harness.turns[0]!.turn.runId, after.runs[1]!.id);
          assert.include(harness.turns[0]!.turn.message.text, next.text);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "enforces cap=1 per (threadId, demandId), backoff, scarcity deferral with user exemption, and compact fresh-session cross-provider handoffs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0_MS);
        const initialProviders = [
          makeProvider({
            instanceId: CLAUDE_A,
            driver: CLAUDE_DRIVER,
            model: "claude-opus-4-6",
            remainingPercent: 0,
            usageAllowed: false,
            resetAt: DateTime.formatIso(DateTime.add(T0, { hours: 4 })),
          }),
          makeProvider({
            instanceId: ANTIGRAVITY_A,
            driver: ANTIGRAVITY_DRIVER,
            model: "gemini-4-neon",
            remainingPercent: 10,
          }),
        ];
        const harness = yield* makeMultiProviderHarness("recovery-guard-e2e", initialProviders);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const events = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:recovery-e2e");

          const failTurnWithUsageLimit = (input: {
            readonly turn: (typeof harness.turns)[number];
            readonly message: string;
            readonly resetAt: string;
            readonly failureItemOrdinal: number;
          }) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const failed = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.id === input.turn.turn.runId &&
                    event.payload.status === "failed",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.turn.turn.attemptId}`,
              );
              yield* Queue.offer(input.turn.events, {
                type: "provider_turn.updated",
                driver: input.turn.driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: input.turn.turn.providerThread.id,
                  nodeId: input.turn.turn.rootNodeId,
                  runAttemptId: input.turn.turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.turn.turn.providerTurnOrdinal,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              });
              yield* Queue.offer(input.turn.events, {
                type: "turn.terminal",
                driver: input.turn.driver,
                providerThreadId: input.turn.turn.providerThread.id,
                providerTurnId,
                runOrdinal: input.turn.turn.runOrdinal,
                failureItemOrdinal: input.failureItemOrdinal,
                status: "failed",
                threadDisposition: "reusable",
                failure: {
                  class: "usage_limit",
                  code: "usage_limit",
                  message: input.message,
                  retryable: true,
                  resetAt: input.resetAt,
                },
              });
              yield* Fiber.join(failed);
              yield* worker.drain();
            });

          const createAndFailThread = (input: {
            readonly threadId: ThreadId;
            readonly createdBy: "user" | "agent";
            readonly creationSource: "web" | "server";
            readonly scheduledTaskId?: ScheduledTaskId;
            readonly resetAt: string;
            readonly demandId: string;
          }) =>
            Effect.gen(function* () {
              if (input.scheduledTaskId !== undefined) {
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                const nextRunIso = DateTime.formatIso(
                  DateTime.add(yield* DateTime.now, { days: 7 }),
                );
                yield* sql`
                  INSERT OR REPLACE INTO scheduled_tasks (
                    task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
                    model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
                    created_at, updated_at, next_run_at, last_run_at, last_run_status, run_count
                  ) VALUES (
                    ${input.scheduledTaskId}, 'Daily', 'Run daily task', 1, '{"type":"interval","everyMs":604800000}', ${projectId},
                    '{"type":"project"}', ${JSON.stringify({ instanceId: CLAUDE_A, model: "claude-opus-4-6" })}, 'full-access', 'default',
                    'user', 'web', ${nowIso}, ${nowIso}, ${nextRunIso}, ${nowIso}, 'running', 1
                  )
                `;
              }
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${input.threadId}`),
                threadId: input.threadId,
                projectId,
                title: input.threadId,
                modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: harness.cwd,
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`start:${input.threadId}`),
                threadId: input.threadId,
                messageId: MessageId.make(`msg:${input.threadId}:1`),
                demandId: input.demandId,
                ...(input.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: input.scheduledTaskId }),
                text: `Original goal for ${input.threadId}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              yield* worker.drain();
              const active = harness.turns.at(-1)!;
              const now = yield* DateTime.now;
              const proj = yield* orchestrator.getThreadProjection(input.threadId);
              const run = proj.runs[0]!;
              yield* events.write({
                events: [
                  {
                    id: EventId.make(`ev:${input.threadId}:assistant`),
                    type: "turn-item.updated",
                    threadId: input.threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make(`item:${input.threadId}:assistant`),
                      type: "assistant_message",
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 2,
                      status: "completed",
                      title: null,
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      messageId: MessageId.make(`msg:${input.threadId}:assistant`),
                      text: `RAW_ASSISTANT_TRANSCRIPT_MARKER_${input.threadId}`,
                      streaming: false,
                    },
                  },
                  {
                    id: EventId.make(`ev:${input.threadId}:plan`),
                    type: "turn-item.updated",
                    threadId: input.threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make(`item:${input.threadId}:plan`),
                      type: "proposed_plan",
                      planId: PlanId.make(`plan:${input.threadId}`),
                      streaming: false,
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 3,
                      status: "completed",
                      title: null,
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      markdown: `Plan for ${input.threadId}: step 1 verify guard.`,
                    },
                  },
                  {
                    id: EventId.make(`ev:${input.threadId}:file`),
                    type: "turn-item.updated",
                    threadId: input.threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: {
                      id: TurnItemId.make(`item:${input.threadId}:file`),
                      type: "file_change",
                      threadId: input.threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 4,
                      status: "completed",
                      title: null,
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                      fileName: "src/guarded.ts",
                      changes: [{ path: "src/guarded.ts", operation: "edit" }],
                    },
                  },
                ],
              });
              yield* failTurnWithUsageLimit({
                turn: active,
                message: "Weekly usage limit reached.",
                resetAt: input.resetAt,
                failureItemOrdinal: 5,
              });
              return (yield* orchestrator.getThreadProjection(input.threadId)).runs[0]!;
            });

          const resetAt = DateTime.formatIso(DateTime.add(T0, { hours: 4 }));
          const scheduledThread = ThreadId.make("thread:scheduled-scarce");
          const userThread = ThreadId.make("thread:user-exempt");
          const schedRun1 = yield* createAndFailThread({
            threadId: scheduledThread,
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("task:nightly"),
            resetAt,
            demandId: `demand:${"1".repeat(64)}`,
          });
          const userRun1 = yield* createAndFailThread({
            threadId: userThread,
            createdBy: "user",
            creationSource: "web",
            resetAt,
            demandId: `demand:${"2".repeat(64)}`,
          });

          // 1. Same-instance external recovery before resetAt defers with backoff.
          const backoffErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("doctor:backoff"),
              threadId: userThread,
              messageId: MessageId.make("msg:doctor:backoff"),
              manualContinuationOfRunId: userRun1.id,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.equal(backoffErr._tag, "OrchestratorRecoveryDeferredError");

          // 2. Unattended scheduled thread switched onto scarce Antigravity (10%) is deferred.
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("switch:sched:ag"),
            threadId: scheduledThread,
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
          });
          const scarceErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("doctor:sched:scarce"),
              threadId: scheduledThread,
              messageId: MessageId.make("msg:doctor:sched:scarce"),
              manualContinuationOfRunId: schedRun1.id,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.equal(scarceErr._tag, "OrchestratorRecoveryDeferredError");

          // 3. User-started thread is EXEMPT from scarcity deferral AND receives a fresh-session
          //    compact summary (checkpoint_summary, history=undefined, 0 raw transcript messages).
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("switch:user:ag"),
            threadId: userThread,
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("doctor:user:cross-provider"),
            threadId: userThread,
            messageId: MessageId.make("msg:doctor:user:cross-provider"),
            manualContinuationOfRunId: userRun1.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          const userAfterCross = yield* orchestrator.getThreadProjection(userThread);
          assert.lengthOf(userAfterCross.runs, 2);
          const userRun2 = userAfterCross.runs[1]!;
          assert.equal(userRun2.recoveryOrigin, true);
          assert.equal(userRun2.demandId, userRun1.demandId);
          const handoff = userAfterCross.contextHandoffs.find(
            (candidate) => candidate.targetRunId === userRun2.id,
          );
          assert.isDefined(handoff);
          assert.equal(handoff!.strategy, "checkpoint_summary");
          assert.isUndefined(handoff!.history);
          assert.include(handoff!.summaryText, `Original goal for ${userThread}`);
          assert.include(handoff!.summaryText, "step 1 verify guard");
          assert.include(handoff!.summaryText, "src/guarded.ts");
          assert.include(handoff!.summaryText, "Weekly usage limit reached.");
          assert.notInclude(handoff!.summaryText, `RAW_ASSISTANT_TRANSCRIPT_MARKER_${userThread}`);
          const agTurn = harness.turns.at(-1)!;
          assert.equal(agTurn.driver, ANTIGRAVITY_DRIVER);
          assert.notInclude(
            agTurn.turn.message.text,
            `RAW_ASSISTANT_TRANSCRIPT_MARKER_${userThread}`,
          );

          // 4. Fail userRun2; a 2nd automatic resume for the same (threadId, demandId) is REFUSED
          //    by cap=1, even if sent untagged without continuationOfRunId, while a user manual
          //    resume still succeeds.
          yield* failTurnWithUsageLimit({
            turn: agTurn,
            message: "Antigravity limit reached.",
            resetAt,
            failureItemOrdinal: 1,
          });

          const capErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("doctor:user:second-resume"),
              threadId: userThread,
              messageId: MessageId.make("msg:doctor:user:second-resume"),
              text: "Continue again.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.equal(capErr._tag, "OrchestratorRecoveryLimitReachedError");

          // User manual resume still succeeds.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("user:manual-resume"),
            threadId: userThread,
            messageId: MessageId.make("msg:user:manual-resume"),
            manualContinuationOfRunId: userRun2.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.lengthOf((yield* orchestrator.getThreadProjection(userThread)).runs, 3);

          // 5. Advance past Antigravity's usage-limit reset and restore headroom (> 30%); the
          //    previously deferred scheduled thread's retry succeeds (transient deferral did not
          //    poison its commandId) and gets a compact checkpoint_summary handoff.
          yield* TestClock.adjust("5 hours");
          const afterRecoveryNow = yield* DateTime.now;
          yield* Ref.set(harness.providersRef, [
            makeProvider({
              instanceId: CLAUDE_A,
              driver: CLAUDE_DRIVER,
              model: "claude-opus-4-6",
              remainingPercent: 0,
              usageAllowed: false,
              resetAt: DateTime.formatIso(DateTime.add(afterRecoveryNow, { hours: 4 })),
              now: afterRecoveryNow,
            }),
            makeProvider({
              instanceId: ANTIGRAVITY_A,
              driver: ANTIGRAVITY_DRIVER,
              model: "gemini-4-neon",
              remainingPercent: 80,
              now: afterRecoveryNow,
            }),
          ]);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("doctor:sched:scarce"),
            threadId: scheduledThread,
            messageId: MessageId.make("msg:doctor:sched:scarce"),
            manualContinuationOfRunId: schedRun1.id,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const schedAfter = yield* orchestrator.getThreadProjection(scheduledThread);
          assert.lengthOf(schedAfter.runs, 2);
          const schedHandoff = schedAfter.contextHandoffs.find(
            (candidate) => candidate.targetRunId === schedAfter.runs[1]!.id,
          );
          assert.equal(schedHandoff?.strategy, "checkpoint_summary");
          assert.isUndefined(schedHandoff?.history);

          const decisions = yield* sql<{ readonly kind: string; readonly detail_json: string }>`
            SELECT kind, detail_json FROM auto_decision_events WHERE kind = 'recovery_resume'`;
          const actions = decisions.map(
            (row) => (JSON.parse(row.detail_json) as { action: string }).action,
          );
          assert.include(actions, "deferred_backoff");
          assert.include(actions, "deferred_scarcity");
          assert.include(actions, "compact_handoff");
          assert.include(actions, "refused_cap");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "simulated 24-hour lockout replay: 0 superseded delegates resumed and 0 cross-provider raw-transcript resumes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0_MS);
        const lockoutEnd = DateTime.formatIso(DateTime.add(T0, { hours: 18 }));
        const harness = yield* makeMultiProviderHarness("lockout-24h-replay", [
          makeProvider({
            instanceId: CLAUDE_A,
            driver: CLAUDE_DRIVER,
            model: "claude-opus-4-6",
            remainingPercent: 0,
            usageAllowed: false,
            resetAt: lockoutEnd,
          }),
          makeProvider({
            instanceId: CODEX_A,
            driver: CODEX_DRIVER,
            model: "gpt-5.4",
            remainingPercent: 0,
            usageAllowed: false,
            resetAt: lockoutEnd,
          }),
          makeProvider({
            instanceId: ANTIGRAVITY_A,
            driver: ANTIGRAVITY_DRIVER,
            model: "gemini-4-neon",
            remainingPercent: 60,
          }),
        ]);

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const events = yield* EventSink.EventSinkV2;
          const projectId = ProjectId.make("project:lockout-24h");

          const parentId = ThreadId.make("thread:parent-lockout");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:parent"),
            threadId: parentId,
            projectId,
            title: "Parent Coordinator",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRootNode = NodeId.make("node:parent:root");
          const parentTaskIds = [
            NodeId.make("node:delegate:replaced"),
            NodeId.make("node:delegate:cancelled"),
            NodeId.make("node:delegate:delivered"),
          ] as const;
          const supersededChildren = [
            ThreadId.make("thread:child:replaced"),
            ThreadId.make("thread:child:cancelled"),
            ThreadId.make("thread:child:delivered"),
          ] as const;
          const newerTaskId = NodeId.make("node:delegate:replacement");
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:parent:subagents:1"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: T0,
                payload: {
                  id: parentTaskIds[0],
                  threadId: parentId,
                  runId: null,
                  parentNodeId: parentRootNode,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: supersededChildren[0],
                  nativeTaskRef: null,
                  prompt: "Replaced worker",
                  title: "Replaced worker",
                  model: "claude-opus-4-6",
                  scopeKey: SpawnScopeKey.make("work:key-1"),
                  replacedByTaskId: newerTaskId,
                  status: "failed",
                  result: null,
                  startedAt: T0,
                  completedAt: T0,
                  updatedAt: T0,
                },
              },
              {
                id: EventId.make("ev:parent:subagents:2"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: T0,
                payload: {
                  id: parentTaskIds[1],
                  threadId: parentId,
                  runId: null,
                  parentNodeId: parentRootNode,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: supersededChildren[1],
                  nativeTaskRef: null,
                  prompt: "Cancelled worker",
                  title: "Cancelled worker",
                  model: "claude-opus-4-6",
                  cancelledRunId: RunId.make("run:cancel"),
                  status: "cancelled",
                  result: null,
                  startedAt: T0,
                  completedAt: T0,
                  updatedAt: T0,
                },
              },
              {
                id: EventId.make("ev:parent:subagents:3"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: T0,
                payload: {
                  id: parentTaskIds[2],
                  threadId: parentId,
                  runId: null,
                  parentNodeId: parentRootNode,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: supersededChildren[2],
                  nativeTaskRef: null,
                  prompt: "Delivered worker",
                  title: "Delivered worker",
                  model: "claude-opus-4-6",
                  status: "completed",
                  result: "Already delivered",
                  startedAt: T0,
                  completedAt: T0,
                  updatedAt: T0,
                },
              },
            ],
          });

          const failLockoutTurn = (input: {
            readonly turn: (typeof harness.turns)[number];
            readonly message: string;
            readonly resetAt: string;
          }) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const failed = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.id === input.turn.turn.runId &&
                    event.payload.status === "failed",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.turn.turn.attemptId}`,
              );
              yield* Queue.offer(input.turn.events, {
                type: "provider_turn.updated",
                driver: input.turn.driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: input.turn.turn.providerThread.id,
                  nodeId: input.turn.turn.rootNodeId,
                  runAttemptId: input.turn.turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.turn.turn.providerTurnOrdinal,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              });
              yield* Queue.offer(input.turn.events, {
                type: "turn.terminal",
                driver: input.turn.driver,
                providerThreadId: input.turn.turn.providerThread.id,
                providerTurnId,
                runOrdinal: input.turn.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                threadDisposition: "reusable",
                failure: {
                  class: "usage_limit",
                  code: "usage_limit",
                  message: input.message,
                  retryable: true,
                  resetAt: input.resetAt,
                },
              });
              yield* Fiber.join(failed);
              yield* worker.drain();
            });

          const startAndHitLimit = (input: {
            readonly threadId: ThreadId;
            readonly parent?: { readonly threadId: ThreadId; readonly nodeId: NodeId };
            readonly createdBy: "user" | "agent";
            readonly creationSource: "web" | "server";
            readonly scheduledTaskId?: ScheduledTaskId;
            readonly demandId: string;
          }) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${input.threadId}`),
                threadId: input.threadId,
                projectId,
                title: input.threadId,
                modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: harness.cwd,
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              if (input.parent !== undefined) {
                const created = (yield* orchestrator.getThreadProjection(input.threadId)).thread;
                yield* events.write({
                  events: [
                    {
                      id: EventId.make(`ev:lineage:${input.threadId}`),
                      type: "thread.metadata-updated",
                      threadId: input.threadId,
                      occurredAt: yield* DateTime.now,
                      payload: {
                        ...created,
                        lineage: {
                          parentThreadId: input.parent.threadId,
                          rootThreadId: input.parent.threadId,
                          relationshipToParent: "subagent" as const,
                        },
                        forkedFrom: {
                          type: "node" as const,
                          nodeId: input.parent.nodeId,
                        },
                      },
                    },
                  ],
                });
              }
              if (input.scheduledTaskId !== undefined) {
                const sql = yield* SqlClient.SqlClient;
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                const nextRunIso = DateTime.formatIso(
                  DateTime.add(yield* DateTime.now, { days: 7 }),
                );
                yield* sql`
                  INSERT OR REPLACE INTO scheduled_tasks (
                    task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
                    model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
                    created_at, updated_at, next_run_at, last_run_at, last_run_status, run_count
                  ) VALUES (
                    ${input.scheduledTaskId}, ${input.scheduledTaskId}, 'Run scheduled task', 1, '{"type":"interval","everyMs":604800000}', ${projectId},
                    '{"type":"project"}', ${JSON.stringify({ instanceId: CLAUDE_A, model: "claude-opus-4-6" })}, 'full-access', 'default',
                    'user', 'web', ${nowIso}, ${nowIso}, ${nextRunIso}, ${nowIso}, 'running', 1
                  )
                `;
              }
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`run1:${input.threadId}`),
                threadId: input.threadId,
                messageId: MessageId.make(`msg1:${input.threadId}`),
                demandId: input.demandId,
                ...(input.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: input.scheduledTaskId }),
                text: `Work for ${input.threadId}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              });
              yield* worker.drain();
              const active = harness.turns.at(-1)!;
              yield* failLockoutTurn({
                turn: active,
                message: "Claude weekly limit reached.",
                resetAt: lockoutEnd,
              });
              return (yield* orchestrator.getThreadProjection(input.threadId)).runs[0]!;
            });

          for (let i = 0; i < supersededChildren.length; i++) {
            const cid = supersededChildren[i]!;
            yield* startAndHitLimit({
              threadId: cid,
              parent: { threadId: parentId, nodeId: parentTaskIds[i]! },
              createdBy: "agent",
              creationSource: "server",
              demandId: `demand:${String(i + 1).repeat(64)}`,
            });
          }

          const scheduledA = ThreadId.make("thread:sched:a");
          const scheduledB = ThreadId.make("thread:sched:b");
          const userInteractive = ThreadId.make("thread:user:interactive");
          yield* startAndHitLimit({
            threadId: scheduledA,
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("task:a"),
            demandId: `demand:${"a".repeat(64)}`,
          });
          yield* startAndHitLimit({
            threadId: scheduledB,
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("task:b"),
            demandId: `demand:${"b".repeat(64)}`,
          });
          yield* startAndHitLimit({
            threadId: userInteractive,
            createdBy: "user",
            creationSource: "web",
            demandId: `demand:${"c".repeat(64)}`,
          });

          const allThreads = [...supersededChildren, scheduledA, scheduledB, userInteractive];
          const turnsBeforeLockout = harness.turns.length;

          // Replay 24 hourly ticks of lockout sweeps (UsageLimitRecoveryWorker + external Chat Doctor).
          for (let hour = 1; hour <= 24; hour++) {
            yield* TestClock.adjust("1 hour");
            const now = yield* DateTime.now;
            const nowMs = DateTime.toEpochMillis(now);

            const agRemaining = hour <= 12 ? 12 : 65;
            yield* Ref.set(harness.providersRef, [
              makeProvider({
                instanceId: CLAUDE_A,
                driver: CLAUDE_DRIVER,
                model: "claude-opus-4-6",
                remainingPercent: hour >= 18 ? 80 : 0,
                usageAllowed: hour >= 18,
                resetAt: lockoutEnd,
                now,
              }),
              makeProvider({
                instanceId: CODEX_A,
                driver: CODEX_DRIVER,
                model: "gpt-5.4",
                remainingPercent: hour >= 18 ? 80 : 0,
                usageAllowed: hour >= 18,
                resetAt: lockoutEnd,
                now,
              }),
              makeProvider({
                instanceId: ANTIGRAVITY_A,
                driver: ANTIGRAVITY_DRIVER,
                model: "gemini-4-neon",
                remainingPercent: agRemaining,
                now,
              }),
            ]);

            for (const tid of allThreads) {
              const proj = yield* orchestrator.getThreadProjection(tid);
              const latest = proj.runs.at(-1);
              if (latest === undefined || latest.status !== "failed") continue;

              const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
                (t) => t.id === tid,
              );
              if (shell !== undefined) {
                const cmd = limitRecoveryCommand(
                  {
                    ...shell,
                    latestRunProviderInstanceId: latest.providerInstanceId,
                    latestRunModel: latest.modelSelection.model,
                    latestRunUserMessageId: latest.userMessageId,
                    latestRunWorkDone: true,
                    latestRunStopRequested: false,
                  },
                  true,
                  nowMs,
                );
                if (cmd !== null) {
                  yield* orchestrator.dispatch(cmd).pipe(Effect.ignore);
                }
              }

              yield* orchestrator
                .dispatch({
                  type: "provider.switch",
                  commandId: CommandId.make(`doctor:switch:${tid}:h${hour}`),
                  threadId: tid,
                  modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
                })
                .pipe(Effect.ignore);
              yield* orchestrator
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`doctor:resume:${tid}:h${hour}`),
                  threadId: tid,
                  messageId: MessageId.make(`doctor:msg:${tid}:h${hour}`),
                  ...(hour % 2 === 1 ? { manualContinuationOfRunId: latest.id } : {}),
                  text: "Continue on surviving provider.",
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "agent",
                  creationSource: "mcp",
                })
                .pipe(Effect.ignore);
              yield* worker.drain();

              while (harness.turns.length > turnsBeforeLockout) {
                const started = harness.turns.pop()!;
                yield* failLockoutTurn({
                  turn: started,
                  message: "Surviving account limit reached.",
                  resetAt: DateTime.formatIso(DateTime.add(now, { hours: 2 })),
                });
              }
            }
          }

          let supersededDelegatesResumed = 0;
          for (const cid of supersededChildren) {
            const proj = yield* orchestrator.getThreadProjection(cid);
            if (proj.runs.length > 1) supersededDelegatesResumed += proj.runs.length - 1;
            assert.equal(proj.thread.settledOverride, "settled");
          }
          assert.equal(supersededDelegatesResumed, 0, "0 superseded delegates resumed");

          let crossProviderRawTranscriptResumes = 0;
          for (const tid of allThreads) {
            const proj = yield* orchestrator.getThreadProjection(tid);
            const recoveryRuns = proj.runs.filter((run) => run.ordinal > 1);
            assert.isAtMost(
              recoveryRuns.length,
              MAX_AUTOMATIC_RESUMES_PER_DEMAND,
              `at most 1 automatic resume for ${tid}`,
            );
            for (const run of recoveryRuns) {
              const handoff = proj.contextHandoffs.find((h) => h.targetRunId === run.id);
              if (handoff !== undefined) {
                if (handoff.strategy !== "checkpoint_summary" || handoff.history !== undefined) {
                  crossProviderRawTranscriptResumes += 1;
                }
              }
            }
          }
          assert.equal(
            crossProviderRawTranscriptResumes,
            0,
            "0 cross-provider raw-transcript resumes",
          );

          const userProj = yield* orchestrator.getThreadProjection(userInteractive);
          assert.lengthOf(userProj.runs, 2);
          const schedAProj = yield* orchestrator.getThreadProjection(scheduledA);
          assert.lengthOf(schedAProj.runs, 2);
          assert.isAtLeast(
            DateTime.toEpochMillis(schedAProj.runs[1]!.requestedAt),
            T0_MS + 13 * 60 * 60_000,
          );
          assert.isBelow(
            DateTime.toEpochMillis(userProj.runs[1]!.requestedAt),
            T0_MS + 2 * 60 * 60_000,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("enforces queued resume counting, threadStartedByUser fallbacks, Antigravity meter refusals, and multi-turn compact summary", () => {
    const now = DateTime.makeUnsafe(T0_MS);
    const threadId = ThreadId.make("thread:r2-policy");
    const baseRun: OrchestrationV2Run = {
      id: RunId.make("run:1"),
      threadId,
      ordinal: 1,
      providerInstanceId: CLAUDE_A,
      modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("msg:1"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
      demandId: "demand:queued-cap" as never,
    };
    const queuedRecoveryRun: OrchestrationV2Run = {
      ...baseRun,
      id: RunId.make("run:2"),
      ordinal: 2,
      status: "queued",
      userMessageId: MessageId.make("msg:2"),
      startedAt: null,
      completedAt: null,
      recoveryOrigin: true,
    };
    const thread = makeStubThread({ id: threadId, createdBy: "agent" });
    assert.equal(
      countRecoveryResumesForDemand(
        { thread, runs: [baseRun, queuedRecoveryRun], messages: [] },
        "demand:queued-cap",
      ),
      1,
    );
    const capDecision = evaluateRecoveryResumeGuard({
      projection: { thread, runs: [baseRun, queuedRecoveryRun], messages: [] },
      targetRun: baseRun,
      targetInstanceId: CLAUDE_A,
      targetFailureClass: "usage_limit",
      targetResetAt: null,
      nowMs: T0_MS,
    });
    assert.equal(capDecision.kind, "cap_reached");

    // Missing firstMessage falls back to thread.createdBy === "user" (never unconditional true).
    assert.isFalse(
      threadStartedByUser({
        thread: makeStubThread({ id: threadId, createdBy: "agent" }),
        runs: [baseRun],
        messages: [],
      }),
    );
    assert.isTrue(
      threadStartedByUser({
        thread: makeStubThread({ id: threadId, createdBy: "user" }),
        runs: [baseRun],
        messages: [],
      }),
    );
    // A person typing in an agent-launched chat promotes it to user-participated.
    const humanMessage: OrchestrationV2ConversationMessage = {
      id: MessageId.make("msg:human"),
      threadId,
      runId: RunId.make("run:2"),
      nodeId: null,
      role: "user",
      text: "Please continue.",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
    };
    assert.isTrue(
      threadStartedByUser({
        thread: makeStubThread({
          id: threadId,
          createdBy: "agent",
          launchedFrom: { threadId: ThreadId.make("t:p") },
        }),
        runs: [baseRun],
        messages: [humanMessage],
      }),
    );

    // Antigravity meter-scoped refusals ("gemini-default", "third-party") must defer matching models.
    const agProvider = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: 80,
      now: DateTime.makeUnsafe(T0_MS - 120_000),
    });
    const agRefusals = new Map([
      [
        ANTIGRAVITY_A,
        [
          {
            refusedAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS - 60_000)),
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS + 3_600_000)),
            modelScope: "gemini-default",
          },
          {
            refusedAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS - 60_000)),
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS + 3_600_000)),
            modelScope: "third-party",
          },
        ],
      ],
    ]);
    assert.deepEqual(
      evaluateRecoveryScarcity({
        providers: [agProvider],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "gemini-4-neon",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: agRefusals,
      }),
      { kind: "defer", reason: "target_usage_limited" },
    );
    assert.deepEqual(
      evaluateRecoveryScarcity({
        providers: [agProvider],
        targetInstanceId: ANTIGRAVITY_A,
        targetModel: "claude-opus-4-6",
        sourceDriver: CLAUDE_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: agRefusals,
      }),
      { kind: "defer", reason: "target_usage_limited" },
    );
    // Once a fresher meter reading proves room (after METER_REFUSAL_MIN_HOLD_MS),
    // the lifted refusal must not trigger spillover deferral.
    const agRefreshedBase = makeProvider({
      instanceId: ANTIGRAVITY_A,
      driver: ANTIGRAVITY_DRIVER,
      model: "gemini-4-neon",
      remainingPercent: 80,
      now,
    });
    const agRefreshed: ServerProvider = {
      ...agRefreshedBase,
      usageLimits: {
        ...agRefreshedBase.usageLimits!,
        windows: [
          {
            id: "gemini-default",
            kind: "session",
            scope: "gemini-default",
            label: "Gemini Default",
            usedPercent: 20,
            resetsAt: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
            observedAt: DateTime.formatIso(now),
          },
        ],
      },
    };
    const codexSpillover = makeProvider({
      instanceId: CODEX_A,
      driver: CODEX_DRIVER,
      model: "gpt-5.4",
      remainingPercent: 25,
      now,
    });
    const liftedRefusals = new Map([
      [
        ANTIGRAVITY_A,
        [
          {
            refusedAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS - 65 * 60_000)),
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(T0_MS + 3_600_000)),
            modelScope: "gemini-default",
          },
        ],
      ],
    ]);
    assert.deepEqual(
      evaluateRecoveryScarcity({
        providers: [agRefreshed, codexSpillover],
        targetInstanceId: CODEX_A,
        targetModel: "gpt-5.4",
        sourceDriver: ANTIGRAVITY_DRIVER,
        startedByUser: false,
        nowMs: T0_MS,
        recordedLimits: liftedRefusals,
      }),
      { kind: "allow", reason: "sufficient_headroom" },
    );

    // Multi-turn compact recovery summary includes both Original goal and Latest request.
    const multiBase = {
      threadId: ThreadId.make("thread:multi-turn-summary"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const summary = ContextHandoffService.makeCompactRecoverySummary({
      threadId: ThreadId.make("thread:multi-turn-summary"),
      fromProviderInstanceId: CLAUDE_A,
      toProviderInstanceId: ANTIGRAVITY_A,
      coveredRunOrdinals: { from: 1, to: 3 },
      items: [
        {
          ...multiBase,
          id: TurnItemId.make("item:u1"),
          runId: RunId.make("run:1"),
          nodeId: NodeId.make("node:u1"),
          ordinal: 1,
          type: "user_message",
          messageId: MessageId.make("msg:1"),
          inputIntent: "turn_start",
          text: "First goal: set up the auth layer.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        {
          ...multiBase,
          id: TurnItemId.make("item:u3"),
          runId: RunId.make("run:3"),
          nodeId: NodeId.make("node:u3"),
          ordinal: 5,
          type: "user_message",
          messageId: MessageId.make("msg:3"),
          inputIntent: "turn_start",
          text: "Latest task: add refresh token rotation tests.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      ],
    });
    assert.include(summary, "Original goal: First goal: set up the auth layer.");
    assert.include(summary, "Latest request: Latest task: add refresh token rotation tests.");
  });

  it.effect(
    "persists recoveryOrigin on restart_active, skips queued-run.start on superseded delegates, keeps compact cross-provider handoffs, and preserves queued same-instance context",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0_MS);
        const now = yield* DateTime.now;
        const harness = yield* makeMultiProviderHarness(
          "r2-regressions",
          [
            makeProvider({
              instanceId: CODEX_A,
              driver: CODEX_DRIVER,
              model: "gpt-5.4",
              remainingPercent: 80,
              now,
            }),
            makeProvider({
              instanceId: CLAUDE_A,
              driver: CLAUDE_DRIVER,
              model: "claude-opus-4-6",
              remainingPercent: 80,
              now,
            }),
            makeProvider({
              instanceId: ANTIGRAVITY_A,
              driver: ANTIGRAVITY_DRIVER,
              model: "gemini-4-neon",
              remainingPercent: 80,
              now,
            }),
            makeProvider({
              instanceId: ANTIGRAVITY_B,
              driver: ANTIGRAVITY_DRIVER,
              model: "gemini-4-neon",
              remainingPercent: 80,
              now,
            }),
          ],
          { supportsSteeringByInterruptRestart: true },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const events = yield* EventSink.EventSinkV2;
          const projectId = ProjectId.make("project:r2-regressions");

          const takeTurn = (threadId: ThreadId, instanceId: ProviderInstanceId) => {
            const matching = harness.turns.filter(({ turn }) => turn.threadId === threadId);
            assert.lengthOf(matching, 1);
            const started = matching[0]!;
            assert.equal(started.instanceId, instanceId);
            harness.turns.splice(harness.turns.indexOf(started), 1);
            return started;
          };

          const finishTurn = (input: {
            readonly started: (typeof harness.turns)[number];
            readonly outcome: "completed" | "failed";
            readonly assistantText?: string;
            readonly errorMessage?: string;
            readonly networkFailure?: boolean;
          }) =>
            Effect.gen(function* () {
              const { started } = input;
              const waiter = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.threadId === started.turn.threadId &&
                    event.payload.id === started.turn.runId &&
                    event.payload.status === input.outcome,
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              yield* Effect.yieldNow;
              const ts = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(`provider-turn:${started.turn.attemptId}`);
              if (input.outcome === "completed") {
                if (input.assistantText !== undefined) {
                  yield* Queue.offer(started.events, {
                    type: "turn_item.updated",
                    driver: started.driver,
                    turnItem: {
                      id: TurnItemId.make(`item:a:${started.turn.runId}`),
                      threadId: started.turn.threadId,
                      runId: started.turn.runId,
                      nodeId: started.turn.rootNodeId,
                      providerThreadId: started.turn.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 2,
                      type: "assistant_message",
                      messageId: MessageId.make(`msg:a:${started.turn.runId}`),
                      text: input.assistantText,
                      streaming: false,
                      title: null,
                      status: "completed",
                      startedAt: ts,
                      completedAt: ts,
                      updatedAt: ts,
                    },
                  });
                }
                yield* Queue.offer(started.events, {
                  type: "provider_turn.updated",
                  driver: started.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: started.turn.providerThread.id,
                    nodeId: started.turn.rootNodeId,
                    runAttemptId: started.turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: started.turn.providerTurnOrdinal,
                    status: "completed",
                    startedAt: ts,
                    completedAt: ts,
                  },
                });
                yield* Queue.offer(started.events, {
                  type: "turn.terminal",
                  driver: started.driver,
                  providerThreadId: started.turn.providerThread.id,
                  providerTurnId,
                  runOrdinal: started.turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                });
              } else {
                const failure = input.networkFailure
                  ? {
                      class: "transport_error" as const,
                      code: "network",
                      message: "Network dropped",
                      retryable: true,
                    }
                  : {
                      class: "usage_limit" as const,
                      code: "usage_limit",
                      message: input.errorMessage ?? "Limit reached",
                      retryable: true,
                      resetAt: DateTime.formatIso(DateTime.add(ts, { hours: 2 })),
                    };
                yield* Queue.offer(started.events, {
                  type: "provider_turn.updated",
                  driver: started.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: started.turn.providerThread.id,
                    nodeId: started.turn.rootNodeId,
                    runAttemptId: started.turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: started.turn.providerTurnOrdinal,
                    status: "failed",
                    startedAt: ts,
                    completedAt: ts,
                  },
                });
                yield* Queue.offer(started.events, {
                  type: "turn.terminal",
                  driver: started.driver,
                  providerThreadId: started.turn.providerThread.id,
                  providerTurnId,
                  runOrdinal: started.turn.runOrdinal,
                  failureItemOrdinal: 3,
                  status: "failed",
                  failure,
                  threadDisposition: "reusable",
                });
              }
              yield* Fiber.join(waiter);
              yield* worker.drain();
            });

          // 1. In-place restart_active recovery persists recoveryOrigin: true so a second recovery is blocked.
          const restartThread = ThreadId.make("thread:restart-active-cap");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:restart-active-cap"),
            projectId,
            threadId: restartThread,
            title: "Restart active cap test",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "agent",
            creationSource: "server",
          });
          const runningTurnWaiter = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId === restartThread &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:restart-active:1"),
            threadId: restartThread,
            messageId: MessageId.make("m:restart-active:1"),
            text: "Start work that gets held on usage limit.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          yield* Fiber.join(runningTurnWaiter);
          assert.lengthOf(harness.turns, 1);
          harness.turns.shift();
          const beforeRestart = yield* orchestrator.getThreadProjection(restartThread);
          const run1 = beforeRestart.runs[0]!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("recovery:restart-active:1"),
            threadId: restartThread,
            messageId: MessageId.make("m:recovery:restart-active:1"),
            automaticContinuationOfRunId: run1.id,
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
            text: "Continue after usage limit.",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: run1.id },
            createdBy: "user",
            creationSource: "server",
          });
          yield* worker.drain();
          const afterRestart = yield* orchestrator.getThreadProjection(restartThread);
          assert.isTrue(afterRestart.runs[0]!.recoveryOrigin);
          assert.equal(afterRestart.runs[0]!.providerInstanceId, ANTIGRAVITY_A);
          const restartHandoff = afterRestart.contextHandoffs.find(
            (h) => h.targetRunId === run1.id,
          );
          assert.isDefined(restartHandoff);
          assert.equal(restartHandoff!.strategy, "checkpoint_summary");
          assert.isUndefined(restartHandoff!.history);
          // Second recovery attempt on the same demand must hit the cap=1 guard.
          const secondRestartErr = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("recovery:restart-active:2"),
              threadId: restartThread,
              messageId: MessageId.make("m:recovery:restart-active:2"),
              automaticContinuationOfRunId: run1.id,
              modelSelection: { instanceId: ANTIGRAVITY_B, model: "gemini-4-neon" },
              text: "Second recovery attempt must be blocked.",
              attachments: [],
              dispatchMode: { type: "restart_active", targetRunId: run1.id },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.flip);
          assert.equal(secondRestartErr._tag, "OrchestratorRecoveryLimitReachedError");

          // 2. queued-run.start with respectRepoCapHold: true skips a superseded delegate.
          const parentId = ThreadId.make("thread:parent-qrs");
          const childId = ThreadId.make("thread:child-qrs");
          const scopeKey = SpawnScopeKey.make("scope:qrs-epoch");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:parent-qrs"),
            projectId,
            threadId: parentId,
            title: "Parent QRS",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:child-qrs"),
            projectId,
            threadId: childId,
            title: "Child QRS",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "agent",
            creationSource: "mcp",
          });
          const childMeta = (yield* orchestrator.getThreadProjection(childId)).thread;
          yield* events.write({
            events: [
              {
                id: EventId.make("ev:lineage:child-qrs"),
                type: "thread.metadata-updated",
                threadId: childId,
                occurredAt: now,
                payload: {
                  ...childMeta,
                  lineage: {
                    parentThreadId: parentId,
                    rootThreadId: parentId,
                    relationshipToParent: "subagent" as const,
                  },
                  forkedFrom: {
                    type: "node" as const,
                    nodeId: NodeId.make("node:qrs:old"),
                  },
                },
              },
              {
                id: EventId.make("ev:subagent:qrs-old"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("node:qrs:old"),
                  threadId: parentId,
                  runId: null,
                  parentNodeId: NodeId.make("node:parent-qrs:root"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CLAUDE_DRIVER,
                  providerInstanceId: CLAUDE_A,
                  providerThreadId: null,
                  childThreadId: childId,
                  scopeKey,
                  replacedByTaskId: NodeId.make("node:qrs:new"),
                  nativeTaskRef: null,
                  prompt: "Old delegate",
                  title: "Old delegate",
                  model: "claude-opus-4-6",
                  status: "failed",
                  result: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:child-qrs:1"),
            threadId: childId,
            messageId: MessageId.make("m:child-qrs:1"),
            text: "First delegate run.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          const qrsTurn1 = takeTurn(childId, CLAUDE_A);
          // Queue a follow-up run while run 1 is active, then fail run 1 so the queue stays held.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:child-qrs:queued"),
            threadId: childId,
            messageId: MessageId.make("m:child-qrs:queued"),
            text: "Queued work.",
            attachments: [],
            explicitQueue: true,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* finishTurn({ started: qrsTurn1, outcome: "failed" });
          const qrsProj = yield* orchestrator.getThreadProjection(childId);
          const queuedRun = qrsProj.runs.find((r) => r.status === "queued")!;
          assert.isDefined(queuedRun);
          const staleStart = {
            type: "queued-run.start",
            commandId: CommandId.make("qrs:superseded"),
            threadId: childId,
            runId: queuedRun.id,
            respectRepoCapHold: true,
          } as const;
          const skipped = yield* orchestrator.dispatch(staleStart);
          assert.isTrue(
            skipped.storedEvents.some(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "system_notice" &&
                event.payload.message.includes("newer task"),
            ),
          );
          const replay = yield* orchestrator.dispatch(staleStart);
          assert.isTrue(replay.replayed);
          yield* worker.drain();
          assert.isFalse(harness.turns.some(({ turn }) => turn.threadId === childId));
          const qrsAfter = yield* orchestrator.getThreadProjection(childId);
          assert.equal(qrsAfter.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
          assert.isNull(qrsAfter.thread.settledOverride);

          // 3. Multi-step cross-provider recovery: run 1 on Claude -> run 2 on Antigravity A ->
          // recovery onto Antigravity B (same driver as activeProviderThread, but covered runs include Claude)
          // must still produce a compact checkpoint_summary with 0 raw transcript messages.
          const multiStepThread = ThreadId.make("thread:multi-step-cross-provider");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:multi-step"),
            projectId,
            threadId: multiStepThread,
            title: "Multi-step cross-provider",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:multi-step:1"),
            threadId: multiStepThread,
            messageId: MessageId.make("m:multi-step:1"),
            text: "Run 1 on Claude produces raw Claude transcript.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* finishTurn({
            started: takeTurn(multiStepThread, CLAUDE_A),
            outcome: "completed",
            assistantText: "RAW_CLAUDE_TRANSCRIPT_SECRET",
          });
          // Run 2 (normal user turn) switches to Antigravity A and fails.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:multi-step:2"),
            threadId: multiStepThread,
            messageId: MessageId.make("m:multi-step:2"),
            modelSelection: { instanceId: ANTIGRAVITY_A, model: "gemini-4-neon" },
            text: "Run 2 on Antigravity A fails on usage limit.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* finishTurn({
            started: takeTurn(multiStepThread, ANTIGRAVITY_A),
            outcome: "failed",
            errorMessage: "Antigravity A limit reached",
          });
          const msProjBefore = yield* orchestrator.getThreadProjection(multiStepThread);
          const msRun2 = msProjBefore.runs[1]!;
          assert.equal(msRun2.providerInstanceId, ANTIGRAVITY_A);
          assert.equal(msRun2.status, "failed");
          // Recovery fails over from Antigravity A to Antigravity B (same driver, different instance,
          // coveredRuns still includes run 1 on claudeAgent).
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("recovery:multi-step:3"),
            threadId: multiStepThread,
            messageId: MessageId.make("m:recovery:multi-step:3"),
            automaticContinuationOfRunId: msRun2.id,
            modelSelection: { instanceId: ANTIGRAVITY_B, model: "gemini-4-neon" },
            text: "Continue on Antigravity B.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "server",
          });
          const pending = (yield* orchestrator.getThreadProjection(multiStepThread)).runs[2]!;
          assert.isDefined(pending.memoryAdmission);
          assert.isUndefined(pending.memoryAdmission?.admittedAt);
          yield* orchestrator.dispatch({
            type: "run.memory-admit",
            commandId: CommandId.make("admit:multi-step:3"),
            threadId: multiStepThread,
            runId: pending.id,
          });
          yield* worker.drain();
          const msTurn3 = takeTurn(multiStepThread, ANTIGRAVITY_B);
          assert.equal(msTurn3.turn.runId, pending.id);
          assert.notInclude(msTurn3.turn.message.text, "RAW_CLAUDE_TRANSCRIPT_SECRET");
          const msProjAfter = yield* orchestrator.getThreadProjection(multiStepThread);
          const msRun3 = msProjAfter.runs[2]!;
          const msHandoff = msProjAfter.contextHandoffs.find((h) => h.targetRunId === msRun3.id);
          assert.isDefined(msHandoff);
          assert.equal(msHandoff!.strategy, "checkpoint_summary");
          assert.isUndefined(msHandoff!.history);
          assert.notInclude(msHandoff!.summaryText, "RAW_CLAUDE_TRANSCRIPT_SECRET");
          assert.include(msHandoff!.summaryText, "Original goal:");
          assert.include(msHandoff!.summaryText, "Latest request: Run 2 on Antigravity A");

          const threadId = ThreadId.make("thread:queued-same-instance");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:queued-same"),
            projectId,
            threadId,
            title: "Queued recovery after a provider switch",
            modelSelection: { instanceId: CLAUDE_A, model: "claude-opus-4-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: harness.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const startUserTurn = (index: number, instanceId: ProviderInstanceId) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`msg:queued-same:${index}`),
                threadId,
                messageId: MessageId.make(`m:queued-same:${index}`),
                modelSelection: {
                  instanceId,
                  model: instanceId === CLAUDE_A ? "claude-opus-4-6" : "gpt-5.4",
                },
                text: `User request ${index}`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              return takeTurn(threadId, instanceId);
            });
          yield* finishTurn({
            started: yield* startUserTurn(1, CLAUDE_A),
            outcome: "completed",
            assistantText: "Claude answer",
          });
          const failed = yield* startUserTurn(2, CODEX_A);
          yield* finishTurn({ started: failed, outcome: "failed", networkFailure: true });
          const active = yield* startUserTurn(3, CODEX_A);
          assert.equal(active.turn.providerThread.id, failed.turn.providerThread.id);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("recovery:queued-same"),
            threadId,
            messageId: MessageId.make("m:recovery:queued-same"),
            automaticContinuationOfRunId: failed.turn.runId,
            text: "Continue.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "server",
          });
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          assert.equal(queued.status, "queued");
          assert.equal(queued.providerInstanceId, CODEX_A);
          yield* finishTurn({
            started: active,
            outcome: "completed",
            assistantText: "Codex answer",
          });
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const resumed = takeTurn(threadId, CODEX_A);
          assert.equal(resumed.turn.runId, queued.id);
          assert.equal(resumed.turn.providerThread.id, active.turn.providerThread.id);
          assert.deepEqual(
            resumed.turn.providerThread.nativeThreadRef,
            active.turn.providerThread.nativeThreadRef,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
