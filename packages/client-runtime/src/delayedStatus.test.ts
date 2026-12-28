import { describe, expect, it } from "vite-plus/test";
import {
  delayedStatusDeadline,
  shownDelayedStatus,
  stepDelayedStatus,
  type DelayedStatusState,
} from "./delayedStatus.ts";

function step(
  state: DelayedStatusState<string> | null,
  value: string | null,
  now: number,
  key = "thread-1",
) {
  const deadline = state === null ? null : delayedStatusDeadline(state);
  return stepDelayedStatus(
    state,
    { key, value, deadlinePassed: deadline !== null && now >= deadline },
    () => now,
  );
}

describe("stepDelayedStatus", () => {
  it("shows a status only after it stays set for the show delay", () => {
    const pending = step(null, "syncing", 0);
    expect(delayedStatusDeadline(pending)).toBe(400);
    expect(step(pending, "syncing", 399)).toBe(pending);
    const shown = step(pending, "syncing", 400);
    expect(shownDelayedStatus(shown, "thread-1")).toBe("syncing");
    const slow = stepDelayedStatus(
      null,
      { key: "thread-1", value: "failed", deadlinePassed: false, showDelayMs: 5_000 },
      () => 0,
    );
    expect(delayedStatusDeadline(slow)).toBe(5_000);
    expect(shownDelayedStatus(step(slow, "failed", 4_999), "thread-1")).toBeNull();
    expect(shownDelayedStatus(step(slow, "failed", 5_000), "thread-1")).toBe("failed");
    expect(step(slow, null, 200).phase).toBe("idle");
  });

  it("holds a shown status for the minimum visible time after it clears", () => {
    const shown = step(step(null, "syncing", 0), "syncing", 400);
    expect(delayedStatusDeadline(shown)).toBe(800);
    expect(step(shown, null, 500)).toBe(shown);
    expect(step(shown, null, 800).phase).toBe("idle");
  });

  it("clears immediately when minVisibleMs is 0 while keeping the show delay", () => {
    const pending = stepDelayedStatus<string>(
      null,
      {
        key: "thread-1",
        value: "syncing",
        deadlinePassed: false,
        showDelayMs: 400,
        minVisibleMs: 0,
      },
      () => 0,
    );
    expect(delayedStatusDeadline(pending)).toBe(400);
    const shown = stepDelayedStatus(
      pending,
      {
        key: "thread-1",
        value: "syncing",
        deadlinePassed: true,
        showDelayMs: 400,
        minVisibleMs: 0,
      },
      () => 400,
    );
    expect(shownDelayedStatus(shown, "thread-1")).toBe("syncing");
    const cleared = stepDelayedStatus(
      shown,
      { key: "thread-1", value: null, deadlinePassed: false, showDelayMs: 400, minVisibleMs: 0 },
      () => 400,
    );
    expect(cleared.phase).toBe("idle");
    expect(shownDelayedStatus(cleared, "thread-1")).toBeNull();
  });
});
