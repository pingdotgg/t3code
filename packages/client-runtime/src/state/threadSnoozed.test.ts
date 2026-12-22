// @effect-diagnostics globalDate:off -- Tests exercise local calendar snooze boundaries.
import * as DateTime from "effect/DateTime";
import { RunId, RuntimeRequestId } from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import { TurnId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  hasUnseenRunFailure,
  pickSnoozePreset,
  INDEFINITE_SNOOZE_UNTIL,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadRaisedHandWhileSnoozed,
  threadWokeAt,
  isThreadWokeUnseen,
  type ThreadSnoozeShell,
} from "./threadSettled.ts";
import { planThreadUndo, restoreSnooze } from "./threadUndo.ts";

const NOW = "2026-04-10T12:00:00.000Z";
const SNOOZED_AT = "2026-04-10T09:00:00.000Z";
const FUTURE_WAKE = "2026-04-11T09:00:00.000Z";
const PAST_WAKE = "2026-04-10T10:00:00.000Z";

function localDate(year: number, month: number, day: number, hour: number, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function makeShell(input: {
  readonly snoozedUntil?: string | null;
  readonly snoozedAt?: string | null;
  readonly sessionStatus?: "starting" | "running" | "ready" | "error";
  readonly pending?: "approval" | "user-input";
  readonly pendingUserInputAt?: string | null;
  readonly turnRequestedAt?: string | null;
  readonly turnCompletedAt?: string | null;
}): ThreadSnoozeShell {
  const threadId = ThreadId.make("thread-1");
  return {
    snoozedUntil: input.snoozedUntil ?? null,
    snoozedAt: input.snoozedAt ?? (input.snoozedUntil != null ? SNOOZED_AT : null),
    hasPendingApprovals: input.pending === "approval",
    hasPendingUserInput: input.pending === "user-input",
    pendingUserInputAt: input.pendingUserInputAt ?? null,
    session:
      input.sessionStatus === undefined
        ? null
        : {
            threadId,
            status: input.sessionStatus,
            providerName: "Codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: input.sessionStatus === "error" ? "boom" : null,
            updatedAt: "2026-04-10T11:00:00.000Z",
          },
    latestTurn:
      input.turnCompletedAt === undefined
        ? null
        : {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: input.turnRequestedAt === undefined ? SNOOZED_AT : input.turnRequestedAt,
            startedAt: null,
            completedAt: input.turnCompletedAt,
            assistantMessageId: null,
          },
  };
}

type QueuedTurnShell = Parameters<typeof hasQueuedTurnStart>[0];

function makeQueuedTurnShell(overrides: Partial<QueuedTurnShell> = {}): QueuedTurnShell {
  return { latestUserMessageAt: null, latestTurn: null, session: null, ...overrides };
}

describe("effectiveSnoozed", () => {
  it("never hides on malformed wake data", () => {
    expect(effectiveSnoozed(makeShell({ snoozedUntil: "not-a-date" }), { now: NOW })).toBe(false);
  });

  it("defers an existing question until the timer, but wakes for a new question", () => {
    const shell = makeShell({
      snoozedUntil: FUTURE_WAKE,
      pending: "user-input",
      pendingUserInputAt: SNOOZED_AT,
    });
    expect(effectiveSnoozed(shell, { now: NOW })).toBe(true);
    expect(threadWokeAt(shell, { now: NOW })).toBeNull();
    expect(effectiveSnoozed(shell, { now: FUTURE_WAKE })).toBe(false);
    expect(threadWokeAt(shell, { now: FUTURE_WAKE })).toBe(FUTURE_WAKE);

    const newQuestion = { ...shell, pendingUserInputAt: "2026-04-10T10:00:00.000Z" };
    expect(effectiveSnoozed(newQuestion, { now: NOW })).toBe(false);
    expect(threadWokeAt(newQuestion, { now: NOW })).toBe(newQuestion.pendingUserInputAt);
    expect(effectiveSnoozed({ ...shell, pendingUserInputAt: "invalid" }, { now: NOW })).toBe(false);
  });

  it.each([false, true])(
    "snoozes existing source questions with blocking=%s and wakes for newer ones",
    (blocking) => {
      const shell: ThreadSnoozeShell = {
        ...makeShell({ snoozedUntil: FUTURE_WAKE }),
        source: {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("question"),
            kind: "user_input",
            blocking,
            createdAt: DateTime.makeUnsafe(SNOOZED_AT),
          },
        },
      };
      expect(canSnooze(shell, { now: NOW })).toBe(true);
      expect(effectiveSnoozed(shell, { now: NOW })).toBe(true);
      const newQuestion = {
        ...shell,
        source: {
          pendingRuntimeRequest: {
            ...shell.source!.pendingRuntimeRequest!,
            createdAt: DateTime.makeUnsafe("2026-04-10T10:00:00.000Z"),
          },
        },
      };
      expect(effectiveSnoozed(newQuestion, { now: NOW })).toBe(false);
      expect(threadWokeAt(newQuestion, { now: NOW })).toBe("2026-04-10T10:00:00.000Z");
      const approval = {
        ...shell,
        source: {
          pendingRuntimeRequest: {
            ...shell.source!.pendingRuntimeRequest!,
            kind: "command" as const,
          },
        },
      };
      expect(canSnooze(approval, { now: NOW })).toBe(false);
      expect(effectiveSnoozed(approval, { now: NOW })).toBe(false);
    },
  );

  it.each([
    {
      reason: "stale failure",
      completedAt: "2026-04-10T08:00:00.000Z",
      pending: undefined,
      wokeAt: null,
    },
    {
      reason: "failure without a completion timestamp",
      completedAt: null,
      pending: undefined,
      wokeAt: null,
    },
    {
      reason: "approval without a failure completion timestamp",
      completedAt: null,
      pending: "approval",
      wokeAt: "2026-04-10T11:00:00.000Z",
    },
    {
      reason: "fresh failure",
      completedAt: "2026-04-10T10:00:00.000Z",
      pending: undefined,
      wokeAt: "2026-04-10T10:00:00.000Z",
    },
    {
      reason: "approval after a stale failure",
      completedAt: "2026-04-10T08:00:00.000Z",
      pending: "approval",
      wokeAt: "2026-04-10T11:00:00.000Z",
    },
    {
      reason: "input after a stale failure",
      completedAt: "2026-04-10T08:00:00.000Z",
      pending: "user-input",
      wokeAt: "2026-04-10T11:00:00.000Z",
    },
  ] as const)(
    "uses the wake event time for $reason despite newer metadata",
    ({ completedAt, pending, wokeAt }) => {
      const shell: ThreadSnoozeShell = {
        ...makeShell({ snoozedUntil: FUTURE_WAKE }),
        hasPendingApprovals: pending === "approval",
        hasPendingUserInput: pending === "user-input",
        runtime: { status: "failed", updatedAt: "2026-04-10T11:00:00.000Z" },
        latestRun: { status: "failed", requestedAt: "2026-04-10T07:00:00.000Z", completedAt },
      };
      expect(effectiveSnoozed(shell, { now: NOW })).toBe(wokeAt === null);
      expect(threadWokeAt(shell, { now: NOW })).toBe(wokeAt);
    },
  );

  it("stays snoozed while the session keeps working — snooze never pauses the agent", () => {
    expect(
      effectiveSnoozed(makeShell({ snoozedUntil: FUTURE_WAKE, sessionStatus: "running" }), {
        now: NOW,
      }),
    ).toBe(true);
  });

  it("stays snoozed when a run requested after the snooze completes", () => {
    const shell = {
      ...makeShell({ snoozedUntil: FUTURE_WAKE }),
      latestRun: {
        status: "completed",
        requestedAt: "2026-04-10T09:00:00.001Z",
        startedAt: "2026-04-10T09:15:00.000Z",
        completedAt: "2026-04-10T10:30:00.000Z",
      },
    };

    expect(effectiveSnoozed(shell, { now: NOW })).toBe(true);
    expect(threadWokeAt(shell, { now: NOW })).toBe(null);
  });
});

