import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import * as DateTime from "effect/DateTime";

import { clamp, type Vp } from "./wrappedStage.ts";

const DAY_MS = 86_400_000;
const RISE_START = 160;
const RISE_WAVE = 560;
const RISE_TIME = 420;
export const RECORD_AT = RISE_START + RISE_WAVE + 60;
const RECORD_TIME = 560;
export const CITY_DONE = RECORD_AT + RECORD_TIME;

/** A short history still stands on a whole block of days. */
const FEWEST_WEEKS = 16;
/** The street around a building, as a part of its lot. */
const STREET = 0.09;
/** How far each row behind the front one moves right, in lots. */
const SHEAR = 0.2;

/** The three visible sides of a building: roof, front and end. */
const STONE = ["#F8F4FF", "#BBA6F5", "#8A6CE0"] as const;
const LIME = ["#F1FFA6", "#DDFB4B", "#A3BF2B"] as const;
const POINTED = ["#FFC4A6", "#FF8552", "#CF4E22"] as const;
const GROUND = "#4B28BE";

type Point = readonly [x: number, y: number];

interface Tower {
  readonly day: string;
  readonly prompts: number;
  readonly lit: boolean;
  /** Stands in front of the record, which shows through it. */
  readonly covers: boolean;
  readonly delay: number;
  readonly time: number;
  readonly height: number;
  /** Its lot: front left, front right, back right and back left. */
  readonly lot: readonly [Point, Point, Point, Point];
}

export interface City {
  readonly w: number;
  readonly h: number;
  readonly ratio: number;
  /** Back to front. */
  readonly towers: ReadonlyArray<Tower>;
  readonly record: Tower;
  /** Where the record's label stands: on its roof, or on a spire past a day nearly as big. */
  readonly peak: number;
  readonly ground: Path2D;
}

/** Places everything once for a screen, so a frame only has to paint. */
export function layCity(
  { daily, title }: WrappedReport,
  { w, h, m, portrait }: Vp,
  /** The corner the sentence takes. Nothing may grow into it. */
  text: { readonly right: number; readonly bottom: number },
  floor: number,
): City | null {
  const first = daily[0];
  if (!first) return null;
  const ratio = Math.min(3, window.devicePixelRatio || 1);
  const dayOf = (day: string) => Math.round(Date.parse(day) / DAY_MS);
  const start = dayOf(first.day);
  const best = daily.reduce((top, day) => (day.prompts > top.prompts ? day : top));
  // Weeks end on the record's weekday. That puts it in the front row with nothing before it.
  const offset = 6 - ((dayOf(best.day) - start) % 7);
  const used = Math.floor((dayOf(daily.at(-1)!.day) - start + offset) / 7) + 1;
  const weeks = Math.max(FEWEST_WEEKS, used);
  const days = daily.map(({ day, prompts }) => {
    const at = dayOf(day) - start + offset;
    // A short history stands at the right end, where the year stops.
    return { day, prompts, x: Math.floor(at / 7) + weeks - used, y: at % 7 };
  });
  const record = days.find(({ day }) => day === best.day)!;

  // A wide screen looks straight at the weeks, so the front row is level and ends on both margins.
  // A phone looks along them, or 26 weeks would be a few pixels each.
  const turn = 0.98;
  const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
  const across = weeks * cos + 7 * sin;
  const size = portrait
    ? (w * 0.94) / across
    : Math.min((w - m * 2) / (weeks - STREET * 2 + (7 - STREET * 2) * SHEAR), h * 0.075);
  const view = (rise: number) => {
    const [weekX, weekY] = portrait ? [cos * size, sin * 0.5 * size] : [size, 0];
    const [dayX, dayY] = portrait ? [-sin * size, cos * 0.5 * size] : [-SHEAR * size, rise * size];
    const left = portrait
      ? (w - across * size) / 2 - 7 * dayX
      : w - m - (weeks - STREET) * weekX - STREET * dayX;
    const top = floor - weeks * weekY - (7 - (portrait ? 0 : STREET)) * dayY;
    // Whole pixels keep the straight walls sharp.
    const snap = (value: number) => (portrait ? value : Math.round(value * ratio) / ratio);
    return {
      weekY,
      dayY,
      place: (x: number, y: number): Point => [
        snap(left + x * weekX + y * dayX),
        snap(top + x * weekY + y * dayY),
      ],
    };
  };

  const steep = view(0.3);
  const ceiling = h * (portrait ? 0.13 : 0.15);
  const ordered = daily.map(({ prompts }) => prompts).sort((a, b) => a - b);
  const scale = Math.min(
    (h * 0.6) / best.prompts,
    // Days that are all alike would make one tall wall.
    (size * 2.2) / ordered[Math.floor(ordered.length / 2)]!,
    ...days.map(({ x, y, prompts }) => {
      const [left, base] = steep.place(x, y);
      return (base - (left < text.right ? text.bottom : ceiling)) / prompts;
    }),
  );
  // Rows further back start higher up. Lower steps keep a lesser day from passing the record, but
  // the roofs need some.
  const { weekY, dayY, place } = view(
    Math.min(
      0.3,
      ...days
        .filter(({ y }) => y < 6)
        .map(({ y, prompts }) =>
          Math.max(0.2, ((best.prompts - prompts) * scale * 0.8) / ((6 - y) * size)),
        ),
    ),
  );
  const lotOf = (x: number, y: number) =>
    [
      place(x + STREET, y + 1 - STREET),
      place(x + 1 - STREET, y + 1 - STREET),
      place(x + 1 - STREET, y + STREET),
      place(x + STREET, y + STREET),
    ] as const;

  const depth = ({ x, y }: { readonly x: number; readonly y: number }) => x * weekY + y * dayY;
  const recordLot = lotOf(record.x, record.y);
  const towers = [...days]
    .sort((a, b) => depth(a) - depth(b) || a.x - b.x)
    .map(({ day, prompts, x, y }): Tower => {
      const isRecord = day === best.day;
      const lot = lotOf(x, y);
      const height = Math.round(Math.max(2, prompts * scale) * ratio) / ratio;
      const weekday = DateTime.getPartUtc(DateTime.makeUnsafe(day), "weekDay");
      return {
        day,
        prompts,
        lit: title === "weekendWarrior" ? weekday === 0 || weekday === 6 : isRecord,
        covers:
          depth({ x, y }) > depth(record) &&
          Math.abs(lot[0][0] - recordLot[0][0]) < size * 1.25 &&
          lot[3][1] - height < recordLot[3][1],
        delay: isRecord ? RECORD_AT : RISE_START + (x / weeks) * RISE_WAVE + y * 14,
        time: isRecord ? RECORD_TIME : RISE_TIME,
        height,
        lot,
      };
    });

  const ground = new Path2D();
  for (let x = 0; x < weeks; x += 1) {
    for (let y = 0; y < 7; y += 1) {
      const [a, b, c, e] = lotOf(x, y);
      ground.moveTo(a[0], a[1]);
      ground.lineTo(b[0], b[1]);
      ground.lineTo(c[0], c[1]);
      ground.lineTo(e[0], e[1]);
      ground.closePath();
    }
  }
  const topOf = (tower: Tower) => tower.lot[3][1] - tower.height;
  const recordTower = towers.find(({ day }) => day === best.day)!;
  const around = towers.filter(({ lot }) => Math.abs(lot[0][0] - recordLot[0][0]) < size * 3.5);
  const peak = Math.min(...around.map(topOf));
  return { w, h, ratio, towers, record: recordTower, peak, ground };
}

