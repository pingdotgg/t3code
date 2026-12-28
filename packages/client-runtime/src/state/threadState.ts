import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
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
      if (input.hasError) return "failed";
      return input.detailExists ? "syncing" : "loading";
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
  /**
   * A thread kept in memory reopens as "live" before its stream has answered. Set until the
   * stream confirms the kept messages or brings the ones they lack.
   */
  readonly catchUpPending?: boolean;
}

/**
 * Whether the thread's messages still wait for the stream to confirm them. With a sidebar row
 * that is ahead of them (`isDetailBehindShell`) on a connected environment, a screen opening at
 * the thread's end keeps them out of sight: painting them shows the old end, then jumps. Ask per
 * opening and stop at the first `false`, because a live thread's row can lead its messages.
 */
export function isThreadCatchingUp(
  state: Pick<EnvironmentThreadState, "status" | "error" | "catchUpPending">,
): boolean {
  if (state.status === "deleted" || Option.isSome(state.error)) return false;
  return state.status !== "live" || state.catchUpPending === true;
}

export const EMPTY_ENVIRONMENT_THREAD_STATE: EnvironmentThreadState = {
  data: Option.none(),
  status: "empty",
  error: Option.none(),
  history: EMPTY_THREAD_HISTORY_META,
  sequence: 0,
};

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
