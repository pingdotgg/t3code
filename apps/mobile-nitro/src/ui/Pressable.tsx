import { type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import {
  GestureRecognizerState,
  LongPressGestureRecognizer,
  TapGestureRecognizer,
  View,
  type ViewProps,
} from "react-nitro-renderer";

// Long enough that a scroll moves past `allowableMovement` first, so flicks never count as a press.
const PRESS_START_SECONDS = 0.05;

/**
 * A view that calls `onPress` on tap. With `onPressStart`, a finger resting on it for 50 ms also
 * counts: `onPressStart` fires then, and lifting it presses. UIKit lets only one of the two
 * recognizers win, so a press never fires twice. `onPressCancel` follows a start that did not press.
 */
export function Pressable(
  props: Omit<ViewProps, "gestureRecognizers"> & {
    readonly onPress: () => void;
    readonly onPressStart?: () => void;
    readonly onPressCancel?: () => void;
    readonly children?: ReactNode;
  },
) {
  const { onPress, onPressStart, onPressCancel, ...viewProps } = props;
  const handlers = useRef({ onPress, onPressStart, onPressCancel });
  useLayoutEffect(() => {
    handlers.current = { onPress, onPressStart, onPressCancel };
  });
  const observesStart = onPressStart !== undefined;
  const gestureRecognizers = useCallback(() => {
    const tap = new TapGestureRecognizer();
    tap.onTap = () => handlers.current.onPress();
    if (!observesStart) return [tap];
    const hold = new LongPressGestureRecognizer();
    hold.minimumPressDuration = PRESS_START_SECONDS;
    hold.onLongPress = (recognizer) => {
      switch (recognizer.state) {
        case GestureRecognizerState.Began:
          handlers.current.onPressStart?.();
          break;
        case GestureRecognizerState.Ended:
          handlers.current.onPress();
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          handlers.current.onPressCancel?.();
          break;
      }
    };
    return [tap, hold];
  }, [observesStart]);
  return <View {...viewProps} gestureRecognizers={gestureRecognizers} />;
}
