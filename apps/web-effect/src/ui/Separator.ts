import type { Html } from "@effect/ui/html";
import { Separator as KitSeparator } from "@effect/ui-kit";

import { withBaseClass } from "./internal.ts";

export const Separator = <M>(
  h: Html.H<M>,
  options: { readonly orientation?: "horizontal" | "vertical" } = {},
) =>
  KitSeparator(h, {
    element: withBaseClass(
      h.div.attr("data-slot", "separator"),
      "shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-px data-[orientation=vertical]:not-[[class^='h-']]:not-[[class*='_h-']]:self-stretch",
    ),
    props: { orientation: options.orientation ?? "horizontal" },
  });
