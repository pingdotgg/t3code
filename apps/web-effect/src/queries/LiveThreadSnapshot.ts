import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { snapshotFromDetail, ThreadSnapshot } from "../domain/thread/timeline.ts";
import { SettingsCoreApi } from "../services/SettingsCoreApi.ts";
import { T3Server, T3ServerRequestError } from "../services/T3Server.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One thread's timeline as it streams in, its rows projected for the client's "Tool calls in
 * chat" from the first one, so a thread never paints its tool calls before the setting lands.
 * Servers without rich snapshots send the thread's detail instead, projected to the same shape.
 */
export class LiveThreadSnapshot extends Query.StreamService<LiveThreadSnapshot>()(
  "thread/LiveThreadSnapshot",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      /** Find is open: as apps/web, zen shows as "Hide all" so its matches have rows to land on. */
      finding: Schema.optional(Schema.Boolean),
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
      const settings = yield* SettingsCoreApi;
      return ({ environmentId, threadId, finding, revealedMessageId }) => {
        const display = settings.clientSettings.pipe(
          Stream.map(({ toolCallVisibility, foldBackgroundUpdates }) => ({
            visibility:
              finding === true && toolCallVisibility === "zen" ? "hideAll" : toolCallVisibility,
            // apps/web: Find shows zen as "Hide all", but zen ignores this toggle either way.
            fold: foldBackgroundUpdates && toolCallVisibility !== "zen",
          })),
          Stream.changesWith(
            (left, right) => left.visibility === right.visibility && left.fold === right.fold,
          ),
        );
        return route.stream(
          environmentId,
          Stream.unwrap(
            Effect.gen(function* () {
              const api = yield* ThreadApi;
              const server = yield* T3Server;
              const snapshots = api.snapshots;
              return snapshots
                ? display.pipe(
                    Stream.switchMap(({ visibility: shown, fold }) =>
                      snapshots(threadId, {
                        visibility: shown,
                        ...(fold ? { foldBackgroundUpdates: true } : {}),
                        ...(shown === "zen" && revealedMessageId !== undefined
                          ? { revealedMessageId }
                          : {}),
                      }),
                    ),
                  )
                : Stream.zipLatest(display, server.threadStream(threadId)).pipe(
                    Stream.map(([{ visibility: shown }, detail]) =>
                      snapshotFromDetail(detail, shown),
                    ),
                  );
            }),
          ),
        );
      };
    }),
  );
}

/** A view's snapshot args: the thread, and what of the view its rows follow. */
export function liveThreadSnapshotArgs(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  view: { readonly finding?: boolean; readonly revealedMessageId?: string | undefined } = {},
) {
  return {
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    ...(view.finding === true ? { finding: true } : {}),
    ...(view.revealedMessageId === undefined ? {} : { revealedMessageId: view.revealedMessageId }),
  };
}
