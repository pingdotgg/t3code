import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand, seatMoveCommands } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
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
          Layer.mock(ProviderRegistry.ProviderRegistry)({ streamChanges: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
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
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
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
    assert.equal(arm?.type, "thread.metadata.update");
  });
});

describe("seatMoveCommands", () => {
  const failedOn = ProviderInstanceId.make("claude-a");
  const window = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) =>
    ({
      id: `w-${usedPercent}-${extra.windowDurationMins ?? 300}`,
      kind: "session",
      label: "Session",
      usedPercent,
      windowDurationMins: 300,
      ...extra,
    }) satisfies ServerProviderUsageWindow;
  const provider = (
    instanceId: string,
    windows: ReadonlyArray<ServerProviderUsageWindow> | null,
    extra: Partial<ServerProvider> = {},
  ) =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      status: "ready",
      models: [
        { slug: "claude-opus", name: "Opus", isCustom: false },
        { slug: "claude-haiku", name: "Haiku", isCustom: false, isDefault: true },
      ],
      ...(windows === null
        ? {}
        : { usageLimits: { checkedAt: "2026-10-19T11:59:00.000Z", windows } }),
      ...extra,
    }) as unknown as ServerProvider;
  // Failed an hour ago; its reset is three hours ahead, past the default wait window.
  const thread = failedThread(HOUR_MS, -3 * HOUR_MS);
  const moveOn = { move: true, waitForResetMs: HOUR_MS };
  const context = (
    extra: Partial<ProjectionStore.ProjectionSeatMoveContext> = {},
  ): ProjectionStore.ProjectionSeatMoveContext => ({
    failedInstanceId: failedOn,
    currentModelSelection: { instanceId: failedOn, model: "claude-opus" },
    limitedInstances: [{ instanceId: failedOn, resetAt: thread.usageLimitResetAt! }],
    ...extra,
  });
  const source = provider("claude-a", [window(100)]);
  const groups: ReadonlyMap<string, string> = new Map(
    ["claude-a", "claude-b", "claude-c", "claude-d"].map((id) => [id, "personal"] as const),
  );
  const switchTarget = (commands: ReadonlyArray<OrchestrationV2Command> | null) => {
    const command = commands?.[0];
    return command?.type === "provider.switch" ? command.modelSelection : undefined;
  };

  it("stays put without another instance", () => {
    assert.isNull(seatMoveCommands(thread, context(), [source], nowMs, groups, moveOn));
  });

  it("moves only between instances of the failed instance's group", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    // A seat without a group never moves, nor takes a thread.
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, new Map(), moveOn));
    assert.isNull(
      seatMoveCommands(
        thread,
        context(),
        providers,
        nowMs,
        new Map([["claude-a", "personal"]]),
        moveOn,
      ),
    );
    // A work seat with room never takes a personal thread.
    assert.isNull(
      seatMoveCommands(
        thread,
        context(),
        providers,
        nowMs,
        new Map([
          ["claude-a", "personal"],
          ["claude-b", "work"],
        ]),
        moveOn,
      ),
    );
    assert.isNotNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("never moves to an instance that is itself limited", () => {
    const providers = [
      source,
      provider("claude-b", [
        window(40),
        window(100, { kind: "weekly", windowDurationMins: 10080 }),
      ]),
    ];
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("treats unknown readings as no room", () => {
    for (const unknown of [
      provider("claude-b", null),
      provider("claude-b", []),
      provider("claude-b", [window(10)], {
        usageLimits: {
          checkedAt: "2026-10-19T11:59:00.000Z",
          windows: [window(10)],
          unavailable: { reason: "probeFailed" },
        },
      }),
    ]) {
      assert.isNull(seatMoveCommands(thread, context(), [source, unknown], nowMs, groups, moveOn));
    }
  });

  it("picks the instance with the most room in its shortest window, same model", () => {
    const providers = [
      source,
      // Little used weekly, but its shortest window is nearly full.
      provider("claude-b", [window(90), window(5, { kind: "weekly", windowDurationMins: 10080 })]),
      provider("claude-c", [window(30), window(80, { kind: "weekly", windowDurationMins: 10080 })]),
    ];
    const commands = seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn);
    assert.deepStrictEqual(switchTarget(commands), {
      instanceId: ProviderInstanceId.make("claude-c"),
      model: "claude-opus",
    });
    const resume = commands?.[1];
    assert.equal(resume?.type, "message.dispatch");
    if (resume?.type === "message.dispatch") {
      assert.equal(resume.manualContinuationOfRunId, thread.latestRunId);
      assert.equal(resume.text, "Continue where you left off.");
      assert.equal(resume.createdBy, "agent");
      assert.equal(resume.creationSource, "server");
    }
    // A re-sweep of the same failure issues the same command ids.
    assert.deepStrictEqual(
      seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn),
      commands,
    );
  });

  it("skips an instance the thread already hit its limit on until that reset", () => {
    const providers = [
      source,
      provider("claude-b", [window(10)]),
      provider("claude-c", [window(50)]),
    ];
    const limitedOnB = context({
      limitedInstances: [
        { instanceId: failedOn, resetAt: thread.usageLimitResetAt! },
        { instanceId: ProviderInstanceId.make("claude-b"), resetAt: thread.usageLimitResetAt! },
      ],
    });
    assert.equal(
      switchTarget(seatMoveCommands(thread, limitedOnB, providers, nowMs, groups, moveOn))
        ?.instanceId,
      "claude-c",
    );
    const passedOnB = context({
      limitedInstances: [
        { instanceId: ProviderInstanceId.make("claude-b"), resetAt: "2026-10-19T11:00:00.000Z" },
      ],
    });
    assert.equal(
      switchTarget(seatMoveCommands(thread, passedOnB, providers, nowMs, groups, moveOn))
        ?.instanceId,
      "claude-b",
    );
  });

  it("never chooses another driver or a disabled instance", () => {
    const providers = [
      source,
      provider("codex", [window(0)], { driver: ProviderDriverKind.make("codex") }),
      provider("claude-off", [window(0)], { enabled: false }),
    ];
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("only continues once the thread already sits on a seat with room", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    const moved = context({
      currentModelSelection: {
        instanceId: ProviderInstanceId.make("claude-b"),
        model: "claude-opus",
      },
    });
    const commands = seatMoveCommands(thread, moved, providers, nowMs, groups, moveOn);
    assert.deepStrictEqual(
      commands?.map((command) => command.type),
      ["message.dispatch"],
    );
  });

  it("waits on its own seat while the reset is within the wait window", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    for (const resetInMs of [HOUR_MS / 2, HOUR_MS]) {
      const soon = failedThread(HOUR_MS, -resetInMs);
      const soonContext = context({
        limitedInstances: [{ instanceId: failedOn, resetAt: soon.usageLimitResetAt! }],
      });
      assert.isNull(seatMoveCommands(soon, soonContext, providers, nowMs, groups, moveOn));
      // A window of 0 never waits.
      assert.equal(
        switchTarget(
          seatMoveCommands(soon, soonContext, providers, nowMs, groups, {
            move: true,
            waitForResetMs: 0,
          }),
        )?.instanceId,
        "claude-b",
      );
    }
  });

  it("waits past the window too while seat moves are off", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    assert.isNull(
      seatMoveCommands(thread, context(), providers, nowMs, groups, {
        move: false,
        waitForResetMs: HOUR_MS,
      }),
    );
  });

  describe("a seat the user picked", () => {
    const picked = (instanceId: string) =>
      context({
        currentModelSelection: {
          instanceId: ProviderInstanceId.make(instanceId),
          model: "gpt-5",
        },
      });
    // Reset within the window, seat moves off, and the picked seat in no group of the failed one.
    const soon = failedThread(HOUR_MS, -HOUR_MS / 2);
    const moveOff = { move: false, waitForResetMs: HOUR_MS };
    const codex = (windows: ReadonlyArray<ServerProviderUsageWindow> | null, extra = {}) =>
      provider("codex-work", windows, { driver: ProviderDriverKind.make("codex"), ...extra });

    it("continues there at once in any group and driver", () => {
      const commands = seatMoveCommands(
        soon,
        picked("codex-work"),
        [source, codex([window(10)])],
        nowMs,
        groups,
        moveOff,
      );
      assert.deepStrictEqual(
        commands?.map((command) => command.type),
        ["message.dispatch"],
      );
    });

    it("continues on a seat that reports no usage readings", () => {
      for (const unread of [
        codex(null),
        codex([]),
        codex([window(10)], {
          usageLimits: {
            checkedAt: "2026-10-19T11:59:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed" },
          },
        }),
      ]) {
        assert.isNotNull(
          seatMoveCommands(soon, picked("codex-work"), [source, unread], nowMs, groups, moveOff),
        );
      }
    });

    it("waits when the picked seat is full, limited, disabled or not ready", () => {
      const limitedOnPicked = context({
        currentModelSelection: {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "gpt-5",
        },
        limitedInstances: [
          { instanceId: failedOn, resetAt: soon.usageLimitResetAt! },
          { instanceId: ProviderInstanceId.make("codex-work"), resetAt: soon.usageLimitResetAt! },
        ],
      });
      assert.isNull(
        seatMoveCommands(
          soon,
          limitedOnPicked,
          [source, codex([window(10)])],
          nowMs,
          groups,
          moveOff,
        ),
      );
      for (const blocked of [
        codex([window(100)]),
        codex([window(10), window(100, { kind: "weekly", windowDurationMins: 10080 })]),
        codex([window(10)], { enabled: false }),
        codex([window(10)], { status: "error" }),
        codex([window(10)], { availability: "unavailable" }),
      ]) {
        assert.isNull(
          seatMoveCommands(soon, picked("codex-work"), [source, blocked], nowMs, groups, moveOff),
        );
      }
      // A picked seat missing from the registry is not known to be ready.
      assert.isNull(seatMoveCommands(soon, picked("codex-work"), [source], nowMs, groups, moveOff));
    });
  });

  it("leaves a failure whose reset passed to the plain resume", () => {
    const passed = failedThread(2 * HOUR_MS, HOUR_MS);
    const providers = [source, provider("claude-b", [window(10)])];
    assert.isNull(seatMoveCommands(passed, context(), providers, nowMs, groups, moveOn));
  });
});

