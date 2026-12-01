import type { Html } from "@effect/ui/html";
import { Meter as KitMeter } from "@effect/ui-kit";

import { INDICATOR, TRACK } from "./Progress.ts";

import { withBaseClass } from "./internal.ts";

// A measurement within a range (quota, disk usage) on ui-kit's `Meter`. `tone` colours the fill.

export const Root = KitMeter;

export type MeterTone = "default" | "warning" | "error" | "success";

const TONES: Record<MeterTone, string> = {
  default: "bg-primary",
  warning: "bg-warning",
  error: "bg-error",
  success: "bg-success",
};

export const Bar = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly value: number;
    readonly min?: number | undefined;
    readonly max?: number | undefined;
    readonly label?: string | undefined;
    readonly valueText?: string | undefined;
    readonly showValue?: boolean | undefined;
    readonly tone?: MeterTone | undefined;
    readonly size?: "sm" | "default" | undefined;
  },
) =>
  KitMeter(h, {
    key: options.key,
    props: {
      value: options.value,
      min: options.min,
      max: options.max,
      valueText: options.valueText,
    },
    view: (meter) =>
      meter
        .root(withBaseClass(h.div.attr("data-slot", "meter"), "flex w-full flex-col gap-1.5"))
        .children(
          options.label === undefined && options.showValue !== true
            ? null
            : h.div
                .class("flex items-center justify-between gap-2 text-xs")
                .children(
                  options.label === undefined
                    ? h.span
                    : meter
                        .label(h.span.class("font-medium text-foreground"))
                        .children(options.label),
                  options.showValue === true
                    ? meter.value(h.span.class("tabular-nums text-muted-foreground"))
                    : null,
                ),
          meter
            .track(h.div.class(TRACK, options.size === "sm" ? "h-1" : "h-1.5"))
            .children(meter.indicator(h.div.class(INDICATOR, TONES[options.tone ?? "default"]))),
        ),
  });
