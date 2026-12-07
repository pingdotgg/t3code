// @effect-diagnostics nodeBuiltinImport:off anyUnknownInErrorContext:off effectFnOpportunity:off -- per-bot tokens are plain HMAC digests, and the runtime adapter is a boundary over independently owned domain errors.
import * as NodeCrypto from "node:crypto";

import type { BotId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type {
  BotMcpConnectionsService,
  BotMcpLazyToolDescriptor,
  BotMcpToolCallResult,
} from "./BotMcpConnectionsService.ts";

export const BOT_T3_CODE_SERVICE_KEY = "t3-code";

const TOKEN_PURPOSE = "t3-bot-mcp";
const JSON_RPC = "2.0";
const MCP_PROTOCOL_VERSION = "2025-06-18";

export const mintBotMcpToken = (masterSecret: string, botId: string): string =>
  NodeCrypto.createHmac("sha256", masterSecret)
    .update(`${TOKEN_PURPOSE}:${botId}`)
    .digest("base64url");

/** Tokens do not name their bot; verification tries current bots and refuses deleted identities. */
export const verifyBotMcpToken = <Bot extends string>(
  masterSecret: string,
  token: string,
  knownBotIds: ReadonlyArray<Bot>,
): Bot | null => {
  let verified: Bot | null = null;
  for (const botId of knownBotIds) {
    const expected = NodeCrypto.createHmac("sha256", masterSecret)
      .update(`${TOKEN_PURPOSE}:${botId}`)
      .digest();
    let presented: Buffer;
    try {
      presented = Buffer.from(token, "base64url");
    } catch {
      continue;
    }
    if (presented.length === expected.length && NodeCrypto.timingSafeEqual(presented, expected)) {
      verified = botId;
    }
  }
  return verified;
};

type RuntimeEffect = Effect.Effect<unknown, unknown, never>;

export interface BotSystemMcpRuntime {
  readonly memoryRecall: (input: {
    readonly botId: BotId;
    readonly query?: string | undefined;
    readonly limit?: number | undefined;
  }) => RuntimeEffect;
  readonly memorySave: (input: {
    readonly botId: BotId;
    readonly text: string;
    readonly kind?: string | undefined;
    readonly scope?: string | undefined;
  }) => RuntimeEffect;
  readonly memoryForget: (input: {
    readonly botId: BotId;
    readonly factId: string;
  }) => RuntimeEffect;
  readonly historySearch: (input: {
    readonly botId: BotId;
    readonly query: string;
    readonly limit?: number | undefined;
  }) => RuntimeEffect;
  readonly about: (input: { readonly botId: BotId }) => RuntimeEffect;
  readonly workContext?: (input: { readonly botId: BotId }) => RuntimeEffect;
  readonly connectionList: (input: { readonly botId: BotId }) => RuntimeEffect;
  readonly connectionAdd: (input: {
    readonly botId: BotId;
    readonly serviceKey: string;
    readonly name: string;
    readonly serverUrl: string;
  }) => RuntimeEffect;
  readonly connectionSignIn: (input: {
    readonly botId: BotId;
    readonly connectionId: string;
    readonly threadId?: string | undefined;
  }) => RuntimeEffect;
  readonly connectionRemove: (input: {
    readonly botId: BotId;
    readonly connectionId: string;
  }) => RuntimeEffect;
  readonly stateList?: (input: {
    readonly botId: BotId;
    readonly prefix?: string | undefined;
  }) => RuntimeEffect;
  readonly stateSet?: (input: {
    readonly botId: BotId;
    readonly key: string;
    readonly valueJson: string;
  }) => RuntimeEffect;
  readonly stateDelete?: (input: { readonly botId: BotId; readonly key: string }) => RuntimeEffect;
  readonly decisionPropose?: (input: {
    readonly botId: BotId;
    readonly actionClass: string;
    readonly actionKind?: string | undefined;
    readonly title: string;
    readonly summary: string;
    readonly evidence?: ReadonlyArray<string> | undefined;
    readonly proposedActionJson: string;
    readonly risk?: string | undefined;
  }) => RuntimeEffect;
  readonly decisionList?: (input: {
    readonly botId: BotId;
    readonly state?: string | undefined;
    readonly limit?: number | undefined;
  }) => RuntimeEffect;
  readonly triggerList?: (input: { readonly botId: BotId }) => RuntimeEffect;
  readonly triggerCreate?: (input: {
    readonly botId: BotId;
    readonly name: string;
    readonly kind: string;
    readonly enabled?: boolean | undefined;
    readonly prompt: string;
    readonly everyMinutes?: number | undefined;
    readonly timeOfDay?: string | undefined;
    readonly weekdays?: ReadonlyArray<number> | undefined;
    readonly cooldownSeconds?: number | undefined;
  }) => RuntimeEffect;
  readonly triggerUpdate?: (input: {
    readonly botId: BotId;
    readonly triggerId: string;
    readonly name?: string | undefined;
    readonly enabled?: boolean | undefined;
    readonly prompt?: string | undefined;
    readonly everyMinutes?: number | null | undefined;
    readonly timeOfDay?: string | null | undefined;
    readonly weekdays?: ReadonlyArray<number> | undefined;
    readonly cooldownSeconds?: number | undefined;
  }) => RuntimeEffect;
  readonly triggerDelete?: (input: {
    readonly botId: BotId;
    readonly triggerId: string;
  }) => RuntimeEffect;
  readonly workerTrack?: (input: {
    readonly botId: BotId;
    readonly workerThreadId: string;
    readonly projectId?: string | undefined;
    readonly purpose: string;
  }) => RuntimeEffect;
  readonly workerList?: (input: {
    readonly botId: BotId;
    readonly activeOnly?: boolean | undefined;
  }) => RuntimeEffect;
  readonly authorizeServiceCall?: (input: {
    readonly botId: BotId;
    readonly serviceKey: string;
    readonly toolName: string;
    readonly arguments?: unknown;
  }) => Effect.Effect<
    | { readonly allowed: true }
    | {
        readonly allowed: false;
        readonly reason: string;
        readonly decisionId?: string | undefined;
      },
    unknown,
    never
  >;
}

export interface BotSystemMcpHttpReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

const objectSchema = (
  properties: Readonly<Record<string, unknown>>,
  required: ReadonlyArray<string> = [],
) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const text = { type: "string" };
const limit = { type: "integer", minimum: 1, maximum: 200 };

const memoryTools = [
  {
    name: "bot_memory_recall",
    description: "Recall memory facts visible to this bot.",
    inputSchema: objectSchema({ query: text, limit }),
  },
  {
    name: "bot_memory_save",
    description: "Save a durable memory fact for this bot.",
    inputSchema: objectSchema(
      {
        text: text,
        kind: { type: "string", enum: ["profile", "journal"] },
        scope: { type: "string", enum: ["shared", "bot", "project"] },
      },
      ["text"],
    ),
  },
  {
    name: "bot_memory_forget",
    description: "Forget one visible memory fact.",
    inputSchema: objectSchema({ factId: text }, ["factId"]),
  },
] as const;

const fullTools = [
  ...memoryTools,
  {
    name: "bot_history_search",
    description: "Search this bot's conversation history.",
    inputSchema: objectSchema({ query: text, limit }, ["query"]),
  },
  {
    name: "bot_about",
    description: "Read live facts about this bot and its app.",
    inputSchema: objectSchema({}),
  },
  {
    name: "bot_work_context",
    description:
      "Inspect where the user is currently working in T3 Code (bound projects, all projects, and active, waiting, or failed threads).",
    inputSchema: objectSchema({}),
  },
  {
    name: "bot_connection",
    description: "List, add, sign in to, or remove MCP service connections.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["list", "add", "sign_in", "remove"] },
        serviceKey: text,
        name: text,
        serverUrl: text,
        connectionId: text,
        threadId: text,
      },
      ["action"],
    ),
  },
  {
    name: "bot_state",
    description:
      "Read, set, or delete structured JSON entries for this bot's Living Cockpit dashboard (delivered live to app/index.html via t3bot:state). Use proactively whenever building or updating a dashboard, KPI tracker, or live board.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["list", "set", "delete"] },
        key: text,
        prefix: text,
        valueJson: text,
      },
      ["action"],
    ),
  },
  {
    name: "bot_decision",
    description:
      "Open an execution approval gate right before a concrete high-stakes side effect (spending money, billing mutations, external publishing/messaging, destructive or production actions, or autonomous background actions), or list existing approvals. Never use for normal discussion, brainstorming, or strategic questions; discuss those directly in chat. Resolution stays with the user.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["propose", "list"] },
        actionKind: {
          type: "string",
          enum: ["mcp_tool", "launch_thread", "merge_pr", "deploy", "custom"],
        },
        actionClass: text,
        title: text,
        summary: text,
        evidence: { type: "array", items: text },
        proposedActionJson: text,
        risk: { type: "string", enum: ["low", "medium", "high"] },
        state: {
          type: "string",
          enum: ["pending", "approved", "approved_auto", "tweaked", "rejected", "expired"],
        },
        limit,
      },
      ["action"],
    ),
  },
  {
    name: "bot_trigger",
    description:
      "List, create, update, or delete this bot's recurring scheduled or webhook loops. Use proactively when the user asks for periodic checks, daily briefings, or automated routines.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["list", "create", "update", "delete"] },
        triggerId: text,
        name: text,
        kind: {
          type: "string",
          enum: ["interval", "fixed_time", "webhook", "worker_milestone"],
        },
        enabled: { type: "boolean" },
        prompt: text,
        everyMinutes: { type: "integer", minimum: 1 },
        timeOfDay: text,
        weekdays: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 } },
        cooldownSeconds: { type: "integer", minimum: 0 },
      },
      ["action"],
    ),
  },
  {
    name: "bot_worker_track",
    description: "Register a worker thread for completion callbacks, or list tracked workers.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["track", "list"] },
        workerThreadId: text,
        projectId: text,
        purpose: text,
        activeOnly: { type: "boolean" },
      },
      ["action"],
    ),
  },
  {
    name: "bot_service_search",
    description: "Search tools exposed by connected MCP services on demand.",
    inputSchema: objectSchema({ query: text, serviceKey: text, limit }),
  },
  {
    name: "bot_service_call",
    description: "Call one connected MCP service tool after finding it with bot_service_search.",
    inputSchema: objectSchema({ serviceKey: text, toolName: text, arguments: { type: "object" } }, [
      "serviceKey",
      "toolName",
    ]),
  },
] as const;

