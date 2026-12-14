import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { AUTH_REFRESH_FAILURE_COOLDOWN_MS } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { NO_CREDIT_ACCESS } from "./PrepaidCreditSpend.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CONTINUE_PROMPT } from "./RestartContinuation.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  evidenceKey,
  makeDispatchRecorder,
  recordDispatchFailure,
  recordStopDecision,
} from "./StopDecisionEvidence.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  limitFailoverCommand,
  limitRecoveryCommand,
  limitRecoveryTarget,
  limitResumeNotBeforeMs,
  resumeBackoffMs,
  resetCreditResumeCommand,
  signedInResumeCommand,
  signedOutFailoverCommand,
} from "./UsageLimitRecoveryWorker.ts";

const now = Date.parse("2026-10-29T12:00:00.000Z");
const resetAt = "2026-10-30T12:00:00.000Z";
const projectId = ProjectId.make("project:failover");
const runId = RunId.make("run:failover");
const claude = ProviderDriverKind.make("claudeAgent");

const provider = (instanceId: string, overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: claude,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-29T11:59:00.000Z",
  models: [
    {
      slug: "claude-opus-4-1",
      name: "Claude Opus 4.1",
      aliases: ["opus"],
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const model = (slug: string, name: string) => ({
  slug,
  name,
  isCustom: false,
  capabilities: null,
});

const thread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
  id: ThreadId.make("thread:failover"),
  projectId,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  latestRunProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "opus",
    options: [{ id: "effort", value: "high" }],
  },
  status: "failed",
  lastErrorClass: "usage_limit",
  latestRunId: runId,
  usageLimitResetAt: resetAt,
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
  latestRunCompletedAt: DateTime.makeUnsafe(now - 1_000),
  updatedAt: DateTime.makeUnsafe(now - 1_000),
  limitRecovery: null,
  snoozedUntil: null,
};

// "Hide limited threads until the limit resets" snoozed this stop until its reset.
const hiddenUntilReset: ProjectionStore.ProjectionLimitRecoveryCandidate = {
  ...thread,
  limitRecovery: { runId, resetAt, autoResume: true, snooze: true, snoozeBySettings: true },
  snoozedUntil: DateTime.makeUnsafe(Date.parse(resetAt)),
};
// The same snooze picked by the person holds the thread until it wakes.
const snoozedUntilResetByPerson = {
  limitRecovery: { runId, resetAt, autoResume: true, snooze: true },
  snoozedUntil: DateTime.makeUnsafe(Date.parse(resetAt)),
};

// With auto-resume off in settings, the arm that hid the stop left auto-resume unset.
const hiddenWithoutAutoResume: ProjectionStore.ProjectionLimitRecoveryCandidate = {
  ...hiddenUntilReset,
  limitRecovery: {
    runId,
    resetAt,
    autoResume: false,
    autoResumeUnset: true,
    snooze: true,
    snoozeBySettings: true,
  },
};
// Waking a hidden stop early keeps auto-resume as the arm left it.
const wokenWithoutAutoResume: ProjectionStore.ProjectionLimitRecoveryCandidate = {
  ...thread,
  limitRecovery: { runId, resetAt, autoResume: false, autoResumeUnset: true, snooze: false },
};
// A Stop that landed after the arm, before anything recorded it on the thread.
const stoppedAfterArm = { ...hiddenWithoutAutoResume, latestRunStopRequested: true };

const heldAttemptId = RunAttemptId.make("attempt:held");
// Claude holds this turn open until the reset instead of stopping it.
const heldThread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
  ...thread,
  status: "running",
  heldAttemptId,
  latestRunCompletedAt: null,
};

const providers = [
  provider("claudeAgent"),
  provider("claude_limited"),
  provider("claude_exhausted", {
    usageLimits: {
      checkedAt: "2026-10-29T11:59:00.000Z",
      windows: [
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100, resetsAt: resetAt },
      ],
    },
  }),
  provider("claude_signed_out", { auth: { status: "unauthenticated" } }),
  provider("claude_project_off"),
  provider("claude_second"),
  provider("claude_first"),
  provider("codex", { driver: ProviderDriverKind.make("codex") }),
];

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: Object.fromEntries(
    providers
      .filter((candidate) => candidate.instanceId.startsWith("claude_"))
      .map((candidate) => [candidate.instanceId, { driver: claude }]),
  ),
  providerInstanceFailoverOrder: [
    "codex",
    "claude_project_off",
    "claude_limited",
    "claude_exhausted",
    "claude_signed_out",
    "claude_first",
  ].map((instanceId) => ProviderInstanceId.make(instanceId)),
  projectSettingsOverrides: {
    [projectId]: {
      providerInstances: { [ProviderInstanceId.make("claude_project_off")]: { enabled: false } },
    },
  },
};

const failover = (overrides: Partial<Parameters<typeof limitFailoverCommand>[0]> = {}) =>
  limitFailoverCommand({
    mcpSignInsNeeded: new Map(),
    thread,
    settings,
    providers,
    recordedLimits: new Map([
      [
        ProviderInstanceId.make("claude_limited"),
        [{ resetAt: null, refusedAt: "2026-10-29T11:00:00Z" }],
      ],
    ]),
    nowMs: now,
    ...overrides,
  });

describe("limitFailoverCommand", () => {
  it("captures the eligible accounts and exclusions at the stop without account labels", () => {
    const { evidence, command } = UsageLimitRecoveryWorker.limitFailoverDecision({
      settings,
      thread,
      providers: [
        ...Array.from({ length: 65 }, (_, i) => provider("off-" + i, { enabled: false })),
        ...providers,
      ],
      recordedLimits: new Map([
        [
          ProviderInstanceId.make("claude_limited"),
          [{ resetAt, refusedAt: "2026-10-29T11:00:00Z" }],
        ],
      ]),
      mcpSignInsNeeded: new Map(),
      nowMs: now,
    });
    assert.equal(command?.modelSelection?.instanceId, "claude_first");
    assert.isTrue(evidence.candidates.some((candidate) => candidate.reason === "eligible"));
    assert.isTrue(
      evidence.candidates.some((candidate) => candidate.reason === "account_unavailable"),
    );
    assert.isAbove(evidence.omitted, 0);
    assert.isTrue(
      evidence.candidates.some(
        (candidate) => candidate.id === evidence.selected && candidate.reason === "eligible",
      ),
    );
    assert.notInclude(JSON.stringify(evidence), "claude");
  });

  it("continues on the first account of the same driver that can still run", () => {
    assert.deepEqual(failover(), {
      type: "message.dispatch",
      commandId: CommandId.make("limit-failover:thread:failover:run:failover:claude_first"),
      messageId: MessageId.make("limit-failover:thread:failover:run:failover:claude_first"),
      threadId: thread.id,
      manualContinuationOfRunId: runId,
      automaticContinuationOfRunId: runId,
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_first"),
        model: "claude-opus-4-1",
        options: [{ id: "effort", value: "high" }],
      },
      text: "Continue where you left off.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    });
    // A stop already waiting to resume at its reset moves once an account has room.
    assert.equal(
      failover({ thread: { ...thread, limitRecovery: { runId, resetAt, autoResume: true } } })
        ?.modelSelection?.instanceId,
      ProviderInstanceId.make("claude_first"),
    );
    // So does one hidden until its reset, with or without auto-resume; continuing it wakes it.
    for (const hidden of [hiddenUntilReset, hiddenWithoutAutoResume, wokenWithoutAutoResume]) {
      assert.equal(
        failover({ thread: hidden })?.modelSelection?.instanceId,
        ProviderInstanceId.make("claude_first"),
      );
    }
    // Unlisted accounts follow the saved order.
    assert.deepEqual(
      failover({
        providers: providers.filter((candidate) => candidate.instanceId !== "claude_first"),
      })?.modelSelection?.instanceId,
      ProviderInstanceId.make("claude_second"),
    );
  });

  it.each([
    [
      "auto-resume was cancelled for the stop",
      { limitRecovery: { runId, resetAt, autoResume: false } },
    ],
    ["the thread was stopped after the arm", stoppedAfterArm],
    ["the limit has reset", { usageLimitResetAt: "2026-10-29T11:00:00.000Z" }],
    [
      "the thread moved to another account",
      { latestRunProviderInstanceId: ProviderInstanceId.make("claude_first") },
    ],
    ["the limit resets within minutes", { usageLimitResetAt: "2026-10-29T12:04:00.000Z" }],
    ["the thread is snoozed", { snoozedUntil: DateTime.makeUnsafe(Date.parse(resetAt)) }],
    ["the person snoozed it until the reset", snoozedUntilResetByPerson],
    [
      "a held turn resets within minutes",
      { ...heldThread, usageLimitResetAt: "2026-10-29T12:04:00.000Z" },
    ],
    ["a held turn is snoozed", { ...heldThread, snoozedUntil: DateTime.makeUnsafe(now + 60_000) }],
    ["a running turn is not held", { status: "running", latestRunCompletedAt: null }],
  ] as const)("keeps the thread in place when %s", (_, overrides) => {
    assert.isNull(failover({ thread: { ...thread, ...overrides } }));
  });

  it("moves a started Auto thread to another provider when all accounts of its provider are limited, while keeping pinned threads on their provider", () => {
    const codexAccount = provider("codex", {
      driver: ProviderDriverKind.make("codex"),
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "GPT-6.2 Astra",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [{ id: "xhigh", label: "Extra high" }],
              },
            ],
          },
        },
      ],
      usageLimits: {
        checkedAt: "2026-10-29T11:59:00.000Z",
        windows: [
          { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20, resetsAt: resetAt },
        ],
      },
    });
    const limitedProviders = [provider("claudeAgent"), codexAccount];
    // Pinned thread does not cross providers.
    assert.isNull(failover({ providers: limitedProviders }));
    // Started Auto thread (via quotaAwareAuto) moves to Codex and keeps Auto enabled.
    const autoMoved = failover({
      providers: limitedProviders,
      thread: {
        ...thread,
        modelSelection: { ...thread.modelSelection, quotaAwareAuto: true },
      },
    });
    assert.deepEqual(autoMoved?.modelSelection, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-astra",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
      quotaAwareAuto: true,
    });
    // Legacy started Auto thread (via autoRouteOwnerRunId) also moves across providers.
    const ownerMoved = failover({
      providers: limitedProviders,
      thread: {
        ...thread,
        autoRouteOwnerRunId: runId,
      },
    });
    assert.deepEqual(ownerMoved?.modelSelection, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-astra",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
      quotaAwareAuto: true,
    });
    // Same-provider plan account still comes before crossing providers.
    const sameProviderPlan = failover({
      providers: [provider("claudeAgent"), provider("claude_first"), codexAccount],
      thread: {
        ...thread,
        modelSelection: { ...thread.modelSelection, quotaAwareAuto: true },
      },
    });
    assert.equal(
      sameProviderPlan?.modelSelection?.instanceId,
      ProviderInstanceId.make("claude_first"),
    );
    assert.isTrue(sameProviderPlan?.modelSelection?.quotaAwareAuto);
  });

  it.each([
    [undefined, "claude-opus-5-5"],
    [{ capabilityTier: "standard" }, "claude-sonnet-5-5"],
    [{ capabilityTier: "standard", minTier: "deep" }, "claude-opus-5-5"],
  ] as const)("moves a limited Auto thread that asked for %o to %s", (routingConstraints, slug) => {
    const codexId = ProviderInstanceId.make("codex");
    const move = failover({
      providers: [
        provider("codex", {
          driver: ProviderDriverKind.make("codex"),
          models: [model("gpt-6.3-astra", "GPT-6.3 Astra")],
        }),
        provider("claudeAgent", {
          models: [
            model("claude-opus-5-5", "Claude Opus 5.5"),
            model("claude-sonnet-5-5", "Claude Sonnet 5.5"),
          ],
          usageLimits: {
            checkedAt: "2026-10-29T11:59:00.000Z",
            windows: [
              { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20, resetsAt: resetAt },
            ],
          },
        }),
      ],
      thread: {
        ...thread,
        providerInstanceId: codexId,
        latestRunProviderInstanceId: codexId,
        modelSelection: { instanceId: codexId, model: "gpt-6.3-astra", quotaAwareAuto: true },
        ...(routingConstraints && { routingConstraints }),
      },
    });
    assert.equal(move?.modelSelection?.model, slug);
  });

  it("restarts a held turn on the first account that can still run", () => {
    const command = failover({ thread: heldThread });
    assert.deepEqual(command?.dispatchMode, { type: "restart_active", targetRunId: runId });
    assert.equal(command?.modelSelection?.instanceId, ProviderInstanceId.make("claude_first"));
    assert.isUndefined(command?.manualContinuationOfRunId);
    // Each hold of the same run is its own switch, so a later hold is not taken as a repeat.
    assert.equal(
      command?.commandId,
      CommandId.make("limit-failover:thread:failover:run:failover:attempt:held:claude_first"),
    );
  });

  it.each(["apiKey", "bedrock"])("never continues on a %s account", (type) => {
    assert.isNull(
      failover({
        providers: providers.map((candidate) =>
          candidate.instanceId.startsWith("claude_")
            ? { ...candidate, auth: { status: "authenticated", type } }
            : candidate,
        ),
      }),
    );
  });

  it.each([
    ["stopped", thread],
    ["held", heldThread],
  ] as const)("keeps a %s thread in place when every other account is out", (_, candidate) => {
    assert.isNull(
      failover({
        thread: candidate,
        recordedLimits: new Map(
          ["claude_limited", "claude_second", "claude_first"].map((instanceId) => [
            ProviderInstanceId.make(instanceId),
            [{ resetAt: null, refusedAt: "2026-10-29T11:00:00Z" }],
          ]),
        ),
      }),
    );
  });
});

