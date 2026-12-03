import { describe, expect, it } from "vite-plus/test";

import {
  clampStepIndex,
  hasCompletedBasicTurn,
  INITIAL_TOUR_PROGRESS,
  LAST_TOUR_STEP_INDEX,
  parseTourProgress,
  readTourProgress,
  reduceTourProgress,
  removeTourProgress,
  shouldShowTour,
  TOUR_STEPS,
  TOUR_STORAGE_KEY,
  writeTourProgress,
  type TourProgress,
  type TourStorage,
} from "./guidedTour.logic";

function memoryStorage(raw: string | null = null): TourStorage & {
  readonly value: () => string | null;
} {
  const store = new Map<string, string>();
  if (raw !== null) store.set(TOUR_STORAGE_KEY, raw);
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    value: () => store.get(TOUR_STORAGE_KEY) ?? null,
  };
}

function advanceFrom(progress: TourProgress, count: number): TourProgress {
  let current = progress;
  for (let index = 0; index < count; index += 1) {
    current = reduceTourProgress(current, { type: "advance" });
  }
  return current;
}

describe("guided tour progression", () => {
  it("teaches all six concepts across six steps", () => {
    expect(TOUR_STEPS).toHaveLength(6);
    expect(new Set(TOUR_STEPS.flatMap((step) => step.concepts))).toEqual(
      new Set(["provider", "environment", "project", "thread", "turn", "workspace"]),
    );
  });

  it("completes only after the final step", () => {
    const beforeLast = advanceFrom(INITIAL_TOUR_PROGRESS, LAST_TOUR_STEP_INDEX);
    expect(beforeLast).toEqual({ status: "active", stepIndex: LAST_TOUR_STEP_INDEX });
    expect(reduceTourProgress(beforeLast, { type: "advance" }).status).toBe("completed");
  });

  it("back clamps at the first step and reopens a finished tour", () => {
    const completed = reduceTourProgress(INITIAL_TOUR_PROGRESS, { type: "complete" });
    expect(reduceTourProgress(completed, { type: "back" })).toEqual({
      status: "active",
      stepIndex: LAST_TOUR_STEP_INDEX - 1,
    });
    expect(reduceTourProgress(INITIAL_TOUR_PROGRESS, { type: "back" })).toEqual(
      INITIAL_TOUR_PROGRESS,
    );
  });

  it("keeps a dismissed tour dismissed until explicitly reset", () => {
    const dismissed = reduceTourProgress(INITIAL_TOUR_PROGRESS, { type: "dismiss" });
    for (const type of ["advance", "back", "complete"] as const) {
      expect(reduceTourProgress(dismissed, { type })).toBe(dismissed);
    }
    expect(reduceTourProgress(dismissed, { type: "reset" })).toEqual(INITIAL_TOUR_PROGRESS);
    expect(
      shouldShowTour({ isFirstThread: true, progress: reduceTourProgress(dismissed, { type: "back" }) }),
    ).toBe(false);
  });

  it("shows only on a first thread while active", () => {
    expect(shouldShowTour({ isFirstThread: true, progress: INITIAL_TOUR_PROGRESS })).toBe(true);
    expect(shouldShowTour({ isFirstThread: false, progress: INITIAL_TOUR_PROGRESS })).toBe(false);
    expect(
      shouldShowTour({
        isFirstThread: true,
        progress: reduceTourProgress(INITIAL_TOUR_PROGRESS, { type: "complete" }),
      }),
    ).toBe(false);
  });
});

describe("guided tour persistence", () => {
  it("clamps out-of-range and non-finite step indexes", () => {
    expect(clampStepIndex(-4)).toBe(0);
    expect(clampStepIndex(99)).toBe(LAST_TOUR_STEP_INDEX);
    expect(clampStepIndex(Number.NaN)).toBe(0);
    expect(parseTourProgress('{"version":1,"status":"active","stepIndex":99}')).toEqual({
      status: "active",
      stepIndex: LAST_TOUR_STEP_INDEX,
    });
  });

  it("ignores corrupt and unknown-version payloads", () => {
    expect(parseTourProgress("not json")).toBeNull();
    expect(parseTourProgress('{"version":2,"status":"active","stepIndex":0}')).toBeNull();
    expect(parseTourProgress('{"version":1,"status":"paused","stepIndex":0}')).toBeNull();
    expect(readTourProgress(undefined)).toBeNull();
  });

  it("restores progress across a simulated reload", () => {
    const storage = memoryStorage();
    writeTourProgress(storage, { status: "active", stepIndex: 3 });
    expect(readTourProgress(memoryStorage(storage.value()))).toEqual({
      status: "active",
      stepIndex: 3,
    });
  });

  it("persists dismissal and completion, and reset clears the stored state", () => {
    const storage = memoryStorage();
    writeTourProgress(storage, { status: "dismissed", stepIndex: 2 });
    expect(JSON.parse(storage.value()!)).toMatchObject({ status: "dismissed", stepIndex: 2 });
    writeTourProgress(storage, { status: "completed", stepIndex: LAST_TOUR_STEP_INDEX });
    expect(readTourProgress(storage)?.status).toBe("completed");
    removeTourProgress(storage);
    expect(storage.value()).toBeNull();
  });

  it("keeps storage failures from interrupting UI transitions", () => {
    const storage: TourStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => writeTourProgress(storage, INITIAL_TOUR_PROGRESS)).not.toThrow();
    expect(() => removeTourProgress(storage)).not.toThrow();
    expect(readTourProgress(storage)).toBeNull();
  });
});

describe("basic turn gate", () => {
  it("unlocks delegation only after a completed run ending in an assistant reply", () => {
    expect(
      hasCompletedBasicTurn({
        latestRunCompletedAt: "2026-12-03T00:00:00.000Z",
        latestVisibleMessageRole: "assistant",
      }),
    ).toBe(true);
    for (const latestRunCompletedAt of [null, "2026-12-03T00:00:00.000Z"]) {
      for (const latestVisibleMessageRole of ["user", "system", null] as const) {
        expect(hasCompletedBasicTurn({ latestRunCompletedAt, latestVisibleMessageRole })).toBe(
          false,
        );
      }
    }
  });
});
