import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { Platform } from "nitro-ui-core";
import {
  GestureRecognizerState,
  LongPressGestureRecognizer,
  TapGestureRecognizer,
  View,
  type ViewProps,
} from "nitro-ui-renderer";

// Long enough that a scroll moves past `allowableMovement` first, so flicks never count as a press.
const PRESS_START_SECONDS = 0.05;
const LONG_PRESS_SECONDS = 0.5;

/**
 * Calls `onPress` on tap. `onPressStart` fires once a finger rests 50 ms and lifting presses; only
 * one recognizer wins, so a press never fires twice. `onPressCancel` follows a start that did not
 * press, `onLongPress` replaces the press after half a second. `disabled` fires nothing.
 */
interface PressHandlers {
  readonly onPress: () => void;
  readonly onPressStart?: () => void;
  readonly onPressCancel?: () => void;
  readonly onLongPress?: () => void;
  readonly enabled: boolean;
}

export function Pressable(
  props: Omit<ViewProps, "gestureRecognizers"> & {
    readonly onPress: () => void;
    readonly onPressStart?: () => void;
    readonly onPressCancel?: () => void;
    readonly onLongPress?: () => void;
    readonly disabled?: boolean;
    readonly children?: ReactNode;
  },
) {
  const { onPress, onPressStart, onPressCancel, onLongPress, disabled, ...viewProps } = props;
  const enabled = disabled !== true;
  const handlers = useRef<PressHandlers>({
    onPress,
    onPressStart,
    onPressCancel,
    onLongPress,
    enabled,
  });
  useLayoutEffect(() => {
    handlers.current = { onPress, onPressStart, onPressCancel, onLongPress, enabled };
  });
  const observesStart = onPressStart !== undefined;
  const observesLongPress = onLongPress !== undefined;
  // Android draws the pressed ripple natively for enabled recognizers only. A disabled one still
  // takes the touch, so it never reaches a parent; iOS keeps them enabled for the same reason.
  const recognizersEnabled = Platform.OS !== "android" || enabled;
  const gestureRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.isEnabled = recognizersEnabled;
    tap.onTap = () => {
      if (handlers.current.enabled) handlers.current.onPress();
    };
    if (observesLongPress) {
      const longPress = new LongPressGestureRecognizer();
      longPress.isEnabled = recognizersEnabled;
      longPress.minimumPressDuration = LONG_PRESS_SECONDS;
      // Android dispatches release to the tap first, even after the long press has fired.
      if (Platform.OS === "android") {
        tap.gestureRecognizerShouldBegin = () =>
          longPress.state !== GestureRecognizerState.Began &&
          longPress.state !== GestureRecognizerState.Changed;
      }
      longPress.onLongPress = (recognizer) => {
        if (recognizer.state === GestureRecognizerState.Began && handlers.current.enabled) {
          handlers.current.onLongPress?.();
        }
      };
      return [tap, longPress];
    }
    if (!observesStart) return [tap];
    const hold = new LongPressGestureRecognizer();
    hold.isEnabled = recognizersEnabled;
    hold.minimumPressDuration = PRESS_START_SECONDS;
    hold.onLongPress = (recognizer) => {
      switch (recognizer.state) {
        case GestureRecognizerState.Began:
          if (handlers.current.enabled) handlers.current.onPressStart?.();
          break;
        case GestureRecognizerState.Ended:
          if (handlers.current.enabled) handlers.current.onPress();
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          handlers.current.onPressCancel?.();
          break;
      }
    };
    return [tap, hold];
  }, [observesStart, observesLongPress, recognizersEnabled]);
  return <View {...viewProps} gestureRecognizers={gestureRecognizers} />;
}
