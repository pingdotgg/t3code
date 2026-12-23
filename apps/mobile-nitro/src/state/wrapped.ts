import { useAtomValue } from "@effect/atom-react";
import { createWrappedViewAtom } from "@t3tools/client-runtime/state/wrapped";

import { wrappedSources } from "./wrappedPreload.ts";

const wrappedViewAtom = createWrappedViewAtom(wrappedSources);

const TIME_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function useWrapped() {
  return useAtomValue(wrappedViewAtom(TIME_ZONE));
}
