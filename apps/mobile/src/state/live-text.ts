import { makeLiveTextAtomFamily } from "@t3tools/client-runtime/state/live-text";

import { isAppForeground, subscribeAppState } from "../lib/appState";

/** The streamed text of `source`, paced for a row to draw and held while the app is in the background. */
export const liveTextAtom = makeLiveTextAtomFamily({
  isForeground: isAppForeground,
  subscribe: subscribeAppState,
});
