import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { type RelayEnvironmentConnectResponse } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "./service.ts";
import * as TokenStore from "./tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCredential,
  DpopConnectionCredential,
} from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import { BearerConnectionTarget } from "../connection/model.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import * as ConnectionResolver from "../connection/resolver.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
  providerKind: "cloudflare_tunnel" as const,
};
const DESCRIPTOR = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  platform: {
    os: "linux",
    arch: "x64",
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};
const BOOTSTRAP: RelayEnvironmentConnectResponse = {
  environmentId: ENVIRONMENT_ID,
  endpoint: ENDPOINT,
  credential: "relay-bootstrap",
  expiresAt: "2026-06-06T01:00:00.000Z",
};

type RecordedResponse = Response | ((init: RequestInit) => Response | Promise<Response>);

function recordedFetch(responses: ReadonlyArray<RecordedResponse>, descriptor?: object) {
  const calls: Array<readonly [RequestInfo | URL, RequestInit]> = [];
  let responseIndex = 0;
  const fetchFn = ((input, init) => {
    calls.push([input, init ?? {}]);
    if (descriptor !== undefined && String(input).endsWith("/.well-known/t3/environment")) {
      return Promise.resolve(Response.json(descriptor));
    }
    const response = responses[responseIndex++];
    return response === undefined
      ? Promise.reject(new Error(`Unexpected fetch call to ${String(input)}`))
      : Promise.resolve(typeof response === "function" ? response(init ?? {}) : response);
  }) satisfies typeof fetch;
  return { calls, fetchFn };
}

const websocketTicket = (ticket: string) =>
  Response.json({
    ticket,
    expiresAt: "2026-06-06T01:00:00.000Z",
  });

const accessToken = (token: string, scope = AuthStandardClientScopes.join(" ")) =>
  Response.json({
    access_token: token,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "DPoP",
    expires_in: 3_600,
    scope,
  });

const authInvalid = () =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-auth-invalid",
    },
    { status: 401 },
  );

const persistedToken = (
  input: {
    readonly environmentId?: EnvironmentId;
    readonly accessToken?: string;
    readonly expiresAtEpochMs?: number;
    readonly dpopThumbprint?: string;
  } = {},
) =>
  new TokenStore.RemoteDpopAccessToken({
    environmentId: input.environmentId ?? ENVIRONMENT_ID,
    accountId: "account-1",
    label: DESCRIPTOR.label,
    endpoint: ENDPOINT,
    accessToken: input.accessToken ?? "cached-access-token",
    expiresAtEpochMs: input.expiresAtEpochMs ?? Number.MAX_SAFE_INTEGER,
    dpopThumbprint: input.dpopThumbprint ?? "thumbprint-1",
  });

const makeHarness = Effect.fn("TestRemoteAuthorization.makeHarness")(function* (input: {
  readonly initialToken?: TokenStore.RemoteDpopAccessToken;
  readonly responses: ReadonlyArray<RecordedResponse>;
  /** Answers every descriptor read, so one that runs beside a ticket does not shift `responses`. */
  readonly descriptor?: object;
  readonly bootstrap?: RelayEnvironmentConnectResponse;
  readonly beforeBootstrap?: Effect.Effect<void, ManagedRelay.ManagedRelayClientError>;
  readonly beforePut?: Effect.Effect<void>;
  readonly clerkToken?: ClientCapabilities.CloudSession["Service"]["clerkToken"];
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  readonly directWebSocketHeaders?: boolean;
}) {
  const tokens = yield* Ref.make(
    new Map(
      input.initialToken === undefined
        ? []
        : [[input.initialToken.environmentId, input.initialToken]],
    ),
  );
  const bootstrapCalls = yield* Ref.make(0);
  const relayInputs = yield* Ref.make<
    ReadonlyArray<Parameters<ManagedRelay.ManagedRelayClient["Service"]["connectEnvironment"]>[0]>
  >([]);
  const session = yield* Ref.make<Option.Option<ClientCapabilities.CloudSessionIdentity>>(
    Option.some({ accountId: "account-1" }),
  );
  const thumbprint = yield* Ref.make("thumbprint-1");
  const thumbprintReads = yield* Ref.make(0);
  const tokenReads = yield* Queue.unbounded<EnvironmentId>();
  const proofInputs = yield* Ref.make<
    ReadonlyArray<{
      readonly method: string;
      readonly url: string;
      readonly accessToken?: string;
    }>
  >([]);
  const fetch = recordedFetch(input.responses, input.descriptor);

  const tokenStore = TokenStore.RemoteDpopAccessTokenStore.of({
    get: (environmentId) =>
      Ref.get(tokens).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(environmentId))),
        Effect.tap(() => Queue.offer(tokenReads, environmentId)),
      ),
    put: (token) =>
      (input.beforePut ?? Effect.void).pipe(
        Effect.andThen(
          Ref.update(tokens, (current) => {
            const next = new Map(current);
            next.set(token.environmentId, token);
            return next;
          }),
        ),
      ),
    remove: (environmentId) =>
      Ref.update(tokens, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }),
  });
  const signer = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Ref.update(thumbprintReads, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(thumbprint)),
    ),
    createProof: (proofInput) =>
      Ref.update(proofInputs, (current) => [...current, proofInput]).pipe(
        Effect.as(`proof:${proofInput.url}`),
      ),
  });
  const unexpected = () => Effect.die("Unexpected relay request");
  const relay = ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: unexpected,
    listDevices: unexpected,
    createEnvironmentLinkChallenge: unexpected,
    linkEnvironment: unexpected,
    unlinkEnvironment: unexpected,
    getT3ChatLink: unexpected,
    createT3ChatLinkRequest: unexpected,
    unlinkT3Chat: unexpected,
    getEnvironmentStatus: unexpected,
    connectEnvironment: (request) =>
      Effect.gen(function* () {
        yield* Ref.update(bootstrapCalls, (count) => count + 1);
        yield* Ref.update(relayInputs, (current) => [...current, request]);
        yield* input.beforeBootstrap ?? Effect.void;
        return input.bootstrap ?? BOOTSTRAP;
      }),
    registerDevice: unexpected,
    unregisterDevice: unexpected,
    registerLiveActivity: unexpected,
    getAgentActivitySnapshot: unexpected,
    resetTokenCache: Effect.void,
  });
  const authLayer =
    input.directWebSocketHeaders === true
      ? RemoteEnvironmentAuthorization.layerWithOptions({ directWebSocketHeaders: true })
      : RemoteEnvironmentAuthorization.layer;
  const layer = authLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        RpcHttp.layerRemoteHttpClient(fetch.fetchFn),
        Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Ref.get(session),
          clerkToken: input.clerkToken ?? Effect.succeed("clerk-session"),
        }),
        Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
          deviceId: Effect.succeedSome("device-1"),
        }),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
        ConnectionCredentialStore.layerMemory(input.credentials),
        Layer.succeed(
          ClientCapabilities.ClientPresentation,
          ClientCapabilities.ClientPresentation.of({
            metadata: {
              label: "T3 Code Test",
              deviceType: "mobile",
              os: "test",
            },
          }),
        ),
      ),
    ),
  );
  return {
    layer,
    tokens,
    bootstrapCalls,
    proofInputs,
    fetch,
    relayInputs,
    session,
    thumbprint,
    thumbprintReads,
    tokenReads,
  };
});

