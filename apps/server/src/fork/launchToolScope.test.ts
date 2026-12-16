// The machine a linked environment launches on (Bots v2, V2): `t3_thread_launch_scoped` gives the thread only the MCP
// servers it names, worked out from this machine's settings, refuses a name it doesn't have, and refuses everything
// `t3_thread_launch` refuses, the same way, since it is that tool.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  type Project as ProjectRecord,
  ProviderInstanceId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as Project from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Repositories from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { LIMITED_AT_LAUNCH, onlyMcpServers } from "./botTools.ts";
import * as LaunchToolScope from "./launchToolScope.ts";

const projectId = ProjectId.make("project:scoped");
const walledCallerId = ThreadId.make("thread:walled-caller");
const walledCaller = onlyMcpServers({ mcpServers: { github: {}, mail: {}, off: {} } }, ["github"]);
const agent = (instanceId: string, driver: string, slug: string) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-12T00:00:00.000Z",
    models: [{ slug, name: slug, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  }) as never;
const http = { type: "http", url: "https://mcp.invalid", headers: [] } as const;

/** This machine: three servers, one of them off, and a project whose launches are recorded. */
const machine = (launched: Array<ThreadLaunch.ThreadLaunchInput>) =>
  Layer.mergeAll(
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerScopedLaunchToolkit,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          mcpServers: {
            github: { enabled: true, transport: http },
            // Only this machine has it: the linked environment can't name it to turn it off.
            mail: { enabled: true, transport: http },
            off: { enabled: false, transport: http },
          },
          // A wall holds on Invincible-Agent (its MCP servers are T3's alone); Antigravity loads servers of its own.
          providerInstances: {
            ia: { driver: "acpRegistry", config: { agentId: "invincible-agent" } },
          },
        } as never),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            agent("ia", "acpRegistry", "ia-model"),
            agent("antigravity", "antigravity", "gemini"),
          ]),
          refreshWorkspaceSnapshot: () => Effect.succeed([]),
        }),
        // A launch is a thread from then on, so a retry with its key replays it.
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              (id === walledCallerId
                ? {
                    ...liveThreadShell(id),
                    modelSelection: model,
                    providerInstanceId: model.instanceId,
                    toolOverrides: walledCaller,
                  }
                : launched.find((one) => one.threadId === id) === undefined
                  ? null
                  : {
                      ...launched.find((one) => one.threadId === id),
                      id,
                      deletedAt: null,
                    }) as never,
            ),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          checkWorktreeBase: () => Effect.void,
          launch: (launch) =>
            Effect.sync(() => {
              launched.push(launch);
              const thread = { ...launch, id: launch.threadId };
              return { threadId: launch.threadId, projection: { thread, runs: [] } } as never;
            }),
        }),
        Layer.mock(Project.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({ id, workspaceRoot: "/projects/scoped" } as unknown as ProjectRecord)
                : Option.none(),
            ),
          workspaceScanDirectory: Effect.succeed,
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(ThreadImportService.ThreadImportService)({}),
        Layer.mock(HandoffImport.HandoffImport)({}),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(Repositories.SourceControlRepositoryService)({}),
        DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
      ).pipe(
        Layer.provideMerge(GitVcsDriver.layer),
        Layer.provideMerge(VcsProcess.layer),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-scoped-launch-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const caller = (
  access: RuntimeMode | "read-only",
  options: { readonly linked?: boolean; readonly orchestration?: boolean } = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-b"),
  requestNamespace: "client:link-session",
  thread: undefined,
  client: { sessionId: "link-session", label: "env-a", access, linked: options.linked ?? true },
  issuedAt: 0,
  capabilities: new Set(options.orchestration === false ? [] : ["orchestration" as const]),
});

const hello = {
  protocolVersion: "2025-06-18",
  clientInfo: { name: "env-a", version: "1" },
} as const;
const mcpClient = McpSchema.McpServerClient.of({
  ...hello,
  clientId: 1,
  clientCapabilities: {},
  initializePayload: { ...hello, capabilities: {} },
  getClient: Effect.die("unused"),
});

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.map((result) => {
      const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      return result.isError === true
        ? { refused: JSON.parse(text) as { code: string; message: string } }
        : { launched: result.structuredContent };
    }),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const model = { instanceId: ProviderInstanceId.make("ia"), model: "ia-model" };