describe("Antigravity per-meter recovery sweep (AB#7597)", () => {
  const antigravity = ProviderDriverKind.make("antigravity");
  const agMain = ProviderInstanceId.make("antigravity_asd");
  const agSpare = ProviderInstanceId.make("antigravity_akucheri");
  const agModels: ServerProvider["models"] = [
    model("gemini-4-neon", "Gemini 4 Neon"),
    model("claude-opus-5-5", "Claude Opus 5.5"),
  ];
  const agThread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    ...thread,
    providerInstanceId: agMain,
    latestRunProviderInstanceId: agMain,
    latestRunModel: "claude-opus-5-5",
    modelSelection: { instanceId: agMain, model: "claude-opus-5-5" },
  };
  const thirdPartyOut = { resetAt, refusedAt: "2026-10-29T11:00:00Z", modelScope: "third-party" };

  it("moves a third-party-limited Antigravity chat to another Antigravity account with room", () => {
    const command = limitFailoverCommand({
      mcpSignInsNeeded: new Map(),
      thread: agThread,
      settings: {
        ...settings,
        failoverLimitedThreads: true,
        providerInstanceFailoverOrder: [agMain, agSpare],
        providerInstances: {
          [agMain]: { driver: antigravity, enabled: true },
          [agSpare]: { driver: antigravity, enabled: true },
        },
      },
      providers: [agMain, agSpare].map((instanceId) =>
        provider(instanceId, { driver: antigravity, models: agModels }),
      ),
      recordedLimits: new Map([[agMain, [thirdPartyOut]]]),
      nowMs: now,
    });
    assert.include(command?.modelSelection, { instanceId: agSpare, model: "claude-opus-5-5" });
  });
});

