import type { ColorValue } from "react-native";
import type { AppSymbolName } from "./AppSymbol";

export interface IconButtonProps {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly variant?: "standard" | "primary" | "tonal" | "danger";
  readonly tintColorClassName?: string;
  /** Android header actions can supply a theme color directly. */
  readonly tintColor?: ColorValue;
  /** Android only. */
  readonly iconScale?: number;
}
