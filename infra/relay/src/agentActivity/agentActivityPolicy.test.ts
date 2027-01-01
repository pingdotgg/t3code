import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import * as AgentActivityAlerts from "./agentActivityAlerts.ts";
import {
  attentionTransitionRows,
  rowStatesChanged,
  terminalTransitionRows,
  shouldAlertForActivity,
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
  it("shows a background wait on every card at once without alerting", () => {
    const previousAggregate = aggregate([state]);
    const nextAggregate = aggregate([{ ...state, waitingForBackgroundWork: true }]);
    expect(nextAggregate.activities[0]).toMatchObject({
      phase: "running",
      waitingForBackgroundWork: true,
      status: "Waiting",
    });
    expect(nextAggregate.activeCount).toBe(1);
    expect(rowStatesChanged(previousAggregate, nextAggregate)).toBe(true);
    expect(rowStatesChanged(nextAggregate, previousAggregate)).toBe(true);
    expect(androidActivityData(nextAggregate)).toMatchObject({
      activity_phase: "stale",
      activity_line_0: "Waiting\tThread\tProject",
    });
    const mixed = aggregate([
      { ...state, waitingForBackgroundWork: true },
      { ...state, threadId: ThreadId.make("working") },
    ]);
    expect(androidActivityData(mixed).activity_phase).toBe("running");
    const withFailure = aggregate([
      { ...state, waitingForBackgroundWork: true },
      { ...state, threadId: ThreadId.make("failed"), phase: "failed" },
    ]);
    expect(androidActivityData(withFailure).activity_phase).toBe("failed");
    const transition = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
    expect(attentionTransitionRows(transition)).toEqual([]);
    expect(terminalTransitionRows(transition)).toEqual([]);
  });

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

  it("allows fresh unobserved completions for events, but not reconciliation or repeats", () => {
    const previousAggregate = aggregate([
      { ...state, threadId: ThreadId.make("old"), phase: "completed" },
    ]);
    const nextAggregate = aggregate([{ ...state, phase: "completed" }]);
    const input = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
    expect(terminalTransitionRows(input)).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true })).toHaveLength(1);
    expect(
      terminalTransitionRows({
        ...input,
        includeUnobserved: true,
        previousAggregate: nextAggregate,
      }),
    ).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true, nowMs: 180_000 })).toEqual(
      [],
    );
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

  it("scopes Live Activity counts, priority and recent completions before limiting rows", () => {
    const other = { ...state, environmentId: EnvironmentId.make("other") };
    const finished = { ...other, phase: "completed" as const };
    const activeStates = [
      ...Array.from({ length: 6 }, (_, i) => ({
        ...other,
        threadId: ThreadId.make(String(i)),
        phase: "waiting_for_input" as const,
      })),
      finished,
      state,
    ];
    const scope = { environmentId: state.environmentId, nowMs: 0, terminalState: finished };
    expect(makeAggregateState({ ...scope, activeStates })).toEqual(aggregate([state]));
    expect(makeAggregateState({ ...scope, activeStates: [finished] })).toBeNull();
    expect(aggregate(activeStates).activeCount).toBe(7);
  });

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
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: base,
        nextAggregate: { ...base, activeCount: 2, activities: [...base.activities, attentionRow] },
        preferences,
      }),
    ).toEqual({ title: "Blocked thread", body: "Approval: Project" });
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: null,
        nextAggregate: { ...base, activities: [attentionRow] },
        preferences,
      }),
    ).toBeNull();

    const doneRow = { ...base.activities[0]!, phase: "completed" as const, status: "Done" };
    const next = { ...base, activeCount: 0, activities: [attentionRow, doneRow] };
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: base,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toEqual({ title: "Thread", body: "Done: Project" });
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: base,
        nextAggregate: next,
        preferences: { ...preferences, notifyOnCompletion: false },
        nowMs: 0,
      }),
    ).toBeNull();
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
