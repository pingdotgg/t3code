import type { KinFaceState } from "./kinFaces.ts";

/**
 * An agent's living face as data both clients play: a resting pose per state, and gestures that
 * move the body and the eyes with transforms only. A gesture plays once, then the face rests; the
 * next is picked from the state's set so a minute of watching doesn't repeat the same moment.
 */

/** What the face shows: its state, or asleep after a long quiet. */
export type KinFacePose = KinFaceState | "dozing";

/**
 * Gestures and resting poses move a face in fractions of this many boxes, the square a typical
 * pebble fills its box from, so a narrow pebble drawn larger doesn't jump higher than a wide one.
 */
const KIN_FACE_STAGE = 1.4;

/** One layer's transform. `x`/`y` are fractions of the face's size; `r` is degrees. */
export interface KinFaceTransform {
  readonly x?: number;
  readonly y?: number;
  readonly r?: number;
  readonly sx?: number;
  readonly sy?: number;
}

/** How a gesture eases into a key: `back` overshoots, for a landing that settles. */
export type KinFaceEase = "linear" | "in" | "out" | "inOut" | "back";

/** One moment of a gesture, `t` from 0 to 1. A layer left out is at rest at that moment. */
export interface KinFaceKey {
  readonly t: number;
  readonly body?: KinFaceTransform;
  readonly eyes?: KinFaceTransform;
  readonly ease?: KinFaceEase;
}

export interface KinFaceGesture {
  readonly ms: number;
  readonly keys: ReadonlyArray<KinFaceKey>;
}

const g = (ms: number, ...keys: ReadonlyArray<KinFaceKey>): KinFaceGesture => ({
  ms,
  keys: [{ t: 0 }, ...keys],
});

/**
 * Where each pose sits between gestures, layered under them: the tilt of a head that's thinking,
 * eyes down at the page, the slump that stays after a failure.
 */
export const KIN_FACE_REST: Record<
  KinFacePose,
  { readonly body: KinFaceTransform; readonly eyes: KinFaceTransform }
> = {
  idle: { body: {}, eyes: {} },
  dozing: { body: { y: 0.04, sx: 1.05, sy: 0.93 }, eyes: {} },
  thinking: { body: { r: -7 }, eyes: { x: 0.03, y: -0.04 } },
  reading: { body: { r: 4, y: 0.015 }, eyes: { y: 0.03 } },
  writing: { body: { r: -3, sx: 1.02, sy: 0.97 }, eyes: { y: 0.04 } },
  tool: { body: { sy: 0.98, sx: 1.01 }, eyes: {} },
  waiting: { body: { y: -0.02, sx: 0.97, sy: 1.04 }, eyes: { sx: 1.08, sy: 1.08 } },
  failed: { body: { y: 0.08, sx: 1.1, sy: 0.88, r: -7 }, eyes: { y: 0.03 } },
  done: { body: {}, eyes: {} },
  noticed: { body: { y: -0.03, sx: 0.96, sy: 1.06 }, eyes: { sx: 1.18, sy: 1.18 } },
};

