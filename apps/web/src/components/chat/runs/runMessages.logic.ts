import {
  PluginCardError,
  type PluginRunMessage,
  type PluginRunMessageReason,
  type PluginRunMessageStatus,
  type PluginRunRole,
} from "@t3tools/contracts";
import { runMessageView } from "@t3tools/client-runtime/runs/presentation";
import * as Schema from "effect/Schema";

const MAX_SETTLED_MESSAGES = 3;

const isPluginCardError = Schema.is(PluginCardError);

export type DeliveryLineTone = "muted" | "warning";

export interface DeliveryLine {
  readonly code: PluginRunMessageStatus;
  readonly tone: DeliveryLineTone;
}

export type RunMessageReasonCode =
  | "busy"
  | "waiting-on-terminal"
  | "composer-not-empty"
  | "role-unbound"
  | "run-closed"
  | "dp-missing"
  | "refused"
  | "generic";

export type RunMessageActionKind = "retry" | "cancel" | "open-in-terminal";

const isUnsettled = (message: PluginRunMessage) =>
  message.status !== "delivered" && message.status !== "cancelled";

const byCreatedAt = (left: PluginRunMessage, right: PluginRunMessage) =>
  Date.parse(left.createdAt) - Date.parse(right.createdAt);

/**
 * Delivered messages to the open thread's own role are left out: once synced they show in its
 * transcript, so listing them here would show the same message twice.
 */
export function visibleRunMessages(
  messages: ReadonlyArray<PluginRunMessage>,
  openRole: PluginRunRole,
): ReadonlyArray<PluginRunMessage> {
  const unsettled = messages.filter(isUnsettled);
  const settled = messages
    .filter((message) => message.status === "delivered" && message.to !== openRole)
    .toSorted(byCreatedAt)
    .slice(-MAX_SETTLED_MESSAGES);
  return [...unsettled, ...settled].toSorted(byCreatedAt);
}

export function deliveryLine(message: PluginRunMessage): DeliveryLine {
  const { status } = runMessageView(message);
  const warning = status === "unconfirmed" || status === "failed" || status === "stuck";
  return { code: status, tone: warning ? "warning" : "muted" };
}

export function reasonCode(reason: PluginRunMessageReason | null): RunMessageReasonCode {
  switch (reason) {
    case "busy":
    case "waiting-on-terminal":
    case "composer-not-empty":
    case "role-unbound":
    case "run-closed":
    case "dp-missing":
    case "refused":
      return reason;
    default:
      return "generic";
  }
}

export function messageActions(message: PluginRunMessage): ReadonlyArray<RunMessageActionKind> {
  const view = runMessageView(message);
  const actions: RunMessageActionKind[] = [];
  if (view.canRetry) actions.push("retry");
  if (view.canCancel) actions.push("cancel");
  if (view.wayOut === "restart-session") actions.push("open-in-terminal");
  return actions;
}

/** `stateMoved`: the message already left the state the action needed, so another try is pointless. */
export function runMessageActionFailure(error: unknown): {
  readonly message: string | undefined;
  readonly stateMoved: boolean;
} {
  const message = error instanceof Error && error.message.trim() !== "" ? error.message : undefined;
  const stateMoved =
    isPluginCardError(error) &&
    (error.reason === "message-not-cancellable" || error.reason === "message-not-retryable");
  return { message, stateMoved };
}
