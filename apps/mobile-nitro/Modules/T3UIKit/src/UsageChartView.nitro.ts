import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/UsageChartView";

/**
 * Native interactive stacked-bar usage chart (Swift Charts on iOS, Canvas on Android)
 * with drag/touch scrubbing and selection haptics.
 */
@iOS({ language: "swift", implementation: { className: "HybridUsageChartView" } })
@Android({ language: "kotlin", implementation: { className: "HybridUsageChartView" } })
export declare class UsageChartView extends View {
  public constructor();
  /**
   * JSON array of buckets: `[{ day: string, total: number, segments: [{ provider: string, value: number, color: string }] }]`.
   */
  dataJson: string;
  /** Hex color for the vertical scrub indicator rule line. */
  ruleColor: string;
  /** Called with the 0-based bucket index while scrubbing, or `-1` when the touch ends. */
  setOnSelectIndex(listener: ((index: number) => void) | undefined): void;
}