const memoryToolNames: ReadonlySet<string> = new Set(memoryTools.map((tool) => tool.name));
const fullToolNames: ReadonlySet<string> = new Set(fullTools.map((tool) => tool.name));

const ToolCallParams = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.Unknown),
});
const decodeToolCallParams = Schema.decodeUnknownEffect(ToolCallParams);

const replyHeaders = { "content-type": "application/json", "cache-control": "no-store" } as const;

const jsonReply = (status: number, body: unknown): BotSystemMcpHttpReply => ({
  status,
  headers: replyHeaders,
  body,
});

const accepted = (): BotSystemMcpHttpReply => ({ status: 202, headers: replyHeaders });

const rpcResult = (id: unknown, result: unknown): BotSystemMcpHttpReply =>
  jsonReply(200, { jsonrpc: JSON_RPC, id, result });

const rpcError = (id: unknown, code: number, message: string): BotSystemMcpHttpReply =>
  jsonReply(200, { jsonrpc: JSON_RPC, id, error: { code, message } });

const unauthorized = (): BotSystemMcpHttpReply =>
  jsonReply(401, {
    error: "invalid_bot_mcp_token",
    message: "A valid per-bot MCP bearer token is required.",
  });

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const requiredString = (value: unknown): string | null => {
  const string = optionalString(value);
  return string ?? null;
};

