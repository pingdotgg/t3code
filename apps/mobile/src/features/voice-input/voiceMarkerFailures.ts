import { useSyncExternalStore } from "react";

// The outbox's failed recordings for the composer's chips, apart from the outbox runtime, which
// the composer editor must not pull in.
let failedVoiceIds = "";
const failedVoiceListeners = new Set<() => void>();

/** The outbox names the recordings that failed, so their chips stop saying they transcribe. */
export function publishFailedVoiceMarkers(ids: ReadonlyArray<string>): void {
  const next = ids.join("\n");
  if (next === failedVoiceIds) return;
  failedVoiceIds = next;
  for (const listener of failedVoiceListeners) listener();
}

const subscribeFailedVoiceMarkers = (listener: () => void) => {
  failedVoiceListeners.add(listener);
  return () => void failedVoiceListeners.delete(listener);
};

/** The failed recordings, as one string so a composer re-renders only when the set changes. */
export const useFailedVoiceMarkers = () =>
  useSyncExternalStore(subscribeFailedVoiceMarkers, () => failedVoiceIds);
