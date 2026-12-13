import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import type {
  McpCapability,
  McpInvocationScope,
  McpThreadInvocationScope,
} from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

export interface McpRpcResponse {
  readonly result?: {
    readonly isError?: boolean;
    readonly protocolVersion?: string;
    readonly supportedVersions?: ReadonlyArray<string>;
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly structuredContent?: unknown;
    readonly content?: ReadonlyArray<{
      readonly type: string;
      readonly text?: string;
      readonly mimeType?: string;
    }>;
  };
  readonly error?: { readonly code?: number; readonly message: string };
}

export const serviceLayer = <Id, Shape extends object>(
  service: Context.Service<Id, Shape>,
  overrides: Partial<Shape> = {},
): Layer.Layer<Id> =>
  Layer.succeed(
    service,
    new Proxy(overrides as Shape, {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        if (prop === "then" || typeof prop === "symbol") return undefined;
        return () => Effect.die(`Unexpected call to ${service.key}.${String(prop)}`);
      },
    }),
  );

export const makeLiveThreadsLayer = (
  overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
) =>
  serviceLayer(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
    ...overrides,
  });

const makeProviderRegistryLayer = (
  input: ReadonlyArray<ServerProvider> | Partial<ProviderRegistry.ProviderRegistry["Service"]>,
): Layer.Layer<ProviderRegistry.ProviderRegistry> =>
  Array.isArray(input)
    ? serviceLayer(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed(input),
        refreshInstance: () => Effect.succeed(input),
      })
    : serviceLayer(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([]),
        refreshInstance: () => Effect.succeed([]),
        ...(input as Partial<ProviderRegistry.ProviderRegistry["Service"]>),
      });

const makeAdapterRegistryLayer = (
  instanceIds: ReadonlyArray<ProviderInstanceId>,
): Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2> =>
  Layer.succeed(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
      list: Effect.fn("mcpTestHarness.adapterList")(() => Effect.succeed(instanceIds)),
      get: Effect.fn("mcpTestHarness.adapterGet")(function* (instanceId) {
        if (instanceIds.includes(instanceId)) {
          return { instanceId } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
        }
        return yield* new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
          instanceId,
        });
      }),
    }),
  );

export const makeThreadScope = (
  threadId: ThreadId,
  options: {
    readonly environmentId?: EnvironmentId;
    readonly requestNamespace?: string;
    readonly providerSessionId?: string;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly subagent?: boolean;
    readonly capabilities?: ReadonlyArray<McpCapability>;
  } = {},
): McpThreadInvocationScope => {
  const sessionId =
    options.providerSessionId ?? options.requestNamespace ?? `provider-session:${threadId}`;
  return {
    environmentId: options.environmentId ?? EnvironmentId.make(`environment:${threadId}`),
    requestNamespace: options.requestNamespace ?? sessionId,
    thread: {
      threadId,
      providerSessionId: sessionId,
      providerInstanceId: options.providerInstanceId ?? ProviderInstanceId.make("codex"),
      ...(options.subagent === undefined ? {} : { subagent: options.subagent }),
    },
    client: undefined,
    capabilities: new Set(options.capabilities ?? (["orchestration"] as const)),
    issuedAt: 1,
  };
};

export const makeClientScope = (
  sessionId: string,
  options: {
    readonly environmentId?: EnvironmentId;
    readonly requestNamespace?: string;
    readonly label?: string;
    readonly access?: "read-only" | "approval-required" | "auto" | "full-access";
    readonly linked?: boolean;
    readonly capabilities?: ReadonlyArray<McpCapability>;
  } = {},
): McpInvocationScope => ({
  environmentId: options.environmentId ?? EnvironmentId.make(`environment:${sessionId}`),
  requestNamespace: options.requestNamespace ?? `client:${sessionId}`,
  thread: undefined,
  client: {
    sessionId,
    label: options.label ?? "Claude Code",
    access: options.access ?? "full-access",
    ...(options.linked === undefined ? {} : { linked: options.linked }),
  },
  capabilities: new Set(options.capabilities ?? (["orchestration"] as const)),
  issuedAt: 1,
});

