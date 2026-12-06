import * as Haptics from "expo-haptics";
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

// Fold only when opening at least doubles what is on screen, matching web's useTallEnoughToFold.
const isTallEnoughToFold = (height: number) => height >= FOLDED_HEIGHT * 2;

export function CollapsibleUserMessageBody(props: {
  readonly collapsible: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly bubbleColor: ColorValue;
  readonly children: ReactNode;
}) {
  const gradientId = `user-message-fade-${useId().replaceAll(":", "")}`;
  const contentRef = useRef<ViewInstance>(null);
  const [tallEnough, setTallEnough] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fold depends on the rendered height; measuring before paint avoids one unfolded frame
  useLayoutEffect(() => {
    const height = contentRef.current?.getBoundingClientRect().height;
    if (height !== undefined) setTallEnough(isTallEnoughToFold(height));
  }, []);
  const canCollapse = props.collapsible && tallEnough;
  const collapsed = canCollapse && !props.expanded;

  return (
    <View>
      <View style={collapsed ? { maxHeight: FOLDED_HEIGHT, overflow: "hidden" } : undefined}>
        <View
          ref={contentRef}
          onLayout={(event: LayoutChangeEvent) => {
            // Folded, Yoga reports the clipped height, which would read as short and unfold it in a loop.
            if (!collapsed) setTallEnough(isTallEnoughToFold(event.nativeEvent.layout.height));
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
          onPress={() => {
            void Haptics.selectionAsync();
            props.onToggle();
          }}
          className="mt-1.5 min-h-[44px] items-end justify-center active:opacity-70"
        >
          <Text className="font-t3-medium text-xs text-user-bubble-foreground-muted">
            {props.expanded ? <T>Show less</T> : <T>Show full message</T>}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
