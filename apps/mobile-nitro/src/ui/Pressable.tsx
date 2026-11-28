import { type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { TapGestureRecognizer, View, type ViewProps } from "react-nitro-renderer";

/** A view that calls `onPress` on tap. The recognizer is created once per view. */
export function Pressable(
  props: Omit<ViewProps, "gestureRecognizers"> & {
    readonly onPress: () => void;
    readonly children?: ReactNode;
  },
) {
  const { onPress, ...viewProps } = props;
  const onPressRef = useRef(onPress);
  useLayoutEffect(() => {
    onPressRef.current = onPress;
  });
  const gestureRecognizers = useCallback(() => {
    const tap = new TapGestureRecognizer();
    tap.onTap = () => onPressRef.current();
    return [tap];
  }, []);
  return <View {...viewProps} gestureRecognizers={gestureRecognizers} />;
}
