import { describe, expect, it } from "vite-plus/test";

import {
  KIN_FACE_GESTURES,
  KIN_FACE_REST,
  kinFaceEntryGesture,
  kinFaceFrame,
  kinFaceLayers,
  kinFaceNextGesture,
  type KinFaceGestureName,
  type KinFacePose,
} from "./kinFaceMotion.ts";

const POSES: ReadonlyArray<KinFacePose> = [
  "idle",
  "dozing",
  "thinking",
  "reading",
  "writing",
  "tool",
  "waiting",
  "failed",
];

describe("kinFaceNextGesture", () => {
  it.each(POSES)(
    "varies %s: never the same gesture twice running, rests that don't tick",
    (pose) => {
      let previous: KinFaceGestureName | null = null;
      const gestures = new Set<string>();
      const rests = new Set<number>();
      for (let step = 0; step < 120; step++) {
        const next = kinFaceNextGesture(pose, step, 42, previous);
        expect(next.gesture).not.toBe(previous);
        expect(KIN_FACE_GESTURES[next.gesture]).toBeDefined();
        gestures.add(next.gesture);
        rests.add(next.restMs);
        previous = next.gesture;
      }
      expect(gestures.size).toBeGreaterThan(1);
      expect(rests.size).toBeGreaterThan(20);
    },
  );

  it("is repeatable for one face and different for two", () => {
    const run = (seed: number) =>
      Array.from({ length: 12 }, (_, step) => kinFaceNextGesture("idle", step, seed, null).gesture);
    expect(run(1)).toEqual(run(1));
    expect(run(1)).not.toEqual(run(2));
  });

  it("keeps working faces busier than resting ones, and a dozing face never still for long", () => {
    const meanRest = (pose: KinFacePose) =>
      Array.from(
        { length: 50 },
        (_, step) => kinFaceNextGesture(pose, step, 9, null).restMs,
      ).reduce((sum, rest) => sum + rest, 0) / 50;
    expect(meanRest("reading")).toBeLessThan(meanRest("idle"));
    const dozingRests = Array.from(
      { length: 50 },
      (_, step) => kinFaceNextGesture("dozing", step, 9, null).restMs,
    );
    expect(Math.max(...dozingRests)).toBeLessThanOrEqual(3500);
  });
});

describe("kinFaceEntryGesture", () => {
  it.each([
    [null, "idle", null],
    [null, "done", "celebrate"],
    [null, "failed", null],
    ["idle", "idle", null],
    ["writing", "done", "celebrate"],
    ["tool", "failed", "slump"],
    ["dozing", "noticed", "startle"],
    ["dozing", "thinking", "startle"],
    ["idle", "noticed", "notice"],
    ["idle", "thinking", "perkUp"],
    ["thinking", "reading", null],
    ["done", "idle", null],
  ] as const)("%j to %j enters with %j", (from, to, expected) => {
    expect(kinFaceEntryGesture(from, to)).toBe(expected);
  });
});

describe("kinFaceLayers", () => {
  const plain =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="96" height="96"><g fill="#0094b9"><path d="M1 1Z"/></g><g fill="#061116"><path d="M2 2Z"/><path d="M3 3Z"/></g></svg>';
  const lifted =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="96" height="96"><g transform="translate(0 -2.2)"><g fill="#baaa33"><circle cx="34" cy="51" r="23"/><path d="M1 1Z"/></g><g fill="#111006"><path d="M2 2Z"/><path d="M3 3Z"/></g></g></svg>';

  it("splits the eyes from the body", () => {
    const { body, eyes } = kinFaceLayers(plain);
    expect(body).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="96" height="96"><g fill="#0094b9"><path d="M1 1Z"/></g></svg>',
    );
    expect(eyes).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="96" height="96"><g fill="#061116"><path d="M2 2Z"/><path d="M3 3Z"/></g></svg>',
    );
  });

  it("keeps the eyes inside the pose's lift, and the body's circles with the body", () => {
    const { body, eyes } = kinFaceLayers(lifted);
    expect(body).toContain("<circle");
    expect(body).not.toContain("#111006");
    expect(eyes).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="96" height="96"><g transform="translate(0 -2.2)"><g fill="#111006"><path d="M2 2Z"/><path d="M3 3Z"/></g></g></svg>',
    );
  });

  it("draws an unexpected drawing whole rather than guessing", () => {
    expect(kinFaceLayers("<svg></svg>")).toEqual({ body: "<svg></svg>", eyes: null });
  });
});

describe("kinFaceFrame", () => {
  const svg = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g fill="#abc">${body}</g><g fill="#000"><path d="M45 50L46 52Z"/></g></svg>`;

  it("draws the body, not its square, as wide as the box and centres it", () => {
    // Body from x 20 to 70 (half the square), y 30 to 80: centred at (45, 55).
    const frame = kinFaceFrame(svg(`<path d="M20 55C20 30 70 30 70 55C70 80 20 80 20 55Z"/>`), 44);
    expect(frame.drawn).toBeCloseTo(88);
    expect(frame.left + 0.2 * frame.drawn).toBeCloseTo(0);
    expect(frame.left + 0.7 * frame.drawn).toBeCloseTo(44);
    expect(frame.top + 0.55 * frame.drawn).toBeCloseTo(22);
  });

  it("reads circles and H/V runs, ignores the eyes, and moves every face by the same steps", () => {
    const wide = kinFaceFrame(
      svg(
        `<circle cx="30" cy="50" r="20"/><circle cx="70" cy="50" r="20"/><path d="M30 30H70V70H30Z"/>`,
      ),
      44,
    );
    expect(wide.drawn).toBeCloseTo(55);
    const narrow = kinFaceFrame(svg(`<path d="M30 30H60V70H30Z"/>`), 44);
    expect(narrow.unit).toBe(wide.unit);
  });

  it("falls back to the stage size for a drawing it can't read", () => {
    const frame = kinFaceFrame(svg(`<path d="m20 20l40 0z"/>`), 40);
    expect(frame.drawn).toBeCloseTo(56);
    expect(frame.left).toBeCloseTo(-8);
  });
});

describe("gestures in a header", () => {
  // A face is as wide as the bar's back button, so above it is only the status bar. Its top rises
  // by the lift plus half its height's stretch (pivot at its centre; a body is up to half a stage tall).
  const lift = (t: { y?: number; sy?: number } | undefined) =>
    -(t?.y ?? 0) + ((t?.sy ?? 1) - 1) * 0.5;

  it("never lifts a face's top more than a fifth of its stage", () => {
    const over = Object.entries(KIN_FACE_GESTURES).flatMap(([name, gesture]) =>
      gesture.keys.flatMap((key) =>
        Object.values(KIN_FACE_REST).map((rest) => {
          const top = lift(key.body) + lift(rest.body);
          return top > 0.2 ? `${name}@${key.t}: ${top.toFixed(3)}` : null;
        }),
      ),
    );
    expect(over.filter(Boolean)).toEqual([]);
  });
});
