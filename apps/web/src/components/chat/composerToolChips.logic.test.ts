import { describe, expect, it } from "vite-plus/test";

import { chipsThatFit, threadHasUnfinishedWork } from "./composerToolChips.logic";

describe("chipsThatFit", () => {
  const chips = [40, 50, 60];
  it("shows every chip when they all fit, with no more button", () => {
    expect(chipsThatFit({ widths: chips, moreWidth: 30, available: 160, gap: 4 })).toBe(3);
  });
  it("leaves room for the more button once a chip is dropped", () => {
    expect(chipsThatFit({ widths: chips, moreWidth: 30, available: 120, gap: 4 })).toBe(1);
    expect(chipsThatFit({ widths: chips, moreWidth: 30, available: 130, gap: 4 })).toBe(2);
  });
  it("shows only the more button when nothing else fits", () => {
    expect(chipsThatFit({ widths: chips, moreWidth: 30, available: 60, gap: 4 })).toBe(0);
    expect(chipsThatFit({ widths: chips, moreWidth: 30, available: 0, gap: 4 })).toBe(0);
  });
  it("shows no chips when there are none", () => {
    expect(chipsThatFit({ widths: [], moreWidth: 30, available: 100, gap: 4 })).toBe(0);
  });
});

describe("threadHasUnfinishedWork", () => {
  const idle = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    remoteWorking: false,
    interactionMode: "default",
    hasActionableProposedPlan: false,
    runtime: null,
    latestRun: null,
  } as const;
  it("is false for a thread with nothing open", () => {
    expect(threadHasUnfinishedWork(idle)).toBe(false);
    expect(threadHasUnfinishedWork({ ...idle, latestRun: { status: "completed" } as never })).toBe(
      false,
    );
  });
  it("counts pending approvals and inputs, which isThreadWorking ignores", () => {
    expect(threadHasUnfinishedWork({ ...idle, hasPendingApprovals: true })).toBe(true);
    expect(threadHasUnfinishedWork({ ...idle, hasPendingUserInput: true })).toBe(true);
  });
  it("counts a run that has not reached a final status", () => {
    expect(threadHasUnfinishedWork({ ...idle, latestRun: { status: "waiting" } as never })).toBe(
      true,
    );
    expect(threadHasUnfinishedWork({ ...idle, latestRun: { status: "queued" } as never })).toBe(
      true,
    );
  });
});
