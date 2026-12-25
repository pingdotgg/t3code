import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { T4NoticeAction } from "@t3tools/contracts/t4Notice";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export interface ThreadNotice {
  readonly threadId: ThreadId;
  /** Names the notice within its turn. Posting it again changes the one already shown. */
  readonly key: string;
  /** Picks the turn that ran then, however long the chat has gone on. The latest by default. */
  readonly at?: DateTime.Utc;
  readonly title: string;
  readonly message: string;
  readonly level: "info" | "warning" | "error";
  readonly action?: T4NoticeAction;
}

/** Shows T4's own notices in a chat, in every client that shows the chat. */
export class ThreadNotices extends Context.Service<
  ThreadNotices,
  {
    /** Best effort: a notice that cannot be shown never fails what it is about. */
    readonly post: (notice: ThreadNotice) => Effect.Effect<void>;
  }
>()("t3/t4/ThreadNotices") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const post = Effect.fn("ThreadNotices.post")(
    function* ({ threadId, key, at, title, message, level, action }: ThreadNotice) {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      const run = runs.findLast(
        ({ providerThreadId, startedAt }) =>
          providerThreadId !== null &&
          (at === undefined || (startedAt !== null && DateTime.isLessThanOrEqualTo(startedAt, at))),
      );
      if (run === undefined) return;
      const now = yield* DateTime.now;
      const signal = `t4:${key}`;
      const commandId = CommandId.make(
        `command:t4-notice:${run.id}:${key}:${DateTime.toEpochMillis(now)}`,
      );
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId, commandId }),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId: run.id, signal }),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position.
              ordinal: 0,
              status: "completed",
              title,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message,
              level,
              ...(action === undefined ? {} : { t4Action: action }),
            },
          },
        ],
      });
    },
    (effect, { threadId, key }) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("t4.thread-notice-failed", {
            threadId,
            key,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }),
        ),
      ),
  );
  return ThreadNotices.of({ post });
});

export const layer = Layer.effect(ThreadNotices, make);
