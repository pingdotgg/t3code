import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";
import {
  GOAL_CANCELLED_SENTINEL,
  GOAL_COMPLETE_SENTINEL,
  GOAL_WATCHDOG_IDLE_TIMEOUT_MS,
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
    hasPendingBlockingRequest: false,
    latestRun: {
      id: "run:1",
      status: "completed",
      requestedAt: iso(BASE_MS - 20_000),
      startedAt: iso(BASE_MS - 19_000),
      completedAt: iso(BASE_MS - 10_000),
      errorClass: null,
      errorMessage: null,
    },
    assistantMessagesSinceEnabled: [
      {
        id: "msg:1",
        text: "Still working on part 1.",
        createdAt: iso(BASE_MS - 10_000),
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
  it("wakes immediately on single-agent turn end without sentinel", () => {
    const decision = evaluateGoalWatchdogThread(makeRecord(), makeSnapshot(), { nowMs: BASE_MS });
    assert.equal(decision.action, "wake");
    if (decision.action !== "wake") return;
    assert.equal(decision.mode, "immediate");
    assert.equal(decision.nextConsecutiveStalls, 0);
    assert.equal(decision.observedRunId, "run:1");
    assert.include(decision.prompt, GOAL_COMPLETE_SENTINEL);
    assert.include(decision.prompt, GOAL_CANCELLED_SENTINEL);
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

  it("does not wake while parent is running, waiting on user, or hit usage limit", () => {
    assert.equal(
      evaluateGoalWatchdogThread(
        makeRecord(),
        makeSnapshot({
          latestRun: {
            id: "run:1",
            status: "running",
            requestedAt: iso(BASE_MS - 5_000),
            startedAt: iso(BASE_MS - 5_000),
            completedAt: null,
            errorClass: null,
            errorMessage: null,
          },
        }),
        { nowMs: BASE_MS },
      ).action,
      "noop",
    );

    assert.equal(
      evaluateGoalWatchdogThread(makeRecord(), makeSnapshot({ hasPendingBlockingRequest: true }), {
        nowMs: BASE_MS,
      }).action,
      "noop",
    );

    assert.equal(
      evaluateGoalWatchdogThread(
        makeRecord(),
        makeSnapshot({
          latestRun: {
            id: "run:1",
            status: "failed",
            requestedAt: iso(BASE_MS - 5_000),
            startedAt: iso(BASE_MS - 5_000),
            completedAt: iso(BASE_MS - 1_000),
            errorClass: "usage_limit",
            errorMessage: "Rate limit exceeded",
          },
        }),
        { nowMs: BASE_MS },
      ).action,
      "noop",
    );
  });

  it("does not cap total continuations while making progress and backs off after 6 identical stalls", () => {
    let record = makeRecord();

    // 15 continuations with changing fingerprints never stall or cap.
    for (let i = 1; i <= 15; i += 1) {
      const decision = evaluateGoalWatchdogThread(
        record,
        makeSnapshot({
          latestRun: {
            id: `run:${i}`,
            status: "completed",
            requestedAt: iso(BASE_MS + i * 1_000),
            startedAt: iso(BASE_MS + i * 1_000),
            completedAt: iso(BASE_MS + i * 1_000 + 500),
            errorClass: null,
            errorMessage: null,
          },
          progressFingerprint: `{"toolItemCount":${i}}`,
        }),
        { nowMs: BASE_MS + i * 1_000 + 600 },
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
      });
    }
    assert.equal(record.continuationCount, 15);

    // 5 consecutive identical stalls still wake; the 6th backs off.
    for (let stall = 1; stall <= 5; stall += 1) {
      const decision = evaluateGoalWatchdogThread(
        record,
        makeSnapshot({
          latestRun: {
            id: `run:stall-${stall}`,
            status: "completed",
            requestedAt: iso(BASE_MS + 100_000 + stall * 1_000),
            startedAt: iso(BASE_MS + 100_000 + stall * 1_000),
            completedAt: iso(BASE_MS + 100_000 + stall * 1_000 + 500),
            errorClass: null,
            errorMessage: null,
          },
          progressFingerprint: record.lastProgressFingerprint!,
        }),
        { nowMs: BASE_MS + 100_000 + stall * 1_000 + 600 },
      );
      assert.equal(decision.action, "wake");
      if (decision.action !== "wake") return;
      assert.equal(decision.nextConsecutiveStalls, stall);
      record = makeRecord({
        ...record,
        continuationCount: record.continuationCount + 1,
        consecutiveStalls: decision.nextConsecutiveStalls,
        lastObservedRunId: decision.observedRunId,
      });
    }

    const sixth = evaluateGoalWatchdogThread(
      record,
      makeSnapshot({
        latestRun: {
          id: "run:stall-6",
          status: "completed",
          requestedAt: iso(BASE_MS + 200_000),
          startedAt: iso(BASE_MS + 200_000),
          completedAt: iso(BASE_MS + 200_500),
          errorClass: null,
          errorMessage: null,
        },
        progressFingerprint: record.lastProgressFingerprint!,
      }),
      { nowMs: BASE_MS + 201_000 },
    );
    assert.equal(sixth.action, "backoff");
    if (sixth.action === "backoff") {
      assert.equal(sixth.consecutiveStalls, 6);
    }
  });

  it("handles swarm 3-minute idle check and diagnoses exact stall causes", () => {
    const activeChildSnapshot = makeSnapshot({
      children: [
        {
          subagentId: "sub:1",
          childThreadId: "thread:child-1",
          title: "Worker 1",
          origin: "app_owned",
          subagentStatus: "running",
          completionDeliveryState: "pending",
          completedAt: null,
          updatedAt: iso(BASE_MS - 5_000),
          childLatestRunStatus: "running",
          childErrorClass: null,
          childErrorMessage: null,
        },
      ],
    });
    assert.equal(
      evaluateGoalWatchdogThread(makeRecord(), activeChildSnapshot, { nowMs: BASE_MS }).action,
      "noop",
    );

    const unpickedSnapshot = makeSnapshot({
      children: [
        {
          subagentId: "sub:2",
          childThreadId: "thread:child-2",
          title: "Backend Worker",
          origin: "app_owned",
          subagentStatus: "completed",
          completionDeliveryState: "pending",
          completedAt: iso(BASE_MS - 60_000),
          updatedAt: iso(BASE_MS - 60_000),
          childLatestRunStatus: "completed",
          childErrorClass: null,
          childErrorMessage: null,
        },
      ],
    });

    // Under 3 minutes: records idleSince, does not wake yet.
    const beforeTimeout = evaluateGoalWatchdogThread(makeRecord(), unpickedSnapshot, {
      nowMs: BASE_MS,
    });
    assert.equal(beforeTimeout.action, "noop");
    if (beforeTimeout.action === "noop") {
      assert.isNotNull(beforeTimeout.idleSince);
    }

    // At >= 3 minutes: wakes once with exact unpicked-up child ID and status.
    const afterTimeout = evaluateGoalWatchdogThread(
      makeRecord({ idleSince: iso(BASE_MS - GOAL_WATCHDOG_IDLE_TIMEOUT_MS) }),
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
            completedAt: iso(BASE_MS - 200_000),
            updatedAt: iso(BASE_MS - 200_000),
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
            completedAt: iso(BASE_MS - 200_000),
            updatedAt: iso(BASE_MS - 200_000),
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