const optionalLimit = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, 200)
    : undefined;

const optionalBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const optionalPositiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

const optionalNonNegativeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const optionalNullablePositiveInt = (value: unknown): number | null | undefined =>
  value === null ? null : optionalPositiveInt(value);

const optionalNullableString = (value: unknown): string | null | undefined =>
  value === null ? null : optionalString(value);

const optionalStringList = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : undefined;

const optionalWeekdays = (value: unknown): ReadonlyArray<number> | undefined =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is number =>
          typeof entry === "number" && Number.isInteger(entry) && entry >= 0 && entry <= 6,
      )
    : undefined;

const DECISION_ACTION_KINDS = ["mcp_tool", "launch_thread", "merge_pr", "deploy", "custom"];
const DECISION_RISKS = ["low", "medium", "high"];
const DECISION_STATES = ["pending", "approved", "approved_auto", "tweaked", "rejected", "expired"];
const TRIGGER_KINDS = ["interval", "fixed_time", "webhook", "worker_milestone"];

/** undefined when absent, null when present but not one of the allowed values. */
const optionalEnum = (
  value: unknown,
  allowed: ReadonlyArray<string>,
): string | null | undefined => {
  if (value === undefined) return undefined;
  const string = optionalString(value);
  return string !== undefined && allowed.includes(string) ? string : null;
};