export const makeProviderSnapshot = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model?: string;
  readonly enabled?: boolean;
  readonly displayName?: string;
  readonly models?: ServerProvider["models"];
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: input.driver,
  ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
  enabled: input.enabled ?? true,
  installed: input.enabled !== false,
  version: input.enabled === false ? null : "test",
  status: input.enabled === false ? "disabled" : "ready",
  auth: { status: input.enabled === false ? "unknown" : "authenticated" },
  ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
  checkedAt: "2026-09-13T00:00:00.000Z",
  models:
    input.models ??
    (input.model === undefined
      ? []
      : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }]),
  slashCommands: [],
  skills: [],
});

export const makeAppOwnedTask = (overrides: Record<string, unknown> = {}) => ({
  id: NodeId.make("node:mcp-task"),
  threadId: ThreadId.make("thread:mcp-parent"),
  origin: "app_owned",
  childThreadId: ThreadId.make("thread:mcp-child"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  status: "running",
  result: null,
  completionDelivery: { state: "pending" },
  ...overrides,
});

export const makeChildProjection = (
  childThreadId: ThreadId,
  overrides: Record<string, unknown> = {},
): OrchestrationV2ThreadProjection =>
  ({
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    nodes: [],
    turnItems: [],
    ...overrides,
    thread: {
      id: childThreadId,
      title: "Child",
      ...(overrides.thread as Record<string, unknown> | undefined),
    },
  }) as unknown as OrchestrationV2ThreadProjection;

export const makeParentProjection = (
  parentThreadId: ThreadId,
  overrides: Record<string, unknown> = {},
): OrchestrationV2ThreadProjection =>
  ({
    runs: [],
    contextTransfers: [],
    subagents: [],
    ...overrides,
    thread: {
      id: parentThreadId,
      ...(overrides.thread as Record<string, unknown> | undefined),
    },
  }) as unknown as OrchestrationV2ThreadProjection;

export const makeScheduledTaskFixture = (
  projectId: ProjectId,
  overrides: Partial<ScheduledTask> = {},
): ScheduledTask => ({
  id: ScheduledTaskId.make("scheduled-task:webhook"),
  title: "On push",
  prompt: "Do {{body.instruction}}",
  enabled: true,
  schedule: { type: "webhook", signature: null },
  projectId,
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  createdBy: "agent",
  creationSource: "mcp",
  createdAt: "2026-10-05T00:00:00.000Z",
  updatedAt: "2026-10-05T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  webhook: {
    path: "/hooks/scheduled-task/secret",
    url: "https://t3.example/hooks/secret",
    hasSecret: false,
  },
  ...overrides,
});

export interface OrchestratorMcpHarnessOptions {
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly threadLaunch?: Partial<ThreadLaunchService.ThreadLaunchService["Service"]>;
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly gitLayer?: Layer.Layer<GitVcsDriver.GitVcsDriver>;
  readonly providers?:
    | ReadonlyArray<ServerProvider>
    | Partial<ProviderRegistry.ProviderRegistry["Service"]>;
  readonly adapters?: ReadonlyArray<ProviderInstanceId>;
  readonly projects?: Partial<ProjectService.ProjectService["Service"]>;
  readonly scheduledTasks?: Partial<ScheduledTaskService.ScheduledTaskService["Service"]>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}

export const makeOrchestratorMcpHarness = (options: OrchestratorMcpHarnessOptions = {}) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        serviceLayer(ThreadManagementService.ThreadManagementService, {
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          stopDelegatedTasks: () => Effect.void,
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          ...options.threads,
        }),
        serviceLayer(ThreadLaunchService.ThreadLaunchService, options.threadLaunch),
        options.gitLayer ?? serviceLayer(GitVcsDriver.GitVcsDriver, options.git),
        options.providers === undefined
          ? ProviderRegistry.layerEmpty
          : makeProviderRegistryLayer(options.providers),
        makeAdapterRegistryLayer(options.adapters ?? []),
        serviceLayer(ProjectService.ProjectService, {
          getById: () => Effect.succeedNone,
          ...options.projects,
        }),
        serviceLayer(SecretRequests.SecretRequests),
        serviceLayer(RemoteDelegation.RemoteDelegation),
        serviceLayer(ScheduledTaskService.ScheduledTaskService, options.scheduledTasks),
        ServerSettings.layerTest(options.settings),
      ),
    ),
  );

