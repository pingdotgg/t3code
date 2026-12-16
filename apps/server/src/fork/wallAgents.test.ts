// A walled thread's work never reaches an agent that can't enforce its wall (`enforcesTools`, fork/workflows/lib/bot.mjs):
// the agent a delegated task or a new thread would run on is checked once the service has resolved it.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { onlyMcpServers } from "./botTools.ts";
import { ClaudeManagedMcpConfig } from "./claudeMcpWall.ts";

const parentThreadId = ThreadId.make("thread:walled-parent");
const codex = ProviderInstanceId.make("codex");
const ia = ProviderInstanceId.make("ia");
const bare = ProviderInstanceId.make("bare");
const claude = ProviderInstanceId.make("claudeAgent");
const antigravity = ProviderInstanceId.make("antigravity");

const provider = (instanceId: ProviderInstanceId, driver: string): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-12T00:00:00.000Z",
  models: [{ slug: "model", name: "model", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("env"),
  requestNamespace: "provider-session:walled",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:walled",
    providerInstanceId: ia,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The orchestrator's service over a parent on Invincible-Agent with these switches; what it dispatched. */
const service = (toolOverrides: ThreadToolOverrides | undefined) => {
  const dispatched: Array<string> = [];
  const parent = {
    thread: {
      id: parentThreadId,
      projectId: ProjectId.make("project:walled"),
      title: "Walled",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId: ia, model: "model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      toolOverrides,
    },
    runs: [
      {
        id: RunId.make("run:walled"),
        ordinal: 1,
        status: "running",
        rootNodeId: NodeId.make("node:walled"),
        providerInstanceId: ia,
        modelSelection: { instanceId: ia, model: "model" },
      },
    ],
    nodes: [],
    contextTransfers: [],
    subagents: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: () => Effect.succeed(parent),
          getThreadShell: () => Effect.succeed(null),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          findAppOwnedTaskThreadId: () => Effect.succeed(null),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              ia: { driver: "acpRegistry", config: { agentId: "invincible-agent" } },
            },
          } as never),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            provider(codex, "codex"),
            provider(ia, "acpRegistry"),
            provider(claude, "claudeAgent"),
            provider(antigravity, "antigravity"),
          ]),
          refreshInstance: () => Effect.succeed([]),
        }),
        Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([codex, ia, claude, antigravity]),
            get: (instanceId) =>
              Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"]),
          }),
        ),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );
  /** The failure's code, or "dispatched" when the work reached the orchestrator. */
  const outcome = (
    run: (
      orchestrator: OrchestratorMcpService.OrchestratorMcpService["Service"],
    ) => Effect.Effect<unknown, { readonly code: string }>,
  ) =>
    Effect.flatMap(OrchestratorMcpService.OrchestratorMcpService, run).pipe(
      Effect.as("done"),
      Effect.catch((error) => Effect.succeed(error.code)),
      Effect.map((code) => (dispatched.length > 0 ? "dispatched" : code)),
      Effect.provide(layer),
    );
  return {
    delegate: (instanceId: ProviderInstanceId) =>
      outcome((orchestrator) =>
        orchestrator.delegateTask(scope, {
          task: "Go.",
          target: { providerInstanceId: instanceId },
        }),
      ),
    create: (instanceId: ProviderInstanceId) =>
      outcome((orchestrator) =>
        orchestrator.createThreads(scope, {
          threads: [{ prompt: "Go.", target: { providerInstanceId: instanceId } }],
        }),
      ),
  };
};

const walls = onlyMcpServers({ mcpServers: { github: {}, mail: {} } }, ["github"]);

it.effect(
  "a walled thread's task or new thread on an agent that can't enforce its wall is refused",
  () =>
    Effect.gen(function* () {
      for (const refused of [codex, antigravity]) {
        assert.strictEqual(yield* service(walls).delegate(refused), "capability_denied");
        assert.strictEqual(yield* service(walls).create(refused), "capability_denied");
      }
      // On Invincible-Agent and Claude Code, which hold the wall, the work goes ahead.
      for (const holder of [ia, claude]) {
        assert.strictEqual(yield* service(walls).delegate(holder), "dispatched");
        assert.strictEqual(yield* service(walls).create(holder), "dispatched");
      }
      // A thread without a wall is as before.
      assert.strictEqual(yield* service(undefined).delegate(codex), "dispatched");
      assert.strictEqual(yield* service(undefined).create(codex), "dispatched");
      // On a host whose administrator-managed MCP config forbids strict, Claude holds no wall.
      const onManagedHost = Effect.provideService(ClaudeManagedMcpConfig, () => true);
      assert.strictEqual(
        yield* service(walls).delegate(claude).pipe(onManagedHost),
        "capability_denied",
      );
      assert.strictEqual(
        yield* service(walls).create(claude).pipe(onManagedHost),
        "capability_denied",
      );
      // Codex is refused there as anywhere, and Invincible-Agent, which needs no host fact, still holds it.
      assert.strictEqual(
        yield* service(walls).delegate(codex).pipe(onManagedHost),
        "capability_denied",
      );
      assert.strictEqual(yield* service(walls).delegate(ia).pipe(onManagedHost), "dispatched");
    }).pipe(Effect.provideService(ClaudeManagedMcpConfig, () => false)),
);

