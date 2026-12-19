import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType } from "react";
import { Platform, type ViewProps } from "react-native";

export interface TactileInkStrokeEventPayload {
  readonly x: number;
  readonly y: number;
  readonly timestamp: number;
  readonly pressure?: number | null | undefined;
}

export interface TactileInkSurfaceNativeProps extends ViewProps {
  readonly enabled?: boolean;
  readonly hapticsEnabled?: boolean;
  readonly onStrokeBegin?: (event: { readonly nativeEvent: TactileInkStrokeEventPayload }) => void;
  readonly onStrokeMove?: (event: { readonly nativeEvent: TactileInkStrokeEventPayload }) => void;
  readonly onStrokeEnd?: (event: { readonly nativeEvent: TactileInkStrokeEventPayload }) => void;
  readonly onStrokeCancel?: () => void;
}

interface TactileInkModule {
  playPreviewTap(): void;
  stopHaptics(): void;
}

const native =
  Platform.OS === "ios" ? requireOptionalNativeModule<TactileInkModule>("T3TactileInk") : null;
let surface: ComponentType<TactileInkSurfaceNativeProps> | null | undefined;

export function getTactileInkSurfaceView(): ComponentType<TactileInkSurfaceNativeProps> | null {
  if (!native) return null;
  if (surface === undefined) {
    try {
      surface = requireNativeView<TactileInkSurfaceNativeProps>("T3TactileInk");
    } catch {
      surface = null;
    }
  }
  return surface;
}

export function playTactileInkPreviewTap(): void {
  native?.playPreviewTap();
}

export function stopTactileInkHaptics(): void {
  native?.stopHaptics();
}
