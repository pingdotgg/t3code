import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/SegmentedControlView";

/** Native UISegmentedControl on iOS (supports drag-to-scrub & Liquid Glass) with Android equivalent. */
@iOS({ language: "swift", implementation: { className: "HybridSegmentedControlView" } })
@Android({ language: "kotlin", implementation: { className: "HybridSegmentedControlView" } })
export declare class SegmentedControlView extends View {
  public constructor();
  labels: string[];
  selectedIndex: number;
  apportionsSegmentWidthsByContent: boolean;
  fontSize: number;
  trackColor: string;
  selectedColor: string;
  textColor: string;
  mutedColor: string;
  appearance: string;
  setOnSelectionChange(listener: ((index: number) => void) | undefined): void;
}
