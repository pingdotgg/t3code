import type { WrappedReport } from "@t3tools/shared/wrappedReport";

import { clamp } from "@t3tools/client-runtime/state/wrapped-stage";

const TURN = Math.PI * 2;
/** The hole in the middle, as a part of the radius. The words in it need the same room always. */
const HOLE = 0.34;
/** The last part of a lap, in which the rings make room for the next one. */
const MAKES_ROOM = 0.3;

/** The day everyone has, and the hours past it. */
const DAY = "#2B0A1E";
const EXTRA = "#E3006F";

/** One thread's part of one lap, both ends in laps since the start. */
interface Part {
  readonly thread: number;
  readonly lap: number;
  readonly from: number;
  readonly to: number;
}

/** Lays the threads end to end around a clock that fits 24 hours in a lap. */
export function layLaps({ threads }: NonNullable<WrappedReport["workday"]>): ReadonlyArray<Part> {
  const parts: Part[] = [];
  let at = 0;
  for (const [thread, { hours }] of threads.entries()) {
    const end = at + hours / 24;
    while (at < end) {
      const lap = Math.floor(at + 1e-9);
      const to = Math.min(end, lap + 1);
      parts.push({ thread, lap, from: at, to });
      at = to;
    }
  }
  return parts;
}

/** The rings in view while the clock is at `at` laps out of `total`. */
function ringsAt(at: number, total: number): number {
  const whole = Math.floor(at);
  if (whole + 1 >= total) return Math.ceil(total);
  const t = clamp(0, (at - whole - 1 + MAKES_ROOM) / MAKES_ROOM, 1);
  return whole + 1 + t * t * (3 - 2 * t);
}

/** Paints the clock at `at` laps on a square of twice `radius`. A pointed thread stands out. */
export function paintLaps(
  context: CanvasRenderingContext2D,
  parts: ReadonlyArray<Part>,
  radius: number,
  ratio: number,
  at: number,
  pointed: number | null,
) {
  const total = parts.at(-1)?.to ?? 0;
  const hole = radius * HOLE;
  const ring = (radius - hole) / ringsAt(at, total);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, radius * 2, radius * 2);
  context.lineWidth = Math.max(1, ring - Math.min(4, ring * 0.12));
  for (const { thread, lap, from, to } of parts) {
    if (from >= at) break;
    const middle = hole + (lap + 0.5) * ring;
    const start = (from - lap) * TURN - TURN / 4;
    // Graphics cards on Macs also paint an arc thinner than a pixel across from where it belongs.
    const end = Math.max((Math.min(to, at) - lap) * TURN - TURN / 4, start + 1 / middle);
    // A hair between threads, unless one is hardly wider than the hair.
    const gap = (end - start) * middle > 4 ? 1.2 / middle : 0;
    context.globalAlpha = pointed === null || pointed === thread ? 1 : 0.2;
    context.strokeStyle = lap === 0 ? DAY : EXTRA;
    context.beginPath();
    context.arc(radius, radius, middle, start, end - gap);
    context.stroke();
  }
  context.globalAlpha = 1;
}

/** The part under a point of the finished clock. */
export function partAt(parts: ReadonlyArray<Part>, radius: number, x: number, y: number) {
  const total = parts.at(-1)?.to ?? 0;
  const hole = radius * HOLE;
  const far = Math.hypot(x - radius, y - radius);
  const lap = Math.floor((far - hole) / ((radius - hole) / Math.ceil(total)));
  if (lap < 0) return null;
  const turn = (Math.atan2(y - radius, x - radius) / TURN + 1.25) % 1;
  return parts.find(({ from, to }) => from <= lap + turn && lap + turn < to) ?? null;
}

/** Where a part's own middle is, for its label. */
export function middleOf({ lap, from, to }: Part, total: number, radius: number) {
  const hole = radius * HOLE;
  const far = hole + (lap + 1) * ((radius - hole) / Math.ceil(total));
  const angle = ((from + to) / 2 - lap) * TURN - TURN / 4;
  return { x: radius + Math.cos(angle) * far, y: radius + Math.sin(angle) * far };
}