/** Webhook keys are trigger credentials: they never leave the platform in MCP payloads. */
const redactWebhookKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(redactWebhookKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      key === "webhookKey" ? null : redactWebhookKeys(entry),
    ]),
  );
};

const toolPayload = (value: unknown) => ({
  content: [
    {
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
    },
  ],
  structuredContent: { result: value ?? null },
  isError: false,
});

const serviceCallPayload = (result: BotMcpToolCallResult) => ({
  content: [{ type: "text", text: result.text }],
  structuredContent: {
    status: result.status,
    serviceKey: result.serviceKey,
    toolName: result.toolName,
  },
  isError: false,
});

const approvalRequiredPayload = (input: {
  readonly serviceKey: string;
  readonly toolName: string;
  readonly reason: string;
  readonly decisionId?: string | undefined;
}) => {
  const actionClass = `mcp:${input.serviceKey}:${input.toolName}`;
  const text =
    input.decisionId !== undefined
      ? `Approval gate opened (${input.decisionId}) before running ${input.serviceKey}.${input.toolName}: ${input.reason} Tell the user briefly what is queued and wait for their approval or tweak. Do not propose a duplicate decision.`
      : `This side effect needs user approval before it can run: ${input.reason} Propose it with bot_decision (action "propose", actionKind "mcp_tool", actionClass "${actionClass}") so the user can approve or tweak it.`;
  return {
    content: [
      {
        type: "text",
        text,
      },
    ],
    structuredContent: {
      status: "approval_required",
      serviceKey: input.serviceKey,
      toolName: input.toolName,
      reason: input.reason,
      ...(input.decisionId === undefined
        ? {
            nextStep: {
              tool: "bot_decision",
              action: "propose",
              actionKind: "mcp_tool",
              actionClass,
            },
          }
        : { decisionId: input.decisionId }),
    },
    isError: false,
  };
};

