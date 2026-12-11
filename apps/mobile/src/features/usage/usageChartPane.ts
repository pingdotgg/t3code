import type { ChartDataPoint } from "@expo/ui/swift-ui";
import { createContext } from "react";

// Mutable because the Chart prop is.
type Bars = ChartDataPoint[];

/**
 * The bars on screen. Hidden periods' charts draw them, so revealing a period changes its chart's
 * data and Swift Charts animates the change, as it did when every period shared one chart.
 */
export interface ShownBars {
  readonly get: () => Bars | null;
  readonly set: (bars: Bars) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createShownBars(): ShownBars {
  let bars: Bars | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => bars,
    set: (next) => {
      if (next === bars) return;
      bars = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Null outside a period pane, where a chart always draws its own bars. */
export const UsageChartPaneContext = createContext<{
  readonly shown: boolean;
  readonly shownBars: ShownBars;
} | null>(null);
