import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  IDLE_WAKE_TOOL_NAME,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as IdleWake from "./IdleWake.ts";
import * as IdleWakeTools from "./IdleWakeTools.ts";

const THREAD = ThreadId.make("thread:idle-wake-tools");
const at = DateTime.makeUnsafe("2026-11-16T00:00:00.000Z");
const provider = ProviderInstanceId.make("codex");

const seed = ProjectionStore.ProjectionStoreV2.pipe(
  Effect.flatMap((store) =>
    store.apply({
      id: EventId.make("event:idle-wake-tools:created"),
      type: "thread.created",
      threadId: THREAD,
      occurredAt: at,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: THREAD,
        projectId: ProjectId.make("project:idle-wake-tools"),
        title: "idle wake tools",
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    } as OrchestrationV2DomainEvent),
  ),
);

const layer = McpHttpServer.toolkitRegistration(
  IdleWakeTools.IdleWakeToolkit,
  IdleWakeTools.layerHandlers,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
  Layer.provide(IdleWake.layer),
  Layer.provide(Layer.effectDiscard(seed)),
  Layer.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "t3-thread-cli", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t3-thread-cli", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const outside = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:idle-wake-tools"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "t3 thread cli", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const call = (args: Record<string, unknown>, caller: McpInvocationContext.McpInvocationScope) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: IDLE_WAKE_TOOL_NAME, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

it.layer(layer)(IDLE_WAKE_TOOL_NAME, (it) => {
  it.effect("schedules for a full-access outside client through the server's service", () =>
    Effect.gen(function* () {
      const args = {
        threadId: THREAD,
        wakeAt: "2026-11-16T01:00:00Z",
        guardPath: "/tmp/unread",
        dedupKey: "inbox",
      };
      const first = yield* call(args, outside("full-access"));
      assert.isFalse(first.isError ?? false, JSON.stringify(first.content));
      const result = first.structuredContent as { wakeId: string; coalesced: boolean };
      assert.isFalse(result.coalesced);
      const again = yield* call(args, outside("full-access"));
      assert.deepInclude(again.structuredContent as object, {
        wakeId: result.wakeId,
        wakeAt: "2026-11-16T01:00:00.000Z",
        coalesced: true,
      });
    }),
  );

  it.effect("names a guard file only for a full-access caller, even under a lower ceiling", () =>
    Effect.gen(function* () {
      // At an administrator's ceiling a client below full access may schedule owner work.
      const capped = McpInvocationContext.withRuntimeModeCeiling(outside("full-access"), "auto");
      const args = { threadId: THREAD, wakeAt: "2026-11-16T01:00:00Z" };
      const unguarded = yield* call(args, capped);
      assert.isFalse(unguarded.isError ?? false, JSON.stringify(unguarded.content));
      for (const caller of [capped, { ...outside("auto"), runtimeModeCeiling: "auto" as const }]) {
        const guarded = yield* call({ ...args, guardPath: "/etc/hostname" }, caller);
        assert.isTrue(guarded.isError);
        assert.include(JSON.stringify(guarded.content), "full-access");
      }
    }),
  );

  it.effect("refuses a read-only client, a relative guard path and an unknown thread", () =>
    Effect.gen(function* () {
      const readOnly = yield* call(
        { threadId: THREAD, wakeAt: "2026-11-16T01:00:00Z" },
        outside("read-only"),
      );
      assert.isTrue(readOnly.isError);
      // Invalid parameters are refused by the MCP server before the handler runs.
      const relative = yield* Effect.flip(
        call(
          { threadId: THREAD, wakeAt: "2026-11-16T01:00:00Z", guardPath: "unread" },
          outside("full-access"),
        ),
      );
      assert.include(relative.message, "guardPath must be an absolute path");
      const unknown = yield* call(
        { threadId: "thread:nobody", wakeAt: "2026-11-16T01:00:00Z" },
        outside("full-access"),
      );
      assert.isTrue(unknown.isError);
      assert.include(JSON.stringify(unknown.content), "No thread thread:nobody.");
    }),
  );
});
