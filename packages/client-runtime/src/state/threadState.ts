import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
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
 * A thread holds a write once it has applied the write's commit sequence. A bounded
 * projection can page the message out later, so finding it is a fallback for servers
 * that do not report the sequence, as is a write older than the loaded window.
 */
export function threadHasCaughtUpTo(
  write: {
    readonly messageId: string;
    readonly sequence?: number | undefined;
    readonly createdAt?: string | undefined;
  },
  thread: {
    readonly sequence: number;
    readonly messages: ReadonlyArray<{ readonly id: string }> | undefined;
    readonly hasMoreHistory?: boolean | undefined;
    readonly oldestLoadedAt?: string | null | undefined;
  },
): boolean {
  if (write.sequence !== undefined && thread.sequence >= write.sequence) return true;
  if (thread.messages?.some((entry) => entry.id === write.messageId) === true) return true;
  return (
    write.sequence === undefined &&
    write.createdAt !== undefined &&
    thread.hasMoreHistory === true &&
    thread.oldestLoadedAt != null &&
    write.createdAt < thread.oldestLoadedAt
  );
}

/** ISO time of the oldest loaded timeline item, the bound sequenceless writes are judged against. */
export function threadOldestLoadedAt(
  visibleTurnItems: ReadonlyArray<{
    readonly item: { readonly startedAt: DateTime.Utc | null; readonly updatedAt?: DateTime.Utc };
  }>,
): string | null {
  const oldest = visibleTurnItems[0]?.item;
  const at = oldest?.startedAt ?? oldest?.updatedAt;
  return at === undefined ? null : DateTime.formatIso(at);
}
