const COMPOSER_TYPING_ACTIVE_WINDOW_MS = 300;
let lastComposerKeystrokeAtMs = Number.NEGATIVE_INFINITY;
let composerTypingActive = false;
let composerTypingTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
const composerTypingListeners = new Set<() => void>();

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function notifyComposerTypingListeners(): void {
  for (const listener of composerTypingListeners) {
    listener();
  }
}

function clearComposerTypingTimer(): void {
  if (composerTypingTimer !== null) {
    globalThis.clearTimeout(composerTypingTimer);
    composerTypingTimer = null;
  }
}

function scheduleComposerTypingCooldown(): void {
  clearComposerTypingTimer();
  const remainingMs = COMPOSER_TYPING_ACTIVE_WINDOW_MS - (nowMs() - lastComposerKeystrokeAtMs);
  if (remainingMs <= 0) {
    if (composerTypingActive) {
      composerTypingActive = false;
      notifyComposerTypingListeners();
    }
    return;
  }
  composerTypingTimer = globalThis.setTimeout(() => {
    composerTypingTimer = null;
    if (nowMs() - lastComposerKeystrokeAtMs >= COMPOSER_TYPING_ACTIVE_WINDOW_MS) {
      if (composerTypingActive) {
        composerTypingActive = false;
        notifyComposerTypingListeners();
      }
    } else if (composerTypingListeners.size > 0) {
      scheduleComposerTypingCooldown();
    }
  }, Math.ceil(remainingMs));
}

export function noteComposerKeystroke(): void {
  lastComposerKeystrokeAtMs = nowMs();
  if (composerTypingListeners.size === 0) return;
  const wasActive = composerTypingActive;
  composerTypingActive = true;
  scheduleComposerTypingCooldown();
  if (!wasActive) {
    notifyComposerTypingListeners();
  }
}

export function msSinceLastComposerKeystroke(): number {
  return nowMs() - lastComposerKeystrokeAtMs;
}

export function isComposerTypingActive(): boolean {
  return composerTypingActive;
}

export function subscribeComposerTypingActive(listener: () => void): () => void {
  composerTypingListeners.add(listener);
  if (composerTypingListeners.size === 1) {
    const active = nowMs() - lastComposerKeystrokeAtMs < COMPOSER_TYPING_ACTIVE_WINDOW_MS;
    composerTypingActive = active;
    if (active) {
      scheduleComposerTypingCooldown();
    }
  }
  return () => {
    composerTypingListeners.delete(listener);
    if (composerTypingListeners.size === 0) {
      clearComposerTypingTimer();
      composerTypingActive = false;
    }
  };
}
