import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  RelayAccessTokenType,
  RelayMobileClientId,
  type RelayClientEnvironmentRecord,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentStatusResponse,
  RelayHostRequest,
  RelayHostRequestConflictError,
  RelayHostRequestNotFoundError,
  RelayListHostRequestsResponse,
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
const encodeHostRequestList = Schema.encodeSync(RelayListHostRequestsResponse);
const encodeHostRequest = Schema.encodeSync(RelayHostRequest);
const encodeNotFound = Schema.encodeSync(RelayHostRequestNotFoundError);
const encodeConflict = Schema.encodeSync(RelayHostRequestConflictError);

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
  /** `/status` answers only once this completes; the machine stays "checking" until then. */
  statusHeld?: Effect.Effect<void> | undefined;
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

/** What a signed-in client asked the relay to do with a machine's request to join. */
export type HostRequestDecision =
  | {
      readonly decision: "approve";
      readonly requestId: string;
      readonly hostKeyThumbprint: string;
      readonly authorization: string | null;
    }
  | {
      readonly decision: "reject";
      readonly requestId: string;
      readonly authorization: string | null;
    };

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
  /**
   * The account's machines asking to join, by request id. The listing returns the pending and
   * approved ones; approving or rejecting moves a request to that state, as the relay does.
   */
  readonly hostRequests: Map<string, RelayHostRequest>;
  readonly hostRequestDecisions: Array<HostRequestDecision>;
  /** The environments a client asked the relay to unlink, in order. */
  readonly unlinkCalls: Array<EnvironmentId>;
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
  const hostRequests = new Map<string, RelayHostRequest>();
  const hostRequestDecisions: Array<HostRequestDecision> = [];
  const unlinkCalls: Array<EnvironmentId> = [];
  let tokenSeq = 0;
  const bootstrapCredentials: Array<string> = [];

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
        return Response.json({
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
        if (env.statusHeld !== undefined) yield* env.statusHeld;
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
        };
        bootstrapCredentials.push(response.credential);
        return Response.json(response);
      }

      const unlinkMatch = /^\/v1\/client\/environment-links\/([^/]+)$/u.exec(url.pathname);
      if (unlinkMatch?.[1] !== undefined && init.method === "DELETE") {
        const environmentId = EnvironmentId.make(decodeURIComponent(unlinkMatch[1]));
        unlinkCalls.push(environmentId);
        // As the relay: with `linkedAt`, only that link goes; one made since then stays.
        const linkedAt = url.searchParams.get("linkedAt");
        const current = environments.get(environmentId);
        if (linkedAt !== null && current?.linkedAt !== linkedAt) {
          return Response.json({ ok: false });
        }
        environments.delete(environmentId);
        return Response.json({ ok: true });
      }

      if (url.pathname === "/v1/client/host-requests") {
        const requests = Array.from(hostRequests.values()).filter(
          (request) => request.status === "pending" || request.status === "approved",
        );
        return Response.json(encodeHostRequestList({ requests }));
      }

      const decisionMatch = /^\/v1\/client\/host-requests\/([^/]+)\/(approve|reject)$/u.exec(
        url.pathname,
      );
      if (decisionMatch?.[1] !== undefined && init.method === "POST") {
        const requestId = decodeURIComponent(decisionMatch[1]);
        const authorization = new Headers(init.headers).get("authorization");
        const request = hostRequests.get(requestId);
        if (request === undefined) {
          return Response.json(
            encodeNotFound(
              new RelayHostRequestNotFoundError({
                code: "host_request_not_found",
                traceId: "trace-host-request-not-found",
              }),
            ),
            { status: 404 },
          );
        }
        if (request.status !== "pending") {
          return Response.json(
            encodeConflict(
              new RelayHostRequestConflictError({
                code: "host_request_conflict",
                status: request.status,
                traceId: "trace-host-request-conflict",
              }),
            ),
            { status: 409 },
          );
        }
        const decidedAt = DateTime.formatIso(DateTime.makeUnsafe(now));
        if (decisionMatch[2] === "approve") {
          const body = decodeUnknownJson(readFetchBody(init.body) ?? "{}") as {
            readonly hostKeyThumbprint?: string;
          };
          hostRequestDecisions.push({
            decision: "approve",
            requestId,
            hostKeyThumbprint: body.hostKeyThumbprint ?? "",
            authorization,
          });
          // The relay approves only the key the approver was shown.
          if (body.hostKeyThumbprint !== request.hostKeyThumbprint) {
            return Response.json(
              encodeNotFound(
                new RelayHostRequestNotFoundError({
                  code: "host_request_not_found",
                  traceId: "trace-host-request-key-mismatch",
                }),
              ),
              { status: 404 },
            );
          }
          const approved: RelayHostRequest = { ...request, status: "approved", decidedAt };
          hostRequests.set(requestId, approved);
          return Response.json(encodeHostRequest(approved));
        }
        hostRequestDecisions.push({ decision: "reject", requestId, authorization });
        const rejected: RelayHostRequest = { ...request, status: "rejected", decidedAt };
        hostRequests.set(requestId, rejected);
        return Response.json(encodeHostRequest(rejected));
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
    hostRequests,
    hostRequestDecisions,
    unlinkCalls,
    linkHost,
    unlinkHost: (environmentId) => {
      environments.delete(environmentId);
    },
    listFails: false,
    handleFetch,
    layerClient: ManagedRelay.layer({
      relayUrl,
      clientId: RelayMobileClientId,
    }),
  };

  return relay;
});
