import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type DispatchPair,
  type DispatchPairAttention,
  type DispatchPairDecision,
  type DispatchPairNote,
  type DispatchPairSeat,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  nextSeatThreadId,
  pairActions,
  pairElapsedMs,
  pairIsRunning,
  pairNoteForMessage,
  pairNoteReadState,
  pairNow,
  pairSeatViews,
  pairShowsLoadFooter,
  pairSpendTone,
  type PairSeatThreadState,
} from "./pairView.logic";

const planner = ThreadId.make("planner-chat");
const driverThread = ThreadId.make("thread:dp-pair:notes-ux:driver");
const supervisorThread = ThreadId.make("thread:dp-pair:notes-ux:supervisor");

const WORKING_SINCE = "2026-12-04T09:20:00.000Z";

function seat(
  overrides: Partial<DispatchPairSeat> & Pick<DispatchPairSeat, "role">,
): DispatchPairSeat {
  const isDriver = overrides.role === "driver";
  return {
    threadId: isDriver ? driverThread : supervisorThread,
    model: isDriver ? "sonnet" : "opus",
    status: "active",
    since: "2026-12-04T08:00:00.000Z",
    step: isDriver ? "wave 2, part notes-store" : "watching",
    spendUsd: isDriver ? 61 : 23,
    ...overrides,
  };
}

function attention(
  kind: DispatchPairAttention["kind"],
  overrides: Partial<DispatchPairAttention> = {},
): DispatchPairAttention {
  return {
    kind,
    part: "notes-store",
    detail: `${kind} detail`,
    since: "2026-12-04T09:00:00.000Z",
    waitingOnPerson: false,
    ...overrides,
  };
}

function decision(overrides: Partial<DispatchPairDecision> = {}): DispatchPairDecision {
  return {
    id: "d1",
    question: "Keep the old table?",
    options: [
      { key: "keep", label: "Keep" },
      { key: "drop", label: "Drop" },
    ],
    needsPerson: true,
    recommended: "keep",
    raisedAt: "2026-12-04T09:10:00.000Z",
    ...overrides,
  };
}

function pair(overrides: Partial<DispatchPair> = {}): DispatchPair {
  return {
    initiative: "notes-ux",
    title: "Notes UX",
    environmentId: EnvironmentId.make("env-a"),
    parentThreadId: planner,
    dir: "/work/notes-ux",
    generation: 1,
    lifecycle: "running",
    stateReason: "",
    startedAt: "2026-12-04T08:00:00.000Z",
    closedAt: null,
    start: {
      ceilingUsd: 600,
      driverModel: "sonnet",
      supervisorModel: "opus",
      permissionMode: "auto",
      dir: "/work/notes-ux",
      statusPath: "status.md",
      donePath: "done.md",
      handoffPath: "handoff.md",
    },
    progress: { wave: 2, wavesTotal: 4, partsMerged: 3, partsTotal: 9, partsRunning: 1 },
    spend: {
      totalUsd: 84,
      ceilingUsd: 600,
      fraction: 0.14,
      nearCeiling: false,
      atCeiling: false,
      costState: "final",
      wavesUsd: 0,
      bySeat: { driver: 61, supervisor: 23 },
    },
    supervision: {
      paused: false,
      lastCheckinAt: null,
      lastWakeAt: null,
      nextDigestAt: null,
      wakePending: false,
    },
    restart: { seenAt: null, reconciledAt: null },
    seats: [seat({ role: "driver" }), seat({ role: "supervisor" })],
    attention: [],
    decisions: [],
    notes: [],
    pendingIntents: 0,
    notNow: false,
    updatedAt: "2026-12-04T09:30:00.000Z",
    ...overrides,
  };
}

const idle: PairSeatThreadState = {
  running: false,
  runStartedAt: null,
  errored: false,
  errorMessage: null,
};
const bothIdle = { driver: idle, supervisor: idle };

function driverStatus(
  overrides: Partial<DispatchPairSeat>,
  thread: PairSeatThreadState | null = idle,
) {
  const [driver] = pairSeatViews(
    pair({ seats: [seat({ role: "driver", ...overrides }), seat({ role: "supervisor" })] }),
    { driver: thread, supervisor: idle },
  );
  return driver;
}

