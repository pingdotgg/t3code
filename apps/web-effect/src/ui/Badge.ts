import type * as Html from "effect/ui/html/Html";

import { mergeClasses } from "./internal.ts";

// Mirrors apps/web/src/components/ui/badge.tsx.

export type BadgeVariant =
  | "default"
  | "secondary"
  | "outline"
  | "destructive"
  | "error"
  | "warning"
  | "success"
  | "info"
  | "label";
export type BadgeSize = "sm" | "default" | "lg" | "control";

const BASE =
  "relative inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-sm border border-transparent font-medium outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-3.5 sm:[&_svg:not([class*='size-'])]:size-3 [&_svg]:pointer-events-none [&_svg]:shrink-0 [button&,a&]:cursor-pointer [button&,a&]:pointer-coarse:after:absolute [button&,a&]:pointer-coarse:after:size-full [button&,a&]:pointer-coarse:after:min-h-11 [button&,a&]:pointer-coarse:after:min-w-11";

const VARIANTS: Record<BadgeVariant, string> = {
  default: "bg-primary text-primary-foreground [button&,a&]:hover:bg-primary/90",
  secondary: "bg-secondary text-secondary-foreground [button&,a&]:hover:bg-secondary/90",
  outline:
    "border-input bg-background text-foreground dark:bg-input/32 [button&,a&]:hover:bg-accent/50 dark:[button&,a&]:hover:bg-input/48",
  destructive: "bg-destructive text-white [button&,a&]:hover:bg-destructive/90",
  error: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
  warning: "bg-warning/8 text-warning-foreground dark:bg-warning/16",
  success: "bg-success/8 text-success-foreground dark:bg-success/16",
  info: "bg-info/8 text-info-foreground dark:bg-info/16",
  /** Tinted by a `--label` colour the caller sets, as issue and PR labels are. */
  label:
    "bg-[color-mix(in_srgb,var(--label)_8%,transparent)] text-[color-mix(in_srgb,var(--label)_30%,var(--color-foreground))] dark:bg-[color-mix(in_srgb,var(--label)_12%,transparent)] dark:text-[color-mix(in_srgb,var(--label)_45%,var(--color-foreground))]",
};

const SIZES: Record<BadgeSize, string> = {
  sm: "h-5 min-w-5 rounded-[.25rem] px-[calc(--spacing(1)-1px)] text-xs leading-none sm:h-4 sm:min-w-4 sm:text-[.625rem]",
  default: "h-5.5 min-w-5.5 px-[calc(--spacing(1)-1px)] text-sm sm:h-4.5 sm:min-w-4.5 sm:text-xs",
  lg: "h-6.5 min-w-6.5 px-[calc(--spacing(1.5)-1px)] text-base sm:h-5.5 sm:min-w-5.5 sm:text-sm",
  control:
    "h-7 min-w-7 rounded-[var(--control-radius)] px-[calc(--spacing(2)-1px)] text-sm sm:h-6 sm:min-w-6 sm:text-xs",
};

export const badgeClass = (
  options: {
    readonly variant?: BadgeVariant | undefined;
    readonly size?: BadgeSize | undefined;
  } = {},
) => `${BASE} ${SIZES[options.size ?? "default"]} ${VARIANTS[options.variant ?? "outline"]}`;

/** A small label. Chain children on the returned `<span>`. */
export const Badge = <M>(
  h: Html.H<M>,
  options: {
    readonly variant?: BadgeVariant | undefined;
    readonly size?: BadgeSize | undefined;
    readonly weight?: "normal" | undefined;
    /** Lets a long label give way in a row: it shrinks and starts its text at the left. */
    readonly shrink?: boolean | undefined;
  } = {},
) =>
  h.span
    .attr("data-slot", "badge")
    .class(
      mergeClasses(
        badgeClass(options),
        options.weight === "normal" && "font-normal",
        options.shrink === true && "min-w-0 shrink justify-start",
      ),
    );
