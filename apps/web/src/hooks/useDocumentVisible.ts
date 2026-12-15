import { use, useSyncExternalStore } from "react";

import { OwnerWindowContext } from "../lib/ownerWindow";

const subscribers = new WeakMap<Document, (onStoreChange: () => void) => () => void>();

function noopSubscribe(): () => void {
  return () => {};
}

function subscribeForDocument(doc: Document | null): (onStoreChange: () => void) => () => void {
  if (doc === null) return noopSubscribe;
  const existing = subscribers.get(doc);
  if (existing !== undefined) return existing;
  const subscribe = (onStoreChange: () => void) => {
    doc.addEventListener("visibilitychange", onStoreChange);
    return () => doc.removeEventListener("visibilitychange", onStoreChange);
  };
  subscribers.set(doc, subscribe);
  return subscribe;
}

function readServerDocumentVisible(): boolean {
  return true;
}

/** Whether the caller's window is currently visible (`visibilityState !== "hidden"`). */
export function useDocumentVisible(): boolean {
  const view = use(OwnerWindowContext) ?? (typeof window === "undefined" ? null : window);
  const doc = view?.document ?? (typeof document === "undefined" ? null : document);
  return useSyncExternalStore(
    subscribeForDocument(doc),
    () => doc === null || doc.visibilityState !== "hidden",
    readServerDocumentVisible,
  );
}
