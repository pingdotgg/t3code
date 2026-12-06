import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import {
  formatLinearGradientCss,
  type SurfaceShadowToken,
  type SurfaceTokens,
} from "@t3tools/shared/mobileSurfaceStyle";

export function surfaceShadowStyle(shadow: SurfaceShadowToken | null): ViewStyle | undefined {
  if (shadow === null) return undefined;
  return {
    shadowColor: shadow.color,
    shadowOffset: { width: 0, height: shadow.offsetY },
    shadowOpacity: shadow.opacity,
    shadowRadius: shadow.radius,
    elevation: shadow.elevation,
  };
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
 * Renders a surface with its style's drop shadow, 1px vertical gradient rim, vertical fill
 * gradient, and optional inset top specular edge. Uses plain Views so Android keeps CSS gradients.
 */
export function SurfaceFrame(props: {
  readonly tokens: SurfaceTokens;
  readonly borderRadius: number;
  readonly rimWidth?: number;
  readonly className?: string;
  readonly contentClassName?: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly contentStyle?: StyleProp<ViewStyle>;
  readonly children: ReactNode;
}) {
  const { tokens, borderRadius } = props;
  const rimWidth = props.rimWidth ?? 1;
  const hasGradientRim = tokens.rimColors !== null;
  const hasSolidBorder = !hasGradientRim && tokens.borderColor !== "transparent";
  const rimGradient = surfaceRimBackgroundImage(tokens);
  const fillGradient = surfaceFillBackgroundImage(tokens);
  const shadow = surfaceShadowStyle(tokens.shadow);
  const innerRadius = hasGradientRim ? Math.max(0, borderRadius - rimWidth) : borderRadius;

  const face = (
    <View
      className={props.contentClassName}
      style={[
        {
          borderRadius: innerRadius,
          overflow: "hidden",
          backgroundColor: tokens.backgroundColor,
          ...(fillGradient ? { experimental_backgroundImage: fillGradient } : {}),
          ...(hasSolidBorder
            ? {
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: tokens.borderColor,
              }
            : {}),
        },
        props.contentStyle,
      ]}
    >
      {props.children}
      {tokens.topHighlightColor ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: StyleSheet.hairlineWidth,
            backgroundColor: tokens.topHighlightColor,
          }}
        />
      ) : null}
    </View>
  );

  if (!hasGradientRim) {
    return (
      <View
        className={props.className}
        style={[
          { borderRadius },
          shadow ? { backgroundColor: tokens.backgroundColor } : undefined,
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
      style={[{ borderRadius, backgroundColor: tokens.backgroundColor }, shadow, props.style]}
    >
      <View
        style={{
          borderRadius,
          padding: rimWidth,
          ...(rimGradient
            ? { experimental_backgroundImage: rimGradient }
            : { backgroundColor: tokens.borderColor }),
        }}
      >
        {face}
      </View>
    </View>
  );
}
