import { EnvironmentId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chatWorkingReservePx,
  type IndicatorRun,
  scrollToEndBottom,
  showsWorkingIndicator,
  WORKING_INDICATOR_RESERVE_PX,
  workingDurationText,
} from "./chatWorkingIndicator.logic";

const live = (run: string, status: IndicatorRun["status"] = "running"): IndicatorRun => ({
  runId: RunId.make(run),
  status,
  startedAt: "2026-11-21T00:00:00.000Z",
  completedAt: null,
});

describe("showsWorkingIndicator", () => {
  it("shows only in Chat mode while working, hides in draft hero state, and hides for queued runs unless local send is pending", () => {
    expect(
      showsWorkingIndicator({
        chatMode: false,
        working: true,
        localSendPending: false,
        activityRun: live("run-1"),
        runtime: null,
      }),
    ).toBe(false);

    expect(
      showsWorkingIndicator({
        chatMode: true,
        working: false,
        localSendPending: true,
        activityRun: live("run-1"),
        runtime: null,
      }),
    ).toBe(false);

    expect(
      showsWorkingIndicator({
        chatMode: true,
        working: true,
        localSendPending: true,
        draftHero: true,
        activityRun: live("run-1"),
        runtime: null,
      }),
    ).toBe(false);

    expect(
      showsWorkingIndicator({
        chatMode: true,
        working: true,
        localSendPending: false,
        draftHero: false,
        activityRun: live("run-1"),
        runtime: null,
      }),
    ).toBe(true);

    expect(
      showsWorkingIndicator({
        chatMode: true,
        working: true,
        localSendPending: false,
        activityRun: live("run-2", "queued"),
        runtime: null,
      }),
    ).toBe(false);

    expect(
      showsWorkingIndicator({
        chatMode: true,
        working: true,
        localSendPending: true,
        activityRun: live("run-2", "queued"),
        runtime: null,
      }),
    ).toBe(true);
  });
});

describe("scrollToEndBottom and chatWorkingReservePx", () => {
  it("keeps Classic and draft-hero reserve at 0 and lifts docked Chat ScrollToEndButton above the 28px reserve", () => {
    expect(chatWorkingReservePx(false)).toBe(0);
    expect(chatWorkingReservePx(true)).toBe(WORKING_INDICATOR_RESERVE_PX);
    expect(chatWorkingReservePx(true, true)).toBe(0);
    expect(WORKING_INDICATOR_RESERVE_PX).toBe(28);
    expect(scrollToEndBottom(30, 120, 0)).toBe(34);
    expect(scrollToEndBottom(30, 120, WORKING_INDICATOR_RESERVE_PX)).toBe(152);
  });
});

describe("workingDurationText", () => {
  it("counts whole seconds from the start in English units", () => {
    const environmentId = EnvironmentId.make("working-indicator-environment");
    const start = Date.UTC(2026, 10, 21, 0, 0, 0);
    const at = (elapsedMs: number) =>
      workingDurationText(new Date(start).toISOString(), environmentId, start + elapsedMs);
    expect(at(0)).toBe("0s");
    expect(at(-5_000)).toBe("0s");
    expect(at(12_000)).toBe("12s");
    expect(at(59_900)).toBe("59s");
    expect(at(65_400)).toBe("1m 5s");
    expect(workingDurationText("not a time", environmentId, start)).toBe("0s");
  });
});
