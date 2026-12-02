import {
  ANYCHAT_THREAD_TAG,
  ProjectId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as AnychatSync from "./sync.ts";

const projectId = ProjectId.make("project-1");

const threadEvent = (
  type: string,
  threadId: string,
  thread: { readonly title?: string; readonly tags?: ReadonlyArray<string> },
) =>
  ({
    type,
    threadId: ThreadId.make(threadId),
    payload: { id: threadId, projectId, title: thread.title ?? "Plan", tags: thread.tags },
  }) as unknown as OrchestrationV2DomainEvent;

const chat = { tags: [ANYCHAT_THREAD_TAG] };

/** The PATCH requests the sync sends for `events`. */
const syncedRequests = (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  environment: NodeJS.ProcessEnv = {
    T3CODE_ANYCHAT_URL: "http://anychat.test",
    T3CODE_ANYCHAT_TOKEN: "upstream-token",
  },
  missingKey?: string,
) =>
  Effect.gen(function* () {
    const sent: Array<{ url: string; method: string; auth?: string; body: unknown }> = [];
    // Resolved once the sync has handled every event.
    const done = yield* Deferred.make<void>();
    let subscribed = false;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : null;
        sent.push({
          url: request.url,
          method: request.method,
          ...(request.headers.authorization ? { auth: request.headers.authorization } : {}),
          body,
        });
        const missing = missingKey !== undefined && request.url.endsWith(`/${missingKey}`);
        return HttpClientResponse.fromWeb(
          request,
          Response.json({}, { status: missing ? 404 : 200 }),
        );
      }),
    );
    yield* Layer.build(
      AnychatSync.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              streamDomainEvents: Stream.fromEffectDrain(
                Effect.sync(() => {
                  subscribed = true;
                }),
              ).pipe(
                Stream.concat(Stream.fromIterable(events)),
                Stream.concat(Stream.fromEffectDrain(Deferred.succeed(done, undefined))),
              ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              getShell: () => Effect.succeedSome({ title: "Web" } as never),
            }),
            Layer.succeed(HttpClient.HttpClient, client),
            Layer.succeed(HostProcess.Environment, environment),
          ),
        ),
      ),
    );
    // Without a configured server the sync never subscribes, so nothing marks it done.
    if (environment.T3CODE_ANYCHAT_URL === undefined) return { sent, subscribed };
    yield* Deferred.await(done);
    return { sent, subscribed };
  }).pipe(Effect.scoped, Effect.runPromise);

describe("Chat thread sync", () => {
  it("sends a Chat thread's archive state and title to anychat-web", async () => {
    const { sent } = await syncedRequests([
      threadEvent("thread.archived", "thread-1", chat),
      threadEvent("thread.unarchived", "thread-1", chat),
      threadEvent("thread.metadata-updated", "thread-1", { ...chat, title: "Renamed" }),
    ]);
    const url = "http://anychat.test/v1/projects/t3/threads/thread-1";
    expect(sent).toEqual([
      { url, method: "PATCH", auth: "Bearer upstream-token", body: { status: "done" } },
      { url, method: "PATCH", auth: "Bearer upstream-token", body: { status: "open" } },
      { url, method: "PATCH", auth: "Bearer upstream-token", body: { title: "[Web] Renamed" } },
    ]);
  });

  it("leaves other threads and other changes alone", async () => {
    const { sent } = await syncedRequests([
      threadEvent("thread.archived", "classic", { tags: ["anychat"] }),
      threadEvent("thread.metadata-updated", "classic", {}),
      threadEvent("thread.settled", "thread-1", chat),
      threadEvent("thread.pinned", "thread-1", chat),
    ]);
    expect(sent).toEqual([]);
  });

  it("does nothing while no anychat server is configured", async () => {
    const { sent, subscribed } = await syncedRequests(
      [threadEvent("thread.archived", "thread-1", chat)],
      {},
    );
    expect(subscribed).toBe(false);
    expect(sent).toEqual([]);
  });

  it("keeps going after a failed update", async () => {
    const { sent } = await syncedRequests(
      [
        threadEvent("thread.archived", "thread-1", chat),
        threadEvent("thread.archived", "thread-2", chat),
      ],
      undefined,
      "thread-1",
    );
    expect(sent.map((request) => request.url)).toEqual([
      "http://anychat.test/v1/projects/t3/threads/thread-1",
      "http://anychat.test/v1/projects/t3/threads/thread-2",
    ]);
  });
});
