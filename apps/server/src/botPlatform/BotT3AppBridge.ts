// @effect-diagnostics globalFetchInEffect:off globalJsonInEffect:off anyUnknownInErrorContext:off -- the bridge is a loopback JSON-RPC client for this server's own `/mcp` listener, and its dependency slices keep upstream error types opaque.
import * as NodeOS from "node:os";

import {
  normalizeBotAppAccess,
  ProviderInstanceId,
  ThreadId,
  type BotAppAccess,
  type BotId,
  type BotProfile,
  type ProjectId,
} from "@t3tools/contracts";
import { BOT_T3_CODE_SERVICE_KEY } from "@t3tools/bot-core/mcp/system";
import type {
  BotMcpLazyToolDescriptor,
  BotMcpToolCallResult,
} from "@t3tools/bot-core/mcp/connections";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { McpCapability } from "../mcp/McpInvocationContext.ts";

const MCP_ENDPOINT_PATH = "/mcp";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const REQUEST_TIMEOUT = "20 seconds";
const DEFAULT_SEARCH_LIMIT = 30;
const MAX_PROJECTS = 30;
const MAX_REPOS_PER_PROJECT = 25;
const MAX_ACTIVE_WORK = 20;
const PENDING_COUNT_CONCURRENCY = 8;
const BOT_PROJECT_PREFIX = "project:bot:";
const BOT_BRIDGE_PROVIDER_INSTANCE_ID = "bot-t3-code";
const DEFAULT_SEARCH_QUERY = "t3_thread t3_project t3_worktree schedule preview device";

/** Meta wrappers the bridge unwraps itself; a bot never sees or calls them by name. */
const META_WRAPPER_TOOLS: ReadonlySet<string> = new Set(["tool_search", "tool_call"]);

/**
 * The strictly read-only T3 tools a `read` bot may call. Everything that writes, starts work,
 * or changes settings stays out of this set.
 */
const READ_ONLY_T3_TOOLS: ReadonlySet<string> = new Set([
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
]);

const READ_ONLY_PREVIEW_TOOLS: ReadonlySet<string> = new Set([
  "preview_status",
  "preview_snapshot",
  "preview_screenshot",
  "preview_console",
  "preview_network",
  "preview_tabs",
]);

const READ_ONLY_DEVICE_TOOLS: ReadonlySet<string> = new Set([
  "device_list",
  "device_screenshot",
  "device_status",
]);

const LIVE_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
]);

const isPreviewTool = (toolName: string): boolean =>
  toolName.startsWith("preview_") || toolName.startsWith("browser_");

const isDeviceTool = (toolName: string): boolean => toolName.startsWith("device_");

/**
 * Whether a bot's T3 Code app access lets it call this T3 MCP tool. `read` is an allow-list so a
 * new mutating tool is denied by default; `work` allows everything the token's capabilities reach.
 */
export const isBotT3ToolAllowed = (toolName: string, access: BotAppAccess): boolean => {
  const normalized = normalizeBotAppAccess(access);
  if (normalized.level === "off") return false;
  if (META_WRAPPER_TOOLS.has(toolName)) return false;
  if (isPreviewTool(toolName)) {
    if (!normalized.browser) return false;
    return normalized.level === "work" || READ_ONLY_PREVIEW_TOOLS.has(toolName);
  }
  if (isDeviceTool(toolName)) {
    if (!normalized.device) return false;
    return normalized.level === "work" || READ_ONLY_DEVICE_TOOLS.has(toolName);
  }
  if (normalized.level === "read") return READ_ONLY_T3_TOOLS.has(toolName);
  return true;
};

/** The `/mcp` capabilities a bot's app access is worth; `off` reaches nothing. */
export const capabilitiesForBotAppAccess = (access: BotAppAccess): ReadonlySet<McpCapability> => {
  const normalized = normalizeBotAppAccess(access);
  if (normalized.level === "off") return new Set();
  const capabilities = new Set<McpCapability>([
    "orchestration",
    "worktree",
    "pull-requests",
    "issues",
  ]);
  if (normalized.browser) capabilities.add("preview");
  if (normalized.device) capabilities.add("device");
  return capabilities;
};

