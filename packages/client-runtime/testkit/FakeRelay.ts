import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  RelayAccessTokenType,
  RelayMobileClientId,
  type RelayClientEnvironmentRecord,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentStatusResponse,
  type RelayManagedEndpoint,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ManagedRelay from "../src/relay/managedRelay.ts";
import type { FakeHost } from "./FakeHost.ts";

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
  /** How long the proof for a socket takes to sign. Other proofs are ready at once. */
  socketProofDelay: Duration.Input;
  readonly layer: Layer.Layer<ManagedRelay.ManagedRelayDpopSigner>;
}

export const makeFakeDpopSigner = (thumbprint = "thumbprint-1"): FakeDpopSigner => {
  const proofs: Array<RecordedDpopProof> = [];
  let counter = 0;
  const service = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed(thumbprint),
    createProof: Effect.fnUntraced(function* (input) {
      const { pathname } = new URL(input.url);
      if (pathname === "/ws") yield* Effect.sleep(signer.socketProofDelay);
      const proof = `dpop-proof-${++counter}:${input.method}:${pathname}`;
      proofs.push({
        proof,
        method: input.method,
        url: input.url,
        accessToken: input.accessToken,
      });
      return proof;
    }),
  });
  const signer: FakeDpopSigner = {
    thumbprint,
    proofs,
    socketProofDelay: 0,
    layer: Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, service),
  };
  return signer;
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
    | { readonly kind: "network_error" }
    | { readonly kind: "silent" }
    | { readonly kind: "delay"; readonly delay: Duration.Input }
    | { readonly kind: "gate"; readonly gate: Deferred.Deferred<void> };
}

export interface FakeRelay {
  readonly relayUrl: string;
  readonly origin: string;
  readonly environments: Map<EnvironmentId, LinkedRelayEnvironment>;
  /** How long `/v1/client/dpop-token` takes. */
  tokenExchangeDelay: Duration.Input;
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
  /** Answers list requests with a server error while true. */
  listFails: boolean;
  /** Answers `/v1/environments/connect` and gives device credentials. Older relays do neither. */
  batches: boolean;
  readonly batchCalls: Array<{
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
    readonly accessToken: string;
  }>;
  /** Read when a client starts. Zero sends at once, as most stories hold the clock still. */
  connectBatchWindow: Duration.Input;
  /** Clerk still knows the sign-in of the device credentials given out. */
  signInLive: boolean;
  /** Forgets access tokens saved by the client, as their age would. Device credentials stay. */
  expireAccessTokens: () => void;
  /** Hosts answer each connect with their descriptor, as current ones do. */
  sendsDescriptors: boolean;
  handleFetch: (url: URL, init: RequestInit) => Promise<Response>;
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
  let deviceSeq = 0;
  const bootstrapCredentials: Array<string> = [];
  // Outlives a restarted client, as the Keychain does.
  let savedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [];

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
        yield* Effect.sleep(relay.tokenExchangeDelay);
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
        const signInToken = new URLSearchParams(bodyText ?? "").get("sign_in_token");
        return Response.json({
          ...(relay.batches && signInToken !== null
            ? {
                device_credential: {
                  credential: `relay-device-${++deviceSeq}`,
                  sign_in_id: signInToken.replace(/^live-/u, ""),
                  expires_in: 30 * 86_400,
                },
              }
            : {}),
          access_token: `relay-dpop-access-${++tokenSeq}`,
          issued_token_type: RelayAccessTokenType,
          token_type: "DPoP",
          expires_in: 1_800,
          scope: requestedScope,
        });
      }

      if (url.pathname === "/v1/environments") {
        listCalls.push({ atMillis: now });
        if (relay.listFails) return new Response("Unavailable", { status: 503 });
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

      if (relay.batches && url.pathname === "/v1/environments/connect") {
        const accessToken = (new Headers(init.headers).get("authorization") ?? "").slice(5);
        const { environmentIds } = decodeUnknownJson(readFetchBody(init.body) ?? "{}") as {
          readonly environmentIds: ReadonlyArray<EnvironmentId>;
        };
        relay.batchCalls.push({ environmentIds, accessToken });
        if (accessToken.startsWith("relay-device-") && !relay.signInLive) {
          return Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-signed-out",
            },
            { status: 401 },
          );
        }
        const results = yield* Effect.forEach(
          environmentIds,
          (environmentId) =>
            handleEffect(
              new URL(`/v1/environments/${encodeURIComponent(environmentId)}/connect`, relayUrl),
              {},
            ).pipe(
              Effect.flatMap((response) =>
                Effect.promise(async () => ({ ok: response.ok, body: await response.json() })),
              ),
              Effect.map(({ ok, body }) =>
                ok
                  ? { environmentId, status: "connected", connection: body }
                  : { environmentId, status: "failed", error: body },
              ),
              // A hung host has no result of its own while others answer.
              environments.get(environmentId)?.connectFault?.kind === "silent" &&
                environmentIds.length > 1
                ? () => Effect.succeed({ environmentId, status: "unanswered" })
                : (answer) => answer,
            ),
          { concurrency: "unbounded" },
        );
        return Response.json({ results });
      }

      const connectMatch = /^\/v1\/environments\/([^/]+)\/connect$/u.exec(url.pathname);
      if (connectMatch?.[1] !== undefined) {
        const environmentId = EnvironmentId.make(decodeURIComponent(connectMatch[1]));
        connectCalls.push({ environmentId, count: connectCalls.length + 1 });
        const env = environments.get(environmentId);
        const notLinked = () =>
          Response.json(
            {
              _tag: "RelayEnvironmentConnectNotAuthorizedError",
              code: "environment_connect_not_authorized",
              reason: "environment_link_not_found",
              traceId: "trace-relay-not-linked",
            },
            { status: 403 },
          );
        if (env === undefined) return notLinked();
        const fault = env.connectFault;
        if (fault !== undefined && fault !== null) {
          if (fault.kind === "silent") {
            return yield* Effect.never;
          }
          if (fault.kind === "network_error") {
            return yield* Effect.die(new TypeError("Failed to fetch"));
          }
          if (fault.kind === "delay") {
            yield* Effect.sleep(fault.delay);
            if (!environments.has(environmentId)) return notLinked();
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
          ...(relay.sendsDescriptors && env.descriptor !== undefined
            ? { descriptor: { ...env.descriptor } }
            : {}),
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
    tokenExchangeDelay: 0,
    connectCalls,
    bootstrapCredentials,
    listCalls,
    statusCalls,
    linkHost,
    unlinkHost: (environmentId) => {
      environments.delete(environmentId);
    },
    listFails: false,
    batches: false,
    batchCalls: [],
    signInLive: true,
    sendsDescriptors: false,
    expireAccessTokens: () => {
      savedTokens = savedTokens.filter((token) => token.device !== undefined);
    },
    handleFetch,
    connectBatchWindow: 0,
    layerClient: Layer.suspend(() =>
      ManagedRelay.layer({
        relayUrl,
        clientId: RelayMobileClientId,
        connectBatchWindow: relay.connectBatchWindow,
        accessTokenStore: {
          load: Effect.sync(() => savedTokens),
          save: (entries) =>
            Effect.sync(() => {
              savedTokens = entries;
            }),
          clear: Effect.sync(() => {
            savedTokens = [];
          }),
        },
      }),
    ),
  };

  return relay;
});
