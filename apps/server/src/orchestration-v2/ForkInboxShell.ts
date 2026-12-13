import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";

// An open Inbox refetches on the shell timestamp. Editing a card or closing a
// non-leading request may leave every other shell field unchanged.
export function changesForkInbox(event: OrchestrationV2DomainEvent) {
  if (event.type === "runtime-request.updated") return event.payload?.kind === "user_input";
  if (event.type !== "turn-item.updated") return false;
  const type = event.payload?.type;
  return type === "user_input_request" || type === "secret_request" || type === "comma_draft";
}
