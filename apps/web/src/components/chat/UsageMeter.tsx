import { useClientSettings } from "~/hooks/useSettings";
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

export function UsageMeter({
  fill,
  track = false,
  wide = false,
}: {
  fill: number;
  track?: boolean;
  wide?: boolean;
}) {
  const dither = useClientSettings((s) => s.usageDither);
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]",
        track && "bg-current/10",
      )}
    >
      <span
        className="absolute inset-y-0 left-0 rounded-[inherit] bg-current motion-safe:transition-[width] motion-safe:duration-300 forced-colors:bg-[Highlight]! forced-colors:[mask-image:none]!"
        style={{
          width: `${Math.min(100, Math.max(0, fill))}%`,
          ...(dither ? { mask: ditherMask(REACH[wide ? "wide" : "bar"]) } : { opacity: 0.88 }),
        }}
      />
    </span>
  );
}
