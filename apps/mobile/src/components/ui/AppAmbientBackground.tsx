import { useId, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from "react-native-svg";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { isMobileStockDark, type MobileThemeVariable } from "../../lib/mobileTheme";
import { AmbientBackdropActiveContext } from "./AmbientSurfaceContext";

export type AppAmbientSurfaceKind = "screen" | "drawer" | "canvas" | "sheet";

const SURFACE_COLOR_VARIABLE: Readonly<Record<AppAmbientSurfaceKind, MobileThemeVariable>> = {
  screen: "--color-screen",
  drawer: "--color-drawer",
  canvas: "--color-thread-canvas",
  sheet: "--color-sheet-solid",
};

export function AppAmbientBackground(props: { readonly surface?: AppAmbientSurfaceKind }) {
  const { themeVariables: colors, themeId, themeAppearance } = useAppearancePreferences();
  const surface = props.surface ?? "screen";
  const id = `app-bg-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const baseColor = colors[SURFACE_COLOR_VARIABLE[surface]];
  const stockDark = isMobileStockDark(themeId, themeAppearance);
  const dark = themeAppearance === "dark";
  const drawer = surface === "drawer";

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, { backgroundColor: baseColor }]}
    >
      {dark ? (
        <Svg width="100%" height="100%">
          <Defs>
            {stockDark ? (
              <LinearGradient
                id={`${id}-canvas`}
                x1="0%"
                y1="0%"
                x2={drawer ? "20%" : "38%"}
                y2="100%"
              >
                <Stop offset={0} stopColor={drawer ? "#151026" : "#1b1127"} />
                <Stop offset={drawer ? 0.58 : 0.57} stopColor={drawer ? "#0f0c1f" : "#110e20"} />
                <Stop offset={1} stopColor={baseColor} />
              </LinearGradient>
            ) : null}
            <RadialGradient id={`${id}-plum`} cx="0%" cy="2%" rx="96%" ry="57%">
              <Stop
                offset={0}
                stopColor={stockDark ? "#772b66" : colors["--color-focus"]}
                stopOpacity={stockDark ? (drawer ? 0.34 : 0.38) : 0.11}
              />
              <Stop
                offset={1}
                stopColor={stockDark ? "#772b66" : colors["--color-focus"]}
                stopOpacity={0}
              />
            </RadialGradient>
            {stockDark ? (
              <RadialGradient id={`${id}-violet`} cx="100%" cy="29%" rx="76%" ry="60%">
                <Stop offset={0} stopColor="#452d7e" stopOpacity={drawer ? 0.2 : 0.23} />
                <Stop offset={1} stopColor="#452d7e" stopOpacity={0} />
              </RadialGradient>
            ) : null}
            {stockDark ? (
              <RadialGradient id={`${id}-accent`} cx="94%" cy="94%" rx="74%" ry="48%">
                <Stop
                  offset={0}
                  stopColor={drawer ? "#343c92" : "#3eadd5"}
                  stopOpacity={drawer ? 0.24 : 0.14}
                />
                <Stop offset={1} stopColor={drawer ? "#343c92" : "#3eadd5"} stopOpacity={0} />
              </RadialGradient>
            ) : null}
          </Defs>
          {stockDark ? <Rect width="100%" height="100%" fill={`url(#${id}-canvas)`} /> : null}
          <Rect width="100%" height="100%" fill={`url(#${id}-plum)`} />
          {stockDark ? <Rect width="100%" height="100%" fill={`url(#${id}-violet)`} /> : null}
          {stockDark ? <Rect width="100%" height="100%" fill={`url(#${id}-accent)`} /> : null}
        </Svg>
      ) : null}
    </View>
  );
}

export function AppAmbientSurface(props: {
  readonly surface?: AppAmbientSurfaceKind;
  readonly children: ReactNode;
}) {
  const { themeAppearance } = useAppearancePreferences();
  return (
    <View className="flex-1">
      <AppAmbientBackground surface={props.surface} />
      <AmbientBackdropActiveContext value={themeAppearance === "dark"}>
        {props.children}
      </AmbientBackdropActiveContext>
    </View>
  );
}
