import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import {
  CONTROL_REPLY_HEADER,
  CONTROL_REPLY_PATH,
  ControlReply,
  type Frame,
  FrameKind,
  RequestHead,
  SERVE_TUNNEL_PATH,
  ServeTunnelRequest,
  tunnelOrigin,
} from "@t3tools/spacetime-tunnel/protocol";
import * as Spacetime from "@t3tools/spacetime-tunnel/spacetime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";

import { RELAY_URL_SECRET } from "../cloud/config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { layerLoopbackWebSocket } from "./SpacetimeTunnelHost.ts";
import { serveTunnelFrames } from "./tunnelBridge.ts";

/**
 * T3 Connect's connector for the experimental `spacetime_tunnel` provider, in place of cloudflared.
 * It listens on the host's control database for the relay's requests: health checks and credential
 * mints go on to this server, and a serve request starts serving one client's tunnel database.
 */
export class SpacetimeConnector extends Context.Service<
  SpacetimeConnector,
  {
    /** Starts, replaces or (with `null`) stops the connector. True while one runs. */
    readonly apply: (config: RelayManagedEndpointRuntimeConfig | null) => Effect.Effect<boolean>;
    /** Where this server listens; the connector waits for it before serving anything. */
    readonly setLocalOrigin: (origin: string) => Effect.Effect<void>;
  }
>()("t3/spacetime/SpacetimeConnector") {}

export class SpacetimeConnectorRelayUrlMissingError extends Schema.TaggedError<SpacetimeConnectorRelayUrlMissingError>()(
  "SpacetimeConnectorRelayUrlMissingError",
  {},
) {
  override get message(): string {
    return "This server has no relay URL, so it cannot answer the relay.";
  }
}

// Only these reach the server from the control channel: the relay's signed health and mint calls,
// and the webhook requests it forwards (with their headers, which carry signatures).
const FORWARDED_PATHS = new Set(["/api/t3-connect/health", "/api/t3-connect/mint-credential"]);
const WEBHOOK_PATH = /^\/api\/hooks\/[^/?#]+\/[^/?#]+(?:\?|$)/;
const WEBHOOK_METHODS = new Set(["GET", "POST", "PUT", "PATCH"]);
const UNFORWARDED_HEADERS = new Set([CONTROL_REPLY_HEADER, "host", "content-length"]);
const SERVE_READY_TIMEOUT = Duration.seconds(8);
const LISTEN_TIMEOUT = Duration.seconds(8);

const reconnectBackoff = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const textDecoder = new TextDecoder();
const decodeRequestHead = Schema.decodeEffect(RequestHead);
const decodeServeTunnel = Schema.decodeEffect(ServeTunnelRequest);
const encodeControlReply = Schema.encodeEffect(ControlReply);

const runControlChannel = Effect.fn("SpacetimeConnector.runControlChannel")(function* (input: {
  readonly server: string;
  readonly database: string;
  readonly token: string;
  readonly localOrigin: string;
  readonly relayUrl: string;
  /** The server's own client, as the rest of T3 Connect uses to reach the relay. */
  readonly relayHttp: HttpClient.HttpClient;
  readonly listening: Deferred.Deferred<void>;
}) {
  const httpClient = yield* HttpClient.HttpClient;
  const tunnels = yield* FiberMap.make<string>();
  const controlHost = new URL(tunnelOrigin(input.database)).host;

  /** Serves one tunnel database until it goes away; `ready` completes once it listens. */
  const serveTunnel = Effect.fn("SpacetimeConnector.serveTunnel")(
    function* (database: string, ready: Deferred.Deferred<void>) {
      const connection = yield* Spacetime.connect({
        server: input.server,
        database,
        token: input.token,
      });
      yield* Deferred.succeed(ready, undefined);
      return yield* Effect.raceFirst(
        serveTunnelFrames({
          frames: connection.frames,
          send: connection.send,
          localOrigin: input.localOrigin,
          virtualHost: new URL(tunnelOrigin(database)).host,
        }),
        connection.disconnected,
      );
    },
    Effect.scoped,
    // A deleted tunnel database never comes back; the relay asks again for a new one.
    Effect.retry({ schedule: reconnectBackoff, times: 5 }),
    (effect, database) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("Stopped serving a Spacetime tunnel", { database, cause }),
        ),
        Effect.ignore,
      ),
  );

  const answer = Effect.fn("SpacetimeConnector.answer")(function* (
    head: typeof RequestHead.Type,
    body: Uint8Array,
  ) {
    const { path, headers } = head;
    if (path === SERVE_TUNNEL_PATH) {
      const { database } = yield* decodeServeTunnel(textDecoder.decode(body));
      // A FiberMap forgets a fiber once it ends, so a listed one still serves.
      if (yield* FiberMap.has(tunnels, database)) return { status: 200, body: "" };
      const ready = yield* Deferred.make<void>();
      yield* FiberMap.run(tunnels, database, serveTunnel(database, ready));
      const listening = yield* Deferred.await(ready).pipe(
        Effect.timeoutOption(SERVE_READY_TIMEOUT),
      );
      return { status: listening._tag === "Some" ? 200 : 502, body: "" };
    }
    const webhook = WEBHOOK_PATH.test(path) && WEBHOOK_METHODS.has(head.method);
    if (!webhook && !FORWARDED_PATHS.has(path)) return { status: 404, body: "" };
    const forwarded: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (webhook ? !UNFORWARDED_HEADERS.has(name.toLowerCase()) : name === "content-type") {
        forwarded[name] = value;
      }
    }
    forwarded.host = controlHost;
    forwarded["x-forwarded-proto"] = "https";
    const request = HttpClientRequest.make(webhook ? (head.method as "GET") : "POST")(
      `${input.localOrigin}${path}`,
    ).pipe(HttpClientRequest.setHeaders(forwarded));
    const contentType = headers["content-type"];
    const response = yield* httpClient.execute(
      HttpMethod.hasBody(request.method)
        ? HttpClientRequest.bodyUint8Array(request, body, contentType ?? "application/json")
        : request,
    );
    const responseType = response.headers["content-type"];
    return {
      status: response.status,
      body: yield* response.text,
      ...(responseType ? { contentType: responseType } : {}),
    };
  });

  const handle = Effect.fn("SpacetimeConnector.handle")(function* (frame: Frame) {
    if (frame.kind !== FrameKind.requestHead) return;
    const head = yield* decodeRequestHead(frame.meta);
    const replyId = head.headers[CONTROL_REPLY_HEADER];
    if (!replyId) return;
    const reply = yield* answer(head, frame.data).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A relay request failed", { path: head.path, cause }).pipe(
          Effect.as({ status: 502, body: "" }),
        ),
      ),
    );
    yield* input.relayHttp.execute(
      HttpClientRequest.post(
        `${input.relayUrl}${CONTROL_REPLY_PATH}/${encodeURIComponent(replyId)}`,
      ).pipe(HttpClientRequest.bodyText(yield* encodeControlReply(reply), "application/json")),
    );
  });

  const connection = yield* Spacetime.connect({
    server: input.server,
    database: input.database,
    token: input.token,
  });
  yield* Effect.logInfo("Spacetime connector is listening for the relay", {
    database: input.database,
  });
  yield* Deferred.succeed(input.listening, undefined);
  return yield* Effect.raceFirst(
    connection.frames.pipe(
      Stream.runForEach((frame) =>
        handle(frame).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not answer a relay request", { cause }),
          ),
          Effect.forkScoped,
        ),
      ),
    ),
    connection.disconnected,
  );
});

