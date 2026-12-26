import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/SwitchView";

/**
 * UISwitch on iOS and Material 3's switch on Android. A new `value` animates once the switch is on
 * screen. The listener hears only what the user did, and the switch keeps showing that until
 * `value` is set again.
 */
@iOS({ language: "swift", implementation: { className: "HybridSwitchView" } })
@Android({ language: "kotlin", implementation: { className: "HybridSwitchView" } })
export declare class SwitchView extends View {
  public constructor();
  value: boolean;
  disabled: boolean;
  /** False where the row around it takes the taps, or while a change is being saved. */
  handlesTouches: boolean;
  accessibilityTitle: string;
  /** The track while on. */
  trackColor: string;
  /** Android only: the thumb while on, and the track and thumb while off. */
  thumbColor: string;
  offTrackColor: string;
  offThumbColor: string;
  /** iOS only: "light" or "dark", for the track while off. */
  appearance: string;
  setOnChange(listener: ((value: boolean) => void) | undefined): void;
}