const requestsTo = (harness: Effect.Success<ReturnType<typeof makeHarness>>, path: string) =>
  harness.fetch.calls.filter(([url]) => String(url).endsWith(path)).length;

const directBearerResolver = Effect.fn("TestRemoteAuthorization.directBearerResolver")(function* (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  endpoint: { readonly httpBaseUrl: string; readonly wsBaseUrl: string } = ENDPOINT,
) {
  const target = new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: DESCRIPTOR.label,
    connectionId: "direct-1",
  });
  const entry = {
    target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: target.connectionId,
        environmentId: ENVIRONMENT_ID,
        label: target.label,
        httpBaseUrl: endpoint.httpBaseUrl,
        wsBaseUrl: endpoint.wsBaseUrl,
      }),
    ),
    enabled: true,
  };
  const unused = () => Effect.die("unused");
  const layer = ConnectionResolver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, {
          get: unused,
          put: unused,
          remove: unused,
        }),
        Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, {
          get: () => Effect.succeedSome(new BearerConnectionCredential({ token: "bearer-token" })),
          put: unused,
          remove: unused,
        }),
        Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
          bearerToken: Effect.succeedNone,
        }),
        Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {
          provision: unused,
          prepare: unused,
          disconnect: unused,
        }),
      ),
    ),
  );
  const resolver = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(layer));
  return { resolver, entry };
});

const prepareDirectBearer = Effect.fn("TestRemoteAuthorization.prepareDirectBearer")(function* (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  times: number,
) {
  const { resolver, entry } = yield* directBearerResolver(harness);
  return yield* Effect.forEach(Array.from({ length: times }), () =>
    resolver.prepare(entry).pipe(Effect.result),
  );
});

