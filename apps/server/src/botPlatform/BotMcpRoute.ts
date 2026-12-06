// @effect-diagnostics anyUnknownInErrorContext:off anyUnknownInRequirementsContext:off -- the JSON-RPC boundary normalizes runtime failures into protocol responses.
import { BOT_MCP_ENDPOINT_PATH, BOT_MCP_OAUTH_CALLBACK_PATH } from "@t3tools/bot-core/constants";
import {
  handleBotMcpRequest,
  type BotSystemMcpToolCallTelemetry,
} from "@t3tools/bot-core/mcp/system";
import {
  BotPlatformEventBus,
  loadBotMcpMasterSecret,
} from "@t3tools/bot-core/server/BotPlatformShared";
import * as BotRegistryService from "@t3tools/bot-core/registry/BotRegistryService";
import * as BotMcpConnectionsService from "@t3tools/bot-core/mcp/connections";
import * as BotUsageLogService from "@t3tools/bot-core/telemetry/BotUsageLogService";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as ServerConfig from "../config.ts";
import * as BotPlatformServer from "./BotPlatformServer.ts";

const forbidden = HttpServerResponse.jsonUnsafe(
  { error: "bot_mcp_loopback_only" },
  { status: 403, headers: { "cache-control": "no-store" } },
);

const hostnameOf = (host: string): string => {
  const normalized = host.trim().toLowerCase();
  if (normalized.startsWith("[")) {
    const end = normalized.indexOf("]");
    return end === -1 ? normalized : normalized.slice(1, end);
  }
  return normalized.split(":")[0] ?? normalized;
};

const loopbackHost = (host: string | undefined) => {
  if (host === undefined) return false;
  const name = hostnameOf(host);
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
};

/** Proxy headers may carry a list; only the first value is the one the client used. */
const firstHeaderValue = (value: string | undefined): string | undefined => {
  const first = value?.split(",")[0]?.trim().toLowerCase();
  return first === undefined || first.length === 0 ? undefined : first;
};

const hostKey = (host: string): string => {
  const normalized = host.trim().toLowerCase();
  return normalized.endsWith(":443") ? normalized.slice(0, -4) : normalized;
};

const TAILNET_HOST_SUFFIX = ".ts.net";

/**
 * The callback advertised to MCP providers: the configured public origin when it is a valid
 * HTTPS (or loopback) origin, otherwise the loopback listener.
 */
export const resolveBotOAuthRedirectUri = (input: {
  readonly port: number;
  readonly publicOrigin?: string | undefined;
}): string => {
  const origin =
    input.publicOrigin === undefined
      ? null
      : BotMcpConnectionsService.normalizeBotOAuthPublicOrigin(input.publicOrigin);
  return `${origin ?? `http://127.0.0.1:${input.port}`}${BOT_MCP_OAUTH_CALLBACK_PATH}`;
};

const configuredPublicOrigin = (): string | undefined => {
  const value = process.env.T3_BOT_OAUTH_PUBLIC_ORIGIN;
  return value === undefined || value.trim().length === 0 ? undefined : value;
};

/**
 * Rebuilds the URL the provider redirected to. Loopback requests stay loopback; a remote callback
 * is only trusted when a proxy reports HTTPS for a Tailnet or configured public host, so an
 * arbitrary `Host` header can never steer the authorization code elsewhere.
 */
