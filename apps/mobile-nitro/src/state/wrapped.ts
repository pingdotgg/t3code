import { useAtomValue } from "@effect/atom-react";
import { createWrappedViewAtom } from "@t3tools/client-runtime/state/wrapped";

import { environmentPresentations } from "./environments.ts";
import { environmentSession, serverEnvironment } from "./server.ts";

const wrappedViewAtom = createWrappedViewAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  server: serverEnvironment,
});

export function useWrapped(year: number, timeZone: string) {
  return useAtomValue(wrappedViewAtom(year, timeZone));
}
