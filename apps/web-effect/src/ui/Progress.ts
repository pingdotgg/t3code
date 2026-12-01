import type { Html } from "@effect/ui/html";
import { Progress as KitProgress } from "@effect/ui-kit";

import { withBaseClass } from "./internal.ts";

// A progress bar on ui-kit's `Progress`, which owns the ARIA and sizes the indicator. A null
// `value` is indeterminate and draws an empty track (no looping animation).

export const Root = KitProgress;

export const TRACK = "relative w-full overflow-hidden rounded-full bg-input";
export const INDICATOR = "h-full rounded-full transition-[width] duration-300";

export const Bar = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly value: number | null;
    readonly max?: number | undefined;
    readonly label?: string | undefined;
    readonly showValue?: boolean | undefined;
    readonly size?: "sm" | "default" | undefined;
  },
) =>
  KitProgress(h, {
    key: options.key,
    props: { value: options.value, max: options.max },
    view: (progress) =>
      progress
        .root(withBaseClass(h.div.attr("data-slot", "progress"), "flex w-full flex-col gap-1.5"))
        .children(
          options.label === undefined && options.showValue !== true
            ? null
            : h.div
                .class("flex items-center justify-between gap-2 text-xs")
                .children(
                  options.label === undefined
                    ? h.span
                    : progress
                        .label(h.span.class("font-medium text-foreground"))
                        .children(options.label),
                  options.showValue === true
                    ? progress.value(h.span.class("tabular-nums text-muted-foreground"))
                    : null,
                ),
          progress
            .track(h.div.class(TRACK, options.size === "sm" ? "h-1" : "h-1.5"))
            .children(progress.indicator(h.div.class(INDICATOR, "bg-primary"))),
        ),
  });
