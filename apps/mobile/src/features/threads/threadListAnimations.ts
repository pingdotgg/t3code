import { type LayoutAnimationFunction, makeMutable, withTiming } from "react-native-reanimated";

const ROW_LAYOUT_MS = 180;
// A dismissed row collapses through a React commit, so its scale has to outlive that commit but
// not reach list changes that come later.
const SCALE_LIFETIME_MS = 300;

const rowLayoutScale = makeMutable({ scale: 1, until: 0 });

/** Shortens the row movement that follows a dismissal. Call it on the UI thread. */
export function scaleThreadListRowLayout(scale: number) {
  "worklet";
  rowLayoutScale.value = { scale, until: Date.now() + SCALE_LIFETIME_MS };
}

/** `LinearTransition` with a duration read when each move starts. Follows the system's reduced motion. */
export const THREAD_LIST_ROW_LAYOUT: LayoutAnimationFunction = (values) => {
  "worklet";
  const { scale, until } = rowLayoutScale.value;
  const timing = { duration: ROW_LAYOUT_MS * (Date.now() < until ? scale : 1) };
  return {
    initialValues: {
      originX: values.currentOriginX,
      originY: values.currentOriginY,
      width: values.currentWidth,
      height: values.currentHeight,
    },
    animations: {
      originX: withTiming(values.targetOriginX, timing),
      originY: withTiming(values.targetOriginY, timing),
      width: withTiming(values.targetWidth, timing),
      height: withTiming(values.targetHeight, timing),
    },
  };
};
