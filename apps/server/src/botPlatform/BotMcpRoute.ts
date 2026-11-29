// @effect-diagnostics anyUnknownInErrorContext:off anyUnknownInRequirementsContext:off -- the JSON-RPC boundary normalizes runtime failures into protocol responses.
import { BOT_MCP_ENDPOINT_PATH, BOT_MCP_OAUTH_CALLBACK_PATH } from "@t3tools/bot-core/constants";
import { handleBotMcpRequest } from "@t3tools/bot-core/mcp/system";
import {
  BotPlatformEventBus,
  loadBotMcpMasterSecret,
} from "@t3tools/bot-core/server/BotPlatformShared";
import * as BotRegistryService from "@t3tools/bot-core/registry/BotRegistryService";
import * as BotMcpConnectionsService from "@t3tools/bot-core/mcp/connections";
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

const loopbackHost = (host: string | undefined) => {
  if (host === undefined) return false;
  const normalized = host.trim().toLowerCase();
  const name = normalized.startsWith("[")
    ? normalized.slice(1, normalized.indexOf("]"))
    : normalized.split(":")[0];
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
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
  const reply = yield* handleBotMcpRequest({
    masterSecret,
    authorization: request.headers.authorization,
    knownBotIds: bots.bots.filter((bot) => bot.deletedAt === null).map((bot) => bot.id),
    body: body.value,
    runtime: botPlatform.botMcpRuntime,
    connections,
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
  if (!loopbackHost(request.headers.host)) {
    return forbidden;
  }
  const config = yield* ServerConfig.ServerConfig;
  const connections = yield* BotMcpConnectionsService.BotMcpConnectionsService;
  const eventsOption = yield* Effect.serviceOption(BotPlatformEventBus);
  const callbackUrl = `http://127.0.0.1:${config.port}${request.url}`;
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
