// @effect-diagnostics globalJsonInEffect:off nodeBuiltinImport:off anyUnknownInErrorContext:off -- the mock `/mcp` listener speaks raw JSON-RPC over node:http so the bridge is exercised over a real socket, and the bridge's dependency slices keep upstream error types opaque.
import { assert, describe, it } from "@effect/vitest";
import { BotId, ProjectId, ThreadId, type BotAppAccess, type BotProfile } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeHttp from "node:http";

import {
  capabilitiesForBotAppAccess,
  formatBotWorkspaceContextBlock,
  isBotT3ToolAllowed,
  makeBotT3AppBridge,
  type BotT3AppBridgeMcpSessions,
  type BotT3AppBridgeProjects,
  type BotT3AppBridgeThreadShell,
  type BotT3AppBridgeThreads,
} from "./BotT3AppBridge.ts";

const botId = BotId.make("bot-bridge");
const alphaProjectId = ProjectId.make("project:a");
const betaProjectId = ProjectId.make("project:b");
const botProjectId = ProjectId.make("project:bot:bot-bridge");

const access = (level: BotAppAccess["level"], browser = false, device = false): BotAppAccess => ({
  level,
  browser,
  device,
});

const botProfile = (appAccess: BotAppAccess): BotProfile => ({
  id: botId,
  name: "Bridge",
  description: "",
  instructions: "",
  avatar: { shape: "circle", coverColor: "blue", faceColor: "white" },
  modelSelection: null,
  appAccess,
  workspacePath: "/tmp/bot-bridge",
  sectionId: null,
  isPrimary: false,
  pinnedAt: null,
  hidden: false,
  unread: false,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
  deletedAt: null,
});

const registryFor = (appAccess: BotAppAccess, boundProjectIds: ReadonlyArray<ProjectId> = []) => ({
  getBot: () => Effect.succeed(botProfile(appAccess)),
  listProjectBindings: () =>
    Effect.succeed({ bindings: boundProjectIds.map((projectId) => ({ projectId })) }),
});

const threadShell = (input: {
  readonly id: string;
  readonly projectId: ProjectId;
  readonly status: string;
  readonly updatedAt: string;
  readonly settled?: boolean;
  readonly pending?: boolean;
  readonly branch?: string | null;
}): BotT3AppBridgeThreadShell => ({
  id: ThreadId.make(input.id),
  projectId: input.projectId,
  title: `Thread ${input.id}`,
  status: input.status,
  branch: input.branch ?? null,
  settledOverride: input.settled === true ? "settled" : "active",
  pendingRuntimeRequest: input.pending === true ? { id: "request-1" } : null,
  updatedAt: DateTime.makeUnsafe(input.updatedAt),
});

const projectsSource: BotT3AppBridgeProjects = {
  listShells: () =>
    Effect.succeed([
      {
        id: alphaProjectId,
        title: "Alpha",
        workspaceRoot: "/work/alpha",
        updatedAt: "2024-01-10T00:00:00.000Z",
      },
      {
        id: betaProjectId,
        title: "Beta",
        workspaceRoot: "/work/beta",
        updatedAt: "2024-01-09T00:00:00.000Z",
      },
      {
        id: botProjectId,
        title: "Bot: Bridge",
        workspaceRoot: "/tmp/bot-bridge",
        updatedAt: "2024-01-11T00:00:00.000Z",
      },
    ]),
};

const threadsSource = (
  shells: ReadonlyArray<BotT3AppBridgeThreadShell>,
): BotT3AppBridgeThreads => ({
  getShellSnapshot: () => Effect.succeed({ threads: shells }),
  countPendingRequests: (threadId) =>
    Effect.succeed(threadId === ThreadId.make("thread:waiting") ? 2 : 0),
});

