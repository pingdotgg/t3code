import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { NativeSyntheticEvent, ViewProps } from "react-native";
import type { NativeLayoutMetrics } from "../lib/reserved-regions";

interface ObserverProps extends ViewProps {
  readonly onMetricsChange?: (event: NativeSyntheticEvent<NativeLayoutMetrics>) => void;
}

function resolveObserver() {
  try {
    const module = requireOptionalNativeModule<{
      readonly ViewPrototypes?: { readonly T3NativeControls_LayoutMetrics?: unknown };
    }>("T3NativeControls");
    if (!module?.ViewPrototypes?.T3NativeControls_LayoutMetrics) return null;
    return requireNativeView<ObserverProps>("T3NativeControls", "LayoutMetrics");
  } catch {
    return null;
  }
}
const Observer = resolveObserver();

/** Drops the event's own fields and fixes the key order, which UIKit's dictionary does not keep. */
function metricsOf(event: NativeLayoutMetrics): NativeLayoutMetrics {
  const { top, bottom, left, right } = event.safeArea;
  return {
    width: event.width,
    height: event.height,
    hasHinge: event.hasHinge,
    horizontalSizeClass: event.horizontalSizeClass,
    verticalBarEdge: event.verticalBarEdge,
    safeArea: { top, bottom, left, right },
    reservedRegions: event.reservedRegions.map(({ kind, x, y, width, height }) => ({
      kind,
      x,
      y,
      width,
      height,
    })),
    bottomBarInset: event.bottomBarInset,
  };
}

export function NativeLayoutObserver(props: {
  readonly onChange?: (metrics: NativeLayoutMetrics) => void;
}) {
  return Observer ? (
    <Observer
      pointerEvents="none"
      onMetricsChange={
        props.onChange ? (event) => props.onChange?.(metricsOf(event.nativeEvent)) : undefined
      }
      style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
    />
  ) : null;
}
