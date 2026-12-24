import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { PreviewApi, PreviewRequestError } from "../services/PreviewApi.ts";
import { environmentRouter } from "./environment.ts";

const pageOf = (snapshot: PreviewSessionSnapshot | undefined) =>
  snapshot === undefined || snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;

/** The page a thread's browser tab shows as it navigates, or null while it shows none. */
export class LivePreviewTabUrl extends Query.StreamService<LivePreviewTabUrl>()(
  "preview/LivePreviewTabUrl",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId, tabId: Schema.String },
    success: Schema.NullOr(Schema.String),
    error: PreviewRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<PreviewApi>();
      return ({ environmentId, threadId, tabId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.map(PreviewApi, (api) =>
              Stream.concat(
                Stream.fromEffect(
                  Effect.map(api.list(threadId), (sessions) =>
                    pageOf(sessions.find((session) => session.tabId === tabId)),
                  ),
                ),
                api.events.pipe(
                  Stream.filter((event) => event.threadId === threadId && event.tabId === tabId),
                  Stream.map((event) =>
                    event.type === "closed"
                      ? null
                      : event.type === "failed"
                        ? event.url
                        : pageOf(event.snapshot),
                  ),
                ),
              ),
            ),
          ),
        );
    }),
  );
}
