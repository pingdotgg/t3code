import { cn } from "~/lib/utils";

/**
 * The page's one grid: names and figures on the left, and everything drawn (plot, share bars, limit
 * meters) starting on the same line at 22.5rem. The 4.5rem gap holds the plot's axis labels.
 */
export const USAGE_GRID = "grid gap-x-18 gap-y-4 @4xl/usage-page:grid-cols-[18rem_minmax(0,1fr)]";

export function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}