export interface BotT3AppMcpBridge {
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

/** Metadata-only telemetry for one `tools/call` — never carries raw tool arguments. */
export interface BotSystemMcpToolCallTelemetry {
  readonly botId: BotId;
  readonly toolName: string;
  readonly action?: string | undefined;
  readonly serviceKey?: string | undefined;
  readonly targetToolName?: string | undefined;
  readonly durationMs: number;
  readonly outcome: "ok" | "approval_required" | "error";
}

export type BotSystemMcpToolCallReporter = (
  input: BotSystemMcpToolCallTelemetry,
) => Effect.Effect<void, unknown>;

const outcomeOfReply = (reply: BotSystemMcpHttpReply): "ok" | "approval_required" | "error" => {
  const body = reply.body;
  if (typeof body !== "object" || body === null) return "ok";
  if ("error" in body) return "error";
  const result = (body as { readonly result?: unknown }).result;
  const structured =
    typeof result === "object" && result !== null
      ? (result as { readonly structuredContent?: unknown }).structuredContent
      : undefined;
  return typeof structured === "object" &&
    structured !== null &&
    (structured as { readonly status?: unknown }).status === "approval_required"
    ? "approval_required"
    : "ok";
};

export const handleBotMcpRequest = Effect.fn("BotSystemMcp.handleRequest")(function* (input: {
  readonly masterSecret: string;
  readonly authorization: string | undefined;
  readonly knownBotIds: ReadonlyArray<string>;
  readonly grant?: "full" | "review" | undefined;
  readonly body: unknown;
  readonly runtime: BotSystemMcpRuntime;
  readonly connections: Pick<
    BotMcpConnectionsService["Service"],
    "searchToolsForBot" | "callToolForBot"
  >;
  readonly t3AppBridge?: BotT3AppMcpBridge | undefined;
  readonly onToolCall?: BotSystemMcpToolCallReporter | undefined;
}) {
  const bearer = /^Bearer\s+(.+)$/i.exec(input.authorization ?? "")?.[1];
  const botId =
    bearer === undefined ? null : verifyBotMcpToken(input.masterSecret, bearer, input.knownBotIds);
  if (botId === null) return unauthorized();
  const bot = botId as BotId;
  const grant = input.grant ?? "full";

  if (typeof input.body !== "object" || input.body === null || Array.isArray(input.body)) {
    return rpcError(null, -32600, "Invalid JSON-RPC request.");
  }
  const message = input.body as {
    readonly jsonrpc?: unknown;
    readonly id?: unknown;
    readonly method?: unknown;
    readonly params?: unknown;
  };
  if (message.jsonrpc !== JSON_RPC || typeof message.method !== "string") {
    return rpcError(message.id ?? null, -32600, "Invalid JSON-RPC request.");
  }
  if (message.method.startsWith("notifications/")) return accepted();
  const id = message.id ?? null;

  if (message.method === "initialize") {
    return rpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "t3-code-bot-platform", version: "1" },
    });
  }
  if (message.method === "ping") return rpcResult(id, {});
  if (message.method === "tools/list") {
    return rpcResult(id, { tools: grant === "review" ? memoryTools : fullTools });
  }
  if (message.method !== "tools/call") return rpcError(id, -32601, "Method not found.");

  const decoded = yield* Effect.result(decodeToolCallParams(message.params));
  if (Result.isFailure(decoded)) return rpcError(id, -32602, "Invalid tool call parameters.");
  const toolName = decoded.success.name;
  const allowed = grant === "review" ? memoryToolNames.has(toolName) : fullToolNames.has(toolName);
  if (!allowed) return rpcError(id, -32601, "Tool not found.");
  const args = asRecord(decoded.success.arguments);

  const startedMillis = yield* Clock.currentTimeMillis;
  const reply = yield* dispatchBotMcpToolCall({
    id,
    bot,
    toolName,
    args,
    runtime: input.runtime,
    connections: input.connections,
    ...(input.t3AppBridge === undefined ? {} : { t3AppBridge: input.t3AppBridge }),
  });
  if (input.onToolCall !== undefined) {
    const action = optionalString(args.action);
    const serviceKey = optionalString(args.serviceKey);
    const targetToolName =
      toolName === "bot_service_call" ? optionalString(args.toolName) : undefined;
    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMillis);
    yield* input
      .onToolCall({
        botId: bot,
        toolName,
        ...(action === undefined ? {} : { action }),
        ...(serviceKey === undefined ? {} : { serviceKey }),
        ...(targetToolName === undefined ? {} : { targetToolName }),
        durationMs,
        outcome: outcomeOfReply(reply),
      })
      .pipe(Effect.ignoreCause({ log: true }));
  }
  return reply;
});

