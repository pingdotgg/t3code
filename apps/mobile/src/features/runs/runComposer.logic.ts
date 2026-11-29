import {
  replyQuote,
  runMessageDraft,
  runMessageView,
} from "@t3tools/client-runtime/runs/presentation";
import type { PluginRunMessage, PluginRunMessageRefusal, PluginRunRole } from "@t3tools/contracts";

export type RunComposerBlock = "offline" | "steering-unavailable" | "no-permission" | "run-closed";

export type RunComposerHint =
  | { readonly kind: "blocked"; readonly block: RunComposerBlock }
  | { readonly kind: "refused"; readonly refusal: PluginRunMessageRefusal }
  | { readonly kind: "flattened" }
  | { readonly kind: "as-file" }
  | { readonly kind: "bypasses-supervisor" }
  | { readonly kind: "queues-until"; readonly at: string }
  | { readonly kind: "reads-at-check-in" };

export interface RunComposerView {
  readonly canSend: boolean;
  readonly hint: RunComposerHint;
  readonly tone: "muted" | "warning";
}

export function runComposerView(input: {
  readonly text: string;
  readonly to: PluginRunRole;
  readonly block: RunComposerBlock | null;
  readonly rateLimitedUntil: string | null;
}): RunComposerView {
  const { text, to, block, rateLimitedUntil } = input;
  const draft = runMessageDraft({ text, to, attachmentSizes: [] });
  const canSend = draft.sendable && block === null;

  if (block !== null) return { canSend, hint: { kind: "blocked", block }, tone: "muted" };
  if (draft.refusal !== null && draft.refusal !== "empty") {
    return { canSend, hint: { kind: "refused", refusal: draft.refusal }, tone: "warning" };
  }
  if (draft.delivery.kind === "inline" && draft.delivery.flattened) {
    return { canSend, hint: { kind: "flattened" }, tone: "warning" };
  }
  if (draft.delivery.kind === "file") return { canSend, hint: { kind: "as-file" }, tone: "muted" };
  if (draft.driverBypassesSupervisor) {
    return { canSend, hint: { kind: "bypasses-supervisor" }, tone: "warning" };
  }
  if (rateLimitedUntil !== null) {
    return { canSend, hint: { kind: "queues-until", at: rateLimitedUntil }, tone: "muted" };
  }
  return { canSend, hint: { kind: "reads-at-check-in" }, tone: "muted" };
}

/** Prepends the quoted question without replacing the person's draft. */
export function applyReply(draft: string, question: string): string {
  return replyQuote(question) + draft;
}

export function runOutboxMessages(messages: ReadonlyArray<PluginRunMessage>) {
  return messages.filter(({ status }) => status !== "delivered" && status !== "cancelled");
}

export function runMessageRowView(message: PluginRunMessage) {
  const view = runMessageView(message);
  return {
    ...view,
    idleRecipient: view.status === "queued" ? message.to : null,
    stuckSince: view.status === "stuck" ? message.createdAt : null,
  };
}
