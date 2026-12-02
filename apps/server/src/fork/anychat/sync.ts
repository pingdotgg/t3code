import { isAnychatThread, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import { anychatConfig } from "./anychat.ts";

type AnychatPatch = { readonly status: "open" | "done" } | { readonly title: string };

/**
 * Mirrors Chat thread archive state and title changes to `anychat-web` on a best-effort basis.
 * Failed updates are logged and not retried; the next change to the same field sends its current value.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* anychatConfig;
    if (config === null) return;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);

    const patchFor = Effect.fn("AnychatSync.patchFor")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      if (
        event.type !== "thread.archived" &&
        event.type !== "thread.unarchived" &&
        event.type !== "thread.metadata-updated"
      ) {
        return null;
      }
      const thread = event.payload;
      if (!isAnychatThread(thread)) return null;
      if (event.type === "thread.archived") return { status: "done" } satisfies AnychatPatch;
      if (event.type === "thread.unarchived") return { status: "open" } satisfies AnychatPatch;
      const project = Option.getOrNull(yield* projects.getShell(thread.projectId));
      return {
        title: project === null ? thread.title : `[${project.title}] ${thread.title}`,
      } satisfies AnychatPatch;
    });

    const sync = Effect.fn("AnychatSync.sync")(
      function* (event: OrchestrationV2DomainEvent) {
        const body = yield* patchFor(event);
        if (body === null) return;
        const thread = `${encodeURIComponent(config.project)}/threads/${encodeURIComponent(event.threadId)}`;
        yield* client.execute(
          HttpClientRequest.patch(`${config.url}/v1/projects/${thread}`).pipe(
            HttpClientRequest.setHeaders(
              config.token === undefined ? {} : { authorization: `Bearer ${config.token}` },
            ),
            HttpClientRequest.bodyJsonUnsafe(body),
          ),
        );
      },
      Effect.scoped,
      Effect.catchCause((cause) => Effect.logWarning("Chat thread sync failed", { cause })),
    );

    // Domain events start at the latest one; a change made while the server was down is not sent.
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, sync).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Chat thread sync stopped", { cause })),
      ),
    );
  }),
);
