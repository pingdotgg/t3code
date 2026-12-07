import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

/** A button beside Cancel; Cancel and every other way of closing the dialog answer null. */
export type DialogChoice<Id extends string = string> = {
  readonly id: Id;
  readonly label: string;
  readonly variant: "outline" | ConfirmDialogVariant;
};

type DialogContent = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  /** Replaces the Confirm button. */
  readonly choices?: readonly DialogChoice[];
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" } & DialogContent)
  | ({ readonly status: "closing" } & DialogContent);

type PendingConfirmation = DialogContent & {
  readonly resolve: (choice: string | null) => void;
};

const CONFIRM_CHOICE = "confirm";
const idleState: ConfirmDialogState = { status: "idle" };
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

function contentOf({ resolve: _resolve, ...content }: PendingConfirmation): DialogContent {
  return content;
}

function resolvePendingConfirmations(): void {
  activeConfirmation?.resolve(null);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(null);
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

function requestDialog(content: DialogContent): Promise<string | null> | undefined {
  if (listeners.size === 0) return undefined;

  return new Promise<string | null>((resolve) => {
    const pending = { ...content, resolve } satisfies PendingConfirmation;
    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);
      return;
    }

    activeConfirmation = pending;
    publish({ status: "confirming", ...content });
  });
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions,
): Promise<boolean> | undefined {
  return requestDialog({
    message,
    variant: options?.variant ?? "default",
    initialFocus: options?.initialFocus,
  })?.then((choice) => choice === CONFIRM_CHOICE);
}

/** Resolves the chosen id, or null when cancelled. Undefined means no themed host is available. */
export function requestChoiceDialog<Id extends string>(
  message: string,
  choices: readonly DialogChoice<Id>[],
): Promise<Id | null> | undefined {
  return requestDialog({ message, variant: "default", initialFocus: undefined, choices })?.then(
    (chosen) => choices.find((choice) => choice.id === chosen)?.id ?? null,
  );
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

/** `true` is the Confirm button, `false` is Cancel, and a string is a choice's id. */
export function respondToConfirmDialog(response: boolean | string): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(response === true ? CONFIRM_CHOICE : response === false ? null : response);
  publish({ status: "closing", ...contentOf(confirmation) });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  activeConfirmation = next;
  publish({ status: "confirming", ...contentOf(next) });
}

export function resetConfirmDialogForTests(): void {
  listeners.clear();
  resolvePendingConfirmations();
  publish(idleState);
}