export function paintCity(
  context: CanvasRenderingContext2D,
  { w, h, ratio, towers, record, peak, ground }: City,
  elapsed: number,
  pointed: Tower | null,
) {
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, w, h);
  context.globalAlpha = clamp(0, elapsed / 260, 1);
  context.fillStyle = GROUND;
  context.fill(ground);
  context.globalAlpha = 1;
  const seen = 1 - 0.86 * clamp(0, (elapsed - RECORD_AT) / 400, 1);
  for (const tower of towers) {
    if (elapsed <= tower.delay) continue;
    const left = 1 - clamp(0, (elapsed - tower.delay) / tower.time, 1);
    const z = tower.height * (1 - left * left * left * left);
    const [a, b, c, e] = tower.lot;
    const colors = tower === pointed ? POINTED : tower.lit ? LIME : STONE;
    if (tower.covers && tower !== pointed) context.globalAlpha = seen;
    context.fillStyle = colors[1];
    context.beginPath();
    context.moveTo(a[0], a[1]);
    context.lineTo(b[0], b[1]);
    context.lineTo(b[0], b[1] - z);
    context.lineTo(a[0], a[1] - z);
    context.fill();
    context.fillStyle = colors[2];
    context.beginPath();
    context.moveTo(b[0], b[1]);
    context.lineTo(c[0], c[1]);
    context.lineTo(c[0], c[1] - z);
    context.lineTo(b[0], b[1] - z);
    context.fill();
    context.fillStyle = colors[0];
    context.beginPath();
    context.moveTo(a[0], a[1] - z);
    context.lineTo(b[0], b[1] - z);
    context.lineTo(c[0], c[1] - z);
    context.lineTo(e[0], e[1] - z);
    context.fill();
    context.globalAlpha = 1;
  }
  const [front, , back] = record.lot;
  const roof = (front[1] + back[1]) / 2 - record.height;
  const spire = clamp(0, (elapsed - RECORD_AT - RECORD_TIME * 0.45) / 260, 1);
  // The spire holds up the record's label, which is gone while another day is read.
  if (pointed === null && peak < record.lot[3][1] - record.height && spire > 0) {
    context.fillStyle = LIME[1];
    context.fillRect((front[0] + back[0]) / 2 - 1.5, roof, 3, (peak - 6 - roof) * spire);
  }
}

/** The building under a point. Its outline is convex, so the point is on one side of every edge. */
export function towerAt({ towers }: City, x: number, y: number): Tower | null {
  return (
    towers.findLast(({ lot: [a, b, c, e], height }) => {
      if (x < a[0] || x > c[0] || y > b[1] || y < e[1] - height) return false;
      const outline: ReadonlyArray<Point> = [
        a,
        b,
        c,
        [c[0], c[1] - height],
        [e[0], e[1] - height],
        [a[0], a[1] - height],
      ];
      return outline.every(([x0, y0], index) => {
        const [x1, y1] = outline[(index + 1) % outline.length]!;
        return (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0) <= 0;
      });
    }) ?? null
  );
}
