import type * as Html from "effect/ui/html/Html";
import { Input as KitInput, type InputElement } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// Mirrors apps/web/src/components/ui/input.tsx, flattened onto the native
// control: the border, focus ring and invalid state live on the <input> itself.

export type InputSize = "compact" | "sm" | "default" | "lg";

// React draws the 1px edge highlight with a `::before` over the border, which a native control
// can't host. Light: black/4% over the opaque bottom border, mixed into its colour. Dark: a white/6%
// strip in the top border row under the white-alpha border, which composites to the same pixels.
const FIELD_HIGHLIGHT =
  "not-dark:not-focus-visible:not-disabled:not-aria-invalid:border-b-[color-mix(in_srgb,var(--color-black)_4%,var(--color-input))] dark:not-focus-visible:not-disabled:not-aria-invalid:bg-[linear-gradient(--theme(--color-white/6%),--theme(--color-white/6%))] dark:bg-origin-border dark:bg-size-[100%_1px] dark:bg-no-repeat";

/** The field look without the edge highlight, for controls that use their own background image. */
export const FIELD_CORE =
  "min-w-0 rounded-lg border border-input bg-background text-foreground shadow-xs/5 not-dark:bg-clip-padding outline-none ring-ring/24 transition-shadow placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-inset aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/16 dark:aria-invalid:ring-destructive/24 disabled:cursor-not-allowed disabled:opacity-64 [&:is(:disabled,:focus-visible,[aria-invalid=true])]:shadow-none dark:bg-input/32";

/** The bordered field look without a width, for controls whose caller sizes them. */
export const FIELD_BASE = `${FIELD_CORE} ${FIELD_HIGHLIGHT}`;

/** The bordered field look shared by Input, Textarea, NativeSelect and Select's trigger. */
export const FIELD = `w-full ${FIELD_BASE}`;

/** `"full"` (the default) fills the row; any other value is the caller's width classes. */
export type FieldWidth = "full" | (string & {});

// apps/web's input.tsx heights (border included): compact 28, sm 32/28, default 36/32, lg 40/36.
const INPUT_SIZES: Record<InputSize, string> = {
  compact: "h-7 rounded-md px-[calc(--spacing(2.5)-1px)] text-xs",
  sm: "h-8 px-[calc(--spacing(2.5)-1px)] text-base sm:h-7 sm:text-sm",
  default: "h-9 px-[calc(--spacing(3)-1px)] text-base sm:h-8 sm:text-sm",
  lg: "h-10 px-[calc(--spacing(3)-1px)] text-base sm:h-9 sm:text-sm",
};

export const inputClass = (
  options: { readonly size?: InputSize | undefined; readonly width?: FieldWidth | undefined } = {},
) =>
  `${options.width === undefined || options.width === "full" ? "w-full" : options.width} ${FIELD_BASE} ${INPUT_SIZES[options.size ?? "default"]}`;

/**
 * A text input on ui-kit's `Input`, whose value the caller owns. Chain `type`, `placeholder`,
 * `aria-label`, refs, key handlers and width classes on the result.
 */
export const Input = <M>(
  h: Html.H<M>,
  options: {
    readonly value: string;
    readonly onUpdate?: ((value: string) => M | undefined) | undefined;
    readonly size?: InputSize | undefined;
    readonly width?: FieldWidth | undefined;
    readonly disabled?: boolean | undefined;
    readonly invalid?: boolean | undefined;
    /**
     * `bare` drops the frame for a search line whose host draws the underline, after a leading
     * 16px icon.
     */
    readonly appearance?: "field" | "bare" | undefined;
    /** Source text such as paths, commands or URLs. */
    readonly monospace?: boolean | undefined;
    /** The `<input>` to draw on, such as a `Field`'s `field.control(h.input)`. */
    readonly element?: InputElement<M> | undefined;
  },
) => {
  const onUpdate = options.onUpdate;
  return KitInput(h, {
    element: (options.element ?? h.input)
      .attr("data-slot", "input")
      .attr("dir", options.monospace ? "ltr" : "auto")
      .attr("aria-invalid", options.invalid ? "true" : undefined)
      .class(
        mergeClasses(
          inputClass(options),
          options.appearance === "bare"
            ? // apps/web's ComboboxSearchInput: 26px at every width, so `sm:h-7` must not win.
              "h-6.5 rounded-none border-0 bg-transparent! pl-5 font-sans text-sm leading-6.5 shadow-none focus-visible:ring-0 sm:h-6.5"
            : null,
          options.monospace ? "font-mono" : null,
        ),
      ),
    props: { value: options.value, disabled: options.disabled },
    onUpdate: onUpdate === undefined ? undefined : ({ value }) => onUpdate(value),
  });
};
