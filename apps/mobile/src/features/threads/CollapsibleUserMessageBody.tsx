import { T } from "gt-react-native";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Pressable,
  View,
  type ColorValue,
  type LayoutChangeEvent,
  type ViewInstance,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { AppText as Text } from "../../components/ui/AppText";

const FOLDED_HEIGHT = 176;
const FOLD_THRESHOLD = FOLDED_HEIGHT * 2;
// Cap unmeasured probes just above the fold threshold so an unmeasured tall message never lays out
// thousands of pixels tall above the viewport before folding, even with Android density rounding.
const PROBE_MAX_HEIGHT = FOLD_THRESHOLD + 8;
const MAX_CACHED_FOLD_DECISIONS = 500;

// Fold only when opening at least doubles what is on screen, matching web's useTallEnoughToFold.
const isTallEnoughToFold = (height: number) => height >= FOLD_THRESHOLD;

// Remember fold decisions per message and layout geometry so remounted rows start folded on frame 0
// instead of laying out tall above the viewport and shifting scroll.
const foldDecisionCache = new Map<string, boolean>();

interface FoldMeasurement {
  readonly cacheKey: string | null;
  readonly tallEnough: boolean | undefined;
}

function recordFoldHeight(
  cacheKey: string | null,
  height: number,
  setMeasurement: (updater: (previous: FoldMeasurement) => FoldMeasurement) => void,
): void {
  if (!Number.isFinite(height) || height <= 0) return;
  const nextTallEnough = isTallEnoughToFold(height);
  if (cacheKey !== null) {
    if (!foldDecisionCache.has(cacheKey) && foldDecisionCache.size >= MAX_CACHED_FOLD_DECISIONS) {
      const oldestKey = foldDecisionCache.keys().next().value;
      if (oldestKey !== undefined) foldDecisionCache.delete(oldestKey);
    }
    foldDecisionCache.set(cacheKey, nextTallEnough);
  }
  setMeasurement((previous) =>
    previous.cacheKey === cacheKey && previous.tallEnough === nextTallEnough
      ? previous
      : { cacheKey, tallEnough: nextTallEnough },
  );
}

export function CollapsibleUserMessageBody(props: {
  readonly foldKey: string;
  readonly availableWidth: number;
  readonly typographyKey: string;
  readonly collapsible: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly bubbleColor: ColorValue;
  readonly children: ReactNode;
}) {
  const gradientId = `user-message-fade-${useId().replaceAll(":", "")}`;
  const contentRef = useRef<ViewInstance>(null);
  const widthBucket =
    Number.isFinite(props.availableWidth) && props.availableWidth > 0
      ? Math.round(props.availableWidth)
      : 0;
  const cacheKey =
    widthBucket > 0 ? `${props.foldKey}\0${widthBucket}\0${props.typographyKey}` : null;
  const cachedDecision = cacheKey !== null ? foldDecisionCache.get(cacheKey) : undefined;
  const [measurement, setMeasurement] = useState<FoldMeasurement>({
    cacheKey,
    tallEnough: cachedDecision,
  });

  if (measurement.cacheKey !== cacheKey) {
    setMeasurement({ cacheKey, tallEnough: cachedDecision });
  }

  const tallEnough = measurement.cacheKey === cacheKey ? measurement.tallEnough : cachedDecision;
  const canCollapse = props.collapsible && tallEnough === true;
  const collapsed = canCollapse && !props.expanded;
  const probing = props.collapsible && !props.expanded && tallEnough === undefined;
  const clipHeight = collapsed ? FOLDED_HEIGHT : probing ? PROBE_MAX_HEIGHT : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fold depends on the rendered height; measuring before paint avoids one unfolded frame
  useLayoutEffect(() => {
    if (collapsed || tallEnough !== undefined) return;
    const height = contentRef.current?.getBoundingClientRect().height;
    if (height !== undefined) recordFoldHeight(cacheKey, height, setMeasurement);
  }, [cacheKey, collapsed, tallEnough]);

  return (
    <View>
      <View
        style={clipHeight !== undefined ? { maxHeight: clipHeight, overflow: "hidden" } : undefined}
      >
        <View
          // Remount on expand so Android MarkdownContainerShadowNode does not reuse a clipped
          // block-slot measurement captured while probing or folded.
          key={props.collapsible && props.expanded ? "expanded" : "clipped"}
          ref={contentRef}
          onLayout={(event: LayoutChangeEvent) => {
            if (collapsed) return;
            const { height, width } = event.nativeEvent.layout;
            if (widthBucket > 0 && width > widthBucket + 2) return;
            recordFoldHeight(cacheKey, height, setMeasurement);
          }}
        >
          {props.children}
        </View>
        {collapsed ? (
          <View pointerEvents="none" className="absolute inset-x-0 bottom-0 h-7">
            <Svg width="100%" height="100%">
              <Defs>
                <LinearGradient id={gradientId} x1="0%" x2="0%" y1="0%" y2="100%">
                  <Stop offset={0} stopColor={props.bubbleColor} stopOpacity={0} />
                  <Stop offset={1} stopColor={props.bubbleColor} stopOpacity={1} />
                </LinearGradient>
              </Defs>
              <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
            </Svg>
          </View>
        ) : null}
      </View>
      {canCollapse ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          onPress={props.onToggle}
          className="mt-1.5 min-h-11 items-end justify-center active:opacity-70"
        >
          <Text className="font-t3-medium text-xs text-user-bubble-foreground-muted">
            {props.expanded ? <T>Show less</T> : <T>Show full message</T>}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
