import type { ManagedPolicyDocument } from "@t3tools/contracts";

export function managedUpdatesMode(document: ManagedPolicyDocument) {
  return document.limits?.updates?.mode;
}
