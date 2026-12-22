import type { SwarmBug, SwarmLook } from "@t3tools/client-runtime/swarm";
import type { CSSProperties } from "react";

import { cn } from "~/lib/utils";
import { SWARM_SPRITES } from "./swarmSprites";

const PIXEL_CLASS = {
  B: "fill-(--bug)",
  D: "fill-[color-mix(in_srgb,var(--bug),black_32%)]",
  L: "fill-[color-mix(in_srgb,var(--bug),white_42%)]",
  W: "fill-white",
  P: "fill-[#15151a]",
  w: "fill-[#a9bacd] dark:fill-[#c9d6e6]",
  k: "fill-[#3b3b45] dark:fill-[#6b6b78]",
} as const;
type Pixel = keyof typeof PIXEL_CLASS;

const isEye = (pixel: string | undefined) => pixel === "W" || pixel === "P";

/** One path for each colour, so a list of avatars stays a handful of nodes each. */
function drawSprite(bug: SwarmBug, asleep: boolean): ReadonlyArray<readonly [Pixel, string]> {
  const rows = SWARM_SPRITES[bug].rows.trim().split(/\s+/);
  const paths = new Map<Pixel, string>();
  rows.forEach((row, y) =>
    [...row].forEach((source, x) => {
      if (source === ".") return;
      // Shut eyes: the lid takes the upper half of the eye and the lashes the lower.
      const pixel = (
        asleep && isEye(source) ? (isEye(rows[y + 1]?.[x]) ? "B" : "P") : source
      ) as Pixel;
      paths.set(pixel, `${paths.get(pixel) ?? ""}M${x} ${y}h1v1h-1z`);
    }),
  );
  return [...paths];
}

const drawn = new Map<string, ReturnType<typeof drawSprite>>();

function spritePaths(bug: SwarmBug, asleep: boolean) {
  const key = `${bug}:${asleep}`;
  let paths = drawn.get(key);
  if (paths === undefined) drawn.set(key, (paths = drawSprite(bug, asleep)));
  return paths;
}

const SIZE_CLASS = { tab: "size-3", small: "size-6", medium: "size-9", large: "size-12" } as const;

/** An agent's bug, awake while it works. The name beside it says who it is. */
export function SwarmAvatar({
  look,
  size,
  asleep = false,
}: {
  look: SwarmLook;
  size: keyof typeof SIZE_CLASS;
  asleep?: boolean;
}) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 12 12"
      shapeRendering="crispEdges"
      className={cn("shrink-0", SIZE_CLASS[size], asleep && "opacity-60")}
      style={{ "--bug": SWARM_SPRITES[look.colour].colour } as CSSProperties}
    >
      {spritePaths(look.bug, asleep).map(([pixel, path]) => (
        <path key={pixel} d={path} className={PIXEL_CLASS[pixel]} />
      ))}
    </svg>
  );
}