describe("limitRecoveryTarget", () => {
  const claudeAgent = ProviderInstanceId.make("claudeAgent");
  // Claude held only Fable on this account until its weekly reset.
  const stopped: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    ...thread,
    modelSelection: { instanceId: claudeAgent, model: "claude-fable-5-2", quotaAwareAuto: true },
    latestRunModel: "claude-fable-5-2",
    limitRecovery: { runId, resetAt, autoResume: true },
  };
  const fableHold = { resetAt, refusedAt: "2026-10-29T11:00:00Z", modelScope: "fable" };
  const autoRouted = ProviderInstanceId.make("claude_b");
  const named: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    ...stopped,
    modelSelection: { instanceId: claudeAgent, model: "claude-fable-5-2" },
  };
  const recoveryTarget = (overrides: Partial<Parameters<typeof limitRecoveryTarget>[0]> = {}) =>
    limitRecoveryTarget({
      mcpSignInsNeeded: new Map(),
      thread: stopped,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [
        provider("claudeAgent", {
          models: [
            model("claude-fable-5-2", "Claude Fable 5.2"),
            model("claude-opus-5-5", "Claude Opus 5.5"),
          ],
        }),
      ],
      recordedLimits: new Map([[claudeAgent, [fableHold]]]),
      nowMs: now,
      ...overrides,
    });

  it.each([
    ["the Auto thread ran the held model", {}],
    ["the thread names the held model", { thread: named }],
    [
      // Claude gave no reset, so the five-hour hold since 06:00 was a guess that has passed.
      "a hold with a guessed end",
      {
        thread: named,
        recordedLimits: new Map([
          [claudeAgent, [{ resetAt: null, refusedAt: "2026-10-29T06:00:00Z" }]],
        ]),
      },
    ],
  ] as const)("waits for a lift where it stopped when %s", (_, overrides) => {
    const target = recoveryTarget(overrides);
    assert.equal(target?.roomAtMs, Infinity);
    assert.isNull(
      limitRecoveryCommand("thread" in overrides ? named : stopped, true, now, false, target),
    );
  });

  it.each([
    ["its hold lifted", new Map()],
    [
      "only another model is held",
      new Map([[claudeAgent, [{ ...fableHold, modelScope: "opus" }]]]),
    ],
  ] as const)("resumes where it stopped before the reset when %s", (_, recordedLimits) => {
    const target = recoveryTarget({ thread: named, recordedLimits });
    assert.deepInclude(limitRecoveryCommand(named, true, now, false, target), {
      type: "message.dispatch",
      commandId: CommandId.make(
        "limit-resume:thread:failover:run:failover:1793361600000:legacy:claudeAgent:claude-fable-5-2",
      ),
      modelSelection: named.modelSelection,
      usageLimitContinuationOfRunId: runId,
    });
  });

  it("moves a pay-per-use thread to a plan account only when the reset is more than minutes away", () => {
    const models = [model("claude-opus-5-5", "Claude Opus 5.5")];
    const apiBilled = provider("claudeAgent", {
      models,
      billingKind: "payPerUse",
      auth: { status: "authenticated", type: "apiKey" },
      payPerUse: {
        balanceState: "available",
        linkedPlanInstanceId: ProviderInstanceId.make("claude_first"),
        grantUsd: 50,
        meteringStartedAt: "2026-09-01T00:00:00.000Z",
        unpricedUsage: false,
        cycleStart: "2026-10-01T00:00:00.000Z",
        cycleEnd: "2026-11-30T00:00:00.000Z",
        estimatedRemainingUsd: 46.5,
        checkedAt: "2026-10-29T11:59:00.000Z",
        spendUsd: 3.5,
        spendSource: "metered",
      },
    });
    const accountWide = (resetIso: string) =>
      recoveryTarget({
        thread: {
          ...stopped,
          modelSelection: { instanceId: claudeAgent, model: "claude-opus-5-5" },
          latestRunModel: "claude-opus-5-5",
          usageLimitResetAt: resetIso,
          limitRecovery: { runId, resetAt: resetIso, autoResume: true },
        },
        settings: { ...settings, failoverLimitedThreads: true },
        providers: [apiBilled, provider("claude_first", { models })],
        recordedLimits: new Map([
          [claudeAgent, [{ resetAt: resetIso, refusedAt: "2026-10-29T11:00:00Z" }]],
        ]),
      });
    assert.isNull(accountWide("2026-10-29T12:04:00.000Z"));
    assert.equal(
      accountWide(resetAt)?.selection.instanceId,
      ProviderInstanceId.make("claude_first"),
    );
  });

  const sweepLayer = (input: {
    readonly credit?: boolean;
    readonly candidate: ProjectionStore.ProjectionLimitRecoveryCandidate;
    readonly limits: () => ReadonlyMap<
      ProviderInstanceId,
      ReadonlyArray<ProjectionStore.RecordedUsageLimit>
    >;
    readonly dispatched: Queue.Queue<OrchestrationV2ServerCommand>;
    readonly sweeps?: Queue.Queue<number>;
    /** Offered when a sweep that did not act looks for its next wake time. */
    readonly idle?: Queue.Queue<void>;
    readonly signedOut?: ReadonlyArray<ProjectionStore.ProjectionSignedOutCandidate>;
    readonly settings?: Partial<typeof DEFAULT_SERVER_SETTINGS>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly creditAccess?: AccountRouting.AccountRouting["Service"]["creditAccess"];
    /**
     * After recording its route, thread management refuses the routed account as disabled, or
     * fails as the orchestrator does when a Stop reached the run first.
     */
    readonly reject?: "refused" | "failed";
  }) =>
    UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getSignedOutCandidates: () => Effect.succeed(input.signedOut ?? []),
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) =>
                  input.sweeps === undefined ? Effect.void : Queue.offer(input.sweeps, nowMs - now),
                ),
                Effect.as([input.candidate]),
              ),
            getUsageLimitedProviderInstances: () => Effect.sync(input.limits),
            getLimitRecoveryWakeAt: () =>
              (input.idle === undefined ? Effect.void : Queue.offer(input.idle, undefined)).pipe(
                Effect.as(Date.parse(resetAt)),
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            // Auto routing moves every continuation that names no account to `autoRouted`.
            dispatch: (command, recorder) => {
              const routed =
                command.type === "message.dispatch"
                  ? (command.modelSelection?.instanceId ?? autoRouted)
                  : autoRouted;
              return Effect.gen(function* () {
                if (recorder) {
                  yield* recorder.route(evidenceKey(routed), {
                    candidates: [{ id: evidenceKey(routed), reason: "eligible" }],
                    omitted: 0,
                  });
                }
                yield* Queue.offer(input.dispatched, command);
                if (input.reject === "refused") {
                  return yield* new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                    projectId: stopped.projectId,
                    instanceId: routed,
                  });
                }
                if (input.reject === "failed") {
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "The thread was stopped, or its automatic continuation was turned off.",
                  });
                }
                return {} as never;
              });
            },
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              redeemUsageResets: input.credit ?? false,
              autoResumeLimitedThreads: true,
              failoverLimitedThreads: false,
              ...input.settings,
            }),
            streamChanges: Stream.never,
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(
              input.providers ?? [
                provider("claudeAgent", {
                  models: [
                    model("claude-fable-5-2", "Claude Fable 5.2"),
                    model("claude-opus-5-5", "Claude Opus 5.5"),
                  ],
                }),
              ],
            ),
            streamChanges: Stream.never,
          }),
          Layer.mock(AccountRouting.AccountRouting)({
            releaseAllowedHolds: Effect.succeed(false),
            creditAccess: input.creditAccess ?? (() => Effect.succeed(NO_CREDIT_ACCESS)),
          }),
        ),
      ),
    );

  it.effect.each(["reset_credit_room", "reset_elapsed", "early_resume_room"] as const)(
    "records the account and qualification at the %s decision",
    (reason) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(reason === "reset_elapsed" ? Date.parse(resetAt) : now);
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const layer = sweepLayer({
          candidate: stopped,
          dispatched,
          limits: () => new Map(),
          credit: reason === "reset_credit_room",
        });
        yield* Effect.gen(function* () {
          yield* Queue.take(dispatched);
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(
            yield* sql`SELECT snapshot ->> 'reason' AS reason, snapshot ->> 'selected' AS planned,
            selected_key = snapshot ->> '$.dispatch.selected' AS dispatched, selected_key, outcome
            FROM usage_stop_decisions WHERE request_key IS NOT NULL`,
            [
              {
                reason,
                // An elapsed reset cannot know its account until Auto routing picks one.
                planned: reason === "reset_elapsed" ? null : evidenceKey(claudeAgent),
                dispatched: 1,
                // The record holds where the dispatch ran, not where the worker planned it.
                selected_key: evidenceKey(
                  reason === "early_resume_room" ? claudeAgent : autoRouted,
                ),
                outcome: "planned",
              },
            ],
          );
        }).pipe(Effect.provide(Layer.merge(layer, SqlitePersistence.layerMemory)));
      }),
  );

  it.effect("a failed evidence write never fails the continuation it describes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const input = {
        source: runId,
        heldAttempt: undefined,
        command: null,
        nowMs: now,
        evidence: { reason: "reset_elapsed" as const, candidates: [], omitted: 0, selected: null },
      };
      const command = limitRecoveryCommand(stopped, true, Date.parse(resetAt));
      assert(command?.type === "message.dispatch");
      const routed = makeDispatchRecorder({ ...input, command }, sql);
      yield* routed.route(null, { candidates: [], omitted: 0 });
      assert.isDefined(routed.decisionKey());
      yield* sql`DROP TABLE usage_stop_decisions`;
      // The continuation already committed; its outcome update must not fail it.
      yield* routed.committed([]);
      assert.isUndefined(yield* recordStopDecision(input));
      yield* recordDispatchFailure("missing", "refused");
      const unrecorded = makeDispatchRecorder({ ...input, command }, sql);
      yield* unrecorded.route(null, { candidates: [], omitted: 0 });
      assert.isUndefined(unrecorded.decisionKey());
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each(["refused", "failed"] as const)(
    "records a routed elapsed reset that thread management rejects as %s",
    (reject) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(resetAt));
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const sweeps = yield* Queue.unbounded<number>();
        const layer = sweepLayer({
          candidate: stopped,
          dispatched,
          sweeps,
          limits: () => new Map(),
          reject,
        });
        yield* Effect.gen(function* () {
          yield* Queue.take(sweeps);
          yield* Queue.take(dispatched);
          // The next sweep starts only after this one has recorded its outcome.
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(sweeps);
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(
            yield* sql`SELECT selected_key, outcome FROM usage_stop_decisions
            WHERE snapshot ->> 'reason' = 'reset_elapsed'`,
            [{ selected_key: evidenceKey(autoRouted), outcome: reject }],
          );
          // No attempt ran, so the stop proves nothing about the account it was routed to.
          assert.deepEqual(
            yield* sql`SELECT classification FROM usage_stop_replay WHERE source_key = ${evidenceKey(runId)}`,
            [{ classification: "unknown" }],
          );
        }).pipe(Effect.provide(Layer.merge(layer, SqlitePersistence.layerMemory)));
      }),
  );

  it.effect("separates a held attempt and a later terminal stop on the same run", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const input = {
        source: runId,
        command: null,
        nowMs: now,
        evidence: {
          reason: "switching_disabled" as const,
          candidates: [],
          omitted: 0,
          selected: null,
        },
      };
      yield* sql`INSERT INTO usage_stop_decisions
        (decision_key, source_key, snapshot, observed_ms)
        VALUES ('historical', ${evidenceKey(runId)}, '{"reason":"switching_disabled"}', ${now - 1})`;
      yield* recordStopDecision({ ...input, heldAttempt: heldAttemptId });
      yield* recordStopDecision({
        ...input,
        heldAttempt: undefined,
        nowMs: now + 1,
        evidence: { ...input.evidence, reason: "no_actionable_reset" },
      });
      assert.deepEqual(
        yield* sql`SELECT classification, decisions FROM usage_stop_replay
          WHERE source_key = ${evidenceKey(runId)} ORDER BY first_observed_ms`,
        [
          { classification: "unknown", decisions: 1 },
          { classification: "pinned", decisions: 1 },
          { classification: "unknown", decisions: 1 },
        ],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  const fableAccount = (instanceId: string, driver = claude) =>
    provider(instanceId, { driver, models: [model("claude-fable-5-2", "Claude Fable 5.2")] });
  // Stops that dispatch nothing replay from the decision the sweep recorded about them.
  it.effect.each([
    {
      name: "every other account of its driver is limited",
      classification: "exhausted",
      candidate: named,
      providers: [fableAccount("claudeAgent"), fableAccount("claude_b")],
      limited: [claudeAgent, autoRouted],
      failover: true,
    },
    {
      name: "account switching is off",
      classification: "pinned",
      candidate: named,
      providers: [fableAccount("claudeAgent"), fableAccount("claude_b")],
      limited: [claudeAgent],
      failover: false,
    },
    {
      name: "only accounts of another driver remain",
      classification: "pinned",
      candidate: named,
      providers: [
        fableAccount("claudeAgent"),
        fableAccount("codex", ProviderDriverKind.make("codex")),
      ],
      limited: [claudeAgent],
      failover: true,
    },
    {
      name: "another account could not run its model",
      classification: "unknown",
      candidate: named,
      providers: [fableAccount("claudeAgent"), provider("claude_b", { models: [] })],
      limited: [claudeAgent],
      failover: true,
    },
    {
      name: "the sweep only observed it",
      classification: "unknown",
      candidate: { ...named, observationOnly: true as const },
      providers: [fableAccount("claudeAgent"), fableAccount("claude_b")],
      limited: [claudeAgent],
      failover: true,
    },
  ])("replays a stop where $name as $classification", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const idle = yield* Queue.unbounded<void>();
      const layer = sweepLayer({
        candidate: scenario.candidate,
        dispatched,
        idle,
        providers: scenario.providers,
        limits: () => new Map(scenario.limited.map((id) => [id, [fableHold]])),
        settings: {
          failoverLimitedThreads: scenario.failover,
          providerInstances: { [autoRouted]: { driver: claude } },
        },
      });
      yield* Effect.gen(function* () {
        yield* Queue.take(idle);
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(
          yield* sql`SELECT classification, decisions, attributable_lost_tokens
            FROM usage_stop_replay WHERE source_key = ${evidenceKey(runId)}`,
          [
            {
              classification: scenario.classification,
              decisions: 1,
              attributable_lost_tokens: null,
            },
          ],
        );
        assert.equal(yield* Queue.size(dispatched), 0);
      }).pipe(Effect.provide(Layer.merge(layer, SqlitePersistence.layerMemory)));
    }),
  );

  it.effect("a sweep resumes it where it stopped within a minute of its hold lifting", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const sweeps = yield* Queue.unbounded<number>();
      let limits: ReadonlyMap<
        ProviderInstanceId,
        ReadonlyArray<ProjectionStore.RecordedUsageLimit>
      > = new Map([[claudeAgent, [fableHold]]]);
      const layer = sweepLayer({ candidate: named, limits: () => limits, dispatched, sweeps });
      yield* Effect.gen(function* () {
        assert.equal(yield* Queue.take(sweeps), 0);
        // A run on the account got an answer: the hold is gone, but no event says so.
        limits = new Map();
        yield* TestClock.adjust("1 minute");
        const command = yield* Queue.take(dispatched);
        assert(command.type === "message.dispatch");
        assert.equal(command.usageLimitContinuationOfRunId, runId);
        assert.deepEqual(command.modelSelection, named.modelSelection);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a sweep continues a chat a rejected login stopped with account switching off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const layer = sweepLayer({
        candidate: named,
        limits: () => new Map([[claudeAgent, [fableHold]]]),
        dispatched,
        signedOut: [signedOutThread],
      });
      yield* Effect.gen(function* () {
        const command = yield* Queue.take(dispatched);
        assert(command.type === "message.dispatch");
        assert.equal(command.commandId, `signed-in-resume:${signedOutThread.id}:${runId}`);
      }).pipe(Effect.provide(layer));
    }),
  );

  describe("a thread the user allowed prepaid credits", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const paid = ProviderInstanceId.make("codex_paid");
    const spare = ProviderInstanceId.make("codex_spare");
    const gpt = "gpt-5.5";
    // Codex stopped it mid-turn when the plan ran out; Try again has since lifted that hold.
    const onPaid: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      ...named,
      providerInstanceId: paid,
      latestRunProviderInstanceId: paid,
      modelSelection: { instanceId: paid, model: gpt },
      latestRunModel: gpt,
    };
    const planUsedUp = (instanceId: ProviderInstanceId) =>
      provider(instanceId, {
        driver: codexDriver,
        models: [model(gpt, "GPT-5.5")],
        usageLimits: codexRateLimitsToLimits({
          checkedAt: "2026-10-29T11:59:00.000Z",
          read: {
            rateLimits: {
              planType: "plus",
              primary: { usedPercent: 10, windowDurationMins: 300 },
              secondary: {
                usedPercent: 100,
                windowDurationMins: 10_080,
                resetsAt: Date.parse(resetAt) / 1000,
              },
              credits: { balance: "25.00", hasCredits: true, unlimited: false },
            },
            ordinaryUsageAllowed: false,
          },
        }),
      });
    const allowedOnBoth = (failoverLimitedThreads: boolean) => ({
      failoverLimitedThreads,
      providerInstanceFailoverOrder: [paid, spare],
      providerInstances: Object.fromEntries(
        [paid, spare].map((id) => [
          id,
          {
            driver: codexDriver,
            config: { spendCredits: { capCredits: 3000, threadIds: [onPaid.id] } },
          },
        ]),
      ),
    });

    it.effect.each([
      {
        name: "resumes it on them where it stopped, before the plan resets",
        switching: false,
        providers: [planUsedUp(paid)],
        limits: new Map(),
        expected: {
          commandId: `limit-resume:${onPaid.id}:${runId}:${Date.parse(resetAt)}:legacy:${paid}:${gpt}`,
          instanceId: paid,
        },
      },
      {
        name: "moves it to another account it may spend them on while its own stays held",
        switching: true,
        providers: [planUsedUp(paid), planUsedUp(spare)],
        limits: new Map([[paid, [{ resetAt, refusedAt: "2026-10-29T11:00:00Z" }]]]),
        expected: {
          commandId: `limit-failover:${onPaid.id}:${runId}:${spare}`,
          instanceId: spare,
        },
      },
    ] as const)("a sweep $name", ({ switching, providers, limits, expected }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const layer = sweepLayer({
          candidate: onPaid,
          limits: () => limits,
          dispatched,
          settings: allowedOnBoth(switching),
          providers,
          // As the ledger reads it: nothing spent yet, and the asking thread is the requester.
          creditAccess: (requesterThreadId) =>
            Effect.succeed({
              spent: new Map([
                [paid, 0],
                [spare, 0],
              ]),
              requesters: [requesterThreadId],
            }),
        });
        yield* Effect.gen(function* () {
          const command = yield* Queue.take(dispatched);
          assert(command.type === "message.dispatch");
          assert.deepEqual<{ readonly commandId: string; readonly instanceId: string | undefined }>(
            { commandId: command.commandId, instanceId: command.modelSelection?.instanceId },
            expected,
          );
        }).pipe(Effect.provide(layer));
      }),
    );
  });

  it("never resumes a thread moved to another account since its stop", () => {
    const moved = { ...stopped, providerInstanceId: ProviderInstanceId.make("claude_first") };
    assert.isNull(limitRecoveryCommand(moved, true, now, false, recoveryTarget()));
    assert.isNull(limitRecoveryCommand(moved, true, Date.parse(resetAt)));
  });
});

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getSignedOutCandidates: () => Effect.succeed([]),
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
              failoverLimitedThreads: true,
              redeemUsageResets: false,
            } as never),
            streamChanges: Stream.never,
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
            streamChanges: Stream.fromQueue(providerChanges),
          }),
          Layer.mock(AccountRouting.AccountRouting)({ releaseAllowedHolds: Effect.succeed(false) }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
      // With account switching on, an account change can free a waiting thread.
      yield* Queue.offer(providerChanges, []);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(queries), 100_000);
    }).pipe(Effect.provide(layer));
  }),
);

