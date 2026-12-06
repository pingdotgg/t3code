import type { ManagedPolicyDocument } from "@l3tools/contracts";

export function managedUpdatesMode(document: ManagedPolicyDocument) {
  return document.limits?.updates?.mode;
}
