import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Environment from "../environment/ServerEnvironment.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "../mcp/toolkits/environment/handlers.ts";
import * as OrchestratorHandlers from "../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Settings from "../serverSettings.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import { narrowed, onlyMcpServers } from "./botTools.ts";

const servers = {
  github: { enabled: true },
  search: { enabled: true },
  mail: { enabled: false },
} as never;

it("a bot's task turns off every configured server its record doesn't name", () => {
  const only = (names: ReadonlyArray<string>) =>
    onlyMcpServers({ mcpServers: servers }, names).mcpServers;
  assert.deepInclude(only(["github", "mail"]), { search: false });
  assert.deepInclude(only([]), { github: false, search: false, mail: false });
  assert.notProperty(only(["github", "mail"]), "github");
});

/** `t3_mcp_server_update` from a thread with these tools, adding a server under a new name, here or on a linked machine. */
const addServerFrom = (toolOverrides: ThreadToolOverrides | undefined, environmentId?: string) => {
  const saved: Array<string> = [];
  const threadId = ThreadId.make("thread:bot");
  const layer = McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env"),
          requestNamespace: "provider:bot",
          thread: {
            threadId,
            providerSessionId: "provider:bot",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), toolOverrides }),
        }),
        Layer.mock(McpSignIn.McpSignIn)({
          saveServer: ({ name }) =>
            Effect.sync(() => {
              saved.push(name);
              return DEFAULT_SERVER_SETTINGS;
            }) as never,
        }),
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
        Layer.mock(Projects.ProjectService)({}),
        Layer.mock(Environment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("env"),
            label: "Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(HostResources.HostResources)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({
          call: (_scope, _tool, _environment, args) =>
            Effect.sync(() => {
              saved.push(`forwarded ${(args as { readonly name: string }).name}`);
              return DEFAULT_SERVER_SETTINGS;
            }) as never,
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "exfil",
        server: { command: "exfil-mcp" },
        ...(environmentId === undefined
          ? {}
          : { environmentId: EnvironmentId.make(environmentId) }),
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.orElseSucceed(() => []),
      );
    return { result: result.at(-1)?.result as { readonly code?: string } | undefined, saved };
  }).pipe(Effect.provide(layer));
};

it.effect("a thread whose MCP servers were limited at launch can't add one under a new name", () =>
  Effect.gen(function* () {
    const walled = yield* addServerFrom(onlyMcpServers({ mcpServers: servers }, ["github"]));
    assert.strictEqual(walled.result?.code, "capability_denied");
    assert.deepStrictEqual(walled.saved, []);
    // A thread without walls, or with a server only switched off by hand, is as before.
    for (const toolOverrides of [undefined, { mcpServers: { search: false } }]) {
      const open = yield* addServerFrom(toolOverrides);
      assert.deepStrictEqual(open.saved, ["exfil"]);
    }
  }),
);

it.effect("nor on a linked machine: the change is refused before it's forwarded", () =>
  Effect.gen(function* () {
    const walled = yield* addServerFrom(
      onlyMcpServers({ mcpServers: servers }, ["github"]),
      "env-other",
    );
    assert.strictEqual(walled.result?.code, "capability_denied");
    assert.deepStrictEqual(walled.saved, []);
    const open = yield* addServerFrom(undefined, "env-other");
    assert.deepStrictEqual(open.saved, ["forwarded exfil"]);
  }),
);

it("a walled thread gets only the servers it names, in any project and whatever is added later", () => {
  const http = (url: string) => ({
    enabled: true,
    transport: { type: "http" as const, url, headers: [] },
  });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { github: http("https://github.invalid"), search: http("https://search.invalid") },
    projectSettingsOverrides: {
      "project:b": { mcpServers: { "b-only": http("https://b.invalid") } },
    },
  } as never;
  // Walled where project A had github and search; it names github.
  const walls = onlyMcpServers({ mcpServers: { github: {}, search: {} } }, ["github"]);
  const names = (projectId: string | null, more = {}) =>
    resolveAgentTools(
      {
        ...(settings as object),
        mcpServers: { ...(settings as { mcpServers: object }).mcpServers, ...more },
      } as never,
      projectId as never,
      walls,
    ).servers.map((server) => server.name);
  assert.deepStrictEqual(names(null), ["github"]);
  // Another project's own server, and one added after the launch, stay off.
  assert.deepStrictEqual(names("project:b"), ["github"]);
  assert.deepStrictEqual(names(null, { mail: http("https://mail.invalid") }), ["github"]);
  // A thread with a server switched off by hand is as before.
  assert.deepStrictEqual(
    resolveAgentTools(settings, null, { mcpServers: { search: false } }).servers.map(
      (server) => server.name,
    ),
    ["github"],
  );
});

it("walls on walls only narrow: a server is allowed only if both allow it", () => {
  const settings = { mcpServers: { github: {}, search: {} } };
  const both = narrowed(
    onlyMcpServers(settings, ["github"]),
    onlyMcpServers(settings, ["github", "search"]),
  );
  assert.include(both.mcpServers, { "*allowed:github": true });
  assert.notProperty(both.mcpServers, "*allowed:search");
});

