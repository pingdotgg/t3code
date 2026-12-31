import type { ComponentType } from "react";
import type { ViewProps } from "react-native";

export interface NativeWorkShimmerProps extends ViewProps {
  readonly active: boolean;
  readonly highlightColor: number;
  /** Leading width the highlight leaves alone: an icon with colours of its own. */
  readonly highlightInset: number;
}

/** Android sweeps the highlight over one copy of the row natively. Other platforms mask a second copy. */
export const NativeWorkShimmer: ComponentType<NativeWorkShimmerProps> | null = null;
