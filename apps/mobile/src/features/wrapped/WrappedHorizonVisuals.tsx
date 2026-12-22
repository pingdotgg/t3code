import { T } from "gt-react-native";
import { View } from "react-native";
import Svg, { Defs, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";

const T3_WORDMARK_PATH =
  "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";

export const PALETTE = {
  ink: "#0B0D12",
  indigo: "#818CF8",
} as const;

export function wrappedShellPalette(appearance: "light" | "dark") {
  if (appearance === "light") {
    return {
      bg: "#F3F0E8",
      ink: "#0E1015",
      dim: "rgba(14,16,21,0.64)",
      muted: "rgba(14,16,21,0.38)",
      ready: "rgba(14,16,21,0.85)",
      accent: "#4F46E5",
      statusBar: "dark-content" as const,
    };
  }
  return {
    bg: "#0B0D12",
    ink: "#F4EFE6",
    dim: "rgba(244,239,230,0.68)",
    muted: "rgba(244,239,230,0.42)",
    ready: "rgba(244,239,230,0.88)",
    accent: "#818CF8",
    statusBar: "light-content" as const,
  };
}

export function T3HorizonCover({
  year,
  width = 320,
  appearance = "dark",
}: {
  readonly year: number;
  readonly width?: number;
  readonly appearance?: "light" | "dark";
}) {
  const isLight = appearance === "light";
  const shell = wrappedShellPalette(appearance);
  const markW = Math.min(220, Math.round(width * 0.62));
  const markH = Math.round((markW * 56.96) / 94.3941);
  const reflH = Math.round(markH * 0.82);

  return (
    <View style={{ width: "100%" }}>
      <View style={{ paddingHorizontal: 24, marginBottom: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
          <Text
            style={{
              color: shell.ink,
              fontSize: 28,
              fontWeight: "600",
              letterSpacing: -0.6,
            }}
          >
            <T>Code Wrapped</T>
          </Text>
          <Text
            style={{
              color: shell.accent,
              fontSize: 28,
              fontWeight: "600",
              letterSpacing: -0.6,
            }}
          >
            {year}
          </Text>
        </View>
      </View>

      <View style={{ paddingHorizontal: 24 }}>
        <Svg width={markW} height={markH} viewBox="15.5309 37 94.3941 56.96">
          <Path d={T3_WORDMARK_PATH} fill={shell.ink} />
        </Svg>
      </View>

      <View style={{ height: 1.5, backgroundColor: shell.accent, width: "100%" }} />

      <View style={{ width: "100%", height: reflH + 24, overflow: "hidden" }}>
        <Svg
          width="100%"
          height={reflH + 24}
          viewBox={`0 0 360 ${reflH + 24}`}
          preserveAspectRatio="none"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        >
          <Defs>
            <LinearGradient id="horizonGlow" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor="#4F46E5" stopOpacity={isLight ? "0.18" : "0.46"} />
              <Stop
                offset="0.55"
                stopColor={isLight ? "#6366F1" : "#312E81"}
                stopOpacity={isLight ? "0.08" : "0.22"}
              />
              <Stop offset="1" stopColor={shell.bg} stopOpacity="0" />
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="360" height={reflH + 24} fill="url(#horizonGlow)" />
        </Svg>

        <View style={{ paddingHorizontal: 24, opacity: isLight ? 0.24 : 0.32 }}>
          <Svg
            width={markW}
            height={reflH}
            viewBox="15.5309 37 94.3941 56.96"
            preserveAspectRatio="none"
          >
            <Defs>
              <LinearGradient id="t3Refl" x1="0" y1="1" x2="0" y2="0">
                <Stop
                  offset="0"
                  stopColor={isLight ? "#312E81" : "#F4EFE6"}
                  stopOpacity={isLight ? "0.7" : "0.85"}
                />
                <Stop offset="0.7" stopColor={shell.accent} stopOpacity="0.18" />
                <Stop offset="1" stopColor={shell.bg} stopOpacity="0" />
              </LinearGradient>
            </Defs>
            <G transform="translate(0, 130.96) scale(1, -1)">
              <Path d={T3_WORDMARK_PATH} fill="url(#t3Refl)" />
            </G>
          </Svg>
        </View>
      </View>
    </View>
  );
}
