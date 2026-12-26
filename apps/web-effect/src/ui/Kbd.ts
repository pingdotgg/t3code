import type * as Html from "effect/ui/html/Html";

import { mergeClasses } from "./internal.ts";

/**
 * A keyboard key cap. `outline` draws a physical key, so it stays distinct inside text. The
 * `foreground` tone writes in the text color; `strong` also darkens the cap.
 */
export const Kbd = <M>(
  h: Html.H<M>,
  options: {
    readonly variant?: "default" | "outline" | undefined;
    readonly tone?: "foreground" | "strong" | undefined;
    readonly size?: "small" | undefined;
  } = {},
) =>
  h.kbd
    .attr("data-slot", "kbd")
    .class(
      mergeClasses(
        "pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded px-1 font-sans text-xs font-medium text-muted-foreground [&_svg:not([class*='size-'])]:size-3",
        options.variant === "outline"
          ? "border border-b-2 border-foreground/15 px-1.5"
          : "bg-foreground/[0.07]",
        options.size === "small" && "text-[11px]",
        options.tone === "strong" && "bg-foreground/[0.08]",
        options.tone !== undefined && "text-foreground",
      ),
    );

/** A row of key caps, such as a chord. */
export const KbdGroup = <M>(h: Html.H<M>) =>
  h.span.attr("data-slot", "kbd-group").class("inline-flex items-center gap-1");
