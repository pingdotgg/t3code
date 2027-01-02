import {
  delayedStatusDeadline,
  shownDelayedStatus,
  stepDelayedStatus,
} from "@t3tools/client-runtime/delayed-status";
import { useState } from "react";

import { useDeadlinePassed } from "../state/threadList.ts";
import { useAppForeground } from "./screenState.ts";

/** apps/mobile's useDelayedStatus: a status shows once it has lasted, then for a moment at least. */
export function useDelayedStatus<A>(
  statusKey: string,
  status: A | null,
  showDelayMs?: number,
): A | null {
  // The delay starts over when the app is opened, so a brief reconnect then stays hidden too.
  const foreground = useAppForeground();
  const key = foreground ? statusKey : "app-closed";
  const value = foreground ? status : null;
  const [state, setState] = useState(() =>
    stepDelayedStatus<A>(null, { key, value, deadlinePassed: false, showDelayMs }, Date.now),
  );
  const deadlinePassed = useDeadlinePassed(delayedStatusDeadline(state));
  const next = stepDelayedStatus(state, { key, value, deadlinePassed, showDelayMs }, Date.now);
  if (next !== state) setState(next);
  return shownDelayedStatus(next, key);
}