it.effect("a sweep with moveLimitedThreads off never reads seats and arms as before", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = failedThread(HOUR_MS, -HOUR_MS);
    const armed: Array<string> = [];
    let seatReads = 0;
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
              work.pipe(Effect.orDie),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([thread]),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
            getSeatMoveContext: () => {
              seatReads++;
              return Effect.succeed(null);
            },
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            autoArmLimitRecovery: (input) =>
              Effect.sync(() => {
                armed.push(input.commandId);
              }) as never,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => {
              seatReads++;
              return [];
            }),
            streamChanges: Stream.never,
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
              moveLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Layer.build(layer).pipe(Effect.scoped);
    assert.equal(seatReads, 0);
    assert.deepStrictEqual(armed, [
      `limit-arm:${thread.id}:${thread.latestRunId}:${Date.parse(thread.usageLimitResetAt!)}`,
    ]);
  }),
);

it.effect(
  "a sweep with moveLimitedThreads off continues a thread the user moved to a seat with room",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const thread = { ...failedThread(HOUR_MS, -HOUR_MS / 2), seatChanged: true };
      const dispatched: Array<string> = [];
      const armed: Array<string> = [];
      const picked = ProviderInstanceId.make("codex-work");
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                work.pipe(Effect.orDie),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed([thread]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
              getSeatMoveContext: () =>
                Effect.succeed({
                  failedInstanceId: ProviderInstanceId.make("claude-a"),
                  currentModelSelection: { instanceId: picked, model: "gpt-5" },
                  limitedInstances: [],
                }),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command.commandId);
                }) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              autoArmLimitRecovery: (input) =>
                Effect.sync(() => {
                  armed.push(input.commandId);
                }) as never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: picked,
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  status: "ready",
                  models: [],
                } as unknown as ServerProvider,
              ]),
              streamChanges: Stream.never,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: true,
                snoozeLimitedThreads: false,
                moveLimitedThreads: false,
                limitWaitForResetMinutes: 60,
                providerInstances: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* Layer.build(layer).pipe(Effect.scoped);
      assert.deepStrictEqual(armed, []);
      assert.deepStrictEqual(dispatched, [`seat-move-resume:${thread.id}:${thread.latestRunId}`]);
    }),
);
