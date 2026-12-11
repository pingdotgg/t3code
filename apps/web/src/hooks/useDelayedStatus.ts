import {
  delayedStatusDeadline,
  shownDelayedStatus,
  stepDelayedStatus,
  type DelayedStatusState,
} from "@t3tools/client-runtime/delayed-status";
import { useState } from "react";

import { useDeadlinePassed } from "./useDeadline";

export function useDelayedStatus<A>(key: string, value: A | null, showDelayMs?: number): A | null {
  const [state, setState] = useState<DelayedStatusState<A> | null>(() =>
    value === null
      ? null
      : stepDelayedStatus<A>(null, { key, value, deadlinePassed: false, showDelayMs }, Date.now),
  );
  const activeState = state !== null && state.key === key ? state : null;
  const deadlinePassed = useDeadlinePassed(
    activeState === null ? null : delayedStatusDeadline(activeState),
  );
  if (activeState === null && value === null) {
    if (state !== null) setState(null);
    return null;
  }
  const next = stepDelayedStatus(
    activeState,
    { key, value, deadlinePassed, showDelayMs },
    Date.now,
  );
  const nextState = next.phase === "idle" ? null : next;
  if (nextState !== state) setState(nextState);
  return shownDelayedStatus(next, key);
}
