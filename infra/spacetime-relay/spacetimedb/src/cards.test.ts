import { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  aggregateExpiresAtMs,
  fitFcmData,
  liveActivityPayload,
  makeAggregate,
  planCard,
  sentCardExpiresAtMs,
  STATUS,
  truncate,
  type ActivityState,
  type Phase,
} from "./cards.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();

const state = (threadId: string, phase: Phase, updatedAtMs: number): ActivityState => ({
  environmentId: "env-1",
  threadId,
  projectTitle: "t3code",
  threadTitle: `Thread ${threadId}`,
  modelTitle: "Opus",
  phase,
  updatedAt: at(updatedAtMs),
  deepLink: `/threads/env-1/${threadId}`,
});

// A card last sent at T0 showing thread t1 running, re-planned at `nowMs`.
const plan = (
  states: ActivityState[],
  nowMs: number,
  ios = false,
  sent = JSON.stringify(makeAggregate([state("t1", "running", T0)], T0)),
) =>
  planCard({
    ios,
    enabled: true,
    next: makeAggregate(states, nowMs),
    sent,
    sentAtMs: T0,
    armedAtMs: T0,
    nowMs,
  });

describe("planCard", () => {
  it("holds a routine change until 15 s after the last send instead of dropping it", () => {
    const changed = [state("t1", "running", T0 + 1_000)];
    expect(plan(changed, T0 + 1_000)).toEqual({ waitUntilMs: T0 + 15_000 });
    expect(plan(changed, T0 + 15_000)).toEqual({ send: "update", priority: "5", alerting: [] });
  });

  it("sends a new wait or a recent finish at once, alerting for it", () => {
    const alertingThreads = (states: ActivityState[], nowMs: number) => {
      const next = plan(states, nowMs);
      return next && "send" in next && next.send === "update"
        ? { priority: next.priority, threads: next.alerting.map((row) => row.threadId) }
        : next;
    };
    expect(alertingThreads([state("t1", "waiting_for_approval", T0 + 1_000)], T0 + 1_000)).toEqual({
      priority: "10",
      threads: ["t1"],
    });
    const finished = [state("t1", "completed", T0 + 1_000), state("t2", "running", T0)];
    expect(alertingThreads(finished, T0 + 1_000)).toEqual({ priority: "10", threads: ["t1"] });
    // A completion replayed long after it happened updates the card quietly.
    expect(alertingThreads(finished, T0 + 3 * 60_000)).toEqual({ priority: "5", threads: [] });
  });

  it("skips what the phone already shows", () => {
    expect(plan([state("t1", "running", T0)], T0 + 1_000)).toBeNull();
  });

  it("ends an empty iOS card once it is past the arming grace", () => {
    expect(plan([], T0 + 1_000, true)).toEqual({ waitUntilMs: T0 + 120_000 });
    expect(plan([], T0 + 120_000, true)).toEqual({ send: "end" });
    // Android clears its card with an empty update instead.
    expect(plan([], T0 + 1_000)).toEqual({ send: "update", priority: "5", alerting: [] });
  });

  it("clears a re-registered Android card even with nothing to show", () => {
    expect(plan([], T0, false, "")).toEqual({ send: "update", priority: "5", alerting: [] });
    expect(plan([], T0, false, "null")).toBeNull();
  });
});

describe("makeAggregate", () => {
  it("keeps finished threads for 15 minutes and drops stale running ones", () => {
    const states = [state("t1", "completed", T0), state("t2", "running", T0)];
    expect(makeAggregate(states, T0 + 60_000)?.activities.map((row) => row.status)).toEqual([
      "Working",
      "Done",
    ]);
    expect(makeAggregate(states, T0 + 16 * 60_000)?.activities.map((row) => row.status)).toEqual([
      "Working",
    ]);
    expect(makeAggregate(states, T0 + 3 * 60 * 60_000)).toBeNull();
  });
});

