import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";
import {
  GOAL_CANCELLED_SENTINEL,
  GOAL_COMPLETE_SENTINEL,
  GOAL_WATCHDOG_SINGLE_IDLE_MS,
  GOAL_WATCHDOG_STALL_BACKOFF_MS,
  GOAL_WATCHDOG_SWARM_IDLE_MS,
  ThreadId,
  detectGoalSentinel,
} from "@t3tools/contracts";
import {
  diagnoseSwarmStall,
  evaluateGoalWatchdogThread,
  type GoalWatchdogMonitorSnapshot,
  type GoalWatchdogRecord,
} from "./GoalWatchdogLogic.ts";

const BASE_MS = Date.parse("2026-12-08T10:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function makeRecord(overrides: Partial<GoalWatchdogRecord> = {}): GoalWatchdogRecord {
  return {
    threadId: ThreadId.make("thread:goal-1"),
    enabled: true,
    status: "active",
    continuationCount: 0,
    consecutiveStalls: 0,
    lastProgressFingerprint: null,
    lastStallReason: null,
    enabledAt: iso(BASE_MS - 60_000),
    lastCheckedAt: null,
    lastWokenAt: null,
    lastObservedRunId: null,
    idleSince: null,
    updatedAt: iso(BASE_MS - 60_000),
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<GoalWatchdogMonitorSnapshot> = {},
): GoalWatchdogMonitorSnapshot {
  return {
    threadExists: true,
    archivedOrDeleted: false,
    settled: false,
    parentLive: false,
    parentHasActiveProviderGoal: false,
    parentHasActivePullRequestWatch: false,
    parentUsageLimited: false,
    latestRun: {
      id: "run:1",
      status: "completed",
      requestedAt: iso(BASE_MS - 30_000),
      startedAt: iso(BASE_MS - 29_000),
      completedAt: iso(BASE_MS - GOAL_WATCHDOG_SINGLE_IDLE_MS),
      errorClass: null,
      errorMessage: null,
    },
    assistantMessagesSinceEnabled: [
      {
        id: "msg:1",
        text: "Still working on part 1.",
        createdAt: iso(BASE_MS - GOAL_WATCHDOG_SINGLE_IDLE_MS),
      },
    ],
    children: [],
    progressFingerprint: '{"toolItemCount":1}',
    ...overrides,
  };
}

describe("detectGoalSentinel", () => {
  it("detects complete and cancelled sentinels and respects the last one", () => {
    assert.equal(detectGoalSentinel("All done!"), null);
    assert.equal(detectGoalSentinel(`Done.\n${GOAL_COMPLETE_SENTINEL}`), "complete");
    assert.equal(detectGoalSentinel(`Stopping.\n${GOAL_CANCELLED_SENTINEL}`), "cancelled");
    assert.equal(
      detectGoalSentinel(`${GOAL_COMPLETE_SENTINEL} then ${GOAL_CANCELLED_SENTINEL}`),
      "cancelled",
    );
  });
});

describe("evaluateGoalWatchdogThread", () => {
  it("waits 20s idle for single-agent threads before waking", () => {
    // Only 10s elapsed since completedAt: should wait, not wake.
    const tooEarly = evaluateGoalWatchdogThread(
      makeRecord(),
      makeSnapshot({
        latestRun: {
          id: "run:1",
          status: "completed",
          requestedAt: iso(BASE_MS - 15_000),
          startedAt: iso(BASE_MS - 14_000),
          completedAt: iso(BASE_MS - 10_000),
          errorClass: null,
          errorMessage: null,
        },
      }),
      { nowMs: BASE_MS },
    );
    assert.equal(tooEarly.action, "noop");
    if (tooEarly.action === "noop") {
      assert.isNotNull(tooEarly.idleSince);
      assert.include(tooEarly.skipReason, "waiting_idle_window");
    }

    // At 20s elapsed: wakes with single_idle.
    const ready = evaluateGoalWatchdogThread(makeRecord(), makeSnapshot(), { nowMs: BASE_MS });
    assert.equal(ready.action, "wake");
    if (ready.action !== "wake") return;
    assert.equal(ready.mode, "single_idle");
    assert.equal(ready.nextConsecutiveStalls, 0);
    assert.equal(ready.observedRunId, "run:1");
    assert.include(ready.prompt, GOAL_COMPLETE_SENTINEL);
    assert.include(ready.prompt, GOAL_CANCELLED_SENTINEL);
  });

  it("stops automatically on GOAL_COMPLETE or GOAL_CANCELLED sentinel", () => {
    const completed = evaluateGoalWatchdogThread(
      makeRecord(),
      makeSnapshot({
        assistantMessagesSinceEnabled: [
          {
            id: "msg:done",
            text: `Verified everything.\n${GOAL_COMPLETE_SENTINEL}`,
            createdAt: iso(BASE_MS - 5_000),
          },
        ],
      }),
      { nowMs: BASE_MS },
    );
    assert.equal(completed.action, "stop");
    if (completed.action === "stop") {
      assert.equal(completed.status, "completed");
    }

    const cancelled = evaluateGoalWatchdogThread(
      makeRecord(),
      makeSnapshot({
        assistantMessagesSinceEnabled: [
          {
            id: "msg:cancel",
            text: `Blocked permanently.\n${GOAL_CANCELLED_SENTINEL}`,
            createdAt: iso(BASE_MS - 5_000),
          },
        ],
      }),
      { nowMs: BASE_MS },
    );
    assert.equal(cancelled.action, "stop");
    if (cancelled.action === "stop") {
      assert.equal(cancelled.status, "cancelled");
    }
  });

  it("suppresses wakes when parent is live, has active provider goal, has active PR watch, or hit usage limit", () => {
    const live = evaluateGoalWatchdogThread(makeRecord(), makeSnapshot({ parentLive: true }), {
      nowMs: BASE_MS,
    });
    assert.equal(live.action, "noop");
    if (live.action === "noop") assert.equal(live.skipReason, "parent_live");

    const providerGoal = evaluateGoalWatchdogThread(
      makeRecord(),
      makeSnapshot({ parentHasActiveProviderGoal: true }),
      { nowMs: BASE_MS },
    );
    assert.equal(providerGoal.action, "noop");
    if (providerGoal.action === "noop") {
      assert.equal(providerGoal.skipReason, "provider_goal_active");
    }

    const prWatch = evaluateGoalWatchdogThread(
      makeRecord(),
      makeSnapshot({ parentHasActivePullRequestWatch: true }),
      { nowMs: BASE_MS },
    );
    assert.equal(prWatch.action, "noop");
    if (prWatch.action === "noop") {
      assert.equal(prWatch.skipReason, "pull_request_watch_active");
    }

    const usageLimited = evaluateGoalWatchdogThread(
      makeRecord(),
      makeSnapshot({ parentUsageLimited: true }),
      { nowMs: BASE_MS },
    );
    assert.equal(usageLimited.action, "noop");
    if (usageLimited.action === "noop") {
      assert.equal(usageLimited.skipReason, "parent_usage_limited");
    }
  });

  it("applies spaced backoff (30s -> 1m -> 2m -> 3m -> 5m) on identical stalls and pauses on the 6th", () => {
    let record = makeRecord();

    // 12 continuations with changing progress fingerprints never cap or stall.
    for (let i = 1; i <= 12; i += 1) {
      const completedAtMs = BASE_MS + i * 60_000;
      const decision = evaluateGoalWatchdogThread(
        record,
        makeSnapshot({
          latestRun: {
            id: `run:${i}`,
            status: "completed",
            requestedAt: iso(completedAtMs - 5_000),
            startedAt: iso(completedAtMs - 4_000),
            completedAt: iso(completedAtMs),
            errorClass: null,
            errorMessage: null,
          },
          progressFingerprint: `{"toolItemCount":${i}}`,
        }),
        { nowMs: completedAtMs + GOAL_WATCHDOG_SINGLE_IDLE_MS },
      );
      assert.equal(decision.action, "wake");
      if (decision.action !== "wake") return;
      assert.equal(decision.nextConsecutiveStalls, 0);
      record = makeRecord({
        ...record,
        continuationCount: record.continuationCount + 1,
        consecutiveStalls: decision.nextConsecutiveStalls,
        lastProgressFingerprint: decision.nextFingerprint,
        lastObservedRunId: decision.observedRunId,
        lastWokenAt: iso(completedAtMs + GOAL_WATCHDOG_SINGLE_IDLE_MS),
      });
    }
    assert.equal(record.continuationCount, 12);

    // 5 consecutive identical stalls follow spaced backoff delays.
    let cursorMs = BASE_MS + 20 * 60_000;
    for (let stall = 1; stall <= 5; stall += 1) {
      const expectedWaitMs = GOAL_WATCHDOG_STALL_BACKOFF_MS[stall - 1]!;
      const snap = makeSnapshot({
        latestRun: {
          id: `run:stall-${stall}`,
          status: "completed",
          requestedAt: iso(cursorMs - 5_000),
          startedAt: iso(cursorMs - 4_000),
          completedAt: iso(cursorMs),
          errorClass: null,
          errorMessage: null,
        },
        progressFingerprint: record.lastProgressFingerprint!,
      });

      // Just before the spaced wait expires: still waiting.
      const before = evaluateGoalWatchdogThread(record, snap, {
        nowMs: cursorMs + expectedWaitMs - 1_000,
      });
      assert.equal(before.action, "noop");

      // At the spaced wait: wakes with stall count incremented.
      const ready = evaluateGoalWatchdogThread(record, snap, {
        nowMs: cursorMs + expectedWaitMs,
      });
      assert.equal(ready.action, "wake");
      if (ready.action !== "wake") return;
      assert.equal(ready.nextConsecutiveStalls, stall);
      record = makeRecord({
        ...record,
        continuationCount: record.continuationCount + 1,
        consecutiveStalls: ready.nextConsecutiveStalls,
        lastObservedRunId: ready.observedRunId,
        lastWokenAt: iso(cursorMs + expectedWaitMs),
      });
      cursorMs += expectedWaitMs + 10_000;
    }

    // 6th consecutive identical stall backs off and pauses.
    const sixth = evaluateGoalWatchdogThread(
      record,
      makeSnapshot({
        latestRun: {
          id: "run:stall-6",
          status: "completed",
          requestedAt: iso(cursorMs - 5_000),
          startedAt: iso(cursorMs - 4_000),
          completedAt: iso(cursorMs),
          errorClass: null,
          errorMessage: null,
        },
        progressFingerprint: record.lastProgressFingerprint!,
      }),
      { nowMs: cursorMs + GOAL_WATCHDOG_STALL_BACKOFF_MS[4]! },
    );
    assert.equal(sixth.action, "backoff");
    if (sixth.action === "backoff") {
      assert.equal(sixth.consecutiveStalls, 6);
    }
  });

  it("handles 60s swarm idle check, child liveness, and diagnoses exact stall causes", () => {
    const activeChildSnapshot = makeSnapshot({
      children: [
        {
          subagentId: "sub:1",
          childThreadId: "thread:child-1",
          title: "Worker 1",
          origin: "app_owned",
          subagentStatus: "completed",
          completionDeliveryState: "pending",
          completedAt: null,
          updatedAt: iso(BASE_MS - 5_000),
          // Child itself is still live (e.g. waiting on its own native subagent).
          childLive: true,
          childLatestRunStatus: "completed",
          childErrorClass: null,
          childErrorMessage: null,
        },
      ],
    });
    const childLiveDecision = evaluateGoalWatchdogThread(makeRecord(), activeChildSnapshot, {
      nowMs: BASE_MS,
    });
    assert.equal(childLiveDecision.action, "noop");
    if (childLiveDecision.action === "noop") {
      assert.equal(childLiveDecision.skipReason, "children_live");
    }

    const unpickedSnapshot = makeSnapshot({
      children: [
        {
          subagentId: "sub:2",
          childThreadId: "thread:child-2",
          title: "Backend Worker",
          origin: "app_owned",
          subagentStatus: "completed",
          completionDeliveryState: "pending",
          completedAt: iso(BASE_MS - 30_000),
          updatedAt: iso(BASE_MS - 30_000),
          childLive: false,
          childLatestRunStatus: "completed",
          childErrorClass: null,
          childErrorMessage: null,
        },
      ],
    });

    // Under 60s: records idleSince, does not wake yet.
    const beforeTimeout = evaluateGoalWatchdogThread(makeRecord(), unpickedSnapshot, {
      nowMs: BASE_MS,
    });
    assert.equal(beforeTimeout.action, "noop");
    if (beforeTimeout.action === "noop") {
      assert.isNotNull(beforeTimeout.idleSince);
    }

    // At >= 60s: wakes once with exact unpicked-up child ID and status.
    const afterTimeout = evaluateGoalWatchdogThread(
      makeRecord({ idleSince: iso(BASE_MS - GOAL_WATCHDOG_SWARM_IDLE_MS) }),
      unpickedSnapshot,
      { nowMs: BASE_MS },
    );
    assert.equal(afterTimeout.action, "wake");
    if (afterTimeout.action === "wake") {
      assert.equal(afterTimeout.mode, "swarm_idle");
      assert.include(afterTimeout.stallReason ?? "", "thread:child-2");
      assert.include(afterTimeout.stallReason ?? "", "completed");
      assert.include(afterTimeout.prompt, "thread:child-2");
    }

    // Diagnoses child quota error specifically.
    const quotaCause = diagnoseSwarmStall(
      makeSnapshot({
        children: [
          {
            subagentId: "sub:3",
            childThreadId: "thread:child-quota",
            title: "Quota Worker",
            origin: "app_owned",
            subagentStatus: "failed",
            completionDeliveryState: "delivered",
            completedAt: iso(BASE_MS - 120_000),
            updatedAt: iso(BASE_MS - 120_000),
            childLive: false,
            childLatestRunStatus: "failed",
            childErrorClass: "usage_limit",
            childErrorMessage: "429 quota exceeded",
          },
        ],
      }),
    );
    assert.include(quotaCause, "thread:child-quota");
    assert.include(quotaCause, "quota");

    // Diagnoses coordinator parked early with 0 active children.
    const parkedCause = diagnoseSwarmStall(
      makeSnapshot({
        children: [
          {
            subagentId: "sub:4",
            childThreadId: "thread:child-done",
            title: "Done Worker",
            origin: "app_owned",
            subagentStatus: "completed",
            completionDeliveryState: "delivered",
            completedAt: iso(BASE_MS - 120_000),
            updatedAt: iso(BASE_MS - 120_000),
            childLive: false,
            childLatestRunStatus: "completed",
            childErrorClass: null,
            childErrorMessage: null,
          },
        ],
      }),
    );
    assert.include(parkedCause, "parked early");
  });
});
