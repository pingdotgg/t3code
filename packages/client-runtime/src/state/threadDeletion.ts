import type { EnvironmentThreadStatus } from "./threads.ts";

export type ThreadPlaceholderKind = "load-error" | "deleted" | "empty" | null;

export interface ThreadDeletionEvidence {
  readonly hasLoadedThread: boolean;
  readonly hasPendingOrHeldFirstMessage: boolean;
  readonly hasPreparingWorktree: boolean;
  readonly hasWorktreeSetup: boolean;
}

/** A missing detail during a new-thread launch is provisional until its launch evidence is gone. */
export function isConfirmedThreadDeletion(
  input: {
    readonly status: EnvironmentThreadStatus;
  } & ThreadDeletionEvidence,
): boolean {
  if (input.status !== "deleted") return false;
  if (
    !input.hasLoadedThread &&
    (input.hasPendingOrHeldFirstMessage || input.hasPreparingWorktree || input.hasWorktreeSetup)
  ) {
    return false;
  }
  return true;
}

/** A confirmed deletion is more specific than a concurrent timeline load failure. */
export function resolveThreadPlaceholder(input: {
  readonly loadError: string | null;
  readonly hasPendingEntry: boolean;
  readonly threadDeleted: boolean;
  readonly showEmptyPlaceholder: boolean;
}): ThreadPlaceholderKind {
  if (input.threadDeleted) return "deleted";
  if (input.loadError !== null && !input.hasPendingEntry) return "load-error";
  if (input.showEmptyPlaceholder && !input.hasPendingEntry) return "empty";
  return null;
}

/** Classify a null send result after the thread state may have changed in flight. */
export function resolveThreadSendFailure(
  input: {
    readonly status: EnvironmentThreadStatus;
    readonly hasThreadError: boolean;
  } & ThreadDeletionEvidence,
): "deleted" | "load-error" | "loading" {
  if (isConfirmedThreadDeletion(input)) return "deleted";
  return input.hasThreadError ? "load-error" : "loading";
}
