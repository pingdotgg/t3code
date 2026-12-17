import { describe, expect, it } from "vite-plus/test";

import { trayMarkState } from "./sonderTray";

const shell = (over: Record<string, unknown> = {}) => ({
  planProgress: null,
  contextPercent: null,
  runtime: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  archivedAt: null,
  ...over,
});
const running = { status: "running" } as never;

describe("trayMarkState", () => {
  it("is dark with no agents", () => {
    expect(trayMarkState([])).toEqual({ lit: 0, diamond: false });
  });

  it("lights one square per running agent, capped at 8", () => {
    expect(trayMarkState([shell({ runtime: running }), shell()])).toEqual({
      lit: 1,
      diamond: false,
    });
    expect(
      trayMarkState(Array.from({ length: 10 }, () => shell({ runtime: running }))),
    ).toMatchObject({ lit: 8 });
  });

  it("lights the diamond when any agent needs the user", () => {
    expect(trayMarkState([shell({ hasPendingApprovals: true })]).diamond).toBe(true);
    expect(trayMarkState([shell({ hasPendingUserInput: true })]).diamond).toBe(true);
    expect(trayMarkState([shell({ pendingSubagentRequest: {} })]).diamond).toBe(true);
  });

  it("ignores archived threads", () => {
    expect(
      trayMarkState([shell({ runtime: running, hasPendingApprovals: true, archivedAt: "x" })]),
    ).toEqual({ lit: 0, diamond: false });
  });
});
