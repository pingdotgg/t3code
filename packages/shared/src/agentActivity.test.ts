import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";

import {
  androidActivityData,
  attentionTransitionRows,
  buildAndroidAgentActivityMessage,
  fitFcmData,
  makeAggregateState,
  shouldAlertForActivity,
  terminalTransitionRows,
} from "./agentActivity.ts";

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

  it("fits five Unicode rows and a grouped alert in the FCM budget without corrupting text or routes", () => {
    const longTitle = '🤖漢字"\\'.repeat(30);
    const data = fitFcmData({
      ...androidActivityData(
        aggregate(
          Array.from({ length: 5 }, (_, i) => ({
            ...state,
            threadId: ThreadId.make(`thread-${i}`),
            threadTitle: longTitle,
            projectTitle: longTitle,
          })),
        ),
      ),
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
    for (const value of Object.values(data))
      expect(new TextDecoder().decode(new TextEncoder().encode(value))).toBe(value);
  });
});

describe("buildAndroidAgentActivityMessage", () => {
  const waiting = { ...state, phase: "waiting_for_approval" as const };
  const completed = { ...state, phase: "completed" as const };

  it("paints a replay silently, then alerts once per transition and ends the card", () => {
    const replay = buildAndroidAgentActivityMessage({
      previous: null,
      rows: [waiting],
      preferences,
      nowMs: 0,
    });
    expect(replay.data).toMatchObject({ t3_kind: "agent_activity", active: "true" });
    expect(replay.data?.alert_id).toBeUndefined();

    const running = buildAndroidAgentActivityMessage({
      previous: replay.next,
      rows: [state],
      preferences,
      nowMs: 0,
    });
    expect(running.data?.alert_id).toBeUndefined();

    const done = buildAndroidAgentActivityMessage({
      previous: running.next,
      rows: [completed],
      preferences,
      nowMs: 0,
    });
    expect(done.data).toMatchObject({
      active: "false",
      updated_at: "0",
      alert_title: "Thread",
      alert_body: "Done: Project",
      alert_group: JSON.stringify(["env", "thread"]),
    });
    expect(done.data?.alert_id).toMatch(/^[0-9a-f]{64}$/u);

    const repeat = buildAndroidAgentActivityMessage({
      previous: done.next,
      rows: [completed],
      preferences,
      nowMs: 0,
    });
    expect(repeat.data?.alert_id).toBeUndefined();

    const cleared = buildAndroidAgentActivityMessage({
      previous: repeat.next,
      rows: [],
      preferences,
      nowMs: 0,
    });
    expect(cleared.data?.active).toBe("false");
    expect(cleared.data?.activity_line_0).toBeUndefined();
    expect(
      buildAndroidAgentActivityMessage({
        previous: cleared.next,
        rows: [],
        preferences,
        nowMs: 0,
      }).data,
    ).toBeNull();
  });

  it("still alerts from an empty baseline and with the ongoing card turned off", () => {
    const cardOff = { ...preferences, liveActivitiesEnabled: false };
    const empty = buildAndroidAgentActivityMessage({
      previous: null,
      rows: [],
      preferences: cardOff,
      nowMs: 0,
    });
    const alert = buildAndroidAgentActivityMessage({
      previous: empty.next,
      rows: [waiting],
      preferences: cardOff,
      nowMs: 0,
    });
    expect(alert.data).toMatchObject({ active: "false", alert_body: "Approval: Project" });
    expect(
      buildAndroidAgentActivityMessage({
        previous: alert.next,
        rows: [waiting],
        preferences: cardOff,
        nowMs: 0,
      }).data,
    ).toBeNull();
  });
});
