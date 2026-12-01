import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createKinFaceDoze, createKinFaceMotion } from "./kinFaceBeats.ts";
import { KIN_FACE_DOZE_AFTER_MS } from "./kinFaces.ts";

const START = Date.parse("2026-11-30T09:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
});

describe("createKinFaceMotion", () => {
  it("gestures only while the face can move, and schedules nothing while it can't", () => {
    vi.useFakeTimers({ now: START });
    const played: Array<string> = [];
    const motion = createKinFaceMotion(7, (gesture) => {
      played.push(gesture);
      return { cancel: () => {} };
    });

    motion.update({ moving: false, pose: "idle" });
    expect(vi.getTimerCount()).toBe(0);

    motion.update({ moving: true, pose: "idle" });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(played.length).toBeGreaterThan(3);
    expect(vi.getTimerCount()).toBe(1);

    // Hidden, off screen or reduced motion: nothing re-arms, however long it stays paused.
    motion.update({ moving: false, pose: "idle" });
    const before = played.length;
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(played).toHaveLength(before);

    motion.update({ moving: true, pose: "idle" });
    expect(vi.getTimerCount()).toBe(1);
    motion.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("marks a change of pose at once while moving, and never replays one it missed while paused", () => {
    vi.useFakeTimers({ now: START });
    const played: Array<string> = [];
    const motion = createKinFaceMotion(7, (gesture) => {
      played.push(gesture);
      return { cancel: () => {} };
    });
    motion.update({ moving: true, pose: "thinking" });
    motion.update({ moving: true, pose: "done" });
    expect(played.at(-1)).toBe("celebrate");

    motion.update({ moving: false, pose: "done" });
    motion.update({ moving: false, pose: "failed" });
    played.length = 0;
    motion.update({ moving: true, pose: "failed" });
    expect(played).toEqual([]);
    motion.dispose();
  });

  it("celebrates when it first appears done, as the face left where a working line stood", () => {
    vi.useFakeTimers({ now: START });
    const played: Array<string> = [];
    const motion = createKinFaceMotion(7, (gesture) => {
      played.push(gesture);
      return { cancel: () => {} };
    });
    motion.update({ moving: true, pose: "done" });
    expect(played).toEqual(["celebrate"]);
    motion.dispose();
  });

  it("cancels a gesture already playing the moment the face stops moving", () => {
    vi.useFakeTimers({ now: START });
    const cancelled: Array<string> = [];
    const motion = createKinFaceMotion(7, (gesture) => ({
      cancel: () => cancelled.push(gesture),
    }));
    motion.update({ moving: true, pose: "reading" });
    motion.update({ moving: true, pose: "failed" });
    expect(cancelled).toEqual([]);
    motion.update({ moving: false, pose: "failed" });
    expect(cancelled).toEqual(["slump"]);
    motion.update({ moving: false, pose: "failed" });
    expect(cancelled).toEqual(["slump"]);
  });
});

describe("createKinFaceDoze", () => {
  it("arms nothing while the face is paused, and dozes from how long it has been quiet", () => {
    vi.useFakeTimers({ now: START });
    let dozed = 0;
    const doze = createKinFaceDoze(() => dozed++);

    // Hidden, off screen or reduced motion: no doze timer however long the quiet runs.
    doze.update({ resting: true, moving: false, quietSince: START });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(KIN_FACE_DOZE_AFTER_MS + 60_000);
    expect(dozed).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    // Asked again while still paused, it reads the quiet as it stands: dozing, with no timer.
    doze.update({ resting: true, moving: false, quietSince: START });
    expect(dozed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Resuming after the quiet has run out dozes at once; a busy face arms nothing.
    doze.update({ resting: true, moving: true, quietSince: START });
    vi.advanceTimersByTime(0);
    expect(dozed).toBe(2);
    doze.update({ resting: false, moving: true, quietSince: START });
    expect(vi.getTimerCount()).toBe(0);

    // Moving and freshly quiet: one timer, to the doze moment.
    const fresh = START + KIN_FACE_DOZE_AFTER_MS + 60_000;
    doze.update({ resting: true, moving: true, quietSince: fresh });
    expect(vi.getTimerCount()).toBe(1);
    doze.update({ resting: true, moving: false, quietSince: fresh });
    expect(vi.getTimerCount()).toBe(0);
    doze.update({ resting: true, moving: true, quietSince: fresh });
    doze.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(dozed).toBe(2);
  });
});
