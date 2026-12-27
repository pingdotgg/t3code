// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { cellAlpha, DITHER_CELL } from "~/lib/ditherCells";
import { cn } from "~/lib/utils";

/** How far a bar fades, in cells. A wide one fades longer, so its start never runs flat. */
const REACH = { bar: 144, wide: 320 } as const;
const ROWS = 8;
/** Longer than any bar, so one image draws the whole fill and nothing meets halfway. */
const LENGTH = 1024;
/** Drawn above its size, so cells stay square on dense displays. */
const SCALE = 4;

const masks = new Map<number, string>();

/** Anchored to the end, a short bar is the solid part of a long one, and one image serves them all. */
function ditherMask(reach: number) {
  const known = masks.get(reach);
  if (known !== undefined) return known;
  const canvas = document.createElement("canvas");
  canvas.width = LENGTH * SCALE;
  canvas.height = ROWS * SCALE;
  const context = canvas.getContext("2d");
  if (context)
    for (let column = 0; column < LENGTH; column++)
      for (let row = 0; row < ROWS; row++) {
        context.globalAlpha = cellAlpha(LENGTH - 1 - column, reach, row, column);
        context.fillRect(column * SCALE, row * SCALE, SCALE, SCALE);
      }
  const mask = context
    ? `url("${canvas.toDataURL()}") right top / ${LENGTH * DITHER_CELL}px ${ROWS * DITHER_CELL}px repeat-y`
    : "";
  masks.set(reach, mask);
  return mask;
}

/** Keeps the whole mark on the bar at both ends. */
const markLeft = (mark: number) => `clamp(2px, ${mark}%, calc(100% - 2px))`;

export function UsageMeter({
  fill,
  track = false,
  wide = false,
  mark = null,
}: {
  fill: number;
  track?: boolean;
  wide?: boolean;
  /** Cuts a small line into the bar at this percent, such as where an even pace would be. */
  mark?: number | null;
}) {
  const reach = REACH[wide ? "wide" : "bar"];
  return (
    <>
      <span aria-hidden className="pointer-events-none absolute inset-0 rounded-[inherit]">
        <span
          className={cn(
            "absolute inset-0 overflow-hidden rounded-[inherit]",
            track && "bg-current/10",
          )}
        >
          <span
            className="absolute inset-y-0 left-0 rounded-[inherit] bg-current motion-safe:transition-[width] motion-safe:duration-300 forced-colors:bg-[Highlight]! forced-colors:[mask-image:none]!"
            style={{
              // A small amount still gets a cell.
              width: fill > 0 ? `max(${Math.min(100, fill)}%, ${DITHER_CELL}px)` : 0,
              mask: ditherMask(reach),
            }}
          />
        </span>
      </span>
      {mark === null ? null : (
        <span
          aria-hidden
          className="pointer-events-none absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-2 ring-background"
          style={{ left: markLeft(mark) }}
        />
      )}
    </>
  );
}
