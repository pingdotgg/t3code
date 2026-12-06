import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { themeColorWithAlpha } from "../../lib/mobileTheme";

const RING_SIZE = 28;
const STROKE_WIDTH = 2.4;
const CENTER = RING_SIZE / 2;
const RADIUS = (RING_SIZE - STROKE_WIDTH) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

function colorOf(style: ReturnType<typeof useResolveClassNames>): string {
  return String((StyleSheet.flatten(style) as Record<string, unknown>).color ?? "transparent");
}

export function ThreadHeaderUsageRing(props: {
  readonly percent: number;
  readonly windowLabel: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const foreground = colorOf(useResolveClassNames("text-header-foreground"));
  const normalArc = colorOf(useResolveClassNames("text-update-foreground"));
  const warningArc = colorOf(useResolveClassNames("text-warning-foreground"));
  const dangerArc = colorOf(useResolveClassNames("text-danger-foreground"));
  const clamped = Math.round(Math.max(0, Math.min(100, props.percent)));
  const dashOffset = CIRCUMFERENCE * (1 - clamped / 100);
  const trackColor = themeColorWithAlpha(foreground, 0.22);
  const arcColor = clamped >= 90 ? dangerArc : clamped >= 75 ? warningArc : normalArc;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${gt("Usage limits")}: ${props.windowLabel}, ${clamped}%`}
      hitSlop={6}
      onPress={props.onPress}
      style={({ pressed }) => [styles.button, pressed && styles.pressed]}
    >
      <View style={styles.ringBox}>
        <Svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}>
          <Circle
            cx={CENTER}
            cy={CENTER}
            r={RADIUS}
            stroke={trackColor}
            strokeWidth={STROKE_WIDTH}
            fill="none"
          />
          {clamped > 0 ? (
            <Circle
              cx={CENTER}
              cy={CENTER}
              r={RADIUS}
              stroke={arcColor}
              strokeWidth={STROKE_WIDTH}
              strokeDasharray={CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
              rotation={-90}
              origin={`${CENTER}, ${CENTER}`}
              fill="none"
            />
          ) : null}
        </Svg>
        <View style={styles.labelOverlay} pointerEvents="none">
          <Text
            numberOfLines={1}
            allowFontScaling={false}
            className="text-header-foreground"
            style={[styles.label, clamped >= 100 ? styles.labelCompact : null]}
          >
            {clamped}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: {
    opacity: 0.6,
  },
  ringBox: {
    width: RING_SIZE,
    height: RING_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  labelOverlay: {
    position: "absolute",
    inset: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    fontSize: 10.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    includeFontPadding: false,
    lineHeight: 12,
    textAlign: "center",
  },
  labelCompact: {
    fontSize: 9,
    letterSpacing: -0.3,
  },
});