// A rejected login stopped this thread's run before the agent did any work.
const signedOutThread: ProjectionStore.ProjectionSignedOutCandidate = {
  id: thread.id,
  projectId,
  providerInstanceId: thread.providerInstanceId,
  modelSelection: thread.modelSelection,
  archivedAt: null,
  settledOverride: null,
  snoozedUntil: null,
  latestRunId: runId,
  latestRunProviderInstanceId: thread.providerInstanceId,
  latestRunCompletedAt: DateTime.makeUnsafe(now - 120_000),
  latestRunUserMessageId: MessageId.make("message:failover"),
  workDone: false,
  authRefreshFailovers: 0,
  message: {
    text: "Summarise the inbox",
    context: { version: 1, records: [] },
    attachments: [
      {
        type: "image",
        id: ChatAttachmentId.make("thread-failover-inbox"),
        name: "inbox.png",
        mimeType: "image/png",
        sizeBytes: 1024,
      },
    ],
  },
};

// Each limit frees claude_first two minutes in; the sweep's ten-minute backstop would come later.
const freedAt = "2026-10-29T12:02:00.000Z";
it.effect.each([
  { limit: "a refusal's reset", refusalResetAt: freedAt, window: {} },
  // The 62-minute session window bounds the hold from the 11:00 refusal.
  { limit: "a refusal's hold", refusalResetAt: null, window: {} },
  { limit: "a used-up window's reset", window: { usedPercent: 100, resetsAt: freedAt } },
  {
    limit: "a used-up window's hold",
    window: { usedPercent: 100, exhaustedSince: "2026-10-29T11:00:00Z" },
  },
  {
    limit: "a refusal's reset, for a thread a rejected login stopped",
    refusalResetAt: freedAt,
    window: {},
    signedOut: true,
  },
] as const)("a waiting thread wakes when another account's limit ends: $limit", (testCase) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const queries = yield* Queue.unbounded<number>();
    const signedOut = "signedOut" in testCase;
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getSignedOutCandidates: () => Effect.succeed(signedOut ? [signedOutThread] : []),
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - now)),
                Effect.as(
                  signedOut
                    ? []
                    : [{ ...thread, limitRecovery: { runId, resetAt, autoResume: true } }],
                ),
              ),
            getUsageLimitedProviderInstances: () =>
              Effect.succeed(
                new Map<ProviderInstanceId, ReadonlyArray<ProjectionStore.RecordedUsageLimit>>([
                  [
                    ProviderInstanceId.make("unknown-reset"),
                    [{ resetAt: null, refusedAt: "2026-10-29T11:00:00Z" }],
                  ],
                  [
                    ProviderInstanceId.make("claudeAgent"),
                    [{ resetAt, refusedAt: "2026-10-29T11:00:00Z" }],
                  ],
                  ...("refusalResetAt" in testCase
                    ? [
                        [
                          ProviderInstanceId.make("claude_first"),
                          [
                            {
                              resetAt: testCase.refusalResetAt,
                              refusedAt: "2026-10-29T11:00:00Z",
                            },
                          ],
                        ] as const,
                      ]
                    : []),
                ]),
              ),
            getLimitRecoveryWakeAt: () => Effect.succeed(Date.parse(resetAt)),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...settings,
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
              failoverLimitedThreads: true,
            }),
            streamChanges: Stream.never,
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider("claudeAgent", signedOut ? { auth: { status: "unauthenticated" } } : {}),
              {
                ...provider("claude_first"),
                usageLimits: {
                  checkedAt: "2026-10-29T11:00:00Z",
                  windows: [
                    {
                      id: "session",
                      kind: "session",
                      label: "Session",
                      usedPercent: 10,
                      windowDurationMins: 62,
                      ...testCase.window,
                    },
                  ],
                },
              },
              // Only the earliest end sets the wake.
              provider("claude_second", {
                usageLimits: {
                  checkedAt: "2026-10-29T11:00:00Z",
                  windows: [
                    {
                      id: "weekly",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 100,
                      resetsAt: "2026-10-29T12:30:00.000Z",
                    },
                  ],
                },
              }),
            ]),
            streamChanges: Stream.never,
          }),
          Layer.mock(AccountRouting.AccountRouting)({
            releaseAllowedHolds: Effect.succeed(false),
            creditAccess: () => Effect.succeed(NO_CREDIT_ACCESS),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      yield* TestClock.adjust("10 minutes");
      assert.equal(yield* Queue.take(queries), 120_000);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a signed-out thread wakes when its fallback provider's limit ends", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const queries = yield* Queue.unbounded<number>();
    const codexFallback = ProviderInstanceId.make("codex_fallback");
    const fallbackThread: ProjectionStore.ProjectionSignedOutCandidate = {
      ...signedOutThread,
      fallbackModelSelections: [{ instanceId: codexFallback, model: "gpt-5.4" }],
    };
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getSignedOutCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - now)),
                Effect.as([fallbackThread]),
              ),
            getLimitRecoveryCandidates: () => Effect.succeed([]),
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            getLimitRecoveryWakeAt: () => Effect.succeed(Date.parse(resetAt)),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [codexFallback]: { driver: ProviderDriverKind.make("codex"), enabled: true },
              },
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
              failoverLimitedThreads: true,
            }),
            streamChanges: Stream.never,
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider("claudeAgent", { auth: { status: "unauthenticated" } }),
              provider("codex_fallback", {
                driver: ProviderDriverKind.make("codex"),
                auth: { status: "authenticated", subscriptionSharing: true },
                models: [model("gpt-5.4", "GPT-5.4")],
                usageLimits: {
                  checkedAt: "2026-10-29T11:00:00Z",
                  windows: [
                    {
                      id: "session",
                      kind: "session",
                      label: "Session",
                      usedPercent: 100,
                      resetsAt: freedAt,
                    },
                  ],
                },
              }),
            ]),
            streamChanges: Stream.never,
          }),
          Layer.mock(AccountRouting.AccountRouting)({
            releaseAllowedHolds: Effect.succeed(false),
            creditAccess: () => Effect.succeed(NO_CREDIT_ACCESS),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      yield* TestClock.adjust("10 minutes");
      assert.equal(yield* Queue.take(queries), 120_000);
    }).pipe(Effect.provide(layer));
  }),
);

