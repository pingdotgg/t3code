// @effect-diagnostics nodeBuiltinImport:off anyUnknownInErrorContext:off effectFnOpportunity:off -- per-bot tokens are plain HMAC digests, and the runtime adapter is a boundary over independently owned domain errors.
import * as NodeCrypto from "node:crypto";

import type { BotId } from "@t3tools/contracts";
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