export interface BotWorkContextRepository {
  readonly name: string;
  readonly path: string;
}

export interface BotWorkContextProject {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repositories?: ReadonlyArray<BotWorkContextRepository>;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly failedCount: number;
  readonly unsettledCount: number;
}

export interface BotWorkContextThread {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly title: string;
  readonly status: string;
  readonly branch: string | null;
  readonly pendingRequestCount: number;
  readonly settled: boolean;
  readonly updatedAt: string;
}

export interface BotWorkContext {
  readonly hostname: string;
  readonly access: BotAppAccess;
  readonly boundProjects: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>;
  readonly projects: ReadonlyArray<BotWorkContextProject>;
  readonly activeWork: ReadonlyArray<BotWorkContextThread>;
  readonly summary: {
    readonly runningCount: number;
    readonly waitingCount: number;
    readonly failedCount: number;
    readonly totalProjects: number;
  };
  readonly note?: string;
}

/** The slice of `BotRegistryService` the bridge reads. */
export interface BotT3AppBridgeRegistry {
  readonly getBot: (botId: BotId) => Effect.Effect<BotProfile, unknown>;
  readonly listProjectBindings: (input: { readonly botId: BotId }) => Effect.Effect<
    {
      readonly bindings: ReadonlyArray<{ readonly projectId: ProjectId }>;
    },
    unknown
  >;
}

/** The slice of `ProjectService` the bridge reads. */
export interface BotT3AppBridgeProjects {
  readonly listShells: () => Effect.Effect<
    ReadonlyArray<{
      readonly id: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
      readonly trackedFolders?:
        | ReadonlyArray<{
            readonly name: string;
            readonly path: string;
            readonly discovered?: boolean | undefined;
          }>
        | undefined;
      readonly updatedAt: string;
    }>,
    unknown
  >;
}

/** What the bridge needs from one projected thread shell. */
export interface BotT3AppBridgeThreadShell {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly status: string;
  readonly branch: string | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly pendingRuntimeRequest: { readonly id: string } | null;
  readonly updatedAt: DateTime.Utc;
}

/** The slice of `ProjectionStoreV2` the bridge reads. */
export interface BotT3AppBridgeThreads {
  readonly getShellSnapshot: () => Effect.Effect<
    { readonly threads: ReadonlyArray<BotT3AppBridgeThreadShell> },
    unknown
  >;
  /** Exact pending runtime-request count for one thread; falls back to the shell's 0/1 signal. */
  readonly countPendingRequests?: ((threadId: ThreadId) => Effect.Effect<number>) | undefined;
}

/** The slice of `BotSessionService` the bridge reads to bind its token to the bot's session. */
export interface BotT3AppBridgeSessions {
  readonly getMainConversation: (input: { readonly botId: BotId }) => Effect.Effect<
    {
      readonly activeSessionId: string | null;
      readonly sessions: ReadonlyArray<{ readonly id: string; readonly threadId: ThreadId }>;
    },
    unknown
  >;
}

/** The slice of `McpSessionRegistry` the bridge uses for ephemeral scoped tokens. */
export interface BotT3AppBridgeMcpSessions {
  readonly issue: (request: {
    readonly threadId: ThreadId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly browserToolsAvailable?: boolean;
    readonly capabilities?: ReadonlySet<McpCapability>;
  }) => Effect.Effect<
    {
      readonly config: {
        readonly providerSessionId: string;
        readonly authorizationHeader: string;
      };
    },
    unknown
  >;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
}

export interface BotT3AppBridgeOptions {
  readonly registry: BotT3AppBridgeRegistry;
  readonly port: number;
  readonly projects?: BotT3AppBridgeProjects | undefined;
  readonly threads?: BotT3AppBridgeThreads | undefined;
  readonly sessions?: BotT3AppBridgeSessions | undefined;
  readonly mcpSessions?: BotT3AppBridgeMcpSessions | undefined;
}