describe("reset credits", () => {
  const own = ProviderInstanceId.make("claudeAgent");
  const limits = (usedPercent: number, availableCount = 2) => ({
    usageLimits: {
      checkedAt: "2026-10-29T11:59:00.000Z",
      windows: [
        { id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent, resetsAt: resetAt },
      ],
      resetCredits: { availableCount },
    },
  });
  const outOfUsage = provider("claudeAgent", limits(100));
  const freed = provider("claudeAgent", limits(0, 1));
  const refused = new Map([[own, [{ resetAt, refusedAt: "2026-10-29T11:00:00Z" }]]]);
  const input = (overrides: Partial<Parameters<typeof resetCreditResumeCommand>[0]> = {}) => ({
    thread,
    settings: { ...settings, redeemUsageResets: true },
    providers: [outOfUsage],
    recordedLimits: refused,
    mcpSignInsNeeded: new Map(),
    nowMs: now,
    ...overrides,
  });

  it("continues the thread on its own account once a reset gave it room", () => {
    assert.deepEqual(
      resetCreditResumeCommand(input({ providers: [freed], recordedLimits: new Map() })),
      {
        type: "message.dispatch",
        commandId: CommandId.make("limit-reset-resume:thread:failover:run:failover"),
        messageId: MessageId.make("limit-reset-resume:thread:failover:run:failover"),
        threadId: thread.id,
        manualContinuationOfRunId: runId,
        automaticContinuationOfRunId: runId,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      },
    );
    assert.deepEqual(
      resetCreditResumeCommand(
        input({ thread: heldThread, providers: [freed], recordedLimits: new Map() }),
      )?.dispatchMode,
      { type: "restart_active", targetRunId: runId },
    );
    // Hiding the stop with auto-resume off does not keep the thread from the room the credit bought.
    assert.equal(
      resetCreditResumeCommand(
        input({ thread: hiddenWithoutAutoResume, providers: [freed], recordedLimits: new Map() }),
      )?.manualContinuationOfRunId,
      runId,
    );
  });

  it.each([
    ["the account is still out", {}],
    ["its refusal still holds it", { providers: [freed] }],
    // The reset-time resume continues it instead.
    [
      "this machine does not redeem resets",
      { settings, providers: [freed], recordedLimits: new Map() },
    ],
  ] as const)("does not continue the thread early when %s", (_, overrides) => {
    assert.isNull(resetCreditResumeCommand(input(overrides)));
  });

  it("stops retrying a limit-reset-resume run that failed again without work on the same model", () => {
    const resetResumeId = MessageId.make("limit-reset-resume:thread:failover:run:previous");
    const withRoom = (overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate>) =>
      resetCreditResumeCommand(
        input({
          thread: { ...thread, ...overrides },
          providers: [freed],
          recordedLimits: new Map(),
        }),
      );
    // First limit-reset-resume after a normal user message dispatches even if that run did no work.
    assert.equal(
      withRoom({
        latestRunUserMessageId: MessageId.make("message:initial"),
        latestRunModel: "opus",
        latestRunWorkDone: false,
      })?.commandId,
      CommandId.make("limit-reset-resume:thread:failover:run:failover"),
    );
    // A limit-reset-resume that fails again with zero progress on the same model stops looping,
    // whether latestRunModel holds the alias, the canonical slug, or is omitted.
    for (const latestRunModel of ["opus", "claude-opus-4-1", null, undefined]) {
      assert.isNull(
        withRoom({
          latestRunUserMessageId: resetResumeId,
          latestRunWorkDone: false,
          ...(latestRunModel === undefined ? {} : { latestRunModel }),
        }),
      );
    }
    // A limit-reset-resume that did work before hitting a new usage limit is still eligible.
    assert.equal(
      withRoom({
        latestRunUserMessageId: resetResumeId,
        latestRunModel: "claude-opus-4-1",
        latestRunWorkDone: true,
      })?.commandId,
      CommandId.make("limit-reset-resume:thread:failover:run:failover"),
    );
  });
});

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    ...thread,
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.limit-recovery.arm");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.limit-recovery.arm");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });
});

describe("resume backoff after repeated limits", () => {
  const armed = (depth: number) => {
    const stopped = failedThread(HOUR_MS, 1_000);
    return {
      ...stopped,
      latestRunResumeDepth: depth,
      limitRecovery: {
        runId: stopped.latestRunId!,
        resetAt: stopped.usageLimitResetAt!,
        autoResume: true,
        snooze: false,
      },
    };
  };

  it("resumes on the reset when no resume failed before", () => {
    assert.equal(limitRecoveryCommand(armed(0), true, nowMs)?.type, "message.dispatch");
  });

  it("holds a resume that failed again until its jittered backoff passes", () => {
    const stopped = armed(3);
    const notBefore = limitResumeNotBeforeMs(stopped);
    const resetMs = Date.parse(stopped.usageLimitResetAt!);
    assert.isAtLeast(notBefore, resetMs);
    assert.isAtMost(notBefore - resetMs, 120_000);
    assert.isNull(limitRecoveryCommand(stopped, true, notBefore - 1));
    assert.equal(limitRecoveryCommand(stopped, true, notBefore)?.type, "message.dispatch");
  });

  it("draws the same instant on every sweep and a different one per stop", () => {
    assert.equal(resumeBackoffMs(4, "a"), resumeBackoffMs(4, "a"));
    assert.notEqual(resumeBackoffMs(4, "a"), resumeBackoffMs(4, "b"));
  });

  it("doubles the ceiling per failure and caps it", () => {
    const seeds = Array.from({ length: 200 }, (_, index) => `seed:${index}`);
    const peak = (failures: number) =>
      Math.max(...seeds.map((seed) => resumeBackoffMs(failures, seed)));
    assert.isAtMost(peak(1), 30_000);
    assert.isAtMost(peak(2), 60_000);
    assert.isAbove(peak(3), 60_000);
    assert.isAtMost(peak(30), 30 * 60_000);
    assert.equal(resumeBackoffMs(0, "a"), 0);
  });

  it("replays 26 consecutive limit failures as one growing sequence of waits", () => {
    let at = 0;
    const waits: Array<number> = [];
    for (let failure = 1; failure <= 26; failure += 1) {
      const wait = resumeBackoffMs(failure, `thread:run-${failure}:reset`);
      waits.push(wait);
      at += wait + 1_000;
    }
    assert.isAtMost(Math.max(...waits), 30 * 60_000);
    assert.isAbove(at, 60 * 60_000);
  });
});

