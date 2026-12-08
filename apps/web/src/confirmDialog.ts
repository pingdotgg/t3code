import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

/** "always" is offered only when the request names an always-allow action. */
export type ConfirmDialogResponse = boolean | "always";

type ConfirmDialogContent = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  readonly alwaysLabel: string | undefined;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" } & ConfirmDialogContent)
  | ({ readonly status: "closing" } & ConfirmDialogContent);

type PendingConfirmation = ConfirmDialogContent & {
  readonly resolve: (response: ConfirmDialogResponse) => void;
};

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

function resolvePendingConfirmations(confirmed: boolean): void {
  activeConfirmation?.resolve(confirmed);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(confirmed);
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
    resolvePendingConfirmations(false);
    publish(idleState);
  };
}

function contentOf(pending: PendingConfirmation): ConfirmDialogContent {
  return {
    message: pending.message,
    variant: pending.variant,
    initialFocus: pending.initialFocus,
    alwaysLabel: pending.alwaysLabel,
  };
}

function enqueueConfirmDialog(
  content: ConfirmDialogContent,
): Promise<ConfirmDialogResponse> | undefined {
  if (listeners.size === 0) return undefined;

  return new Promise<ConfirmDialogResponse>((resolve) => {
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
  return enqueueConfirmDialog({
    message,
    variant: options?.variant ?? "default",
    initialFocus: options?.initialFocus,
    alwaysLabel: undefined,
  })?.then((response) => response !== false);
}

/** Like requestConfirmDialog, with a third action that resolves to "always". */
export function requestApprovalDialog(
  message: string,
  alwaysLabel: string,
): Promise<ConfirmDialogResponse> | undefined {
  return enqueueConfirmDialog({
    message,
    variant: "default",
    initialFocus: undefined,
    alwaysLabel,
  });
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function respondToConfirmDialog(response: ConfirmDialogResponse): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(response);
  publish({ ...contentOf(confirmation), status: "closing" });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  activeConfirmation = next;
  publish({ ...contentOf(next), status: "confirming" });
}

export function resetConfirmDialogForTests(): void {
  listeners.clear();
  resolvePendingConfirmations(false);
  publish(idleState);
}