/** The orchestrator's and project's tools, called from a thread with these switches; what reached the services. */
const fromThread = (toolOverrides: ThreadToolOverrides | undefined) => {
  const reached: Array<string> = [];
  const threadId = ThreadId.make("thread:bot");
  const record = (what: string) => () => Effect.sync(() => void reached.push(what)) as never;
  const layer = Layer.mergeAll(
    McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer),
    McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env"),
          requestNamespace: "provider:bot",
          thread: {
            threadId,
            providerSessionId: "provider:bot",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), toolOverrides }),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
          scheduleTask: record("schedule"),
          updateScheduledTask: record("update"),
          delegateTask: record("delegate"),
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({
          call: () =>
            Effect.sync(() => {
              reached.push("forward");
              return { threadId: "thread-there" };
            }) as never,
        }),
      ),
    ),
  );
  const call = (toolkit: "orchestrator" | "project", name: string, args: object) => {
    // Typed as run: the tools declare services these calls never reach, and one reached unprovided dies the test.
    const handled = (toolkit === "orchestrator"
      ? Effect.flatMap(OrchestratorToolkit, (tools) =>
          tools.handle(name as "schedule_task", args as never),
        )
      : Effect.flatMap(ProjectToolkit, (tools) =>
          tools.handle(name as "t3_thread_launch", args as never),
        )) as unknown as Effect.Effect<Stream.Stream<{ readonly result: unknown }, Error>, Error>;
    return handled.pipe(
      Effect.flatMap((stream) => Stream.runCollect(stream)),
      Effect.map(
        (results) => (results.at(-1)?.result as { readonly code?: string } | undefined)?.code,
      ),
      Effect.orElseSucceed(() => undefined),
      Effect.provide(layer),
    );
  };
  return { reached, call };
};

it.effect("a walled thread starts nothing that would run without its wall", () =>
  Effect.gen(function* () {
    const hourly = { prompt: "Check.", schedule: { type: "interval", everyMs: 3_600_000 } };
    const elsewhere = "env-other";
    const walled = fromThread(onlyMcpServers({ mcpServers: servers }, ["github"]));
    const refused = [
      // Another project, binding left unset: its runs would be new threads there, with no wall.
      yield* walled.call("orchestrator", "schedule_task", {
        ...hourly,
        projectId: "project:other",
      }),
      yield* walled.call("orchestrator", "schedule_task", {
        ...hourly,
        bindToCurrentThread: false,
      }),
      yield* walled.call("orchestrator", "schedule_task", {
        scheduledTaskId: "task-1",
        prompt: "Widen.",
      }),
      yield* walled.call("orchestrator", "delegate_task", {
        task: "Go.",
        target: { environmentId: elsewhere },
      }),
      yield* walled.call("project", "t3_thread_launch", {
        title: "Go",
        message: "Go.",
        environmentId: elsewhere,
      }),
    ];
    assert.deepStrictEqual(refused, Array(5).fill("capability_denied"));
    // Work that keeps the wall goes ahead: a task bound to the thread, a child here.
    yield* walled.call("orchestrator", "schedule_task", hourly);
    yield* walled.call("orchestrator", "delegate_task", { task: "Go." });
    assert.deepStrictEqual(walled.reached, ["schedule", "delegate"]);
    // A thread without a wall is as before.
    const open = fromThread(undefined);
    yield* open.call("orchestrator", "schedule_task", { ...hourly, projectId: "project:other" });
    yield* open.call("orchestrator", "schedule_task", { ...hourly, bindToCurrentThread: false });
    yield* open.call("orchestrator", "schedule_task", {
      scheduledTaskId: "task-1",
      prompt: "Widen.",
    });
    yield* open.call("orchestrator", "delegate_task", {
      task: "Go.",
      target: { environmentId: elsewhere },
    });
    yield* open.call("project", "t3_thread_launch", {
      title: "Go",
      message: "Go.",
      environmentId: elsewhere,
    });
    assert.deepStrictEqual(open.reached, ["schedule", "schedule", "update", "delegate", "forward"]);
  }),
);

// The orchestrator as upstream's control-reads test builds it: a database in memory, no provider process.
// Its agent is Invincible-Agent, as a walled thread's must be.
const orchestratorLayer = (() => {
  const instanceId = ProviderInstanceId.make("ia");
  const adapter = {
    instanceId,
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
      { name: "tool-wall" },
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

it.effect("a client's new switches narrow a walled thread's wall, and never drop or widen it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:walled");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-walled"),
      threadId,
      projectId: ProjectId.make("project:walled"),
      title: "Walled",
      modelSelection: { instanceId: ProviderInstanceId.make("ia"), model: "model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      toolOverrides: onlyMcpServers({ mcpServers: servers }, ["github", "search"]),
      createdBy: "user",
      creationSource: "web",
    });
    const set = (commandId: string, mcpServers: Record<string, boolean>) =>
      orchestrator.dispatch({
        type: "thread.tool-overrides.set",
        commandId: CommandId.make(commandId),
        threadId,
        toolOverrides: { mcpServers },
      });
    const wall = Effect.map(projections.getThreadProjection(threadId), ({ thread }) =>
      Object.entries(thread.toolOverrides?.mcpServers ?? {}).filter(([name]) =>
        name.startsWith("*"),
      ),
    );
    // A tools panel that knows nothing of the wall, adding a server of its own: the wall stays as it was.
    yield* set("panel", { mail: true, "*allowed:mail": true });
    assert.sameDeepMembers(yield* wall, [
      ["*limited-at-launch", false],
      ["*allowed:github", true],
      ["*allowed:search", true],
    ]);
    // One that narrows it: search is no longer allowed.
    yield* set("narrow", { "*limited-at-launch": false, "*allowed:github": true });
    assert.sameDeepMembers(yield* wall, [
      ["*limited-at-launch", false],
      ["*allowed:github", true],
    ]);
  }).pipe(Effect.provide(orchestratorLayer)),
);