describe("hasUnseenRunFailure", () => {
  it("dates a failure by its run, falling back to the run's start when it never completed", () => {
    const run = {
      runId: RunId.make("run-failed"),
      status: "failed" as const,
      requestedAt: "2026-04-10T09:00:00.000Z",
      startedAt: "2026-04-10T09:01:00.000Z",
      completedAt: "2026-04-10T09:05:00.000Z",
      assistantMessageId: null,
    };
    const visitedAt = "2026-04-10T09:06:00.000Z";

    expect(hasUnseenRunFailure({ latestRun: run, lastVisitedAt: null })).toBe(true);
    expect(hasUnseenRunFailure({ latestRun: run, lastVisitedAt: visitedAt })).toBe(false);
    const failedAgain = { ...run, completedAt: "2026-04-10T09:10:00.000Z" };
    expect(hasUnseenRunFailure({ latestRun: failedAgain, lastVisitedAt: visitedAt })).toBe(true);

    const undated = { ...run, completedAt: null };
    expect(hasUnseenRunFailure({ latestRun: undated, lastVisitedAt: visitedAt })).toBe(false);
    expect(
      hasUnseenRunFailure({ latestRun: undated, lastVisitedAt: "2026-04-10T09:00:30.000Z" }),
    ).toBe(true);
  });
});

