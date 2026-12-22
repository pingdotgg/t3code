import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appStoreUpdate, createReviewPrompt, type ReviewPromptHistory } from "./appStore.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-20T00:00:00Z");

describe("appStoreUpdate", () => {
  const lookup = {
    results: [
      {
        version: "2.10.0",
        currentVersionReleaseDate: "2026-12-15T19:52:53Z",
        minimumOsVersion: "18.0",
      },
    ],
  };
  const device = { appVersion: "2.9.1", osVersion: "18.0", now: NOW };

  it.each([
    ["an older version", lookup, device, "2.10.0"],
    ["the same version", lookup, { ...device, appVersion: "2.10" }, null],
    ["a TestFlight version ahead of the store", lookup, { ...device, appVersion: "3.0.0" }, null],
    ["a system too old for the release", lookup, { ...device, osVersion: "17.6.1" }, null],
    [
      "a release automatic updates may still deliver",
      lookup,
      { ...device, now: Date.parse("2026-12-16T07:00:00Z") },
      null,
    ],
    [
      "a release out for 12 hours",
      lookup,
      { ...device, now: Date.parse("2026-12-16T08:00:00Z") },
      "2.10.0",
    ],
    ["an app without a listing", { results: [] }, device, null],
  ])("on %s", (_case, response, on, expected) => {
    expect(appStoreUpdate(response, on)).toBe(expected);
  });
});

describe("createReviewPrompt", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => void vi.useRealTimers());

  function setup(saved: Partial<ReviewPromptHistory>) {
    let history: ReviewPromptHistory = {
      startedAt: NOW - 30 * DAY,
      finishedRuns: 9,
      countedThrough: 0,
      askedAt: null,
      ...saved,
    };
    const requestReview = vi.fn(async () => {});
    const prompt = createReviewPrompt({
      load: () => history,
      save: (next) => {
        history = next;
      },
      requestReview,
    });
    const readRun = (status = "completed") => {
      prompt.threadShown({ status, completedAt: vi.getMockedSystemTime()!.toISOString() });
      return prompt.threadListShown();
    };
    return { prompt, readRun, requestReview, history: () => history };
  }

  it("asks once after enough finished runs, then waits months", () => {
    const { readRun, requestReview, history } = setup({ finishedRuns: 8 });
    readRun();
    vi.advanceTimersByTime(DAY);
    expect(requestReview).not.toHaveBeenCalled();
    readRun();
    vi.advanceTimersByTime(DAY);
    expect(requestReview).toHaveBeenCalledTimes(1);
    readRun();
    vi.advanceTimersByTime(DAY);
    expect(requestReview).toHaveBeenCalledTimes(1);
    expect(history().finishedRuns).toBe(11);
    vi.advanceTimersByTime(120 * DAY);
    readRun();
    vi.advanceTimersByTime(DAY);
    expect(requestReview).toHaveBeenCalledTimes(2);
  });

  it("counts every run that finishes while its thread stays open", () => {
    const { prompt, history } = setup({ finishedRuns: 0 });
    for (const status of ["completed", "running", "completed", "completed"]) {
      vi.advanceTimersByTime(1_000);
      prompt.threadShown({
        status,
        completedAt: status === "running" ? null : vi.getMockedSystemTime()!.toISOString(),
      });
    }
    expect(history().finishedRuns).toBe(3);
  });

  it("does not ask a new user, after a failed run, or once the list is covered", () => {
    const fresh = setup({ startedAt: NOW - DAY });
    fresh.readRun();
    const failed = setup({});
    failed.readRun("failed");
    const covered = setup({});
    covered.readRun()?.();
    vi.advanceTimersByTime(DAY);
    for (const { requestReview } of [fresh, failed, covered]) {
      expect(requestReview).not.toHaveBeenCalled();
    }
    expect(covered.history().askedAt).toBeNull();
  });
});
