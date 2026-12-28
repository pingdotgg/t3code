import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  RelayAccessTokenType,
  RelayMobileClientId,
  type RelayClientEnvironmentRecord,
  RELAY_PRESENCE_PING,
  RELAY_PRESENCE_PONG,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentStatusResponse,
  type RelayManagedEndpoint,
  type RelayPresenceState,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ManagedRelay from "../src/relay/managedRelay.ts";
import { type FakeHost, FakeWebSocket } from "./FakeHost.ts";

const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const readFetchBody = (body: BodyInit | null | undefined): string | null => {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return null;
};

export const TEST_RELAY_URL = "https://relay.example.test";

export interface RecordedDpopProof {
  readonly proof: string;
  readonly method: string;
  readonly url: string;
  readonly accessToken: string | undefined;
}

export interface FakeDpopSigner {
  readonly thumbprint: string;
  readonly proofs: Array<RecordedDpopProof>;
  readonly layer: Layer.Layer<ManagedRelay.ManagedRelayDpopSigner>;
}

export const makeFakeDpopSigner = (thumbprint = "thumbprint-1"): FakeDpopSigner => {
  const proofs: Array<RecordedDpopProof> = [];
  let counter = 0;
  const service = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed(thumbprint),
    createProof: (input) =>
      Effect.sync(() => {
        const proof = `dpop-proof-${++counter}:${input.method}:${new URL(input.url).pathname}`;
        proofs.push({
          proof,
          method: input.method,
          url: input.url,
          accessToken: input.accessToken,
        });
        return proof;
      }),
  });
  return {
    thumbprint,
    proofs,
    layer: Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, service),
  };
};

export interface LinkedRelayEnvironment {
  readonly environmentId: EnvironmentId;
  label: string;
  endpoint: RelayManagedEndpoint;
  linkedAt: string;
  status: "online" | "offline";
  checkedAt: string;
  descriptor: ExecutionEnvironmentDescriptor | undefined;
  /** Optional override returned on `/connect` (e.g. testing mismatched environmentId). */
  connectEnvironmentIdOverride?: EnvironmentId | undefined;
  /** Optional fault returned on `/connect`. */
  connectFault?:
    | null
    | { readonly kind: "tunnel_not_enabled"; readonly traceId?: string }
    | { readonly kind: "unavailable"; readonly status?: number }
    | { readonly kind: "silent" }
    | { readonly kind: "delay"; readonly delay: Duration.Input }
    | { readonly kind: "gate"; readonly gate: Deferred.Deferred<void> };
}

export interface FakeRelay {
  readonly relayUrl: string;
  readonly origin: string;
  readonly environments: Map<EnvironmentId, LinkedRelayEnvironment>;
  readonly bootstrapCredentials: Array<string>;
  readonly connectCalls: Array<{ readonly environmentId: EnvironmentId; readonly count: number }>;
  readonly listCalls: Array<{ readonly atMillis: number }>;
  readonly statusCalls: Array<{ readonly environmentId: EnvironmentId }>;
  /** Link a `FakeHost` into this relay (defaulting to its primary or specified endpoint). */
  linkHost: (
    host: FakeHost,
    options?: {
      readonly httpBaseUrl?: string;
      readonly wsBaseUrl?: string;
      readonly status?: "online" | "offline";
      readonly checkedAt?: string;
      readonly descriptor?: ExecutionEnvironmentDescriptor;
    },
  ) => LinkedRelayEnvironment;
  unlinkHost: (environmentId: EnvironmentId) => void;
  /** Answers `/v1/environments` with a 503. */
  listFails: boolean;
  /** Set a global gate/fault on `/v1/environments` list requests. */
  setListGate: (gate: Deferred.Deferred<void> | null) => void;
  handleFetch: (url: URL, init: RequestInit) => Promise<Response>;
  /** Presence is off until a story sets its state, as at a relay that doesn't have it. */
  readonly presence: {
    /** Every socket a client opened, with what it offered. */
    readonly sockets: Array<{ readonly socket: FakeWebSocket; readonly options: unknown }>;
    /** Stops answering pings and new sockets, like a network path that died without a word. */
    silent: boolean;
    readonly set: (state: RelayPresenceState | null) => void;
    readonly open: (url: string, options: unknown) => FakeWebSocket;
  };
  readonly layerClient: Layer.Layer<
    ManagedRelay.ManagedRelayClient,
    never,
    ManagedRelay.ManagedRelayDpopSigner | import("effect/http/HttpClient").HttpClient
  >;
}

