import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { createAttachmentId, createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as HtmlRender from "../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import { layerStandard } from "../../mcp/toolkits/preview/handlers.ts";
import { PreviewStandardToolkit } from "../../mcp/toolkits/preview/tools.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import {
  makeMessage,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../orchestration-v2/testkit/PersistenceFixtures.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as ArtifactCapture from "./ArtifactCapture.ts";
import { layerPlatform, writeFile } from "./artifacts.testkit.ts";

const threadId = ThreadId.make("thread-1");

/**
 * Given to a service's layer only, as the server does. The hooks are a reference with a default,
 * so a place that loses its line, or its way to the hooks, would keep nothing and say nothing.
 */
const recordingHooks = () => {
  const calls: Array<unknown> = [];
  const note = (call: unknown) => Effect.sync(() => void calls.push(call));
  return {
    calls,
    layer: Layer.succeed(ArtifactCapture.ArtifactCapture, {
      capture: note,
      beforeDelete: (ids) => note(["deleting", ...ids]),
    }),
  };
};

describe("the places in T3 Code that report artifacts", () => {
  it.effect("a drawn page", () =>
    Effect.gen(function* () {
      const hooks = recordingHooks();
      const { attachmentId } = yield* Effect.flatMap(HtmlRender.HtmlRender, (htmlRender) =>
        htmlRender.publish({
          localImages: true,
          threadId,
          html: "<p>Prices</p>",
          title: "Prices",
          height: 300,
        }),
      ).pipe(
        Effect.provide(
          HtmlRender.layer.pipe(
            Layer.provide(hooks.layer),
            Layer.provide(ThreadViewers.layer),
            Layer.provide(
              Layer.succeed(PreviewBrowser.PreviewBrowser, {
                executable: Effect.die("This test draws in no browser."),
                installed: Effect.succeedNone,
              }),
            ),
            Layer.provide(McpProviderSessions.layer),
          ),
        ),
      );
      assert.deepStrictEqual(hooks.calls, [
        { type: "page", threadId, attachmentId, title: "Prices" },
      ]);
    }).pipe(Effect.provide(layerPlatform)),
  );

  it.effect("a recording of the browser", () =>
    Effect.gen(function* () {
      const hooks = recordingHooks();
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      yield* writeFile(`${attachmentsDir}/${uploadedAttachmentId}.webm`, "video!");
      const environmentId = EnvironmentId.make("environment-1");
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const events = yield* broker.connect({ clientId: "client-1", environmentId });
      yield* Stream.runForEach(events, (event) =>
        event.type === "connected"
          ? Deferred.succeed(connected, undefined)
          : broker.respond({
              clientId: "client-1",
              connectionId: event.connectionId,
              requestId: event.request.requestId,
              ok: true,
              result: {
                id: "desktop-recording",
                tabId: PreviewTabId.make("tab-1"),
                path: "/desktop/recording.webm",
                mimeType: "video/webm",
                sizeBytes: 6,
                createdAt: "2026-11-01T10:00:00.000Z",
                uploadedAttachmentId,
              },
            }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);
      const toolkit = yield* PreviewStandardToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(layerStandard).pipe(Layer.provide(hooks.layer)),
        ),
      );
      const results = yield* toolkit.handle("preview_recording_stop", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider-session-1",
          thread: {
            threadId,
            providerSessionId: "provider-session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["preview"] as const),
          issuedAt: 1,
        }),
      );
      assert.deepStrictEqual(hooks.calls, [
        {
          type: "recording",
          threadId,
          attachmentId: (results.at(-1)!.result as { readonly id: string }).id,
          mimeType: "video/webm",
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer).pipe(
          Layer.provideMerge(layerPlatform),
        ),
      ),
    ),
  );

  it.effect("the deletion of attachments, as a deleted thread causes it", () => {
    const hooks = recordingHooks();
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const now = yield* DateTime.now;
      const attachmentId = createAttachmentId(threadId)!;
      yield* events.write({
        events: [
          threadCreatedEvent("created", makeThread(threadId, now)),
          messageUpdatedEvent(
            "asked",
            makeMessage(threadId, MessageId.make("message-1"), now, {
              role: "user",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "photo.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
            }),
          ),
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete"),
        threadId,
      });
      yield* worker.drain();
      assert.deepStrictEqual(hooks.calls, [["deleting", attachmentId]]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "artifact-hooks" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { runEffectWorker: false },
        ).pipe(Layer.provide(hooks.layer)),
      ),
    );
  });
});
