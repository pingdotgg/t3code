export type WebhookDeliveryState = "pending" | "dispatching" | "running" | "completed" | "failed";

export type WebhookDeliveryLifecycleState =
  | { readonly state: "pending"; readonly dueAt: number }
  | { readonly state: "dispatching" }
  | { readonly state: "running" }
  | { readonly state: "completed" }
  | { readonly state: "failed"; readonly reason?: string };

const TERMINAL_WEBHOOK_DELIVERY_STATES: ReadonlySet<WebhookDeliveryState> = new Set([
  "completed",
  "failed",
]);

const ALLOWED_WEBHOOK_DELIVERY_TRANSITIONS: Readonly<
  Record<WebhookDeliveryState, ReadonlySet<WebhookDeliveryState>>
> = {
  pending: new Set(["dispatching", "failed"]),
  dispatching: new Set(["pending", "running", "failed"]),
  running: new Set(["completed", "failed"]),
  completed: new Set(),
  failed: new Set(),
};

export function isTerminalWebhookDeliveryState(state: WebhookDeliveryState): boolean {
  return TERMINAL_WEBHOOK_DELIVERY_STATES.has(state);
}

export function canTransitionWebhookDeliveryState(
  from: WebhookDeliveryState,
  to: WebhookDeliveryState,
): boolean {
  return ALLOWED_WEBHOOK_DELIVERY_TRANSITIONS[from].has(to);
}

/** On startup recovery, rows left in `dispatching` never started a turn and return to `pending`. */
export function recoverWebhookDeliveryStateOnStartup(
  state: WebhookDeliveryState,
): WebhookDeliveryState {
  return state === "dispatching" ? "pending" : state;
}
