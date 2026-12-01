import type { Html } from "@effect/ui/html";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { withBaseClass } from "./internal.ts";

/** A busy indicator. The rotation is a compositor-only transform and stops under reduced motion. */
export const Spinner = <M>(
  h: Html.H<M>,
  options: { readonly size?: number; readonly resolve?: MFunctionType | undefined } = {},
) =>
  withBaseClass(
    h.span
      .attr("role", "status")
      .attr("aria-label", (options.resolve ?? mFallback)(msg("Loading")))
      .attr("data-slot", "spinner")
      .attr("style", `width:${options.size ?? 14}px;height:${options.size ?? 14}px`),
    "inline-block shrink-0 rounded-full border-2 border-current border-r-transparent opacity-70 motion-safe:animate-spin",
  );