const workShells: ReadonlyArray<BotT3AppBridgeThreadShell> = [
  threadShell({
    id: "thread:idle",
    projectId: betaProjectId,
    status: "idle",
    updatedAt: "2024-01-04T00:00:00.000Z",
    settled: true,
  }),
  threadShell({
    id: "thread:running",
    projectId: alphaProjectId,
    status: "running",
    updatedAt: "2024-01-02T00:00:00.000Z",
    branch: "feat/running",
  }),
  threadShell({
    id: "thread:waiting",
    projectId: alphaProjectId,
    status: "running",
    updatedAt: "2024-01-01T00:00:00.000Z",
    pending: true,
  }),
  threadShell({
    id: "thread:failed",
    projectId: betaProjectId,
    status: "failed",
    updatedAt: "2024-01-03T00:00:00.000Z",
  }),
  threadShell({
    id: "thread:bot",
    projectId: botProjectId,
    status: "running",
    updatedAt: "2024-01-05T00:00:00.000Z",
  }),
];

interface JsonRpcRequest {
  readonly jsonrpc: string;
  readonly id?: string | number;
  readonly method: string;
  readonly params?: unknown;
}

interface MockMcpServer {
  readonly port: number;
  readonly requests: Array<JsonRpcRequest>;
  readonly authorizations: Array<string>;
}

const startMockMcpServer = (
  handle: (request: JsonRpcRequest) => unknown | undefined,
): Effect.Effect<MockMcpServer & { readonly close: () => Promise<void> }> =>
  Effect.promise(
    () =>
      new Promise<MockMcpServer & { readonly close: () => Promise<void> }>((resolve, reject) => {
        const requests: Array<JsonRpcRequest> = [];
        const authorizations: Array<string> = [];
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.setEncoding("utf8");
          request.on("data", (chunk: string) => {
            body += chunk;
          });
          request.on("end", () => {
            const parsed = JSON.parse(body) as JsonRpcRequest;
            requests.push(parsed);
            authorizations.push(request.headers.authorization ?? "");
            const result = handle(parsed);
            if (result === undefined) {
              response.writeHead(202).end();
              return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
          });
        });
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("mock MCP server has no port"));
            return;
          }
          resolve({
            port: address.port,
            requests,
            authorizations,
            close: () => new Promise<void>((done) => server.close(() => done())),
          });
        });
      }),
  );

const withMockMcpServer = <A>(
  handle: (request: JsonRpcRequest) => unknown | undefined,
  run: (server: MockMcpServer) => Effect.Effect<A, unknown>,
): Effect.Effect<A, unknown> =>
  Effect.acquireUseRelease(
    startMockMcpServer(handle),
    (server) => run(server),
    (server) => Effect.promise(() => server.close()),
  );

const makeMcpSessions = () => {
  const issued: Array<string> = [];
  const issuedThreadIds: Array<ThreadId> = [];
  const revoked: Array<string> = [];
  const service: BotT3AppBridgeMcpSessions = {
    issue: (request) =>
      Effect.sync(() => {
        const providerSessionId = `session-${issued.length + 1}`;
        issued.push(providerSessionId);
        issuedThreadIds.push(request.threadId);
        return {
          config: {
            providerSessionId,
            authorizationHeader: `Bearer ${request.threadId}`,
          },
        };
      }),
    revokeProviderSession: (providerSessionId) =>
      Effect.sync(() => {
        revoked.push(providerSessionId);
      }),
  };
  return { service, issued, issuedThreadIds, revoked };
};

