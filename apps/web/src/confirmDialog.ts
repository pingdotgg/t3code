import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { getActiveAppWindow } from "./lib/ownerWindow";

type ConfirmDialogRequestOptions = ConfirmDialogOptions & {
  /** Scrolls between the question and the buttons. */
  readonly details?: ReactNode;
  readonly targetDocument?: Document;
};

type Confirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly details: ReactNode;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" | "closing" } & Confirmation);

type PendingConfirmation = Confirmation & {
  readonly targetDocument: Document;
  readonly resolve: (confirmed: boolean) => void;
};

const fallbackDocument = {} as Document;
const idleState: ConfirmDialogState = { status: "idle" };
let state: ConfirmDialogState = idleState;
let stateTargetDocument: Document | null = null;
let activeConfirmation: PendingConfirmation | null = null;
let queuedConfirmations: PendingConfirmation[] = [];
const listenersByDoc = new Map<Document, Set<() => void>>();
const docSubscribers = new WeakMap<Document, (listener: () => void) => () => void>();

function defaultDocument(): Document {
  return typeof document !== "undefined" ? document : fallbackDocument;
}

function resolvePreferredDocument(explicit?: Document): Document {
  if (explicit) return explicit;
  if (typeof window !== "undefined") {
    const activeDoc = getActiveAppWindow().document;
    if (activeDoc) return activeDoc;
  }
  return defaultDocument();
}

function publish(next: ConfirmDialogState, targetDocument: Document | null): void {
  state = next;
  stateTargetDocument = targetDocument;
  for (const docListeners of listenersByDoc.values()) {
    for (const listener of docListeners) listener();
  }
}

function resolvePendingConfirmations(confirmed: boolean): void {
  activeConfirmation?.resolve(confirmed);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(confirmed);
  }
  activeConfirmation = null;
  queuedConfirmations = [];
}

function publishConfirming(pending: PendingConfirmation): void {
  const { message, variant, initialFocus, details, targetDocument } = pending;
  publish({ status: "confirming", message, variant, initialFocus, details }, targetDocument);
}

function advanceQueue(): void {
  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState, null);
    return;
  }
  activeConfirmation = next;
  publishConfirming(next);
}

export function readConfirmDialogState(): ConfirmDialogState {
  return state;
}

export function readConfirmDialogTargetDocument(): Document | null {
  return stateTargetDocument;
}

export function subscribeConfirmDialogHost(
  listener: () => void,
  ownerDocument: Document = defaultDocument(),
): () => void {
  let docListeners = listenersByDoc.get(ownerDocument);
  if (!docListeners) {
    docListeners = new Set();
    listenersByDoc.set(ownerDocument, docListeners);
  }
  docListeners.add(listener);
  return () => {
    const current = listenersByDoc.get(ownerDocument);
    if (!current || !current.delete(listener) || current.size > 0) return;
    listenersByDoc.delete(ownerDocument);
    if (listenersByDoc.size === 0) {
      resolvePendingConfirmations(false);
      publish(idleState, null);
      return;
    }
    const remaining: PendingConfirmation[] = [];
    for (const pending of queuedConfirmations) {
      if (pending.targetDocument === ownerDocument) pending.resolve(false);
      else remaining.push(pending);
    }
    queuedConfirmations = remaining;
    if (activeConfirmation?.targetDocument === ownerDocument) {
      const cancelled = activeConfirmation;
      activeConfirmation = null;
      cancelled.resolve(false);
      advanceQueue();
    } else if (state.status === "closing" && stateTargetDocument === ownerDocument) {
      advanceQueue();
    }
  };
}

export function subscribeConfirmDialogHostForDocument(
  ownerDocument: Document,
): (listener: () => void) => () => void {
  const existing = docSubscribers.get(ownerDocument);
  if (existing) return existing;
  const subscribe = (listener: () => void) => subscribeConfirmDialogHost(listener, ownerDocument);
  docSubscribers.set(ownerDocument, subscribe);
  return subscribe;
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogRequestOptions,
): Promise<boolean> | undefined {
  if (listenersByDoc.size === 0) return undefined;

  const preferred = resolvePreferredDocument(options?.targetDocument);
  const targetDocument = listenersByDoc.has(preferred)
    ? preferred
    : listenersByDoc.has(defaultDocument())
      ? defaultDocument()
      : listenersByDoc.keys().next().value!;

  const confirmation = new Promise<boolean>((resolve) => {
    const pending = {
      message,
      variant: options?.variant ?? "default",
      initialFocus: options?.initialFocus,
      details: options?.details,
      targetDocument,
      resolve,
    } satisfies PendingConfirmation;
    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);
      return;
    }

    activeConfirmation = pending;
    publishConfirming(pending);
  });

  return confirmation;
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function respondToConfirmDialog(confirmed: boolean): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(confirmed);
  publish({ ...state, status: "closing" }, stateTargetDocument);
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;
  advanceQueue();
}

export function resetConfirmDialogForTests(): void {
  listenersByDoc.clear();
  resolvePendingConfirmations(false);
  publish(idleState, null);
}
