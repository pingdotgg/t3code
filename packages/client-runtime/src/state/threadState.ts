import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { EMPTY_THREAD_HISTORY_META, type ThreadHistoryMeta } from "./threadHistoryMerge.ts";

export const THREAD_SYNC_ERROR = msg("Could not synchronize the thread.");

/** The thread stream failed; `detail` is the server's own message when it gave one. */
export class ThreadSyncError extends Schema.TaggedError<ThreadSyncError>()("ThreadSyncError", {
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail ?? THREAD_SYNC_ERROR;
  }
}

export type EnvironmentThreadStatus = "empty" | "cached" | "synchronizing" | "live" | "deleted";

/** What the end of a thread's timeline says while its messages load or sync. */
export type ThreadSyncPhase = "loading" | "syncing" | "failed";

export function resolveThreadSyncPhase(input: {
  readonly detailExists: boolean;
  readonly shellExists: boolean;
  readonly status: EnvironmentThreadStatus;
  readonly hasError: boolean;
}): ThreadSyncPhase | null {
  if (!input.shellExists) {
    return null;
  }

  switch (input.status) {
    case "empty":
    case "cached":
    case "synchronizing":
      if (!input.detailExists) return "loading";
      return input.hasError ? "failed" : "syncing";
    case "deleted":
    case "live":
      return null;
  }
}

export interface EnvironmentThreadState {
  readonly data: Option.Option<OrchestrationV2ThreadProjection>;
  readonly status: EnvironmentThreadStatus;
  readonly error: Option.Option<ThreadSyncError>;
  /**
   * Errors here are thread/history-local and must not be promoted into the environment
   * disconnect path.
   */
  readonly history: ThreadHistoryMeta;
  /** The last server sequence `data` reflects, so readers can tell a write has landed without searching paged-out history. */
  readonly sequence: number;
}

export const EMPTY_ENVIRONMENT_THREAD_STATE: EnvironmentThreadState = {
  data: Option.none(),
  status: "empty",
  error: Option.none(),
  history: EMPTY_THREAD_HISTORY_META,
  sequence: 0,
};

/**
 * Returns a human-readable invariant violation if `state` encodes an illegal
 * combination of thread sync status, data, and sequence, or `null` when valid.
 */
export function validateEnvironmentThreadState(state: EnvironmentThreadState): string | null {
  if (!Number.isInteger(state.sequence) || state.sequence < 0) {
    return `sequence must be a non-negative integer (got ${state.sequence})`;
  }
  switch (state.status) {
    case "empty":
      if (Option.isSome(state.data)) return "empty thread state must not carry projection data";
      if (state.sequence !== 0) {
        return `empty thread state must have sequence=0 (got ${state.sequence})`;
      }
      return null;
    case "cached":
      if (Option.isNone(state.data)) return "cached thread state requires projection data";
      return null;
    case "live":
      if (Option.isNone(state.data)) return "live thread state requires projection data";
      return null;
    case "deleted":
      if (Option.isSome(state.data)) return "deleted thread state must not carry projection data";
      if (Option.isSome(state.error)) return "deleted thread state must not carry an error";
      return null;
    case "synchronizing":
      return null;
  }
}

export function isValidEnvironmentThreadState(state: EnvironmentThreadState): boolean {
  return validateEnvironmentThreadState(state) === null;
}

export function assertValidEnvironmentThreadState(
  state: EnvironmentThreadState,
): EnvironmentThreadState {
  const violation = validateEnvironmentThreadState(state);
  if (violation !== null) {
    throw new Error(`Invalid EnvironmentThreadState: ${violation}`);
  }
  return state;
}

export function createEnvironmentThreadState(next: EnvironmentThreadState): EnvironmentThreadState {
  return assertValidEnvironmentThreadState(next);
}

/**
 * A thread holds a write once it has applied the write's commit sequence. A bounded
 * projection can page the message out later, so finding it is only a fallback for
 * servers that do not report the sequence.
 */
export function threadHasCaughtUpTo(
  write: { readonly messageId: string; readonly sequence?: number | undefined },
  thread: {
    readonly sequence: number;
    readonly messages: ReadonlyArray<{ readonly id: string }> | undefined;
  },
): boolean {
  if (write.sequence !== undefined && thread.sequence >= write.sequence) return true;
  return thread.messages?.some((entry) => entry.id === write.messageId) ?? false;
}
