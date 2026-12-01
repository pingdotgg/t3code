import type { Html } from "@effect/ui/html";

import { withBaseClass } from "./internal.ts";

const SHAPES = { block: "rounded-sm", card: "rounded-lg", pill: "rounded-full" } as const;

/**
 * A placeholder block (apps/web's skeleton.tsx); size it with layout classes. It breathes with
 * index.css's stepped `skeleton` keyframes, a few discrete frames per cycle, not every vsync.
 */
export const Skeleton = <M>(
  h: Html.H<M>,
  options: { readonly shape?: keyof typeof SHAPES | undefined } = {},
) =>
  withBaseClass(
    h.div.attr("data-slot", "skeleton").attr("aria-hidden", "true"),
    "bg-muted-foreground/15 motion-safe:animate-skeleton",
    SHAPES[options.shape ?? "block"],
  );
