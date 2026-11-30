import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createKinFaceBeats } from "./kinFaceBeats.ts";

const START = Date.parse("2026-11-30T09:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
});

describe("createKinFaceBeats", () => {
  it("plays beats only while the face can move, and schedules nothing while it can't", () => {
    vi.useFakeTimers({ now: START });
    const played: Array<string> = [];
    const beats = createKinFaceBeats((beat) => {
      played.push(beat);
      return { cancel: () => {} };
    });

    beats.update({ moving: false, quietSince: START });
    expect(vi.getTimerCount()).toBe(0);

    beats.update({ moving: true, quietSince: START });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(10_000);
    expect(played.length).toBeGreaterThan(0);

    // Hidden, off screen or reduced motion: nothing re-arms, however long it stays paused.
    beats.update({ moving: false, quietSince: START });
    const before = played.length;
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(played).toHaveLength(before);

    beats.update({ moving: true, quietSince: START });
    expect(vi.getTimerCount()).toBe(1);
    beats.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a beat already playing the moment the face stops moving", () => {
    vi.useFakeTimers({ now: START });
    const cancelled: Array<string> = [];
    const beats = createKinFaceBeats((beat) => ({ cancel: () => cancelled.push(beat) }));
    beats.update({ moving: true, quietSince: START });
    vi.advanceTimersByTime(4_200);
    expect(cancelled).toEqual([]);
    beats.update({ moving: false, quietSince: START });
    expect(cancelled).toEqual(["blink"]);
    // A cancelled beat is not cancelled twice.
    beats.update({ moving: false, quietSince: START });
    expect(cancelled).toEqual(["blink"]);
  });
});
