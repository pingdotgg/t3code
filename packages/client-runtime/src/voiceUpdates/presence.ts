export const VOICE_PRESENCE_INTERVAL_MS = 30_000;

/**
 * Says at most once per interval per environment that the person is using this device. Nothing
 * sends while they are idle: it only answers real interaction. A fresh connection forgets what was
 * sent, because the server learned nothing from the one that closed.
 */
export function createVoicePresenceThrottle(
  now: () => number,
  intervalMs: number = VOICE_PRESENCE_INTERVAL_MS,
) {
  const lastSentAt = new Map<string, number>();
  return {
    /** Whether to send now for `key`; true records the send. */
    shouldReport(key: string): boolean {
      const at = now();
      const last = lastSentAt.get(key);
      if (last !== undefined && at - last < intervalMs) return false;
      lastSentAt.set(key, at);
      return true;
    },
    forget(key: string): void {
      lastSentAt.delete(key);
    },
  };
}

type Listener = () => void;
const interactionListeners = new Set<Listener>();

/** Platforms call this on a real interaction: focus, key press, pointer press, a touch. */
export function noticeVoiceInteraction(): void {
  for (const listener of interactionListeners) listener();
}

export function onVoiceInteraction(listener: Listener): () => void {
  interactionListeners.add(listener);
  return () => {
    interactionListeners.delete(listener);
  };
}
