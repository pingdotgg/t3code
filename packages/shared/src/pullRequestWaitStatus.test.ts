import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  PULL_REQUEST_WAIT_STALE_MS,
  PULL_REQUEST_WAIT_WAKE_DELAY_MS,
  pullRequestWaitPriority,
  resolvePullRequestWaitStatus,
} from "./pullRequestWaitStatus.ts";

const NOW = Date.parse("2026-10-02T12:10:00.000Z");

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

type WatchFacts = Parameters<typeof resolvePullRequestWaitStatus>[0]["watch"];

const watch = (overrides: Partial<WatchFacts> = {}): WatchFacts => ({
  failedChecks: [],
  passed: false,
  conflicting: false,
  awaitingApproval: [],
  review: undefined,
  checksPending: undefined,
  checksAwaitedSince: undefined,
  lastCheckedAt: iso(NOW - 60_000),
  lastChangedAt: iso(NOW - 60_000),
  wake: undefined,
  ...overrides,
});

const status = (overrides: Partial<WatchFacts>, now = NOW, agentRunning?: boolean) =>
  resolvePullRequestWaitStatus({
    watch: watch(overrides),
    now,
    ...(agentRunning === undefined ? {} : { agentRunning }),
  });

describe("resolvePullRequestWaitStatus", () => {
  it("names the CI runner while the checks run", () => {
    const result = status({
      checksPending: true,
      checks: { total: 3, passed: 1, failed: 0, pending: 2 },
    });
    expect(result.group).toBe("waiting");
    expect(result.actor).toBe("ci");
    expect(result.reason).toBe("checks-running");
  });

  it("names the agent when a check failed", () => {
    const result = status({
      failedChecks: ["build"],
      checks: { total: 3, passed: 2, failed: 1, pending: 0 },
    });
    expect(result.group).toBe("working");
    expect(result.actor).toBe("agent");
    expect(result.reason).toBe("checks-failed");
  });

  it("names T3 while the wake it queued is not taken up", () => {
    const queued = status({
      wake: { key: "k1", messageId: "m1", queuedAt: iso(NOW - 30_000) },
    });
    expect(queued.group).toBe("working");
    expect(queued.actor).toBe("t3");
    expect(queued.reason).toBe("wake-queued");
    expect(queued.delayed).toBe(false);
  });

  it("keeps the same wake when it is not taken up in time", () => {
    const queued = status({
      wake: { key: "k1", messageId: "m1", queuedAt: iso(NOW - PULL_REQUEST_WAIT_WAKE_DELAY_MS) },
    });
    expect(queued.reason).toBe("wake-delayed");
    expect(queued.delayed).toBe(true);
    expect(queued.queuedAt).not.toBeNull();
  });

  it("names the agent once it took the wake up and is still at it", () => {
    const taken = status(
      {
        wake: {
          key: "k1",
          messageId: "m1",
          queuedAt: iso(NOW - 60_000),
          acknowledgedAt: iso(NOW - 30_000),
        },
      },
      NOW,
      true,
    );
    expect(taken.actor).toBe("agent");
    expect(taken.reason).toBe("agent-running");
  });

  it("never says the agent is at work when that is not known", () => {
    const taken = status({
      wake: {
        key: "k1",
        messageId: "m1",
        queuedAt: iso(NOW - 60_000),
        acknowledgedAt: iso(NOW - 30_000),
      },
    });
    expect(taken.reason).not.toBe("agent-running");
  });

  it("goes back to the pull request when the agent's turn ended", () => {
    const taken = status(
      {
        wake: {
          key: "k1",
          messageId: "m1",
          queuedAt: iso(NOW - 60_000),
          acknowledgedAt: iso(NOW - 30_000),
        },
        checksPending: true,
      },
      NOW,
      false,
    );
    expect(taken.actor).toBe("ci");
    expect(taken.reason).toBe("checks-running");
  });

  it("names a requested reviewer, and never the user, when a review is required", () => {
    const result = status({
      passed: true,
      review: { decision: "review-required", requested: 1 },
    });
    expect(result.group).toBe("waiting");
    expect(result.actor).toBe("reviewer");
    expect(result.reason).toBe("review-required");
  });

  it("leaves an unassigned review outside", () => {
    const result = status({
      passed: true,
      review: { decision: "review-required", requested: 0 },
    });
    expect(result.group).toBe("waiting");
    expect(result.actor).toBe("external");
    expect(result.reason).toBe("review-unassigned");
  });

  it("leaves a check waiting for approval outside", () => {
    const result = status({ awaitingApproval: ["build"], passed: true });
    expect(result.group).toBe("waiting");
    expect(result.actor).toBe("external");
    expect(result.reason).toBe("check-approval");
  });

  it("says the update is overdue when the last read is too old", () => {
    const result = status({
      lastCheckedAt: iso(NOW - PULL_REQUEST_WAIT_STALE_MS - 1),
    });
    expect(result.reason).toBe("update-overdue");
    expect(result.actor).toBe("t3");
    expect(result.stale).toBe(true);
  });

  it("keeps a fresh read out of the overdue state", () => {
    const result = status({
      lastCheckedAt: iso(NOW - PULL_REQUEST_WAIT_STALE_MS + 1),
    });
    expect(result.stale).toBe(false);
    expect(result.reason).not.toBe("update-overdue");
  });

  it("does not call a watch overdue while the host is still read on its schedule", () => {
    // The host is read at least every 30 minutes while nothing changes.
    const quiet = status({ lastCheckedAt: iso(NOW - 30 * 60_000) });
    expect(quiet.stale).toBe(false);
    expect(quiet.reason).not.toBe("update-overdue");
  });

  it("has nothing pending when every check passed", () => {
    const result = status({ passed: true, checks: { total: 2, passed: 2, failed: 0, pending: 0 } });
    expect(result.group).toBe("idle");
    expect(result.reason).toBe("checks-passed");
  });
});

describe("pullRequestWaitPriority", () => {
  it("puts the agent's own work first and the external pulls last", () => {
    const agent = status(
      { wake: { key: "k1", messageId: "m1", queuedAt: iso(NOW), acknowledgedAt: iso(NOW) } },
      NOW,
      true,
    );
    const queued = status({ wake: { key: "k2", messageId: "m2", queuedAt: iso(NOW) } });
    const review = status({ review: { decision: "review-required", requested: 1 } });
    const ci = status({ checksPending: true });
    expect(pullRequestWaitPriority(agent)).toBeLessThan(pullRequestWaitPriority(queued));
    expect(pullRequestWaitPriority(queued)).toBeLessThan(pullRequestWaitPriority(review));
    expect(pullRequestWaitPriority(review)).toBeLessThan(pullRequestWaitPriority(ci));
  });

  it("puts a failure the agent has to fix before an external review", () => {
    const failed = status({ failedChecks: ["build"] });
    const review = status({ review: { decision: "review-required", requested: 1 } });
    expect(pullRequestWaitPriority(failed)).toBeLessThan(pullRequestWaitPriority(review));
  });
});
