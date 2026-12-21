import { useAtomValue } from "@effect/atom-react";
import { createWrappedViewAtom } from "@t3tools/client-runtime/state/wrapped";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const WRAPPED_YEAR = 2026;

let cachedWrappedTimeZone: string | null = null;

export function resolveWrappedTimeZone(): string {
  if (cachedWrappedTimeZone === null) {
    cachedWrappedTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  return cachedWrappedTimeZone;
}

export type { EnvironmentWrappedStatus } from "@t3tools/client-runtime/state/wrapped";

const wrappedViewAtom = createWrappedViewAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  server: serverEnvironment,
});

export function useWrapped(year: number, timeZone: string) {
  return useAtomValue(wrappedViewAtom(year, timeZone));
}
