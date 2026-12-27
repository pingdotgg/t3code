import { PIPELINE_WORDMARK_BOX, PIPELINE_WORDMARK_PATH } from "@t3tools/shared/pipelineBrand";
import { WRAPPED_START as START } from "@t3tools/client-runtime/state/wrapped";
import { View } from "react-native";
import Svg, { Defs, G, LinearGradient, Mask, Path, Rect, Stop } from "react-native-svg";

/** The T3 on its own reflection. */
export function T3Reflection({ width }: { readonly width: number }) {
  const mark = Math.min(300, Math.round(width * 0.74));
  const { x, y, width: markWidth, height: markHeight } = PIPELINE_WORDMARK_BOX;
  const height = Math.round((mark * markHeight) / markWidth);
  const viewBox = `${x} ${y} ${markWidth} ${markHeight}`;
  const depth = Math.round(height * 0.86);
  return (
    <View>
      <View style={{ paddingHorizontal: 24 }}>
        <Svg width={mark} height={height} viewBox={viewBox}>
          <Path d={PIPELINE_WORDMARK_PATH} fill={START.accent} fillRule="evenodd" />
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
        <Svg width={mark} height={height} viewBox={viewBox}>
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
              d={PIPELINE_WORDMARK_PATH}
              fill={START.accent}
              fillRule="evenodd"
              transform={`translate(0, ${markHeight}) scale(1, -1)`}
            />
          </G>
        </Svg>
      </View>
    </View>
  );
}