export const layer = Layer.effect(
  SpacetimeConnector,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const relayHttp = yield* HttpClient.HttpClient;
    const scope = yield* Effect.scope;
    const localOrigin = yield* Deferred.make<string>();
    const active = yield* Ref.make<{ key: string; fiber: Fiber.Fiber<unknown, unknown> } | null>(
      null,
    );
    const services = Layer.merge(NodeHttpClient.layerNodeHttp, layerLoopbackWebSocket);

    const run = Effect.fn("SpacetimeConnector.run")(
      function* (config: {
        readonly server: string;
        readonly database: string;
        readonly token: string;
        readonly listening: Deferred.Deferred<void>;
      }) {
        const origin = yield* Deferred.await(localOrigin);
        const relayUrl = yield* secrets
          .get(RELAY_URL_SECRET)
          .pipe(
            Effect.map((bytes) => (bytes._tag === "Some" ? textDecoder.decode(bytes.value) : "")),
          );
        if (relayUrl === "") return yield* new SpacetimeConnectorRelayUrlMissingError({});
        return yield* runControlChannel({
          ...config,
          localOrigin: origin,
          relayUrl,
          relayHttp,
        }).pipe(Effect.scoped);
      },
      Effect.tapCause((cause) =>
        Effect.logWarning("Spacetime connector stopped; retrying", { cause }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- the control channel must come back after any drop; the capped backoff runs until the connector is stopped or replaced
      Effect.retry(reconnectBackoff),
      Effect.provide(services),
    );

    const stop = Ref.getAndSet(active, null).pipe(
      Effect.flatMap((current) => (current ? Fiber.interrupt(current.fiber) : Effect.void)),
    );

    return SpacetimeConnector.of({
      apply: Effect.fn("SpacetimeConnector.apply")(function* (config) {
        if (config === null || config.providerKind !== "spacetime_tunnel" || !config.spacetime) {
          yield* stop;
          return false;
        }
        const target = { ...config.spacetime, token: config.connectorToken };
        const key = `${target.server}|${target.database}|${target.token}`;
        const current = yield* Ref.get(active);
        if (current?.key === key && current.fiber.pollUnsafe() === undefined) return true;
        yield* stop;
        const listening = yield* Deferred.make<void>();
        const fiber = yield* run({ ...target, listening }).pipe(Effect.forkIn(scope));
        yield* Ref.set(active, { key, fiber });
        // Event rows reach only current subscribers, so the relay's first request (sent right
        // after linking) is lost unless this already listens. Before startup, nothing can call.
        if (yield* Deferred.isDone(localOrigin)) {
          yield* Deferred.await(listening).pipe(Effect.timeoutOption(LISTEN_TIMEOUT));
        }
        return true;
      }),
      setLocalOrigin: Effect.fn("SpacetimeConnector.setLocalOrigin")(function* (origin) {
        yield* Deferred.succeed(localOrigin, origin);
      }),
    });
  }),
);
