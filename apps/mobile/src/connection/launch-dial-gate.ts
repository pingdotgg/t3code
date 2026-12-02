let dispatched = false;
const listeners = new Set<() => void>();

/** Signals that launch has dispatched a WebSocket dial or has no enabled environments to dial. */
export function markLaunchDialDispatched(): void {
  if (dispatched) return;
  dispatched = true;
  const pending = [...listeners];
  listeners.clear();
  for (const listener of pending) listener();
}

/**
 * Runs `onReady` once launch sync settles (on a microtask) or after `maxWaitMs`, keeping
 * plain-HTTP descriptor checks and WebSocket bootstrap from stalling behind React mount on Android.
 */
export function waitForLaunchDialDispatched(maxWaitMs: number, onReady: () => void): () => void {
  if (dispatched || maxWaitMs <= 0) {
    const timer = setTimeout(onReady, 0);
    return () => clearTimeout(timer);
  }
  let settled = false;
  let queued = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(capTimer);
    listeners.delete(onDispatched);
    onReady();
  };
  const onDispatched = () => {
    if (settled || queued) return;
    queued = true;
    listeners.delete(onDispatched);
    clearTimeout(capTimer);
    queueMicrotask(finish);
  };
  const capTimer = setTimeout(finish, maxWaitMs);
  listeners.add(onDispatched);
  return () => {
    settled = true;
    clearTimeout(capTimer);
    listeners.delete(onDispatched);
  };
}

export function resetLaunchDialGateForTests(): void {
  dispatched = false;
  listeners.clear();
}
