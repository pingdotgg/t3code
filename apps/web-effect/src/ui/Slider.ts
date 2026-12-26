import type * as Html from "effect/ui/html/Html";
import { Slider as KitSlider } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// A single-thumb slider on ui-kit's `Slider`; the thumb is a native range input, so keyboard,
// form and screen-reader behaviour are the browser's.

export const Root = KitSlider;

export const Slider = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly label: string;
    readonly value: number;
    readonly min?: number | undefined;
    readonly max?: number | undefined;
    readonly step?: number | undefined;
    readonly disabled?: boolean | undefined;
    /** Each value the user moves to. */
    readonly onChange: (value: number) => M | undefined;
    /** The value the user let go at; for writes that shouldn't run on every step. */
    readonly onCommit?: ((value: number) => M | undefined) | undefined;
    /** Shows the value and `unit` in a badge before the track, at a settings control's width. */
    readonly readout?: { readonly unit: string } | undefined;
  },
) => {
  const first = (value: number | ReadonlyArray<number>) =>
    typeof value === "number" ? value : (value[0] ?? options.value);
  const slider = KitSlider(h, {
    key: options.key,
    props: {
      value: options.value,
      min: options.min,
      max: options.max,
      step: options.step,
      disabled: options.disabled,
    },
    onEmit: (event) =>
      event._tag === "Moved"
        ? options.onChange(first(event.value))
        : options.onCommit?.(first(event.value)),
    view: (slider) =>
      slider
        .root(
          h.div
            .attr("data-slot", "slider")
            .class(
              mergeClasses(
                "relative flex w-full touch-none select-none items-center data-disabled:opacity-64",
              ),
            ),
        )
        .children(
          // apps/web's `.settings-slider`: a 6px track, primary fill, a 16px ringed thumb. Like a
          // native range, the thumb's centre travels half its width in from each end: the
          // control's padding takes those 8px out of the kit's pointer maths, and the thumb and
          // fill sit in a box inset by the same 8px while the track spans the full width.
          slider.control(h.div.class("relative flex h-6 w-full items-center px-2")).children(
            slider
              .track(
                h.div.class(
                  "absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-[color-mix(in_srgb,var(--contrast-muted-foreground)_22%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--contrast-border)_55%,transparent)]",
                ),
              )
              .children(
                h.div.class("absolute inset-x-2 inset-y-0").children(
                  slider.indicator(
                    h.div.class(
                      "absolute inset-y-0 -ms-2 left-(--slider-indicator-start) w-[calc(var(--slider-indicator-size)+0.5rem)] rounded-full bg-primary",
                    ),
                  ),
                  slider.thumb({
                    element: h.div.class(
                      "absolute top-1/2 left-(--slider-thumb-position) size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-background shadow-[0_1px_2px_color-mix(in_srgb,var(--contrast-foreground)_12%,transparent)] outline-none transition-[scale,box-shadow] duration-120 hover:scale-108 hover:shadow-[0_1px_3px_color-mix(in_srgb,var(--contrast-foreground)_20%,transparent)] active:scale-94 has-focus-visible:ring-[3px] has-focus-visible:ring-ring/24",
                    ),
                    input: h.input.attr("aria-label", options.label),
                  }),
                ),
              ),
          ),
        ),
  });
  if (options.readout === undefined) return slider;
  return h.div
    .class("flex w-full items-center gap-3 sm:w-52")
    .children(
      h.output
        .class(
          "min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground",
        )
        .children(`${options.value}${options.readout.unit}`),
      h.div.class("min-w-0 flex-1").children(slider),
    );
};
