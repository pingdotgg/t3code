import type { ReactNode } from "react";
import {
  StyleSheet,
  View,
  type BoxShadowValue,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  formatLinearGradientCss,
  type SurfaceShadowToken,
  type SurfaceTokens,
} from "@t3tools/shared/mobileSurfaceStyle";

export function surfaceShadowStyle(
  input: Pick<SurfaceTokens, "shadow" | "shadows"> | SurfaceShadowToken | null,
): ViewStyle | undefined {
  if (input === null) return undefined;
  const layers: ReadonlyArray<SurfaceShadowToken> =
    "offsetY" in input
      ? [input]
      : input.shadows && input.shadows.length > 0
        ? input.shadows
        : input.shadow
          ? [input.shadow]
          : [];
  if (layers.length === 0) return undefined;
  const boxShadow: ReadonlyArray<BoxShadowValue> = layers.map((shadow) => ({
    offsetX: 0,
    offsetY: shadow.offsetY,
    blurRadius: shadow.radius,
    color: shadow.cssColor,
  }));
  return { boxShadow };
}

export function surfaceFillBackgroundImage(tokens: SurfaceTokens): string | undefined {
  const distinct =
    tokens.fillColors.length >= 2 &&
    tokens.fillColors.some((color) => color !== tokens.fillColors[0]);
  return distinct ? formatLinearGradientCss(tokens.fillColors, tokens.fillLocations) : undefined;
}

export function surfaceRimBackgroundImage(tokens: SurfaceTokens): string | undefined {
  return tokens.rimColors ? formatLinearGradientCss(tokens.rimColors) : undefined;
}

/**
 * Renders a surface with its style's drop shadow, 1px vertical gradient rim, and vertical fill
 * gradient. Uses plain Views so Android keeps CSS gradients.
 */
export function SurfaceFrame(props: {
  readonly tokens: SurfaceTokens;
  readonly borderRadius: number;
  readonly rimWidth?: number;
  readonly className?: string;
  readonly contentClassName?: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly contentStyle?: StyleProp<ViewStyle>;
  readonly children?: ReactNode;
}) {
  const { tokens, borderRadius } = props;
  const rimWidth = props.rimWidth ?? 1;
  const hasGradientRim = tokens.rimColors !== null;
  const hasSolidBorder = !hasGradientRim && tokens.borderColor !== "transparent";
  const rimGradient = surfaceRimBackgroundImage(tokens);
  const fillGradient = surfaceFillBackgroundImage(tokens);
  const shadow = surfaceShadowStyle(tokens);
  const innerRadius = hasGradientRim ? Math.max(0, borderRadius - rimWidth) : borderRadius;
  const outerCurve = borderRadius > 0 && borderRadius < 999 ? ("continuous" as const) : undefined;
  const innerCurve = innerRadius > 0 && innerRadius < 999 ? ("continuous" as const) : undefined;

  const face = (
    <View
      className={props.contentClassName}
      style={[
        {
          borderRadius: innerRadius,
          ...(innerCurve ? { borderCurve: innerCurve } : {}),
          overflow: "hidden",
          backgroundColor: tokens.backgroundColor,
          ...(fillGradient ? { experimental_backgroundImage: fillGradient } : {}),
          ...(hasSolidBorder
            ? {
                borderWidth: StyleSheet?.hairlineWidth ?? 1,
                borderColor: tokens.borderColor,
              }
            : {}),
        },
        props.contentStyle,
      ]}
    >
      {props.children}
    </View>
  );

  if (!hasGradientRim) {
    return (
      <View
        className={props.className}
        style={[
          { borderRadius, ...(outerCurve ? { borderCurve: outerCurve } : {}) },
          shadow,
          props.style,
        ]}
      >
        {face}
      </View>
    );
  }

  return (
    <View
      className={props.className}
      style={[
        { borderRadius, ...(outerCurve ? { borderCurve: outerCurve } : {}) },
        shadow,
        props.style,
      ]}
    >
      <View
        style={{
          borderRadius,
          ...(outerCurve ? { borderCurve: outerCurve } : {}),
          padding: rimWidth,
          backgroundColor: rimGradient ? tokens.backgroundColor : tokens.borderColor,
          ...(rimGradient ? { experimental_backgroundImage: rimGradient } : {}),
        }}
      >
        {face}
      </View>
    </View>
  );
}
