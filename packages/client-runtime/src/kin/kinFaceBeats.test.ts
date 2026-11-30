import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createKinFaceBeats, createKinFaceDoze } from "./kinFaceBeats.ts";
import { KIN_FACE_DOZE_AFTER_MS } from "./kinFaces.ts";

const START = Date.parse("2026-11-30T09:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
});

describe("createKinFaceBeats", () => {
  it("plays beats only while the face can move, and schedules nothing while it can't", () => {
    vi.useFakeTimers({ now: START });
    const played: Array<string> = [];
    const beats = createKinFaceBeats("web", (beat) => {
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
    const beats = createKinFaceBeats("web", (beat) => ({ cancel: () => cancelled.push(beat) }));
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
