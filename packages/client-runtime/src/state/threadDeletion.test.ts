import { describe, expect, it } from "vite-plus/test";

import {
  isConfirmedThreadDeletion,
  resolveThreadPlaceholder,
  resolveThreadSendFailure,
} from "./threadDeletion.ts";

const base = {
  status: "deleted" as const,
  hasLoadedThread: false,
  hasPendingOrHeldFirstMessage: false,
  hasPreparingWorktree: false,
  hasWorktreeSetup: false,
};

describe("isConfirmedThreadDeletion", () => {
  it("keeps a never-loaded launch open while its first message is pending", () => {
    expect(isConfirmedThreadDeletion({ ...base, hasPendingOrHeldFirstMessage: true })).toBe(false);
  });

  it("keeps a never-loaded launch open while worktree preparation is active", () => {
    expect(isConfirmedThreadDeletion({ ...base, hasPreparingWorktree: true })).toBe(false);
  });

  it("keeps a never-loaded launch open while setup state is present", () => {
    expect(isConfirmedThreadDeletion({ ...base, hasWorktreeSetup: true })).toBe(false);
  });

  it("confirms an already-loaded thread even when its first message stand-in remains", () => {
    expect(
      isConfirmedThreadDeletion({
        ...base,
        hasLoadedThread: true,
        hasPendingOrHeldFirstMessage: true,
        hasPreparingWorktree: true,
        hasWorktreeSetup: true,
      }),
    ).toBe(true);
  });

  it("does not classify a non-deleted detail as deleted", () => {
    expect(isConfirmedThreadDeletion({ ...base, status: "live" })).toBe(false);
  });
});

describe("resolveThreadPlaceholder", () => {
  it("uses the deletion placeholder ahead of a load error", () => {
    expect(
      resolveThreadPlaceholder({
        loadError: "The server could not be reached.",
        hasPendingEntry: false,
        threadDeleted: true,
        showEmptyPlaceholder: true,
      }),
    ).toBe("deleted");
  });

  it("keeps deletion ahead of a pending stand-in and its load error", () => {
    expect(
      resolveThreadPlaceholder({
        loadError: "The server could not be reached.",
        hasPendingEntry: true,
        threadDeleted: true,
        showEmptyPlaceholder: true,
      }),
    ).toBe("deleted");
  });

  it("does not replace a still-launching stand-in with a load-error placeholder", () => {
    expect(
      resolveThreadPlaceholder({
        loadError: "The server could not be reached.",
        hasPendingEntry: true,
        threadDeleted: false,
        showEmptyPlaceholder: false,
      }),
    ).toBe(null);
  });
});

describe("resolveThreadSendFailure", () => {
  it("reports deletion ahead of a thread load error", () => {
    expect(resolveThreadSendFailure({ ...base, hasThreadError: true })).toBe("deleted");
  });

  it("keeps a deleted status provisional during a first-message launch", () => {
    expect(
      resolveThreadSendFailure({
        ...base,
        hasPendingOrHeldFirstMessage: true,
        hasThreadError: false,
      }),
    ).toBe("loading");
  });

  it("keeps loading and load errors distinct", () => {
    expect(resolveThreadSendFailure({ ...base, status: "empty", hasThreadError: false })).toBe(
      "loading",
    );
    expect(resolveThreadSendFailure({ ...base, status: "empty", hasThreadError: true })).toBe(
      "load-error",
    );
  });
});
