import { deadlineAfter, deadlineStore } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState, useSyncExternalStore } from "react";

import { useDeadlinePassed } from "./useDeadline";

const DISCONNECT_DELAY_MS = 20_000;

export function useEnvironmentDisconnectDelay(unavailableEnvironmentId: EnvironmentId | null) {
  return useEnvironmentStateHeldFor(unavailableEnvironmentId, DISCONNECT_DELAY_MS);
}

function passedDeadlineCount(deadlines: readonly number[]) {
  return {
    subscribe: (listener: () => void) => {
      const unsubscribes = deadlines.map((deadline) => deadlineStore(deadline).subscribe(listener));
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    getSnapshot: () => deadlines.filter((deadline) => deadlineStore(deadline).getSnapshot()).length,
  };
}

/** The environments in `unavailableEnvironmentIds` that have stayed unavailable for the disconnect delay. */
export function useEnvironmentsDisconnectedFor(
  unavailableEnvironmentIds: readonly EnvironmentId[],
): ReadonlySet<EnvironmentId> {
  const [deadlines, setDeadlines] = useState<ReadonlyMap<EnvironmentId, number>>(
    () => new Map(unavailableEnvironmentIds.map((id) => [id, deadlineAfter(DISCONNECT_DELAY_MS)])),
  );
  if (
    deadlines.size !== unavailableEnvironmentIds.length ||
    unavailableEnvironmentIds.some((id) => !deadlines.has(id))
  ) {
    // The clock is read inside the updater so the React Compiler cannot reuse an old reading.
    setDeadlines(
      (current) =>
        new Map(
          unavailableEnvironmentIds.map((id) => [
            id,
            current.get(id) ?? deadlineAfter(DISCONNECT_DELAY_MS),
          ]),
        ),
    );
  }
  const ordered = [...deadlines].toSorted(([, left], [, right]) => left - right);
  const store = passedDeadlineCount(ordered.map(([, deadline]) => deadline));
  const passedCount = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return new Set(ordered.slice(0, passedCount).map(([id]) => id));
}

/**
 * Whether `environmentId` has stayed the same non-null value for `delayMs`. Every change starts a
 * new delay, so leaving and returning to an id restarts it.
 */
export function useEnvironmentStateHeldFor(environmentId: EnvironmentId | null, delayMs: number) {
  const [held, setHeld] = useState(() => ({
    environmentId,
    deadline: deadlineAfter(delayMs),
  }));
  if (held.environmentId !== environmentId) {
    setHeld({ environmentId, deadline: deadlineAfter(delayMs) });
  }
  const elapsed = useDeadlinePassed(held.environmentId === null ? null : held.deadline);
  return environmentId !== null && held.environmentId === environmentId && elapsed;
}
