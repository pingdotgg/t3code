import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { ToggleGroup as KitToggleGroup } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";
import { toggleClass, type ToggleSize, type ToggleVariant } from "./Toggle.ts";
import * as Tooltip from "./Tooltip.ts";

// apps/web's toggle-group.tsx look over ui-kit's `ToggleGroup`, which owns roving focus and the
// pressed values. `SegmentedControl` is the one-of-many pill track built on it.

export const Root = KitToggleGroup;

export type ToggleGroupParts = Component.Headless.Parts<typeof KitToggleGroup>;

// apps/web's toggle-group.tsx: `segmented` is a pill track, `default` spaced items, and every other
// variant joins its items into one bordered strip. A tooltip'd item sits in a `display: contents`
// wrapper; index.css joins those the same way (`[data-slot=tooltip-trigger-group]`).
const JOINED: Record<"horizontal" | "vertical", string> = {
  horizontal:
    "*:not-first:not-data-[slot=separator]:before:-start-[0.5px] *:not-last:not-data-[slot=separator]:before:-end-[0.5px] *:not-first:rounded-s-none *:not-last:rounded-e-none *:not-first:border-s-0 *:not-last:border-e-0 *:not-first:before:rounded-s-none *:not-last:before:rounded-e-none",
  vertical:
    "*:not-first:not-data-[slot=separator]:before:-top-[0.5px] *:not-last:not-data-[slot=separator]:before:-bottom-[0.5px] flex-col *:not-first:rounded-t-none *:not-last:rounded-b-none *:not-first:border-t-0 *:not-last:border-b-0 *:not-first:before:rounded-t-none *:not-last:before:rounded-b-none *:data-[slot=toggle]:not-last:before:hidden dark:*:last:before:hidden dark:*:first:before:block",
};

/** The row the items sit in. `segmented` draws the pill track; `outline`, `ghost` and `pill` join. */
export const List = <M>(
  h: Html.H<M>,
  toggleGroup: Pick<ToggleGroupParts, "root" | "orientation">,
  options: { readonly variant?: ToggleVariant | undefined } = {},
) => {
  const variant = options.variant ?? "default";
  const orientation = toggleGroup.orientation === "vertical" ? "vertical" : "horizontal";
  return toggleGroup.root(
    h.div
      .attr("data-slot", "toggle-group")
      .attr("data-variant", variant)
      .class(
        mergeClasses(
          "flex w-fit *:focus-visible:z-10 dark:*:[[data-slot=separator]:has(+[data-slot=toggle]:hover)]:before:bg-input/64 dark:*:[[data-slot=separator]:has(+[data-slot=toggle][data-pressed])]:before:bg-input dark:*:[[data-slot=toggle]:hover+[data-slot=separator]]:before:bg-input/64 dark:*:[[data-slot=toggle][data-pressed]+[data-slot=separator]]:before:bg-input",
          orientation === "horizontal"
            ? "items-center *:pointer-coarse:after:min-w-auto"
            : "*:pointer-coarse:after:min-h-auto",
          variant === "segmented"
            ? "gap-0.5 rounded-lg bg-input/40 p-0.5"
            : variant === "default"
              ? "gap-0.5"
              : JOINED[orientation],
        ),
      ),
  );
};

export const Item = <M>(
  h: Html.H<M>,
  toggleGroup: Pick<ToggleGroupParts, "item">,
  options: {
    readonly value: string;
    readonly variant?: ToggleVariant | undefined;
    readonly size?: ToggleSize | undefined;
  },
) =>
  toggleGroup.item({
    element: h.button
      .attr("data-slot", "toggle")
      .class(toggleClass({ variant: options.variant, size: options.size })),
    value: options.value,
  });

/**
 * `Item` with apps/web's hover tooltip. `tooltip` is the whole translated text, shortcut
 * included, as apps/web's `msg("Split diff view ({shortcut})", { shortcut })` labels are.
 */
export const TooltipItem = <M>(
  h: Html.H<M>,
  toggleGroup: Pick<ToggleGroupParts, "item">,
  options: {
    readonly value: string;
    readonly tooltip: string;
    readonly variant?: ToggleVariant | undefined;
    readonly size?: ToggleSize | undefined;
    readonly side?: Tooltip.TooltipSide | undefined;
    /** The item's contents, usually an icon; the tooltip doesn't name it, so set an aria-label. */
    readonly children: View.Content<M>;
    readonly label: string;
  },
) =>
  Tooltip.Trigger(h, {
    key: `toggle:${options.value}`,
    label: options.tooltip,
    side: options.side ?? "top",
    render: (trigger) =>
      toggleGroup
        .item({
          element: trigger(h.button)
            .attr("data-slot", "toggle")
            .class(toggleClass({ variant: options.variant, size: options.size })),
          value: options.value,
        })
        .attr("aria-label", options.label)
        .children(options.children),
  });

export interface SegmentedOption<V extends string = string> {
  readonly value: V;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

/**
 * One-of-many segments in a pill track: ranges, tab strips, filter chips. Pressing the pressed
 * segment keeps it pressed. Give it a `key` when a view has more than one.
 */
export const SegmentedControl = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly label: string;
    readonly value: V;
    readonly options: ReadonlyArray<SegmentedOption<V>>;
    readonly onChange: (value: V) => M | undefined;
    readonly size?: ToggleSize | undefined;
    readonly disabled?: boolean | undefined;
    /** The pointer resting on, or focus reaching, a segment; null when the pointer leaves it. */
    readonly onIntent?: ((value: V | null) => M | undefined) | undefined;
  },
) =>
  KitToggleGroup(h, {
    key: options.key,
    props: {
      value: [options.value],
      items: options.options.map((option) => ({
        value: option.value,
        disabled: option.disabled,
      })),
      disabled: options.disabled,
    },
    onEmit: ({ value }) => {
      const picked = options.options.find(
        (option) => option.value === value[value.length - 1] && option.value !== options.value,
      );
      return picked === undefined ? undefined : options.onChange(picked.value);
    },
    view: (toggleGroup) =>
      List(h, toggleGroup, { variant: "segmented" })
        .attr("aria-label", options.label)
        .children(
          options.options.map((option) =>
            Item(h, toggleGroup, {
              value: option.value,
              variant: "segmented",
              size: options.size ?? "segmented",
            })
              .on("pointerenter", () => options.onIntent?.(option.value))
              .on("focus", () => options.onIntent?.(option.value))
              .on("pointerleave", () => options.onIntent?.(null))
              .children(option.label),
          ),
        ),
  });
