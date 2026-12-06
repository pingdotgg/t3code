import { managedUpdatesMessage, type ManagedPolicyDocument } from "@l3tools/contracts";

export function managedUpdatesMode(document: ManagedPolicyDocument) {
  return document.limits?.updates?.mode;
}

/** Why the policy refuses an update a user asked for. The server never updates on its own. */
export function managedUpdateRefusal(document: ManagedPolicyDocument | undefined) {
  return document?.limits?.updates?.mode === "off"
    ? managedUpdatesMessage(document.organization)
    : undefined;
}