const runAbortable = <A>(
  services: Context.Context<never>,
  scope: Scope.Scope,
  effect: Effect.Effect<A>,
  signal: AbortSignal | undefined,
): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const fiber = Effect.runForkWith(services)(effect.pipe(Effect.forkIn(scope)));
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      Effect.runForkWith(services)(Fiber.interrupt(fiber));
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", handleAbort, { once: true });
    fiber.addObserver((outerExit) => {
      if (outerExit._tag === "Failure") {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", handleAbort);
        reject(new Error("Relay handler fiber failed to start"));
        return;
      }
      outerExit.value.addObserver((exit) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", handleAbort);
        if (exit._tag === "Success") resolve(exit.value);
        else reject(new Error("Relay request interrupted or failed"));
      });
    });
  });

export const makeFakeRelay = Effect.fn("ClientTestkit.makeFakeRelay")(function* (
  relayUrl = TEST_RELAY_URL,
) {
  const services = yield* Effect.context<never>();
  const scope = yield* Effect.scope;
  const origin = new URL(relayUrl).origin;
  const environments = new Map<EnvironmentId, LinkedRelayEnvironment>();
  const connectCalls: Array<{ readonly environmentId: EnvironmentId; readonly count: number }> = [];
  const listCalls: Array<{ readonly atMillis: number }> = [];
  const statusCalls: Array<{ readonly environmentId: EnvironmentId }> = [];
  let tokenSeq = 0;
  const bootstrapCredentials: Array<string> = [];
  let listGate: Deferred.Deferred<void> | null = null;

  const presenceFrames = yield* Queue.unbounded<void>();
  let presenceState: RelayPresenceState | null = null;
  const presence: FakeRelay["presence"] = {
    sockets: [],
    silent: false,
    set: (state) => {
      presenceState = state;
      for (const { socket } of presence.sockets) {
        if (state === null) socket.serverClose(1006);
        else socket.sendJson(state);
      }
    },
    open: (url, options) => {
      const socket = new FakeWebSocket({
        url,
        sentChanges: presenceFrames,
        onClientSend: (from, data) => {
          if (data === RELAY_PRESENCE_PING && !presence.silent) {
            from.serverMessage(RELAY_PRESENCE_PONG);
          }
        },
        onClientClose: () => undefined,
      });
      presence.sockets.push({ socket, options });
      // The client adds its listeners after the constructor returns.
      Effect.runForkWith(services)(
        Effect.sync(() => {
          if (presenceState === null || presence.silent) return socket.failHandshake();
          socket.open();
          socket.sendJson(presenceState);
        }).pipe(Effect.delay(0), Effect.forkIn(scope)),
      );
      return socket;
    },
  };

  const linkHost: FakeRelay["linkHost"] = (host, options) => {
    const httpBaseUrl = options?.httpBaseUrl ?? host.httpBaseUrl;
    const wsBaseUrl =
      options?.wsBaseUrl ??
      `${new URL(httpBaseUrl).protocol === "https:" ? "wss:" : "ws:"}//${new URL(httpBaseUrl).host}`;
    const record: LinkedRelayEnvironment = {
      environmentId: host.environmentId,
      label: host.descriptor.label,
      endpoint: {
        httpBaseUrl,
        wsBaseUrl,
        providerKind: "cloudflare_tunnel",
      },
      linkedAt: "2026-06-06T00:00:00.000Z",
      status: options?.status ?? "online",
      checkedAt: options?.checkedAt ?? "2026-06-06T00:00:00.000Z",
      descriptor: options?.descriptor ?? host.descriptor,
    };
    environments.set(host.environmentId, record);
    return record;
  };

  const handleEffect = (url: URL, init: RequestInit): Effect.Effect<Response> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      if (url.pathname === "/v1/client/dpop-token") {
        let requestedScope = "environment:connect";
        const bodyText = readFetchBody(init.body);
        if (bodyText !== null) {
          const trimmed = bodyText.trim();
          if (trimmed.startsWith("{")) {
            const parsed = decodeUnknownJson(trimmed) as { readonly scope?: string };
            if (typeof parsed.scope === "string" && parsed.scope.length > 0) {
              requestedScope = parsed.scope;
            }
          } else {
            const formScope = new URLSearchParams(trimmed).get("scope");
            if (formScope !== null && formScope.length > 0) {
              requestedScope = formScope;
            }
          }
        }
        return Response.json({
          access_token: `relay-dpop-access-${++tokenSeq}`,
          issued_token_type: RelayAccessTokenType,
          token_type: "DPoP",
          expires_in: 3_600,
          scope: requestedScope,
        });
      }

      if (url.pathname === "/v1/environments") {
        listCalls.push({ atMillis: now });
        if (relay.listFails) return new Response("unavailable", { status: 503 });
        if (listGate !== null) {
          yield* Deferred.await(listGate);
        }
        const records: Array<RelayClientEnvironmentRecord> = Array.from(environments.values()).map(
          (env) => ({
            environmentId: env.environmentId,
            label: env.label,
            endpoint: env.endpoint,
            linkedAt: env.linkedAt,
          }),
        );
        return Response.json({ environments: records });
      }

      const statusMatch = /^\/v1\/environments\/([^/]+)\/status$/u.exec(url.pathname);
      if (statusMatch?.[1] !== undefined) {
        const environmentId = EnvironmentId.make(decodeURIComponent(statusMatch[1]));
        statusCalls.push({ environmentId });
        const env = environments.get(environmentId);
        if (env === undefined) {
          return Response.json(
            {
              _tag: "RelayEnvironmentConnectNotAuthorizedError",
              code: "environment_connect_not_authorized",
              reason: "environment_link_not_found",
              traceId: "trace-relay-status-not-linked",
            },
            { status: 403 },
          );
        }
        const payload: RelayEnvironmentStatusResponse = {
          environmentId: env.environmentId,
          endpoint: env.endpoint,
          status: env.status,
          checkedAt: env.checkedAt,
          ...(env.descriptor === undefined ? {} : { descriptor: env.descriptor }),
        };
        return Response.json(payload);
      }

      const connectMatch = /^\/v1\/environments\/([^/]+)\/connect$/u.exec(url.pathname);
      if (connectMatch?.[1] !== undefined) {
        const environmentId = EnvironmentId.make(decodeURIComponent(connectMatch[1]));
        connectCalls.push({ environmentId, count: connectCalls.length + 1 });
        const env = environments.get(environmentId);
        if (env === undefined) {
          return Response.json(
            {
              _tag: "RelayEnvironmentConnectNotAuthorizedError",
              code: "environment_connect_not_authorized",
              reason: "environment_link_not_found",
              traceId: "trace-relay-not-linked",
            },
            { status: 403 },
          );
        }
        const fault = env.connectFault;
        if (fault !== undefined && fault !== null) {
          if (fault.kind === "silent") {
            return yield* Effect.never;
          }
          if (fault.kind === "delay") {
            yield* Effect.sleep(fault.delay);
          } else if (fault.kind === "gate") {
            yield* Deferred.await(fault.gate);
          } else if (fault.kind === "tunnel_not_enabled") {
            return Response.json(
              {
                _tag: "RelayEnvironmentConnectNotAuthorizedError",
                code: "environment_connect_not_authorized",
                reason: "endpoint_provider_not_managed",
                traceId: fault.traceId ?? "trace-tunnel-not-enabled",
              },
              { status: 403 },
            );
          } else if (fault.kind === "unavailable") {
            return Response.json(
              {
                _tag: "RelayEnvironmentEndpointUnavailableError",
                code: "environment_endpoint_unavailable",
                traceId: "trace-relay-unavailable",
              },
              { status: fault.status ?? 503 },
            );
          }
        }
        const response: RelayEnvironmentConnectResponse = {
          environmentId: env.connectEnvironmentIdOverride ?? env.environmentId,
          endpoint: env.endpoint,
          credential: `relay-bootstrap-${bootstrapCredentials.length + 1}`,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 300_000)),
        };
        bootstrapCredentials.push(response.credential);
        return Response.json(response);
      }

      return new Response(`Unhandled FakeRelay path: ${url.pathname}`, { status: 404 });
    });

  const handleFetch = (url: URL, init: RequestInit): Promise<Response> =>
    runAbortable(services, scope, handleEffect(url, init), init.signal ?? undefined);

  const relay: FakeRelay = {
    relayUrl,
    origin,
    environments,
    connectCalls,
    bootstrapCredentials,
    listCalls,
    statusCalls,
    linkHost,
    unlinkHost: (environmentId) => {
      environments.delete(environmentId);
    },
    setListGate: (gate) => {
      listGate = gate;
    },
    handleFetch,
    listFails: false,
    presence,
    layerClient: ManagedRelay.layer({
      relayUrl,
      clientId: RelayMobileClientId,
    }),
  };

  return relay;
});
