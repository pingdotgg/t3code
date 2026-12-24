import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

/** A busy indicator. The rotation is a compositor-only transform and stops under reduced motion. */
export const Spinner = <M>(
  h: Html.H<M>,
  options: {
    readonly size?: number;
    readonly resolve?: Messages | undefined;
    /** `muted` draws it in secondary text instead of the surrounding colour. */
    readonly tone?: "current" | "muted" | undefined;
  } = {},
) =>
  h.span
    .attr("role", "status")
    .attr("aria-label", (options.resolve ?? mSource)(msg("Loading")))
    .attr("data-slot", "spinner")
    .attr("style", `width:${options.size ?? 14}px;height:${options.size ?? 14}px`)
    .class(
      "inline-block shrink-0 rounded-full border-2 border-current border-r-transparent opacity-70 motion-safe:animate-spin",
      options.tone === "muted" ? "text-muted-foreground" : "",
    );