// The orchestrator as upstream's control-reads test builds it: a database in memory, no provider process, and its
// agent on Invincible-Agent, as a walled thread's must be.
const orchestratorLayer = (() => {
  const adapter = {
    instanceId: ia,
    driver: ProviderDriverKind.make("acpRegistry"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
  const database = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    database,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
    EffectOutbox.layer.pipe(Layer.provide(database)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "wall-agents" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: database,
        runEffectWorker: false,
        settings: {
          providerInstances: {
            ia: { driver: "acpRegistry", config: { agentId: "invincible-agent" } },
          } as never,
        },
      },
    ),
  );
})();

it.effect("a walled thread's delegated task runs behind the same wall", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const modelSelection = { instanceId: ia, model: "model" };
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-walled-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:walled"),
      title: "Walled",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      toolOverrides: walls,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("send-walled-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:walled-parent"),
      text: "Start.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    const run = (yield* projections.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-walled"),
      parentThreadId,
      parentRunId: run.id,
      parentNodeId: run.rootNodeId!,
      task: "Look around.",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents.at(-1)!;
    const child = yield* projections.getThreadProjection(task.childThreadId!);
    assert.deepStrictEqual(child.thread.toolOverrides, walls);
  }).pipe(Effect.provide(orchestratorLayer)),
);

/** `t3_thread_configure` from a thread on Invincible-Agent with these switches, moving it to `instanceId`. */
const configure = (
  toolOverrides: ThreadToolOverrides | undefined,
  instanceId: ProviderInstanceId,
  options: { readonly settings?: false } = {},
) => {
  const dispatched: Array<string> = [];
  return Effect.gen(function* () {
    const tools = yield* ThreadToolkit;
    const result = yield* tools
      .handle("t3_thread_configure", { modelSelection: { instanceId, model: "model" } })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.orElseSucceed(() => []),
      );
    const code = (result.at(-1)?.result as { readonly code?: string } | undefined)?.code;
    return dispatched.length > 0 ? "dispatched" : code;
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id),
                  providerInstanceId: ia,
                  modelSelection: { instanceId: ia, model: "model" },
                  toolOverrides,
                }),
              getProjectThreadRecords: ({ threadId }) =>
                Effect.succeed({
                  thread: {
                    ...liveThreadShell(threadId),
                    providerInstanceId: ia,
                    modelSelection: { instanceId: ia, model: "model" },
                    toolOverrides,
                  },
                } as never),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command.type);
                  return { sequence: 1 } as never;
                }),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider(codex, "codex"),
                provider(ia, "acpRegistry"),
                // An ACP agent whose instance names no agent: nothing says it holds a wall.
                provider(bare, "acpRegistry"),
                provider(claude, "claudeAgent"),
                provider(antigravity, "antigravity"),
              ]),
            }),
            options.settings === false
              ? Layer.empty
              : Layer.mock(ServerSettings.ServerSettingsService)({
                  getSettings: Effect.succeed({
                    ...DEFAULT_SERVER_SETTINGS,
                    providerInstances: {
                      ia: { driver: "acpRegistry", config: { agentId: "invincible-agent" } },
                      bare: { driver: "acpRegistry", config: {} },
                    },
                  } as never),
                }),
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );
};

it.effect("a walled thread isn't switched to an agent that can't enforce its wall", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* configure(walls, codex), "capability_denied");
    assert.strictEqual(yield* configure(walls, antigravity), "capability_denied");
    assert.strictEqual(yield* configure(walls, ia), "dispatched");
    assert.strictEqual(yield* configure(walls, claude), "dispatched");
    assert.strictEqual(yield* configure(undefined, codex), "dispatched");
    assert.strictEqual(
      yield* configure(walls, claude).pipe(
        Effect.provideService(ClaudeManagedMcpConfig, () => true),
      ),
      "capability_denied",
    );
  }).pipe(Effect.provideService(ClaudeManagedMcpConfig, () => false)),
);

it.effect("a walled thread's agent switch fails closed on what it can't show holds the wall", () =>
  Effect.gen(function* () {
    // No settings to read: not even Invincible-Agent can be shown to hold it.
    assert.strictEqual(yield* configure(walls, ia, { settings: false }), "capability_denied");
    assert.strictEqual(
      yield* configure(walls, ProviderInstanceId.make("nope")),
      "capability_denied",
    );
    assert.strictEqual(yield* configure(walls, bare), "capability_denied");
    // An empty wall is a wall: no servers at all.
    const empty = onlyMcpServers({ mcpServers: { github: {} } }, []);
    assert.strictEqual(yield* configure(empty, codex), "capability_denied");
    assert.strictEqual(yield* configure(empty, ia), "dispatched");
  }),
);