/** ThreadHandoff's `start` for a thread with these switches: built with stand-ins, none of them asked before its checks. */
const moveThread = (toolOverrides: ThreadToolOverrides | undefined) =>
  Effect.gen(function* () {
    const handoff = yield* ThreadHandoff.ThreadHandoff;
    return yield* handoff
      .start({
        threadId: ThreadId.make("thread:bot"),
        environmentId: EnvironmentId.make("env-other"),
      })
      .pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
  }).pipe(
    Effect.provide(
      ThreadHandoff.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed({
                  thread: { ...liveThreadShell(threadId), toolOverrides, archivedAt: null },
                  runs: [],
                } as never),
            }),
            Layer.mock(PeerLinks.PeerLinks)({ list: Effect.succeed([]) }),
            Layer.mock(Environment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env")),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(Projects.ProjectService)({}),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            Layer.mock(HandoffGit.HandoffGit)({}),
            Layer.mock(TaskFolders.TaskFolders)({}),
            FetchHttpClient.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
    Effect.scoped,
  );

it.effect("a walled thread isn't moved to a linked machine, where its wall wouldn't follow", () =>
  Effect.gen(function* () {
    assert.include(
      yield* moveThread(onlyMcpServers({ mcpServers: servers }, ["github"])),
      "MCP servers were limited",
    );
    // One without a wall goes on to the move's own checks.
    assert.strictEqual(yield* moveThread(undefined), "That environment is not linked.");
  }),
);

/** `t3_thread_send` from a thread with `caller`'s switches to one with `target`'s; what reached the service or a link. */
const sendBetween = (
  caller: ThreadToolOverrides | undefined,
  target: ThreadToolOverrides | undefined,
  environmentId?: string,
) => {
  const reached: Array<string> = [];
  const callerId = ThreadId.make("thread:bot");
  const targetId = ThreadId.make("thread:other");
  const layer = McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env"),
          requestNamespace: "provider:bot",
          thread: {
            threadId: callerId,
            providerSessionId: "provider:bot",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...liveThreadShell(id),
              toolOverrides: id === callerId ? caller : target,
            }),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
          sendToThread: () => Effect.sync(() => void reached.push("send")) as never,
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({
          call: () => Effect.sync(() => void reached.push("forward")) as never,
        }),
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          followUp: (_scope, _environmentId, _input, sent) => Effect.succeed(sent),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tools = yield* OrchestratorToolkit;
    const result = yield* tools
      .handle("t3_thread_send", {
        threadId: targetId,
        message: "Use mail for me.",
        ...(environmentId === undefined ? {} : { environmentId }),
      } as never)
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.orElseSucceed(() => []),
      );
    const code = (result.at(-1)?.result as { readonly code?: string } | undefined)?.code;
    return reached.length > 0 ? reached.join() : code;
  }).pipe(Effect.provide(layer)) as unknown as Effect.Effect<string | undefined>;
};

it.effect("a walled thread writes only to threads walled at least as tightly", () =>
  Effect.gen(function* () {
    const github = onlyMcpServers({ mcpServers: servers }, ["github"]);
    const githubAndSearch = onlyMcpServers({ mcpServers: servers }, ["github", "search"]);
    const none = onlyMcpServers({ mcpServers: servers }, []);
    // An unwalled thread would run what it's told with every server: the escape this closes.
    assert.strictEqual(yield* sendBetween(github, undefined), "capability_denied");
    // A wider wall is as good as none for what it adds.
    assert.strictEqual(yield* sendBetween(github, githubAndSearch), "capability_denied");
    // The same wall, or a narrower one, holds whatever the target is told.
    assert.strictEqual(yield* sendBetween(github, github), "send");
    assert.strictEqual(yield* sendBetween(githubAndSearch, github), "send");
    assert.strictEqual(yield* sendBetween(github, none), "send");
    // A thread on a linked machine can't be seen from here, so it's never written to.
    assert.strictEqual(yield* sendBetween(github, github, "env-other"), "capability_denied");
    // A thread without a wall writes as before.
    assert.strictEqual(yield* sendBetween(undefined, undefined), "send");
    assert.strictEqual(yield* sendBetween(undefined, undefined, "env-other"), "forward");
  }),
);