describe("signedOutFailoverCommand", () => {
  const signedOutProviders = providers.map((candidate) =>
    candidate.instanceId === "claudeAgent"
      ? { ...candidate, status: "error" as const, auth: { status: "unauthenticated" as const } }
      : candidate,
  );
  const limitedAccount = ProviderInstanceId.make("claude_limited");
  const refusal = [{ resetAt: null, refusedAt: "2026-10-29T11:00:00Z" }];
  const move = (overrides: Partial<Parameters<typeof signedOutFailoverCommand>[0]> = {}) =>
    signedOutFailoverCommand({
      mcpSignInsNeeded: new Map(),
      thread: signedOutThread,
      settings,
      providers: signedOutProviders,
      recordedLimits: new Map([[limitedAccount, refusal]]),
      nowMs: now,
      ...overrides,
    });

  it("sends the original message again on the first other account that can run it", () => {
    assert.deepEqual(move(), {
      type: "message.dispatch",
      commandId: CommandId.make("signed-out-failover:thread:failover:run:failover:claude_first"),
      messageId: MessageId.make("signed-out-failover:thread:failover:run:failover:claude_first"),
      threadId: thread.id,
      manualContinuationOfRunId: runId,
      automaticContinuationOfRunId: runId,
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_first"),
        model: "claude-opus-4-1",
        options: [{ id: "effort", value: "high" }],
      },
      ...signedOutThread.message,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    });
  });

  it("skips an account that is limited too", () => {
    const limited = new Map([
      [limitedAccount, refusal],
      [ProviderInstanceId.make("claude_first"), refusal],
    ]);
    assert.equal(
      move({ recordedLimits: limited })?.modelSelection?.instanceId,
      ProviderInstanceId.make("claude_second"),
    );
  });

  it.each([
    ["the account signed in again", { providers }],
    [
      "the thread moved to another account",
      {
        thread: {
          ...signedOutThread,
          latestRunProviderInstanceId: ProviderInstanceId.make("codex"),
        },
      },
    ],
    [
      "the thread is archived",
      { thread: { ...signedOutThread, archivedAt: DateTime.makeUnsafe(now) } },
    ],
    [
      "the thread is snoozed",
      { thread: { ...signedOutThread, snoozedUntil: DateTime.makeUnsafe(now + 60_000) } },
    ],
    [
      "the thread was settled",
      { thread: { ...signedOutThread, settledOverride: "settled" as const } },
    ],
    ["no other account can run it", { providers: [signedOutProviders[0]!] }],
    // A new account would repeat the work.
    ["the agent already did work", { thread: { ...signedOutThread, workDone: true } }],
  ] as const)("keeps the thread in place when %s", (_, overrides) => {
    assert.isNull(move(overrides));
  });

  it("never moves onto an allowBackground: false account even when all background-eligible accounts are limited", () => {
    const reservedSettings = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [ProviderInstanceId.make("claude_second")]: {
          driver: claude,
          enabled: true,
          allowBackground: false,
        },
      },
    };
    const limited = new Map([
      [limitedAccount, refusal],
      [ProviderInstanceId.make("claude_first"), refusal],
    ]);
    assert.isNull(move({ settings: reservedSettings, recordedLimits: limited }));
  });

  describe("transient OAuth refresh failure failover", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const codexMain = ProviderInstanceId.make("codex");
    const codexBackup = ProviderInstanceId.make("codex_backup");
    const claudeFallback = ProviderInstanceId.make("claude_first");
    const taskId = ScheduledTaskId.make("scheduled:codex-refresh");
    const codexProvider = (
      instanceId: ProviderInstanceId,
      overrides: Partial<ServerProvider> = {},
    ): ServerProvider => ({
      ...provider(instanceId),
      instanceId,
      driver: codexDriver,
      auth: { status: "authenticated", subscriptionSharing: true },
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          aliases: [],
          isCustom: false,
          capabilities: null,
        },
      ],
      ...overrides,
    });
    const refreshSettings = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [codexMain]: { driver: codexDriver, enabled: true },
        [codexBackup]: { driver: codexDriver, enabled: true },
      },
      providerInstanceFailoverOrder: [codexMain, codexBackup, claudeFallback],
    };
    const refreshThread: ProjectionStore.ProjectionSignedOutCandidate = {
      ...signedOutThread,
      providerInstanceId: codexMain,
      latestRunProviderInstanceId: codexMain,
      modelSelection: {
        instanceId: codexMain,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      failureCode: AUTH_REFRESH_FAILED_FAILURE_CODE,
      scheduled: true,
      fallbackModelSelections: [
        {
          instanceId: claudeFallback,
          model: "claude-opus-4-1",
          options: [{ id: "effort", value: "high" }],
        },
      ],
      message: {
        ...signedOutThread.message,
        scheduledTaskId: taskId,
      },
    };

    it("fails a zero-work refresh failure over to another same-provider account while auth stays authenticated", () => {
      const command = signedOutFailoverCommand({
        mcpSignInsNeeded: new Map(),
        thread: refreshThread,
        settings: refreshSettings,
        providers: [codexProvider(codexMain), codexProvider(codexBackup), provider("claude_first")],
        recordedLimits: new Map([
          [
            codexMain,
            [
              {
                resetAt: null,
                refusedAt: "2026-10-29T11:59:00.000Z",
                authRefreshFailure: true,
              },
            ],
          ],
        ]),
        nowMs: now,
      });
      assert.deepEqual(command, {
        type: "message.dispatch",
        commandId: CommandId.make(`auth-refresh-failover:1:${thread.id}:${runId}:${codexBackup}`),
        messageId: MessageId.make(`auth-refresh-failover:1:${thread.id}:${runId}:${codexBackup}`),
        threadId: thread.id,
        manualContinuationOfRunId: runId,
        automaticContinuationOfRunId: runId,
        modelSelection: {
          instanceId: codexBackup,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        ...refreshThread.message,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });
    });

    it("falls back to cross-provider fallbackModelSelections when no same-provider account is eligible", () => {
      const command = signedOutFailoverCommand({
        mcpSignInsNeeded: new Map(),
        thread: refreshThread,
        settings: refreshSettings,
        providers: [codexProvider(codexMain), provider("claude_first")],
        recordedLimits: new Map([
          [
            codexMain,
            [
              {
                resetAt: null,
                refusedAt: "2026-10-29T11:59:00.000Z",
                authRefreshFailure: true,
              },
            ],
          ],
        ]),
        nowMs: now,
      });
      assert.isNotNull(command);
      assert.equal(command?.modelSelection?.instanceId, claudeFallback);
      assert.equal(command?.modelSelection?.model, "claude-opus-4-1");
      assert.equal(command?.scheduledTaskId, taskId);
      assert.equal(
        command?.commandId,
        CommandId.make(`auth-refresh-failover:1:${thread.id}:${runId}:${claudeFallback}`),
      );
    });

    const refreshFailedOn = new Map<
      ProviderInstanceId,
      ReadonlyArray<ProjectionStore.RecordedUsageLimit>
    >([
      [
        codexMain,
        [{ resetAt: null, refusedAt: "2026-10-29T11:59:00.000Z", authRefreshFailure: true }],
      ],
    ]);

    it("keeps a fresh-session run's fresh context when it fails over", () => {
      const command = signedOutFailoverCommand({
        mcpSignInsNeeded: new Map(),
        thread: { ...refreshThread, freshContext: true },
        settings: refreshSettings,
        providers: [codexProvider(codexMain), provider("claude_first")],
        recordedLimits: refreshFailedOn,
        nowMs: now,
      });

      assert.equal(command?.freshContext, true);
    });

    it("skips a fallback provider that cannot run the thread's runtime mode", () => {
      const command = signedOutFailoverCommand({
        mcpSignInsNeeded: new Map(),
        thread: { ...refreshThread, runtimeMode: "approval-required" },
        settings: refreshSettings,
        providers: [
          codexProvider(codexMain),
          provider("claude_first", { supportedRuntimeModes: ["full-access"] }),
        ],
        recordedLimits: refreshFailedOn,
        nowMs: now,
      });

      assert.isNull(command);
    });

    it("does not fail over when the run already did work, when failover depth is exhausted, or after cooldown expires", () => {
      const base = {
        mcpSignInsNeeded: new Map(),
        settings: refreshSettings,
        providers: [codexProvider(codexMain), codexProvider(codexBackup), provider("claude_first")],
        recordedLimits: new Map(),
      };
      assert.isNull(
        signedOutFailoverCommand({
          ...base,
          thread: { ...refreshThread, workDone: true },
          nowMs: now,
        }),
      );
      assert.isNull(
        signedOutFailoverCommand({
          ...base,
          thread: { ...refreshThread, authRefreshFailovers: 2 },
          nowMs: now,
        }),
      );
      assert.isNull(
        signedOutFailoverCommand({
          ...base,
          thread: {
            ...refreshThread,
            latestRunCompletedAt: DateTime.makeUnsafe(now - AUTH_REFRESH_FAILURE_COOLDOWN_MS - 1),
          },
          nowMs: now,
        }),
      );
    });

    it("holds signedInResumeCommand off the failing account during the refresh cooldown", () => {
      const resumeSettings = { ...refreshSettings, autoResumeLimitedThreads: true };
      const freshProvider = codexProvider(codexMain, { checkedAt: "2026-10-29T11:59:30.000Z" });
      assert.isNull(
        signedInResumeCommand({
          mcpSignInsNeeded: new Map(),
          thread: refreshThread,
          settings: resumeSettings,
          providers: [freshProvider],
          recordedLimits: new Map([
            [
              codexMain,
              [
                {
                  resetAt: null,
                  refusedAt: "2026-10-29T11:59:00.000Z",
                  authRefreshFailure: true,
                },
              ],
            ],
          ]),
          nowMs: now,
        }),
      );
      assert.isNotNull(
        signedInResumeCommand({
          mcpSignInsNeeded: new Map(),
          thread: refreshThread,
          settings: resumeSettings,
          providers: [freshProvider],
          recordedLimits: new Map(),
          nowMs: now + AUTH_REFRESH_FAILURE_COOLDOWN_MS,
        }),
      );
    });

    it("keeps the failover budget spent when a later run of the chain fails to refresh again", () => {
      const afterCooldown = now + AUTH_REFRESH_FAILURE_COOLDOWN_MS;
      // A resume after another kind of failure starts the latest run; the chain already spent both.
      const resumedThread = {
        ...refreshThread,
        latestRunId: RunId.make("run:resumed-after-cooldown"),
        latestRunUserMessageId: MessageId.make(`signed-in-resume:${thread.id}:${runId}`),
        latestRunCompletedAt: DateTime.makeUnsafe(afterCooldown),
        authRefreshFailovers: 2,
      };
      const base = {
        mcpSignInsNeeded: new Map(),
        thread: resumedThread,
        settings: { ...refreshSettings, autoResumeLimitedThreads: true },
        providers: [
          codexProvider(codexMain, { checkedAt: "2026-10-29T13:30:00.000Z" }),
          codexProvider(codexBackup),
          provider("claude_first"),
        ],
        recordedLimits: new Map(),
        nowMs: afterCooldown + 1000,
      };
      assert.isNull(signedOutFailoverCommand(base));
      assert.isNull(
        signedInResumeCommand({ ...base, nowMs: afterCooldown + AUTH_REFRESH_FAILURE_COOLDOWN_MS }),
      );
      assert.include(
        signedOutFailoverCommand({
          ...base,
          thread: { ...resumedThread, authRefreshFailovers: 1 },
        })?.messageId,
        `auth-refresh-failover:2:${thread.id}:`,
      );
    });
  });
});

