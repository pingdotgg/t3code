import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  UsageLimitSourceId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  limitRecoveryCommand,
  type UsageLimitClearanceContext,
} from "./UsageLimitRecoveryWorker.ts";

const makeProvider = (overrides?: Partial<ServerProvider>): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-19T12:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.effect("idle sweeps skip SQL until the next wake time, relevant event, or usage update", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const sourceChanges = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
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
          ServerSettings.layerTest({
            autoResumeLimitedThreads: true,
            snoozeLimitedThreads: false,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
            streamChanges: Stream.fromQueue(providerChanges),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.succeed([]),
            streamChanges: Stream.fromQueue(sourceChanges),
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunHostWork: Effect.succeed(false),
          }),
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

      const snapshot = makeProvider({
        availability: "unavailable",
        usageLimits: {
          checkedAt: "2026-07-01T09:01:40.000Z",
          windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
        },
      });
      yield* Queue.offer(providerChanges, [snapshot]);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(queries), 100_000);

      // An unrelated change (same usage signature) does not trigger another SQL sweep;
      // changing only availability does wake the sweep at 110s, followed by the hub update at 120s.
      yield* Queue.offer(providerChanges, [{ ...snapshot, checkedAt: "2026-07-01T09:01:45.000Z" }]);
      yield* TestClock.adjust("5 seconds");
      yield* Queue.offer(providerChanges, [{ ...snapshot, availability: "available" }]);
      yield* TestClock.adjust("10 seconds");
      assert.equal(yield* Queue.take(queries), 110_000);

      yield* Queue.offer(sourceChanges, [
        {
          id: UsageLimitSourceId.make("hub-1"),
          kind: "cliproxy",
          label: "Hub",
          origin: "https://hub.example",
          checkedAt: "2026-07-01T09:02:00.000Z",
          accounts: [],
        },
      ]);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(queries), 120_000);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refreshes waiting providers on an unattended server with no client lease", () =>
  Effect.gen(function* () {
    const startIso = "2026-07-01T09:00:00.000Z";
    const startMs = Date.parse(startIso);
    const resetIso = "2026-07-01T12:00:00.000Z";
    yield* TestClock.setTime(startMs);

    const providerRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
      makeProvider({
        checkedAt: startIso,
        usageLimits: {
          checkedAt: startIso,
          windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
        },
      }),
    ]);
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const refreshes = yield* Queue.unbounded<string>();
    const dispatched = yield* Queue.unbounded<OrchestrationV2Command>();
    const hostWorkRef = yield* Ref.make(false);

    const waitingCandidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      id: ThreadId.make("thread:headless"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" },
      status: "failed",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: resetIso,
      latestRunId: RunId.make("run:headless"),
      latestRunCompletedAt: DateTime.makeUnsafe(startMs),
      updatedAt: DateTime.makeUnsafe(startMs),
      archivedAt: null,
      settledOverride: null,
      pendingRuntimeRequest: null,
      limitRecovery: {
        runId: RunId.make("run:headless"),
        resetAt: resetIso,
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:headless"),
      },
      snoozedUntil: null,
    };

    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([waitingCandidate]),
            getLimitRecoveryWakeAt: () => Effect.succeed(Date.parse(resetIso)),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Queue.offer(dispatched, command as OrchestrationV2Command).pipe(
                Effect.as({} as never),
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
          }),
          ServerSettings.layerTest({
            autoResumeLimitedThreads: true,
            snoozeLimitedThreads: false,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Ref.get(providerRef),
            streamChanges: Stream.fromQueue(providerChanges),
            refreshUsageLimits: (instanceId) =>
              Effect.gen(function* () {
                // Multi-step provider/hub probes can exceed 15s and must not be truncated by the worker.
                yield* Effect.sleep("20 seconds");
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                yield* Queue.offer(refreshes, instanceId ?? "all");
                const cleared = [
                  makeProvider({
                    checkedAt: nowIso,
                    usageLimits: {
                      checkedAt: nowIso,
                      windows: [
                        { id: "primary", kind: "session", label: "Session", usedPercent: 0 },
                      ],
                    },
                  }),
                ];
                yield* Ref.set(providerRef, cleared);
                yield* Queue.offer(providerChanges, cleared);
              }),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.succeed([]),
            streamChanges: Stream.never,
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunHostWork: Ref.get(hostWorkRef),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      // Constrained host (e.g. battery/locked) skips refresh at the 5-minute interval.
      yield* TestClock.adjust("5 minutes");
      // Once host work is allowed (still with zero client leases), the next interval starts a 20s refresh and resumes.
      yield* Ref.set(hostWorkRef, true);
      yield* TestClock.adjust("5 minutes");
      yield* TestClock.adjust("20 seconds");
      assert.equal(yield* Queue.take(refreshes), "codex");
      yield* TestClock.adjust("5 seconds");
      const command = yield* Queue.take(dispatched);
      assert(command.type === "message.dispatch");
      assert.isTrue(command.commandId.startsWith("limit-resume-early:"));
      assert.equal(command.usageLimitContinuationOfRunId, waitingCandidate.latestRunId);
      assert.equal(command.usageLimitClearedAt, "2026-07-01T09:10:20.000Z");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "does not dispatch an early retry when usage turns exhausted during candidate lookup",
  () =>
    Effect.gen(function* () {
      const startIso = "2026-07-01T09:00:00.000Z";
      const startMs = Date.parse(startIso);
      const clearIso = "2026-07-01T09:01:00.000Z";
      const exhaustedIso = "2026-07-01T09:01:05.000Z";
      const resetIso = "2026-07-01T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(clearIso));

      const providerRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider({
          checkedAt: clearIso,
          usageLimits: {
            checkedAt: clearIso,
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
          },
        }),
      ]);
      const dispatched: Array<OrchestrationV2Command> = [];
      const swept = yield* Queue.unbounded<void>();
      const waitingCandidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
        id: ThreadId.make("thread:superseded"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" },
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: resetIso,
        latestRunId: RunId.make("run:superseded"),
        latestRunCompletedAt: DateTime.makeUnsafe(startMs),
        updatedAt: DateTime.makeUnsafe(startMs),
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        limitRecovery: {
          runId: RunId.make("run:superseded"),
          resetAt: resetIso,
          autoResume: true,
          snooze: false,
          requestId: CommandId.make("arm:superseded"),
        },
        snoozedUntil: null,
      };

      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Ref.set(providerRef, [
                  makeProvider({
                    checkedAt: exhaustedIso,
                    usageLimits: {
                      checkedAt: exhaustedIso,
                      windows: [
                        { id: "primary", kind: "session", label: "Session", usedPercent: 100 },
                      ],
                    },
                  }),
                ]).pipe(Effect.as([waitingCandidate])),
              // Runs only after the sweep finishes evaluating candidates without dispatching.
              getLimitRecoveryWakeAt: () =>
                Queue.offer(swept, undefined).pipe(Effect.as(Date.parse(resetIso))),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                }).pipe(Effect.as({} as never)),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
            }),
            ServerSettings.layerTest({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Ref.get(providerRef),
              streamChanges: Stream.never,
            }),
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.succeed([]),
              streamChanges: Stream.never,
            }),
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(false),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        yield* Queue.take(swept);
        assert.isEmpty(dispatched);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("still refreshes waiting targets when another candidate's dispatch fails", () =>
  Effect.gen(function* () {
    const startIso = "2026-07-01T09:00:00.000Z";
    const startMs = Date.parse(startIso);
    const resetIso = "2026-07-01T12:00:00.000Z";
    yield* TestClock.setTime(startMs);

    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const refreshed = yield* Queue.unbounded<string>();
    const failingCandidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      id: ThreadId.make("thread:failing"),
      providerInstanceId: codexId,
      modelSelection: { instanceId: codexId, model: "gpt-6.2-sol" },
      status: "failed",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: startIso,
      latestRunId: RunId.make("run:failing"),
      latestRunCompletedAt: DateTime.makeUnsafe(startMs - 60_000),
      updatedAt: DateTime.makeUnsafe(startMs - 60_000),
      archivedAt: null,
      settledOverride: null,
      pendingRuntimeRequest: null,
      limitRecovery: {
        runId: RunId.make("run:failing"),
        resetAt: startIso,
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:failing"),
      },
      snoozedUntil: null,
    };
    const waitingCandidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      ...failingCandidate,
      id: ThreadId.make("thread:waiting"),
      providerInstanceId: claudeId,
      modelSelection: { instanceId: claudeId, model: "claude-sonnet-5-5" },
      usageLimitResetAt: resetIso,
      latestRunId: RunId.make("run:waiting"),
      limitRecovery: {
        runId: RunId.make("run:waiting"),
        resetAt: resetIso,
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:waiting"),
      },
    };
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([failingCandidate, waitingCandidate]),
            getLimitRecoveryWakeAt: () => Effect.succeed(Date.parse(resetIso)),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: () => Effect.fail("persistent dispatch failure" as never),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
          }),
          ServerSettings.layerTest({
            autoResumeLimitedThreads: true,
            snoozeLimitedThreads: false,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              makeProvider({
                instanceId: claudeId,
                driver: ProviderDriverKind.make("claudeAgent"),
                checkedAt: startIso,
                usageLimits: {
                  checkedAt: startIso,
                  windows: [
                    { id: "five_hour", kind: "session", label: "Session", usedPercent: 100 },
                  ],
                },
              }),
            ]),
            streamChanges: Stream.never,
            refreshUsageLimits: (instanceId) =>
              Queue.offer(refreshed, instanceId ?? "all").pipe(Effect.asVoid),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.succeed([]),
            streamChanges: Stream.never,
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunHostWork: Effect.succeed(true),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      yield* TestClock.adjust("5 minutes");
      assert.equal(yield* Queue.take(refreshed), "claudeAgent");
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (
  failedAgoMs: number,
  resetAgoMs: number,
  overrides?: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate>,
) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    },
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
    ...overrides,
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
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });
});

