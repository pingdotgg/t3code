import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import * as AgentActivityAlerts from "./agentActivityAlerts.ts";
import {
  attentionTransitionRows,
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

  it.each(["completed", "failed"] as const)(
    "alerts on a thread that %s while five other threads keep running",
    (phase) => {
      const others = Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`running-${i}`),
      }));
      const previousAggregate = aggregate([state, ...others]);
      expect(previousAggregate.activities.map((row) => row.threadId)).toContain(state.threadId);
      const nextAggregate = aggregate([...others, { ...state, phase }]);
      expect(
        terminalTransitionRows({ previousAggregate, nextAggregate, preferences, nowMs: 0 }),
      ).toMatchObject([{ threadId: state.threadId, phase }]);
    },
  );

  it.each(["waiting_for_approval", "waiting_for_input"] as const)(
    "alerts on %s while five threads have just finished",
    (phase) => {
      const finished = Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`finished-${i}`),
        phase: "completed" as const,
      }));
      const previousAggregate = aggregate([...finished, state]);
      const nextAggregate = aggregate([...finished, { ...state, phase }]);
      expect(nextAggregate.activities[0]).toMatchObject({ threadId: state.threadId, phase });
      expect(
        attentionTransitionRows({ previousAggregate, nextAggregate, preferences }),
      ).toMatchObject([{ threadId: state.threadId, phase }]);
    },
  );

  it("keeps a running lead row and does not repeat a completion around an approval", () => {
    const at = (seconds: number) => `1970-01-01T00:00:0${seconds}.000Z`;
    const threads = Array.from({ length: 5 }, (_, i) => ({
      ...state,
      threadId: ThreadId.make(`thread-${i}`),
    }));
    const actives = ["active-a", "active-b"].map((id) => ({
      ...state,
      threadId: ThreadId.make(id),
    }));
    let current = threads.map((thread) => ({ ...thread }));
    let previousAggregate = aggregate([...current, ...actives]);
    const deliver = (next: ReturnType<typeof aggregate>) => {
      const rows = terminalTransitionRows({
        previousAggregate,
        nextAggregate: next,
        preferences,
        nowMs: 10_000,
        includeUnobserved: true,
      });
      previousAggregate = next;
      return rows.map((row) => row.threadId);
    };
    for (const [i, thread] of threads.entries()) {
      current = current.map((row) =>
        row.threadId === thread.threadId
          ? { ...row, phase: "completed" as const, updatedAt: at(i + 1) }
          : row,
      );
      const next = makeAggregateState({
        activeStates: [...current, ...actives],
        terminalState: null,
        nowMs: 10_000,
      })!;
      expect(next.activities[0]?.phase).toBe("running");
      expect(deliver(next)).toEqual([thread.threadId]);
    }
    const asking = makeAggregateState({
      activeStates: [
        ...current,
        ...actives.map((row) => ({
          ...row,
          phase: "waiting_for_approval" as const,
          updatedAt: at(6),
        })),
      ],
      terminalState: null,
      nowMs: 10_000,
    })!;
    expect(
      attentionTransitionRows({ previousAggregate, nextAggregate: asking, preferences }),
    ).toMatchObject(actives.map((row) => ({ threadId: row.threadId })));
    expect(deliver(asking)).toEqual([]);
    const resumed = makeAggregateState({
      activeStates: [...current, ...actives.map((row) => ({ ...row, updatedAt: at(7) }))],
      terminalState: null,
      nowMs: 10_000,
    })!;
    expect(deliver(resumed)).toEqual([]);
  });

  it("allows fresh unobserved completions for events, but not reconciliation or repeats", () => {
    const previousAggregate = aggregate([
      { ...state, threadId: ThreadId.make("old"), phase: "completed" },
    ]);
    const nextAggregate = aggregate([
      { ...state, phase: "completed", updatedAt: "1970-01-01T00:00:01.000Z" },
    ]);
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