describe("isBotT3ToolAllowed", () => {
  it("denies every tool when app access is off", () => {
    for (const toolName of [
      "t3_project_list",
      "t3_thread_launch",
      "preview_snapshot",
      "device_list",
      "orchestrator_capabilities",
    ]) {
      assert.isFalse(isBotT3ToolAllowed(toolName, access("off", true, true)));
    }
  });

  it("allows only strictly read-only tools in read mode", () => {
    for (const toolName of [
      "t3_project_list",
      "t3_project_read",
      "t3_thread_list",
      "t3_thread_read",
      "t3_worktree_list",
      "t3_environment_links",
      "orchestrator_capabilities",
      "pull_request_list",
      "pull_request_read",
      "list_issues",
      "read_issue",
      "list_scheduled_tasks",
      "task_status",
    ]) {
      assert.isTrue(isBotT3ToolAllowed(toolName, access("read")), toolName);
    }
    for (const toolName of [
      "t3_thread_launch",
      "t3_thread_send",
      "t3_thread_organize",
      "t3_thread_interrupt",
      "delegate_task",
      "task_cancel",
      "schedule_task",
      "t3_worktree_create",
      "t3_worktree_remove",
      "pull_request_create",
      "t3_mcp_server_update",
      "create_issue",
      "comment_on_issue",
      "t3_project_create",
    ]) {
      assert.isFalse(isBotT3ToolAllowed(toolName, access("read")), toolName);
    }
  });

  it("gates preview tools on the browser toggle and keeps read mode read-only", () => {
    assert.isFalse(isBotT3ToolAllowed("preview_snapshot", access("read")));
    assert.isFalse(isBotT3ToolAllowed("preview_snapshot", access("work")));
    assert.isTrue(isBotT3ToolAllowed("preview_snapshot", access("read", true)));
    assert.isFalse(isBotT3ToolAllowed("preview_act", access("read", true)));
    assert.isTrue(isBotT3ToolAllowed("preview_act", access("work", true)));
    assert.isTrue(isBotT3ToolAllowed("browser_click", access("work", true)));
  });

  it("gates device tools on the device toggle and keeps read mode read-only", () => {
    assert.isFalse(isBotT3ToolAllowed("device_list", access("read")));
    assert.isFalse(isBotT3ToolAllowed("device_list", access("work")));
    assert.isTrue(isBotT3ToolAllowed("device_list", access("read", false, true)));
    assert.isFalse(isBotT3ToolAllowed("device_open", access("read", false, true)));
    assert.isTrue(isBotT3ToolAllowed("device_open", access("work", false, true)));
  });

  it("allows every remaining T3 tool in work mode", () => {
    for (const toolName of [
      "t3_thread_launch",
      "t3_thread_send",
      "delegate_task",
      "schedule_task",
      "pull_request_merge",
      "t3_project_create",
    ]) {
      assert.isTrue(isBotT3ToolAllowed(toolName, access("work")), toolName);
    }
  });

  it("never exposes the meta wrappers the bridge unwraps itself", () => {
    for (const level of ["read", "work"] as const) {
      assert.isFalse(isBotT3ToolAllowed("tool_search", access(level, true, true)));
      assert.isFalse(isBotT3ToolAllowed("tool_call", access(level, true, true)));
    }
  });
});

describe("capabilitiesForBotAppAccess", () => {
  it("reaches nothing when app access is off", () => {
    assert.deepEqual([...capabilitiesForBotAppAccess(access("off", true, true))], []);
  });

  it("grants the base capabilities for read and work", () => {
    for (const level of ["read", "work"] as const) {
      assert.deepEqual([...capabilitiesForBotAppAccess(access(level))].sort(), [
        "issues",
        "orchestration",
        "pull-requests",
        "worktree",
      ]);
    }
  });

  it("adds preview and device only when their toggles are on", () => {
    assert.deepEqual([...capabilitiesForBotAppAccess(access("work", true, true))].sort(), [
      "device",
      "issues",
      "orchestration",
      "preview",
      "pull-requests",
      "worktree",
    ]);
    assert.deepEqual([...capabilitiesForBotAppAccess(access("read", true))].sort(), [
      "issues",
      "orchestration",
      "preview",
      "pull-requests",
      "worktree",
    ]);
  });
});

/** `it.effect` for a bridge whose dependency slices keep upstream error types opaque. */
const itEffect = (name: string, body: () => Effect.Effect<unknown, unknown>) =>
  it.effect(name, () => body().pipe(Effect.orDie));