export const makeRealOrchestratorMcpHarness = (options: {
  readonly name: string;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly runtimePolicyOverride?: Parameters<
    typeof ProviderReplayHarness.layerWithRegistry
  >[0]["runtimePolicyOverride"];
  readonly wrapThreads?: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly makeRemoteDelegation?: Layer.Layer<
    RemoteDelegation.RemoteDelegation,
    never,
    ThreadManagementService.ThreadManagementService | Orchestrator.OrchestratorV2
  >;
}) => {
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters);
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name: options.name,
      ...(options.runtimePolicyOverride === undefined
        ? {}
        : { runtimePolicyOverride: options.runtimePolicyOverride }),
    },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerSettings = ServerSettings.layerTest(options.settings);
  const baseThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerOrchestrator),
    Layer.provide(
      LegacyV1ThreadImporter.layer.pipe(
        Layer.provide(layerOrchestrator),
        Layer.provide(layerDatabase),
      ),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(layerSettings),
  );
  const layerThreads =
    options.wrapThreads === undefined
      ? baseThreads
      : Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, options.wrapThreads),
        ).pipe(Layer.provideMerge(baseThreads));
  return OrchestratorMcpService.layer.pipe(
    Layer.provideMerge(layerThreads),
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerRegistry,
        layerSettings,
        options.providers === undefined
          ? ProviderRegistry.layerEmpty
          : makeProviderRegistryLayer(options.providers),
        serviceLayer(ThreadLaunchService.ThreadLaunchService),
        serviceLayer(GitVcsDriver.GitVcsDriver),
        serviceLayer(ProjectService.ProjectService, { getById: () => Effect.succeedNone }),
        serviceLayer(SecretRequests.SecretRequests),
        options.makeRemoteDelegation === undefined
          ? serviceLayer(RemoteDelegation.RemoteDelegation)
          : options.makeRemoteDelegation.pipe(Layer.provide(layerThreads)),
        serviceLayer(ScheduledTaskService.ScheduledTaskService),
      ),
    ),
  );
};