const resolveCallbackUrl = (input: {
  readonly url: string;
  readonly host: string | undefined;
  readonly forwardedProto: string | undefined;
  readonly forwardedHost: string | undefined;
  readonly port: number;
  readonly publicOrigin: string | undefined;
}): string | null => {
  const incomingHost = input.host?.trim().toLowerCase();
  const forwardedHost = firstHeaderValue(input.forwardedHost);
  if (forwardedHost === undefined && loopbackHost(incomingHost)) {
    return `http://127.0.0.1:${input.port}${input.url}`;
  }
  if (firstHeaderValue(input.forwardedProto) !== "https") return null;
  const effectiveHost = forwardedHost ?? incomingHost;
  if (effectiveHost === undefined || effectiveHost.length === 0) return null;
  if (!loopbackHost(incomingHost) && hostKey(incomingHost ?? "") !== hostKey(effectiveHost)) {
    return null;
  }
  const normalizedRemoteOrigin = BotMcpConnectionsService.normalizeBotOAuthPublicOrigin(
    `https://${effectiveHost}`,
  );
  if (normalizedRemoteOrigin === null) return null;
  const parsedRemote = new URL(normalizedRemoteOrigin);
  const publicOrigin =
    input.publicOrigin === undefined
      ? null
      : BotMcpConnectionsService.normalizeBotOAuthPublicOrigin(input.publicOrigin);
  const publicHost = publicOrigin === null ? null : new URL(publicOrigin).host;
  const isTailnetHost =
    parsedRemote.hostname.endsWith(TAILNET_HOST_SUFFIX) &&
    parsedRemote.hostname.length > TAILNET_HOST_SUFFIX.length;
  const trusted =
    isTailnetHost || (publicHost !== null && hostKey(parsedRemote.host) === hostKey(publicHost));
  return trusted ? `${normalizedRemoteOrigin}${input.url}` : null;
};

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined || !loopbackHost(request.headers.host)) {
    return forbidden;
  }
  const body = yield* request.json.pipe(Effect.option);
  if (body._tag === "None") {
    return HttpServerResponse.jsonUnsafe(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  const config = yield* ServerConfig.ServerConfig;
  const registry = yield* BotRegistryService.BotRegistryService;
  const connections = yield* BotMcpConnectionsService.BotMcpConnectionsService;
  const botPlatformOption = yield* Effect.serviceOption(BotPlatformServer.BotPlatformServer);
  if (botPlatformOption._tag !== "Some") {
    return HttpServerResponse.jsonUnsafe(
      { error: "bot_platform_unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  const botPlatform = botPlatformOption.value;
  const masterSecret = yield* loadBotMcpMasterSecret(config.stateDir);
  const bots = yield* registry.listBots().pipe(Effect.orElseSucceed(() => ({ bots: [] })));
  const usageLogOption = yield* Effect.serviceOption(BotUsageLogService.BotUsageLogService);
  const reply = yield* handleBotMcpRequest({
    masterSecret,
    authorization: request.headers.authorization,
    knownBotIds: bots.bots.filter((bot) => bot.deletedAt === null).map((bot) => bot.id),
    body: body.value,
    runtime: botPlatform.botMcpRuntime,
    connections,
    t3AppBridge: botPlatform.t3AppBridge,
    ...(usageLogOption._tag === "Some"
      ? {
          onToolCall: (telemetry: BotSystemMcpToolCallTelemetry) =>
            // Tool names and outcomes only; raw tool arguments never enter usage telemetry.
            usageLogOption.value.recordBestEffort({
              surface: "mcp",
              category: "mcp",
              eventType: "mcp.tool_called",
              botId: telemetry.botId,
              durationMs: telemetry.durationMs,
              outcome: telemetry.outcome,
              payload: {
                toolName: telemetry.toolName,
                ...(telemetry.action === undefined ? {} : { action: telemetry.action }),
                ...(telemetry.serviceKey === undefined ? {} : { serviceKey: telemetry.serviceKey }),
                ...(telemetry.targetToolName === undefined
                  ? {}
                  : { targetToolName: telemetry.targetToolName }),
              },
            }),
        }
      : {}),
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed({
        status: 500,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Tool execution failed." },
        },
      }),
    ),
  );
  if (reply.body === undefined) {
    return HttpServerResponse.empty({ status: reply.status, headers: reply.headers });
  }
  return HttpServerResponse.jsonUnsafe(reply.body, {
    status: reply.status,
    headers: reply.headers,
  });
});

const callbackHtml = (title: string, message: string, status: number) =>
  HttpServerResponse.text(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${message}</p></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'",
      },
    },
  );

const oauthCallbackHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const config = yield* ServerConfig.ServerConfig;
  const callbackUrl = resolveCallbackUrl({
    url: request.url,
    host: request.headers.host,
    forwardedProto: request.headers["x-forwarded-proto"],
    forwardedHost: request.headers["x-forwarded-host"],
    port: config.port,
    publicOrigin: configuredPublicOrigin(),
  });
  if (callbackUrl === null) {
    return forbidden;
  }
  const connections = yield* BotMcpConnectionsService.BotMcpConnectionsService;
  const eventsOption = yield* Effect.serviceOption(BotPlatformEventBus);
  const result = yield* Effect.result(connections.finishSignInByCallbackUrl({ callbackUrl }));
  if (eventsOption._tag === "Some") {
    yield* eventsOption.value.publish({ type: "signInCardChanged" }).pipe(Effect.ignore);
    yield* eventsOption.value.publish({ type: "connectionsChanged" }).pipe(Effect.ignore);
  }
  if (Result.isFailure(result)) {
    return callbackHtml(
      "Sign-in could not be completed",
      "Return to T3 Code to try signing in again.",
      400,
    );
  }
  if (result.success.state !== "connected") {
    return callbackHtml(
      "Sign-in failed",
      "Return to T3 Code to inspect the sign-in card and try again.",
      400,
    );
  }
  return callbackHtml("Signed in", "You can close this tab and return to T3 Code.", 200);
});

const methodNotAllowed = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined || !loopbackHost(request.headers.host)) {
    return forbidden;
  }
  return HttpServerResponse.empty({
    status: 405,
    headers: { allow: "POST", "cache-control": "no-store" },
  });
});

export const layer = Layer.mergeAll(
  HttpRouter.add("POST", BOT_MCP_ENDPOINT_PATH, handler),
  HttpRouter.add("GET", BOT_MCP_ENDPOINT_PATH, methodNotAllowed),
  HttpRouter.add("DELETE", BOT_MCP_ENDPOINT_PATH, methodNotAllowed),
  HttpRouter.add("GET", BOT_MCP_OAUTH_CALLBACK_PATH, oauthCallbackHandler),
);
