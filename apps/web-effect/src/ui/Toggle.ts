import type * as Html from "effect/ui/html/Html";
import { Toggle as KitToggle, type ToggleElement } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// apps/web/src/components/ui/toggle.tsx's class strings verbatim.

export type ToggleVariant = "default" | "outline" | "segmented" | "ghost" | "pill";
export type ToggleSize =
  | "xs"
  | "xs-wide"
  | "sm"
  | "default"
  | "compact"
  | "compact-wide"
  | "lg"
  | "segmented";

const BASE =
  "[&_svg]:-mx-0.5 relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-2 whitespace-nowrap rounded-lg border font-medium text-base text-foreground outline-none transition-shadow before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 aria-disabled:opacity-64 data-pressed:bg-input/64 data-pressed:text-accent-foreground sm:text-sm [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0 forced-colors:data-pressed:bg-[Highlight]! forced-colors:data-pressed:text-[HighlightText]! forced-colors:data-pressed:forced-color-adjust-none forced-colors:data-pressed:[&_*]:text-[HighlightText]!";

const VARIANTS: Record<ToggleVariant, string> = {
  default: "border-transparent",
  outline:
    "border-input bg-background not-dark:bg-clip-padding shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:bg-input/32 dark:data-pressed:bg-input dark:hover:bg-input/64 dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] dark:not-disabled:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/2%)] [:disabled,:active,[data-pressed]]:shadow-none",
  segmented:
    "border-transparent text-muted-foreground shadow-none transition-colors before:shadow-none hover:bg-background/55 hover:text-foreground data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-xs/10 dark:hover:bg-input/32 dark:data-pressed:bg-input/72",
  ghost:
    "border-transparent text-foreground shadow-none [:disabled,:active,[data-pressed]]:shadow-none before:shadow-none data-pressed:bg-accent data-pressed:text-accent-foreground disabled:opacity-100 disabled:text-muted-foreground disabled:[&_svg]:opacity-100",
  pill: "border-transparent rounded-full px-3 font-normal text-muted-foreground data-pressed:text-foreground",
};

const SIZES: Record<ToggleSize, string> = {
  xs: "h-7 min-w-7 px-[calc(--spacing(1)-1px)] sm:h-6 sm:min-w-6 rounded-md",
  /** `xs` with room for a word, as a segmented choice's labels. */
  "xs-wide": "h-7 min-w-7 px-2.5 sm:h-6 sm:min-w-6 rounded-md",
  sm: "h-8 min-w-8 px-[calc(--spacing(1.5)-1px)] sm:h-7 sm:min-w-7",
  default: "h-9 min-w-9 px-[calc(--spacing(2)-1px)] sm:h-8 sm:min-w-8",
  compact:
    "h-7 min-w-7 rounded-md px-[calc(--spacing(1)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] [&_svg:not([class*='size-'])]:size-3.5",
  /** `compact`, 40px wide at least, so a short label doesn't change its width. */
  "compact-wide":
    "h-7 min-w-10 rounded-md px-[calc(--spacing(1)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] [&_svg:not([class*='size-'])]:size-3.5",
  lg: "h-10 min-w-10 px-[calc(--spacing(2.5)-1px)] sm:h-9 sm:min-w-9",
  segmented: "h-6 min-w-0 rounded-md px-2.5 text-xs before:rounded-[calc(var(--radius-md)-1px)]",
};

export const toggleClass = (
  options: {
    readonly variant?: ToggleVariant | undefined;
    readonly size?: ToggleSize | undefined;
  } = {},
) =>
  // Merged so a variant's `data-pressed:bg-*` replaces the base's, as apps/web's `cn` does.
  mergeClasses(BASE, SIZES[options.size ?? "default"], VARIANTS[options.variant ?? "default"]);

/**
 * A two-state button on ui-kit's `Toggle`. Chain children and an `aria-label` on the result;
 * pass `element` to stack it on another part, such as a tooltip's trigger.
 */
export const Toggle = <M, R = never>(
  h: Html.H<M>,
  options: {
    readonly pressed: boolean;
    readonly onPressedChange: (pressed: boolean) => M | undefined;
    readonly disabled?: boolean | undefined;
    readonly variant?: ToggleVariant | undefined;
    readonly size?: ToggleSize | undefined;
    readonly element?: ToggleElement<M, R> | undefined;
  },
) =>
  KitToggle<M, R>(h, {
    element: (options.element ?? (h.button as ToggleElement<M, R>))
      .attr("data-slot", "toggle")
      .class(toggleClass(options)),
    props: { pressed: options.pressed, disabled: options.disabled },
    onToggle: ({ pressed }) => options.onPressedChange(pressed),
  });