describe("signedInResumeCommand", () => {
  const resumeSettings = { ...settings, autoResumeLimitedThreads: true };
  const resume = (overrides: Partial<Parameters<typeof signedInResumeCommand>[0]> = {}) =>
    signedInResumeCommand({
      mcpSignInsNeeded: new Map(),
      thread: signedOutThread,
      settings: resumeSettings,
      providers,
      recordedLimits: new Map(),
      nowMs: now,
      ...overrides,
    });
  const resumeId = "signed-in-resume:thread:failover:run:failover";

  it("sends the message again on its own account once a later check finds it signed in", () => {
    assert.deepEqual(resume(), {
      type: "message.dispatch",
      commandId: CommandId.make(resumeId),
      messageId: MessageId.make(resumeId),
      threadId: thread.id,
      automaticContinuationOfRunId: runId,
      manualContinuationOfRunId: runId,
      ...signedOutThread.message,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    });
  });

  it("keeps a fresh-session run's fresh context when it sends the message again", () => {
    assert.include(resume({ thread: { ...signedOutThread, freshContext: true } }), {
      freshContext: true,
    });
  });

  it("resumes a fresh-session run that did work without clearing the context", () => {
    assert.notProperty(
      resume({ thread: { ...signedOutThread, freshContext: true, workDone: true } }),
      "freshContext",
    );
  });

  it("continues a run that did work instead of repeating its message", () => {
    assert.include(resume({ thread: { ...signedOutThread, workDone: true } }), {
      text: CONTINUE_PROMPT,
    });
  });

  it("resumes a resume again once it did work", () => {
    assert.isNotNull(
      resume({
        thread: {
          ...signedOutThread,
          latestRunUserMessageId: MessageId.make(resumeId),
          workDone: true,
        },
      }),
    );
  });

  it.each([
    ["resuming stopped threads is off", { settings }],
    [
      "the account still reads signed out",
      {
        providers: providers.map((candidate) =>
          candidate.instanceId === "claudeAgent"
            ? {
                ...candidate,
                status: "error" as const,
                auth: { status: "unauthenticated" as const },
              }
            : candidate,
        ),
      },
    ],
    // The account's status was read before the rejection reached it.
    [
      "no check ran since the stop",
      { thread: { ...signedOutThread, latestRunCompletedAt: DateTime.makeUnsafe(now) } },
    ],
    [
      "a resume was rejected before doing any work",
      { thread: { ...signedOutThread, latestRunUserMessageId: MessageId.make(resumeId) } },
    ],
    [
      "the thread moved to another account",
      {
        thread: {
          ...signedOutThread,
          latestRunProviderInstanceId: ProviderInstanceId.make("codex"),
        },
      },
    ],
    [
      "the thread is snoozed",
      { thread: { ...signedOutThread, snoozedUntil: DateTime.makeUnsafe(now + 60_000) } },
    ],
    [
      "the thread was settled",
      { thread: { ...signedOutThread, settledOverride: "settled" as const } },
    ],
  ] as const)("leaves the thread when %s", (_, overrides) => {
    assert.isNull(resume(overrides));
  });
});

describe("pay-per-use recovery isolation", () => {
  const paidId = ProviderInstanceId.make("claude_api");
  const paidAccount = provider("claude_api", {
    billingKind: "payPerUse",
    auth: { status: "authenticated", type: "apiKey" },
    payPerUse: {
      balanceState: "available",
      linkedPlanInstanceId: ProviderInstanceId.make("claudeAgent"),
      grantUsd: 200,
      meteringStartedAt: "2026-10-01T00:00:00.000Z",
      unpricedUsage: false,
      cycleStart: "2026-10-01T00:00:00.000Z",
      cycleEnd: "2026-11-01T00:00:00.000Z",
      estimatedRemainingUsd: 195,
      checkedAt: "2026-10-29T11:59:00.000Z",
      spendUsd: 5,
      spendSource: "metered",
    },
  });
  const recoverySettings = {
    ...DEFAULT_SERVER_SETTINGS,
    failoverLimitedThreads: true,
    providerInstances: {
      [ProviderInstanceId.make("claudeAgent")]: { driver: claude, enabled: true },
      [paidId]: { driver: claude, enabled: true },
    },
    providerInstanceFailoverOrder: [ProviderInstanceId.make("claudeAgent"), paidId],
  };

  it("never fails a usage-limited thread over onto a pay-per-use account", () => {
    assert.isNull(
      limitFailoverCommand({
        thread,
        settings: recoverySettings,
        providers: [provider("claudeAgent"), paidAccount],
        recordedLimits: new Map([
          [
            ProviderInstanceId.make("claudeAgent"),
            [{ resetAt, refusedAt: "2026-10-29T11:55:00.000Z" }],
          ],
        ]),
        mcpSignInsNeeded: new Map(),
        nowMs: now,
      }),
    );
  });

  it("never fails a signed-out thread over onto a pay-per-use account", () => {
    assert.isNull(
      signedOutFailoverCommand({
        thread: signedOutThread,
        settings: recoverySettings,
        providers: [
          provider("claudeAgent", {
            status: "error",
            auth: { status: "unauthenticated" },
          }),
          paidAccount,
        ],
        recordedLimits: new Map(),
        mcpSignInsNeeded: new Map(),
        nowMs: now,
      }),
    );
  });
});