const antigravity = { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini" };
const launch = { projectId, title: "Audit", message: "Audit it.", modelSelection: model };
const scoped = (args: Record<string, unknown>, names: ReadonlyArray<string> = ["github"]) => ({
  launch: args,
  toolScope: { mcpServersOnly: names },
});

it.effect("a server only this machine has stays off; a named one follows its settings", () => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  return Effect.gen(function* () {
    const result = yield* call(
      caller("full-access"),
      LaunchToolScope.SCOPED_LAUNCH_TOOL,
      scoped(launch),
    );
    assert.isDefined(result.launched);
    assert.strictEqual(launched.length, 1);
    assert.deepStrictEqual(launched[0]?.toolOverrides, {
      mcpServers: { mail: false, off: false, [LIMITED_AT_LAUNCH]: false, "*allowed:github": true },
    });
    // The thread is stamped with the link, as a launch over a link is.
    assert.strictEqual(launched[0]?.linkOrigin?.sessionId, "link-session");
  }).pipe(Effect.provide(machine(launched)));
});

it.effect("a name this machine doesn't have, or has turned off, refuses the launch", () => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  return Effect.gen(function* () {
    for (const names of [["github", "nope"], ["off"]]) {
      const result = yield* call(
        caller("full-access"),
        LaunchToolScope.SCOPED_LAUNCH_TOOL,
        scoped(launch, names),
      );
      assert.strictEqual(result.refused?.code, "invalid_request");
      assert.include(result.refused?.message, JSON.stringify(names.at(-1)));
    }
    assert.deepStrictEqual(launched, []);
  }).pipe(Effect.provide(machine(launched)));
});

it.effect("whatever t3_thread_launch refuses, the scoped launch refuses the same way", () => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const cases: ReadonlyArray<{
    readonly why: string;
    readonly scope: McpInvocationContext.McpInvocationScope;
    readonly args: Record<string, unknown>;
  }> = [
    {
      why: "a project this machine doesn't have",
      scope: caller("full-access"),
      args: { ...launch, projectId: ProjectId.make("project:other") },
    },
    {
      why: "a mode above the link's cap",
      scope: caller("auto-accept-edits"),
      args: { ...launch, runtimeMode: "full-access" },
    },
    { why: "a read-only link", scope: caller("read-only"), args: launch },
    {
      why: "a credential that can't control threads",
      scope: caller("full-access", { orchestration: false }),
      args: launch,
    },
    {
      why: "no project named",
      scope: caller("full-access"),
      args: { title: "Audit", message: "Audit it." },
    },
    {
      why: "scratch and a project",
      scope: caller("full-access"),
      args: { ...launch, scratch: true },
    },
    {
      why: "a worktree outside the project",
      scope: caller("full-access"),
      args: {
        ...launch,
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/elsewhere" },
      },
    },
    {
      why: "an outputSchema without a message",
      scope: caller("full-access"),
      args: { projectId, title: "Audit", outputSchema: { type: "object" } },
    },
  ];
  return Effect.gen(function* () {
    for (const { why, scope, args } of cases) {
      const plain = yield* call(scope, "t3_thread_launch", args);
      const narrowed = yield* call(scope, LaunchToolScope.SCOPED_LAUNCH_TOOL, scoped(args));
      assert.isDefined(plain.refused, why);
      assert.deepStrictEqual(narrowed.refused, plain.refused, why);
    }
    assert.deepStrictEqual(launched, []);
    // A retry with its first launch's key and another project.
    const elsewhere = { projectId: ProjectId.make("project:other") };
    yield* call(caller("full-access"), "t3_thread_launch", { ...launch, clientRequestId: "a" });
    const plain = yield* call(caller("full-access"), "t3_thread_launch", {
      ...launch,
      ...elsewhere,
      clientRequestId: "a",
    });
    const first = scoped({ ...launch, clientRequestId: "b" });
    yield* call(caller("full-access"), LaunchToolScope.SCOPED_LAUNCH_TOOL, first);
    const narrowed = yield* call(caller("full-access"), LaunchToolScope.SCOPED_LAUNCH_TOOL, {
      ...first,
      launch: { ...first.launch, ...elsewhere },
    });
    assert.isDefined(plain.refused);
    assert.deepStrictEqual(narrowed.refused, plain.refused);
  }).pipe(Effect.provide(machine(launched)));
});

