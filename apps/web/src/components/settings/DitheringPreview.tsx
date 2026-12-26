import { cn } from "../../lib/utils";

const SIZE = 32;
const PER_SIDE = 8;
const GAP = SIZE / PER_SIDE;

/** A shaded disc, its shade told by the size of the dots. */
const DOTS = Array.from({ length: PER_SIDE ** 2 }, (_, index) => {
  const x = ((index % PER_SIDE) + 0.5) * GAP;
  const y = (Math.floor(index / PER_SIDE) + 0.5) * GAP;
  return { x, y, radius: 0.4 + 1.5 * ((x + y) / (2 * SIZE)) };
}).filter(({ x, y }) => Math.hypot(x - SIZE / 2, y - SIZE / 2) < SIZE / 2);

const LAYER_CLASS_NAME = "absolute inset-0 motion-safe:transition-opacity motion-safe:duration-200";

/** The same disc in dots or smooth, as the setting draws things. */
export function DitheringPreview({ dither }: { readonly dither: boolean }) {
  return (
    <span aria-hidden className="relative size-8 shrink-0 text-foreground">
      <svg
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        fill="currentColor"
        className={cn(LAYER_CLASS_NAME, !dither && "opacity-0")}
      >
        {DOTS.map(({ x, y, radius }) => (
          <circle key={`${x}:${y}`} cx={x} cy={y} r={radius} />
        ))}
      </svg>
      <span
        className={cn(
          LAYER_CLASS_NAME,
          "rounded-full bg-linear-135 from-current/10 to-current/90",
          dither && "opacity-0",
        )}
      />
    </span>
  );
}