describe("workContext", () => {
  itEffect("surfaces discovered trackedFolders repositories on projects", () =>
    Effect.gen(function* () {
      const bridge = makeBotT3AppBridge({
        registry: registryFor(access("work"), []),
        port: 1,
        projects: {
          listShells: () =>
            Effect.succeed([
              {
                id: alphaProjectId,
                title: "oscar",
                workspaceRoot: "/home/oscar",
                trackedFolders: [
                  { name: "T3Code", path: "/home/oscar/code/T3Code", discovered: true },
                  { name: "LilBot", path: "/home/oscar/code/LilBot", discovered: true },
                ],
                updatedAt: "2026-12-06T00:00:00.000Z",
              },
            ]),
        },
        threads: threadsSource([]),
      });
      const context = yield* bridge.workContext({ botId });
      assert.deepEqual(context.projects[0]?.repositories, [
        { name: "LilBot", path: "/home/oscar/code/LilBot" },
        { name: "T3Code", path: "/home/oscar/code/T3Code" },
      ]);
    }),
  );

  itEffect("hides projects and threads when app access is off", () =>
    Effect.gen(function* () {
      const bridge = makeBotT3AppBridge({
        registry: registryFor(access("off"), [alphaProjectId]),
        port: 1,
        projects: projectsSource,
        threads: threadsSource(workShells),
      });
      const context = yield* bridge.workContext({ botId });
      assert.isString(context.hostname);
      assert.isAbove(context.hostname.length, 0);
      assert.deepEqual(context.access, access("off"));
      assert.deepEqual(context.boundProjects, []);
      assert.deepEqual(context.projects, []);
      assert.deepEqual(context.activeWork, []);
      assert.deepEqual(context.summary, {
        runningCount: 0,
        waitingCount: 0,
        failedCount: 0,
        totalProjects: 0,
      });
      assert.include(context.note ?? "", "T3 Code app access is disabled");
    }),
  );

  itEffect("reports bound projects, project counts, and the most relevant active work", () =>
    Effect.gen(function* () {
      const bridge = makeBotT3AppBridge({
        registry: registryFor(access("read"), [alphaProjectId, botProjectId]),
        port: 1,
        projects: projectsSource,
        threads: threadsSource(workShells),
      });
      const context = yield* bridge.workContext({ botId });
      assert.deepEqual(context.boundProjects, [
        { projectId: alphaProjectId, title: "Alpha", workspaceRoot: "/work/alpha" },
      ]);
      assert.deepEqual(
        context.projects.map((project) => project.projectId),
        [alphaProjectId, betaProjectId],
      );
      assert.deepEqual(context.projects[0], {
        projectId: alphaProjectId,
        title: "Alpha",
        workspaceRoot: "/work/alpha",
        runningCount: 1,
        waitingCount: 1,
        failedCount: 0,
        unsettledCount: 2,
      });
      assert.deepEqual(context.projects[1], {
        projectId: betaProjectId,
        title: "Beta",
        workspaceRoot: "/work/beta",
        runningCount: 0,
        waitingCount: 0,
        failedCount: 1,
        unsettledCount: 1,
      });
      assert.deepEqual(
        context.activeWork.map((thread) => thread.threadId),
        [
          ThreadId.make("thread:waiting"),
          ThreadId.make("thread:failed"),
          ThreadId.make("thread:running"),
          ThreadId.make("thread:idle"),
        ],
      );
      assert.deepEqual(context.activeWork[0], {
        threadId: ThreadId.make("thread:waiting"),
        projectId: alphaProjectId,
        projectTitle: "Alpha",
        title: "Thread thread:waiting",
        status: "running",
        branch: null,
        pendingRequestCount: 2,
        settled: false,
        updatedAt: "2024-01-01T00:00:00.000Z",
      });
      assert.equal(context.activeWork[2]?.branch, "feat/running");
      assert.isTrue(context.activeWork[3]?.settled);
      assert.deepEqual(context.summary, {
        runningCount: 1,
        waitingCount: 1,
        failedCount: 1,
        totalProjects: 2,
      });
    }),
  );

  itEffect("survives a missing project or thread source", () =>
    Effect.gen(function* () {
      const bridge = makeBotT3AppBridge({
        registry: registryFor(access("work"), [alphaProjectId]),
        port: 1,
      });
      const context = yield* bridge.workContext({ botId });
      assert.deepEqual(context.projects, []);
      assert.deepEqual(context.activeWork, []);
      assert.deepEqual(context.boundProjects, []);
      assert.equal(context.summary.totalProjects, 0);
    }),
  );
});

const directCatalog = [
  { name: "orchestrator_capabilities", description: "Capabilities", inputSchema: {} },
  { name: "t3_project_list", description: "List projects", inputSchema: {} },
  { name: "t3_thread_launch", description: "Launch a thread", inputSchema: {} },
  { name: "preview_snapshot", description: "Snapshot the preview", inputSchema: {} },
];

