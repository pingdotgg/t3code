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
const MAX_CACHED_FOLD_DECISIONS = 500;

// Fold only when opening at least doubles what is on screen, matching web's useTallEnoughToFold.
const isTallEnoughToFold = (height: number) => height >= FOLDED_HEIGHT * 2;

// Remember fold decisions per message and layout geometry so remounted rows start at their final
// folded height (including the toggle button) instead of shifting scroll when re-entering view.
const foldDecisionCache = new Map<string, boolean>();

interface FoldMeasurement {
  readonly cacheKey: string | null;
  readonly tallEnough: boolean | undefined;
}

function recordFoldHeight(
  cacheKey: string | null,
  widthBucket: number,
  width: number,
  height: number,
  setMeasurement: (updater: (previous: FoldMeasurement) => FoldMeasurement) => void,
): void {
  if (!Number.isFinite(height) || height <= 0) return;
  const nextTallEnough = isTallEnoughToFold(height);
  // A row laid out wider than its key's width still gets its fold; only the cache skips it.
  if (cacheKey !== null && width <= widthBucket + 2) {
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
  readonly foldKey: string | null;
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
    props.foldKey !== null && widthBucket > 0
      ? `${props.foldKey}\0${widthBucket}\0${props.typographyKey}`
      : null;
  const cachedDecision = cacheKey !== null ? foldDecisionCache.get(cacheKey) : undefined;
  const [measurement, setMeasurement] = useState<FoldMeasurement>({
    cacheKey,
    tallEnough: cachedDecision,
  });
  const tallEnough = measurement.cacheKey === cacheKey ? measurement.tallEnough : cachedDecision;
  const canCollapse = props.collapsible && tallEnough === true;
  const collapsed = canCollapse && !props.expanded;
  // Clip unmeasured and folded bodies at FOLDED_HEIGHT with overflow: "scroll" so Yoga clips the
  // outer box without constraining the child's main-axis height; rows never unfold then shrink.
  const clipped = props.collapsible && !props.expanded && tallEnough !== false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fold depends on the rendered height; measuring before paint avoids one unfolded frame
  useLayoutEffect(() => {
    if (!props.collapsible || tallEnough !== undefined) return;
    const rect = contentRef.current?.getBoundingClientRect();
    if (rect !== undefined) {
      recordFoldHeight(cacheKey, widthBucket, rect.width, rect.height, setMeasurement);
    }
  }, [cacheKey, props.collapsible, tallEnough, widthBucket]);

  return (
    <View>
      {/* Measuring unclips this box right after it mounts. Android can then lose a flattened view and
          crash when it clips again (react/react-native#60018, still in 0.89.1). */}
      <View
        collapsable={false}
        style={clipped ? { maxHeight: FOLDED_HEIGHT, overflow: "scroll" } : undefined}
      >
        <View
          ref={contentRef}
          onLayout={(event: LayoutChangeEvent) => {
            if (!props.collapsible) return;
            const { height, width } = event.nativeEvent.layout;
            recordFoldHeight(cacheKey, widthBucket, width, height, setMeasurement);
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