export interface BotT3AppBridge {
  readonly workContext: (input: {
    readonly botId: BotId;
  }) => Effect.Effect<BotWorkContext, unknown>;
  readonly searchToolsForBot: (input: {
    readonly botId: BotId;
    readonly query?: string | undefined;
    readonly limit?: number | undefined;
  }) => Effect.Effect<ReadonlyArray<BotMcpLazyToolDescriptor>, unknown>;
  readonly callToolForBot: (input: {
    readonly botId: BotId;
    readonly toolName: string;
    readonly arguments?: unknown;
  }) => Effect.Effect<BotMcpToolCallResult, unknown>;
}

class BotT3AppBridgeRequestError extends Schema.TaggedError<BotT3AppBridgeRequestError>()(
  "BotT3AppBridgeRequestError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

type McpReply =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly detail: string };

interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

const parseJsonRpcPayload = (body: string, id: string): unknown | undefined => {
  const parseOne = (text: string): unknown | undefined => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
        (parsed as { id?: unknown }).id === id
      ) {
        return parsed;
      }
      return undefined;
    } catch {
      return undefined;
    }
  };
  const direct = parseOne(body.trim());
  if (direct !== undefined) return direct;
  if (!body.includes("data:")) return undefined;
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data.length === 0) continue;
    const parsed = parseOne(data);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
};

const parseListedTool = (value: unknown): ReadonlyArray<ListedTool> => {
  if (typeof value !== "object" || value === null) return [];
  const candidate = value as {
    readonly name?: unknown;
    readonly description?: unknown;
    readonly inputSchema?: unknown;
  };
  if (typeof candidate.name !== "string" || candidate.name.length === 0) return [];
  return [
    {
      name: candidate.name,
      description: typeof candidate.description === "string" ? candidate.description : "",
      inputSchema: candidate.inputSchema,
    },
  ];
};

