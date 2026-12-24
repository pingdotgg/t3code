import type * as Html from "effect/ui/html/Html";
import { Separator as KitSeparator } from "effect/ui/kit";

export const Separator = <M>(
  h: Html.H<M>,
  options: {
    readonly orientation?: "horizontal" | "vertical";
    /** Takes the free space in a flex row, as a rule after a group heading does. */
    readonly grow?: boolean | undefined;
  } = {},
) =>
  KitSeparator(h, {
    element: h.div
      .attr("data-slot", "separator")
      .class(
        options.grow ? "flex-1" : "shrink-0",
        "bg-border forced-colors:bg-[GrayText] data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-px data-[orientation=vertical]:not-[[class^='h-']]:not-[[class*='_h-']]:self-stretch",
      ),
    props: { orientation: options.orientation ?? "horizontal" },
  });
