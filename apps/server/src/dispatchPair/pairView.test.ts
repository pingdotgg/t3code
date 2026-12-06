import { describe, expect, it } from "@effect/vitest";
import { type DispatchPairNote, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { DpPairStateEntry } from "./dpPairCli.ts";
import { pairsForEnvironment, toDispatchPairView } from "./pairView.ts";

// The dp contract's pair-state example, with each elided string made distinct.
const example = {
  initiative: "notes-ux",
  title: "Notes UX",
  host: "rucode",
  environment_id: "env-1",
  parent_thread_id: "thread-planner",
  dir: "/abs/checkout",
  generation: 3,
  state: "running",
  state_reason: "",
  lifecycle: "running",
  started_at: "2026-12-03T10:00:00Z",
  closed_at: "",
  start: {
    ceiling_usd: 200,
    driver_model: "sonnet",
    supervisor_model: "opus",
    permission_mode: "bypassPermissions",
    dir: "/abs/checkout",
    status: "/abs/status.md",
    done: "/abs/done.md",
    handoff: "/abs/handoff.md",
  },
  progress: { wave: 2, waves_total: 4, parts_merged: 3, parts_total: 7, parts_running: 1 },
  spend: {
    total_usd: 84.2,
    ceiling_usd: 200,
    fraction: 0.421,
    near_ceiling: false,
    at_ceiling: false,
    cost_state: "estimated",
    waves_usd: 61.0,
    by_seat: { driver: 18.7, supervisor: 4.5 },
  },
  supervision: {
    paused: false,
    last_checkin_at: "2026-12-03T11:00:00Z",
    last_wake_at: "2026-12-03T11:30:00Z",
    next_digest_at: "2026-12-03T12:00:00Z",
    wake_pending: false,
  },
  restart: { seen_at: "2026-12-03T09:00:00Z", reconciled_at: "2026-12-03T09:05:00Z" },
  seats: [
    {
      role: "driver",
      thread_id: "thread-driver",
      model: "sonnet",
      status: "active",
      since: "2026-12-03T10:01:00Z",
      step: "building",
      spend_usd: 18.7,
      session_ids: ["session-driver"],
    },
    {
      role: "supervisor",
      thread_id: "thread-supervisor",
      model: "opus",
      status: "late",
      since: "2026-12-03T10:02:00Z",
      step: "checked in",
      spend_usd: 4.5,
      session_ids: ["session-supervisor"],
    },
  ],
  attention: [
    {
      kind: "missed-checkin",
      part: "",
      detail: "no check-in",
      since: "2026-12-03T11:31:00Z",
      waiting_on_person: false,
    },
  ],
  decisions: [
    {
      id: "d1",
      question: "Which?",
      options: [{ key: "a", label: "A" }],
      needs_person: true,
      recommended: "",
      raised_at: "2026-12-03T11:40:00Z",
    },
  ],
  pending_intents: 2,
  updated_at: "2026-12-03T11:45:00Z",
};

const decodeEntry = Schema.decodeUnknownSync(DpPairStateEntry);
const entry = (overrides: Record<string, unknown> = {}) =>
  decodeEntry({ ...example, ...overrides });
const nothingLocal = { notes: [], notNow: false };

const note = (index: number, to: "driver" | "supervisor" = "driver"): DispatchPairNote => ({
  intentId: `notes-ux.g3.${to}.${index}`,
  to,
  threadId: ThreadId.make(`thread-${to}`),
  messageId: MessageId.make(`message-${to}-${index}`),
  from: "supervisor",
  kind: "deliver",
  body: `note ${index}`,
  stage: "accepted",
  at: `2026-12-03T12:${String(index).padStart(2, "0")}:00Z`,
});

describe("toDispatchPairView", () => {
  it("maps the dp state example into the client pair", () => {
    expect(toDispatchPairView(entry(), nothingLocal)).toEqual({
      initiative: "notes-ux",
      title: "Notes UX",
      environmentId: "env-1",
      parentThreadId: "thread-planner",
      dir: "/abs/checkout",
      generation: 3,
      lifecycle: "running",
      stateReason: "",
      startedAt: "2026-12-03T10:00:00Z",
      closedAt: null,
      start: {
        ceilingUsd: 200,
        driverModel: "sonnet",
        supervisorModel: "opus",
        permissionMode: "bypassPermissions",
        dir: "/abs/checkout",
        statusPath: "/abs/status.md",
        donePath: "/abs/done.md",
        handoffPath: "/abs/handoff.md",
      },
      progress: { wave: 2, wavesTotal: 4, partsMerged: 3, partsTotal: 7, partsRunning: 1 },
      spend: {
        totalUsd: 84.2,
        ceilingUsd: 200,
        fraction: 0.421,
        nearCeiling: false,
        atCeiling: false,
        costState: "estimated",
        wavesUsd: 61,
        bySeat: { driver: 18.7, supervisor: 4.5 },
      },
      supervision: {
        paused: false,
        lastCheckinAt: "2026-12-03T11:00:00Z",
        lastWakeAt: "2026-12-03T11:30:00Z",
        nextDigestAt: "2026-12-03T12:00:00Z",
        wakePending: false,
      },
      restart: { seenAt: "2026-12-03T09:00:00Z", reconciledAt: "2026-12-03T09:05:00Z" },
      seats: [
        {
          role: "driver",
          threadId: "thread-driver",
          model: "sonnet",
          status: "active",
          since: "2026-12-03T10:01:00Z",
          step: "building",
          spendUsd: 18.7,
        },
        {
          role: "supervisor",
          threadId: "thread-supervisor",
          model: "opus",
          status: "late",
          since: "2026-12-03T10:02:00Z",
          step: "checked in",
          spendUsd: 4.5,
        },
      ],
      attention: [
        {
          kind: "missed-checkin",
          part: "",
          detail: "no check-in",
          since: "2026-12-03T11:31:00Z",
          waitingOnPerson: false,
        },
      ],
      decisions: [
        {
          id: "d1",
          question: "Which?",
          options: [{ key: "a", label: "A" }],
          needsPerson: true,
          recommended: "",
          raisedAt: "2026-12-03T11:40:00Z",
        },
      ],
      notes: [],
      pendingIntents: 2,
      notNow: false,
      updatedAt: "2026-12-03T11:45:00Z",
    });
  });

  it("turns dp's empty times and ids into null", () => {
    const pair = toDispatchPairView(
      entry({
        environment_id: "",
        parent_thread_id: "",
        started_at: "",
        supervision: {
          paused: false,
          last_checkin_at: "",
          last_wake_at: "",
          next_digest_at: "",
          wake_pending: false,
        },
        restart: { seen_at: "", reconciled_at: "" },
        seats: [{ ...example.seats[0], thread_id: "", since: "" }],
        attention: [{ ...example.attention[0], since: "" }],
        decisions: [{ ...example.decisions[0], raised_at: "" }],
      }),
      nothingLocal,
    );
    expect(pair.environmentId).toBeNull();
    expect(pair.parentThreadId).toBeNull();
    expect(pair.startedAt).toBeNull();
    expect(pair.supervision).toMatchObject({
      lastCheckinAt: null,
      lastWakeAt: null,
      nextDigestAt: null,
    });
    expect(pair.restart).toEqual({ seenAt: null, reconciledAt: null });
    expect(pair.seats[0]).toMatchObject({ threadId: null, since: null });
    expect(pair.attention[0]?.since).toBeNull();
    expect(pair.decisions[0]?.raisedAt).toBeNull();
  });

  it("orders driver before supervisor and fills a missing seat as launching", () => {
    expect(
      toDispatchPairView(entry({ seats: example.seats.toReversed() }), nothingLocal).seats.map(
        (seat) => [seat.role, seat.status],
      ),
    ).toEqual([
      ["driver", "active"],
      ["supervisor", "late"],
    ]);
    expect(
      toDispatchPairView(
        entry({
          seats: [],
          start: { ...example.start, driver_model: "haiku", supervisor_model: "fable" },
        }),
        nothingLocal,
      ).seats,
    ).toEqual([
      {
        role: "driver",
        threadId: null,
        model: "haiku",
        status: "launching",
        since: null,
        step: "",
        spendUsd: 0,
      },
      {
        role: "supervisor",
        threadId: null,
        model: "fable",
        status: "launching",
        since: null,
        step: "",
        spendUsd: 0,
      },
    ]);
  });

  it("reports an unknown attention kind as other and an unknown cost state as incomplete", () => {
    const pair = toDispatchPairView(
      entry({
        attention: [{ ...example.attention[0], kind: "disk-full" }],
        spend: { ...example.spend, cost_state: "guessed" },
      }),
      nothingLocal,
    );
    expect(pair.attention[0]?.kind).toBe("other");
    expect(pair.spend.costState).toBe("incomplete");
  });

  it("shows not now only while the pair is proposed", () => {
    const local = { notes: [], notNow: true };
    expect(toDispatchPairView(entry({ lifecycle: "proposed" }), local).notNow).toBe(true);
    expect(toDispatchPairView(entry({ lifecycle: "running" }), local).notNow).toBe(false);
    expect(toDispatchPairView(entry({ lifecycle: "proposed" }), nothingLocal).notNow).toBe(false);
  });

  it("keeps the latest 20 notes of each seat, oldest first", () => {
    const driver = Array.from({ length: 25 }, (_, index) => note(index));
    const supervisor = [note(1, "supervisor"), note(2, "supervisor")];
    const pair = toDispatchPairView(entry(), {
      notes: [...driver.toReversed(), ...supervisor],
      notNow: false,
    });
    expect(pair.notes.filter((item) => item.to === "driver").map((item) => item.body)).toEqual(
      Array.from({ length: 20 }, (_, index) => `note ${index + 5}`),
    );
    expect(pair.notes.filter((item) => item.to === "supervisor")).toEqual(supervisor);
    expect(pair.notes.map((item) => item.at)).toEqual(pair.notes.map((item) => item.at).toSorted());
  });
});

describe("pairsForEnvironment", () => {
  const here = EnvironmentId.make("env-1");
  const live = new Set(["thread-planner"]);
  const slugs = (entries: ReadonlyArray<Record<string, unknown>>) =>
    pairsForEnvironment(
      entries.map((overrides) => entry(overrides)),
      here,
      live,
    ).map((item) => item.initiative);

  it("keeps this environment's pairs and leaves another environment's out", () => {
    expect(
      slugs([
        { initiative: "mine", parent_thread_id: "elsewhere" },
        { initiative: "theirs", environment_id: "env-2" },
      ]),
    ).toEqual(["mine"]);
  });

  it("keeps an unassigned pair only when its parent thread is live here", () => {
    expect(
      slugs([
        { initiative: "planned-here", environment_id: "" },
        { initiative: "planned-elsewhere", environment_id: "", parent_thread_id: "elsewhere" },
        { initiative: "no-parent", environment_id: "", parent_thread_id: "" },
      ]),
    ).toEqual(["planned-here"]);
  });
});