const dispatchBotMcpToolCall = Effect.fn("BotSystemMcp.dispatchToolCall")(function* (input: {
  readonly id: unknown;
  readonly bot: BotId;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly runtime: BotSystemMcpRuntime;
  readonly connections: Pick<
    BotMcpConnectionsService["Service"],
    "searchToolsForBot" | "callToolForBot"
  >;
  readonly t3AppBridge?: BotT3AppMcpBridge | undefined;
}) {
  const { id, bot, toolName, args } = input;

  const run = Effect.fn("BotSystemMcp.runTool")(function* (effect: RuntimeEffect) {
    const result = yield* Effect.result(effect);
    return Result.isSuccess(result)
      ? rpcResult(id, toolPayload(result.success))
      : rpcError(id, -32000, "Tool execution failed.");
  });

  switch (toolName) {
    case "bot_memory_recall":
      return yield* run(
        input.runtime.memoryRecall({
          botId: bot,
          query: optionalString(args.query),
          limit: optionalLimit(args.limit),
        }),
      );
    case "bot_memory_save": {
      const factText = requiredString(args.text);
      if (factText === null) return rpcError(id, -32602, "text is required.");
      return yield* run(
        input.runtime.memorySave({
          botId: bot,
          text: factText,
          kind: optionalString(args.kind),
          scope: optionalString(args.scope),
        }),
      );
    }
    case "bot_memory_forget": {
      const factId = requiredString(args.factId);
      if (factId === null) return rpcError(id, -32602, "factId is required.");
      return yield* run(input.runtime.memoryForget({ botId: bot, factId }));
    }
    case "bot_history_search": {
      const query = requiredString(args.query);
      if (query === null) return rpcError(id, -32602, "query is required.");
      return yield* run(
        input.runtime.historySearch({
          botId: bot,
          query,
          limit: optionalLimit(args.limit),
        }),
      );
    }
    case "bot_about":
      return yield* run(input.runtime.about({ botId: bot }));
    case "bot_work_context":
      if (input.runtime.workContext === undefined) {
        return rpcResult(
          id,
          toolPayload({
            access: { level: "off", browser: false, device: false },
            boundProjects: [],
            projects: [],
            activeWork: [],
            summary: { runningCount: 0, waitingCount: 0, failedCount: 0, totalProjects: 0 },
          }),
        );
      }
      return yield* run(input.runtime.workContext({ botId: bot }));
    case "bot_connection": {
      const action = requiredString(args.action);
      if (action === "list") return yield* run(input.runtime.connectionList({ botId: bot }));
      if (action === "add") {
        const serviceKey = requiredString(args.serviceKey);
        const name = requiredString(args.name);
        const serverUrl = requiredString(args.serverUrl);
        if (serviceKey === null || name === null || serverUrl === null) {
          return rpcError(id, -32602, "serviceKey, name, and serverUrl are required.");
        }
        return yield* run(input.runtime.connectionAdd({ botId: bot, serviceKey, name, serverUrl }));
      }
      const connectionId = requiredString(args.connectionId);
      if (connectionId === null) return rpcError(id, -32602, "connectionId is required.");
      if (action === "sign_in") {
        return yield* run(
          input.runtime.connectionSignIn({
            botId: bot,
            connectionId,
            threadId: optionalString(args.threadId),
          }),
        );
      }
      if (action === "remove") {
        return yield* run(input.runtime.connectionRemove({ botId: bot, connectionId }));
      }
      return rpcError(id, -32602, "action must be list, add, sign_in, or remove.");
    }
    case "bot_state": {
      const action = requiredString(args.action);
      const unsupported = () =>
        rpcError(id, -32000, "Cockpit tools are unavailable on this bot host.");
      if (action === "list") {
        if (input.runtime.stateList === undefined) return unsupported();
        return yield* run(
          input.runtime.stateList({ botId: bot, prefix: optionalString(args.prefix) }),
        );
      }
      if (action === "set") {
        const key = requiredString(args.key);
        const valueJson = requiredString(args.valueJson);
        if (key === null || valueJson === null) {
          return rpcError(id, -32602, "key and valueJson are required.");
        }
        if (input.runtime.stateSet === undefined) return unsupported();
        return yield* run(input.runtime.stateSet({ botId: bot, key, valueJson }));
      }
      if (action === "delete") {
        const key = requiredString(args.key);
        if (key === null) return rpcError(id, -32602, "key is required.");
        if (input.runtime.stateDelete === undefined) return unsupported();
        return yield* run(input.runtime.stateDelete({ botId: bot, key }));
      }
      return rpcError(id, -32602, "action must be list, set, or delete.");
    }
    case "bot_decision": {
      const action = requiredString(args.action);
      const unsupported = () =>
        rpcError(id, -32000, "Cockpit tools are unavailable on this bot host.");
      if (action === "list") {
        const state = optionalEnum(args.state, DECISION_STATES);
        if (state === null) {
          return rpcError(
            id,
            -32602,
            "state must be pending, approved, approved_auto, tweaked, rejected, or expired.",
          );
        }
        if (input.runtime.decisionList === undefined) return unsupported();
        return yield* run(
          input.runtime.decisionList({ botId: bot, state, limit: optionalLimit(args.limit) }),
        );
      }
      if (action === "propose") {
        const actionClass = requiredString(args.actionClass);
        const title = requiredString(args.title);
        const proposedActionJson = requiredString(args.proposedActionJson);
        if (actionClass === null || title === null || proposedActionJson === null) {
          return rpcError(id, -32602, "actionClass, title, and proposedActionJson are required.");
        }
        const actionKind = optionalEnum(args.actionKind, DECISION_ACTION_KINDS);
        if (actionKind === null) {
          return rpcError(
            id,
            -32602,
            "actionKind must be mcp_tool, launch_thread, merge_pr, deploy, or custom.",
          );
        }
        const risk = optionalEnum(args.risk, DECISION_RISKS);
        if (risk === null) {
          return rpcError(id, -32602, "risk must be low, medium, or high.");
        }
        if (input.runtime.decisionPropose === undefined) return unsupported();
        return yield* run(
          input.runtime.decisionPropose({
            botId: bot,
            actionClass,
            actionKind,
            title,
            summary: optionalString(args.summary) ?? "",
            evidence: optionalStringList(args.evidence),
            proposedActionJson,
            risk,
          }),
        );
      }
      return rpcError(id, -32602, "action must be propose or list.");
    }
    case "bot_trigger": {
      const action = requiredString(args.action);
      const unsupported = () =>
        rpcError(id, -32000, "Cockpit tools are unavailable on this bot host.");
      if (action === "list") {
        if (input.runtime.triggerList === undefined) return unsupported();
        return yield* run(Effect.map(input.runtime.triggerList({ botId: bot }), redactWebhookKeys));
      }
      if (action === "create") {
        const name = requiredString(args.name);
        const prompt = requiredString(args.prompt);
        if (name === null || prompt === null) {
          return rpcError(id, -32602, "name and prompt are required.");
        }
        const kind = optionalEnum(args.kind, TRIGGER_KINDS);
        if (kind === null || kind === undefined) {
          return rpcError(
            id,
            -32602,
            "kind must be interval, fixed_time, webhook, or worker_milestone.",
          );
        }
        if (input.runtime.triggerCreate === undefined) return unsupported();
        return yield* run(
          Effect.map(
            input.runtime.triggerCreate({
              botId: bot,
              name,
              kind,
              prompt,
              enabled: optionalBoolean(args.enabled),
              everyMinutes: optionalPositiveInt(args.everyMinutes),
              timeOfDay: optionalString(args.timeOfDay),
              weekdays: optionalWeekdays(args.weekdays),
              cooldownSeconds: optionalNonNegativeInt(args.cooldownSeconds),
            }),
            redactWebhookKeys,
          ),
        );
      }
      if (action === "update") {
        const triggerId = requiredString(args.triggerId);
        if (triggerId === null) return rpcError(id, -32602, "triggerId is required.");
        if (input.runtime.triggerUpdate === undefined) return unsupported();
        return yield* run(
          Effect.map(
            input.runtime.triggerUpdate({
              botId: bot,
              triggerId,
              name: optionalString(args.name),
              enabled: optionalBoolean(args.enabled),
              prompt: optionalString(args.prompt),
              everyMinutes: optionalNullablePositiveInt(args.everyMinutes),
              timeOfDay: optionalNullableString(args.timeOfDay),
              weekdays: optionalWeekdays(args.weekdays),
              cooldownSeconds: optionalNonNegativeInt(args.cooldownSeconds),
            }),
            redactWebhookKeys,
          ),
        );
      }
      if (action === "delete") {
        const triggerId = requiredString(args.triggerId);
        if (triggerId === null) return rpcError(id, -32602, "triggerId is required.");
        if (input.runtime.triggerDelete === undefined) return unsupported();
        return yield* run(input.runtime.triggerDelete({ botId: bot, triggerId }));
      }
      return rpcError(id, -32602, "action must be list, create, update, or delete.");
    }
    case "bot_worker_track": {
      const action = requiredString(args.action);
      const unsupported = () =>
        rpcError(id, -32000, "Cockpit tools are unavailable on this bot host.");
      if (action === "list") {
        if (input.runtime.workerList === undefined) return unsupported();
        return yield* run(
          input.runtime.workerList({ botId: bot, activeOnly: optionalBoolean(args.activeOnly) }),
        );
      }
      if (action === "track") {
        const workerThreadId = requiredString(args.workerThreadId);
        const purpose = requiredString(args.purpose);
        if (workerThreadId === null || purpose === null) {
          return rpcError(id, -32602, "workerThreadId and purpose are required.");
        }
        if (input.runtime.workerTrack === undefined) return unsupported();
        return yield* run(
          input.runtime.workerTrack({
            botId: bot,
            workerThreadId,
            purpose,
            projectId: optionalString(args.projectId),
          }),
        );
      }
      return rpcError(id, -32602, "action must be track or list.");
    }
    case "bot_service_search": {
      const requestedServiceKey = optionalString(args.serviceKey);
      const query = optionalString(args.query);
      const maxResults = optionalLimit(args.limit);
      if (requestedServiceKey === BOT_T3_CODE_SERVICE_KEY) {
        if (input.t3AppBridge === undefined) {
          return rpcResult(id, toolPayload({ tools: [] }));
        }
        const t3Result = yield* Effect.result(
          input.t3AppBridge.searchToolsForBot({ botId: bot, query, limit: maxResults }),
        );
        return Result.isSuccess(t3Result)
          ? rpcResult(id, toolPayload({ tools: t3Result.success }))
          : rpcError(id, -32000, "Tool execution failed.");
      }
      const result = yield* Effect.result(
        input.connections.searchToolsForBot({
          botId: bot,
          query,
          serviceKey: requestedServiceKey,
          limit: maxResults,
        }),
      );
      if (Result.isFailure(result)) {
        return rpcError(id, -32000, "Tool execution failed.");
      }
      const merged = [...result.success];
      if (requestedServiceKey === undefined && input.t3AppBridge !== undefined) {
        const t3Result = yield* Effect.result(
          input.t3AppBridge.searchToolsForBot({ botId: bot, query, limit: maxResults }),
        );
        if (Result.isSuccess(t3Result)) {
          merged.push(...t3Result.success);
        }
      }
      return rpcResult(
        id,
        toolPayload({
          tools: maxResults === undefined ? merged : merged.slice(0, maxResults),
        }),
      );
    }
    case "bot_service_call": {
      const serviceKey = requiredString(args.serviceKey);
      const serviceToolName = requiredString(args.toolName);
      if (serviceKey === null || serviceToolName === null) {
        return rpcError(id, -32602, "serviceKey and toolName are required.");
      }
      if (serviceKey === BOT_T3_CODE_SERVICE_KEY) {
        if (input.t3AppBridge === undefined) {
          return rpcError(id, -32000, "T3 Code app access is unavailable.");
        }
        const t3CallResult = yield* Effect.result(
          input.t3AppBridge.callToolForBot({
            botId: bot,
            toolName: serviceToolName,
            arguments: args.arguments,
          }),
        );
        return Result.isSuccess(t3CallResult)
          ? rpcResult(id, serviceCallPayload(t3CallResult.success))
          : rpcError(id, -32000, "Tool execution failed.");
      }
      if (input.runtime.authorizeServiceCall !== undefined) {
        const authorization = yield* Effect.result(
          input.runtime.authorizeServiceCall({
            botId: bot,
            serviceKey,
            toolName: serviceToolName,
            arguments: args.arguments,
          }),
        );
        if (Result.isFailure(authorization)) {
          return rpcError(id, -32000, "Tool execution failed.");
        }
        if (authorization.success.allowed === false) {
          return rpcResult(
            id,
            approvalRequiredPayload({
              serviceKey,
              toolName: serviceToolName,
              reason: authorization.success.reason,
              decisionId: authorization.success.decisionId,
            }),
          );
        }
      }
      const result = yield* Effect.result(
        input.connections.callToolForBot({
          botId: bot,
          serviceKey,
          toolName: serviceToolName,
          arguments: args.arguments,
        }),
      );
      return Result.isSuccess(result)
        ? rpcResult(id, serviceCallPayload(result.success))
        : rpcError(id, -32000, "Tool execution failed.");
    }
    default:
      return rpcError(id, -32601, "Tool not found.");
  }
});
