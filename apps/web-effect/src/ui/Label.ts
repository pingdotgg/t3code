import type * as Html from "effect/ui/html/Html";

/** `split` puts the text and a trailing hint at either end, on one baseline. */
export const Label = <M>(
  h: Html.H<M>,
  options: { readonly layout?: "inline" | "split" | undefined } = {},
) =>
  h.label
    .attr("data-slot", "label")
    .class(
      "gap-2 text-sm/4 font-medium text-foreground",
      options.layout === "split"
        ? "flex items-baseline justify-between"
        : "inline-flex items-center",
    );
