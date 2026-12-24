import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AgentBridgeHub from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as Tool from "effect/ai/Tool";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { AgentBridgeToolkit } from "../mcp/toolkits/agentBridge/tools.ts";

export const taskUri = "t4://muse/pilot";
const instanceId = ProviderInstanceId.make("museBot");
const { t3_bridge_inbox: inbox, t3_bridge_reply: reply } = AgentBridgeToolkit.tools;
const decodeInbox = Schema.decodeUnknownOption(inbox.parametersSchema, {
  onExcessProperty: "error",
});
const decodeReply = Schema.decodeUnknownOption(reply.parametersSchema, {
  onExcessProperty: "error",
});
const denied = () => new McpError(ErrorCode.InvalidParams, "Outside the Muse pilot grant");
const result = (value: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

export function matchesPilotRoute(
  headers: Readonly<Record<string, string | undefined>>,
  localHost: string | undefined,
  httpsHost: string | undefined,
) {
  if (localHost !== undefined && headers.host === localHost) {
    return headers["x-forwarded-proto"] === undefined && headers["x-forwarded-host"] === undefined;
  }
  return (
    httpsHost !== undefined &&
    // Funnel rewrites Host for a Unix socket, keeping the public authority in X-Forwarded-Host.
    headers.host === (localHost === undefined ? "localhost" : httpsHost) &&
    headers["x-forwarded-host"] === httpsHost &&
    headers["x-forwarded-proto"] === "https"
  );
}

/** Mounted only on the disposable pilot's loopback listener or private Funnel socket. */
export const listen = Effect.fn("MusePilot.listen")(function* (target: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly funnelUrl?: URL | undefined;
  readonly wake?: { readonly id: string; readonly expectedAnswer: string } | undefined;
}) {
  const hub = yield* AgentBridgeHub.AgentBridgeHub;
  const address = (yield* HttpServer.HttpServer).address;
  if (target.funnelUrl) {
    if (address._tag !== "UnixPathAddress" || target.funnelUrl.protocol !== "https:") {
      return yield* Effect.die(new Error("Funnel requires a private Unix socket and HTTPS."));
    }
  } else if (
    address._tag !== "InetAddressV4" ||
    new URL(HttpServer.formatAddress(address)).hostname !== "127.0.0.1"
  ) {
    return yield* Effect.die(
      new Error("The Muse pilot requires an isolated IPv4 loopback listener."),
    );
  }
  const url = target.funnelUrl ?? new URL("/mcp", HttpServer.formatAddress(address));
  const localHost = target.funnelUrl ? undefined : url.host;
  const random = yield* SecureRandom.SecureRandom;
  const token = Redacted.make(Hex.encode(yield* random.randomBytes(32)));
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  let state: "waiting" | "ready" | "collected" | "closed" = "waiting";
  let delivery: AgentBridgeHub.AgentBridgeDelivery | undefined;
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  let readyAt = 0;
  let pickupMs: number | undefined;
  let toolsListed = false;
  let subscribed = false;
  const requests = {
    rejectedRoute: 0,
    browserOrigin: 0,
    missingAuth: 0,
    invalidAuth: 0,
    authenticated: 0,
  };
  let streaming = false;
  let notified = false;
  let sessionsInitialized = 0;
  const armed = yield* Deferred.make<void>();
  const ready = yield* Deferred.make<void>();
  const isReady = () => state === "ready";
  let wakeSent = false;
  const openSession = Effect.fn("MusePilot.openSession")(function* () {
    const session = yield* random.uuidV4();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => session,
      enableJsonResponse: true,
    });
    const server = new Server(
      { name: "t4-muse-pilot", version: "0.1.0" },
      {
        capabilities: { tools: {}, resources: { subscribe: true } },
      },
    );
    server.oninitialized = () => {
      sessionsInitialized++;
    };
    const notify = async () => {
      if (!subscribed || !streaming || notified || state !== "ready") return;
      notified = true;
      await server.sendResourceUpdated({ uri: taskUri });
    };
    const checkUri = (uri: string) => {
      if (uri !== taskUri) throw denied();
    };
    server.setRequestHandler(ListResourcesRequestSchema, () => ({
      resources: [{ uri: taskUri, name: "Muse pilot", mimeType: "text/plain" }],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
      checkUri(params.uri);
      return { contents: [{ uri: taskUri, text: state }] };
    });
    server.setRequestHandler(SubscribeRequestSchema, async ({ params }) => {
      checkUri(params.uri);
      subscribed = true;
      await notify();
      return {};
    });
    server.setRequestHandler(UnsubscribeRequestSchema, ({ params }) => {
      checkUri(params.uri);
      subscribed = false;
      return {};
    });
    server.setRequestHandler(ListToolsRequestSchema, () => {
      toolsListed = true;
      return {
        tools: [inbox, reply].map((tool) => ({
          name: tool.name,
          description: Tool.getDescription(tool),
          inputSchema: advertisedJsonSchema(tool),
        })),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = params.arguments;
      if (params.task || args?.agent !== instanceId) throw denied();
      if (params.name === inbox.name) {
        if (decodeInbox(args)._tag === "None") throw denied();
        if (!delivery || state !== "ready") return result({ tasks: [] });
        const taken = await run(hub.takeInbox(instanceId, delivery));
        const message = taken[0]?.messages[0];
        if (!message) return result({ tasks: [] });
        pickupMs = now() - readyAt;
        state = "collected";
        return result({
          tasks: [
            {
              threadId: target.threadId,
              threadTitle: null,
              projectId: null,
              project: null,
              brain: [],
              redelivered: false,
              messages: [
                {
                  text: message.text,
                  createdAt: DateTime.formatIso(message.createdAt),
                  attachments: [],
                },
              ],
            },
          ],
        });
      }
      const parsed = decodeReply(args);
      if (
        params.name !== reply.name ||
        !delivery ||
        state !== "collected" ||
        parsed._tag === "None" ||
        parsed.value.threadId !== target.threadId ||
        parsed.value.done !== true ||
        (target.wake && parsed.value.text !== target.wake.expectedAnswer) ||
        !parsed.value.text.trim() ||
        parsed.value.text.length > 4096
      )
        throw denied();
      // Consume the grant before awaiting the hub. An uncertain response never authorizes a retry.
      state = "closed";
      const outcome = await run(
        hub
          .reply({
            instanceId,
            threadId: target.threadId,
            inReplyTo: delivery,
            text: parsed.value.text,
            done: true,
          })
          .pipe(Effect.option),
      );
      if (outcome._tag === "None") throw denied();
      return result(outcome.value);
    });
    yield* Effect.acquireRelease(
      Effect.promise(() => server.connect(transport)),
      () => Effect.promise(() => server.close()),
    );
    return { session, transport, notify };
  });
  // A connector can launch a fresh MCP client for each tool. Both share the same one-shot grant.
  const pickup = yield* openSession();
  const replySession = yield* openSession();
  let httpsHost = target.funnelUrl?.host;
  const challenge = `Bearer realm="muse-pilot-${yield* random.uuidV4()}"`;
  const allowHttps = (host: string) =>
    Effect.sync(() => {
      httpsHost = host;
      return challenge;
    });
  const handle = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const headers = request.headers;
    // The tunnel's anonymous route check runs before the task opens.
    const count = (key: keyof typeof requests) => {
      if (state !== "waiting") requests[key]++;
    };
    if (!matchesPilotRoute(headers, localHost, httpsHost)) {
      count("rejectedRoute");
      return HttpServerResponse.empty({ status: 403 });
    }
    if (
      headers.origin !== undefined ||
      request.headers.authorization !== `Bearer ${Redacted.value(token)}`
    ) {
      count(
        headers.origin !== undefined
          ? "browserOrigin"
          : headers.authorization
            ? "invalidAuth"
            : "missingAuth",
      );
      return HttpServerResponse.empty({
        status: 401,
        headers: { "www-authenticate": challenge, "cache-control": "no-store" },
      });
    }
    count("authenticated");
    const web = yield* HttpServerRequest.toWeb(request);
    const id = headers["mcp-session-id"];
    const client =
      id === replySession.session || (id === undefined && state === "collected")
        ? replySession
        : pickup;
    const response = yield* Effect.promise(() => client.transport.handleRequest(web));
    if (request.method === "GET" && response.ok) {
      streaming = true;
      yield* Effect.promise(client.notify);
    }
    return HttpServerResponse.fromWeb(response).pipe(
      HttpServerResponse.setHeader("cache-control", "no-store"),
    );
  }).pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(64 * 1024)),
    Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 })),
  );
  const mcp = HttpRouter.add("*", "/mcp", handle);
  // One pending browser request, no reconnects. The signal carries no task, key or executable text.
  const wake = HttpRouter.add(
    "GET",
    "/ready",
    Effect.gen(function* () {
      const { headers } = yield* HttpServerRequest.HttpServerRequest;
      if (
        !target.wake ||
        headers.origin !== "https://muse.ai" ||
        headers.authorization !== undefined ||
        headers.cookie !== undefined ||
        !matchesPilotRoute(headers, localHost, httpsHost)
      ) {
        return HttpServerResponse.empty({ status: 403 });
      }
      if (state !== "waiting" || !(yield* Deferred.succeed(armed, undefined))) {
        return HttpServerResponse.empty({ status: 409 });
      }
      yield* Deferred.await(ready);
      if (!isReady()) return HttpServerResponse.empty({ status: 410 });
      wakeSent = true;
      return HttpServerResponse.text(target.wake.id, {
        headers: {
          "access-control-allow-origin": "https://muse.ai",
          "cache-control": "no-store",
        },
      });
    }),
  );
  yield* HttpRouter.serve(target.wake ? Layer.merge(mcp, wake) : mcp, {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.build);

  const bridge = AgentBridgeHub.AgentBridgeHub.of({
    ...hub,
    open: Effect.fn("MusePilot.open")(function* (turn) {
      yield* hub.open(turn);
      if (
        state === "waiting" &&
        turn.instanceId === instanceId &&
        turn.threadId === target.threadId &&
        turn.message.messageId === target.messageId &&
        turn.message.attachmentNames.length === 0
      ) {
        delivery = { ...target, providerTurnId: turn.providerTurnId };
        readyAt = now();
        state = "ready";
        if (target.wake) yield* Deferred.succeed(ready, undefined);
        yield* Effect.promise(pickup.notify);
      }
    }),
  });
  const metrics = Effect.sync(() => ({
    requests: { ...requests },
    initialized: sessionsInitialized > 0,
    sessionsInitialized,
    toolsListed,
    subscribed,
    streamOpened: streaming,
    taskState: state,
    notificationAttempted: notified,
    wakeSent,
    pickupMs,
    elapsedMs: state === "waiting" ? undefined : now() - readyAt,
  }));
  return { url, token, bridge, metrics, allowHttps, challenge, armed: Deferred.await(armed) };
});
