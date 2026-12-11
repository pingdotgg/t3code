import type { SharedValue } from "react-native-reanimated";

export interface SegmentedControlProps<Value extends number | string> {
  readonly options: readonly {
    readonly value: Value;
    readonly label: string;
    readonly accessibilityLabel?: string;
  }[];
  readonly selected: Value;
  readonly onSelect: (value: Value) => void;
  /**
   * The selected index, for callers that restyle from it on the UI thread. On Android a tap
   * writes it in the frame the finger lifts, before `onSelect` reaches JS.
   */
  readonly selection?: SharedValue<number>;
  /** Compact uses a 32-point capsule; default uses 36 points on iOS and 40 on Android. */
  readonly size?: "default" | "compact";
  readonly variant?: "standalone" | "card";
  readonly role?: "tab" | "button";
  readonly className?: string;
}