const textFromMcpResult = (result: unknown): string => {
  if (typeof result !== "object" || result === null) {
    return typeof result === "string" ? result : (JSON.stringify(result) ?? "");
  }
  const content = (result as { readonly content?: unknown }).content;
  if (!Array.isArray(content)) return JSON.stringify(result) ?? "";
  const texts = content.flatMap((part) => {
    if (typeof part !== "object" || part === null) return [];
    const block = part as { readonly type?: unknown; readonly text?: unknown };
    return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
  return texts.length > 0 ? texts.join("\n") : (JSON.stringify(result) ?? "");
};

type WorkClass = "waiting" | "failed" | "running" | "idle";

const WORK_CLASS_RANK: Record<WorkClass, number> = {
  waiting: 0,
  failed: 1,
  running: 2,
  idle: 3,
};

const classifyThread = (thread: BotT3AppBridgeThreadShell): WorkClass => {
  if (thread.pendingRuntimeRequest !== null || thread.status === "waiting") return "waiting";
  if (thread.status === "failed") return "failed";
  if (LIVE_THREAD_STATUSES.has(thread.status)) return "running";
  return "idle";
};

const isSettled = (thread: BotT3AppBridgeThreadShell): boolean =>
  thread.settledOverride === "settled";

const botFallbackThreadId = (botId: BotId): ThreadId => ThreadId.make(`thread:bot:${botId}`);

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const makeBotT3AppBridge = (options: BotT3AppBridgeOptions): BotT3AppBridge => {
  const { registry, projects, threads, sessions, mcpSessions, port } = options;

  const sendMcpRequest = Effect.fn("BotT3AppBridge.mcpRequest")(function* (input: {
    readonly authorization: string;
    readonly id: string;
    readonly method: string;
    readonly params?: unknown;
  }) {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(`http://127.0.0.1:${port}${MCP_ENDPOINT_PATH}`, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            authorization: input.authorization,
            "content-type": "application/json",
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: input.id,
            method: input.method,
            ...(input.params === undefined ? {} : { params: input.params }),
          }),
          signal,
        }),
      catch: (cause) => new BotT3AppBridgeRequestError({ detail: describeCause(cause) }),
    });
    if (response.status !== 200) {
      return {
        ok: false as const,
        detail: `MCP ${input.method} failed (${response.status})`,
      };
    }
    const body = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => new BotT3AppBridgeRequestError({ detail: describeCause(cause) }),
    });
    const message = parseJsonRpcPayload(body, input.id);
    if (message === undefined) {
      return { ok: false as const, detail: `MCP ${input.method} returned no payload` };
    }
    const error = (message as { readonly error?: { readonly message?: unknown } }).error;
    if (error !== undefined) {
      return {
        ok: false as const,
        detail: typeof error.message === "string" ? error.message : `MCP ${input.method} failed`,
      };
    }
    return { ok: true as const, result: (message as { readonly result?: unknown }).result };
  });

  const mcpRequest = (input: {
    readonly authorization: string;
    readonly id: string;
    readonly method: string;
    readonly params?: unknown;
  }): Effect.Effect<McpReply> =>
    sendMcpRequest(input).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.catchCause(() =>
        Effect.succeed({ ok: false as const, detail: `MCP ${input.method} request failed` }),
      ),
    );

  const initializeSession = (authorization: string): Effect.Effect<void> =>
    mcpRequest({
      authorization,
      id: "initialize",
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "t3-code-bot-platform", version: "1" },
      },
    }).pipe(Effect.asVoid);

  const listTools = Effect.fn("BotT3AppBridge.listTools")(function* (authorization: string) {
    const reply = yield* mcpRequest({ authorization, id: "tools", method: "tools/list" });
    if (!reply.ok) return [];
    const result = reply.result;
    if (typeof result !== "object" || result === null) return [];
    const tools = (result as { readonly tools?: unknown }).tools;
    if (!Array.isArray(tools)) return [];
    return tools.flatMap(parseListedTool);
  });

  const callTool = (authorization: string, name: string, args: unknown): Effect.Effect<McpReply> =>
    mcpRequest({
      authorization,
      id: "call",
      method: "tools/call",
      params: { name, arguments: args ?? {} },
    });

  const resolveCallerThreadId = (botId: BotId): Effect.Effect<ThreadId> =>
    sessions === undefined
      ? Effect.succeed(botFallbackThreadId(botId))
      : sessions.getMainConversation({ botId }).pipe(
          Effect.map((conversation) => {
            const active = conversation.sessions.find(
              (session) => session.id === conversation.activeSessionId,
            );
            return active === undefined ? botFallbackThreadId(botId) : active.threadId;
          }),
          Effect.orElseSucceed(() => botFallbackThreadId(botId)),
        );

  /**
   * Runs `use` with a short-lived `/mcp` token scoped to the bot's access, always revoked after.
   * `undefined` means this environment cannot mint one, so the caller reports nothing to the bot.
   */
  const withScopedSession = Effect.fn("BotT3AppBridge.withScopedSession")(
    function* <A>(
      botId: BotId,
      access: BotAppAccess,
      use: (authorization: string) => Effect.Effect<A>,
    ) {
      if (mcpSessions === undefined) return undefined;
      const threadId = yield* resolveCallerThreadId(botId);
      const credential = yield* mcpSessions.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make(BOT_BRIDGE_PROVIDER_INSTANCE_ID),
        browserToolsAvailable: access.browser,
        capabilities: capabilitiesForBotAppAccess(access),
      });
      return yield* use(credential.config.authorizationHeader).pipe(
        Effect.ensuring(
          mcpSessions
            .revokeProviderSession(credential.config.providerSessionId)
            .pipe(Effect.ignore),
        ),
      );
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
  );

  const workContext: BotT3AppBridge["workContext"] = Effect.fn("BotT3AppBridge.workContext")(
    function* (input: { readonly botId: BotId }) {
      const bot = yield* registry.getBot(input.botId);
      const access = normalizeBotAppAccess(bot.appAccess);
      const bindings = yield* registry
        .listProjectBindings({ botId: input.botId })
        .pipe(Effect.orElseSucceed(() => ({ bindings: [] as const })));
      const hostname = NodeOS.hostname();
      if (access.level === "off") {
        return {
          hostname,
          access,
          boundProjects: [],
          projects: [],
          activeWork: [],
          summary: { runningCount: 0, waitingCount: 0, failedCount: 0, totalProjects: 0 },
          note: "T3 Code app access is disabled for this bot. Enable Read or Work access in Bot details.",
        };
      }
      const projectShells =
        projects === undefined
          ? []
          : yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
      const visibleProjects = projectShells.filter(
        (project) => !project.id.startsWith(BOT_PROJECT_PREFIX),
      );
      const projectById = new Map(visibleProjects.map((project) => [project.id, project]));
      const boundProjects = bindings.bindings.flatMap((binding) => {
        const project = projectById.get(binding.projectId);
        return project === undefined
          ? []
          : [
              {
                projectId: project.id,
                title: project.title,
                workspaceRoot: project.workspaceRoot,
              },
            ];
      });
      const shells =
        threads === undefined
          ? []
          : yield* threads.getShellSnapshot().pipe(
              Effect.map((snapshot) => snapshot.threads),
              Effect.orElseSucceed(() => []),
            );
      const visibleThreads = shells.filter(
        (thread) => !thread.projectId.startsWith(BOT_PROJECT_PREFIX),
      );
      const threadsByProject = new Map<ProjectId, Array<BotT3AppBridgeThreadShell>>();
      for (const thread of visibleThreads) {
        const bucket = threadsByProject.get(thread.projectId);
        if (bucket === undefined) threadsByProject.set(thread.projectId, [thread]);
        else bucket.push(thread);
      }
      const projectWork = visibleProjects
        .map((project) => {
          const projectThreads = threadsByProject.get(project.id) ?? [];
          const repositories = (project.trackedFolders ?? [])
            .map((folder) => ({ name: folder.name, path: folder.path }))
            .toSorted((left, right) => left.name.localeCompare(right.name))
            .slice(0, MAX_REPOS_PER_PROJECT);
          return {
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            ...(repositories.length > 0 ? { repositories } : {}),
            runningCount: projectThreads.filter((thread) => classifyThread(thread) === "running")
              .length,
            waitingCount: projectThreads.filter((thread) => classifyThread(thread) === "waiting")
              .length,
            failedCount: projectThreads.filter((thread) => classifyThread(thread) === "failed")
              .length,
            unsettledCount: projectThreads.filter((thread) => !isSettled(thread)).length,
            updatedAt: project.updatedAt,
          };
        })
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, MAX_PROJECTS)
        .map((project) => ({
          projectId: project.projectId,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          ...(project.repositories !== undefined ? { repositories: project.repositories } : {}),
          runningCount: project.runningCount,
          waitingCount: project.waitingCount,
          failedCount: project.failedCount,
          unsettledCount: project.unsettledCount,
        }));
      const ranked = [...visibleThreads].sort((left, right) => {
        const rank = WORK_CLASS_RANK[classifyThread(left)] - WORK_CLASS_RANK[classifyThread(right)];
        if (rank !== 0) return rank;
        return DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
      });
      const selected = ranked.slice(0, MAX_ACTIVE_WORK);
      const pendingCounts = yield* Effect.forEach(
        selected,
        (thread) =>
          threads?.countPendingRequests === undefined
            ? Effect.succeed(thread.pendingRuntimeRequest === null ? 0 : 1)
            : threads
                .countPendingRequests(thread.id)
                .pipe(Effect.orElseSucceed(() => (thread.pendingRuntimeRequest === null ? 0 : 1))),
        { concurrency: PENDING_COUNT_CONCURRENCY },
      );
      const activeWork = selected.map((thread, index) => ({
        threadId: thread.id,
        projectId: thread.projectId,
        projectTitle: projectById.get(thread.projectId)?.title ?? thread.projectId,
        title: thread.title,
        status: thread.status,
        branch: thread.branch,
        pendingRequestCount: pendingCounts[index] ?? 0,
        settled: isSettled(thread),
        updatedAt: DateTime.formatIso(thread.updatedAt),
      }));
      const countClass = (workClass: WorkClass) =>
        visibleThreads.filter((thread) => classifyThread(thread) === workClass).length;
      return {
        hostname,
        access,
        boundProjects,
        projects: projectWork,
        activeWork,
        summary: {
          runningCount: countClass("running"),
          waitingCount: countClass("waiting"),
          failedCount: countClass("failed"),
          totalProjects: visibleProjects.length,
        },
      };
    },
  );

  const searchToolsForBot: BotT3AppBridge["searchToolsForBot"] = Effect.fn(
    "BotT3AppBridge.searchToolsForBot",
  )(function* (input: {
    readonly botId: BotId;
    readonly query?: string | undefined;
    readonly limit?: number | undefined;
  }) {
    const bot = yield* registry.getBot(input.botId);
    const access = normalizeBotAppAccess(bot.appAccess);
    if (access.level === "off") return [];
    const discovered = yield* withScopedSession(bot.id, access, (authorization) =>
      Effect.gen(function* () {
        yield* initializeSession(authorization);
        const listed = yield* listTools(authorization);
        const tools: Array<ListedTool> = [...listed];
        if (listed.some((tool) => tool.name === "tool_search")) {
          const searched = yield* callTool(authorization, "tool_search", {
            query: input.query ?? DEFAULT_SEARCH_QUERY,
          });
          if (searched.ok && typeof searched.result === "object" && searched.result !== null) {
            const found = (searched.result as { readonly tools?: unknown }).tools;
            if (Array.isArray(found)) tools.push(...found.flatMap(parseListedTool));
          }
        }
        return tools;
      }),
    );
    if (discovered === undefined) return [];
    const normalizedQuery = input.query?.trim().toLowerCase();
    const limit = Math.max(1, input.limit ?? DEFAULT_SEARCH_LIMIT);
    const seen = new Set<string>();
    const matches: Array<BotMcpLazyToolDescriptor> = [];
    for (const tool of discovered) {
      if (seen.has(tool.name)) continue;
      if (!isBotT3ToolAllowed(tool.name, access)) continue;
      if (
        normalizedQuery !== undefined &&
        normalizedQuery.length > 0 &&
        !tool.name.toLowerCase().includes(normalizedQuery) &&
        !tool.description.toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      seen.add(tool.name);
      matches.push({
        serviceKey: BOT_T3_CODE_SERVICE_KEY,
        toolName: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
      if (matches.length >= limit) break;
    }
    return matches;
  });

  const callToolForBot: BotT3AppBridge["callToolForBot"] = Effect.fn(
    "BotT3AppBridge.callToolForBot",
  )(function* (input: {
    readonly botId: BotId;
    readonly toolName: string;
    readonly arguments?: unknown;
  }) {
    const bot = yield* registry.getBot(input.botId);
    const access = normalizeBotAppAccess(bot.appAccess);
    if (!isBotT3ToolAllowed(input.toolName, access)) {
      return {
        status: "unavailable",
        serviceKey: BOT_T3_CODE_SERVICE_KEY,
        toolName: input.toolName,
        text: "Tool is not permitted under this bot's T3 Code access policy.",
      };
    }
    const result = yield* withScopedSession(bot.id, access, (authorization) =>
      Effect.gen(function* () {
        yield* initializeSession(authorization);
        const listed = yield* listTools(authorization);
        const names = new Set(listed.map((tool) => tool.name));
        const reply = names.has(input.toolName)
          ? yield* callTool(authorization, input.toolName, input.arguments)
          : names.has("tool_call")
            ? yield* callTool(authorization, "tool_call", {
                name: input.toolName,
                arguments: input.arguments ?? {},
              })
            : undefined;
        if (reply === undefined) {
          return {
            status: "unreachable",
            serviceKey: BOT_T3_CODE_SERVICE_KEY,
            toolName: input.toolName,
            text: `T3 Code does not expose ${input.toolName} in this environment.`,
          } satisfies BotMcpToolCallResult;
        }
        if (!reply.ok) {
          return {
            status: "unreachable",
            serviceKey: BOT_T3_CODE_SERVICE_KEY,
            toolName: input.toolName,
            text: `T3 Code could not run ${input.toolName}: ${reply.detail}`,
          } satisfies BotMcpToolCallResult;
        }
        return {
          status: "ok",
          serviceKey: BOT_T3_CODE_SERVICE_KEY,
          toolName: input.toolName,
          text: textFromMcpResult(reply.result),
          result: reply.result,
        } satisfies BotMcpToolCallResult;
      }),
    );
    return (
      result ?? {
        status: "unreachable",
        serviceKey: BOT_T3_CODE_SERVICE_KEY,
        toolName: input.toolName,
        text: "T3 Code app access is unavailable in this environment.",
      }
    );
  });

  return { workContext, searchToolsForBot, callToolForBot };
};

const MAX_AMBIENT_PROJECTS = 12;
const MAX_AMBIENT_REPOS_PER_PROJECT = 10;
const MAX_AMBIENT_THREADS = 8;

const escapeXmlAttr = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const escapeXmlLine = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * Formats a compact, deterministic `<t3_workspace>` ambient block for turn-level delta injection.
 * Returns null when T3 Code app access is disabled (`off`).
 */
export const formatBotWorkspaceContextBlock = (context: BotWorkContext): string | null => {
  if (context.access.level === "off") return null;
  const projectLines = context.projects.slice(0, MAX_AMBIENT_PROJECTS).map((project) => {
    const repos = project.repositories ?? [];
    const repoSuffix =
      repos.length === 0
        ? ""
        : ` [repos: ${repos
            .slice(0, MAX_AMBIENT_REPOS_PER_PROJECT)
            .map((repo) => repo.name)
            .join(", ")}${
            repos.length > MAX_AMBIENT_REPOS_PER_PROJECT
              ? `, +${repos.length - MAX_AMBIENT_REPOS_PER_PROJECT} more`
              : ""
          }]`;
    return `- ${escapeXmlLine(project.title)} (${escapeXmlLine(project.workspaceRoot)})${escapeXmlLine(repoSuffix)}`;
  });

  const relevantThreads = context.activeWork
    .filter(
      (thread) =>
        !thread.settled ||
        thread.pendingRequestCount > 0 ||
        LIVE_THREAD_STATUSES.has(thread.status) ||
        thread.status === "failed",
    )
    .slice(0, MAX_AMBIENT_THREADS);

  const threadLines = relevantThreads.map((thread) => {
    const state =
      thread.pendingRequestCount > 0
        ? "waiting"
        : LIVE_THREAD_STATUSES.has(thread.status)
          ? "running"
          : thread.status;
    const branchSuffix = thread.branch ? ` (branch: ${thread.branch})` : "";
    const pendingSuffix =
      thread.pendingRequestCount > 0 ? ` [${thread.pendingRequestCount} pending]` : "";
    return `- [${escapeXmlLine(state)}] ${escapeXmlLine(thread.projectTitle)}: ${escapeXmlLine(thread.title)}${escapeXmlLine(branchSuffix)}${escapeXmlLine(pendingSuffix)}`;
  });

  const sections: Array<string> = [
    `<t3_workspace host="${escapeXmlAttr(context.hostname)}" access="${escapeXmlAttr(context.access.level)}">`,
    "Projects:",
    ...(projectLines.length === 0 ? ["(none)"] : projectLines),
  ];
  if (threadLines.length > 0) {
    sections.push("", "Active threads:", ...threadLines);
  }
  sections.push("</t3_workspace>");
  return sections.join("\n");
};
