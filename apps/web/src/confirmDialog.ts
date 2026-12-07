import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts/ipc";
import type { ReactNode } from "react";

import { useThreadPopoutStore } from "./threadPopoutStore";

type ConfirmDialogRequestOptions = ConfirmDialogOptions & {
  /** Scrolls between the question and the buttons. */
  readonly details?: ReactNode;
};

/** A button beside Cancel; Cancel and every other way of closing the dialog answer null. */
export type DialogChoice<Id extends string = string> = {
  readonly id: Id;
  readonly label: string;
  readonly variant: "outline" | ConfirmDialogVariant;
};

type Confirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly details: ReactNode;
  /** Replaces the Confirm button. */
  readonly choices?: readonly DialogChoice[];
};

type ConfirmDialogState =
  | { readonly status: "idle" }
  | (Confirmation & { readonly status: "confirming" | "closing" });

const CONFIRM_CHOICE = "confirm";
const idleState: ConfirmDialogState = { status: "idle" };

function createConfirmDialogQueue() {
  let state: ConfirmDialogState = idleState;
  const pending: Array<Confirmation & { resolve: (choice: string | null) => void }> = [];
  const listeners = new Set<() => void>();

  function publish(next: ConfirmDialogState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function showNext() {
    const next = pending[0];
    if (!next) return publish(idleState);
    const { resolve: _resolve, ...confirmation } = next;
    publish({ status: "confirming", ...confirmation });
  }

  function reset() {
    listeners.clear();
    for (const confirmation of pending.splice(0)) confirmation.resolve(null);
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
    request(confirmation: Confirmation) {
      if (listeners.size === 0) return undefined;
      return new Promise<string | null>((resolve) => {
        pending.push({ ...confirmation, resolve });
        if (state.status === "idle") showNext();
      });
    },
    /** `true` is the Confirm button, `false` is Cancel, and a string is a choice's id. */
    // A late click or animation callback must never answer the next question.
    respond(shown: ConfirmDialogState, response: boolean | string) {
      if (state !== shown || state.status !== "confirming") return;
      pending
        .shift()
        ?.resolve(response === true ? CONFIRM_CHOICE : response === false ? null : response);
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
  return confirmDialogsFor(view)
    .request({
      message,
      variant: options?.variant ?? "default",
      initialFocus: options?.initialFocus,
      details: options?.details,
    })
    ?.then((choice) => choice === CONFIRM_CHOICE);
}

/** Resolves the chosen id, or null when cancelled. Undefined means no themed host is available. */
export function requestChoiceDialog<Id extends string>(
  message: string,
  choices: readonly DialogChoice<Id>[],
  view = workingWindow(),
): Promise<Id | null> | undefined {
  if (view?.closed) return undefined;
  return confirmDialogsFor(view)
    .request({ message, variant: "default", initialFocus: undefined, details: undefined, choices })
    ?.then((chosen) => choices.find((choice) => choice.id === chosen)?.id ?? null);
}

export function isConfirmDialogActive(): boolean {
  return confirmDialogsFor(workingWindow()).read().status !== "idle";
}

export const resetConfirmDialogForTests = mainQueue.reset;
