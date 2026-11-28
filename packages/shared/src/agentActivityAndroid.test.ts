import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import {
  androidActivityData,
  androidAgentActivityData,
  androidAlertForAggregate,
  androidAlertForState,
  fitFcmData,
} from "./agentActivityAndroid.ts";

const aggregateFor = (states: ReadonlyArray<RelayAgentActivityState>) =>
  makeAggregateState({ activeStates: states, terminalState: null, nowMs: 0 })!;

const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Fix notifications",
  phase: "running",
  headline: "Working",
  modelTitle: "Codex",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const secondState: RelayAgentActivityState = {
  ...state,
  threadId: ThreadId.make("second-thread"),
  threadTitle: "Second thread",
  deepLink: "/threads/env/second-thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

describe("Android agent activity payloads", () => {
  it("gives a group a stable retry identity independent of row order", () => {
    const other = {
      ...secondState,
      environmentId: EnvironmentId.make("other-env"),
      threadId: state.threadId,
    };
    const input = {
      previousAggregate: aggregateFor([state, other]),
      nextAggregate: aggregateFor([
        { ...state, phase: "completed" },
        { ...other, phase: "failed" },
      ]),
      preferences,
      nowMs: 0,
    };
    const alert = androidAlertForAggregate(input);
    expect(alert?.alert_title).toBe("2 agents finished");
    expect(
      androidAlertForAggregate({
        ...input,
        nextAggregate: {
          ...input.nextAggregate,
          activities: input.nextAggregate.activities.toReversed(),
        },
      })?.alert_id,
    ).toBe(alert?.alert_id);
    expect(
      androidAlertForAggregate({
        ...input,
        nextAggregate: {
          ...input.nextAggregate,
          activities: input.nextAggregate.activities.map((row) => ({
            ...row,
            updatedAt: "1970-01-01T00:00:01.000Z",
          })),
        },
      })?.alert_id,
    ).not.toBe(alert?.alert_id);
  });

  it("distinguishes matching thread IDs in different environments", () => {
    const other = {
      ...secondState,
      environmentId: EnvironmentId.make("other-env"),
      threadId: state.threadId,
    };
    const alreadyWaiting = { ...state, phase: "waiting_for_approval" as const };
    expect(
      androidAlertForAggregate({
        previousAggregate: aggregateFor([alreadyWaiting, other]),
        nextAggregate: aggregateFor([alreadyWaiting, { ...other, phase: "waiting_for_input" }]),
        preferences,
        nowMs: 0,
      }),
    ).toMatchObject({ alert_title: "Second thread", alert_body: "Input: Project" });
  });

  it("keeps notification groups distinct when identifiers contain slashes", () => {
    const left = androidAlertForState(
      {
        ...state,
        environmentId: EnvironmentId.make("a/b"),
        threadId: ThreadId.make("c"),
        phase: "completed",
      },
      preferences,
      0,
    );
    const right = androidAlertForState(
      {
        ...state,
        environmentId: EnvironmentId.make("a"),
        threadId: ThreadId.make("b/c"),
        phase: "completed",
      },
      preferences,
      0,
    );
    expect(left?.alert_group).not.toBe(right?.alert_group);
  });

  it("hashes the alert identity and keeps the alert group", () => {
    const alert = androidAlertForState({ ...state, phase: "completed" }, preferences, 0);
    const data = androidAgentActivityData({
      recipient: { device_id: "phone" },
      nowMs: 1,
      aggregate: null,
      alert,
    });
    expect(data.alert_id).toMatch(/^[0-9a-f]{64}$/);
    expect(data.alert_group).toBe(alert?.alert_group);
    expect(data).toMatchObject({ t3_kind: "agent_activity", device_id: "phone", updated_at: "1" });
  });

  it("fits five Unicode rows and a grouped alert in the FCM budget without corrupting text or routes", () => {
    const longTitle = '🤖漢字"\\'.repeat(30);
    const aggregate = aggregateFor(
      Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`thread-${i}`),
        threadTitle: longTitle,
        projectTitle: longTitle,
      })),
    );
    const data = fitFcmData({
      ...androidActivityData(aggregate),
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

  it("stops reducing five-character row fields and fits the remaining alert", () => {
    const data = fitFcmData({
      device_id: "x".repeat(3710),
      activity_line_0: "Approval\taaaaa\tbbbbb",
      alert_body: "y".repeat(200),
    });
    expect(data.activity_line_0).toBe("Approval\taaaaa\tbbbbb");
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(3800);
  });
});