describe("limitRecoveryCommand early allowance restoration", () => {
  const resetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 3 * HOUR_MS));
  const freshAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 10_000));
  const staleAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - HOUR_MS));

  const armedThread = (
    overrides?: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate>,
  ): ProjectionStore.ProjectionLimitRecoveryCandidate =>
    failedThread(HOUR_MS, -3 * HOUR_MS, {
      usageLimitResetAt: resetAt,
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt,
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:1"),
      },
      ...overrides,
    });

  it("dispatches an early continuation when a fresh provider reading shows capacity restored", () => {
    const thread = armedThread();
    const clearance: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              { id: "primary", kind: "session", label: "Session", usedPercent: 0 },
              { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 25 },
            ],
          },
        }),
      ],
    };
    const command = limitRecoveryCommand(thread, true, nowMs, false, clearance);
    assert(command?.type === "message.dispatch");
    assert.equal(command.usageLimitContinuationOfRunId, thread.latestRunId);
    assert.equal(command.usageLimitClearedAt, freshAt);
  });

  it("rejects stale, unavailable, empty, still-exhausted, and waitForReset readings before reset", () => {
    const thread = armedThread();
    const cases: ReadonlyArray<UsageLimitClearanceContext> = [
      {
        providers: [
          makeProvider({
            usageLimits: {
              checkedAt: staleAt,
              windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
            },
          }),
        ],
      },
      {
        providers: [
          makeProvider({
            usageLimits: {
              checkedAt: freshAt,
              windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
              unavailable: { reason: "probeFailed" },
            },
          }),
        ],
      },
      {
        providers: [
          makeProvider({
            usageLimits: { checkedAt: freshAt, windows: [] },
          }),
        ],
      },
      {
        providers: [
          makeProvider({
            usageLimits: {
              checkedAt: freshAt,
              windows: [
                { id: "primary", kind: "session", label: "Session", usedPercent: 0 },
                { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 100 },
              ],
            },
          }),
        ],
      },
    ];
    for (const clearance of cases) {
      assert.isNull(limitRecoveryCommand(thread, true, nowMs, false, clearance));
    }

    const clear: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
          },
        }),
      ],
    };
    const waiting = armedThread({
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt,
        autoResume: true,
        snooze: false,
        waitForReset: true,
        requestId: CommandId.make("arm:wait"),
      },
    });
    assert.isNull(limitRecoveryCommand(waiting, true, nowMs, false, clear));
    const atReset = limitRecoveryCommand(waiting, true, Date.parse(resetAt), false, clear);
    assert(atReset?.type === "message.dispatch");
    assert.isUndefined(atReset.usageLimitClearedAt);
  });

  it("preserves manual arming on a shifted waitForReset deadline and matches Z/+00:00 instants", () => {
    const shiftedResetAt = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(resetAt) + 1_000));
    const shiftedThread = armedThread({
      usageLimitResetAt: shiftedResetAt,
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt,
        autoResume: true,
        snooze: false,
        waitForReset: true,
        requestId: CommandId.make("arm:wait"),
      },
    });
    // Even with global autoResume=false, revising the deadline keeps the thread armed.
    const rearm = limitRecoveryCommand(shiftedThread, false, nowMs, false);
    assert(rearm?.type === "thread.metadata.update");
    assert.equal(rearm.limitRecovery?.resetAt, shiftedResetAt);
    assert.isTrue(rearm.limitRecovery?.autoResume);
    // A revised deadline found after long downtime still re-arms instead of being dropped.
    const longAfter =
      Date.parse(shiftedResetAt) + UsageLimitRecoveryWorker.MAX_OVERDUE_ARM_MS + 60_000;
    assert(
      limitRecoveryCommand(shiftedThread, false, longAfter, false)?.type ===
        "thread.metadata.update",
    );

    const offsetThread = armedThread({
      usageLimitResetAt: resetAt.replace("Z", "+00:00"),
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt,
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:offset"),
      },
    });
    const clear: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
          },
        }),
      ],
    };
    const offsetCmd = limitRecoveryCommand(offsetThread, false, nowMs, false, clear);
    assert(offsetCmd?.type === "message.dispatch");
  });

  it("requires positive evidence for the failed model and ignores HTTP display quotas", () => {
    const unrelatedModelClearance: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "Session",
                usedPercent: 0,
                modelIds: ["other-model"],
              },
            ],
          },
        }),
      ],
    };
    assert.isNull(limitRecoveryCommand(armedThread(), true, nowMs, false, unrelatedModelClearance));

    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const opencodeNonGoThread = armedThread({
      providerInstanceId: opencodeInstanceId,
      modelSelection: { instanceId: opencodeInstanceId, model: "anthropic/claude-sonnet" },
    });
    const opencodeGoOnlyClearance: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
          usageLimits: {
            checkedAt: freshAt,
            windows: [{ id: "go_session", kind: "session", label: "Go", usedPercent: 10 }],
          },
        }),
      ],
    };
    assert.isNull(
      limitRecoveryCommand(opencodeNonGoThread, true, nowMs, false, opencodeGoOnlyClearance),
    );

    const exhaustedCodexWithHttpDisplay: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
          },
        }),
      ],
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("http-1"),
          kind: "http",
          label: "Display budget",
          checkedAt: freshAt,
          accounts: [],
          quotaAccounts: [
            {
              id: "budget",
              label: "Budget",
              providerInstanceId: ProviderInstanceId.make("codex"),
              windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 15 }],
            },
          ],
        },
      ],
    };
    assert.isNull(
      limitRecoveryCommand(armedThread(), true, nowMs, false, exhaustedCodexWithHttpDisplay),
    );
  });

  it("ignores the Codex seat credit cap and unrelated Claude model-scoped windows", () => {
    const codexSeatThread = armedThread();
    const codexSeatClearance: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              { id: "primary", kind: "session", label: "Session", usedPercent: 0 },
              { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 10 },
              {
                id: "individual",
                kind: "monthly",
                label: "Monthly credit limit",
                usedPercent: 100,
              },
            ],
          },
        }),
      ],
    };
    const codexSeatCmd = limitRecoveryCommand(
      codexSeatThread,
      true,
      nowMs,
      false,
      codexSeatClearance,
    );
    assert(codexSeatCmd?.type === "message.dispatch");

    const codexCreditOnlyClearance: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              {
                id: "individual",
                kind: "monthly",
                label: "Monthly credit limit",
                usedPercent: 100,
              },
            ],
          },
        }),
      ],
    };
    assert.isNull(
      limitRecoveryCommand(codexSeatThread, true, nowMs, false, codexCreditOnlyClearance),
    );

    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeClearance: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          instanceId: claudeInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent: 0 },
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 10 },
              { id: "seven_day_opus", kind: "weekly", label: "Weekly · Opus", usedPercent: 100 },
            ],
          },
        }),
      ],
    };
    const sonnetThread = armedThread({
      providerInstanceId: claudeInstanceId,
      modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-5-5" },
    });
    const opusThread = armedThread({
      providerInstanceId: claudeInstanceId,
      modelSelection: { instanceId: claudeInstanceId, model: "claude-opus-5-5" },
    });
    assert(
      limitRecoveryCommand(sonnetThread, true, nowMs, false, claudeClearance)?.type ===
        "message.dispatch",
    );
    assert.isNull(limitRecoveryCommand(opusThread, true, nowMs, false, claudeClearance));
  });

  it("allows limit-owned snoozes to resume early while respecting manual snoozes", () => {
    const clear: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: freshAt,
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
          },
        }),
      ],
    };
    const limitSnoozed = armedThread({
      snoozedUntil: DateTime.makeUnsafe(resetAt),
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt,
        autoResume: true,
        snooze: true,
        requestId: CommandId.make("arm:snooze"),
      },
    });
    const earlyCmd = limitRecoveryCommand(limitSnoozed, true, nowMs, true, clear);
    assert(earlyCmd?.type === "message.dispatch");
    assert.equal(earlyCmd.usageLimitClearedAt, freshAt);

    const manualSnoozeSameTime = armedThread({
      snoozedUntil: DateTime.makeUnsafe(resetAt),
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt,
        autoResume: true,
        snooze: false,
        requestId: CommandId.make("arm:manual"),
      },
    });
    assert.isNull(limitRecoveryCommand(manualSnoozeSameTime, true, nowMs, false, clear));

    const manualSnoozeOtherTime = armedThread({
      snoozedUntil: DateTime.makeUnsafe(nowMs + 2 * HOUR_MS),
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt,
        autoResume: true,
        snooze: true,
        requestId: CommandId.make("arm:manual2"),
      },
    });
    assert.isNull(limitRecoveryCommand(manualSnoozeOtherTime, true, nowMs, false, clear));
  });

  it("resumes early from a CLIProxyAPI hub using each routed account's driver", () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeThread = armedThread({
      providerInstanceId: claudeInstanceId,
      modelSelection: { instanceId: claudeInstanceId, model: "gpt-6.2-sol" },
    });
    const hubProvider = makeProvider({
      instanceId: claudeInstanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated", endpoint: "https://hub.example" },
      usageLimits: undefined,
    });
    const spentHub: UsageLimitClearanceContext = {
      providers: [hubProvider],
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("hub-1"),
          kind: "cliproxy",
          label: "Hub",
          origin: "https://hub.example",
          checkedAt: freshAt,
          accounts: [
            {
              id: "acct-a",
              driver: ProviderDriverKind.make("codex"),
              models: ["gpt-6.2-sol"],
              usageLimits: {
                checkedAt: freshAt,
                windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
              },
            },
          ],
        },
      ],
    };
    assert.isNull(limitRecoveryCommand(claudeThread, true, nowMs, false, spentHub));

    // A Codex hub account routed for a Claude frontend instance applies Codex's `individual` overflow rule.
    const restoredHub: UsageLimitClearanceContext = {
      providers: [hubProvider],
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("hub-1"),
          kind: "cliproxy",
          label: "Hub",
          origin: "https://hub.example",
          checkedAt: freshAt,
          accounts: [
            {
              id: "acct-a",
              driver: ProviderDriverKind.make("codex"),
              models: ["gpt-6.2-sol"],
              usageLimits: {
                checkedAt: freshAt,
                windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
              },
            },
            {
              id: "acct-b",
              driver: ProviderDriverKind.make("codex"),
              models: ["gpt-6.2-sol"],
              usageLimits: {
                checkedAt: freshAt,
                windows: [
                  { id: "primary", kind: "session", label: "Session", usedPercent: 0 },
                  { id: "individual", kind: "monthly", label: "Monthly credit", usedPercent: 100 },
                ],
              },
            },
          ],
        },
      ],
    };
    const cmd = limitRecoveryCommand(claudeThread, true, nowMs, false, restoredHub);
    assert(cmd?.type === "message.dispatch");
    assert.equal(cmd.usageLimitClearedAt, freshAt);
  });

  it("ignores partial updates whose untouched applicable window predates the failure", () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const sonnetThread = armedThread({
      providerInstanceId: claudeInstanceId,
      modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-5-5" },
    });
    const partialStaleSession: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          instanceId: claudeInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 40,
                checkedAt: staleAt,
              },
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20 },
            ],
          },
        }),
      ],
    };
    assert.isNull(limitRecoveryCommand(sonnetThread, true, nowMs, false, partialStaleSession));

    // A carried-forward exhausted window whose reset passed after its own reading timestamp
    // must stay blocked when only another window was updated later.
    const exhaustedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 30_000));
    const resetBetweenReadings = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 20_000));
    const carriedForwardExhausted: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          instanceId: claudeInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: resetBetweenReadings,
                checkedAt: exhaustedAt,
              },
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20 },
            ],
          },
        }),
      ],
    };
    assert.isNull(limitRecoveryCommand(sonnetThread, true, nowMs, false, carriedForwardExhausted));

    // A fresh exhausted reading with an already-passed resetsAt never proves capacity returned.
    const freshExhaustedPastReset: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          instanceId: claudeInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: resetBetweenReadings,
              },
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20 },
            ],
          },
        }),
      ],
    };
    assert.isNull(limitRecoveryCommand(sonnetThread, true, nowMs, false, freshExhaustedPastReset));

    // When all windows applicable to Sonnet are fresh, a stale unrelated Opus window does not block.
    const staleUnrelatedWindow: UsageLimitClearanceContext = {
      providers: [
        makeProvider({
          instanceId: claudeInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt: freshAt,
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent: 0 },
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20 },
              {
                id: "seven_day_opus",
                kind: "weekly",
                label: "Weekly · Opus",
                usedPercent: 100,
                checkedAt: staleAt,
              },
            ],
          },
        }),
      ],
    };
    const earlyCmd = limitRecoveryCommand(sonnetThread, true, nowMs, false, staleUnrelatedWindow);
    assert(earlyCmd?.type === "message.dispatch");
    assert.isTrue(earlyCmd.commandId.startsWith("limit-resume-early:"));
    assert.isTrue(earlyCmd.messageId.startsWith("limit-resume-early:"));
    const atResetCmd = limitRecoveryCommand(
      sonnetThread,
      true,
      Date.parse(resetAt),
      false,
      staleUnrelatedWindow,
    );
    assert(atResetCmd?.type === "message.dispatch");
    assert.isTrue(atResetCmd.commandId.startsWith("limit-resume:"));
    assert.isFalse(atResetCmd.commandId.startsWith("limit-resume-early:"));
    assert.notEqual(earlyCmd.commandId, atResetCmd.commandId);
  });

  it("reconciles duplicate hub account readings by latest timestamp and keeps rotated retry IDs bounded", () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const thread = armedThread({
      providerInstanceId: claudeInstanceId,
      modelSelection: { instanceId: claudeInstanceId, model: "gpt-6.2-sol" },
    });
    const hubProvider = makeProvider({
      instanceId: claudeInstanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated", endpoint: "https://hub.example" },
      usageLimits: undefined,
    });
    const olderClearAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 20_000));
    const newerExhaustedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 5_000));
    const conflictingSources: UsageLimitClearanceContext = {
      providers: [hubProvider],
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("hub-1"),
          kind: "cliproxy",
          label: "Hub 1",
          origin: "https://hub.example",
          checkedAt: olderClearAt,
          accounts: [
            {
              id: "acct-a",
              driver: ProviderDriverKind.make("codex"),
              models: ["gpt-6.2-sol"],
              usageLimits: {
                checkedAt: olderClearAt,
                windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
              },
            },
          ],
        },
        {
          id: UsageLimitSourceId.make("hub-2"),
          kind: "cliproxy",
          label: "Hub 2",
          origin: "https://hub.example",
          checkedAt: newerExhaustedAt,
          accounts: [
            {
              id: "acct-a",
              driver: ProviderDriverKind.make("codex"),
              models: ["gpt-6.2-sol"],
              usageLimits: {
                checkedAt: newerExhaustedAt,
                windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
              },
            },
          ],
        },
      ],
    };
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, false, conflictingSources));

    // A newer reading that removes the requested model also supersedes an older routed reading,
    // including for same-driver accounts where hubRoutes would otherwise fall back to the driver.
    const codexHubProvider = makeProvider({
      auth: { status: "authenticated", endpoint: "https://hub.example" },
      usageLimits: undefined,
    });
    const codexHubThread = armedThread({
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" },
    });
    const removedModelSources: UsageLimitClearanceContext = {
      providers: [hubProvider, codexHubProvider],
      usageLimitSources: [
        conflictingSources.usageLimitSources![0]!,
        {
          id: UsageLimitSourceId.make("hub-2"),
          kind: "cliproxy",
          label: "Hub 2",
          origin: "https://hub.example",
          checkedAt: newerExhaustedAt,
          accounts: [
            {
              id: "acct-a",
              driver: ProviderDriverKind.make("codex"),
              models: ["other-model"],
              usageLimits: {
                checkedAt: newerExhaustedAt,
                windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
              },
            },
          ],
        },
      ],
    };
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, false, removedModelSources));
    assert.isNull(limitRecoveryCommand(codexHubThread, true, nowMs, false, removedModelSources));

    // Equal-timestamp conflicting readings for a suffixed model stay blocked regardless of order.
    const suffixedThread = armedThread({
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.2-sol(high)",
      },
    });
    const tiedSourceA: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub-tie-a"),
      kind: "cliproxy",
      label: "Hub Tie A",
      origin: "https://hub.example",
      checkedAt: newerExhaustedAt,
      accounts: [
        {
          id: "acct-a",
          driver: ProviderDriverKind.make("codex"),
          models: ["gpt-6.2-sol"],
          usageLimits: {
            checkedAt: newerExhaustedAt,
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
          },
        },
      ],
    };
    const tiedSourceB: UsageLimitSourceSnapshot = {
      ...tiedSourceA,
      id: UsageLimitSourceId.make("hub-tie-b"),
      label: "Hub Tie B",
      accounts: [{ ...tiedSourceA.accounts[0]!, models: ["other-model"] }],
    };
    assert.isNull(
      limitRecoveryCommand(suffixedThread, true, nowMs, false, {
        providers: [codexHubProvider],
        usageLimitSources: [tiedSourceA, tiedSourceB],
      }),
    );
    assert.isNull(
      limitRecoveryCommand(suffixedThread, true, nowMs, false, {
        providers: [codexHubProvider],
        usageLimitSources: [tiedSourceB, tiedSourceA],
      }),
    );

    // Another routed account whose latest reading is clear still resumes early.
    const withClearedPeer: UsageLimitClearanceContext = {
      providers: [hubProvider],
      usageLimitSources: [
        ...conflictingSources.usageLimitSources!,
        {
          id: UsageLimitSourceId.make("hub-3"),
          kind: "cliproxy",
          label: "Hub 3",
          origin: "https://hub.example",
          checkedAt: olderClearAt,
          accounts: [
            {
              id: "acct-b",
              driver: ProviderDriverKind.make("codex"),
              models: ["gpt-6.2-sol"],
              usageLimits: {
                checkedAt: olderClearAt,
                windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
              },
            },
          ],
        },
      ],
    };
    let current = thread;
    const seenIds = new Set<string>();
    const lengths: Array<number> = [];
    for (let i = 0; i < 6; i++) {
      const cmd = limitRecoveryCommand(current, true, nowMs, false, withClearedPeer);
      assert(cmd?.type === "message.dispatch");
      assert.isFalse(seenIds.has(cmd.commandId));
      seenIds.add(cmd.commandId);
      lengths.push(cmd.commandId.length);
      current = armedThread({
        providerInstanceId: claudeInstanceId,
        modelSelection: { instanceId: claudeInstanceId, model: "gpt-6.2-sol" },
        limitRecovery: {
          ...current.limitRecovery!,
          requestId: cmd.commandId,
        },
      });
    }
    // Rotated generations keep a fixed bounded length instead of nesting identity prefixes.
    assert.equal(lengths[1], lengths[5]);
  });
});
