import { makeMutable } from "react-native-reanimated";

/** Holds while a finger is on a horizontal scroller, so the phone drawer's swipe-open fails instead of taking the scroll. */
export const phoneDrawerTouchBlock = makeMutable(false);
