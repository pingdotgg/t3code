import type { EnvironmentId, ThreadId, VoiceThreadState } from "@t3tools/contracts";

type Listener = () => void;

const states = new Map<string, VoiceThreadState>();
const listeners = new Set<Listener>();
let version = 0;

const keyOf = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}`;

/** The state the server last told this client about, which beats a read that began earlier. */
export function voiceThreadStateOverride(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): VoiceThreadState | undefined {
  return states.get(keyOf(environmentId, threadId));
}

export function setVoiceThreadStateOverride(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  state: VoiceThreadState,
): void {
  const key = keyOf(environmentId, threadId);
  if (states.get(key) === state) return;
  states.set(key, state);
  version += 1;
  for (const listener of listeners) listener();
}

export function subscribeVoiceThreadStates(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes whenever any thread's state does, for `useSyncExternalStore`. */
export function voiceThreadStatesVersion(): number {
  return version;
}
