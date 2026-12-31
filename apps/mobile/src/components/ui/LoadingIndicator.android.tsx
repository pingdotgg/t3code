import { requireNativeView } from "expo";
import { processColor, type ColorValue, type ViewProps } from "react-native";

interface NativeLoadingIndicatorProps extends ViewProps {
  readonly linear: boolean;
  readonly color: number;
  readonly trackColor: number;
}

const NativeLoadingIndicator = requireNativeView<NativeLoadingIndicatorProps>("T3LoadingIndicator");

function nativeColor(value: ColorValue | undefined) {
  const color = processColor(value);
  return typeof color === "number" ? color : 0;
}

/**
 * Material's loading indicator, stepped. @expo/ui's redraws on every display refresh.
 */
export function LoadingIndicator(props: { readonly size: number; readonly color: ColorValue }) {
  return (
    <NativeLoadingIndicator
      linear={false}
      color={nativeColor(props.color)}
      trackColor={0}
      style={{ width: props.size, height: props.size }}
    />
  );
}

/** Material's indeterminate progress bar, stepped like LoadingIndicator. */
export function LinearLoadingIndicator(props: {
  readonly color: ColorValue;
  readonly trackColor: ColorValue;
}) {
  return (
    <NativeLoadingIndicator
      linear
      color={nativeColor(props.color)}
      trackColor={nativeColor(props.trackColor)}
      style={{ width: "100%", height: 4 }}
    />
  );
}
