import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/SliderView";

@iOS({ language: "swift", implementation: { className: "HybridSliderView" } })
@Android({ language: "kotlin", implementation: { className: "HybridSliderView" } })
export declare class SliderView extends View {
  public constructor();
  min: number;
  max: number;
  step: number;
  value: number;
  label: string;
  valueLabel: string;
  tint: string;
  /** Commits a completed drag or a single accessibility or keyboard adjustment. */
  setOnChange(listener: ((value: number) => void) | undefined): void;
}
