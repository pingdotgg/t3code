import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WorkItemExecutionId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import * as WorkItems from "../../../work-items/WorkItemService.ts";
import * as DeliveryAutomation from "../../../work-items/DeliveryAutomationService.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

it.effect("refuses a task participant whose runtime exceeds the calling agent", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server.callTool({
      name: "work_item_start",
      arguments: {
        id: "task-1",
        commandId: "start-1",
        specRevision: 1,
        participants: [
          {
            assignment: "Implement the UI",
            modelSelection: { instanceId: "codex", model: "gpt-6-luna" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
          },
        ],
      },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("runtime_mode_escalation_denied"),
        }),
      ]),
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerWorkItemToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(WorkItems.WorkItemService)({
            mutate: () => Effect.die("An unauthorized task must never be dispatched"),
          }),
        ),
        Layer.provide(
          Layer.mock(Threads.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(liveThreadShell(id, { runtimeMode: "approval-required" })),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(DeliveryAutomation.DeliveryAutomationService)({})),
      ),
    ),
    Effect.provideService(Invocation.McpInvocationContext, {
      environmentId: EnvironmentId.make("test-environment"),
      requestNamespace: "test-session",
      issuedAt: 0,
      thread: {
        threadId: ThreadId.make("caller"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
    }),
    Effect.provideService(McpSchema.McpServerClient, {
      clientId: 1,
      protocolVersion: "2025-06-18",
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
      getClient: Effect.die("unused"),
    }),
  ),
);

it.effect("refuses delivery scope updates that would stop a run above the caller's limits", () => {
  const callerThreadId = ThreadId.make("caller");
  const item = {
    id: "task-1",
    projectId: ProjectId.make("project:mcp-test"),
    sources: [],
    executions: [
      {
        id: WorkItemExecutionId.make("exec-1"),
        threadId: ThreadId.make("delivery-thread"),
        status: "running",
        deliveryRevision: 1,
      },
    ],
  } as never;
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server.callTool({
      name: "work_item_update_delivery_scope",
      arguments: {
        id: "task-1",
        commandId: "scope-1",
        expectedVersion: 1,
        requiredPullRequests: [],
        changedServices: [],
      },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("runtime_mode_escalation_denied"),
        }),
      ]),
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerWorkItemToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.succeed(WorkItems.WorkItemService, {
            get: () => Effect.succeed(item),
            mutate: () => Effect.die("An unauthorized delivery scope must never be applied"),
          } as never),
        ),
        Layer.provide(
          Layer.succeed(Threads.ThreadManagementService, {
            getThreadShell: (id: ThreadId) =>
              Effect.succeed(
                liveThreadShell(id, {
                  runtimeMode: id === callerThreadId ? "approval-required" : "full-access",
                }),
              ),
          } as never),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.succeed(DeliveryAutomation.DeliveryAutomationService, {} as never)),
      ),
    ),
    Effect.provideService(Invocation.McpInvocationContext, {
      environmentId: EnvironmentId.make("test-environment"),
      requestNamespace: "test-session",
      issuedAt: 0,
      thread: {
        threadId: callerThreadId,
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
    }),
    Effect.provideService(McpSchema.McpServerClient, {
      clientId: 1,
      protocolVersion: "2025-06-18",
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
      getClient: Effect.die("unused"),
    }),
  );
});

it.effect("lets the Bot read tasks across projects while a coding thread stays confined", () =>
  Effect.gen(function* () {
    const callerThreadId = ThreadId.make("caller");
    const otherProjectId = ProjectId.make("project:other");
    const listInputs: Array<{ readonly projectId?: ProjectId | undefined }> = [];
    const item = {
      id: "task-other",
      projectId: otherProjectId,
      title: "Other project task",
      description: "",
      constraints: [],
      acceptanceCriteria: [],
      specRevision: 1,
      version: 1,
      status: "todo",
      priority: "P2",
      archived: false,
      sources: [],
      executions: [],
      submission: null,
      acceptedAt: null,
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
    } as never;
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      protocolVersion: "2025-06-18",
      clientCapabilities: {},
      clientInfo: { name: "test", version: "1" },
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
      getClient: Effect.die("unused"),
    });
    const baseScope = {
      environmentId: EnvironmentId.make("test-environment"),
      requestNamespace: "test-session",
      issuedAt: 0,
      thread: {
        threadId: callerThreadId,
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
    };
    const layer = McpHttpServer.layerWorkItemToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        Layer.mock(WorkItems.WorkItemService)({
          list: (input) =>
            Effect.sync(() => {
              listInputs.push({ projectId: input.projectId });
              return { items: [], candidates: [], nextCursor: null } as never;
            }),
          get: () => Effect.succeed(item),
        }),
      ),
      Layer.provide(
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        }),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(Layer.mock(DeliveryAutomation.DeliveryAutomationService)({})),
    );

    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: "work_item_list" | "work_item_get",
        args: Record<string, unknown>,
        scope: Invocation.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(Invocation.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const botScope = { ...baseScope, botThreadId: callerThreadId };
      const botList = yield* call("work_item_list", {}, botScope);
      expect(botList.isError).not.toBe(true);
      expect(listInputs.at(-1)?.projectId).toBeUndefined();

      const botGet = yield* call("work_item_get", { id: "task-other" }, botScope);
      expect(botGet.isError).not.toBe(true);

      const codingList = yield* call(
        "work_item_list",
        {},
        {
          ...baseScope,
          botThreadId: null,
        },
      );
      expect(codingList.isError).not.toBe(true);
      expect(listInputs.at(-1)?.projectId).toBe("project:mcp-test");

      const codingGet = yield* call(
        "work_item_get",
        { id: "task-other" },
        {
          ...baseScope,
          botThreadId: null,
        },
      );
      expect(codingGet.isError).toBe(true);
    }).pipe(Effect.provide(layer));
  }),
);
