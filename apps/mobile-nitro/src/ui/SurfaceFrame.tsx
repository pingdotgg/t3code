import type { SurfaceShadowToken, SurfaceTokens } from "@t3tools/shared/mobileSurfaceStyle";
import type { ComponentProps, ReactNode } from "react";
import { View } from "nitro-ui-renderer";

type ViewProps = ComponentProps<typeof View>;
type NitroLayout = NonNullable<ViewProps["layout"]>;
type NitroStyle = NonNullable<ViewProps["style"]>;

function nitroSurfaceBackground(tokens: SurfaceTokens): NitroStyle["background"] {
  const distinct =
    tokens.fillColors.length >= 2 &&
    tokens.fillColors.some((color) => color !== tokens.fillColors[0]);
  if (!distinct) return tokens.backgroundColor;
  return {
    type: "linear-gradient",
    colors: [...tokens.fillColors],
    ...(tokens.fillLocations ? { locations: [...tokens.fillLocations] } : {}),
    start: { x: 0, y: 0 },
    end: { x: 0, y: 1 },
  };
}

function nitroSurfaceRimBackground(tokens: SurfaceTokens): NitroStyle["background"] | undefined {
  if (!tokens.rimColors) return undefined;
  return {
    type: "linear-gradient",
    colors: [...tokens.rimColors],
    start: { x: 0, y: 0 },
    end: { x: 0, y: 1 },
  };
}

function nitroSurfaceBoxShadow(
  shadow: SurfaceShadowToken | null,
): NitroStyle["boxShadow"] | undefined {
  if (shadow === null) return undefined;
  return [
    {
      offsetX: 0,
      offsetY: shadow.offsetY,
      blurRadius: shadow.radius,
      color: shadow.cssColor,
    },
  ];
}

/**
 * Mirrors apps/mobile's SurfaceFrame in Nitro: drop shadow, 1pt vertical gradient rim, vertical
 * surface fill gradient, and optional inset top specular highlight.
 */
export function SurfaceFrame(props: {
  readonly tokens: SurfaceTokens;
  readonly cornerRadius: number;
  readonly rimWidth?: number;
  readonly layout?: NitroLayout;
  readonly contentLayout?: NitroLayout;
  readonly style?: NitroStyle;
  readonly children: ReactNode;
}) {
  const { tokens, cornerRadius } = props;
  const rimWidth = props.rimWidth ?? 1;
  const hasGradientRim = tokens.rimColors !== null;
  const hasSolidBorder = !hasGradientRim && tokens.borderColor !== "transparent";
  const boxShadow = nitroSurfaceBoxShadow(tokens.shadow);
  const innerRadius = hasGradientRim ? Math.max(0, cornerRadius - rimWidth) : cornerRadius;

  const face = (
    <View
      layout={{
        overflow: "hidden",
        ...(hasSolidBorder ? { borderWidth: 1 } : {}),
        ...props.contentLayout,
      }}
      style={{
        cornerRadius: innerRadius,
        background: nitroSurfaceBackground(tokens),
        ...(hasSolidBorder ? { borderColor: tokens.borderColor } : {}),
      }}
    >
      {props.children}
      {tokens.topHighlightColor ? (
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}
          style={{ background: tokens.topHighlightColor }}
        />
      ) : null}
    </View>
  );

  if (!hasGradientRim) {
    return (
      <View
        {...(props.layout ? { layout: props.layout } : {})}
        style={{
          cornerRadius,
          ...(boxShadow ? { background: tokens.backgroundColor, boxShadow } : {}),
          ...props.style,
        }}
      >
        {face}
      </View>
    );
  }

  return (
    <View
      {...(props.layout ? { layout: props.layout } : {})}
      style={{
        cornerRadius,
        background: tokens.backgroundColor,
        ...(boxShadow ? { boxShadow } : {}),
        ...props.style,
      }}
    >
      <View
        layout={{ padding: rimWidth }}
        style={{
          cornerRadius,
          background: nitroSurfaceRimBackground(tokens),
        }}
      >
        {face}
      </View>
    </View>
  );
}
