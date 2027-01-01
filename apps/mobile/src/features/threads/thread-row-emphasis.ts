import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";

/** The card dims while its thread is busy. */
export function shouldFadeThreadRow(input: {
  readonly status: ThreadListStatus;
  readonly selected: boolean;
}): boolean {
  return (
    !input.selected &&
    (input.status === "preparing" ||
      input.status === "working" ||
      input.status === "waiting" ||
      input.status === "connecting" ||
      input.status === "reconnecting" ||
      input.status === "offline")
  );
}
