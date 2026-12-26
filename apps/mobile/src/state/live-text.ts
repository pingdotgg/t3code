import { makeLiveTextAtomFamily } from "@t3tools/client-runtime/state/live-text";

import { isAppActive, subscribeAppState } from "../lib/appState";

/** The streamed text of `source`, held while the app is not active. */
export const liveTextAtom = makeLiveTextAtomFamily({
  isActive: isAppActive,
  subscribe: (onChange) => subscribeAppState(() => onChange(isAppActive())),
});