describe("pairSeatViews", () => {
  it("shows an active driver whose thread has run for 40 minutes as working since the run began", () => {
    const view = driverStatus(
      {},
      { running: true, runStartedAt: WORKING_SINCE, errored: false, errorMessage: null },
    );
    expect(view.status).toBe("working");
    expect(view.since).toBe(WORKING_SINCE);
  });

  it.each([
    ["launching", "starting"],
    ["paused", "paused"],
    ["stuck", "stuck"],
    ["late", "late"],
    ["failed", "failed"],
    ["stopped", "stopped"],
    ["settled", "done"],
  ] as const)("maps dp seat status %s to %s", (dpStatus, expected) => {
    expect(driverStatus({ status: dpStatus }).status).toBe(expected);
  });

  it("keeps a dp status that names a problem even while the thread is running", () => {
    const running = {
      running: true,
      runStartedAt: WORKING_SINCE,
      errored: false,
      errorMessage: null,
    };
    expect(driverStatus({ status: "stuck" }, running).status).toBe("stuck");
  });

  it("shows an active seat whose thread errored as failed", () => {
    const errored = { running: false, runStartedAt: null, errored: true, errorMessage: "boom" };
    expect(driverStatus({}, errored).status).toBe("failed");
  });

  it("shows an active seat with no thread state as idle", () => {
    expect(driverStatus({}, null).status).toBe("idle");
  });

  it("shows the supervisor as decision when a decision needs the person and it is idle", () => {
    const [, supervisor] = pairSeatViews(pair({ decisions: [decision()] }), bothIdle);
    expect(supervisor.status).toBe("decision");
    expect(supervisor.since).toBe("2026-12-04T09:10:00.000Z");
  });

  it("does not give the driver the decision status", () => {
    const [driver] = pairSeatViews(pair({ decisions: [decision()] }), bothIdle);
    expect(driver.status).toBe("idle");
  });

  it("keeps the supervisor idle for a decision that does not need the person", () => {
    const [, supervisor] = pairSeatViews(
      pair({ decisions: [decision({ needsPerson: false })] }),
      bothIdle,
    );
    expect(supervisor.status).toBe("idle");
  });

  it("shows a running supervisor as working even with a decision open", () => {
    const running = {
      running: true,
      runStartedAt: WORKING_SINCE,
      errored: false,
      errorMessage: null,
    };
    const [, supervisor] = pairSeatViews(pair({ decisions: [decision()] }), {
      driver: idle,
      supervisor: running,
    });
    expect(supervisor.status).toBe("working");
  });

  it("carries the seat's thread, step, spend and model", () => {
    const [driver, supervisor] = pairSeatViews(pair(), bothIdle);
    expect(driver).toMatchObject({
      role: "driver",
      threadId: driverThread,
      step: "wave 2, part notes-store",
      spendUsd: 61,
      model: "sonnet",
    });
    expect(supervisor).toMatchObject({
      role: "supervisor",
      threadId: supervisorThread,
      spendUsd: 23,
    });
  });

  it("gives both seats a starting view with the chosen models before dp reports any seat", () => {
    const [driver, supervisor] = pairSeatViews(pair({ lifecycle: "starting", seats: [] }), {
      driver: null,
      supervisor: null,
    });
    expect(driver).toMatchObject({
      status: "starting",
      threadId: null,
      model: "sonnet",
      spendUsd: 0,
    });
    expect(supervisor).toMatchObject({ status: "starting", threadId: null, model: "opus" });
  });
});

describe("pairSpendTone", () => {
  it("is reached at the ceiling, even when it is also near", () => {
    const spend = { ...pair().spend, atCeiling: true, nearCeiling: true };
    expect(pairSpendTone(pair({ spend }))).toBe("reached");
  });
  it("is near when near the ceiling and not at it", () => {
    expect(pairSpendTone(pair({ spend: { ...pair().spend, nearCeiling: true } }))).toBe("near");
  });
  it("is calm otherwise", () => {
    expect(pairSpendTone(pair())).toBe("calm");
  });
});

const failedDriver = {
  running: false,
  runStartedAt: null,
  errored: true,
  errorMessage: "tests crashed",
};

