import { makeLiveTextAtomFamily } from "@t3tools/client-runtime/state/live-text";

import { isAppActive, subscribeAppState } from "../lib/appState";

/** The streamed text of `source`, paced for a row to draw and held while the app is away. */
export const liveTextAtom = makeLiveTextAtomFamily({
  isActive: isAppActive,
  subscribe: subscribeAppState,
});