export const seedParentThread = Effect.fn("mcpTestHarness.seedParentThread")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly worktreePath?: string | null;
  readonly initialPrompt?: string;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`${input.threadId}:create`),
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title ?? "MCP parent",
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: input.interactionMode ?? "default",
    branch: null,
    worktreePath: input.worktreePath ?? null,
  });
  if (input.initialPrompt !== undefined) {
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${input.threadId}:start`),
      threadId: input.threadId,
      messageId: MessageId.make(`${input.threadId}:message`),
      text: input.initialPrompt,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
  }
});

export const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const order: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      order.push(`start ${span.spanId}`);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        order.push(`end ${span.spanId}`);
      };
      return span;
    },
  });
  return { tracer, spans, order };
};

const parseMcpRpcMessage = (text: string, id = 2): McpRpcResponse =>
  (text
    .split("\n")
    .filter((line) => line.startsWith("data:") || line.startsWith("{"))
    .map((line) => JSON.parse(line.replace(/^data:\s*/u, "")) as McpRpcResponse & { id?: number })
    .find((message) => message.id === id) ?? {}) as McpRpcResponse;

export const makeMcpHttpClient = (httpClient: HttpClient.HttpClient) => {
  const postJson = (token: string | undefined, headers: Record<string, string>, payload: object) =>
    httpClient.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: HttpBody.text(JSON.stringify(payload), "application/json"),
    });

  const initialize = (
    token?: string,
    extraHeaders: Record<string, string> = {},
    protocolVersion = "2025-06-18",
  ) =>
    postJson(token, extraHeaders, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "mcp-test", version: "1.0.0" },
      },
    });

  const post2026 = (
    token: string,
    method: string,
    params: Record<string, unknown> = {},
    options: {
      readonly id?: number;
      readonly clientCapabilities?: object;
      readonly headers?: Record<string, string>;
    } = {},
  ) =>
    postJson(
      token,
      { "mcp-method": method, "mcp-protocol-version": "2026-07-28", ...options.headers },
      {
        jsonrpc: "2.0",
        id: options.id ?? 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": options.clientCapabilities ?? {},
            "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
          },
        },
      },
    );

  const openSession = Effect.fn("mcpTestHarness.openSession")(function* (
    token: string,
    extraHeaders: Record<string, string> = {},
  ) {
    const initResponse = yield* initialize(token, extraHeaders);
    const sessionHeaders = {
      ...extraHeaders,
      "mcp-session-id": initResponse.headers["mcp-session-id"]!,
      "mcp-protocol-version": "2025-06-18",
    };
    const rpcRaw = Effect.fn("mcpTestHarness.rpcRaw")(function* (method: string, params: object) {
      return yield* (yield* postJson(token, sessionHeaders, {
        jsonrpc: "2.0",
        id: 2,
        method,
        params,
      })).text;
    });
    const rpc = Effect.fn("mcpTestHarness.rpc")(function* (method: string, params: object) {
      return parseMcpRpcMessage(yield* rpcRaw(method, params), 2);
    });
    return {
      initResponse,
      rpcRaw,
      rpc,
      listed: rpc("tools/list", {}).pipe(
        Effect.map((body) => body.result?.tools?.map((listed) => listed.name)),
      ),
      callRaw: (name: string, args: object) => rpcRaw("tools/call", { name, arguments: args }),
      call: (name: string, args: object) => rpc("tools/call", { name, arguments: args }),
    };
  });

  const rpcOneShot = Effect.fn("mcpTestHarness.rpcOneShot")(function* (
    token: string,
    method: string,
    params: object,
    extraHeaders: Record<string, string> = {},
  ) {
    return yield* (yield* openSession(token, extraHeaders)).rpc(method, params);
  });

  const callBearer = (token: string) =>
    httpClient.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(token)));

  return { httpClient, initialize, post2026, openSession, rpcOneShot, callBearer };
};

export const makeMcpTransportLayer = <RA, RE, RR>(
  registrations: Layer.Layer<RA, RE, RR>,
  options: {
    readonly threadTokens?: ReadonlyMap<string, McpThreadInvocationScope>;
    readonly clientTokens?: ReadonlyMap<string, McpInvocationScope>;
    readonly settingsLayer?: Layer.Layer<ServerSettings.ServerSettingsService>;
    readonly cors?: boolean;
  } = {},
) => {
  const sessionLayer = Layer.succeed(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.McpSessionRegistry.of({
      issue: Effect.fn("mcpTestHarness.sessionIssue")(() => Effect.die("unused")),
      resolve: Effect.fn("mcpTestHarness.sessionResolve")((token) =>
        Effect.succeed(options.threadTokens?.get(token)),
      ),
      touch: Effect.fn("mcpTestHarness.sessionTouch")(() => Effect.void),
      revokeProviderSession: Effect.fn("mcpTestHarness.sessionRevokeProvider")(() => Effect.void),
      revokeThread: Effect.fn("mcpTestHarness.sessionRevokeThread")(() => Effect.void),
      revokeAll: Effect.void,
    }),
  );
  const authLayer =
    options.clientTokens === undefined
      ? Layer.empty
      : Layer.succeed(McpHttpServer.McpClientAuthenticator, {
          authenticate: Effect.fn("mcpTestHarness.clientAuthenticate")((request) => {
            const header = request.headers.authorization;
            const token = header?.startsWith("Bearer ")
              ? header.slice("Bearer ".length)
              : undefined;
            return Effect.succeed(
              token === undefined ? undefined : options.clientTokens?.get(token),
            );
          }),
        });
  const corsLayer =
    options.cors === true
      ? ServerHttp.layerBrowserApiCors.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-origin-test-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        )
      : Layer.empty;
  return McpHttpServer.layerMcpTransport(registrations).pipe(
    Layer.provide(options.settingsLayer ?? ServerSettings.layerTest()),
    Layer.provide(sessionLayer),
    Layer.provide(makeLiveThreadsLayer()),
    Layer.provide(authLayer),
    Layer.provide(corsLayer),
  );
};

export const serveMcpHttp = Effect.fn("mcpTestHarness.serveMcpHttp")(function* <RA, RE>(
  serverLayer: Layer.Layer<RA, RE, HttpRouter.HttpRouter>,
  tracer?: Tracer.Tracer,
) {
  const serve = HttpRouter.serve(serverLayer, {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.build);
  yield* tracer === undefined ? serve : Effect.withTracer(serve, tracer);
  return makeMcpHttpClient(yield* HttpClient.HttpClient);
});