describe("pairNow", () => {
  it("is null for a healthy running pair", () => {
    expect(pairNow(pair(), idle)).toBeNull();
  });

  it("is null for a proposed, settled or declined pair", () => {
    for (const lifecycle of ["proposed", "settled", "declined"] as const) {
      expect(
        pairNow(pair({ lifecycle, supervision: { ...pair().supervision, paused: true } }), idle),
      ).toBeNull();
    }
  });

  it("reports the ceiling ahead of a failing gate", () => {
    const now = pairNow(
      pair({
        spend: { ...pair().spend, atCeiling: true, fraction: 1.004 },
        attention: [attention("gate-failing")],
      }),
      idle,
    );
    expect(now).toStrictEqual({ kind: "at-ceiling", since: null, fractionPercent: 100 });
  });

  it("reports an at-ceiling attention item with its time even when spend does not say so", () => {
    const now = pairNow(pair({ attention: [attention("at-ceiling")] }), idle);
    expect(now).toMatchObject({ kind: "at-ceiling", since: "2026-12-04T09:00:00.000Z" });
  });

  it("reports a failed driver ahead of a missed check-in, with the thread's error", () => {
    const now = pairNow(
      pair({
        seats: [seat({ role: "driver", status: "failed" }), seat({ role: "supervisor" })],
        attention: [attention("missed-checkin")],
      }),
      failedDriver,
    );
    expect(now).toStrictEqual({ kind: "driver-failed", errorMessage: "tests crashed" });
  });

  it("reports a driver whose active thread errored as failed", () => {
    expect(pairNow(pair(), failedDriver)).toStrictEqual({
      kind: "driver-failed",
      errorMessage: "tests crashed",
    });
  });

  it("reports a dp-failed driver with no thread state and no message", () => {
    const now = pairNow(
      pair({ seats: [seat({ role: "driver", status: "failed" }), seat({ role: "supervisor" })] }),
      null,
    );
    expect(now).toStrictEqual({ kind: "driver-failed", errorMessage: null });
  });

  it("does not call a failed supervisor a failed driver", () => {
    const now = pairNow(
      pair({ seats: [seat({ role: "driver" }), seat({ role: "supervisor", status: "failed" })] }),
      idle,
    );
    expect(now).toBeNull();
  });

  it("offers an open decision ahead of a failing gate", () => {
    const open = decision();
    const now = pairNow(pair({ decisions: [open], attention: [attention("gate-failing")] }), idle);
    expect(now).toStrictEqual({ kind: "decision", decision: open });
  });

  it("ignores a decision that does not need the person", () => {
    expect(pairNow(pair({ decisions: [decision({ needsPerson: false })] }), idle)).toBeNull();
  });

  it("reports a failing gate ahead of a missed check-in", () => {
    const now = pairNow(
      pair({
        attention: [attention("missed-checkin"), attention("gate-failing", { part: "api" })],
      }),
      idle,
    );
    expect(now).toStrictEqual({
      kind: "gate-failing",
      part: "api",
      detail: "gate-failing detail",
      since: "2026-12-04T09:00:00.000Z",
    });
  });

  it("reports a missed check-in ahead of nearing the ceiling", () => {
    const now = pairNow(
      pair({
        spend: { ...pair().spend, nearCeiling: true },
        attention: [attention("missed-checkin")],
      }),
      idle,
    );
    expect(now?.kind).toBe("missed-checkin");
  });

  it("reports nearing the ceiling with the spend as a rounded-down percent", () => {
    const now = pairNow(
      pair({ spend: { ...pair().spend, nearCeiling: true, fraction: 0.919 } }),
      idle,
    );
    expect(now).toStrictEqual({ kind: "near-ceiling", since: null, fractionPercent: 91 });
  });

  it("reports nearing the ceiling ahead of a restart", () => {
    const now = pairNow(
      pair({
        lifecycle: "reconciling",
        attention: [attention("near-ceiling"), attention("server-restarted")],
      }),
      idle,
    );
    expect(now?.kind).toBe("near-ceiling");
  });

  it("reports a reconciling restart ahead of degraded", () => {
    const now = pairNow(
      pair({
        lifecycle: "reconciling",
        attention: [
          attention("degraded"),
          attention("server-restarted", { since: "2026-12-04T09:25:00.000Z" }),
        ],
      }),
      idle,
    );
    expect(now).toStrictEqual({ kind: "restarting", since: "2026-12-04T09:25:00.000Z" });
  });

  it("reports a running pair that has reconciled as continued since the reconciliation", () => {
    const now = pairNow(
      pair({
        restart: { seenAt: "2026-12-04T09:00:00.000Z", reconciledAt: "2026-12-04T09:05:00.000Z" },
      }),
      idle,
    );
    expect(now).toStrictEqual({ kind: "continued", since: "2026-12-04T09:05:00.000Z" });
  });

  it("does not report continued when nothing was reconciled", () => {
    const now = pairNow(
      pair({ restart: { seenAt: "2026-12-04T09:00:00.000Z", reconciledAt: null } }),
      idle,
    );
    expect(now).toBeNull();
  });

  it("does not report continued while the server-restarted attention is still present", () => {
    const now = pairNow(
      pair({
        restart: { seenAt: null, reconciledAt: "2026-12-04T09:05:00.000Z" },
        attention: [attention("server-restarted")],
      }),
      idle,
    );
    expect(now).toBeNull();
  });

  it("does not report continued once the pair is no longer running", () => {
    const now = pairNow(
      pair({
        lifecycle: "paused",
        restart: { seenAt: null, reconciledAt: "2026-12-04T09:05:00.000Z" },
      }),
      idle,
    );
    expect(now).toBeNull();
  });

  it("reports a degraded lifecycle with dp's state reason as the detail", () => {
    const now = pairNow(pair({ lifecycle: "degraded", stateReason: "dp lost the lock" }), idle);
    expect(now).toStrictEqual({
      kind: "degraded",
      part: "",
      detail: "dp lost the lock",
      since: null,
    });
  });

  it("reports a degraded attention item on a running pair", () => {
    const now = pairNow(
      pair({ stateReason: "dp lost the lock", attention: [attention("degraded")] }),
      idle,
    );
    expect(now).toStrictEqual({
      kind: "degraded",
      part: "notes-store",
      detail: "dp lost the lock",
      since: "2026-12-04T09:00:00.000Z",
    });
  });

  it("reports degraded ahead of needs-person", () => {
    const now = pairNow(
      pair({ lifecycle: "degraded", attention: [attention("needs-person")] }),
      idle,
    );
    expect(now?.kind).toBe("degraded");
  });

  it("reports needs-person with the attention item's words", () => {
    const now = pairNow(pair({ attention: [attention("needs-person", { part: "api" })] }), idle);
    expect(now).toStrictEqual({
      kind: "needs-person",
      part: "api",
      detail: "needs-person detail",
      since: "2026-12-04T09:00:00.000Z",
    });
  });

  it("reports paused supervision when nothing else applies", () => {
    const now = pairNow(pair({ supervision: { ...pair().supervision, paused: true } }), idle);
    expect(now).toStrictEqual({ kind: "supervision-paused" });
  });

  it("reports needs-person ahead of paused supervision", () => {
    const now = pairNow(
      pair({
        supervision: { ...pair().supervision, paused: true },
        attention: [attention("needs-person")],
      }),
      idle,
    );
    expect(now?.kind).toBe("needs-person");
  });

  it("reports a stopped pair with its closing time, whatever else it still carries", () => {
    const now = pairNow(
      pair({
        lifecycle: "stopped",
        closedAt: "2026-12-04T10:00:00.000Z",
        supervision: { ...pair().supervision, paused: true },
        spend: { ...pair().spend, atCeiling: true },
        attention: [attention("gate-failing")],
      }),
      failedDriver,
    );
    expect(now).toStrictEqual({ kind: "stopped", at: "2026-12-04T10:00:00.000Z" });
  });
});