const directHandler = (request: JsonRpcRequest): unknown | undefined => {
  if (request.method === "initialize") return { protocolVersion: "2025-06-18", capabilities: {} };
  if (request.method === "tools/list") return { tools: directCatalog };
  if (request.method === "tools/call") {
    const params = request.params as { readonly name?: string } | undefined;
    return { content: [{ type: "text", text: `called ${params?.name ?? "unknown"}` }] };
  }
  return undefined;
};

const deferredCatalog = [
  { name: "orchestrator_capabilities", description: "Capabilities", inputSchema: {} },
  { name: "tool_search", description: "Find tools", inputSchema: {} },
  { name: "tool_call", description: "Call a tool", inputSchema: {} },
];

const deferredHandler = (request: JsonRpcRequest): unknown | undefined => {
  if (request.method === "initialize") return { protocolVersion: "2025-06-18", capabilities: {} };
  if (request.method === "tools/list") return { tools: deferredCatalog };
  if (request.method === "tools/call") {
    const params = request.params as
      | { readonly name?: string; readonly arguments?: Record<string, unknown> }
      | undefined;
    if (params?.name === "tool_search") {
      return {
        tools: [
          { name: "t3_thread_list", description: "List threads", inputSchema: {} },
          { name: "t3_thread_launch", description: "Launch a thread", inputSchema: {} },
          { name: "tool_search", description: "Find tools", inputSchema: {} },
        ],
      };
    }
    if (params?.name === "tool_call") {
      const inner = params.arguments as { readonly name?: string } | undefined;
      return { content: [{ type: "text", text: `called ${inner?.name ?? "unknown"}` }] };
    }
    return { content: [{ type: "text", text: `called ${params?.name ?? "unknown"}` }] };
  }
  return undefined;
};

const coreOnlyHandler = (request: JsonRpcRequest): unknown | undefined => {
  if (request.method === "initialize") return { protocolVersion: "2025-06-18", capabilities: {} };
  if (request.method === "tools/list") {
    return { tools: [deferredCatalog[0]] };
  }
  return undefined;
};

/** Lists the catalog but never answers a call, so the call itself is what fails. */
const failingCallHandler = (request: JsonRpcRequest): unknown | undefined => {
  if (request.method === "initialize") return { protocolVersion: "2025-06-18", capabilities: {} };
  if (request.method === "tools/list") return { tools: directCatalog };
  return undefined;
};

