import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type McpAppRequestError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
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

const makeAppThread = (
  id: ThreadId,
  lineage: OrchestrationV2AppThread["lineage"],
): OrchestrationV2AppThread => ({
  id,
  projectId,
  title: id,
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  activeProviderThreadId: id === threadId ? providerThreadId : null,
  lineage,
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const appProviderThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver, nativeId: "native-thread-app", strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

const appItem: OrchestrationV2TurnItem = {
  id: itemId,
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: now,
  type: "dynamic_tool",
  toolName: "weather.get_weather",
  input: {},
  output: { t3McpApp: app },
};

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
      providerSession: {
        id: input.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: input.modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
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
  const layerRequests = McpAppRequests.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerThreads, layerModelContext)),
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
    projections.apply({
      id: EventId.make(`event:thread:${thread.id}`),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: now,
      payload: thread,
    });
  yield* putThread(
    makeAppThread(threadId, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    }),
  );
  yield* projections.apply({
    id: EventId.make("event:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: appProviderThread,
  });
  yield* projections.apply({
    id: EventId.make("event:turn-item"),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: appItem,
  });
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
        parentThreadId: threadId,
        relationshipToParent: "fork",
        rootThreadId: threadId,
      }),
    );
    yield* putThread(
      makeAppThread(unrelatedId, {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: unrelatedId,
      }),
    );
    for (let depth = 1; depth <= 70; depth += 1) {
      yield* putThread(
        makeAppThread(deepForkId(depth), {
          parentThreadId: depth === 1 ? threadId : deepForkId(depth - 1),
          relationshipToParent: "fork",
          rootThreadId: threadId,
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
    const calls: Array<{ server: string; tool: string; reusingApproval?: boolean }> = [];
    const appOnly = { inputSchema: { type: "object" }, _meta: { ui: { visibility: ["app"] } } };
    const save = { ...appOnly, name: "save", requiresApproval: false };
    const mcpApps: ProviderAdapter.ProviderAdapterMcpApps = {
      listTools: () =>
        Effect.succeed([
          { name: "refresh", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          save,
          { ...appOnly, name: "ask", requiresApproval: true },
          { ...appOnly, name: "delete", annotations: { destructiveHint: true } },
          { ...appOnly, name: "load", annotations: { readOnlyHint: true } },
          { name: "unannotated", inputSchema: { type: "object" } },
          { ...appOnly, name: "shared", _meta: { ui: { visibility: ["app", "model"] } } },
          {
            name: "model_only",
            inputSchema: { type: "object" },
            _meta: { ui: { visibility: ["model"] } },
          },
        ]),
      callTool: (input) =>
        Effect.sync(() => {
          calls.push({
            server: input.server,
            tool: input.tool,
            ...(input.reusingApproval ? { reusingApproval: true } : {}),
          });
          return { content: [{ type: "text", text: "ok" }] };
        }),
      readResource: () => Effect.succeed({ contents: [] }),
    };
    return { calls, mcpApps, save };
  };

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

  it.effect(
    "reserves repeat approval for app-only writes without a destructive hint or provider rule",
    () => {
      const { mcpApps } = makeMcpApps();
      return Effect.gen(function* () {
        yield* seedAppThread();
        const requests = yield* McpAppRequests.McpAppRequests;
        for (const name of [
          "save",
          "ask",
          "delete",
          "load",
          "unannotated",
          "shared",
          "model_only",
        ]) {
          const info = yield* requests.toolInfo({ threadId, itemId, name });
          assert.equal(info.canApproveRepeats === true, name === "save");
          assert.notProperty(info.tool, "requiresApproval");
        }
      }).pipe(Effect.provide(makeLayer({ mcpApps })));
    },
  );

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

  it.effect("rechecks a repeat approval when the tool policy changes before dispatch", () => {
    const { calls, mcpApps, save } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const call = { threadId, itemId, name: save.name, arguments: {} };
      const repeat = { ...call, repeatApprovalTitle: save.name };
      assert.isTrue((yield* requests.toolInfo(call)).canApproveRepeats);
      save.requiresApproval = true;
      assert.equal(yield* reason(requests.callTool(repeat)), "tool-not-callable");
      yield* requests.callTool(call);
      save.requiresApproval = false;
      assert.equal(
        yield* reason(requests.callTool({ ...repeat, repeatApprovalTitle: "Other" })),
        "tool-not-callable",
      );
      yield* requests.callTool(repeat);
      assert.deepEqual(calls, [
        { server: "weather", tool: "save" },
        { server: "weather", tool: "save", reusingApproval: true },
      ]);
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
