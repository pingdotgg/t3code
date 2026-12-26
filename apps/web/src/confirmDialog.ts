import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts/ipc";
import type { ReactNode } from "react";

import { useThreadPopoutStore } from "./threadPopoutStore";

export interface RememberableConfirmDialogResult {
  readonly confirmed: boolean;
  readonly remembered: boolean;
}

type ConfirmDialogRequestOptions = ConfirmDialogOptions & {
  /** Scrolls between the question and the buttons. */
  readonly details?: ReactNode;
};

type Confirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly rememberLabel?: string;
  readonly details?: ReactNode;
};

type PendingConfirmation =
  | (Confirmation & {
      readonly kind: "boolean";
      readonly resolve: (confirmed: boolean) => void;
    })
  | (Confirmation & {
      readonly kind: "rememberable";
      readonly resolve: (result: RememberableConfirmDialogResult) => void;
    });

type ConfirmDialogState =
  | { readonly status: "idle" }
  | (Confirmation & { readonly status: "confirming" | "closing" });

const idleState: ConfirmDialogState = { status: "idle" };

function createConfirmDialogQueue() {
  let state: ConfirmDialogState = idleState;
  const pending: Array<PendingConfirmation> = [];
  const listeners = new Set<() => void>();

  function publish(next: ConfirmDialogState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function showNext() {
    const next = pending[0];
    if (!next) return publish(idleState);
    const { message, variant, initialFocus, rememberLabel, details } = next;
    publish({
      status: "confirming",
      message,
      variant,
      initialFocus,
      details,
      ...(rememberLabel === undefined ? {} : { rememberLabel }),
    });
  }

  function resolveEntry(entry: PendingConfirmation, confirmed: boolean, remembered: boolean) {
    if (entry.kind === "rememberable") {
      entry.resolve({ confirmed, remembered });
    } else {
      entry.resolve(confirmed);
    }
  }

  function reset() {
    listeners.clear();
    for (const confirmation of pending.splice(0)) resolveEntry(confirmation, false, false);
    state = idleState;
  }

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) reset();
      };
    },
    request(message: string, options?: ConfirmDialogRequestOptions) {
      if (listeners.size === 0) return undefined;
      return new Promise<boolean>((resolve) => {
        pending.push({
          kind: "boolean",
          message,
          variant: options?.variant ?? "default",
          initialFocus: options?.initialFocus,
          details: options?.details,
          resolve,
        });
        if (state.status === "idle") showNext();
      });
    },
    requestRememberable(message: string, rememberLabel: string, options?: ConfirmDialogOptions) {
      if (listeners.size === 0) return undefined;
      return new Promise<RememberableConfirmDialogResult>((resolve) => {
        pending.push({
          kind: "rememberable",
          message,
          variant: options?.variant ?? "default",
          initialFocus: options?.initialFocus,
          rememberLabel,
          resolve,
        });
        if (state.status === "idle") showNext();
      });
    },
    // A late click or animation callback must never answer the next question.
    respond(shown: ConfirmDialogState, confirmed: boolean, remembered = false) {
      if (state !== shown || state.status !== "confirming") return;
      const entry = pending.shift();
      if (entry) resolveEntry(entry, confirmed, remembered);
      publish({ ...state, status: "closing" });
    },
    completeClose(shown: ConfirmDialogState) {
      if (state === shown && state.status === "closing") showNext();
    },
    reset,
  };
}

const mainQueue = createConfirmDialogQueue();
const popoutQueues = new WeakMap<Window, typeof mainQueue>();

/** Each window mounts its own host. Unmounting cancels its active and queued questions. */
export function confirmDialogsFor(view: Window) {
  if (view === globalThis.window) return mainQueue;
  let queue = popoutQueues.get(view);
  if (!queue) {
    queue = createConfirmDialogQueue();
    popoutQueues.set(view, queue);
  }
  return queue;
}

function workingWindow() {
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  return popouts.find((popout) => popout.key === workingKey)?.window ?? globalThis.window;
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogRequestOptions,
  view = workingWindow(),
): Promise<boolean> | undefined {
  if (view?.closed) return undefined;
  return confirmDialogsFor(view).request(message, options);
}

/** Like `requestConfirmDialog`, with an opt-in checkbox to remember the allow or cancel choice. */
export function requestRememberableConfirmDialog(
  message: string,
  rememberLabel: string,
  options?: ConfirmDialogOptions,
  view = workingWindow(),
): Promise<RememberableConfirmDialogResult> | undefined {
  if (view?.closed) return undefined;
  return confirmDialogsFor(view).requestRememberable(message, rememberLabel, options);
}

export function isConfirmDialogActive(): boolean {
  return confirmDialogsFor(workingWindow()).read().status !== "idle";
}

export const resetConfirmDialogForTests = mainQueue.reset;
