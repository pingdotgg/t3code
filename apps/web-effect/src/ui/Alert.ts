import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

import { mergeClasses } from "./internal.ts";

// Mirrors apps/web/src/components/ui/alert.tsx. `default` and `sm` are the compact densities
// settings use; `lg` is apps/web's own default, laid out with `AlertLayout`.

export type AlertVariant = "default" | "error" | "warning" | "success" | "info";

const ALERT_VARIANTS: Record<AlertVariant, string> = {
  default: "border-border bg-card text-muted-foreground [&_svg]:text-muted-foreground",
  error:
    "border-error/30 bg-error-surface text-error [&_[data-slot=alert-description]]:text-error/80 [&_svg]:text-error",
  warning:
    "border-warning/32 bg-warning-surface text-warning [&_[data-slot=alert-description]]:text-warning/80 [&_svg]:text-warning",
  success: "border-success/30 bg-success/10 text-success-foreground [&_svg]:text-success",
  info: "border-info/32 bg-info/4 text-foreground [&_svg]:text-info",
};

// apps/web's alertVariants at its default size.
const ALERT_LG_VARIANTS: Record<AlertVariant, string> = {
  default: "bg-transparent text-card-foreground dark:bg-input/32 [&_svg]:text-muted-foreground",
  error:
    "border-error/32 bg-error-surface text-error-foreground [&_[data-slot=alert-description]]:text-error-foreground/80 [&_svg]:text-error",
  warning:
    "border-warning/32 bg-warning-surface text-warning-foreground [&_[data-slot=alert-description]]:text-warning-foreground/80 [&_svg]:text-warning",
  success: "border-success/32 bg-success/4 text-card-foreground [&_svg]:text-success",
  info: "border-info/32 bg-info/4 text-card-foreground [&_svg]:text-info",
};

const ALERT_SIZES = {
  default: "rounded-xl px-4 py-2.5 text-xs",
  sm: "rounded-lg px-3 py-2 text-xs",
  lg: "rounded-xl px-3.5 py-3 text-sm",
  /** A timeline card's padding, as an approval request uses. */
  card: "rounded-xl p-4 text-xs",
} as const;

/**
 * A callout. `error` announces itself as an alert, the others as a status. Chain the text, or
 * `AlertTitle` / `AlertDescription`, and an action as children. `plainText` keeps the variant's
 * border and surface but writes in the foreground colour, as a confirm question does.
 */
export const Alert = <M>(
  h: Html.H<M>,
  options: {
    readonly variant?: AlertVariant;
    readonly size?: keyof typeof ALERT_SIZES;
    readonly plainText?: boolean | undefined;
  } = {},
) => {
  const variant = (options.size === "lg" ? ALERT_LG_VARIANTS : ALERT_VARIANTS)[
    options.variant ?? "default"
  ];
  return h.div
    .attr("role", options.variant === "error" ? "alert" : "status")
    .attr("data-slot", "alert")
    .attr("data-variant", options.variant ?? "default")
    .class(
      "relative border",
      ALERT_SIZES[options.size ?? "default"],
      options.plainText ? mergeClasses(variant, "text-foreground") : variant,
    );
};

/**
 * apps/web's Alert body: an optional icon column, the title/description column and an optional
 * action, centred or aligned to the first line.
 */
export const AlertLayout = <M>(
  h: Html.H<M>,
  options: {
    readonly icon?: View.Content<M>;
    readonly content: View.Children<M, never>;
    readonly action?: View.Content<M>;
    readonly alignment?: "center" | "first-line";
  },
) => {
  const firstLine = options.alignment === "first-line";
  return h.div
    .class(
      [
        "flex gap-2",
        firstLine ? "items-start" : "items-center",
        firstLine && options.action ? "min-h-7 pt-1 sm:min-h-6 sm:pt-0.5" : "",
      ]
        .filter(Boolean)
        .join(" "),
    )
    .children(
      options.icon
        ? h.div
            .class(
              firstLine
                ? "flex h-lh w-4 shrink-0 items-center justify-center [&>svg]:size-4"
                : "flex size-4 shrink-0 items-center justify-center [&>svg]:size-full",
            )
            .children(options.icon)
        : null,
      h.div.class("flex min-w-0 flex-1 flex-col gap-0.5").children(...options.content),
      options.action
        ? h.div
            .class(
              firstLine
                ? "flex h-lh shrink-0 items-center self-start"
                : "flex shrink-0 items-center self-center",
            )
            .children(options.action)
        : null,
    );
};

export const AlertTitle = <M>(h: Html.H<M>) =>
  h.div.attr("data-slot", "alert-title").class("font-medium");

export const AlertDescription = <M>(h: Html.H<M>) =>
  h.div.attr("data-slot", "alert-description").class("text-muted-foreground");