describe("threadRaisedHandWhileSnoozed", () => {
  it("is true for approvals, input, and failures", () => {
    expect(
      threadRaisedHandWhileSnoozed(makeShell({ snoozedUntil: FUTURE_WAKE, pending: "approval" })),
    ).toBe(true);
    expect(
      threadRaisedHandWhileSnoozed(makeShell({ snoozedUntil: FUTURE_WAKE, pending: "user-input" })),
    ).toBe(true);
    expect(
      threadRaisedHandWhileSnoozed(
        makeShell({ snoozedUntil: FUTURE_WAKE, sessionStatus: "error" }),
      ),
    ).toBe(true);
  });
});

describe("canSnooze", () => {
  it("allows deferring user input while refusing approvals and subagent requests", () => {
    expect(
      canSnooze({ ...makeShell({ pending: "approval" }), latestUserMessageAt: null }, { now: NOW }),
    ).toBe(false);
    expect(
      canSnooze(
        { ...makeShell({ pending: "user-input" }), latestUserMessageAt: null },
        { now: NOW },
      ),
    ).toBe(true);
    expect(
      canSnooze(
        { ...makeShell({}), latestUserMessageAt: null, pendingSubagentRequest: "approval" },
        { now: NOW },
      ),
    ).toBe(false);
  });

  it("refuses a queued turn start — same invisible-pending-work rule as settle", () => {
    expect(
      canSnooze(
        { ...makeShell({}), latestUserMessageAt: "2026-04-10T11:59:30.000Z" },
        { now: NOW },
      ),
    ).toBe(false);
    expect(
      canSnooze(
        { ...makeShell({}), latestUserMessageAt: "2026-04-10T11:00:00.000Z" },
        { now: NOW },
      ),
    ).toBe(true);
  });
});