describe("RemoteEnvironmentAuthorization", () => {
  it.effect.each([
    { label: "mints a WebSocket ticket by default", directWebSocketHeaders: false },
    {
      label:
        "verifies HTTP descriptor before sending Bearer upgrade headers on HTTPS when directWebSocketHeaders is enabled",
      directWebSocketHeaders: true,
    },
  ])("prepares a cold direct bearer connection ($label)", ({ directWebSocketHeaders }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: directWebSocketHeaders
          ? [
              Response.json({
                ...DESCRIPTOR,
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              }),
            ]
          : [
              Response.json({
                ...DESCRIPTOR,
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              }),
              websocketTicket("cold-ticket"),
            ],
        ...(directWebSocketHeaders ? { directWebSocketHeaders: true } : {}),
      });

      const { resolver, entry } = yield* directBearerResolver(harness);
      const prepared = yield* resolver.prepareConnect!(entry).pipe(Effect.result);

      expect(prepared).toMatchObject({
        _tag: "Success",
        success: directWebSocketHeaders
          ? {
              prepared: {
                socketUrl: expect.stringContaining(`${ENDPOINT.wsBaseUrl}/ws?`),
                socketHeaders: { authorization: "Bearer bearer-token" },
              },
              skipDescriptor: false,
            }
          : {
              prepared: { socketUrl: expect.stringContaining("wsTicket=cold-ticket") },
              skipDescriptor: false,
            },
      });
      if (directWebSocketHeaders && prepared._tag === "Success") {
        expect(prepared.success.prepared.socketUrl).not.toContain("wsTicket=");
      }
      expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(
        directWebSocketHeaders
          ? ["/.well-known/t3/environment"]
          : ["/.well-known/t3/environment", "/api/auth/websocket-ticket/rpc"],
      );
    }),
  );

  it.effect("renews an expired direct DPoP token with the host and keeps the renewal", () =>
    Effect.gen(function* () {
      const renewal = (init: RequestInit) => {
        const fields = new URLSearchParams(
          init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body),
        );
        expect(fields.get("subject_token")).toBe("expired-direct-token");
        expect(fields.get("subject_token_type")).toBe(
          "urn:ietf:params:oauth:token-type:access_token",
        );
        return accessToken("renewed-direct-token");
      };
      const harness = yield* makeHarness({
        responses: [renewal, websocketTicket("direct-ticket")],
        descriptor: DESCRIPTOR,
        credentials: [
          [
            "direct-1",
            new DpopConnectionCredential({
              accessToken: "expired-direct-token",
              expiresAtEpochMs: 0,
            }),
          ],
        ],
      });

      const [authorized, stored] = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
        const authorized = yield* remote.authorizeDirectDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
          connectionId: "direct-1",
          httpBaseUrl: ENDPOINT.httpBaseUrl,
          wsBaseUrl: ENDPOINT.wsBaseUrl,
        });
        return [authorized, yield* credentials.get("direct-1")] as const;
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=direct-ticket");
      expect(authorized.httpAuthorization).toMatchObject({
        _tag: "Dpop",
        accessToken: "renewed-direct-token",
        directConnection: { connectionId: "direct-1", httpBaseUrl: ENDPOINT.httpBaseUrl },
      });
      expect(Option.getOrThrow(stored)).toMatchObject({
        _tag: "DpopConnectionCredential",
        accessToken: "renewed-direct-token",
      });
      expect((yield* Ref.get(harness.proofInputs)).map((proof) => proof.url)).toEqual([
        `${ENDPOINT.httpBaseUrl}/oauth/token`,
        `${ENDPOINT.httpBaseUrl}/api/auth/websocket-ticket/rpc`,
        `${ENDPOINT.httpBaseUrl}/ws`,
      ]);
    }),
  );

  it.effect(
    "pre-warms the local DPoP key while verifying a plain-HTTP direct descriptor without sending credentials on mismatch",
    () =>
      Effect.gen(function* () {
        const descriptorStarted = Promise.withResolvers<void>();
        const releaseDescriptor = Promise.withResolvers<Response>();
        const plainHttp = "http://192.168.1.50:3773";
        const plainWs = "ws://192.168.1.50:3773";
        const harness = yield* makeHarness({
          directWebSocketHeaders: true,
          responses: [
            () => {
              descriptorStarted.resolve();
              return releaseDescriptor.promise;
            },
          ],
          credentials: [
            [
              "direct-lan",
              new DpopConnectionCredential({
                accessToken: "lan-token",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              }),
            ],
          ],
        });

        const exit = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const fiber = yield* remote
            .authorizeDirectDpop({
              expectedEnvironmentId: ENVIRONMENT_ID,
              connectionId: "direct-lan",
              httpBaseUrl: plainHttp,
              wsBaseUrl: plainWs,
            })
            .pipe(Effect.exit, Effect.forkScoped);

          yield* Effect.promise(() => descriptorStarted.promise);
          yield* Effect.yieldNow;
          // Local key warmup runs while the descriptor HTTP request is still in flight.
          expect(yield* Ref.get(harness.thumbprintReads)).toBe(1);
          expect(yield* Ref.get(harness.proofInputs)).toEqual([]);

          releaseDescriptor.resolve(
            Response.json({
              ...DESCRIPTOR,
              environmentId: EnvironmentId.make("wrong-environment"),
            }),
          );
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(harness.layer));

        expect(exit._tag).toBe("Failure");
        expect(yield* Ref.get(harness.proofInputs)).toEqual([]);
        expect(harness.fetch.calls).toHaveLength(1);
        expect(String(harness.fetch.calls[0]?.[0])).toBe(`${plainHttp}/.well-known/t3/environment`);
      }),
  );

  it.effect("renews another direct host while the first host is unresponsive", () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<Response>();
      const first = { connectionId: "direct-1", httpBaseUrl: ENDPOINT.httpBaseUrl };
      const second = { connectionId: "direct-2", httpBaseUrl: "https://other.example.test" };
      const harness = yield* makeHarness({
        responses: [
          () => {
            started.resolve();
            return release.promise;
          },
          () => accessToken("renewed-second-token"),
        ],
        credentials: [first, second].map(({ connectionId }) => [
          connectionId,
          new DpopConnectionCredential({ accessToken: connectionId, expiresAtEpochMs: 0 }),
        ]),
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote.authorizeDirectDpopHttp(first).pipe(Effect.forkScoped);
        yield* Effect.promise(() => started.promise);
        const healthy = yield* remote
          .authorizeDirectDpopHttp(second)
          .pipe(Effect.timeoutOption("1 second"), Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(healthy)).toMatchObject({
          _tag: "Some",
          value: { accessToken: "renewed-second-token" },
        });
        release.resolve(accessToken("renewed-first-token"));
        expect((yield* Fiber.join(pending)).accessToken).toBe("renewed-first-token");
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
    }),
  );

  it.effect("reuses a matching descriptor a check just read, once, while fresh", () =>
    Effect.gen(function* () {
      const descriptor = {
        ...DESCRIPTOR,
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      } as ExecutionEnvironmentDescriptor;
      const harness = yield* makeHarness({
        responses: [
          websocketTicket("reused"),
          ...Array.from({ length: 4 }, () => [
            Response.json(descriptor),
            websocketTicket("fresh"),
          ]).flat(),
          websocketTicket("reused over plain HTTP"),
          Response.json(descriptor),
          websocketTicket("fresh"),
        ],
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorizeAt = (httpBaseUrl: string) =>
          remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
            bearerToken: "bearer-token",
            connectionMethod: "direct",
          });
        const authorize = authorizeAt(ENDPOINT.httpBaseUrl);
        const remember = (value: Option.Option<ExecutionEnvironmentDescriptor>) =>
          remote.rememberCheckedDescriptor(ENDPOINT.httpBaseUrl, value, true);

        yield* remember(Option.some(descriptor));
        yield* authorize;
        // Used once.
        yield* authorize;
        // Stale.
        yield* remember(Option.some(descriptor));
        yield* TestClock.adjust("6 seconds");
        yield* authorize;
        // A mismatch reads again, so a host back on the right environment is not blocked.
        yield* remember(Option.some({ ...descriptor, environmentId: "other" as never }));
        yield* authorize;
        // A failed check drops an older match.
        yield* remember(Option.some(descriptor));
        yield* remember(Option.none());
        yield* authorize;
        // Plain HTTP is no reason to read again where the address keeps its host.
        yield* remote.rememberCheckedDescriptor(
          "http://127.0.0.1:3773",
          Option.some(descriptor),
          true,
        );
        yield* authorizeAt("http://127.0.0.1:3773");
        // After a network change, a plain LAN address can belong to another machine.
        yield* remote.rememberCheckedDescriptor(
          "http://192.168.1.2:3773",
          Option.some(descriptor),
          false,
        );
        yield* authorizeAt("http://192.168.1.2:3773");
      }).pipe(Effect.provide(harness.layer));

      expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/api/auth/websocket-ticket/rpc",
        ...Array.from({ length: 4 }, () => [
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
        ]).flat(),
        "/api/auth/websocket-ticket/rpc",
        "/.well-known/t3/environment",
        "/api/auth/websocket-ticket/rpc",
      ]);
    }),
  );

  it.effect("blocks a warm direct bearer prepare when the environment changes identity", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json({
            ...DESCRIPTOR,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          }),
          websocketTicket("first-ticket"),
          Response.json({
            ...DESCRIPTOR,
            environmentId: "another-environment",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          }),
        ],
      });

      const [first, second] = yield* prepareDirectBearer(harness, 2);

      expect(first?._tag).toBe("Success");
      expect(second).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConnectionBlockedError", reason: "configuration" },
      });
      expect(
        harness.fetch.calls.filter(([url]) =>
          String(url).endsWith("/api/auth/websocket-ticket/rpc"),
        ),
      ).toHaveLength(1);
    }),
  );
  it.effect("validates a fresh bearer descriptor while issuing fresh websocket tickets", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json(DESCRIPTOR),
          websocketTicket("first-ticket"),
          Response.json(DESCRIPTOR),
          websocketTicket("second-ticket"),
        ],
      });

      const [first, second] = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorize = () =>
          remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            wsBaseUrl: ENDPOINT.wsBaseUrl,
            bearerToken: "bearer-token",
            connectionMethod: "direct",
          });
        return [yield* authorize(), yield* authorize()] as const;
      }).pipe(Effect.provide(harness.layer));

      expect(first.socketUrl).toContain("wsTicket=first-ticket");
      expect(second.socketUrl).toContain("wsTicket=second-ticket");
      expect(
        harness.fetch.calls.filter(([url]) => String(url).endsWith("/.well-known/t3/environment")),
      ).toHaveLength(2);
      expect(
        harness.fetch.calls.filter(([url]) =>
          String(url).endsWith("/api/auth/websocket-ticket/rpc"),
        ),
      ).toHaveLength(2);
    }),
  );

  it.effect("gives up on a silent loopback or LAN address sooner than on a remote one", () =>
    Effect.gen(function* () {
      const silent = () => new Promise<Response>(() => {});
      const harness = yield* makeHarness({ responses: Array.from({ length: 6 }, () => silent) });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorizeAt = (httpBaseUrl: string, connectionMethod: "direct" | "ssh" = "direct") =>
          remote
            .authorizeBearer({
              expectedEnvironmentId: ENVIRONMENT_ID,
              httpBaseUrl,
              wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
              bearerToken: "bearer-token",
              connectionMethod,
            })
            .pipe(Effect.flip, Effect.forkChild);
        const lan = yield* authorizeAt("http://192.168.1.2:3773");
        const tailnet = yield* authorizeAt("http://100.101.102.103:3773");
        // An SSH forward listens on loopback but reaches a remote host.
        const forwarded = yield* authorizeAt("http://127.0.0.1:4010", "ssh");

        yield* TestClock.adjust("3 seconds");
        expect(lan.pollUnsafe()).toBeDefined();
        expect(tailnet.pollUnsafe()).toBeUndefined();
        expect(forwarded.pollUnsafe()).toBeUndefined();
        expect(yield* Fiber.join(lan)).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "timeout",
        });

        yield* TestClock.adjust("7 seconds");
        expect(tailnet.pollUnsafe()).toBeDefined();
        expect(forwarded.pollUnsafe()).toBeDefined();
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("reuses a same-account persisted environment token without contacting the relay", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "cached-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        descriptor: DESCRIPTOR,
        responses: [websocketTicket("cached-ticket")],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=cached-ticket");
      expect(authorized.socketUrl).toContain("connectionMethod=relay");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
      // The descriptor is read beside the ticket, so the connect needs no later read.
      expect(authorized.descriptor).toMatchObject({ environmentId: ENVIRONMENT_ID });
      expect(harness.fetch.calls.map(([url]) => String(url)).toSorted()).toEqual([
        "https://environment.example.test/.well-known/t3/environment",
        "https://environment.example.test/api/auth/websocket-ticket/rpc",
      ]);
    }),
  );

  it.effect("uses the T3 Connect token on a learned direct address without the relay", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "cached-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        responses: [Response.json(DESCRIPTOR), websocketTicket("lan-ticket")],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
          directEndpoint: {
            httpBaseUrl: "http://192.168.1.10:3773/",
            wsBaseUrl: "ws://192.168.1.10:3773/",
          },
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.httpBaseUrl).toBe("http://192.168.1.10:3773/");
      expect(authorized.socketUrl).toMatch(/^ws:\/\/192\.168\.1\.10:3773\/ws\?/);
      expect(new URL(authorized.socketUrl).searchParams.get("connectionMethod")).toBe("direct");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
      expect(harness.fetch.calls.map(([url]) => String(url))).toEqual([
        "http://192.168.1.10:3773/.well-known/t3/environment",
        "http://192.168.1.10:3773/api/auth/websocket-ticket/rpc",
      ]);
    }),
  );

  it.effect("reports a failed ticket request on a learned direct address as a direct failure", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken({ accessToken: "cached-access-token" }),
        responses: [
          Response.json(DESCRIPTOR),
          async () => {
            throw new TypeError("fetch failed");
          },
        ],
      });

      const error = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote
          .authorizeDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            directEndpoint: {
              httpBaseUrl: "http://192.168.1.10:3773/",
              wsBaseUrl: "ws://192.168.1.10:3773/",
            },
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(harness.layer));

      expect(error).toMatchObject({ hop: "server", via: "direct" });
      expect(error.detail).not.toContain("T3 Connect");
    }),
  );

  it.effect("sends no token to a direct address that answers as another machine", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken({ accessToken: "cached-access-token" }),
        responses: [
          Response.json({ ...DESCRIPTOR, environmentId: EnvironmentId.make("someone-else") }),
        ],
      });

      const error = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote
          .authorizeDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            directEndpoint: {
              httpBaseUrl: "http://192.168.1.10:3773/",
              wsBaseUrl: "ws://192.168.1.10:3773/",
            },
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(harness.layer));

      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      expect(harness.fetch.calls.map(([url]) => String(url))).toEqual([
        "http://192.168.1.10:3773/.well-known/t3/environment",
      ]);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe(
        "cached-access-token",
      );
    }),
  );

  it.effect("refreshes and persists an expired environment token", () =>
    Effect.gen(function* () {
      const expired = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "expired-access-token",
        expiresAtEpochMs: 0,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: expired,
        responses: [
          Response.json(DESCRIPTOR),
          accessToken("fresh-access-token"),
          websocketTicket("fresh-ticket"),
        ],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=fresh-ticket");
      // The mint already read the descriptor.
      expect(authorized.descriptor).toMatchObject({ environmentId: ENVIRONMENT_ID });
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toEqual(
        expect.objectContaining({
          accessToken: "fresh-access-token",
          dpopThumbprint: "thumbprint-1",
        }),
      );
      expect(harness.fetch.calls).toHaveLength(3);
    }),
  );

  it.effect.each([
    { name: "read-only", grantScopes: ["orchestration:read"] },
    { name: "default", grantScopes: AuthStandardClientScopes },
  ] as const)(
    "inherits $name pairing grant scopes for websocket authorization and HTTP renewal",
    ({ grantScopes }) =>
      Effect.gen(function* () {
        const grantedScope = grantScopes.join(" ");
        let exchangeCount = 0;
        const tokenFields = (init: RequestInit) =>
          new URLSearchParams(
            init.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : String(init.body),
          );
        const exchangeGrant = (init: RequestInit) => {
          const fields = tokenFields(init);
          expect(fields.get("scope")).toBeNull();
          const scope = fields.get("scope") ?? grantedScope;
          const scopes = scope.split(" ");
          if (scopes.some((requested) => !grantScopes.some((grant) => grant === requested))) {
            return authInvalid();
          }
          return accessToken(`access-token:${++exchangeCount}:${scopes.join(",")}`, scope);
        };
        const harness = yield* makeHarness({
          responses: [
            Response.json(DESCRIPTOR),
            exchangeGrant,
            websocketTicket("granted-ticket"),
            Response.json(DESCRIPTOR),
            exchangeGrant,
          ],
        });

        const [authorized, refreshed] = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const first = yield* remote.authorizeDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
          });
          yield* TestClock.adjust("1 hour");
          const refreshed = yield* remote.authorizeDpopHttp({
            expectedEnvironmentId: ENVIRONMENT_ID,
          });
          return [first, refreshed] as const;
        }).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())));

        expect(authorized.socketUrl).toContain("wsTicket=granted-ticket");
        expect(authorized.httpAuthorization).toMatchObject({
          _tag: "Dpop",
          accessToken: `access-token:1:${grantScopes.join(",")}`,
        });
        expect(refreshed.httpAuthorization).toMatchObject({
          _tag: "Dpop",
          accessToken: `access-token:2:${grantScopes.join(",")}`,
        });
        expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toMatchObject({
          accessToken: `access-token:2:${grantScopes.join(",")}`,
          dpopThumbprint: "thumbprint-1",
        });
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
        const exchanges = harness.fetch.calls.filter(([url]) =>
          String(url).endsWith("/oauth/token"),
        );
        expect(exchanges).toHaveLength(2);
        for (const [, init] of exchanges) {
          expect(Object.fromEntries(tokenFields(init))).toMatchObject({
            subject_token: BOOTSTRAP.credential,
            client_label: "T3 Code Test",
            client_device_type: "mobile",
            client_os: "test",
          });
        }
      }),
  );

  it.effect("renews a live socket's token in the minute before each expiry", () =>
    Effect.gen(function* () {
      const puts = yield* Queue.unbounded<void>();
      const relayBlips = yield* Ref.make(1);
      const harness = yield* makeHarness({
        beforeBootstrap: Ref.getAndUpdate(relayBlips, (count) => count - 1).pipe(
          Effect.flatMap((count) =>
            count > 0
              ? Effect.fail(
                  new ManagedRelay.ManagedRelayRequestTimeoutError({
                    activity: "Relay environment connection",
                    timeoutMs: 30_000,
                    traceId: null,
                  }),
                )
              : Effect.void,
          ),
        ),
        initialToken: persistedToken({ expiresAtEpochMs: 3_600_000 }),
        responses: [
          Response.json(DESCRIPTOR),
          accessToken("renewed-1"),
          Response.json(DESCRIPTOR),
          accessToken("renewed-2"),
        ],
        beforePut: Queue.offer(puts, undefined).pipe(Effect.asVoid),
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        yield* remote
          .renewDpopBeforeExpiry({
            expectedEnvironmentId: ENVIRONMENT_ID,
            expiresAtEpochMs: 3_600_000,
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust(3_540_000 - 1);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
        // The first try hits a relay blip, and the retry 5 s later succeeds.
        yield* TestClock.adjust(1);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
        yield* TestClock.adjust(5_000);
        yield* Queue.take(puts);
        // Renewed at 0:59:05, so the next renewal is at 1:58:05.
        yield* TestClock.adjust(7_085_000 - 3_545_000 - 1);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
        yield* TestClock.adjust(1);
        yield* Queue.take(puts);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(3);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
    }),
  );

  it.effect("keeps renewing a direct socket after a failed renewal past token expiry", () =>
    Effect.gen(function* () {
      let markLoopRenewal = () => {};
      const loopRenewed = new Promise<void>((resolve) => (markLoopRenewal = resolve));
      const connection = { connectionId: "direct-1", httpBaseUrl: ENDPOINT.httpBaseUrl };
      const harness = yield* makeHarness({
        responses: [
          () => Promise.reject(new TypeError("network down")),
          () => {
            markLoopRenewal();
            return accessToken("renewed-direct-token");
          },
        ],
        credentials: [
          [
            "direct-1",
            new DpopConnectionCredential({ accessToken: "direct-token", expiresAtEpochMs: 1_000 }),
          ],
        ],
      });

      const renewed = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        yield* remote
          .renewDpopBeforeExpiry({
            expectedEnvironmentId: ENVIRONMENT_ID,
            expiresAtEpochMs: 1_000,
            directConnection: connection,
          })
          .pipe(Effect.forkScoped);
        // The first try, at 5 s, is already past the token's expiry and fails.
        yield* TestClock.adjust(5_000);
        // The host keeps a direct socket for its session's window, so the loop tries again.
        yield* TestClock.adjust(60_000);
        yield* Effect.promise(() => loopRenewed);
        // Waits behind the loop's renewal and reads what it stored, with no request of its own.
        return yield* remote.authorizeDirectDpopHttp(connection);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));

      expect(renewed.accessToken).toBe("renewed-direct-token");
    }),
  );

  it.effect("evicts an auth-invalid cached token and obtains a fresh bootstrap", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "invalid-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        descriptor: DESCRIPTOR,
        responses: [
          authInvalid(),
          accessToken("replacement-access-token"),
          websocketTicket("replacement-ticket"),
        ],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=replacement-ticket");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toEqual(
        expect.objectContaining({
          accessToken: "replacement-access-token",
        }),
      );
      expect(requestsTo(harness, "/api/auth/websocket-ticket/rpc")).toBe(2);
      expect(requestsTo(harness, "/oauth/token")).toBe(1);
    }),
  );

  it.effect("refreshes a cached endpoint after its first transient failure", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "cached-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        descriptor: DESCRIPTOR,
        responses: [
          new Response("endpoint unavailable", { status: 503 }),
          accessToken("replacement-access-token"),
          websocketTicket("replacement-ticket"),
        ],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=replacement-ticket");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toEqual(
        expect.objectContaining({
          accessToken: "replacement-access-token",
        }),
      );
      expect(requestsTo(harness, "/api/auth/websocket-ticket/rpc")).toBe(2);
      expect(requestsTo(harness, "/oauth/token")).toBe(1);
    }),
  );

  it.effect("removes a newly refreshed token when websocket ticket authorization fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json(DESCRIPTOR),
          accessToken("unusable-access-token"),
          new Response("endpoint unavailable", { status: 503 }),
        ],
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer), Effect.flip);

      expect((yield* Ref.get(harness.tokens)).has(ENVIRONMENT_ID)).toBe(false);
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(3);
    }),
  );

  it.effect("does not evict a replacement token when a late request rejects the old one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken(),
        responses: [Response.json(DESCRIPTOR), accessToken("replacement-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const initial = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        const retry = {
          expectedEnvironmentId: ENVIRONMENT_ID,
          rejectedAccessToken: initial.httpAuthorization.accessToken,
        };
        const first = yield* remote.authorizeDpopHttp(retry);
        const late = yield* remote.authorizeDpopHttp(retry);
        expect(first.httpAuthorization.accessToken).toBe("replacement-token");
        expect(late).toEqual(first);
      }).pipe(Effect.provide(harness.layer));

      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(2);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe(
        "replacement-token",
      );
    }),
  );

  it.effect("shares one in-flight renewal between concurrent HTTP requests", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        initialToken: persistedToken({ expiresAtEpochMs: 0 }),
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("shared-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const requests = yield* Effect.all(
          Array.from({ length: 6 }, () =>
            remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID }),
          ),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* Queue.takeN(harness.tokenReads, 6);
        yield* Deferred.await(started);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
        yield* Deferred.succeed(release, undefined);
        const results = yield* Fiber.join(requests);
        expect(results.map((result) => result.httpAuthorization.accessToken)).toEqual(
          Array(6).fill("shared-token"),
        );
      }).pipe(Effect.provide(harness.layer));

      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(2);
    }),
  );

  it.effect(
    "shares a failed renewal and allows a later attempt instead of caching its failure",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void, ManagedRelay.ManagedRelayClientError>();
        const failure = new ManagedRelay.ManagedRelayRequestTimeoutError({
          activity: "Relay environment connection",
          timeoutMs: ManagedRelay.MANAGED_RELAY_REQUEST_TIMEOUT_MS,
          traceId: null,
        });
        const harness = yield* makeHarness({
          responses: [],
          beforeBootstrap: Deferred.await(release),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const requests = yield* Effect.all(
            Array.from({ length: 6 }, () =>
              remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID }).pipe(Effect.flip),
            ),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          yield* Queue.takeN(harness.tokenReads, 6);
          yield* Deferred.fail(release, failure);
          const failures = yield* Fiber.join(requests);
          expect(failures).toEqual(
            Array(6).fill(
              expect.objectContaining({
                _tag: "ConnectionTransientError",
                reason: "timeout",
              }),
            ),
          );
          expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
          yield* remote
            .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.flip);
          expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer));
        expect(harness.fetch.calls).toHaveLength(0);
      }),
  );

  it.effect("does not block another environment behind a pending renewal", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const otherEnvironmentId = EnvironmentId.make("environment-2");
      const harness = yield* makeHarness({
        initialToken: persistedToken({
          environmentId: otherEnvironmentId,
          accessToken: "other-token",
        }),
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("fresh-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const other = yield* remote.authorizeDpopHttp({
          expectedEnvironmentId: otherEnvironmentId,
        });
        expect(other.httpAuthorization.accessToken).toBe("other-token");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(pending);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("retries instead of blocking while the cloud session has not loaded", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [Response.json(DESCRIPTOR), accessToken("loaded-token")],
      });
      yield* Ref.set(harness.session, Option.none());
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.flip);
        expect(pending).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "session-pending",
        });
        yield* Ref.set(harness.session, Option.some({ accountId: "account-1" }));
        const loaded = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        expect(loaded.httpAuthorization.accessToken).toBe("loaded-token");
      }).pipe(Effect.provide(harness.layer));
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
    }),
  );

  it.effect("does not return or persist credentials after logout during renewal", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* Ref.set(harness.session, Option.none());
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
        });
      }).pipe(Effect.provide(harness.layer));
      expect((yield* Ref.get(harness.tokens)).size).toBe(0);
      expect(harness.fetch.calls).toHaveLength(0);
    }),
  );

  it.effect("removes an obsolete credential if logout overlaps the persistent write", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforePut: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("obsolete-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* Ref.set(harness.session, Option.none());
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
        });
      }).pipe(Effect.provide(harness.layer));
      expect((yield* Ref.get(harness.tokens)).size).toBe(0);
    }),
  );

  it.effect(
    "renews another account's persisted token after the authorization service restarts",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialToken: persistedToken(),
          responses: [Response.json(DESCRIPTOR), accessToken("account-2-token")],
        });
        const authorize = Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        }).pipe(Effect.provide(harness.layer));

        expect((yield* authorize).httpAuthorization.accessToken).toBe("cached-access-token");
        yield* Ref.set(harness.session, Option.some({ accountId: "account-2" }));
        expect((yield* authorize).httpAuthorization.accessToken).toBe("account-2-token");
        expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accountId).toBe("account-2");

        yield* Ref.set(harness.session, Option.some({ accountId: "account-2" }));
        expect((yield* authorize).httpAuthorization.accessToken).toBe("account-2-token");
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
        expect(harness.fetch.calls).toHaveLength(2);
      }),
  );

  it.effect("renews a legacy unowned token once and reuses its account-bound replacement", () =>
    Effect.gen(function* () {
      const legacy = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "legacy-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: legacy,
        responses: [Response.json(DESCRIPTOR), accessToken("account-bound-token")],
      });
      const authorize = Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
      }).pipe(Effect.provide(harness.layer));

      expect((yield* authorize).httpAuthorization.accessToken).toBe("account-bound-token");
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accountId).toBe("account-1");
      expect((yield* authorize).httpAuthorization.accessToken).toBe("account-bound-token");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(2);
    }),
  );

  it.effect("requires fresh credentials after signing back into the same account", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken(),
        responses: [Response.json(DESCRIPTOR), accessToken("new-session-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        yield* Ref.set(harness.session, Option.none());
        yield* Ref.set(harness.session, Option.some({ accountId: "account-1" }));
        const signedIn = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        expect(signedIn.httpAuthorization.accessToken).toBe("new-session-token");
      }).pipe(Effect.provide(harness.layer));
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
    }),
  );

  it.effect("renews a cached credential bound to a different signing key", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken(),
        responses: [Response.json(DESCRIPTOR), accessToken("new-key-token")],
      });
      yield* Ref.set(harness.thumbprint, "thumbprint-2");
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorized = yield* remote.authorizeDpopHttp({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
        expect(authorized.httpAuthorization.accessToken).toBe("new-key-token");
      }).pipe(Effect.provide(harness.layer));
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.dpopThumbprint).toBe(
        "thumbprint-2",
      );
    }),
  );

  it.effect("rejects a relay bootstrap for a different environment before contacting it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [],
        bootstrap: { ...BOOTSTRAP, environmentId: EnvironmentId.make("wrong-environment") },
      });
      const failure = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
      }).pipe(Effect.provide(harness.layer), Effect.flip);
      expect(failure).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      expect(harness.fetch.calls).toHaveLength(0);
    }),
  );

  it.effect("keeps a shared renewal alive when one waiting request is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("fresh-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const other = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.forkChild);
        yield* Queue.takeN(harness.tokenReads, 2);
        yield* Fiber.interrupt(pending);
        yield* Deferred.succeed(release, undefined);
        const authorized = yield* Fiber.join(other);
        expect(authorized.httpAuthorization.accessToken).toBe("fresh-token");
        const cached = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        expect(cached).toEqual(authorized);
      }).pipe(Effect.provide(harness.layer));
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
    }),
  );

  it.effect(
    "never skips descriptor or sends credentials over plain non-loopback HTTP even when upgrade headers are enabled",
    () =>
      Effect.gen(function* () {
        const lan = {
          httpBaseUrl: "http://192.168.1.2:3773",
          wsBaseUrl: "ws://192.168.1.2:3773",
        };
        const harness = yield* makeHarness({
          directWebSocketHeaders: true,
          responses: [
            Response.json({
              ...DESCRIPTOR,
              environmentId: "wrong-host",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            }),
          ],
        });

        const { resolver, entry } = yield* directBearerResolver(harness, lan);
        const failure = yield* resolver.prepareConnect!(entry).pipe(Effect.flip);

        expect(failure).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        // Descriptor check ran FIRST and rejected wrong-host; zero credentials were sent.
        expect(harness.fetch.calls).toHaveLength(1);
        expect(new URL(String(harness.fetch.calls[0]?.[0])).pathname).toBe(
          "/.well-known/t3/environment",
        );
        const headers = new Headers(harness.fetch.calls[0]?.[1]?.headers);
        expect(headers.get("authorization")).toBeNull();
        expect(headers.get("dpop")).toBeNull();
      }),
  );

  it.effect(
    "verifies plain non-loopback HTTP descriptor before sending upgrade headers on a matching host",
    () =>
      Effect.gen(function* () {
        const lan = {
          httpBaseUrl: "http://192.168.1.2:3773",
          wsBaseUrl: "ws://192.168.1.2:3773",
        };
        const harness = yield* makeHarness({
          directWebSocketHeaders: true,
          responses: [
            Response.json({
              ...DESCRIPTOR,
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            }),
          ],
        });

        const { resolver, entry } = yield* directBearerResolver(harness, lan);
        const result = yield* resolver.prepareConnect!(entry);

        expect(result.skipDescriptor).toBe(false);
        expect(result.prepared.socketHeaders).toEqual({ authorization: "Bearer bearer-token" });
        expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/.well-known/t3/environment",
        ]);
      }),
  );

  it.effect(
    "always verifies HTTP descriptor for Bearer credentials even on HTTPS before sending credentials",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          directWebSocketHeaders: true,
          responses: [
            Response.json({
              ...DESCRIPTOR,
              environmentId: "wrong-host",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            }),
          ],
        });

        const { resolver, entry } = yield* directBearerResolver(harness, ENDPOINT);
        const failure = yield* resolver.prepareConnect!(entry).pipe(Effect.flip);

        expect(failure).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect(harness.fetch.calls).toHaveLength(1);
        expect(new URL(String(harness.fetch.calls[0]?.[0])).pathname).toBe(
          "/.well-known/t3/environment",
        );
        const headers = new Headers(harness.fetch.calls[0]?.[1]?.headers);
        expect(headers.get("authorization")).toBeNull();
      }),
  );

  it.effect(
    "skips HTTP descriptor for direct DPoP on loopback when upgrade headers are enabled and falls back to ticket after host refusal",
    () =>
      Effect.gen(function* () {
        const loopback = {
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        };
        const harness = yield* makeHarness({
          directWebSocketHeaders: true,
          credentials: [
            [
              "direct-loopback",
              new DpopConnectionCredential({
                accessToken: "loopback-dpop-token",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              }),
            ],
          ],
          responses: [
            Response.json({
              ...DESCRIPTOR,
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            }),
            websocketTicket("fallback-ticket"),
          ],
        });

        const [fast, fallback] = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const first = yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            connectionId: "direct-loopback",
            httpBaseUrl: loopback.httpBaseUrl,
            wsBaseUrl: loopback.wsBaseUrl,
            ticket: false,
          });
          yield* remote.setUpgradeHeadersRefused?.(loopback.httpBaseUrl, true) ?? Effect.void;
          const second = yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            connectionId: "direct-loopback",
            httpBaseUrl: loopback.httpBaseUrl,
            wsBaseUrl: loopback.wsBaseUrl,
            ticket: false,
          });
          return [first, second] as const;
        }).pipe(Effect.provide(harness.layer));

        expect(fast.skipDescriptor).toBe(true);
        expect(fast.socketHeaders).toMatchObject({
          authorization: "DPoP loopback-dpop-token",
          dpop: expect.stringContaining("proof:"),
        });
        expect(fallback.skipDescriptor).toBeUndefined();
        expect(fallback.socketHeaders).toBeUndefined();
        expect(fallback.socketUrl).toContain("wsTicket=fallback-ticket");
        expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
        ]);
      }),
  );

  it.effect(
    "relay authorizeDpop with cached token skips HTTP descriptor, sets header auth, and omits stale cached token label",
    () =>
      Effect.gen(function* () {
        const initialToken = new TokenStore.RemoteDpopAccessToken({
          environmentId: ENVIRONMENT_ID,
          accountId: "account-1",
          label: "Stale Cached Label",
          endpoint: ENDPOINT,
          accessToken: "cached-dpop-token",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          dpopThumbprint: "thumbprint-1",
        });
        const harness = yield* makeHarness({
          directWebSocketHeaders: true,
          initialToken,
          responses: [],
        });

        const authorized = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            ticket: false,
          });
        }).pipe(Effect.provide(harness.layer));

        expect(authorized.skipDescriptor).toBe(true);
        expect(authorized.fromCachedRelayToken).toBe(true);
        // Must NOT leak stale cached token.label; resolver falls back to catalog label until ServerConfig arrives.
        expect(authorized.label).toBeUndefined();
        expect(authorized.socketHeaders).toMatchObject({
          authorization: "DPoP cached-dpop-token",
          dpop: expect.stringContaining("proof:"),
        });
        expect(harness.fetch.calls).toHaveLength(0);
      }),
  );

  it.effect(
    "evicts a hung first direct descriptor read at 500ms on mobile without aborting slow non-idempotent ticket requests",
    () =>
      Effect.gen(function* () {
        let firstDescriptorAborted = false;
        let releaseTicket!: (response: Response) => void;
        const slowTicket = new Promise<Response>((resolve) => {
          releaseTicket = resolve;
        });
        const harness = yield* makeHarness({
          directWebSocketHeaders: true,
          responses: [
            (init) =>
              new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => {
                  firstDescriptorAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                });
              }),
            Response.json(DESCRIPTOR),
            () => slowTicket,
          ],
        });

        const authorizedFiber = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: "http://100.117.251.64:3773",
            wsBaseUrl: "ws://100.117.251.64:3773",
            bearerToken: "bearer-token",
            connectionMethod: "direct",
            ticket: true,
          });
        }).pipe(Effect.provide(harness.layer), Effect.forkChild);

        yield* TestClock.adjust("499 millis");
        expect(firstDescriptorAborted).toBe(false);
        expect(harness.fetch.calls).toHaveLength(1);

        // At 500ms Attempt #1 descriptor aborts (evicting dead keep-alive); Attempt #2 succeeds and starts ticket request.
        yield* TestClock.adjust("1 millis");
        expect(firstDescriptorAborted).toBe(true);
        expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/.well-known/t3/environment",
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
        ]);

        // Slow non-idempotent ws-ticket request MUST NOT be aborted at 500ms.
        yield* TestClock.adjust("800 millis");
        expect(authorizedFiber.pollUnsafe()).toBeUndefined();
        expect(harness.fetch.calls).toHaveLength(3);

        releaseTicket(websocketTicket("slow-but-valid-ticket"));
        const authorized = yield* Fiber.join(authorizedFiber);
        expect(authorized.socketUrl).toContain("wsTicket=slow-but-valid-ticket");
      }),
  );

  it.effect(
    "does not abort a 900ms direct descriptor read at 500ms on web/desktop (upgrade headers disabled)",
    () =>
      Effect.gen(function* () {
        let firstDescriptorAborted = false;
        let releaseDescriptor!: (response: Response) => void;
        const slowDescriptor = new Promise<Response>((resolve) => {
          releaseDescriptor = resolve;
        });
        const harness = yield* makeHarness({
          responses: [
            (init) =>
              new Promise<Response>((resolve, reject) => {
                init.signal?.addEventListener("abort", () => {
                  firstDescriptorAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                });
                void slowDescriptor.then(resolve, reject);
              }),
            websocketTicket("web-ticket"),
          ],
        });

        const authorizedFiber = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            wsBaseUrl: ENDPOINT.wsBaseUrl,
            bearerToken: "bearer-token",
            connectionMethod: "direct",
            ticket: true,
          });
        }).pipe(Effect.provide(harness.layer), Effect.forkChild);

        yield* TestClock.adjust("900 millis");
        expect(firstDescriptorAborted).toBe(false);
        expect(harness.fetch.calls).toHaveLength(1);

        releaseDescriptor(Response.json(DESCRIPTOR));
        const authorized = yield* Fiber.join(authorizedFiber);
        expect(authorized.socketUrl).toContain("wsTicket=web-ticket");
        expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
        ]);
      }),
  );
});
