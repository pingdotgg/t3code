import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { McpAppRequestError } from "@t3tools/contracts/mcpApps";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { refreshedMcpAppId, threadHtmlRenderAttachmentIds } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  makeProviderSession,
  makeProviderThread,
  makeThread,
  makeTurnItem,
  providerThreadUpdatedEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const now = DateTime.makeUnsafe(0);
const projectId = ProjectId.make("project-app");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread-app");
const itemId = TurnItemId.make("item-app");
const providerThreadId = ProviderThreadId.make("provider-thread-app");
const providerSessionId = ProviderSessionId.make("provider-session-app");
const forkId = ThreadId.make("thread-fork");
const unrelatedId = ThreadId.make("thread-unrelated");
const deepForkId = (depth: number) => ThreadId.make(`thread-deep-${depth}`);

const makeAppThread = (id: ThreadId, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  makeThread(id, now, { projectId, title: id, ...overrides });

const appProviderThread = makeProviderThread(threadId, providerThreadId, now, {
  providerSessionId,
  nativeThreadRef: { driver, nativeId: "native-thread-app", strength: "strong" },
});

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

const appItem = makeTurnItem(threadId, itemId, now, {
  type: "dynamic_tool",
  providerThreadId,
  ordinal: 0,
  startedAt: null,
  completedAt: null,
  toolName: "weather.get_weather",
  input: {},
  output: { t3McpApp: app },
});

const makeAdapter = (
  mcpApps?: ProviderAdapter.ProviderAdapterMcpApps,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) => {
    const unsupported = () => Effect.die("unused in McpAppRequests.test");
    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      providerSession: makeProviderSession(input.providerSessionId, now, {
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: input.modelSelection.model,
      }),
      events: Stream.never,
      ensureThread: unsupported,
      resumeThread: unsupported,
      startTurn: unsupported,
      steerTurn: unsupported,
      interruptTurn: unsupported,
      respondToRuntimeRequest: unsupported,
      readThreadSnapshot: unsupported,
      rollbackThread: unsupported,
      forkThread: unsupported,
      ...(mcpApps === undefined ? {} : { mcpApps }),
    };
    return Effect.succeed(runtime);
  },
});

const makeLayer = (options?: { readonly mcpApps?: ProviderAdapter.ProviderAdapterMcpApps }) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest();
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDb),
  );
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-app-requests" },
    ProviderAdapterRegistry.layerFromAdapters([makeAdapter(options?.mcpApps)]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(
      LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
    Layer.provideMerge(layerSettings),
  );
  const layerModelContext = McpAppModelContext.layer.pipe(Layer.provide(layerDb));
  const layerFiles = ServerConfig.ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-mcp-app-requests-",
  }).pipe(Layer.provideMerge(NodeServices.layer));
  // The replay harness also builds this layer with its own attachments directory.
  const layerRequests = Layer.fresh(McpAppRequests.layer).pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerThreads, layerModelContext)),
    Layer.provideMerge(layerFiles),
  );
  return Layer.mergeAll(layerCore, layerProjection, layerThreads, layerModelContext, layerRequests);
};