describe("null-reset zero-work scheduled task failover (AB#11712)", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const agDriver = ProviderDriverKind.make("antigravity");
  const codexMain = ProviderInstanceId.make("codex");
  const codexSpare = ProviderInstanceId.make("codex_9d926428");
  const claudeMain = ProviderInstanceId.make("claudeAgent");
  const agGeneric = ProviderInstanceId.make("antigravity");
  const agAsd = ProviderInstanceId.make("antigravity_asd");
  const agAkucheri = ProviderInstanceId.make("antigravity_akucheri");

  const codexModels: ServerProvider["models"] = [model("gpt-6.1-terra", "GPT-6.1 Terra")];
  const claudeModels: ServerProvider["models"] = [model("claude-sonnet-5-5", "Claude Sonnet 5.5")];
  const agModels: ServerProvider["models"] = [
    {
      slug: "gemini-4-argon",
      name: "Gemini 4 Argon",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "thinking_level",
            label: "Thinking level",
            type: "select",
            options: [{ id: "medium", label: "Medium" }],
          },
        ],
      },
    },
  ];

  const scheduledFallbacks = [
    {
      instanceId: claudeMain,
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: "medium" }],
    },
    {
      instanceId: codexMain,
      model: "gpt-6.1-terra",
      options: [{ id: "reasoningEffort", value: "medium" }],
    },
    {
      instanceId: agGeneric,
      model: "gemini-4-argon",
      options: [{ id: "thinking_level", value: "medium" }],
    },
  ] as const;

  const zeroWorkCodexStop: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    ...thread,
    providerInstanceId: codexMain,
    latestRunProviderInstanceId: codexMain,
    latestRunModel: "gpt-6.1-terra",
    latestRunWorkDone: false,
    usageLimitResetAt: null,
    modelSelection: {
      instanceId: codexMain,
      model: "gpt-6.1-terra",
      options: [{ id: "reasoningEffort", value: "medium" }],
    },
    scheduledTaskFallbackModelSelections: scheduledFallbacks,
  };

  const fleetProviders = [
    provider(claudeMain, { driver: claude, models: claudeModels }),
    provider(codexMain, { driver: codexDriver, models: codexModels }),
    provider(codexSpare, { driver: codexDriver, models: codexModels }),
    provider(agAsd, { driver: agDriver, models: agModels }),
    provider(agAkucheri, { driver: agDriver, models: agModels }),
  ];

  const fleetSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    failoverLimitedThreads: true,
    providerInstanceFailoverOrder: [claudeMain, codexMain, codexSpare, agAsd, agAkucheri],
    providerInstances: {
      [claudeMain]: { driver: claude, enabled: true },
      [codexMain]: { driver: codexDriver, enabled: true },
      [codexSpare]: { driver: codexDriver, enabled: true },
      [agAsd]: { driver: agDriver, enabled: true },
      [agAkucheri]: { driver: agDriver, enabled: true },
    },
  };

  const nullRefusal: ReadonlyArray<ProjectionStore.RecordedUsageLimit> = [
    { resetAt: null, refusedAt: "2026-10-29T11:59:00.000Z" },
  ];

  it("prefers an alternate same-provider account with room on a null-reset zero-work stop", () => {
    const decision = UsageLimitRecoveryWorker.limitFailoverDecision({
      thread: zeroWorkCodexStop,
      settings: fleetSettings,
      providers: fleetProviders,
      recordedLimits: new Map([
        [claudeMain, nullRefusal],
        [codexMain, nullRefusal],
      ]),
      mcpSignInsNeeded: new Map(),
      nowMs: now,
    });
    assert.equal(decision.evidence.reason, "selected");
    assert.equal(decision.command?.modelSelection?.instanceId, codexSpare);
    assert.equal(decision.command?.modelSelection?.model, "gpt-6.1-terra");
  });

  it("fails over across providers via fallbackModelSelections when all same-provider accounts are limited with null reset_at", () => {
    const decision = UsageLimitRecoveryWorker.limitFailoverDecision({
      thread: zeroWorkCodexStop,
      settings: fleetSettings,
      providers: fleetProviders,
      recordedLimits: new Map([
        [claudeMain, nullRefusal],
        [codexMain, nullRefusal],
        [codexSpare, nullRefusal],
      ]),
      mcpSignInsNeeded: new Map(),
      nowMs: now,
    });
    assert.equal(decision.evidence.reason, "selected");
    assert.equal(decision.evidence.selected, evidenceKey(agAsd));
    assert.deepEqual(decision.command?.modelSelection, {
      instanceId: agAsd,
      model: "gemini-4-argon",
      options: [{ id: "thinking_level", value: "medium" }],
    });
    assert.isTrue(
      decision.evidence.candidates.some(
        (candidate) => candidate.id === evidenceKey(agAsd) && candidate.reason === "eligible",
      ),
    );
    assert.isFalse(
      decision.evidence.candidates.some(
        (candidate) => candidate.id === evidenceKey(agAsd) && candidate.reason === "driver_pinned",
      ),
    );
  });

  it("also fails over zero-work scheduled runs across fallbackModelSelections when reset_at is present", () => {
    const decision = UsageLimitRecoveryWorker.limitFailoverDecision({
      thread: { ...zeroWorkCodexStop, usageLimitResetAt: resetAt },
      settings: fleetSettings,
      providers: fleetProviders,
      recordedLimits: new Map([
        [claudeMain, [{ resetAt, refusedAt: "2026-10-29T11:59:00.000Z" }]],
        [codexMain, [{ resetAt, refusedAt: "2026-10-29T11:59:00.000Z" }]],
        [codexSpare, [{ resetAt, refusedAt: "2026-10-29T11:59:00.000Z" }]],
      ]),
      mcpSignInsNeeded: new Map(),
      nowMs: now,
    });
    assert.equal(decision.command?.modelSelection?.instanceId, agAsd);
    assert.equal(decision.command?.modelSelection?.model, "gemini-4-argon");
  });

  it("keeps non-zero-work or hold-expired null-reset stops in place", () => {
    const allSameLimited = new Map([
      [claudeMain, nullRefusal],
      [codexMain, nullRefusal],
      [codexSpare, nullRefusal],
    ]);
    // Mid-work run with null reset stays put.
    assert.isNull(
      limitFailoverCommand({
        thread: { ...zeroWorkCodexStop, latestRunWorkDone: true },
        settings: fleetSettings,
        providers: fleetProviders,
        recordedLimits: allSameLimited,
        mcpSignInsNeeded: new Map(),
        nowMs: now,
      }),
    );
    // Mid-work run with a known reset does not cross providers via scheduled fallbacks.
    assert.isNull(
      limitFailoverCommand({
        thread: { ...zeroWorkCodexStop, usageLimitResetAt: resetAt, latestRunWorkDone: true },
        settings: fleetSettings,
        providers: fleetProviders,
        recordedLimits: allSameLimited,
        mcpSignInsNeeded: new Map(),
        nowMs: now,
      }),
    );
    // Null-reset zero-work stop whose 5-hour hold has elapsed does not bounce.
    assert.isNull(
      limitFailoverCommand({
        thread: {
          ...zeroWorkCodexStop,
          latestRunCompletedAt: DateTime.makeUnsafe(now - 5 * 60 * 60 * 1000),
          updatedAt: DateTime.makeUnsafe(now - 5 * 60 * 60 * 1000),
        },
        settings: fleetSettings,
        providers: fleetProviders,
        recordedLimits: allSameLimited,
        mcpSignInsNeeded: new Map(),
        nowMs: now,
      }),
    );
  });

  it("marks fallback providers usage_limited rather than driver_pinned when every fallback is also limited", () => {
    const decision = UsageLimitRecoveryWorker.limitFailoverDecision({
      thread: zeroWorkCodexStop,
      settings: fleetSettings,
      providers: fleetProviders,
      recordedLimits: new Map([
        [claudeMain, nullRefusal],
        [codexMain, nullRefusal],
        [codexSpare, nullRefusal],
        [agAsd, nullRefusal],
        [agAkucheri, nullRefusal],
      ]),
      mcpSignInsNeeded: new Map(),
      nowMs: now,
    });
    assert.isNull(decision.command);
    assert.equal(decision.evidence.reason, "no_eligible_account");
    assert.isTrue(
      decision.evidence.candidates.some(
        (candidate) => candidate.id === evidenceKey(agAsd) && candidate.reason === "usage_limited",
      ),
    );
  });

  it.effect(
    "sweep does not short-circuit an observationOnly null-reset zero-work scheduled stop on no_actionable_reset",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getSignedOutCandidates: () => Effect.succeed([]),
                getLimitRecoveryCandidates: () =>
                  Effect.succeed([{ ...zeroWorkCodexStop, observationOnly: true as const }]),
                getUsageLimitedProviderInstances: () =>
                  Effect.succeed(
                    new Map([
                      [claudeMain, nullRefusal],
                      [codexMain, nullRefusal],
                      [codexSpare, nullRefusal],
                    ]),
                  ),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command, recorder) =>
                  Effect.gen(function* () {
                    const targetId =
                      command.type === "message.dispatch"
                        ? (command.modelSelection?.instanceId ?? agAsd)
                        : agAsd;
                    if (recorder) {
                      yield* recorder.route(evidenceKey(targetId), {
                        candidates: [{ id: evidenceKey(targetId), reason: "eligible" }],
                        omitted: 0,
                      });
                    }
                    yield* Queue.offer(dispatched, command);
                    return {} as never;
                  }),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed(fleetSettings),
                streamChanges: Stream.never,
              }),
              Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(fleetProviders),
                streamChanges: Stream.never,
              }),
              Layer.mock(AccountRouting.AccountRouting)({
                releaseAllowedHolds: Effect.succeed(false),
                creditAccess: () => Effect.succeed(NO_CREDIT_ACCESS),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const command = yield* Queue.take(dispatched);
          assert(command.type === "message.dispatch");
          assert.deepEqual(command.modelSelection, {
            instanceId: agAsd,
            model: "gemini-4-argon",
            options: [{ id: "thinking_level", value: "medium" }],
          });
          assert.equal(command.automaticContinuationOfRunId, runId);
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(
            yield* sql`SELECT snapshot ->> 'reason' AS reason, selected_key FROM usage_stop_decisions`,
            [{ reason: "selected", selected_key: evidenceKey(agAsd) }],
          );
        }).pipe(Effect.provide(Layer.merge(layer, SqlitePersistence.layerMemory)));
      }),
  );

  it.effect(
    "sweep wakes when a scheduled task's cross-provider fallback limit ends on a null-reset zero-work stop",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const queries = yield* Queue.unbounded<number>();
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getSignedOutCandidates: () => Effect.succeed([]),
                getLimitRecoveryCandidates: () =>
                  Clock.currentTimeMillis.pipe(
                    Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - now)),
                    Effect.as([zeroWorkCodexStop]),
                  ),
                getUsageLimitedProviderInstances: () =>
                  Effect.succeed(
                    new Map([
                      [claudeMain, nullRefusal],
                      [codexMain, nullRefusal],
                      [codexSpare, nullRefusal],
                      [agAsd, [{ resetAt: freedAt, refusedAt: "2026-10-29T11:59:00.000Z" }]],
                      [agAkucheri, nullRefusal],
                    ]),
                  ),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed(fleetSettings),
                streamChanges: Stream.never,
              }),
              Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(fleetProviders),
                streamChanges: Stream.never,
              }),
              Layer.mock(AccountRouting.AccountRouting)({
                releaseAllowedHolds: Effect.succeed(false),
                creditAccess: () => Effect.succeed(NO_CREDIT_ACCESS),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          assert.equal(yield* Queue.take(queries), 0);
          yield* TestClock.adjust("10 minutes");
          assert.equal(yield* Queue.take(queries), 120_000);
        }).pipe(Effect.provide(layer));
      }),
  );
});

it.effect("backs off instead of tight-looping when limit recovery is deferred", () =>
  Effect.gen(function* () {
    const startMs = Date.parse(resetAt) + 60_000;
    yield* TestClock.setTime(startMs);
    const dispatches = yield* Queue.unbounded<CommandId>();
    const deferredCandidate = {
      ...thread,
      limitRecovery: {
        runId,
        resetAt,
        autoResume: true,
        requestId: CommandId.make("req:deferred:1"),
      },
    };
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getSignedOutCandidates: () => Effect.succeed([]),
            getLimitRecoveryCandidates: () => Effect.succeed([deferredCandidate]),
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command: { readonly commandId: CommandId }) =>
              Queue.offer(dispatches, command.commandId).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Orchestrator.OrchestratorRecoveryDeferredError({
                      commandId: command.commandId,
                      threadId: deferredCandidate.id,
                      reason: "low_remaining_headroom",
                    }),
                  ),
                ),
              ),
          } as never),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
              failoverLimitedThreads: false,
              redeemUsageResets: false,
            } as never),
            streamChanges: Stream.never,
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider("claudeAgent")]),
            streamChanges: Stream.never,
          }),
          Layer.mock(AccountRouting.AccountRouting)({
            releaseAllowedHolds: Effect.succeed(false),
            creditAccess: () => Effect.succeed(NO_CREDIT_ACCESS),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const firstId = yield* Queue.take(dispatches);
      assert.isTrue(firstId.startsWith("limit-resume:"));
      // Must stay idle across 55 seconds (11 scheduler ticks) until LIFT_RECHECK_MS (60s).
      yield* TestClock.adjust("55 seconds");
      assert.equal(yield* Queue.size(dispatches), 0);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(dispatches), firstId);
    }).pipe(Effect.provide(layer));
  }),
);