describe("searchToolsForBot", () => {
  itEffect("returns nothing when app access is off", () =>
    Effect.gen(function* () {
      const sessions = makeMcpSessions();
      const bridge = makeBotT3AppBridge({
        registry: registryFor(access("off")),
        port: 1,
        mcpSessions: sessions.service,
      });
      assert.deepEqual(yield* bridge.searchToolsForBot({ botId }), []);
      assert.deepEqual(sessions.issued, []);
    }),
  );

  itEffect("filters the direct catalog through the read policy and revokes its token", () =>
    withMockMcpServer(directHandler, (server) =>
      Effect.gen(function* () {
        const sessions = makeMcpSessions();
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: sessions.service,
        });
        const tools = yield* bridge.searchToolsForBot({ botId });
        assert.deepEqual(
          tools.map((tool) => [tool.serviceKey, tool.toolName]),
          [
            ["t3-code", "orchestrator_capabilities"],
            ["t3-code", "t3_project_list"],
          ],
        );
        assert.equal(tools[1]?.description, "List projects");
        assert.deepEqual(sessions.revoked, sessions.issued);
        assert.equal(sessions.issued.length, 1);
        assert.deepEqual(
          server.requests.map((request) => request.method),
          ["initialize", "tools/list"],
        );
        assert.equal(server.authorizations[0], `Bearer thread:bot-bridge:${botId}`);
      }),
    ),
  );

  itEffect("scopes tokens to a synthetic bridge thread, never the live conversation thread", () =>
    withMockMcpServer(directHandler, (server) =>
      Effect.gen(function* () {
        const sessions = makeMcpSessions();
        const liveThreadId = ThreadId.make("thread:live-conversation");
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: sessions.service,
          sessions: {
            getMainConversation: () =>
              Effect.succeed({
                activeSessionId: "session-live",
                sessions: [{ id: "session-live", threadId: liveThreadId }],
              }),
          },
        });
        const tools = yield* bridge.searchToolsForBot({ botId });
        assert.isAbove(tools.length, 0);
        const bridgeThreadId = ThreadId.make(`thread:bot-bridge:${botId}`);
        assert.deepEqual(sessions.issuedThreadIds, [bridgeThreadId]);
        assert.notStrictEqual(sessions.issuedThreadIds[0], liveThreadId);
        assert.equal(server.authorizations[0], `Bearer thread:bot-bridge:${botId}`);
        assert.deepEqual(sessions.revoked, sessions.issued);
      }),
    ),
  );

  itEffect("matches the query against names and descriptions", () =>
    withMockMcpServer(directHandler, (server) =>
      Effect.gen(function* () {
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("work", true)),
          port: server.port,
          mcpSessions: makeMcpSessions().service,
        });
        const byName = yield* bridge.searchToolsForBot({ botId, query: "PROJECT" });
        assert.deepEqual(
          byName.map((tool) => tool.toolName),
          ["t3_project_list"],
        );
        const byDescription = yield* bridge.searchToolsForBot({ botId, query: "snapshot" });
        assert.deepEqual(
          byDescription.map((tool) => tool.toolName),
          ["preview_snapshot"],
        );
        const limited = yield* bridge.searchToolsForBot({ botId, limit: 1 });
        assert.equal(limited.length, 1);
      }),
    ),
  );

  itEffect("unwraps deferred tools through tool_search", () =>
    withMockMcpServer(deferredHandler, (server) =>
      Effect.gen(function* () {
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: makeMcpSessions().service,
        });
        const tools = yield* bridge.searchToolsForBot({ botId });
        assert.deepEqual(
          tools.map((tool) => tool.toolName),
          ["orchestrator_capabilities", "t3_thread_list"],
        );
        const search = server.requests.find(
          (request) =>
            request.method === "tools/call" &&
            (request.params as { name?: string }).name === "tool_search",
        );
        assert.isDefined(search);
        const searchParams = search?.params as
          | { readonly arguments?: { readonly query?: string } }
          | undefined;
        assert.equal(
          searchParams?.arguments?.query,
          "t3_thread t3_project t3_worktree schedule preview device",
        );
      }),
    ),
  );
});