// The module doesn't import contracts, so this pins its card content to the
// schema the phone decodes `get_agent_activity` with (remoteRegistration.ts).
describe("card content against the contracts schema", () => {
  const decode = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ aggregate: Schema.NullOr(RelayAgentActivityAggregateState) }),
    ),
  );
  const snapshot = (states: ActivityState[]) =>
    JSON.stringify({ aggregate: makeAggregate(states, T0 + 1_000) });

  it("decodes every phase, several rows, and no card", () => {
    for (const phase of Object.keys(STATUS) as Phase[]) {
      expect(decode(snapshot([state("t1", phase, T0)])).aggregate?.activities[0]?.phase).toBe(
        phase,
      );
    }
    const states = [
      state("t1", "running", T0),
      state("t2", "waiting_for_input", T0),
      state("t3", "failed", T0),
    ];
    expect(decode(snapshot(states)).aggregate?.activeCount).toBe(2);
    expect(decode(snapshot([])).aggregate).toBeNull();
  });
});

describe("fitFcmData", () => {
  it("trims the longest text until the data fits FCM's budget", () => {
    const fitted = fitFcmData({
      activity_title: "é".repeat(3000),
      activity_line_0: `Working\t${"x".repeat(2000)}\tt3code`,
    });
    expect(new TextEncoder().encode(JSON.stringify(fitted)).length).toBeLessThanOrEqual(3800);
    expect(fitted.activity_line_0).toMatch(/^Working\tx+…\tt3code$/);
  });

  it("stops once no text is left to trim", () => {
    const fitted = fitFcmData({ activity_path: "/".repeat(4000), activity_title: "Working" });
    expect(fitted.activity_title).toBe("Work…");
  });
});

describe("truncate", () => {
  it("never cuts an emoji in half", () => {
    expect(truncate("a".repeat(116) + "😀😀b", 120)).toBe("a".repeat(116) + "...");
    expect(truncate("😀".repeat(120), 120)).toBe(`${"😀".repeat(58)}...`);
  });
});

describe("liveActivityPayload", () => {
  const bytes = (payload: object) => new TextEncoder().encode(JSON.stringify(payload)).length;
  const rowsOf = (payload: ReturnType<typeof liveActivityPayload>) =>
    "content-state" in payload.aps
      ? (JSON.parse(payload.aps["content-state"].props) as { activities: { threadId: string }[] })
          .activities
      : [];

  it("leaves a payload that fits as it is", () => {
    const aggregate = makeAggregate([state("t1", "running", T0)], T0);
    expect(rowsOf(liveActivityPayload(aggregate, T0))).toEqual(aggregate?.activities);
  });

  it("shrinks long multibyte titles, then drops the lowest rows, to fit APNs' 4 KB", () => {
    const long = (threadId: string, phase: Phase): ActivityState => ({
      ...state(threadId, phase, T0),
      projectTitle: "界".repeat(120),
      threadTitle: "界".repeat(120),
      modelTitle: "界".repeat(120),
      deepLink: `/${"x".repeat(511)}`,
    });
    const aggregate = makeAggregate(
      [
        long("t1", "running"),
        long("t2", "running"),
        long("t3", "waiting_for_approval"),
        long("t4", "running"),
        long("t5", "running"),
      ],
      T0,
    );
    const payload = liveActivityPayload(aggregate, T0, { title: "界".repeat(120), body: "x" });
    expect(bytes(payload)).toBeLessThanOrEqual(4096);
    const rows = rowsOf(payload);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(5);
    expect(rows[0]?.threadId).toBe("t3");
  });
});

describe("aggregateExpiresAtMs", () => {
  it("keeps a card until its newest finish ages out, or its active rows expire", () => {
    const finishedOnly = makeAggregate(
      [state("t1", "completed", T0), state("t2", "failed", T0 + 60_000)],
      T0 + 60_000,
    );
    expect(aggregateExpiresAtMs(finishedOnly)).toBe(T0 + 60_000 + 15 * 60_000);
    const running = makeAggregate([state("t1", "running", T0)], T0);
    expect(aggregateExpiresAtMs(running)).toBe(T0 + 2 * 60 * 60_000);
    expect(aggregateExpiresAtMs(null)).toBe(0);
    expect(sentCardExpiresAtMs(JSON.stringify(running))).toBe(T0 + 2 * 60 * 60_000);
    for (const nothingSent of ["", "null", "{"]) {
      expect(sentCardExpiresAtMs(nothingSent)).toBe(Infinity);
    }
  });
});
