import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

export interface ConfirmDialogCheckbox {
  readonly label: string;
  readonly description?: string;
}

export interface ConfirmDialogChoice {
  readonly confirmed: boolean;
  /** Always false when the dialog had no checkbox or was cancelled. */
  readonly checked: boolean;
}

type ConfirmationView = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly checkbox: ConfirmDialogCheckbox | undefined;
  readonly checked: boolean;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" | "closing" } & ConfirmationView);

type PendingConfirmation = {
  readonly view: ConfirmationView;
  readonly resolve: (choice: ConfirmDialogChoice) => void;
};

const idleState: ConfirmDialogState = { status: "idle" };
const cancelled: ConfirmDialogChoice = { confirmed: false, checked: false };
let state: ConfirmDialogState = idleState;
let activeConfirmation: PendingConfirmation | null = null;
let queuedConfirmations: PendingConfirmation[] = [];
const listeners = new Set<() => void>();

function publish(next: ConfirmDialogState): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

function resolvePendingConfirmations(): void {
  activeConfirmation?.resolve(cancelled);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(cancelled);
  }
  activeConfirmation = null;
  queuedConfirmations = [];
}

export function readConfirmDialogState(): ConfirmDialogState {
  return state;
}

/**
 * Only themed hosts subscribe, so a subscriber is a mounted host. When the last
 * one leaves, pending confirmations resolve as cancelled.
 */
export function subscribeConfirmDialogHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    resolvePendingConfirmations();
    publish(idleState);
  };
}

/** Undefined means no themed host is available. */
export function requestConfirmDialogChoice(
  message: string,
  options?: ConfirmDialogOptions & { readonly checkbox?: ConfirmDialogCheckbox },
): Promise<ConfirmDialogChoice> | undefined {
  if (listeners.size === 0) return undefined;

  return new Promise<ConfirmDialogChoice>((resolve) => {
    const pending: PendingConfirmation = {
      view: {
        message,
        variant: options?.variant ?? "default",
        initialFocus: options?.initialFocus,
        checkbox: options?.checkbox,
        checked: false,
      },
      resolve,
    };
    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);
      return;
    }

    activeConfirmation = pending;
    publish({ status: "confirming", ...pending.view });
  });
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions,
): Promise<boolean> | undefined {
  return requestConfirmDialogChoice(message, options)?.then((choice) => choice.confirmed);
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function setConfirmDialogChecked(checked: boolean): void {
  if (state.status !== "confirming" || !state.checkbox || state.checked === checked) return;
  publish({ ...state, checked });
}

export function respondToConfirmDialog(confirmed: boolean): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(confirmed ? { confirmed, checked: state.checked } : cancelled);
  publish({ ...state, status: "closing" });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  activeConfirmation = next;
  publish({ status: "confirming", ...next.view });
}

export function resetConfirmDialogForTests(): void {
  listeners.clear();
  resolvePendingConfirmations();
  publish(idleState);
}
