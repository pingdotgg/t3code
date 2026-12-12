import type { Html } from "effect/ui/html";
import { Switch as KitSwitch, type ButtonElement } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// Mirrors apps/web/src/components/ui/switch.tsx.

const ROOT =
  "inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 cursor-pointer items-center rounded-full p-[2px] outline-none transition-[background-color,box-shadow] duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-checked:bg-primary data-unchecked:bg-input data-disabled:cursor-not-allowed data-disabled:opacity-64 data-readonly:cursor-not-allowed data-readonly:opacity-64 data-[mixed]:bg-input forced-colors:border forced-colors:p-px forced-colors:data-checked:bg-[Highlight]";

const THUMB =
  "pointer-events-none block size-[calc(var(--thumb-size)-2px)] shrink-0 origin-left in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:not-data-disabled:scale-x-110 in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:rounded-[var(--thumb-size)/calc(var(--thumb-size)*1.1)] rounded-(--thumb-size) bg-background shadow-sm/5 dark:data-unchecked:bg-muted-foreground [transition:translate_.15s,border-radius_.15s,scale_.1s_.1s,transform-origin_.15s] data-checked:origin-right data-checked:translate-x-[calc(var(--thumb-size)-4px)] forced-colors:bg-[CanvasText]! forced-colors:data-checked:bg-[HighlightText]!";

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
    /** A disabled switch that keeps focus and pointer events, say for a tooltip saying why. */
    readonly focusableWhenDisabled?: boolean | undefined;
    readonly size?: "sm" | "default" | undefined;
    /** The targets in scope disagree: the thumb sits in the middle. */
    readonly mixed?: boolean | undefined;
    /** The root button, such as a tooltip trigger. */
    readonly element?: ButtonElement<M> | undefined;
    /**
     * Presses leave focus where it is (apps/web's `onMouseDown={preventDefault}`), so a field
     * beside the switch isn't blurred, and doesn't commit its edit, before the toggle.
     */
    readonly keepFocus?: boolean | undefined;
  },
) => {
  const { onToggle, onCheckedChange } = options;
  const locked = options.disabled === true && options.focusableWhenDisabled === true;
  return KitSwitch(h, {
    props: locked
      ? { checked: options.checked, readOnly: true }
      : { checked: options.checked, disabled: options.disabled },
    onToggle:
      onCheckedChange !== undefined
        ? ({ checked }) => onCheckedChange(checked)
        : onToggle !== undefined
          ? () => onToggle
          : undefined,
    view: (parts) =>
      parts
        .root(
          (options.keepFocus === true
            ? (options.element ?? h.button).on("pointerdown", () => undefined, {
                preventDefault: "always",
              })
            : (options.element ?? h.button)
          )
            .attr("data-slot", "switch")
            .attr("aria-disabled", locked ? "true" : undefined)
            .attr("data-size", options.size ?? "default")
            .attr("data-mixed", options.mixed === true ? "" : undefined)
            .attr("aria-label", options.label)
            .class(
              mergeClasses(
                ROOT,
                options.size === "sm"
                  ? "[--thumb-size:--spacing(4)] sm:[--thumb-size:--spacing(3.5)]"
                  : "[--thumb-size:--spacing(5)] sm:[--thumb-size:--spacing(4)]",
              ),
            ),
        )
        .children(
          parts.thumb(
            h.span.class(
              mergeClasses(
                THUMB,
                options.mixed === true
                  ? "translate-x-[calc((var(--thumb-size)-4px)/2)] opacity-70 data-checked:translate-x-[calc((var(--thumb-size)-4px)/2)]"
                  : undefined,
              ),
            ),
          ),
        ),
  });
};