describe("callToolForBot", () => {
  itEffect("refuses a tool the bot's access policy denies without calling /mcp", () =>
    withMockMcpServer(directHandler, (server) =>
      Effect.gen(function* () {
        const sessions = makeMcpSessions();
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: sessions.service,
        });
        const result = yield* bridge.callToolForBot({ botId, toolName: "t3_thread_launch" });
        assert.equal(result.status, "unavailable");
        assert.equal(result.serviceKey, "t3-code");
        assert.include(result.text, "not permitted");
        assert.deepEqual(server.requests, []);
        assert.deepEqual(sessions.issued, []);
      }),
    ),
  );

  itEffect("calls a directly declared tool and revokes its token", () =>
    withMockMcpServer(directHandler, (server) =>
      Effect.gen(function* () {
        const sessions = makeMcpSessions();
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: sessions.service,
        });
        const result = yield* bridge.callToolForBot({
          botId,
          toolName: "t3_project_list",
          arguments: { limit: 5 },
        });
        assert.equal(result.status, "ok");
        assert.equal(result.text, "called t3_project_list");
        if (result.status !== "ok") return;
        assert.deepEqual(result.result, {
          content: [{ type: "text", text: "called t3_project_list" }],
        });
        const call = server.requests.find((request) => request.method === "tools/call");
        assert.deepEqual(call?.params, {
          name: "t3_project_list",
          arguments: { limit: 5 },
        });
        assert.deepEqual(sessions.revoked, sessions.issued);
      }),
    ),
  );

  itEffect("unwraps a deferred tool through tool_call", () =>
    withMockMcpServer(deferredHandler, (server) =>
      Effect.gen(function* () {
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: makeMcpSessions().service,
        });
        const result = yield* bridge.callToolForBot({
          botId,
          toolName: "t3_thread_list",
          arguments: { limit: 3 },
        });
        assert.equal(result.status, "ok");
        assert.equal(result.text, "called t3_thread_list");
        const call = server.requests.find((request) => request.method === "tools/call");
        assert.deepEqual(call?.params, {
          name: "tool_call",
          arguments: { name: "t3_thread_list", arguments: { limit: 3 } },
        });
      }),
    ),
  );

  itEffect("reports unreachable when the tool is not exposed", () =>
    withMockMcpServer(coreOnlyHandler, (server) =>
      Effect.gen(function* () {
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: makeMcpSessions().service,
        });
        const missing = yield* bridge.callToolForBot({ botId, toolName: "t3_worktree_list" });
        assert.equal(missing.status, "unreachable");
        assert.include(missing.text, "does not expose t3_worktree_list");
      }),
    ),
  );

  itEffect("reports unreachable when the tool call fails", () =>
    withMockMcpServer(failingCallHandler, (server) =>
      Effect.gen(function* () {
        const bridge = makeBotT3AppBridge({
          registry: registryFor(access("read")),
          port: server.port,
          mcpSessions: makeMcpSessions().service,
        });
        const failed = yield* bridge.callToolForBot({ botId, toolName: "t3_project_list" });
        assert.equal(failed.status, "unreachable");
        assert.include(failed.text, "could not run t3_project_list");
      }),
    ),
  );

  itEffect("reports unreachable when /mcp is down", () =>
    Effect.gen(function* () {
      const bridge = makeBotT3AppBridge({
        registry: registryFor(access("read")),
        port: 1,
        mcpSessions: makeMcpSessions().service,
      });
      const down = yield* bridge.callToolForBot({ botId, toolName: "t3_project_list" });
      assert.equal(down.status, "unreachable");
      assert.deepEqual(yield* bridge.searchToolsForBot({ botId }), []);
    }),
  );

  itEffect("reports unreachable when this environment cannot mint a token", () =>
    Effect.gen(function* () {
      const bridge = makeBotT3AppBridge({
        registry: registryFor(access("work")),
        port: 1,
      });
      const result = yield* bridge.callToolForBot({ botId, toolName: "t3_project_list" });
      assert.equal(result.status, "unreachable");
      assert.include(result.text, "unavailable in this environment");
    }),
  );
});

describe("formatBotWorkspaceContextBlock", () => {
  it("returns null when access is off and formats compact projects, repos, and active threads otherwise", () => {
    assert.isNull(
      formatBotWorkspaceContextBlock({
        hostname: "dev-host",
        access: access("off"),
        boundProjects: [],
        projects: [],
        activeWork: [],
        summary: { runningCount: 0, waitingCount: 0, failedCount: 0, totalProjects: 0 },
      }),
    );

    const block = formatBotWorkspaceContextBlock({
      hostname: "dev-host",
      access: access("work"),
      boundProjects: [],
      projects: [
        {
          projectId: alphaProjectId,
          title: "oscar",
          workspaceRoot: "/home/oscar",
          repositories: [
            { name: "LilBot", path: "/home/oscar/code/LilBot" },
            { name: "T3Code", path: "/home/oscar/code/T3Code" },
          ],
          runningCount: 1,
          waitingCount: 0,
          failedCount: 0,
          unsettledCount: 1,
        },
      ],
      activeWork: [
        {
          threadId: ThreadId.make("thread-running"),
          projectId: alphaProjectId,
          projectTitle: "oscar",
          title: "Fix bot awareness",
          status: "running",
          branch: "main",
          pendingRequestCount: 0,
          settled: false,
          updatedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
      summary: { runningCount: 1, waitingCount: 0, failedCount: 0, totalProjects: 1 },
    });

    assert.isNotNull(block);
    assert.include(block ?? "", '<t3_workspace host="dev-host" access="work">');
    assert.include(block ?? "", "- oscar (/home/oscar) [repos: LilBot, T3Code]");
    assert.include(block ?? "", "- [running] oscar: Fix bot awareness (branch: main)");
    assert.include(block ?? "", "</t3_workspace>");
  });
});