describe("hasQueuedTurnStart", () => {
  it("clears queued state when a turn adopts the message or the session fails", () => {
    const messageAt = "2026-04-10T11:59:00.000Z";
    const adopted = makeQueuedTurnShell({
      latestUserMessageAt: messageAt,
      latestTurn: {
        turnId: TurnId.make("turn-adopted"),
        state: "running",
        requestedAt: messageAt,
        startedAt: null,
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const failed = makeQueuedTurnShell({
      latestUserMessageAt: messageAt,
      session: {
        threadId: ThreadId.make("thread-failed"),
        status: "error",
        providerName: "Codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "failed",
        updatedAt: NOW,
      },
    });
    expect(hasQueuedTurnStart(adopted, { now: NOW })).toBe(false);
    expect(hasQueuedTurnStart(failed, { now: NOW })).toBe(false);
  });
});

describe("threadWokeAt", () => {
  it("reports the timer wake even after an already-requested run completes", () => {
    expect(threadWokeAt(makeShell({ snoozedUntil: PAST_WAKE }), { now: NOW })).toBe(PAST_WAKE);
    const shell = makeShell({
      snoozedUntil: PAST_WAKE,
      turnCompletedAt: "2026-04-10T09:30:00.000Z",
    });
    expect(effectiveSnoozed(shell, { now: NOW })).toBe(false);
    expect(threadWokeAt(shell, { now: NOW })).toBe(PAST_WAKE);
  });

  it.each([
    { reason: "failure", sessionStatus: "error" },
    { reason: "approval", sessionStatus: "ready", pending: "approval" },
    { reason: "user input", sessionStatus: "ready", pending: "user-input" },
  ] as const)("reports $reason activity instead of an already-requested completion", (activity) => {
    const shell = makeShell({
      ...activity,
      snoozedUntil: FUTURE_WAKE,
      turnCompletedAt: "2026-04-10T10:30:00.000Z",
    });
    expect(effectiveSnoozed(shell, { now: NOW })).toBe(false);
    expect(threadWokeAt(shell, { now: NOW })).toBe("2026-04-10T11:00:00.000Z");
  });

  it.each(["failure", "subagent request"] as const)(
    "keeps an old question from masking a newer %s wake",
    (wake) => {
      const shell = {
        ...makeShell({
          snoozedUntil: FUTURE_WAKE,
          pending: "user-input",
          pendingUserInputAt: SNOOZED_AT,
          sessionStatus: wake === "failure" ? "error" : "running",
        }),
        pendingSubagentRequest: wake === "subagent request" ? ("user_input" as const) : null,
      };
      const lastVisitedAt = "2026-04-10T10:00:00.000Z";
      expect(effectiveSnoozed(shell, { now: NOW })).toBe(false);
      const wokeAt = threadWokeAt(shell, { now: NOW });
      expect(wokeAt).toBe("2026-04-10T11:00:00.000Z");
      expect(Date.parse(wokeAt!)).toBeGreaterThan(Date.parse(lastVisitedAt));
    },
  );

  it.each([
    ["error", "2026-04-10T10:00:00.000Z", "2026-04-10T11:00:00.000Z"],
    ["failed", "2026-04-10T10:00:00.000Z", "2026-04-10T11:00:00.000Z"],
    ["failed", "2026-04-10T11:30:00.000Z", "2026-04-10T11:30:00.000Z"],
    ["running", "2026-04-10T10:00:00.000Z", "2026-04-10T10:00:00.000Z"],
  ] as const)(
    "uses the latest wake event for a %s runtime and a question at %s",
    (status, pendingUserInputAt, expectedWakeAt) => {
      const shell = {
        ...makeShell({ snoozedUntil: FUTURE_WAKE, pending: "user-input", pendingUserInputAt }),
        runtime: { status, updatedAt: "2026-04-10T11:00:00.000Z" },
      };
      const lastVisitedAt = "2026-04-10T10:30:00.000Z";
      const wokeAt = threadWokeAt(shell, { now: NOW });
      expect(wokeAt).toBe(expectedWakeAt);
      expect(Date.parse(wokeAt!) > Date.parse(lastVisitedAt)).toBe(status !== "running");
    },
  );

  it("keeps the early wake authoritative after the scheduled time passes", () => {
    const shell: ThreadSnoozeShell = {
      ...makeShell({ snoozedUntil: PAST_WAKE }),
      runtime: { status: "failed", updatedAt: "2026-04-10T11:00:00.000Z" },
      latestRun: {
        status: "failed",
        requestedAt: "2026-04-10T09:15:00.000Z",
        completedAt: "2026-04-10T09:30:00.000Z",
      },
    };
    expect(threadWokeAt(shell, { now: NOW })).toBe("2026-04-10T09:30:00.000Z");
  });
});

describe("resolveSnoozePresets", () => {
  const formatTime = (date: Date) =>
    `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  const menu = (now: Date, presets?: ReadonlyArray<SnoozePresetSetting>) =>
    resolveSnoozePresets(now, { formatTime, ...(presets ? { presets } : {}) })
      .filter((preset) => preset.id !== "indefinite")
      .map((preset) => `${preset.label} ${preset.whenLabel}`);

  it("always ends with an indefinite snooze that never wakes", () => {
    const presets = resolveSnoozePresets(localDate(2026, 4, 8, 20), { presets: [] });
    expect(presets).toEqual([
      {
        id: "indefinite",
        label: "Indefinitely",
        whenLabel: "",
        snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
      },
    ]);
    expect(snoozeWakeLabel(INDEFINITE_SNOOZE_UNTIL, { now: NOW })).toBe("∞");
  });

  it("lists custom presets soonest first and names the day when the label does not", () => {
    // Wednesday 20:00.
    expect(
      menu(localDate(2026, 4, 8, 20), [
        { kind: "at", day: "monday", time: "18:00" },
        { kind: "at", day: "tomorrow", time: "21:00" },
        { kind: "after", minutes: 360 },
        { kind: "after", minutes: 180 },
      ]),
    ).toEqual(["In 3 hours 23:00", "In 6 hours Thu 2:00", "Tomorrow 21:00", "Next week Mon 18:00"]);
  });

  it("uses the German weekday with the caller's clock format", () => {
    const options = {
      locale: "de",
      formatTime,
      presets: [{ kind: "at", day: "monday", time: "18:00" }] as const,
    };
    const [preset] = resolveSnoozePresets(localDate(2026, 4, 8, 20), options);

    expect(preset?.whenLabel).toMatch(/^Mo\.? 18:00$/);
  });

  it("drops a today preset once its time passes and moves a weekday on that day to next week", () => {
    // Monday 18:30.
    const now = localDate(2026, 4, 13, 18, 30);
    const presets = resolveSnoozePresets(now, {
      presets: [
        { kind: "at", day: "today", time: "18:00" },
        { kind: "at", day: "monday", time: "09:00" },
      ],
    });
    expect(presets.map((preset) => preset.id)).toEqual(["at:monday:09:00", "indefinite"]);
    expect(new Date(presets[0]!.snoozedUntil)).toEqual(localDate(2026, 4, 20, 9));
  });

  it("names the real day gap: a Monday option on Sunday is Tomorrow, a weekday a week out is Next", () => {
    const theo: ReadonlyArray<SnoozePresetSetting> = [
      { kind: "at", day: "tomorrow", time: "21:00" },
      { kind: "at", day: "monday", time: "18:00" },
      { kind: "at", day: "friday", time: "17:00" },
    ];
    // Sunday 14:00.
    expect(menu(localDate(2026, 8, 30, 14), theo)).toEqual([
      "Tomorrow 18:00",
      "Tomorrow 21:00",
      "Friday 17:00",
    ]);
    // Friday 10:00: today's 17:00 is a week away.
    expect(menu(localDate(2026, 9, 4, 10), theo)).toEqual([
      "Tomorrow 21:00",
      "Next week Mon 18:00",
      "Next Friday 17:00",
    ]);
  });

  it("shows one row when two presets wake at the same time", () => {
    // Sunday, so Tomorrow 9:00 and Next week 9:00 are the same Monday.
    expect(menu(localDate(2026, 8, 30, 7, 1))).toEqual([
      "In 1 hour 8:01",
      "In 3 hours 10:01",
      "This evening 18:00",
      "Tomorrow 9:00",
    ]);
  });

  it("treats a duration and a set time in the same minute as one row", () => {
    const now = localDate(2026, 4, 8, 15);
    now.setSeconds(25);
    expect(
      menu(now, [
        { kind: "after", minutes: 180 },
        { kind: "at", day: "today", time: "18:00" },
      ]),
    ).toEqual(["In 3 hours 18:00"]);
  });

  it("keeps Tomorrow on the next calendar day across Nuuk's spring DST gap", () => {
    vi.stubEnv("TZ", "America/Nuuk");
    try {
      const presets = resolveSnoozePresets(localDate(2026, 3, 27, 23, 30), { formatTime });
      expect(presets.find((preset) => preset.id === "at:tomorrow:09:00")?.snoozedUntil).toBe(
        localDate(2026, 3, 28, 9).toISOString(),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("pickSnoozePreset", () => {
  it("starts a duration when it is picked, even when the menu merged it with a set time", () => {
    const presets: ReadonlyArray<SnoozePresetSetting> = [
      { kind: "at", day: "today", time: "18:30" },
      { kind: "after", minutes: 180 },
    ];
    // At 15:00 the two differ; at 15:30 "In 3 hours" lands on 18:30 and the menu shows one row.
    const shown = resolveSnoozePresets(localDate(2026, 4, 8, 15), { presets });
    const picked = pickSnoozePreset({
      shown,
      id: "after:180",
      now: localDate(2026, 4, 8, 15, 30),
      presets,
    });
    expect(picked?.snoozedUntil).toBe(localDate(2026, 4, 8, 18, 30).toISOString());
  });

  it("keeps a set time's shown wake when the day changes while the menu is open", () => {
    // Sunday 23:59: "Tomorrow" means Monday 9:00, even if the pick lands after midnight.
    const shown = resolveSnoozePresets(localDate(2026, 8, 30, 23, 59));
    const picked = pickSnoozePreset({
      shown,
      id: "at:tomorrow:09:00",
      now: localDate(2026, 8, 31, 0, 1),
    });
    expect(picked?.snoozedUntil).toBe(localDate(2026, 8, 31, 9).toISOString());
  });
});

describe("snoozeWakeLabel", () => {
  it("reads a one-hour snooze as 1h on minute and live clocks", () => {
    const wake = "2026-04-10T13:00:30.000Z";
    expect(snoozeWakeLabel(wake, { now: NOW })).toBe("1h");
    expect(snoozeWakeLabel(wake, { now: "2026-04-10T12:00:40.000Z" })).toBe("1h");
    expect(snoozeWakeLabel("2026-04-10T15:00:30.000Z", { now: NOW })).toBe("3h");
    expect(snoozeWakeLabel(wake, { now: "2026-04-10T12:01:00.000Z" })).toBe("59m");
    expect(snoozeWakeLabel(wake, { now: "2026-04-10T13:00:10.000Z" })).toBe("1m");
    expect(snoozeWakeLabel(wake, { now: "2026-04-10T13:00:30.000Z" })).toBe("now");
  });
});

it("dismisses a wake at its timestamp without hiding a later wake", () => {
  const firstWake = "2026-04-10T10:00:00.000Z";
  const state = {
    wokeAt: firstWake,
    settled: false,
    lastVisitedAt: null,
    latestRunCompletedAt: null,
  };
  expect(isThreadWokeUnseen(state)).toBe(true);
  expect(isThreadWokeUnseen({ ...state, lastVisitedAt: firstWake })).toBe(false);
  expect(isThreadWokeUnseen({ ...state, lastVisitedAt: firstWake, wokeAt: NOW })).toBe(true);
});
describe("planThreadUndo", () => {
  it("restores a pinned thread's active order before its pin when undoing settle", () => {
    const pinned = {
      pinnedAt: SNOOZED_AT,
      pinOrderKey: "p1",
      activeOrderKey: "a1",
      unsettledAt: null,
    };
    // The server rejects active reorders on pinned threads, so the order must precede the pin.
    expect(planThreadUndo("settle", pinned)).toEqual([
      { action: "unsettle", restoreUnsettledAt: null },
      { action: "reorderActive", orderKey: "a1" },
      { action: "pin", orderKey: "p1" },
    ]);
  });

  it("puts back the earlier snooze only while the thread still slept", () => {
    const asleep = makeShell({ snoozedUntil: FUTURE_WAKE });
    const restore = { action: "snooze", snoozedUntil: FUTURE_WAKE };
    expect(planThreadUndo("snooze", asleep, NOW)).toEqual([restore]);
    expect(planThreadUndo("unpin", asleep, NOW)).toEqual([{ action: "pin" }, restore]);

    const askedSince = makeShell({
      snoozedUntil: FUTURE_WAKE,
      pending: "user-input",
      pendingUserInputAt: "2026-04-10T10:00:00.000Z",
    });
    const due = makeShell({ snoozedUntil: PAST_WAKE });
    for (const awake of [askedSince, due, null]) {
      expect(planThreadUndo("snooze", awake, NOW)).toEqual([{ action: "unsnooze" }]);
      expect(planThreadUndo("unpin", awake, NOW)).toEqual([{ action: "pin" }]);
    }
  });

  it("wakes after an undone snooze and skips after other undos when the wake time has passed", async () => {
    const step = { action: "snooze", snoozedUntil: PAST_WAKE } as const;
    const send = vi.fn();
    expect(await restoreSnooze([step], step, send)).toBe("wake");
    expect(await restoreSnooze([{ action: "pin" }, step], step, send)).toBe("skip");
    expect(send).not.toHaveBeenCalled();
  });
});
