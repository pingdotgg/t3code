import type { Html } from "@effect/ui/html";
import { Switch as KitSwitch } from "@effect/ui-kit";

import { withBaseClass } from "./internal.ts";

// Mirrors apps/web/src/components/ui/switch.tsx.

const ROOT =
  "inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 cursor-pointer items-center rounded-full p-[2px] outline-none transition-[background-color,box-shadow] duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-checked:bg-primary data-unchecked:bg-input data-disabled:cursor-not-allowed data-disabled:opacity-64";

const THUMB =
  "pointer-events-none block size-[calc(var(--thumb-size)-2px)] shrink-0 origin-left in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:not-data-disabled:scale-x-110 in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:rounded-[var(--thumb-size)/calc(var(--thumb-size)*1.1)] rounded-(--thumb-size) bg-background shadow-sm/5 dark:data-unchecked:bg-muted-foreground [transition:translate_.15s,border-radius_.15s,scale_.1s_.1s,transform-origin_.15s] data-checked:origin-right data-checked:translate-x-[calc(var(--thumb-size)-4px)]";

/**
 * An on/off control on ui-kit's `Switch`. Pass `onToggle` for a message that flips the value, or
 * `onCheckedChange` for one built from the requested state.
 */
export const Switch = <M>(
  h: Html.H<M>,
  options: {
    readonly checked: boolean;
    readonly label?: string | undefined;
    readonly onToggle?: M | undefined;
    readonly onCheckedChange?: ((checked: boolean) => M | undefined) | undefined;
    readonly disabled?: boolean | undefined;
    readonly size?: "sm" | "default" | undefined;
  },
) => {
  const { onToggle, onCheckedChange } = options;
  return KitSwitch(h, {
    props: { checked: options.checked, disabled: options.disabled },
    onToggle:
      onCheckedChange !== undefined
        ? ({ checked }) => onCheckedChange(checked)
        : onToggle !== undefined
          ? () => onToggle
          : undefined,
    view: (parts) =>
      parts
        .root(
          withBaseClass(
            h.button
              .attr("data-slot", "switch")
              .attr("data-size", options.size ?? "default")
              .attr("aria-label", options.label),
            ROOT,
            options.size === "sm"
              ? "[--thumb-size:--spacing(4)] sm:[--thumb-size:--spacing(3.5)]"
              : "[--thumb-size:--spacing(5)] sm:[--thumb-size:--spacing(4)]",
          ),
        )
        .children(parts.thumb(h.span.class(THUMB))),
  });
};
