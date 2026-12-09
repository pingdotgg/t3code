import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  computeThreadTimerStatus,
  formatExpiryNotification,
  formatPassiveTimerLine,
  formatTimerDuration,
  parseDurationSeconds,
  parseTimerSlashCommand,
  withPassiveTimerLine,
  type ThreadTimerRecord,
} from "./ThreadTimerLogic.ts";

const THREAD_ID = ThreadId.make("thread-timer-logic");

function makeRecord(overrides?: Partial<ThreadTimerRecord>): ThreadTimerRecord {
  const startEpochMs = overrides?.startEpochMs ?? 1_700_000_000_000;
  const budgetSeconds = overrides?.budgetSeconds ?? 600;
  return {
    threadId: THREAD_ID,
    startEpochMs,
    deadlineEpochMs: overrides?.deadlineEpochMs ?? startEpochMs + budgetSeconds * 1000,
    budgetSeconds,
    label: overrides?.label ?? null,
    pausedRemainingSeconds: overrides?.pausedRemainingSeconds ?? null,
    expiredNotifiedAtMs: overrides?.expiredNotifiedAtMs ?? null,
    updatedAtMs: overrides?.updatedAtMs ?? startEpochMs,
  };
}

describe("ThreadTimerLogic", () => {
  it("formats durations compactly", () => {
    expect(formatTimerDuration(0)).toBe("0m00s");
    expect(formatTimerDuration(372)).toBe("6m12s");
    expect(formatTimerDuration(228)).toBe("3m48s");
    expect(formatTimerDuration(600)).toBe("10m00s");
    expect(formatTimerDuration(3900)).toBe("1h05m00s");
  });

  it("computes active and expired status accurately", () => {
    expect(computeThreadTimerStatus(null, 1_700_000_000_000)).toEqual({
      active: false,
      paused: false,
      elapsedSeconds: 0,
      remainingSeconds: 0,
      percentUsed: 0,
      expired: false,
    });

    const record = makeRecord();
    expect(computeThreadTimerStatus(record, record.startEpochMs + 372_000)).toEqual({
      active: true,
      paused: false,
      elapsedSeconds: 372,
      remainingSeconds: 228,
      percentUsed: 62,
      expired: false,
      budgetSeconds: 600,
      startEpochMs: record.startEpochMs,
      deadlineEpochMs: record.deadlineEpochMs,
      label: null,
    });

    expect(computeThreadTimerStatus(record, record.deadlineEpochMs + 5_000)).toEqual({
      active: true,
      paused: false,
      elapsedSeconds: 605,
      remainingSeconds: 0,
      percentUsed: 100,
      expired: true,
      budgetSeconds: 600,
      startEpochMs: record.startEpochMs,
      deadlineEpochMs: record.deadlineEpochMs,
      label: null,
    });
  });

  it("formats the passive per-turn clock line and expiry notification", () => {
    const record = makeRecord();
    expect(formatPassiveTimerLine(record, record.startEpochMs + 372_000)).toBe(
      "[Time budget: 6m12s elapsed / 3m48s remaining of 10m00s (62% used)]",
    );
    expect(formatPassiveTimerLine(record, record.deadlineEpochMs + 15_000)).toBe(
      "[Time budget expired: 10m15s elapsed of 10m00s]",
    );
    expect(formatExpiryNotification(record, record.deadlineEpochMs)).toBe(
      "[Time budget expired: 10m00s elapsed]",
    );

    const labeled = makeRecord({ label: "PR review" });
    expect(formatPassiveTimerLine(labeled, labeled.startEpochMs + 372_000)).toBe(
      "[Time budget (PR review): 6m12s elapsed / 3m48s remaining of 10m00s (62% used)]",
    );
    expect(formatExpiryNotification(labeled, labeled.deadlineEpochMs)).toBe(
      "[Time budget expired (PR review): 10m00s elapsed]",
    );
  });

  it("computes paused status and formats the paused passive line", () => {
    const paused = makeRecord({ pausedRemainingSeconds: 228 });
    expect(computeThreadTimerStatus(paused, paused.startEpochMs + 500_000)).toEqual({
      active: true,
      paused: true,
      elapsedSeconds: 372,
      remainingSeconds: 228,
      percentUsed: 62,
      expired: false,
      budgetSeconds: 600,
      startEpochMs: paused.startEpochMs,
      deadlineEpochMs: paused.deadlineEpochMs,
      label: null,
    });
    expect(formatPassiveTimerLine(paused, paused.startEpochMs + 500_000)).toBe(
      "[Time budget paused: 3m48s remaining of 10m00s]",
    );
    const labeled = makeRecord({ pausedRemainingSeconds: 228, label: "PR review" });
    expect(formatPassiveTimerLine(labeled, labeled.startEpochMs + 500_000)).toBe(
      "[Time budget paused (PR review): 3m48s remaining of 10m00s]",
    );
  });

  it("prepends passive timer line without duplicating expiry notifications", () => {
    const line = "[Time budget: 6m12s elapsed / 3m48s remaining of 10m00s (62% used)]";
    expect(withPassiveTimerLine("Continue the refactor", line)).toBe(
      `${line}\n\nContinue the refactor`,
    );
    expect(withPassiveTimerLine("Continue the refactor", null)).toBe("Continue the refactor");
    expect(
      withPassiveTimerLine(
        "[Time budget expired: 10m00s elapsed]",
        "[Time budget expired: 10m00s elapsed of 10m00s]",
      ),
    ).toBe("[Time budget expired: 10m00s elapsed]");
  });

  it("parses /timer slash commands and durations", () => {
    expect(parseDurationSeconds("10m")).toBe(600);
    expect(parseDurationSeconds("90s")).toBe(90);
    expect(parseDurationSeconds("1h30m")).toBe(5400);
    expect(parseDurationSeconds("10")).toBe(600);
    expect(parseDurationSeconds("0m")).toBeNull();
    expect(parseDurationSeconds("abc")).toBeNull();

    expect(parseTimerSlashCommand("/timer 10m")).toEqual({
      kind: "start",
      budgetSeconds: 600,
      label: null,
    });
    expect(parseTimerSlashCommand("/timer 15m ship tests")).toEqual({
      kind: "start",
      budgetSeconds: 900,
      label: "ship tests",
    });
    expect(parseTimerSlashCommand("/timer clear")).toEqual({ kind: "clear" });
    expect(parseTimerSlashCommand("/timer stop")).toEqual({ kind: "clear" });
    expect(parseTimerSlashCommand("/timer status")).toEqual({ kind: "status" });
    expect(parseTimerSlashCommand("/timer")).toEqual({ kind: "status" });
    expect(parseTimerSlashCommand("/timer bogus")?.kind).toBe("invalid");
    expect(parseTimerSlashCommand("please set a 10m timer")).toBeNull();
    expect(parseTimerSlashCommand("/clear")).toBeNull();
  });
});
