// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ServerSettings from "../serverSettings.ts";
import { McpAppPages, type McpAppPagesResolvedServer } from "./McpAppPages.ts";

const MCP_APP_EVENTS_WEBHOOK_PATH = "/api/mcp-apps/events";
const MCP_EVENTS_PROTOCOL_VERSION = "2026-07-28";
const WEBHOOK_MAX_AGE_SECONDS = 300;
const RENEW_LEAD_MS = 60_000;
const MIN_RENEW_DELAY_MS = 10_000;
const DEFAULT_RENEW_DELAY_MS = 15 * 60_000;
const TUNNEL_POLL_DELAY_MS = 15_000;
const UNSUBSCRIBE_TIMEOUT = "5 seconds";
const SUBSCRIBE_TIMEOUT = "15 seconds";
const MAX_SEEN_TOOL_IDS = 512;

export interface MatchedMcpToolCall {
  readonly matched: true;
  readonly app?: string;
}

/**
 * Matches a provider tool name like `mcp__executor__linear.create_issue` against the
 * configured `mcpAppPages.server` name (allowing `-` → `_` normalization by providers).
 */
export function matchMcpAppPageToolCall(
  serverName: string,
  toolName: string,
): MatchedMcpToolCall | { readonly matched: false } {
  const normalizedServer = serverName.trim();
  if (normalizedServer.length === 0) return { matched: false };
  const prefixes = new Set([
    `mcp__${normalizedServer}__`,
    `mcp__${normalizedServer.replaceAll("-", "_")}__`,
  ]);
  for (const prefix of prefixes) {
    if (!toolName.startsWith(prefix)) continue;
    const inner = toolName.slice(prefix.length);
    if (inner.length === 0) return { matched: false };
    const dot = inner.indexOf(".");
    if (dot > 0) {
      return { matched: true, app: inner.slice(0, dot) };
    }
    return { matched: true };
  }
  return { matched: false };
}

function generateWebhookSecret(): string {
  return `whsec_${NodeCrypto.randomBytes(32).toString("base64")}`;
}

export function signStandardWebhook(input: {
  readonly secret: string;
  readonly webhookId: string;
  readonly webhookTimestamp: string;
  readonly rawBody: string;
}): string {
  const key = Buffer.from(input.secret.replace(/^whsec_/, ""), "base64");
  const signedContent = `${input.webhookId}.${input.webhookTimestamp}.${input.rawBody}`;
  const digest = NodeCrypto.createHmac("sha256", key).update(signedContent).digest("base64");
  return `v1,${digest}`;
}

function verifyStandardWebhook(input: {
  readonly secret: string;
  readonly webhookId: string | undefined;
  readonly webhookTimestamp: string | undefined;
  readonly webhookSignature: string | undefined;
  readonly rawBody: string;
  readonly nowSeconds: number;
}): boolean {
  const { secret, webhookId, webhookTimestamp, webhookSignature, rawBody, nowSeconds } = input;
  if (!webhookId || !webhookTimestamp || !webhookSignature) return false;
  if (!/^\d+$/.test(webhookTimestamp)) return false;
  const timestampSeconds = Number(webhookTimestamp);
  if (!Number.isFinite(timestampSeconds)) return false;
  if (Math.abs(nowSeconds - timestampSeconds) > WEBHOOK_MAX_AGE_SECONDS) return false;

  const expected = signStandardWebhook({ secret, webhookId, webhookTimestamp, rawBody });
  const expectedSig = expected.slice(3);
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  for (const part of webhookSignature.split(/\s+/)) {
    if (!part.startsWith("v1,")) continue;
    const candidateBuf = Buffer.from(part.slice(3), "utf8");
    if (
      candidateBuf.length === expectedBuf.length &&
      NodeCrypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return true;
    }
  }
  return false;
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function extractAppFromEventPayload(payload: unknown): string | undefined {
  if (!Predicate.isObject(payload)) return undefined;
  const readString = (obj: unknown, key: string): string | undefined => {
    if (!Predicate.isObject(obj)) return undefined;
    const value = obj[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  return (
    readString(payload, "app") ??
    readString(payload.data, "app") ??
    readString(payload.payload, "app") ??
    readString(payload.event, "app")
  );
}

function isMatchingJsonRpcReply(value: unknown, id: number): boolean {
  if (!Predicate.isObject(value)) return false;
  if (!("result" in value) && !("error" in value)) return false;
  return value.id === id || value.id === null || value.id === undefined;
}

function parseJsonRpcResponse(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const direct = decodeUnknownJson(trimmed);
  if (Option.isSome(direct)) return direct.value;
  // Streamable HTTP MCP servers may wrap the JSON-RPC response in an SSE `data:` frame.
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const parsed = decodeUnknownJson(line.slice(5).trim());
    if (Option.isSome(parsed)) return parsed.value;
  }
  return undefined;
}

const readJsonRpcSseBody = Effect.fn("McpAppEvents.readJsonRpcSseBody")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  id: number,
) {
  let dataLines: Array<string> = [];
  let matched: unknown = undefined;
  let found = false;

  const tryFlush = () => {
    if (dataLines.length === 0) return false;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    const parsed = decodeUnknownJson(payload);
    if (Option.isSome(parsed) && isMatchingJsonRpcReply(parsed.value, id)) {
      matched = parsed.value;
      found = true;
      return true;
    }
    return false;
  };

  yield* stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.takeUntil((line) => {
      if (line === "") {
        return tryFlush();
      }
      if (line.startsWith("data:")) {
        const chunk = line.slice(5).trimStart();
        const direct = decodeUnknownJson(chunk);
        if (Option.isSome(direct) && isMatchingJsonRpcReply(direct.value, id)) {
          matched = direct.value;
          found = true;
          return true;
        }
        dataLines.push(chunk);
      }
      return false;
    }),
    Stream.runDrain,
  );

  if (!found) {
    tryFlush();
  }
  return matched;
});

