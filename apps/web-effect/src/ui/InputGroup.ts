import type * as Html from "effect/ui/html/Html";
import { Input as KitInput } from "effect/ui/kit";

import { Button as UiButton } from "./Button.ts";
import type { InputSize } from "./Input.ts";

import { mergeClasses } from "./internal.ts";

// apps/web's input-group.tsx: one bordered field holding a borderless input and addons (icons,
// buttons, kbd). The focus ring lives on the group, keyed off the inner control's focus.

const FOCUSED = "has-[input:focus-visible,textarea:focus-visible]";
const INVALID = "has-[input[aria-invalid=true],textarea[aria-invalid=true]]";
const DISABLED = "has-[input:disabled,textarea:disabled]";
const QUIET = `not-${DISABLED}:not-${FOCUSED}:not-${INVALID}`;

const GROUP_BASE = [
  "relative inline-flex w-full min-w-0 items-center overflow-hidden rounded-lg border text-foreground ring-ring/24 transition-shadow",
  `${FOCUSED}:border-ring ${FOCUSED}:ring-[3px] ${FOCUSED}:ring-inset`,
  `${INVALID}:border-destructive/36 ${FOCUSED}:${INVALID}:border-destructive/64 ${FOCUSED}:${INVALID}:ring-destructive/16 dark:${INVALID}:ring-destructive/24`,
  `${DISABLED}:opacity-64 has-[input:disabled,textarea:disabled,input:focus-visible,textarea:focus-visible,input[aria-invalid=true],textarea[aria-invalid=true]]:shadow-none`,
].join(" ");

export type InputGroupVariant = "default" | "popover" | "find";

const DEFAULT_VARIANT = [
  "border-input bg-background not-dark:bg-clip-padding shadow-xs/5 dark:bg-input/32",
  "before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)]",
  `${QUIET}:before:shadow-[0_1px_--theme(--color-black/4%)] dark:${QUIET}:before:shadow-[0_-1px_--theme(--color-white/6%)]`,
].join(" ");

const GROUP_VARIANTS: Record<InputGroupVariant, string> = {
  default: DEFAULT_VARIANT,
  // A thread's find bar: the field look under the popup glass, one height at every width.
  find: `${DEFAULT_VARIANT} dropdown-glass rounded-2xl ${FOCUSED}:border-[color-mix(in_srgb,var(--contrast-foreground)_18%,transparent)] ${FOCUSED}:ring-0 dark:bg-[color-mix(in_srgb,var(--t3-surface-overlay)_18%,color-mix(in_srgb,var(--t3-surface-overlay)_var(--glass-opacity),transparent))]`,
  // A search field floating over content, such as a find bar: the popup glass, no focus ring.
  popover: `dropdown-glass rounded-2xl ${FOCUSED}:ring-0 ${FOCUSED}:border-[color-mix(in_srgb,var(--contrast-foreground)_18%,transparent)]`,
};

const GROUP_SIZES: Record<InputSize, string> = {
  compact: "h-7 rounded-md text-xs",
  sm: "h-8 text-base sm:h-7 sm:text-sm",
  default: "h-9 text-base sm:h-8 sm:text-sm",
  lg: "h-10 text-base sm:h-9 sm:text-sm",
};

/**
 * Heights other than the size's: `toolbar` lines up with a list toolbar's 38/34px menu buttons;
 * `fit` lets the group take its input's height; `compactInput` wraps a 28px input.
 */
const GROUP_HEIGHTS = {
  toolbar: "h-9.5 sm:h-8.5",
  fit: "h-auto sm:h-auto **:[input]:h-9 sm:**:[input]:h-8",
  /** A compact input's 28px plus the border, as apps/web's group around `size="compact"`. */
  compactInput: "h-7.5 sm:h-7.5",
} as const;

export type InputGroupHeight = keyof typeof GROUP_HEIGHTS;

/** The group look as a class string, for a kit part such as `combobox.inputGroup(...)`. */
export const groupClass = (
  options: {
    readonly size?: InputSize | undefined;
    readonly variant?: InputGroupVariant | undefined;
    readonly height?: InputGroupHeight | undefined;
  } = {},
) =>
  [
    GROUP_BASE,
    GROUP_VARIANTS[options.variant ?? "default"],
    GROUP_SIZES[options.size ?? "default"],
    options.variant === "find" ? "h-9 sm:h-9" : "",
    options.height === undefined ? "" : GROUP_HEIGHTS[options.height],
  ].join(" ");

/** The borderless control inside a group. */
export const CONTROL =
  "h-full w-full min-w-0 flex-1 bg-transparent px-[calc(--spacing(2.5)-1px)] outline-none placeholder:text-placeholder disabled:cursor-not-allowed [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none";

/** The bordered wrapper. Chain the input and addons as children, and width classes. */
export const Root = <M>(
  h: Html.H<M>,
  options: {
    readonly size?: InputSize | undefined;
    readonly variant?: InputGroupVariant | undefined;
    readonly height?: InputGroupHeight | undefined;
  } = {},
) =>
  h.div
    .attr("data-slot", "input-group")
    .attr("data-size", options.size ?? "default")
    .class(mergeClasses(groupClass(options)));

/** An icon, text or button slot at either end of the group. */
export const Addon = <M>(
  h: Html.H<M>,
  options: { readonly align?: "start" | "end" | undefined } = {},
) =>
  h.span
    .attr("data-slot", "input-group-addon")
    .class(
      mergeClasses(
        "flex h-full shrink-0 cursor-text select-none items-center gap-1 text-muted-foreground",
        options.align === "end" ? "order-last pe-1" : "order-first ps-2.5 has-[>button]:ps-1",
      ),
    );

/** The borderless input on ui-kit's `Input`. Chain `aria-label`, `placeholder`, refs and keys. */
export const Input = <M>(
  h: Html.H<M>,
  options: {
    readonly value: string;
    readonly onUpdate?: ((value: string) => M | undefined) | undefined;
    /** Sent instead of `onUpdate` for an edit that pasted, so the caller can act on the text. */
    readonly onPaste?: ((value: string) => M | undefined) | undefined;
    readonly disabled?: boolean | undefined;
    readonly invalid?: boolean | undefined;
  },
) => {
  const { onUpdate, onPaste } = options;
  const element = h.input
    .attr("data-slot", "input-group-control")
    .attr("aria-invalid", options.invalid ? "true" : undefined)
    .class(mergeClasses(CONTROL));
  return KitInput(h, {
    element:
      onPaste === undefined || options.disabled
        ? element
        : element.on("input", ({ value, inputType }) =>
            inputType === "insertFromPaste" ? onPaste(value) : onUpdate?.(value),
          ),
    props: { value: options.value, disabled: options.disabled },
    onUpdate:
      onUpdate === undefined || onPaste !== undefined ? undefined : ({ value }) => onUpdate(value),
  });
};

/** A small ghost icon button for an addon; chain an `aria-label` and the icon. */
export const Button = <M>(
  h: Html.H<M>,
  options: { readonly onPress?: M | undefined; readonly disabled?: boolean | undefined } = {},
) =>
  UiButton(h, {
    variant: "ghost-muted",
    size: "icon-micro",
    onPress: options.onPress,
    disabled: options.disabled,
  });
