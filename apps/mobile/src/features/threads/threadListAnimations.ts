import { LinearTransition, makeMutable, ReduceMotion } from "react-native-reanimated";
import type { LayoutAnimationFunction } from "react-native-reanimated";

import { whenLaunchSettled } from "../../lib/launchSettled";

const animates = makeMutable(false);
void whenLaunchSettled().then(() => {
  animates.value = true;
});

const animate = LinearTransition.duration(180).reduceMotion(ReduceMotion.System).build();

/**
 * Moves rows when the list changes. At launch the list first places its rows by an estimated
 * height, so until the launch settles they go straight to their measured place.
 */
export const THREAD_LIST_ROW_LAYOUT: LayoutAnimationFunction = (values) => {
  "worklet";
  if (animates.value) return animate(values);
  return {
    initialValues: {
      originX: values.targetOriginX,
      originY: values.targetOriginY,
      width: values.targetWidth,
      height: values.targetHeight,
    },
    animations: {},
  };
};