export const KIN_FACE_GESTURES = {
  // Rest
  blink: g(
    170,
    { t: 0.4, eyes: { sy: 0.08 }, ease: "in" },
    { t: 0.6, eyes: { sy: 0.08 } },
    { t: 1, ease: "out" },
  ),
  doubleBlink: g(
    430,
    { t: 0.16, eyes: { sy: 0.08 }, ease: "in" },
    { t: 0.32, ease: "out" },
    { t: 0.5, eyes: { sy: 0.08 }, ease: "in" },
    { t: 0.62, eyes: { sy: 0.08 } },
    { t: 1, ease: "out" },
  ),
  glanceLeft: g(
    1500,
    { t: 0.12, eyes: { x: -0.09 }, ease: "out" },
    { t: 0.3, body: { r: -4, x: -0.01 }, eyes: { x: -0.09 } },
    { t: 0.78, body: { r: -4, x: -0.01 }, eyes: { x: -0.09 } },
    { t: 1, ease: "inOut" },
  ),
  glanceRight: g(
    1500,
    { t: 0.12, eyes: { x: 0.09 }, ease: "out" },
    { t: 0.3, body: { r: 4, x: 0.01 }, eyes: { x: 0.09 } },
    { t: 0.78, body: { r: 4, x: 0.01 }, eyes: { x: 0.09 } },
    { t: 1, ease: "inOut" },
  ),
  lookAround: g(
    2800,
    { t: 0.1, eyes: { x: -0.09 }, ease: "out" },
    { t: 0.22, body: { r: -5 }, eyes: { x: -0.09 } },
    { t: 0.42, body: { r: -5 }, eyes: { x: -0.09, sy: 0.08 } },
    { t: 0.5, body: { r: 0 }, eyes: { x: 0.09 }, ease: "out" },
    { t: 0.62, body: { r: 5 }, eyes: { x: 0.09 } },
    { t: 0.84, body: { r: 5 }, eyes: { x: 0.09 } },
    { t: 1, ease: "inOut" },
  ),
  lookUp: g(
    1400,
    { t: 0.2, body: { y: -0.02, sx: 0.97, sy: 1.04 }, eyes: { y: -0.08 }, ease: "out" },
    { t: 0.75, body: { y: -0.02, sx: 0.97, sy: 1.04 }, eyes: { y: -0.08, x: 0.03 } },
    { t: 1, ease: "inOut" },
  ),
  shiftWeight: g(
    1500,
    { t: 0.15, body: { sx: 1.05, sy: 0.95, y: 0.01 }, ease: "inOut" },
    { t: 0.45, body: { x: -0.05, r: -7 }, eyes: { x: -0.03 }, ease: "out" },
    { t: 0.62, body: { x: -0.04, r: -6 }, eyes: { x: -0.03 } },
    { t: 0.82, body: { x: 0.01, r: 2 }, ease: "inOut" },
    { t: 1, ease: "back" },
  ),
  perkUp: g(
    900,
    { t: 0.2, body: { sx: 1.1, sy: 0.88, y: 0.03 }, ease: "inOut" },
    { t: 0.48, body: { sx: 0.9, sy: 1.12, y: -0.07 }, eyes: { sx: 1.25, sy: 1.25 }, ease: "out" },
    { t: 0.72, body: { sx: 1.04, sy: 0.96 }, eyes: { sx: 1.1, sy: 1.1 }, ease: "in" },
    { t: 1, ease: "back" },
  ),
  sigh: g(
    2600,
    { t: 0.3, body: { y: -0.02, sx: 0.97, sy: 1.05 }, ease: "inOut" },
    {
      t: 0.62,
      body: { y: 0.035, sx: 1.07, sy: 0.92, r: 5 },
      eyes: { sy: 0.5, y: 0.02 },
      ease: "inOut",
    },
    { t: 0.8, body: { y: 0.03, sx: 1.06, sy: 0.93, r: 4 }, eyes: { sy: 0.5, y: 0.02 } },
    { t: 1, ease: "inOut" },
  ),
  bounce: g(
    750,
    { t: 0.18, body: { sx: 1.1, sy: 0.88, y: 0.03 }, ease: "inOut" },
    { t: 0.44, body: { sx: 0.93, sy: 1.06, y: -0.1 }, ease: "out" },
    { t: 0.68, body: { sx: 1.08, sy: 0.9, y: 0 }, ease: "in" },
    { t: 1, ease: "back" },
  ),
  // Dozing
  snooze: g(
    2600,
    { t: 0.42, body: { sx: 0.95, sy: 1.07, y: -0.03 }, ease: "inOut" },
    { t: 0.8, body: { sx: 1.04, sy: 0.97, y: 0.01 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
  deepBreath: g(
    3200,
    { t: 0.4, body: { sx: 0.93, sy: 1.1, y: -0.05, r: 2 }, ease: "inOut" },
    { t: 0.5, body: { sx: 0.93, sy: 1.1, y: -0.05, r: 2 }, eyes: { sy: 0.7 }, ease: "linear" },
    { t: 0.85, body: { sx: 1.06, sy: 0.95, y: 0.015 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
  stir: g(
    1700,
    { t: 0.2, body: { r: -5, x: -0.02 }, ease: "inOut" },
    { t: 0.45, body: { r: 4, x: 0.02, sy: 1.04 }, eyes: { sy: 1.5 }, ease: "inOut" },
    { t: 0.6, body: { r: 4, x: 0.02, sy: 1.04 }, eyes: { sy: 1 }, ease: "linear" },
    { t: 1, ease: "inOut" },
  ),
  nodOff: g(
    2800,
    { t: 0.62, body: { r: 9, y: 0.06, x: 0.02 }, ease: "in" },
    { t: 0.72, body: { r: -3, y: -0.03 }, eyes: { sy: 1.6 }, ease: "out" },
    { t: 0.85, body: { r: 1 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
  // Coming to: from asleep, or when the person writes
  startle: g(
    760,
    { t: 0.12, body: { sx: 1.12, sy: 0.84, y: 0.04 }, ease: "in" },
    { t: 0.36, body: { sx: 0.9, sy: 1.12, y: -0.07 }, eyes: { sx: 1.4, sy: 1.4 }, ease: "out" },
    { t: 0.6, body: { sx: 1.1, sy: 0.88, y: 0 }, eyes: { sx: 1.15, sy: 1.15 }, ease: "in" },
    { t: 0.8, body: { sx: 0.98, sy: 1.03 }, ease: "out" },
    { t: 1, ease: "back" },
  ),
  notice: g(
    680,
    { t: 0.18, body: { sx: 1.07, sy: 0.92, y: 0.02 }, ease: "inOut" },
    {
      t: 0.45,
      body: { sx: 0.92, sy: 1.1, y: -0.06, r: 4 },
      eyes: { sx: 1.3, sy: 1.3 },
      ease: "out",
    },
    { t: 1, ease: "back" },
  ),
  // Thinking
  ponder: g(
    1700,
    { t: 0.4, body: { r: -10, x: -0.02 }, eyes: { x: -0.05, y: -0.03 }, ease: "inOut" },
    { t: 0.7, body: { r: -9, x: -0.02 }, eyes: { x: -0.05, y: -0.03 } },
    { t: 1, ease: "inOut" },
  ),
  hmm: g(
    950,
    { t: 0.22, body: { y: 0.035, sy: 0.95, sx: 1.03 }, ease: "inOut" },
    { t: 0.45, ease: "inOut" },
    { t: 0.68, body: { y: 0.035, sy: 0.95, sx: 1.03 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
  lookUpLeft: g(
    1500,
    { t: 0.18, eyes: { x: -0.07, y: -0.06 }, ease: "out" },
    { t: 0.32, body: { r: -5 }, eyes: { x: -0.07, y: -0.06 } },
    { t: 0.82, body: { r: -5 }, eyes: { x: -0.07, y: -0.06 } },
    { t: 1, ease: "inOut" },
  ),
  lookUpRight: g(
    1500,
    { t: 0.18, eyes: { x: 0.07, y: -0.06 }, ease: "out" },
    { t: 0.32, body: { r: 5 }, eyes: { x: 0.07, y: -0.06 } },
    { t: 0.82, body: { r: 5 }, eyes: { x: 0.07, y: -0.06 } },
    { t: 1, ease: "inOut" },
  ),
  // Reading
  scanLine: g(
    1600,
    { t: 0.08, eyes: { x: -0.07 }, ease: "out" },
    { t: 0.78, eyes: { x: 0.07 }, ease: "linear" },
    { t: 0.88, body: { r: 3, y: 0.015 }, eyes: { x: -0.06 }, ease: "out" },
    { t: 1, ease: "inOut" },
  ),
  turnPage: g(
    1100,
    { t: 0.35, body: { r: -8, x: -0.03 }, eyes: { x: -0.07 }, ease: "out" },
    { t: 0.68, body: { r: 4, x: 0.01 }, eyes: { x: 0.05 }, ease: "inOut" },
    { t: 1, ease: "back" },
  ),
  leanIn: g(
    1400,
    { t: 0.3, body: { y: -0.03, sx: 0.96, sy: 1.06 }, eyes: { sy: 0.55, sx: 1.12 }, ease: "out" },
    { t: 0.76, body: { y: -0.03, sx: 0.96, sy: 1.06 }, eyes: { sy: 0.55, sx: 1.12 } },
    { t: 1, ease: "inOut" },
  ),
  // Writing
  scribble: g(
    1100,
    { t: 0.1, body: { r: -5, sx: 1.03, sy: 0.97 }, eyes: { x: -0.02 }, ease: "inOut" },
    { t: 0.22, body: { r: 5 }, eyes: { x: 0.02 }, ease: "inOut" },
    { t: 0.34, body: { r: -5, sx: 1.03, sy: 0.97 }, eyes: { x: -0.02 }, ease: "inOut" },
    { t: 0.46, body: { r: 5 }, eyes: { x: 0.02 }, ease: "inOut" },
    { t: 0.58, body: { r: -4, sx: 1.03, sy: 0.97 }, ease: "inOut" },
    { t: 0.7, body: { r: 3 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
  dot: g(
    620,
    { t: 0.3, body: { y: 0.05, sx: 1.08, sy: 0.9 }, ease: "in" },
    { t: 0.55, body: { y: -0.04, sx: 0.96, sy: 1.05 }, ease: "out" },
    { t: 1, ease: "back" },
  ),
  reread: g(
    1300,
    { t: 0.25, body: { r: -4 }, eyes: { x: -0.07 }, ease: "out" },
    { t: 0.6, body: { r: -4 }, eyes: { x: -0.07 } },
    { t: 1, ease: "inOut" },
  ),
  // Using a tool
  tinker: g(
    1200,
    { t: 0.15, body: { x: -0.045, r: -8, y: -0.05 }, eyes: { x: -0.05 }, ease: "out" },
    { t: 0.3, body: { sx: 1.06, sy: 0.93 }, ease: "in" },
    { t: 0.45, body: { x: 0.045, r: 8, y: -0.05 }, eyes: { x: 0.05 }, ease: "out" },
    { t: 0.6, body: { sx: 1.06, sy: 0.93 }, ease: "in" },
    { t: 1, ease: "back" },
  ),
  crank: g(
    1000,
    { t: 0.25, body: { r: -12, sx: 1.04, sy: 0.96 }, ease: "inOut" },
    { t: 0.5, body: { r: 12, sx: 1.04, sy: 0.96 }, ease: "inOut" },
    { t: 0.75, body: { r: -6 }, ease: "inOut" },
    { t: 1, ease: "back" },
  ),
  press: g(
    720,
    { t: 0.3, body: { y: 0.05, sx: 1.1, sy: 0.88 }, eyes: { sy: 0.4 }, ease: "in" },
    { t: 0.55, body: { y: -0.05, sx: 0.95, sy: 1.07 }, eyes: { sx: 1.15, sy: 1.15 }, ease: "out" },
    { t: 1, ease: "back" },
  ),
  checkResult: g(
    1400,
    { t: 0.18, body: { r: 5 }, eyes: { x: 0.08 }, ease: "out" },
    { t: 0.48, body: { r: 5 }, eyes: { x: 0.08 } },
    { t: 0.66, body: { r: -3 }, eyes: { x: -0.05 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
  // Waiting on a person
  lookAtYou: g(
    1700,
    { t: 0.3, body: { y: -0.04, sx: 0.95, sy: 1.07 }, eyes: { sx: 1.18, sy: 1.18 }, ease: "out" },
    { t: 0.55, body: { y: -0.04, sx: 0.95, sy: 1.07 }, eyes: { sx: 1.18, sy: 0.08 } },
    { t: 0.62, body: { y: -0.04, sx: 0.95, sy: 1.07 }, eyes: { sx: 1.18, sy: 1.18 } },
    { t: 0.82, body: { y: -0.04, sx: 0.95, sy: 1.07 }, eyes: { sx: 1.18, sy: 1.18 } },
    { t: 1, ease: "inOut" },
  ),
  tap: g(
    900,
    { t: 0.15, body: { y: 0.025, sy: 0.95 }, ease: "in" },
    { t: 0.3, ease: "out" },
    { t: 0.45, body: { y: 0.025, sy: 0.95 }, ease: "in" },
    { t: 0.6, ease: "out" },
    { t: 0.75, body: { y: 0.025, sy: 0.95 }, ease: "in" },
    { t: 1, ease: "out" },
  ),
  sway: g(
    2400,
    { t: 0.3, body: { r: -6 }, eyes: { x: -0.03 }, ease: "inOut" },
    { t: 0.7, body: { r: 6 }, eyes: { x: 0.03 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
  // Done: a real little celebration
  celebrate: g(
    1500,
    { t: 0.12, body: { sx: 1.16, sy: 0.82, y: 0.04 }, ease: "in" },
    {
      t: 0.36,
      body: { sx: 0.9, sy: 1.08, y: -0.09, r: -16 },
      eyes: { sx: 1.2, sy: 1.2 },
      ease: "out",
    },
    {
      t: 0.5,
      body: { sx: 0.97, sy: 1.04, y: -0.11, r: 16 },
      eyes: { sx: 1.2, sy: 1.2 },
      ease: "inOut",
    },
    { t: 0.64, body: { sx: 1.15, sy: 0.84, y: 0 }, ease: "in" },
    { t: 0.75, body: { sx: 0.95, sy: 1.07, y: -0.09 }, ease: "out" },
    { t: 0.86, body: { sx: 1.06, sy: 0.94, y: 0 }, ease: "in" },
    { t: 1, ease: "back" },
  ),
  wiggle: g(
    900,
    { t: 0.2, body: { r: -10, sx: 1.04, sy: 0.96 }, ease: "inOut" },
    { t: 0.45, body: { r: 10, sx: 1.04, sy: 0.96 }, ease: "inOut" },
    { t: 0.7, body: { r: -5 }, ease: "inOut" },
    { t: 1, ease: "back" },
  ),
  // Failed: a clear slump, layered over the slumped rest
  slump: g(
    1100,
    {
      t: 0.2,
      body: { y: -0.06, sx: 0.88, sy: 1.12, r: 7 },
      eyes: { sx: 1.2, sy: 1.2 },
      ease: "out",
    },
    { t: 0.62, body: { y: 0.03, sx: 1.06, sy: 0.92 }, ease: "in" },
    { t: 1, ease: "back" },
  ),
  headShake: g(
    1400,
    { t: 0.18, body: { r: -5 }, eyes: { x: -0.03 }, ease: "inOut" },
    { t: 0.38, body: { r: 5 }, eyes: { x: 0.03 }, ease: "inOut" },
    { t: 0.58, body: { r: -4 }, eyes: { x: -0.02 }, ease: "inOut" },
    { t: 0.78, body: { r: 2 }, ease: "inOut" },
    { t: 1, ease: "inOut" },
  ),
} satisfies Record<string, KinFaceGesture>;

export type KinFaceGestureName = keyof typeof KIN_FACE_GESTURES;

/** A pose's gestures, weighted, and the rest between them (ms). Done and noticed only enter. */
const REPERTOIRE: Record<
  KinFacePose,
  {
    readonly gestures: ReadonlyArray<readonly [KinFaceGestureName, number]>;
    readonly rest: readonly [number, number];
  }
> = {
  idle: {
    gestures: [
      ["blink", 5],
      ["doubleBlink", 2],
      ["glanceLeft", 2],
      ["glanceRight", 2],
      ["lookAround", 1],
      ["lookUp", 1],
      ["shiftWeight", 2],
      ["perkUp", 1],
      ["sigh", 1],
      ["bounce", 1],
    ],
    rest: [1100, 3600],
  },
  dozing: {
    gestures: [
      ["snooze", 4],
      ["deepBreath", 3],
      ["nodOff", 1],
      ["stir", 1],
    ],
    // A breath, a pause, a breath: asleep but never a still picture. Each animated second costs
    // the phone about 16 points of CPU, and an open chat spends most of its time dozing.
    rest: [1500, 3500],
  },
  thinking: {
    gestures: [
      ["ponder", 3],
      ["hmm", 2],
      ["lookUpLeft", 2],
      ["lookUpRight", 2],
      ["blink", 1],
    ],
    rest: [350, 1300],
  },
  reading: {
    gestures: [
      ["scanLine", 4],
      ["turnPage", 1],
      ["leanIn", 1],
      ["blink", 1],
    ],
    rest: [150, 800],
  },
  writing: {
    gestures: [
      ["scribble", 4],
      ["dot", 2],
      ["reread", 1],
      ["blink", 1],
    ],
    rest: [200, 850],
  },
  tool: {
    gestures: [
      ["tinker", 3],
      ["crank", 2],
      ["press", 2],
      ["checkResult", 2],
    ],
    rest: [200, 750],
  },
  waiting: {
    gestures: [
      ["lookAtYou", 3],
      ["tap", 2],
      ["sway", 2],
      ["glanceRight", 1],
      ["doubleBlink", 1],
    ],
    rest: [900, 2600],
  },
  failed: {
    gestures: [
      ["sigh", 2],
      ["headShake", 1],
      ["blink", 1],
    ],
    rest: [2400, 5000],
  },
  done: { gestures: [["wiggle", 1]], rest: [600, 900] },
  noticed: { gestures: [["blink", 1]], rest: [400, 600] },
};

/** A small, seeded, repeatable roll in [0, 1): the same face replays the same minute. */
function roll(seed: number, step: number, salt: number): number {
  let value = (seed ^ Math.imul(step + 1, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca6b)) >>> 0;
  value = Math.imul(value ^ (value >>> 15), 0x2c1b3c6d) >>> 0;
  value = Math.imul(value ^ (value >>> 12), 0x297a2d39) >>> 0;
  return ((value ^ (value >>> 15)) >>> 0) / 4_294_967_296;
}

/**
 * The `step`th gesture a face in `pose` plays, and the rest that follows it. Never the gesture it
 * just played, and the rests vary within the pose's range, so nothing beats like a metronome.
 */
export function kinFaceNextGesture(
  pose: KinFacePose,
  step: number,
  seed: number,
  previous: KinFaceGestureName | null,
): { readonly gesture: KinFaceGestureName; readonly restMs: number } {
  const { gestures, rest } = REPERTOIRE[pose];
  const open = gestures.length > 1 ? gestures.filter(([name]) => name !== previous) : gestures;
  const total = open.reduce((sum, [, weight]) => sum + weight, 0);
  let pick = roll(seed, step, 1) * total;
  let gesture = open[0]![0];
  for (const [name, weight] of open) {
    gesture = name;
    pick -= weight;
    if (pick < 0) break;
  }
  const [low, high] = rest;
  return { gesture, restMs: Math.round(low + roll(seed, step, 2) * (high - low)) };
}

const BUSY: ReadonlySet<KinFacePose> = new Set(["thinking", "reading", "writing", "tool"]);

/**
 * The gesture that marks a change of pose, if any: a celebration (also for a face that appears
 * done), a slump, a start from sleep, a perk when the person writes or when work begins.
 */
export function kinFaceEntryGesture(
  from: KinFacePose | null,
  to: KinFacePose,
): KinFaceGestureName | null {
  if (from === to) return null;
  if (to === "done") return "celebrate";
  if (from === null) return null;
  if (to === "failed") return "slump";
  if (from === "dozing" && to !== "dozing") return "startle";
  if (to === "noticed") return "notice";
  if (BUSY.has(to) && !BUSY.has(from)) return "perkUp";
  return null;
}

/** A stable number for a face's seed string, so two agents don't move in step. */
export function kinFaceSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index++) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * A blobatar drawn as two layers, so the eyes can glance and blink on their own transform: the
 * body without its eyes, and the eyes alone inside any pose groups that lift or turn the face.
 * The eyes are always the drawing's last fill group; anything else returns the whole as the body.
 */
export function kinFaceLayers(svg: string): {
  readonly body: string;
  readonly eyes: string | null;
} {
  const eyesStart = svg.lastIndexOf("<g fill=");
  const eyesEnd = svg.indexOf("</g>", eyesStart);
  const openEnd = svg.indexOf(">") + 1;
  if (eyesStart <= 0 || eyesEnd < 0 || openEnd <= 0) return { body: svg, eyes: null };
  const eyesGroup = svg.slice(eyesStart, eyesEnd + 4);
  if (eyesGroup.slice(1).includes("<g")) return { body: svg, eyes: null };
  const around: string[] = [];
  for (const tag of svg.slice(openEnd, eyesStart).matchAll(/<g\b[^>]*>|<\/g>/g)) {
    if (tag[0] === "</g>") around.pop();
    else around.push(tag[0]);
  }
  return {
    body: svg.slice(0, eyesStart) + svg.slice(eyesEnd + 4),
    eyes: `${svg.slice(0, openEnd)}${around.join("")}${eyesGroup}${"</g>".repeat(around.length)}</svg>`,
  };
}

/** Where a face sits in its box: drawn `drawn` wide at `left`/`top`, moving in steps of `unit`. */
export interface KinFaceFrame {
  readonly drawn: number;
  readonly left: number;
  readonly top: number;
  readonly unit: number;
}

/**
 * Draws a face so its visible body, not blobatar's square around it, is exactly as wide as its box
 * and centred in it. `svg` is the face's still drawing in blobatar's 100-unit square; a drawing it
 * can't read is drawn at the stage size.
 */
export function kinFaceFrame(svg: string, box: number): KinFaceFrame {
  const bounds = kinFaceBodyBounds(kinFaceLayers(svg).body);
  const unit = box * KIN_FACE_STAGE;
  if (bounds === null) return { drawn: unit, left: (box - unit) / 2, top: (box - unit) / 2, unit };
  const drawn = (box * 100) / (bounds.right - bounds.left);
  return {
    drawn,
    left: box / 2 - ((bounds.left + bounds.right) / 200) * drawn,
    top: box / 2 - ((bounds.top + bounds.bottom) / 200) * drawn,
    unit,
  };
}

/** The extent of a drawing's circles and absolute paths, or null when it has anything else. */
function kinFaceBodyBounds(svg: string) {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [, cx, cy, r] of svg.matchAll(
    /<circle cx="([\d.-]+)" cy="([\d.-]+)" r="([\d.-]+)"/g,
  )) {
    xs.push(Number(cx) - Number(r), Number(cx) + Number(r));
    ys.push(Number(cy) - Number(r), Number(cy) + Number(r));
  }
  for (const [, d = ""] of svg.matchAll(/<path d="([^"]*)"/g)) {
    let command = "";
    let pair: number[] = [];
    for (const [token] of d.matchAll(/[A-Za-z]|-?\d*\.?\d+(?:e-?\d+)?/g)) {
      if (/[A-Za-z]/.test(token)) {
        if (!"MLCQSTHVZ".includes(token)) return null;
        command = token;
        pair = [];
      } else if (command === "H") xs.push(Number(token));
      else if (command === "V") ys.push(Number(token));
      else {
        pair.push(Number(token));
        if (pair.length === 2) {
          xs.push(pair[0]!);
          ys.push(pair[1]!);
          pair = [];
        }
      }
    }
  }
  if (xs.length === 0 || ys.length === 0 || /<(?:rect|ellipse|polygon)\b/.test(svg)) return null;
  const right = Math.max(...xs);
  const left = Math.min(...xs);
  if (right - left < 10) return null;
  return { left, right, top: Math.min(...ys), bottom: Math.max(...ys) };
}