describe("pairActions", () => {
  it("lists the running controls in order, with Settle waiting for the pair to stop", () => {
    expect(pairActions(pair())).toStrictEqual([
      { id: "pause-supervision", disabledReason: null },
      { id: "check-in", disabledReason: null },
      { id: "stop", disabledReason: null },
      { id: "settle", disabledReason: "after-it-stops" },
    ]);
  });

  it("offers Resume in place of Pause and disables the check-in while supervision is paused", () => {
    expect(
      pairActions(pair({ supervision: { ...pair().supervision, paused: true } })),
    ).toStrictEqual([
      { id: "resume-supervision", disabledReason: null },
      { id: "check-in", disabledReason: "supervision-paused" },
      { id: "stop", disabledReason: null },
      { id: "settle", disabledReason: "after-it-stops" },
    ]);
  });

  it("offers only an enabled Settle on a stopped pair, even with supervision flagged paused", () => {
    expect(
      pairActions(
        pair({ lifecycle: "stopped", supervision: { ...pair().supervision, paused: true } }),
      ),
    ).toStrictEqual([{ id: "settle", disabledReason: null }]);
  });

  it.each(["proposed", "settled", "declined"] as const)(
    "offers nothing on a %s pair",
    (lifecycle) => {
      expect(pairActions(pair({ lifecycle }))).toStrictEqual([]);
    },
  );

  it.each(["starting", "reconciling", "degraded", "paused", "stopping"] as const)(
    "offers the running controls while %s",
    (lifecycle) => {
      expect(pairActions(pair({ lifecycle })).map((item) => item.id)).toStrictEqual([
        "pause-supervision",
        "check-in",
        "stop",
        "settle",
      ]);
    },
  );
});

