import type * as Html from "effect/ui/html/Html";

const SHAPES = {
  block: "rounded-sm",
  tag: "rounded",
  control: "rounded-md",
  card: "rounded-lg",
  panel: "rounded-xl",
  bubble: "rounded-2xl",
  pill: "rounded-full",
} as const;

export type SkeletonShape = keyof typeof SHAPES;

/**
 * A placeholder block (apps/web's skeleton.tsx); size it with layout classes. It breathes with
 * index.css's stepped `skeleton` keyframes, a few discrete frames per cycle, not every vsync.
 */
export const Skeleton = <M>(
  h: Html.H<M>,
  options: { readonly shape?: SkeletonShape | undefined } = {},
) =>
  h.div
    .attr("data-slot", "skeleton")
    .attr("aria-hidden", "true")
    .class("bg-muted-foreground/15 motion-safe:animate-skeleton", SHAPES[options.shape ?? "block"]);
