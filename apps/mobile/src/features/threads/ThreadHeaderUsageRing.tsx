import type { ServerProvider } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { usageRingTouchHandlers } from "../usage/usageLimitsQuickSheet.halo";
import { usageProviderKind, useQuotaColors } from "../usage/usageProviders";

const RING_SIZE = 30;
const STROKE_WIDTH = 2.6;
const CENTER = RING_SIZE / 2;
const RADIUS = (RING_SIZE - STROKE_WIDTH) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

function colorOf(style: ReturnType<typeof useResolveClassNames>): string {
  return String((StyleSheet.flatten(style) as Record<string, unknown>).color ?? "transparent");
}

export function ThreadHeaderUsageRing(props: {
  /** Remaining quota percentage (0-100). */
  readonly percent: number | null;
  readonly windowLabel?: string | undefined;
  readonly driver?: ServerProvider["driver"] | undefined;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const quotaColors = useQuotaColors();
  const foreground = colorOf(useResolveClassNames("text-header-foreground"));
  const fallbackArc = colorOf(useResolveClassNames("text-update-foreground"));
  const warningArc = colorOf(useResolveClassNames("text-warning-foreground"));
  const dangerArc = colorOf(useResolveClassNames("text-danger-foreground"));
  const providerKind = props.driver ? usageProviderKind(props.driver) : null;
  const normalArc = providerKind ? quotaColors[providerKind] : fallbackArc;
  const clamped =
    props.percent === null ? null : Math.round(Math.max(0, Math.min(100, props.percent)));
  const dashOffset = CIRCUMFERENCE * (1 - (clamped ?? 0) / 100);
  const trackColor = themeColorWithAlpha(foreground, 0.2);
  const arcColor =
    clamped !== null && clamped <= 10
      ? dangerArc
      : clamped !== null && clamped <= 25
        ? warningArc
        : normalArc;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        clamped === null || !props.windowLabel
          ? gt`Usage limits`
          : gt`Usage limits: ${{ label: props.windowLabel }}, ${{ percent: clamped }}% left`
      }
      hitSlop={{ left: 6, right: 6 }}
      onPress={props.onPress}
      {...usageRingTouchHandlers}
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
          {clamped !== null && clamped > 0 ? (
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
            style={[styles.label, clamped !== null && clamped >= 100 ? styles.labelCompact : null]}
          >
            {clamped ?? "–"}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: RING_SIZE + 4,
    height: 44,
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
    fontWeight: "700",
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
