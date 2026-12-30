import type { ReactNode } from "react";
import { Platform } from "nitro-ui-core";
import { isLiquidGlassSupported, LiquidGlassView } from "nitro-ui-glass";
import { View, type ViewProps } from "nitro-ui-renderer";

import { useTheme } from "./theme.ts";

export const usesIOSGlassFallback = Platform.OS === "ios" && !isLiquidGlassSupported;

/**
 * apps/mobile's floating glass: Liquid Glass on iOS 26+, else the theme's glass fallback with a rim.
 * `interactive` gives tappable glass UIKit's press response.
 */
export function GlassSurface(props: {
  readonly cornerRadius: number;
  readonly interactive?: boolean;
  readonly layout?: ViewProps["layout"];
  readonly children?: ReactNode;
}) {
  const theme = useTheme();
  if (isLiquidGlassSupported) {
    return (
      <LiquidGlassView
        interactive={props.interactive ?? false}
        style={{ cornerRadius: props.cornerRadius }}
        layout={props.layout}
      >
        {props.children}
      </LiquidGlassView>
    );
  }
  return (
    <View
      layout={{ ...props.layout, borderWidth: 1 }}
      style={{
        background: theme.glassFallback,
        borderColor: theme.border,
        cornerRadius: props.cornerRadius,
      }}
    >
      {props.children}
    </View>
  );
}