function isUnsupportedSubscribeResponse(status: number, body: unknown): boolean {
  if (status === 400 || status === 404 || status === 405 || status === 501) return true;
  if (Predicate.isObject(body) && Predicate.isObject(body.error)) {
    const code = body.error.code;
    const message = typeof body.error.message === "string" ? body.error.message.toLowerCase() : "";
    if (
      code === -32601 ||
      message.includes("method not found") ||
      message.includes("not supported")
    ) {
      return true;
    }
  }
  return false;
}

interface ActiveSubscription {
  readonly server: McpAppPagesResolvedServer;
  readonly webhookUrl: string;
  readonly secret: string;
  readonly subscriptionId: string;
  readonly refreshBeforeMs: number | undefined;
}

export interface McpAppEventsOptions {
  /** Override public HTTPS base URL (e.g. `https://env.example.test`) for tests or direct deploys. */
  readonly resolvePublicBaseUrl?: Effect.Effect<string | null>;
}

export class McpAppEvents extends Context.Service<
  McpAppEvents,
  {
    /** Process an incoming Standard Webhooks delivery on `POST /api/mcp-apps/events`. */
    readonly handleWebhook: (input: {
      readonly rawBody: string;
      readonly webhookId: string | undefined;
      readonly webhookTimestamp: string | undefined;
      readonly webhookSignature: string | undefined;
    }) => Effect.Effect<{ readonly status: number; readonly body: unknown }>;
    /** Trigger an immediate reconciliation of the Layer 2 subscription (primarily for tests). */
    readonly syncSubscription: Effect.Effect<void>;
  }
>()("t3/mcpApps/McpAppEvents") {}

