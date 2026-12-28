import type { WorkEntryIconName } from "@t3tools/client-runtime/work-log/entry-icon";
import type { WorkLogPresentationEntry } from "@t3tools/client-runtime/work-log/presentation";

export type TracePattern =
  | "think"
  | "look"
  | "work"
  | "wait"
  | "command"
  | "group"
  | "stop"
  | "resume"
  | "done"
  | "fail"
  | "ask"
  | "goal"
  | "fork"
  | "merge"
  | "fresh"
  | "move"
  | "compact"
  | "link";

export function tracePattern(icon: WorkEntryIconName): TracePattern {
  switch (icon) {
    case "terminal":
    case "code":
      return "command";
    case "brain":
      return "think";
    case "search":
    case "eye":
    case "globe":
    case "browser":
    case "computer":
    case "device":
      return "look";
    case "bot":
    case "message-circle":
      return "wait";
    case "check":
      return "done";
    case "x":
      return "fail";
    case "circle-alert":
      return "stop";
    case "play":
      return "resume";
    default:
      return "work";
  }
}

export function traceGroupPattern(entries: ReadonlyArray<WorkLogPresentationEntry>): TracePattern {
  return entries.every((entry) => entry.itemType === "reasoning") ? "think" : "group";
}

export const TRACE_PULSE_MS = 1440;
/** How far behind the previous phase each lit cell runs. Nine phases make one cycle. */
export const TRACE_PULSE_STEP_MS = TRACE_PULSE_MS / 9;
const PULSE_EASING = [0.45, 0, 0.55, 1] as const;
const PULSE_STOPS: ReadonlyArray<readonly [offset: number, opacity: number]> = [
  [0, 0.18],
  [0.18, 1],
  [0.52, 0.34],
  [0.76, 0.18],
  [1, 0.18],
];

export const tracePulseKeyframes: Keyframe[] = PULSE_STOPS.map(([offset, opacity]) => ({
  offset,
  opacity,
  easing: `cubic-bezier(${PULSE_EASING.join(", ")})`,
}));

function cubicBezierAt(x: number): number {
  const [x1, y1, x2, y2] = PULSE_EASING;
  const curve = (t: number, a: number, b: number) =>
    3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2;
    if (curve(mid, x1, x2) < x) low = mid;
    else high = mid;
  }
  return curve((low + high) / 2, y1, y2);
}

/**
 * A pulsing cell's opacity at a document timeline time. Every pulse runs on that one clock, so
 * cells with the same phase match in every grid and a finished row can start from them.
 */
export function tracePulseLevel(phase: number, timeMs: number): number {
  const progress =
    ((((timeMs - phase * TRACE_PULSE_STEP_MS) % TRACE_PULSE_MS) + TRACE_PULSE_MS) %
      TRACE_PULSE_MS) /
    TRACE_PULSE_MS;
  const end = PULSE_STOPS.findIndex(([offset]) => offset > progress);
  const [fromOffset, from] = PULSE_STOPS[end - 1]!;
  const [toOffset, to] = PULSE_STOPS[end]!;
  return from + (to - from) * cubicBezierAt((progress - fromOffset) / (toOffset - fromOffset));
}

/** One pass of light over the grid: when each cell lights, in steps, reading order. */
interface LightScene {
  readonly steps: ReadonlyArray<number>;
  readonly stepMs: number;
}

const LIGHT_SCENES: ReadonlyArray<LightScene> = [
  // A slanted wave, and the same wave coming back.
  { steps: [0, 1, 2, 1, 2, 3, 2, 3, 4], stepMs: 240 },
  { steps: [4, 3, 2, 3, 2, 1, 2, 1, 0], stepMs: 240 },
  // A ring that opens from the center.
  { steps: [2, 1, 2, 1, 0, 1, 2, 1, 2], stepMs: 340 },
  // One light going around the edge and into the center.
  { steps: [0, 1, 2, 7, 8, 3, 6, 5, 4], stepMs: 190 },
];

const LIGHT_SAMPLE_MS = 50;
const LIGHT_RISE_MS = 260;
const LIGHT_FALL_MS = 950;
const LIGHT_LOW = 0.22;
const LIGHT_HIGH = 0.8;

/** The light a busy grid loops through: each cell's opacity at even steps, first to last. */
export function busyLight(): { durationMs: number; levels: number[][] } {
  const lit: number[][] = Array.from({ length: 9 }, () => []);
  let start = 0;
  for (const { steps, stepMs } of LIGHT_SCENES) {
    steps.forEach((step, cell) => lit[cell]!.push(start + step * stepMs));
    // A breath between scenes, short enough that the last light is still fading.
    start += (Math.max(...steps) + 1) * stepMs + 420;
  }
  const samples = Math.ceil(start / LIGHT_SAMPLE_MS);
  const durationMs = samples * LIGHT_SAMPLE_MS;
  const levels = lit.map((times) =>
    Array.from({ length: samples + 1 }, (_, sample) => {
      let level = 0;
      for (const time of times) {
        const age = (((sample * LIGHT_SAMPLE_MS - time) % durationMs) + durationMs) % durationMs;
        const glow =
          age > durationMs - LIGHT_RISE_MS
            ? 1 - (durationMs - age) / LIGHT_RISE_MS
            : Math.max(0, 1 - age / LIGHT_FALL_MS) ** 1.6;
        level = Math.max(level, glow);
      }
      return Number((LIGHT_LOW + (LIGHT_HIGH - LIGHT_LOW) * level).toFixed(3));
    }),
  );
  return { durationMs, levels };
}
