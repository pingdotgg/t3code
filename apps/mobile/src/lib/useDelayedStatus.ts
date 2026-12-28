import {
  delayedStatusDeadline,
  shownDelayedStatus,
  stepDelayedStatus,
} from "@t3tools/client-runtime/delayed-status";
import { useState } from "react";

import { useAppForeground } from "./appState";
import { useDeadlinePassed } from "./clock";

export interface UseDelayedStatusOptions {
  readonly showDelayMs?: number | undefined;
  readonly minVisibleMs?: number | undefined;
}

export function useDelayedStatus<A>(
  statusKey: string,
  status: A | null,
  options?: number | UseDelayedStatusOptions,
): A | null {
  // The delay starts over when the app is opened, so a brief reconnect then stays hidden too.
  const foreground = useAppForeground();
  const key = foreground ? statusKey : "app-closed";
  const value = foreground ? status : null;
  const showDelayMs = typeof options === "number" ? options : options?.showDelayMs;
  const minVisibleMs = typeof options === "number" ? undefined : options?.minVisibleMs;
  const [state, setState] = useState(() =>
    stepDelayedStatus<A>(
      null,
      { key, value, deadlinePassed: false, showDelayMs, minVisibleMs },
      Date.now,
    ),
  );
  const deadlinePassed = useDeadlinePassed(delayedStatusDeadline(state));
  const next = stepDelayedStatus(
    state,
    { key, value, deadlinePassed, showDelayMs, minVisibleMs },
    Date.now,
  );
  if (next !== state) setState(next);
  return shownDelayedStatus(next, key);
}