export const makeMcpAppEvents = Effect.fn("McpAppEvents.make")(function* (
  options: McpAppEventsOptions = {},
) {
  const serviceScope = yield* Scope.Scope;
  const pages = yield* McpAppPages;
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const endpointRuntime = yield* Effect.serviceOption(
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  );
  const publicUrlOverride = yield* Config.String("T3CODE_PUBLIC_URL").pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
  );

  const resolvePublicBaseUrl: Effect.Effect<string | null> =
    options.resolvePublicBaseUrl ??
    Effect.gen(function* () {
      const override = publicUrlOverride.trim().replace(/\/+$/, "");
      if (override.startsWith("https://")) return override;
      if (Option.isNone(endpointRuntime)) return null;
      const connector = yield* endpointRuntime.value.inspectConnector.pipe(
        Effect.orElseSucceed(() => null),
      );
      const hostname = connector?.hostname?.trim();
      return hostname && hostname.length > 0 ? `https://${hostname}` : null;
    });

  // Layer 1: Watch completed agent MCP tool calls targeting `mcpAppPages.server`.
  if (Option.isSome(eventSink)) {
    const seenToolIds = new Set<string>();
    const trackToolId = (id: string) => {
      if (seenToolIds.has(id)) return false;
      seenToolIds.add(id);
      if (seenToolIds.size > MAX_SEEN_TOOL_IDS) {
        const oldest = seenToolIds.values().next().value;
        if (oldest !== undefined) seenToolIds.delete(oldest);
      }
      return true;
    };
    const startSequence = yield* eventSink.value
      .latestSequence()
      .pipe(Effect.orElseSucceed(() => 0));
    yield* eventSink.value
      .stream({ afterSequence: startSequence, eventType: "turn-item.updated" })
      .pipe(
        Stream.runForEach((stored) => {
          const event = stored.event;
          if (
            event.type !== "turn-item.updated" ||
            event.payload.type !== "dynamic_tool" ||
            event.payload.completedAt === null ||
            event.payload.toolName === null
          ) {
            return Effect.void;
          }
          const toolId = event.payload.id;
          const toolName = event.payload.toolName;
          return settings.getSettings.pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.flatMap((current) => {
              const serverName = current?.mcpAppPages.server ?? "";
              if (serverName === "") return Effect.void;
              const match = matchMcpAppPageToolCall(serverName, toolName);
              if (!match.matched || !trackToolId(toolId)) return Effect.void;
              return pages.notifyChanged(match.app);
            }),
          );
        }),
        Effect.catchCause((cause) =>
          Effect.logDebug("McpAppEvents Layer 1 listener stopped.", { cause }),
        ),
        Effect.forkScoped,
      );
  }

  // Layer 2: Executor MCP `events/subscribe` + Standard Webhooks callback.
  const syncLock = yield* Semaphore.make(1);
  const unsupportedFingerprints = new Set<string>();
  let active: ActiveSubscription | undefined;
  let pendingSecret: string | undefined;
  let renewFiber: Fiber.Fiber<void, never> | undefined;
  let nextRpcId = 1;

  const cancelRenewal = Effect.suspend(() => {
    const fiber = renewFiber;
    renewFiber = undefined;
    return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
  });

  const postJsonRpc = Effect.fn("McpAppEvents.postJsonRpc")(function* (
    server: McpAppPagesResolvedServer,
    method: string,
    params: Record<string, unknown>,
    timeout: Duration.Input,
  ) {
    const id = nextRpcId++;
    const request = HttpClientRequest.post(server.url).pipe(
      HttpClientRequest.setHeaders({
        ...server.headers,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_EVENTS_PROTOCOL_VERSION,
      }),
      HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", id, method, params }),
    );
    return yield* Effect.gen(function* () {
      const response = yield* http.execute(request);
      const contentType = response.headers["content-type"]?.toLowerCase() ?? "";
      const body = contentType.includes("text/event-stream")
        ? yield* readJsonRpcSseBody(response.stream, id)
        : parseJsonRpcResponse(yield* response.text);
      return { status: response.status, body };
    }).pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(timeout),
    );
  });

  const unsubscribeCurrent = Effect.fn("McpAppEvents.unsubscribeCurrent")(function* () {
    yield* cancelRenewal;
    const current = active;
    active = undefined;
    pendingSecret = undefined;
    if (current === undefined) return;
    yield* postJsonRpc(
      current.server,
      "events/unsubscribe",
      { subscriptionId: current.subscriptionId },
      UNSUBSCRIBE_TIMEOUT,
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Ignoring error while unsubscribing MCP app events.", { cause }),
      ),
    );
  });

  const scheduleNextSync = Effect.fn("McpAppEvents.scheduleNextSync")(function* (delayMs: number) {
    yield* cancelRenewal;
    renewFiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          renewFiber = undefined;
        }),
      ),
      Effect.andThen(syncSubscription),
      Effect.ignoreCause,
      Effect.forkIn(serviceScope),
    );
  });

  const syncSubscription: Effect.Effect<void> = syncLock.withPermits(1)(
    Effect.gen(function* () {
      const subscriberCount = yield* pages.activeSubscriberCount;
      if (subscriberCount <= 0) {
        yield* unsubscribeCurrent();
        return;
      }

      const server = yield* pages.resolveActiveServer;
      if (server === undefined) {
        yield* unsubscribeCurrent();
        return;
      }

      if (unsupportedFingerprints.has(server.fingerprint)) {
        if (active !== undefined) yield* unsubscribeCurrent();
        return;
      }

      const publicBaseUrl = yield* resolvePublicBaseUrl;
      if (publicBaseUrl === null || !publicBaseUrl.startsWith("https://")) {
        if (active !== undefined) yield* unsubscribeCurrent();
        // Tunnel hostname may not be ready yet; re-check while clients remain connected.
        yield* scheduleNextSync(TUNNEL_POLL_DELAY_MS);
        return;
      }

      const webhookUrl = `${publicBaseUrl}${MCP_APP_EVENTS_WEBHOOK_PATH}`;
      const nowMs = yield* Clock.currentTimeMillis;
      const needsRenew =
        active === undefined ||
        active.server.fingerprint !== server.fingerprint ||
        active.webhookUrl !== webhookUrl ||
        (active.refreshBeforeMs !== undefined && nowMs >= active.refreshBeforeMs - RENEW_LEAD_MS);

      if (!needsRenew) return;

      if (active !== undefined) {
        yield* unsubscribeCurrent();
      }

      const secret = generateWebhookSecret();
      pendingSecret = secret;

      const subscribed = yield* postJsonRpc(
        server,
        "events/subscribe",
        {
          name: "executor.app_event",
          arguments: {},
          delivery: { mode: "webhook", url: webhookUrl, secret },
        },
        SUBSCRIBE_TIMEOUT,
      ).pipe(
        Effect.map((response) => ({ _tag: "ok" as const, response })),
        Effect.catch((cause) => Effect.succeed({ _tag: "error" as const, cause })),
      );

      if (subscribed._tag === "error") {
        pendingSecret = undefined;
        yield* Effect.logDebug("MCP app events/subscribe failed; will retry later.", {
          server: server.name,
          cause: subscribed.cause,
        });
        yield* scheduleNextSync(TUNNEL_POLL_DELAY_MS);
        return;
      }

      const { status, body } = subscribed.response;
      if (isUnsupportedSubscribeResponse(status, body)) {
        pendingSecret = undefined;
        unsupportedFingerprints.add(server.fingerprint);
        yield* Effect.logDebug("MCP app server does not support events/subscribe; skipping.", {
          server: server.name,
          status,
        });
        return;
      }

      const result =
        Predicate.isObject(body) && Predicate.isObject(body.result) ? body.result : undefined;
      const subscriptionId =
        result !== undefined &&
        typeof result.subscriptionId === "string" &&
        result.subscriptionId.length > 0
          ? result.subscriptionId
          : undefined;
      if (status < 200 || status >= 300 || subscriptionId === undefined) {
        pendingSecret = undefined;
        yield* Effect.logDebug("MCP app events/subscribe returned unexpected response.", {
          server: server.name,
          status,
        });
        yield* scheduleNextSync(TUNNEL_POLL_DELAY_MS);
        return;
      }

      const refreshBeforeRaw =
        typeof result?.refreshBefore === "string"
          ? Date.parse(result.refreshBefore)
          : typeof result?.refreshBefore === "number"
            ? result.refreshBefore
            : Number.NaN;
      const refreshBeforeMs = Number.isFinite(refreshBeforeRaw) ? refreshBeforeRaw : undefined;

      active = { server, webhookUrl, secret, subscriptionId, refreshBeforeMs };
      pendingSecret = undefined;

      const delayMs =
        refreshBeforeMs !== undefined
          ? Math.max(MIN_RENEW_DELAY_MS, refreshBeforeMs - nowMs - RENEW_LEAD_MS)
          : DEFAULT_RENEW_DELAY_MS;
      yield* scheduleNextSync(delayMs);
    }),
  );

  // Reconcile when client subscriber count or server settings change.
  yield* pages.activeSubscriberChanges.pipe(
    Stream.runForEach(() => syncSubscription),
    Effect.ignoreCause,
    Effect.forkScoped,
  );
  yield* Stream.unwrap(settings.subscribeChanges).pipe(
    Stream.runForEach(() => syncSubscription),
    Effect.ignoreCause,
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() => unsubscribeCurrent());

  const handleWebhook: McpAppEvents["Service"]["handleWebhook"] = Effect.fn(
    "McpAppEvents.handleWebhook",
  )(function* (input) {
    const secrets = [active?.secret, pendingSecret].filter(
      (candidate): candidate is string => candidate !== undefined,
    );
    if (secrets.length === 0) {
      return { status: 401, body: { error: "No active event subscription" } };
    }
    const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const valid = secrets.some((secret) =>
      verifyStandardWebhook({
        secret,
        webhookId: input.webhookId,
        webhookTimestamp: input.webhookTimestamp,
        webhookSignature: input.webhookSignature,
        rawBody: input.rawBody,
        nowSeconds,
      }),
    );
    if (!valid) {
      return { status: 401, body: { error: "Invalid webhook signature" } };
    }

    const parsed = decodeUnknownJson(input.rawBody);
    if (Option.isNone(parsed) || !Predicate.isObject(parsed.value)) {
      return { status: 400, body: { error: "Invalid JSON payload" } };
    }
    const body = parsed.value;
    if (body.type === "verification" && typeof body.challenge === "string") {
      return { status: 200, body: { challenge: body.challenge } };
    }

    const app = extractAppFromEventPayload(body);
    yield* pages.notifyChanged(app);
    return { status: 200, body: { ok: true } };
  });

  return McpAppEvents.of({ handleWebhook, syncSubscription });
});

export const layer = Layer.effect(McpAppEvents, makeMcpAppEvents());

export const routeLayer = Layer.unwrap(
  Effect.map(McpAppEvents, (events) =>
    HttpRouter.add(
      "POST",
      MCP_APP_EVENTS_WEBHOOK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const rawBody = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
        const result = yield* events.handleWebhook({
          rawBody,
          webhookId: request.headers["webhook-id"],
          webhookTimestamp: request.headers["webhook-timestamp"],
          webhookSignature: request.headers["webhook-signature"],
        });
        return yield* HttpServerResponse.json(result.body, { status: result.status });
      }).pipe(Effect.orDie),
    ),
  ),
);
