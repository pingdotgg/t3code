import type { EnvironmentId, ThreadId, VoiceThreadState } from "@t3tools/contracts";

type Listener = () => void;

const states = new Map<EnvironmentId, Map<ThreadId, VoiceThreadState>>();
const listeners = new Set<Listener>();

const notify = () => {
  for (const listener of listeners) listener();
};

/**
 * The state the server last told this client about, which beats a read that began earlier. Also
 * the `useSyncExternalStore` snapshot, so a change re-renders only that thread's readers.
 */
export function voiceThreadStateOverride(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): VoiceThreadState | undefined {
  return states.get(environmentId)?.get(threadId);
}

export function setVoiceThreadStateOverride(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  state: VoiceThreadState,
): void {
  let threads = states.get(environmentId);
  if (threads?.get(threadId) === state) return;
  if (threads === undefined) states.set(environmentId, (threads = new Map()));
  threads.set(threadId, state);
  notify();
}

/** A new session reads every state again, so what an older one pushed must not beat that read. */
export function clearVoiceThreadStateOverrides(environmentId: EnvironmentId): void {
  if (states.delete(environmentId)) notify();
}

export function subscribeVoiceThreadStates(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
