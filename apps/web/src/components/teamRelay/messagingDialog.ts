import { useSyncExternalStore } from "react";

/** Messaging's dialogs, opened from the sidebar's conversation list or the page itself. */
export type MessagingDialog = "switcher" | "search" | "create" | "browse" | "dm" | null;

export interface MessagingDialogState {
  readonly dialog: MessagingDialog;
  readonly initialQuery: string;
}

const CLOSED: MessagingDialogState = { dialog: null, initialQuery: "" };
let current: MessagingDialogState = CLOSED;
const listeners = new Set<() => void>();

export function openMessagingDialog(
  next: MessagingDialog,
  options?: { readonly initialQuery?: string },
) {
  const initialQuery = next === "search" ? (options?.initialQuery ?? "") : "";
  if (next === current.dialog && initialQuery === current.initialQuery) return;
  current = next === null ? CLOSED : { dialog: next, initialQuery };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMessagingDialog(): MessagingDialog {
  return useSyncExternalStore(
    subscribe,
    () => current.dialog,
    () => null,
  );
}

export function useMessagingDialogInitialQuery(): string {
  return useSyncExternalStore(
    subscribe,
    () => current.initialQuery,
    () => "",
  );
}

/**
 * A dialog's primary action: the accent once it can act, else the neutral outline (at the
 * primitive's disabled opacity), never a pale accent that reads as active.
 */
export const dialogPrimaryVariant = (ready: boolean) => (ready ? "default" : "outline");
