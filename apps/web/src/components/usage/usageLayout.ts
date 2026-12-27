import { cn } from "~/lib/utils";

/**
 * The page's one grid: names and figures on the left, and everything drawn (plot, share bars, limit
 * meters) starting on the same line at 22.5rem. The 4.5rem gap holds the plot's axis labels.
 */
export const USAGE_GRID = "grid gap-x-18 gap-y-4 @4xl/usage-page:grid-cols-[18rem_minmax(0,1fr)]";

/** A table's first column, as wide as the grid's first column and gap, so it ends on the same line. */
export const USAGE_NAME_COLUMN = "@4xl/usage-page:w-90";

/** A chart's value labels. USAGE_PLOT_INSET is this column plus USAGE_AXIS_GAP. */
export const USAGE_AXIS_COLUMN = "w-12 shrink-0";
export const USAGE_AXIS_GAP = "gap-2";
/** Lines up what sits above or below a plot with the plot rather than its value labels. */
export const USAGE_PLOT_INSET = "ms-14";
/** Pulls a chart into the grid gap so the plot, not its value labels, starts on the shared line. */
export const USAGE_CHART_PULL = "@4xl/usage-page:-ms-14";

export function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}
