const clipboardWriteListeners = new Set<() => void>();

/** Subscribes to the start of any clipboard write so pending async copies can cancel. */
export function subscribeClipboardWriteStart(listener: () => void): () => void {
  clipboardWriteListeners.add(listener);
  return () => {
    clipboardWriteListeners.delete(listener);
  };
}

export function notifyClipboardWriteStart(): void {
  for (const listener of clipboardWriteListeners) {
    listener();
  }
}