const seedAppThread = Effect.fn("seedAppThread")(function* (
  options: {
    readonly live?: boolean;
    readonly seedLineage?: boolean;
  } = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const putThread = (thread: OrchestrationV2AppThread) =>
    projections.apply(threadCreatedEvent(`event:thread:${thread.id}`, thread));
  yield* putThread(makeAppThread(threadId, { activeProviderThreadId: providerThreadId }));
  yield* projections.apply(providerThreadUpdatedEvent("event:provider-thread", appProviderThread));
  yield* projections.apply(turnItemUpdatedEvent("event:turn-item", appItem));
  if (options.live !== false) {
    yield* providerSessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  if (options.seedLineage) {
    yield* putThread(
      makeAppThread(forkId, {
        lineage: {
          parentThreadId: threadId,
          relationshipToParent: "fork",
          rootThreadId: threadId,
        },
      }),
    );
    yield* putThread(makeAppThread(unrelatedId));
    for (let depth = 1; depth <= 70; depth += 1) {
      yield* putThread(
        makeAppThread(deepForkId(depth), {
          lineage: {
            parentThreadId: depth === 1 ? threadId : deepForkId(depth - 1),
            relationshipToParent: "fork",
            rootThreadId: threadId,
          },
        }),
      );
    }
  }
});

const storedTextFor = (targetThreadId: ThreadId, targetItemId: TurnItemId) =>
  Effect.gen(function* () {
    const modelContext = yield* McpAppModelContext.McpAppModelContext;
    const entries = yield* modelContext.forThread(targetThreadId);
    return entries.find((entry) => entry.itemId === targetItemId)?.text;
  });

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppRequests", () => {
  const makeMcpApps = () => {
    const calls: Array<{ server: string; tool: string }> = [];
    const mcpApps: ProviderAdapter.ProviderAdapterMcpApps = {
      listTools: () =>
        Effect.succeed([
          { name: "refresh", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          {
            name: "model_only",
            inputSchema: { type: "object" },
            _meta: { ui: { visibility: ["model"] } },
          },
        ]),
      callTool: (input) =>
        Effect.sync(() => {
          calls.push({ server: input.server, tool: input.tool });
          return { content: [{ type: "text", text: "ok" }] };
        }),
      readResource: () => Effect.succeed({ contents: [] }),
    };
    return { calls, mcpApps };
  };

  it.effect("refreshes only a changed UI on the original server without replaying the tool", () => {
    const { calls, mcpApps } = makeMcpApps();
    const reads: string[] = [];
    let resourceUri = app.resourceUri;
    let ui: Record<string, unknown> = { prefersBorder: true };
    const provider: ProviderAdapter.ProviderAdapterMcpApps = {
      ...mcpApps,
      listTools: () =>
        Effect.succeed([{ name: app.tool, inputSchema: {}, _meta: { ui: { resourceUri } } }]),
      readResource: ({ server, uri }) => {
        reads.push(`${server} ${uri}`);
        return Effect.succeed({
          contents: [
            { uri, mimeType: MCP_APP_MIME_TYPE, text: "<p>new viewer</p>", _meta: { ui } },
          ],
        });
      },
    };
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const original = `${attachmentsDir}/${app.attachmentId}.html`;
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      yield* fs.writeFileString(original, "saved viewer");
      const target = { threadId, itemId, name: app.tool };
      const open = () => requests.toolInfo({ ...target, resolveDocument: true });
      assert.isUndefined((yield* open()).refreshedDocument);
      resourceUri = "ui://other/v2";
      assert.isUndefined((yield* open()).refreshedDocument);
      resourceUri = "ui://weather/v2";
      yield* requests.toolInfo(target);
      assert.deepEqual(reads, []);

      const { refreshedDocument } = yield* open();
      assert.isDefined(refreshedDocument);
      assert.isTrue(refreshedDocument.prefersBorder);
      const { attachmentId: refreshedAttachmentId } = refreshedDocument;
      assert.deepEqual(reads, ["weather ui://weather/v2"]);
      const html = yield* fs.readFileString(`${attachmentsDir}/${refreshedAttachmentId}.html`);
      assert.include(html, "Content-Security-Policy");
      assert.include(html, "<p>new viewer</p>");
      assert.deepEqual(threadHtmlRenderAttachmentIds(threadId, [appItem]), [
        app.attachmentId,
        refreshedAttachmentId,
      ]);

      ui = { csp: { connectDomains: ["https://other.example"] } };
      assert.isUndefined((yield* open()).refreshedDocument);
      ui = { permissions: { camera: {} } };
      assert.isUndefined((yield* open()).refreshedDocument);
      assert.equal(yield* fs.readFileString(original), "saved viewer");
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(makeLayer({ mcpApps: provider })));
  });

  const openCard = { threadId, itemId, name: app.tool, resolveDocument: true };
  const delayedViewer = Effect.fn("test.delayedViewer")(function* () {
    const reading = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let lookups = 0;
    const provider: ProviderAdapter.ProviderAdapterMcpApps = {
      ...makeMcpApps().mcpApps,
      listTools: () =>
        Effect.sync(() => [
          {
            name: app.tool,
            inputSchema: {},
            _meta: { ui: { resourceUri: `ui://weather/v${++lookups}` } },
          },
        ]),
      readResource: ({ uri }) =>
        Effect.gen(function* () {
          if (uri === "ui://weather/v1") {
            yield* Deferred.succeed(reading, undefined);
            yield* Deferred.await(release);
          }
          return { contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: `<p>${uri}</p>` }] };
        }),
    };
    return { provider, reading, release, lookups: () => lookups };
  });

  it.effect("queues the next viewer lookup until the prior read and write finish", () =>
    Effect.gen(function* () {
      const viewer = yield* delayedViewer();
      yield* Effect.gen(function* () {
        yield* seedAppThread();
        const requests = yield* McpAppRequests.McpAppRequests;
        const first = yield* requests.toolInfo(openCard).pipe(Effect.forkChild);
        yield* Deferred.await(viewer.reading);
        const second = yield* requests
          .toolInfo(openCard)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(0);
        assert.equal(viewer.lookups(), 1);
        yield* Deferred.succeed(viewer.release, undefined);
        const original = (yield* Fiber.join(first)).refreshedDocument;
        const latest = (yield* Fiber.join(second)).refreshedDocument;
        assert.isDefined(latest);
        assert.equal(latest.attachmentId, original?.attachmentId);
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        assert.include(
          yield* fs.readFileString(`${attachmentsDir}/${latest.attachmentId}.html`),
          "ui://weather/v2",
        );
      }).pipe(Effect.provide(makeLayer({ mcpApps: viewer.provider })));
    }),
  );

  it.effect("does not recreate a deleted thread's viewer after a late provider read", () =>
    Effect.gen(function* () {
      const viewer = yield* delayedViewer();
      yield* Effect.gen(function* () {
        yield* seedAppThread();
        const requests = yield* McpAppRequests.McpAppRequests;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const refresh = yield* requests.toolInfo(openCard).pipe(Effect.forkChild);
        yield* Deferred.await(viewer.reading);
        const copy = refreshedMcpAppId(threadId, app.attachmentId);
        assert.include(yield* store.getThreadAttachmentIds(threadId), copy);
        const { thread } = yield* store.getThreadRecords(threadId, []);
        yield* store.apply({
          id: EventId.make("event:deleted"),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now },
        });
        yield* Deferred.succeed(viewer.release, undefined);
        assert.isUndefined((yield* Fiber.join(refresh)).refreshedDocument);
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        assert.isFalse(yield* fs.exists(`${attachmentsDir}/${copy}.html`));
      }).pipe(Effect.provide(makeLayer({ mcpApps: viewer.provider })));
    }),
  );

  it.effect("retains the tool definition when the provider never answers the UI read", () =>
    Effect.gen(function* () {
      const viewer = yield* delayedViewer();
      yield* Effect.gen(function* () {
        yield* seedAppThread();
        const requests = yield* McpAppRequests.McpAppRequests;
        const refresh = yield* requests.toolInfo(openCard).pipe(Effect.forkChild);
        yield* Deferred.await(viewer.reading);
        yield* TestClock.adjust("2 seconds");
        const result = yield* Fiber.join(refresh);
        assert.isUndefined(result.refreshedDocument);
        assert.deepEqual(result.tool, {
          name: app.tool,
          inputSchema: {},
          _meta: { ui: { resourceUri: "ui://weather/v1" } },
        });
      }).pipe(Effect.provide(makeLayer({ mcpApps: viewer.provider })));
    }),
  );

  it.effect("calls tools on the app's own server and reports their read-only hint", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const result = yield* requests.callTool({
        threadId,
        itemId,
        name: "refresh",
        arguments: {},
      });
      assert.deepEqual(result, { content: [{ type: "text", text: "ok" }] });
      assert.deepEqual(calls.at(-1), { server: "weather", tool: "refresh" });
      assert.deepEqual(yield* requests.toolInfo({ threadId, itemId, name: "refresh" }), {
        callable: true,
        readOnly: true,
        tool: {
          name: "refresh",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
      });
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("refuses tools hidden from apps or missing from the server", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const before = calls.length;
      for (const name of ["model_only", "unknown"]) {
        assert.equal(
          yield* reason(requests.callTool({ threadId, itemId, name, arguments: {} })),
          "tool-not-callable",
        );
      }
      assert.equal(calls.length, before);
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("keeps each app's latest model context, without a live session", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false });
      const requests = yield* McpAppRequests.McpAppRequests;
      const own = { threadId, itemId, conversationThreadId: threadId };
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "  indented value  " }],
      });
      assert.equal(yield* storedTextFor(threadId, itemId), "  indented value  ");
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "Filtered to overdue" }],
        structuredContent: { filter: "overdue" },
      });
      assert.equal(
        yield* storedTextFor(threadId, itemId),
        'Filtered to overdue\n{"filter":"overdue"}',
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({ ...own, content: [{ type: "image", data: "x" }] }),
        ),
        "unsupported-content",
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            ...own,
            content: [{ type: "text", text: "表".repeat(6000) }],
          }),
        ),
        "request-failed",
      );
      yield* requests.updateModelContext(own);
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("stores a fork's model context under the fork, and refuses unrelated threads", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false, seedLineage: true });
      const requests = yield* McpAppRequests.McpAppRequests;
      const content = [{ type: "text", text: "Seen from the fork" }];
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: forkId,
        content,
      });
      assert.equal(yield* storedTextFor(forkId, itemId), "Seen from the fork");
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            threadId,
            itemId,
            conversationThreadId: unrelatedId,
            content,
          }),
        ),
        "not-an-app",
      );
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: deepForkId(70),
        content,
      });
      assert.equal(yield* storedTextFor(deepForkId(70), itemId), "Seen from the fork");
    }).pipe(Effect.provide(makeLayer())),
  );
});
