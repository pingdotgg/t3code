import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import {
  activityAlertHistory,
  activityAlertDelivery,
  alertHistoryRow,
  attentionTransitionRows,
  reconcileAndroidAlerts,
  terminalTransitionRows,
  shouldAlertForActivity,
  silentDeliveryBaseline,
} from "./agentActivityAlerts.ts";
import { androidActivityData, fitFcmData } from "./fcmPayloads.ts";

const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "Model",
  headline: "Working",
  phase: "running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};
const aggregate = (states: RelayAgentActivityState[]) =>
  makeAggregateState({ activeStates: states, terminalState: null, nowMs: 0 })!;

describe("shared agent activity policy", () => {
  it.each(["waiting_for_approval"] as const)(
    "keeps an older %s ahead of five running rows",
    (phase) => {
      const running = Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`running-${i}`),
      }));
      const waiting = { ...state, phase, updatedAt: "1969-12-31T23:59:00.000Z" };
      const next = aggregate([...running, waiting]);
      expect(next.activities[0]?.threadId).toBe(state.threadId);
      expect(next.activeCount).toBe(6);
      expect(next.activities).toHaveLength(5);
      expect(
        attentionTransitionRows({
          previousAggregate: aggregate(running),
          nextAggregate: next,
          preferences,
        }),
      ).toMatchObject([{ threadId: state.threadId }]);
    },
  );

  it("alerts once for a hidden completion even when an approval goes first", () => {
    const running = Array.from({ length: 5 }, (_, i) => ({
      ...state,
      threadId: ThreadId.make(`running-${i}`),
    }));
    const finished: RelayAgentActivityState = { ...state, phase: "completed" };
    const approval: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("approval"),
      phase: "waiting_for_approval",
    };
    const alreadySent = { ...finished, threadId: ThreadId.make("already-sent") };
    const states = [approval, ...running.slice(1), finished, alreadySent];
    const card = aggregate(states);
    const nextAggregate = activityAlertHistory(card, states, 0, null);
    const options = { preferences, nowMs: 0, allowedEnvironments: new Set([state.environmentId]) };
    expect(card.activities).toHaveLength(5);

    const first = activityAlertDelivery({
      ...options,
      previousAggregate: aggregate([state, alreadySent]),
      nextAggregate,
    });
    expect(first.rows).toMatchObject([{ threadId: approval.threadId }]);
    const second = activityAlertDelivery({
      ...options,
      previousAggregate: first.baseline,
      nextAggregate,
    });
    expect(second.rows).toMatchObject([{ threadId: finished.threadId }]);
    const refresh = activityAlertDelivery({
      ...options,
      previousAggregate: second.baseline,
      nextAggregate: aggregate(states.slice(1)),
    });
    expect(refresh.rows).toEqual([]);
  });

  it("keeps overlapping Android alerts out of the next completion group", () => {
    const finished: RelayAgentActivityState = { ...state, phase: "completed" };
    const other = { ...finished, threadId: ThreadId.make("other") };
    const next = { ...finished, threadId: ThreadId.make("next") };
    const sent = aggregate([finished]).activities;
    const previousAggregate = reconcileAndroidAlerts(aggregate([state, other]), sent);
    const delivery = activityAlertDelivery({
      previousAggregate,
      nextAggregate: aggregate([finished, other, next]),
      preferences,
      nowMs: 0,
      allowedEnvironments: new Set([state.environmentId]),
    });
    expect(delivery.rows).toMatchObject([{ threadId: next.threadId }]);

    const restarted = aggregate([{ ...state, updatedAt: "1970-01-01T00:00:01.000Z" }]);
    expect(reconcileAndroidAlerts(restarted, sent)).toEqual(restarted);
  });

  it("alerts once for a new result after a hidden restart and a late acknowledgement", () => {
    const waiting = Array.from({ length: 5 }, (_, i) => ({
      ...state,
      threadId: ThreadId.make(`waiting-${i}`),
      phase: "waiting_for_input" as const,
    }));
    const first = { ...state, phase: "completed" as const, runCompletedAt: state.updatedAt };
    const restarted = { ...state, updatedAt: "1970-01-01T00:00:01.000Z" };
    const secondAt = "1970-01-01T00:00:02.000Z";
    const second = { ...first, updatedAt: secondAt, runCompletedAt: secondAt };
    const renamed = { ...first, threadTitle: "Renamed", updatedAt: restarted.updatedAt };
    const baseline = (
      thread: RelayAgentActivityState,
      previous: ReturnType<typeof aggregate> | null = null,
    ) => {
      const states = [...waiting, thread];
      return activityAlertHistory(aggregate(states), states, 2000, previous);
    };
    const current = baseline(restarted);
    expect(current.activities).toHaveLength(5);
    const reconciled = reconcileAndroidAlerts(current, [alertHistoryRow(first)]);
    const deliver = (previousAggregate: typeof current, result: RelayAgentActivityState) =>
      activityAlertDelivery({
        previousAggregate,
        nextAggregate: baseline(result, previousAggregate),
        preferences,
        nowMs: 2000,
        allowedEnvironments: new Set([state.environmentId]),
      });
    expect(deliver(reconciled, first).rows).toEqual([]);
    expect(deliver(reconciled, renamed).rows).toEqual([]);
    const legacy = { ...state, phase: "completed" as const };
    expect(deliver(baseline(legacy), { ...legacy, updatedAt: renamed.updatedAt }).rows).toEqual([]);
    const next = deliver(reconciled, second);
    expect(next.rows).toMatchObject([{ threadId: state.threadId, updatedAt: second.updatedAt }]);
    expect(deliver(next.baseline, second).rows).toEqual([]);
    const delayed = deliver(next.baseline, first);
    expect(delayed.rows).toEqual([]);
    expect(deliver(delayed.baseline, second).rows).toEqual([]);
  });

  it("keeps a delivered hidden result quiet when a late rename makes it look fresh", () => {
    const lateMs = 10 * 60_000;
    const running = Array.from({ length: 5 }, (_, i) => ({
      ...state,
      threadId: ThreadId.make(`running-${i}`),
    }));
    const finished = { ...state, phase: "completed" as const, runCompletedAt: state.updatedAt };
    const renamed = { ...finished, threadTitle: "Renamed", updatedAt: "1970-01-01T00:10:00.000Z" };
    const card = aggregate(running);
    const delivered = activityAlertHistory(card, [...running, finished], 0, null);
    const later = activityAlertHistory(card, [...running, finished], lateMs, delivered);
    expect(
      terminalTransitionRows({
        previousAggregate: later,
        nextAggregate: activityAlertHistory(card, [...running, renamed], lateMs, later),
        preferences,
        nowMs: lateMs,
      }),
    ).toEqual([]);
  });

  it("leaves a hidden result pending when a delivery carries no alert", () => {
    const running = Array.from({ length: 6 }, (_, i) => ({
      ...state,
      threadId: ThreadId.make(`running-${i}`),
    }));
    const states = [...running.slice(1), { ...running[0]!, phase: "completed" as const }];
    const previousAggregate = aggregate(running);
    const card = aggregate(states);
    const nextAggregate = activityAlertHistory(card, states, 0, previousAggregate);
    const input = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
    expect(
      terminalTransitionRows({
        ...input,
        previousAggregate: silentDeliveryBaseline({ ...input, card }),
      }),
    ).toMatchObject([{ threadId: "running-0" }]);
  });

  it("allows fresh unobserved completions, but not without a baseline or repeats", () => {
    const previousAggregate = aggregate([
      { ...state, threadId: ThreadId.make("old"), phase: "completed" },
    ]);
    const nextAggregate = aggregate([{ ...state, phase: "completed" }]);
    const input = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
    expect(terminalTransitionRows({ ...input, previousAggregate: null })).toEqual([]);
    expect(terminalTransitionRows(input)).toHaveLength(1);
    expect(
      terminalTransitionRows({
        ...input,
        previousAggregate: nextAggregate,
      }),
    ).toEqual([]);
    expect(terminalTransitionRows({ ...input, nowMs: 180_000 })).toEqual([]);
  });

  it("checks current permission, event preferences, and freshness together", () => {
    const input = { ...state, phase: "completed" as const, preferences, nowMs: 0 };
    expect(shouldAlertForActivity(input)).toBe(true);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notificationsEnabled: false },
      }),
    ).toBe(false);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notifyOnCompletion: false },
      }),
    ).toBe(false);
    expect(shouldAlertForActivity({ ...input, nowMs: 180_000 })).toBe(false);
  });

  const hourMs = 60 * 60 * 1_000;

  it("drops expired rows from the aggregate", () => {
    const fresh: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-fresh"),
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [state, fresh],
      terminalState: null,
      nowMs: 3 * hourMs,
    });
    expect(next?.activeCount).toBe(1);
    expect(next?.activities).toMatchObject([{ threadId: "thread-fresh" }]);
  });

  it("still reports the terminal state when active rows have expired", () => {
    const terminalState: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [state],
      terminalState,
      nowMs: 3 * hourMs,
    });
    expect(next?.activeCount).toBe(0);
    expect(next?.activities).toMatchObject([{ phase: "completed" }]);
  });

  it("keeps a recently finished thread visible as Done beside active agents", () => {
    const active: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-active"),
      updatedAt: "1970-01-01T00:58:00.000Z",
    };
    const justCompleted: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-done"),
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [active, justCompleted],
      terminalState: null,
      nowMs: hourMs,
    });
    expect(next?.activeCount).toBe(1);
    expect(next?.subtitle).toBe("Agent work in progress");
    expect(next?.activities).toMatchObject([
      { threadId: "thread-active", phase: "running" },
      { threadId: "thread-done", phase: "completed", status: "Done" },
    ]);
    expect(next?.updatedAt).toBe("1970-01-01T00:59:00.000Z");
  });

  it("keeps showing recently finished work when nothing is active and expires it after 15 minutes", () => {
    const lingeringCompleted: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [lingeringCompleted],
      terminalState: null,
      nowMs: hourMs,
    });
    expect(next).toMatchObject({
      activeCount: 0,
      subtitle: "Agent work completed",
      activities: [{ phase: "completed", status: "Done" }],
    });
    expect(
      makeAggregateState({
        activeStates: [{ ...lingeringCompleted, updatedAt: "1970-01-01T00:44:00.000Z" }],
        terminalState: null,
        nowMs: hourMs,
      }),
    ).toBeNull();
  });

  it("alerts on attention transitions and terminal transitions, staying silent without a baseline", () => {
    const base = aggregate([state]);
    const attentionRow = {
      ...base.activities[0]!,
      threadId: ThreadId.make("thread-2"),
      threadTitle: "Blocked thread",
      phase: "waiting_for_approval" as const,
      status: "Approval",
    };
    expect(
      attentionTransitionRows({
        previousAggregate: base,
        nextAggregate: { ...base, activeCount: 2, activities: [...base.activities, attentionRow] },
        preferences,
      }),
    ).toEqual([attentionRow]);
    expect(
      attentionTransitionRows({
        previousAggregate: null,
        nextAggregate: { ...base, activities: [attentionRow] },
        preferences,
      }),
    ).toEqual([]);

    const doneRow = { ...base.activities[0]!, phase: "completed" as const, status: "Done" };
    const next = { ...base, activeCount: 0, activities: [attentionRow, doneRow] };
    expect(
      terminalTransitionRows({
        previousAggregate: base,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toEqual([doneRow]);
    expect(
      terminalTransitionRows({
        previousAggregate: base,
        nextAggregate: next,
        preferences: { ...preferences, notifyOnCompletion: false },
        nowMs: 0,
      }),
    ).toEqual([]);
  });

  it("fits five Unicode rows and a grouped alert in the FCM budget without corrupting text or routes", () => {
    const longTitle = '🤖漢字"\\'.repeat(30);
    const fiveRows = aggregate(
      Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`thread-${i}`),
        threadTitle: longTitle,
        projectTitle: longTitle,
      })),
    );
    const data = fitFcmData({
      ...androidActivityData(fiveRows),
      t3_kind: "agent_activity",
      device_id: "d".repeat(128),
      user_id: "u".repeat(128),
      updated_at: "1788780000000",
      alert_id: "a".repeat(64),
      alert_title: "5 agents finished",
      alert_body: Array(5).fill(longTitle).join(", "),
      alert_path: "/threads/env/thread",
    });
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(3800);
    expect(data.alert_path).toBe("/threads/env/thread");
    expect(data.activity_path).toBe("/threads/env/thread");
    expect(data.alert_id).toBe("a".repeat(64));
    expect(data.activity_line_4).toContain("Working\t");
    for (const value of Object.values(data)) {
      expect(new TextDecoder().decode(new TextEncoder().encode(value))).toBe(value);
    }
  });
});
