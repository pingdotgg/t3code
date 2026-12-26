// Desktop keeps this page unthrottled while a thread pop-out is open, and an unthrottled
// page reads as visible even when its window is minimized or hidden.
let desktopWindowHidden = false;
const desktopWindowHiddenListeners = new Set<() => void>();
if (typeof window !== "undefined") {
  const onHiddenChange = window.desktopBridge?.onWindowHiddenStateChange;
  if (typeof onHiddenChange === "function") {
    onHiddenChange((hidden) => {
      desktopWindowHidden = hidden;
      for (const listener of desktopWindowHiddenListeners) listener();
    });
  }
}

function isMainDocument(doc: Document) {
  return typeof window !== "undefined" && doc === window.document;
}

export function isDocumentVisible(doc: Document) {
  return doc.visibilityState === "visible" && !(desktopWindowHidden && isMainDocument(doc));
}

export function addDocumentVisibilityListener(doc: Document, listener: () => void) {
  doc.addEventListener("visibilitychange", listener);
  if (isMainDocument(doc)) desktopWindowHiddenListeners.add(listener);
}

export function removeDocumentVisibilityListener(doc: Document, listener: () => void) {
  doc.removeEventListener("visibilitychange", listener);
  if (isMainDocument(doc)) desktopWindowHiddenListeners.delete(listener);
}
