import { type ReactNode, useEffectEvent, useRef, useState } from "react";
import type { ViewInstance } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

/** Just before the drag takes over, so that a held row is never pressed as well. */
const HOLD_MS = 300;

/** For the pressables of such a row: a press that lasted this long was meant as a drag. */
export const HELD_ROW_PRESS = { delayLongPress: HOLD_MS - 50, onLongPress: () => {} } as const;

/** A row that holding lifts. Until then a finger that moves scrolls the list. */
export function HoldDragRow(props: {
  readonly enabled: boolean;
  readonly height: number;
  /** How far the row is drawn from its place. */
  readonly offset: number;
  /** Glides to a new offset, for the rows that make room. */
  readonly glides: boolean;
  /** Leaves its place empty while a copy is drawn over the list. */
  readonly hidden?: boolean;
  /** Draws it over the other rows. */
  readonly raised?: boolean;
  readonly onStart: (view: ViewInstance, translation: number) => void;
  readonly onMove: (translation: number) => void;
  readonly onEnd: (translation: number, cancelled: boolean) => void;
  readonly children: ReactNode;
}) {
  const { offset, glides } = props;
  const hidden = props.hidden === true;
  const raised = props.raised === true;
  const view = useRef<ViewInstance | null>(null);
  const onStart = useEffectEvent((translation: number) => {
    if (view.current !== null) props.onStart(view.current, translation);
  });
  const onMove = useEffectEvent((translation: number) => props.onMove(translation));
  const onEnd = useEffectEvent((translation: number, cancelled: boolean) =>
    props.onEnd(translation, cancelled),
  );
  // Built once, as a gesture replaced in the middle of a drag could lose it.
  const [gestures] = useState(() => {
    const pan = () =>
      Gesture.Pan()
        .activateAfterLongPress(HOLD_MS)
        .shouldCancelWhenOutside(false)
        .runOnJS(true)
        .onStart((event) => onStart(event.translationY))
        .onUpdate((event) => onMove(event.translationY))
        .onFinalize((event, success) => onEnd(event.translationY, !success));
    return { on: pan(), off: pan().enabled(false) };
  });
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: glides
          ? withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System })
          : offset,
      },
    ],
    opacity: hidden ? 0 : 1,
    zIndex: raised ? 1 : 0,
  }));
  return (
    <GestureDetector gesture={props.enabled ? gestures.on : gestures.off}>
      <Reanimated.View ref={view} collapsable={false} style={[{ height: props.height }, style]}>
        {props.children}
      </Reanimated.View>
    </GestureDetector>
  );
}
