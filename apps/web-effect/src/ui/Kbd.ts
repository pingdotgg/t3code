import type { Html } from "@effect/ui/html";

import { withBaseClass } from "./internal.ts";

/** A keyboard key cap. */
/** A keyboard key cap. `outline` draws a physical key, so it stays distinct inside text. */
export const Kbd = <M>(
  h: Html.H<M>,
  options: { readonly variant?: "default" | "outline" | undefined } = {},
) =>
  withBaseClass(
    h.kbd.attr("data-slot", "kbd"),
    "pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded px-1 font-sans text-xs font-medium text-muted-foreground [&_svg:not([class*='size-'])]:size-3",
    options.variant === "outline"
      ? "border border-b-2 border-foreground/15 px-1.5"
      : "bg-foreground/[0.07]",
  );

/** A row of key caps, such as a chord. */
export const KbdGroup = <M>(h: Html.H<M>) =>
  withBaseClass(h.span.attr("data-slot", "kbd-group"), "inline-flex items-center gap-1");
