import { EnvironmentId, ThreadId, type ClientSettings } from "@t3tools/contracts";
import { ToolCallVisibility } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { snapshotFromDetail, ThreadSnapshot } from "../domain/thread/timeline.ts";
import { T3Server, T3ServerRequestError } from "../services/T3Server.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One thread's timeline as it streams in. Servers without rich snapshots send the thread's
 * detail instead, projected to the same shape.
 */
export class LiveThreadSnapshot extends Query.StreamService<LiveThreadSnapshot>()(
  "thread/LiveThreadSnapshot",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      /** The client's "Tool calls in chat" setting, which the rows are projected for. */
      toolCallVisibility: Schema.optional(ToolCallVisibility),
      /** The message a citation reveals, which zen shows even when it is not a final answer. */
      revealedMessageId: Schema.optional(Schema.String),
    },
    success: ThreadSnapshot,
    error: T3ServerRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi | T3Server>();
      return ({ environmentId, threadId, toolCallVisibility, revealedMessageId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.gen(function* () {
              const api = yield* ThreadApi;
              const server = yield* T3Server;
              return api.snapshots
                ? api.snapshots(threadId, {
                    ...(toolCallVisibility === undefined ? {} : { visibility: toolCallVisibility }),
                    ...(revealedMessageId === undefined ? {} : { revealedMessageId }),
                  })
                : server
                    .threadStream(threadId)
                    .pipe(Stream.map((detail) => snapshotFromDetail(detail, toolCallVisibility)));
            }),
          ),
        );
    }),
  );
}

/**
 * A view's snapshot args: the rows follow the client's "Tool calls in chat" setting. As apps/web,
 * zen shows the tool calls' rows while find is open, so its matches have somewhere to land.
 */
export function liveThreadSnapshotArgs(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  settings: AsyncResult.AsyncResult<ClientSettings, unknown>,
  view: { readonly finding?: boolean; readonly revealedMessageId?: string | undefined } = {},
) {
  const preferred = Option.getOrUndefined(AsyncResult.value(settings))?.toolCallVisibility;
  const visibility = view.finding === true && preferred === "zen" ? "hideAll" : preferred;
  return {
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    ...(visibility === undefined || visibility === "showAll"
      ? {}
      : { toolCallVisibility: visibility }),
    ...(visibility === "zen" && view.revealedMessageId !== undefined
      ? { revealedMessageId: view.revealedMessageId }
      : {}),
  };
}
