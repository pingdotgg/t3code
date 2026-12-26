import { T3_WORDMARK_PATH, WRAPPED_START as START } from "@t3tools/client-runtime/state/wrapped";
import { View } from "react-native";
import Svg, { Defs, G, LinearGradient, Mask, Path, Rect, Stop } from "react-native-svg";

/** The T3 on its own reflection. */
export function T3Reflection({ width }: { readonly width: number }) {
  const mark = Math.min(300, Math.round(width * 0.74));
  const height = Math.round((mark * 56.96) / 94.3941);
  const depth = Math.round(height * 0.86);
  return (
    <View>
      <View style={{ paddingHorizontal: 24 }}>
        <Svg width={mark} height={height} viewBox="15.5309 37 94.3941 56.96">
          <Path d={T3_WORDMARK_PATH} fill={START.accent} />
        </Svg>
      </View>
      <View
        style={{
          borderTopWidth: 3,
          borderTopColor: START.accent,
          experimental_backgroundImage: `linear-gradient(${START.water}, ${START.bg} 85%)`,
          paddingHorizontal: 24,
          height: depth,
          overflow: "hidden",
        }}
      >
        <Svg width={mark} height={height} viewBox="15.5309 37 94.3941 56.96">
          <Defs>
            <LinearGradient id="depth" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor="#fff" stopOpacity="0.42" />
              <Stop offset="0.72" stopColor="#fff" stopOpacity="0" />
            </LinearGradient>
            <Mask id="fade">
              <Rect x="0" y="37" width="130" height="57" fill="url(#depth)" />
            </Mask>
          </Defs>
          <G mask="url(#fade)">
            <Path
              d={T3_WORDMARK_PATH}
              fill={START.accent}
              transform="translate(0, 130.96) scale(1, -1)"
            />
          </G>
        </Svg>
      </View>
    </View>
  );
}