it.effect("a scoped launch never replays a thread launched without its walls", () => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const threadOf = (result: { readonly launched?: unknown }) =>
    (result.launched as { readonly threadId: string } | undefined)?.threadId;
  return Effect.gen(function* () {
    const keyed = { ...launch, clientRequestId: "step-1" };
    const plain = yield* call(caller("full-access"), "t3_thread_launch", keyed);
    const walled = yield* call(
      caller("full-access"),
      LaunchToolScope.SCOPED_LAUNCH_TOOL,
      scoped(keyed),
    );
    assert.notStrictEqual(threadOf(walled), threadOf(plain));
    assert.deepStrictEqual(launched.at(-1)?.toolOverrides?.mcpServers?.mail, false);
    // Its own retry replays its own thread.
    const again = yield* call(
      caller("full-access"),
      LaunchToolScope.SCOPED_LAUNCH_TOOL,
      scoped(keyed),
    );
    assert.strictEqual(threadOf(again), threadOf(walled));
  }).pipe(Effect.provide(machine(launched)));
});

it.effect("only a link is offered it, and it never passes the names on to another machine", () => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  return Effect.gen(function* () {
    const outside = yield* Effect.flip(
      call(
        caller("full-access", { linked: false }),
        LaunchToolScope.SCOPED_LAUNCH_TOOL,
        scoped(launch),
      ),
    );
    assert.include(outside.message, "not found");
    const onward = yield* call(
      caller("full-access"),
      LaunchToolScope.SCOPED_LAUNCH_TOOL,
      scoped({ ...launch, environmentId: "env-c" }),
    );
    assert.strictEqual(onward.refused?.code, "invalid_request");
    assert.deepStrictEqual(launched, []);
  }).pipe(Effect.provide(machine(launched)));
});

it.effect("a plain launch can't claim a scoped launch's key ahead of it", () => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  return Effect.gen(function* () {
    const claimed = yield* call(caller("full-access"), "t3_thread_launch", {
      ...launch,
      clientRequestId: "scoped:0000000000000000000000000000000000000000000000000000000000000000",
    });
    assert.strictEqual(claimed.refused?.code, "invalid_request");
    assert.deepStrictEqual(launched, []);
  }).pipe(Effect.provide(machine(launched)));
});

it.effect("a launch behind a wall runs only on an agent that holds it", () => {
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const fromWalledThread: McpInvocationContext.McpInvocationScope = {
    ...caller("full-access", { linked: false }),
    thread: {
      threadId: walledCallerId,
      providerSessionId: "provider:walled",
      providerInstanceId: model.instanceId,
    },
    client: undefined,
  };
  return Effect.gen(function* () {
    const scopedOnAntigravity = yield* call(
      caller("full-access"),
      LaunchToolScope.SCOPED_LAUNCH_TOOL,
      scoped({ ...launch, modelSelection: antigravity }),
    );
    assert.strictEqual(scopedOnAntigravity.refused?.code, "capability_denied");
    const childOnAntigravity = yield* call(fromWalledThread, "t3_thread_launch", {
      ...launch,
      modelSelection: antigravity,
    });
    assert.strictEqual(childOnAntigravity.refused?.code, "capability_denied");
    assert.deepStrictEqual(launched, []);
    // On Invincible-Agent the child starts, behind its caller's wall.
    const child = yield* call(fromWalledThread, "t3_thread_launch", launch);
    assert.isDefined(child.launched);
    assert.deepStrictEqual(launched[0]?.toolOverrides, walledCaller);
  }).pipe(Effect.provide(machine(launched)));
});
