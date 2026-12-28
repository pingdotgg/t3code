import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";

/** A deleted detail is final only after no new-thread evidence remains. */
export function isConfirmedThreadDeletion(input: {
  readonly status: EnvironmentThreadStatus;
  readonly hasPendingOrHeldFirstMessage: boolean;
  readonly hasThreadShell: boolean;
}): boolean {
  return input.status === "deleted" && !input.hasPendingOrHeldFirstMessage && !input.hasThreadShell;
}
