// Keydown handlers read this on every key, so a mount count replaces a document query.
const mountedModelPickers = new WeakMap<Document, number>();
const listeners = new Set<() => void>();

function changeCount(doc: Document, delta: number) {
  const previous = mountedModelPickers.get(doc) ?? 0;
  const next = previous + delta;
  mountedModelPickers.set(doc, next);
  // Only the main window's sidebar subscribes.
  if (doc === document && (previous === 0 || next === 0)) {
    for (const listener of listeners) listener();
  }
}

export function registerModelPickerContent(doc: Document): () => void {
  changeCount(doc, 1);
  return () => changeCount(doc, -1);
}

export function isModelPickerOpen(doc = globalThis.document): boolean {
  return (mountedModelPickers.get(doc) ?? 0) > 0;
}

export function subscribeToModelPickerVisibility(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