describe("pairIsRunning and pairShowsLoadFooter", () => {
  it.each([
    ["proposed", false, false],
    ["starting", true, true],
    ["running", true, true],
    ["reconciling", true, true],
    ["degraded", true, true],
    ["paused", true, false],
    ["stopping", false, false],
    ["stopped", false, false],
    ["settled", false, false],
    ["declined", false, false],
  ] as const)("%s: running %s, load footer %s", (lifecycle, running, footer) => {
    expect(pairIsRunning(pair({ lifecycle }))).toBe(running);
    expect(pairShowsLoadFooter(pair({ lifecycle }))).toBe(footer);
  });

  it("drops the load footer at the ceiling but still counts the pair as running", () => {
    const atCeiling = pair({ spend: { ...pair().spend, atCeiling: true } });
    expect(pairIsRunning(atCeiling)).toBe(true);
    expect(pairShowsLoadFooter(atCeiling)).toBe(false);
  });
});

describe("pairElapsedMs", () => {
  const startedAt = "2026-12-04T08:00:00.000Z";
  const start = Date.parse(startedAt);

  it("counts from the start to now while the pair runs", () => {
    expect(pairElapsedMs(pair({ startedAt }), start + 90 * 60_000)).toBe(5_400_000);
  });

  it("is null before the pair has started", () => {
    expect(pairElapsedMs(pair({ startedAt: null }), start)).toBeNull();
  });

  it("is null for a start time it cannot read", () => {
    expect(pairElapsedMs(pair({ startedAt: "not a time" }), start)).toBeNull();
  });

  it("never goes negative when the clock is behind the start", () => {
    expect(pairElapsedMs(pair({ startedAt }), start - 1000)).toBe(0);
  });

  it("stops counting at the closing time of a stopped pair", () => {
    const closedAt = "2026-12-04T09:00:00.000Z";
    expect(
      pairElapsedMs(pair({ startedAt, lifecycle: "stopped", closedAt }), start + 10 * 3_600_000),
    ).toBe(3_600_000);
  });
});

describe("nextSeatThreadId", () => {
  const p = pair();

  it("cycles planner, driver, supervisor forward and wraps to the planner", () => {
    expect(nextSeatThreadId(p, planner, 1)).toBe(driverThread);
    expect(nextSeatThreadId(p, driverThread, 1)).toBe(supervisorThread);
    expect(nextSeatThreadId(p, supervisorThread, 1)).toBe(planner);
  });

  it("cycles backward and wraps to the supervisor", () => {
    expect(nextSeatThreadId(p, planner, -1)).toBe(supervisorThread);
    expect(nextSeatThreadId(p, supervisorThread, -1)).toBe(driverThread);
    expect(nextSeatThreadId(p, driverThread, -1)).toBe(planner);
  });

  it("skips a seat that has no thread yet", () => {
    const early = pair({
      seats: [seat({ role: "driver", threadId: null }), seat({ role: "supervisor" })],
    });
    expect(nextSeatThreadId(early, planner, 1)).toBe(supervisorThread);
    expect(nextSeatThreadId(early, planner, -1)).toBe(supervisorThread);
  });

  it("follows the roles, not the order dp lists the seats in", () => {
    const swapped = pair({ seats: [seat({ role: "supervisor" }), seat({ role: "driver" })] });
    expect(nextSeatThreadId(swapped, planner, 1)).toBe(driverThread);
  });

  it("has nowhere to go from a thread outside the pair", () => {
    expect(nextSeatThreadId(p, ThreadId.make("elsewhere"), 1)).toBeNull();
  });

  it("has nowhere to go when the planner is the only thread", () => {
    const alone = pair({ seats: [] });
    expect(nextSeatThreadId(alone, planner, 1)).toBeNull();
  });
});

describe("pair notes", () => {
  const message = MessageId.make("msg-1");

  function note(overrides: Partial<DispatchPairNote> = {}): DispatchPairNote {
    return {
      intentId: "intent-1",
      to: "driver",
      threadId: driverThread,
      messageId: message,
      from: "supervisor",
      kind: "deliver",
      body: "Please add a test for the empty case.",
      stage: "accepted",
      at: "2026-12-04T09:00:00.000Z",
      ...overrides,
    };
  }

  it.each([
    ["sending", "sending"],
    ["queued", "queued"],
    ["steering", "steering"],
    ["accepted", "read"],
    ["failed", "not-delivered"],
    ["void", null],
  ] as const)("reads stage %s as %s", (stage, expected) => {
    expect(pairNoteReadState(note({ stage }))).toBe(expected);
  });

  it("finds the note that delivered a message", () => {
    const wanted = note({ intentId: "intent-2", messageId: MessageId.make("msg-2") });
    const p = pair({ notes: [note(), wanted] });
    expect(pairNoteForMessage(p, MessageId.make("msg-2"))).toBe(wanted);
  });

  it("finds no note for a message dp did not send", () => {
    expect(pairNoteForMessage(pair({ notes: [note()] }), MessageId.make("other"))).toBeNull();
  });
});
