import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { threadKey } from "./entities.ts";

export type ThreadHistoryLoadEarlierResult =
  | { readonly _tag: "loaded" }
  | { readonly _tag: "noop" }
  | { readonly _tag: "busy" }
  | { readonly _tag: "error"; readonly message: string };

/** How a load may leave or fill a gap in the timeline. Only a client that draws gaps asks. */
export type ThreadHistoryRangeRequest = {
  /** Load back to the first page of the thread. */
  readonly throughStart?: boolean;
  /** With a target: take the page around it when it is far back, leaving a gap. */
  readonly detach?: boolean;
  /** Load the newest unloaded rows of the gap before this row. */
  readonly gapSeamItemId?: string;
  /** With a target: narrow loaded deferred-turn expansion to this run when known. */
  readonly runId?: RunId | null;
};

export type ThreadHistoryHandler = {
  readonly loadEarlier: (
    throughEntryId?: string,
    workAnchorId?: string,
    range?: ThreadHistoryRangeRequest,
  ) => Effect.Effect<ThreadHistoryLoadEarlierResult>;
  readonly reconcilePendingWork: () => Effect.Effect<void>;
};

export type ThreadHistoryRegistration = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly handler: ThreadHistoryHandler;
};

export class ThreadHistoryController extends Context.Service<
  ThreadHistoryController,
  {
    readonly register: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      handler: ThreadHistoryHandler,
    ) => Effect.Effect<ThreadHistoryRegistration>;
    readonly unregister: (registration: ThreadHistoryRegistration) => Effect.Effect<void>;
    readonly loadEarlier: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      throughEntryId?: string,
      workAnchorId?: string,
      range?: ThreadHistoryRangeRequest,
    ) => Effect.Effect<ThreadHistoryLoadEarlierResult>;
    readonly reconcilePendingWork: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/state/threadHistoryController") {}

export const layer: Layer.Layer<ThreadHistoryController> = Layer.effect(
  ThreadHistoryController,
  Effect.gen(function* () {
    const handlers = yield* Ref.make(new Map<string, ThreadHistoryHandler>());
    return ThreadHistoryController.of({
      register: Effect.fn("ThreadHistoryController.register", { attributes: routineSpan })(
        function (environmentId, threadId, handler) {
          return Ref.update(handlers, (current) => {
            const next = new Map(current);
            next.set(threadKey({ environmentId, threadId }), handler);
            return next;
          }).pipe(
            Effect.as({
              environmentId,
              threadId,
              handler,
            } satisfies ThreadHistoryRegistration),
          );
        },
      ),
      unregister: Effect.fn("ThreadHistoryController.unregister", { attributes: routineSpan })(
        function (registration) {
          return Ref.update(handlers, (current) => {
            const key = threadKey({
              environmentId: registration.environmentId,
              threadId: registration.threadId,
            });
            // Only remove when this registration still owns the slot. An older
            // fiber finalizer must not delete a newer handler for the same key.
            if (current.get(key) !== registration.handler) {
              return current;
            }
            const next = new Map(current);
            next.delete(key);
            return next;
          });
        },
      ),
      loadEarlier: Effect.fn("ThreadHistoryController.loadEarlier")(
        function (environmentId, threadId, throughEntryId, workAnchorId, range) {
          return Ref.get(handlers).pipe(
            Effect.flatMap((current) => {
              const handler = current.get(threadKey({ environmentId, threadId }));
              if (handler === undefined) {
                return Effect.succeed({ _tag: "noop" } satisfies ThreadHistoryLoadEarlierResult);
              }
              return handler.loadEarlier(throughEntryId, workAnchorId, range);
            }),
          );
        },
      ),
      reconcilePendingWork: Effect.fn("ThreadHistoryController.reconcilePendingWork")(
        function (environmentId, threadId) {
          return Ref.get(handlers).pipe(
            Effect.flatMap(
              (current) =>
                current.get(threadKey({ environmentId, threadId }))?.reconcilePendingWork() ??
                Effect.void,
            ),
          );
        },
      ),
    });
  }),
);
