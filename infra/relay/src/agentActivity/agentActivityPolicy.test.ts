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
import { androidAlertForAggregate } from "./FcmDeliveries.ts";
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
    "alerts when a thread becomes %s while five other threads stay active",
    (phase) => {
      const finishing = { ...state, threadId: ThreadId.make("finishing") };
      const others = Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`running-${i}`),
      }));
      const previousAggregate = aggregate([finishing, ...others]);
      const nextAggregate = aggregate([{ ...finishing, phase }, ...others]);
      const input = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
      expect(
        AgentActivityAlerts.alertForNewlyTerminal({ ...input, includeUnobserved: true }),
      ).toMatchObject({ title: "Thread" });
      expect(androidAlertForAggregate(input)).toMatchObject({ alert_title: "Thread" });
    },
  );

  it("alerts on a finished thread the card never showed, once, whatever its peers are doing", () => {
    const at = (seconds: number) => `1970-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
    const make = (states: RelayAgentActivityState[], nowMs: number) =>
      makeAggregateState({ activeStates: states, terminalState: null, nowMs })!;
    const finishing = { ...state, threadId: ThreadId.make("finishing"), updatedAt: at(5) };
    const waiting = Array.from({ length: 5 }, (_, i) => ({
      ...state,
      threadId: ThreadId.make(`waiting-${i}`),
      phase: "waiting_for_approval" as const,
      updatedAt: at(40),
    }));
    const previousAggregate = make([...waiting, finishing], 50_000);
    // The completion is older than its peers' last update: the server holds it before publishing.
    const finished = { ...finishing, phase: "completed" as const, updatedAt: at(30) };
    const nextAggregate = make([...waiting, finished], 60_000);
    expect(nextAggregate.activities.map((row) => row.phase)).not.toContain("completed");
    const input = { previousAggregate, nextAggregate, preferences, nowMs: 60_000 };
    expect(terminalTransitionRows({ ...input, includeUnobserved: true })).toMatchObject([
      { threadId: "finishing", phase: "completed" },
    ]);
    expect(androidAlertForAggregate(input)).toMatchObject({ alert_title: "Thread" });

    const repeat = { ...input, previousAggregate: nextAggregate, includeUnobserved: true };
    expect(terminalTransitionRows(repeat)).toEqual([]);
    // A slot opens and the finished thread reaches the card: still the same completion.
    const shown = make([...waiting.slice(1), finished], 70_000);
    expect(shown.activities.map((row) => row.threadId)).toContain("finishing");
    expect(terminalTransitionRows({ ...repeat, nextAggregate: shown, nowMs: 70_000 })).toEqual([]);
    // Past the freshness window the relay stops tracking it and it cannot alert again.
    const later = make([...waiting, finished], 30_000 + 121_000);
    expect(later.unlistedFinished).toBeUndefined();
    expect(
      terminalTransitionRows({ ...repeat, previousAggregate: later, nowMs: 30_000 + 121_000 }),
    ).toEqual([]);
  });

  it("alerts when a thread that finished off the card runs again and fails", () => {
    const at = (seconds: number) => `1970-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
    const make = (states: RelayAgentActivityState[], nowMs: number) =>
      makeAggregateState({ activeStates: states, terminalState: null, nowMs })!;
    const peers = Array.from({ length: 5 }, (_, i) => ({
      ...state,
      threadId: ThreadId.make(`running-${i}`),
    }));
    const rerun = { ...state, threadId: ThreadId.make("rerun") };
    const previousAggregate = make(
      [...peers, { ...rerun, phase: "completed", updatedAt: at(10) }],
      10_000,
    );
    expect(previousAggregate.unlistedFinished).toMatchObject([{ threadId: "rerun" }]);
    // The restart and the failure were coalesced into one delivery; a peer finished meanwhile.
    const nextAggregate = make(
      [
        ...peers.slice(1),
        { ...peers[0]!, phase: "completed", updatedAt: at(20) },
        { ...rerun, phase: "failed", updatedAt: at(30) },
      ],
      30_000,
    );
    expect(nextAggregate.activities.at(-1)).toMatchObject({ threadId: "rerun", phase: "failed" });
    expect(
      androidAlertForAggregate({
        previousAggregate,
        nextAggregate,
        preferences: { ...preferences, notifyOnCompletion: false },
        nowMs: 30_000,
      }),
    ).toMatchObject({ alert_title: "Thread", alert_body: "Failed: Project" });
  });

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
