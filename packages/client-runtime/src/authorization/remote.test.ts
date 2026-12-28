import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  bootstrapRemoteBearerSession,
  exchangeRemoteDpopAccessToken,
  issueRemoteDpopWebSocketTicket,
  issueRemoteWebSocketTicket,
  resolveDirectBearerWebSocketConnection,
  resolveDirectDpopWebSocketConnection,
  resolveRemoteDpopWebSocketConnectionUrl,
  resolveRemoteWebSocketConnectionUrl,
} from "./remote.ts";
import * as RemoteEnvironmentAuthorization from "./service.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  DpopConnectionCredential,
  type ConnectionCatalogEntry,
} from "../connection/catalog.ts";
import * as ConnectionDriver from "../connection/driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "../connection/model.ts";
import * as ConnectionResolver from "../connection/resolver.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import * as RpcSession from "../rpc/session.ts";
import { makeFakePlatform, makeInMemoryStorage } from "../../testkit/FakePlatform.ts";
import { makeFakeDpopSigner, makeFakeRelay } from "../../testkit/FakeRelay.ts";

const isEnvironmentAuthInvalidError = Schema.is(EnvironmentAuthInvalidError);

type FetchCall = readonly [input: RequestInfo | URL, init: RequestInit];

const recordedFetch = (...responses: ReadonlyArray<Response>) => {
  const calls: Array<FetchCall> = [];
  let responseIndex = 0;
  const fetchFn = ((input, init) => {
    calls.push([input, init ?? {}]);
    const response = responses[responseIndex++];
    if (!response) {
      return Promise.reject(new Error("Unexpected fetch call"));
    }
    return Promise.resolve(response);
  }) satisfies typeof fetch;

  return { fetchFn, calls };
};

const provideRemoteHttp = (fetchFn: typeof fetch) =>
  Effect.provide(RpcHttp.layerRemoteHttpClient(fetchFn));

const expectFetchCall = (
  calls: ReadonlyArray<FetchCall>,
  index: number,
  expected: {
    readonly url: string;
    readonly method: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): void => {
  const call = calls[index - 1];
  expect(call).toBeDefined();
  if (!call) {
    return;
  }

  const [url, init] = call;
  expect(String(url)).toBe(expected.url);
  expect(init).toEqual(
    expect.objectContaining({
      method: expected.method,
    }),
  );
  expect(init.headers).toEqual(expect.objectContaining(expected.headers ?? {}));

  if ("body" in expected) {
    const body = init.body;
    if (typeof body === "string") {
      expect(body).toBe(expected.body);
    } else if (body instanceof Uint8Array) {
      expect(new TextDecoder().decode(body)).toBe(expected.body);
    } else {
      throw new Error("Expected fetch request body");
    }
  }
};

describe("remote environment authorization", () => {
  it.effect("exchanges managed credentials and admits websocket requests with DPoP", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json({
          access_token: "dpop-access-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 3600,
          scope: "orchestration:read orchestration:operate terminal:operate review:write",
        }),
        Response.json({
          ticket: "ws-ticket",
          expiresAt: "2026-05-01T12:05:00.000Z",
        }),
      );

      const token = yield* exchangeRemoteDpopAccessToken({
        httpBaseUrl: "https://remote.example.com/",
        credential: "one-time-credential",
        dpopProof: "token-proof",
        clientMetadata: {
          label: "T3 Code Mobile",
          deviceType: "mobile",
          os: "iOS",
        },
      }).pipe(provideRemoteHttp(fetch.fetchFn));
      yield* issueRemoteDpopWebSocketTicket({
        httpBaseUrl: "https://remote.example.com/",
        accessToken: token.access_token,
        dpopProof: "resource-proof",
      }).pipe(provideRemoteHttp(fetch.fetchFn));

      expectFetchCall(fetch.calls, 1, {
        url: "https://remote.example.com/oauth/token",
        method: "POST",
        headers: { dpop: "token-proof", "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token=one-time-credential&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token&client_label=T3+Code+Mobile&client_device_type=mobile&client_os=iOS",
      });
      expectFetchCall(fetch.calls, 2, {
        url: "https://remote.example.com/api/auth/websocket-ticket",
        method: "POST",
        headers: {
          authorization: "DPoP dpop-access-token",
          dpop: "resource-proof",
        },
      });
    }),
  );

  it.effect("allows a client to explicitly narrow a pairing grant", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json(
          {
            access_token: "read-only-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "orchestration:read",
          },
          { status: 200 },
        ),
      );

      yield* bootstrapRemoteBearerSession({
        httpBaseUrl: "https://remote.example.com/",
        credential: "pairing-token",
        scopes: ["orchestration:read"],
      }).pipe(provideRemoteHttp(fetch.fetchFn));

      expectFetchCall(fetch.calls, 1, {
        url: "https://remote.example.com/oauth/token",
        method: "POST",
        body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token=pairing-token&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token&scope=orchestration%3Aread",
      });
    }),
  );

  it.effect("revives declared typed errors from remote auth failures", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-auth-test",
          },
          { status: 401 },
        ),
      );

      const error = yield* issueRemoteWebSocketTicket({
        httpBaseUrl: "https://remote.example.com/",
        bearerToken: "expired-token",
      }).pipe(provideRemoteHttp(fetch.fetchFn), Effect.flip);

      expect(isEnvironmentAuthInvalidError(error)).toBe(true);
      if (isEnvironmentAuthInvalidError(error)) {
        expect(error.reason).toBe("missing_credential");
        expect(error.traceId).toBe("trace-auth-test");
      }
    }),
  );

  it.effect("binds a DPoP client's rpc ticket to its key and proves the upgrade", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json({ ticket: "ws-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
      );
      const proofs: Array<{ method: string; url: string; accessToken: string }> = [];

      const url = yield* resolveRemoteDpopWebSocketConnectionUrl({
        wsBaseUrl: "wss://remote.example.com/",
        httpBaseUrl: "https://remote.example.com/",
        accessToken: "dpop-access-token",
        createProof: (input) => {
          proofs.push(input);
          return Effect.succeed(`proof-${proofs.length}`);
        },
        connectionMethod: "relay",
      }).pipe(provideRemoteHttp(fetch.fetchFn));

      expectFetchCall(fetch.calls, 1, {
        url: "https://remote.example.com/api/auth/websocket-ticket/rpc",
        method: "POST",
        headers: { authorization: "DPoP dpop-access-token", dpop: "proof-1" },
      });
      expect(proofs).toEqual([
        {
          method: "POST",
          url: "https://remote.example.com/api/auth/websocket-ticket/rpc",
          accessToken: "dpop-access-token",
        },
        { method: "GET", url: "https://remote.example.com/ws", accessToken: "ws-ticket" },
      ]);
      expect(url).toBe(
        "wss://remote.example.com/ws?wsTicket=ws-ticket&dpop=proof-2&connectionMethod=relay",
      );
    }),
  );

  it.effect("falls back to the bare ticket path on a server without the audience route", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json({ message: "Not Found" }, { status: 404 }),
        Response.json({ ticket: "old-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
      );
      const proofs: Array<{ method: string; url: string; accessToken: string }> = [];

      const url = yield* resolveRemoteDpopWebSocketConnectionUrl({
        wsBaseUrl: "wss://remote.example.com/",
        httpBaseUrl: "https://remote.example.com/",
        accessToken: "dpop-access-token",
        createProof: (input) => {
          proofs.push(input);
          return Effect.succeed(`proof-${proofs.length}`);
        },
      }).pipe(provideRemoteHttp(fetch.fetchFn));

      expect(fetch.calls.map(([target]) => String(target))).toEqual([
        "https://remote.example.com/api/auth/websocket-ticket/rpc",
        "https://remote.example.com/api/auth/websocket-ticket",
      ]);
      expect(proofs).toEqual([
        {
          method: "POST",
          url: "https://remote.example.com/api/auth/websocket-ticket/rpc",
          accessToken: "dpop-access-token",
        },
        {
          method: "POST",
          url: "https://remote.example.com/api/auth/websocket-ticket",
          accessToken: "dpop-access-token",
        },
        { method: "GET", url: "https://remote.example.com/ws", accessToken: "old-ticket" },
      ]);
      expectFetchCall(fetch.calls, 2, {
        url: "https://remote.example.com/api/auth/websocket-ticket",
        method: "POST",
        headers: { dpop: "proof-2" },
      });
      expect(new URL(url).searchParams.get("wsTicket")).toBe("old-ticket");
      expect(new URL(url).searchParams.get("dpop")).toBe("proof-3");
    }),
  );

  it.effect("names the signed-in Connect account and this device by hash only", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json({ ticket: "ws-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
      );

      const url = new URL(
        yield* resolveRemoteWebSocketConnectionUrl({
          wsBaseUrl: "wss://remote.example.com/",
          httpBaseUrl: "https://remote.example.com/",
          bearerToken: "bearer-token",
        }).pipe(
          provideRemoteHttp(fetch.fetchFn),
          Effect.provideService(
            ClientCapabilities.CloudSession,
            ClientCapabilities.CloudSession.of({
              identity: Effect.succeedSome({ accountId: "user_connect" }),
              clerkToken: Effect.succeed("clerk-token"),
            }),
          ),
          Effect.provideService(ClientCapabilities.AnalyticsDevice, {
            id: Effect.succeedSome("device-1"),
          }),
        ),
      );

      expect(url.searchParams.get("clientOwner")).toBe(hashTelemetryId("user_connect"));
      expect(url.searchParams.get("clientDevice")).toBe(hashTelemetryId("device-1"));
      expect(url.toString()).not.toContain("user_connect");
      expect(url.toString()).not.toContain("device-1");
    }),
  );

  it.effect("hedges a hung descriptor request and keeps waiting for a success", () =>
    Effect.gen(function* () {
      const attempts: Array<{
        readonly resolve: (response: Response) => void;
        readonly reject: (error: unknown) => void;
      }> = [];
      const fetchFn = (() =>
        new Promise<Response>((resolve, reject) => {
          attempts.push({ resolve, reject });
        })) satisfies typeof fetch;
      const fiber = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: "http://remote.example.com/",
      }).pipe(provideRemoteHttp(fetchFn), Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust(Duration.millis(1_999));
      expect(attempts).toHaveLength(1);
      yield* TestClock.adjust(Duration.millis(1));
      expect(attempts).toHaveLength(2);

      // A failure after the hedge starts must not cancel the attempt that is about to succeed.
      attempts[0]?.reject(new TypeError("Network request failed"));
      attempts[1]?.resolve(
        Response.json({
          environmentId: "environment-remote",
          label: "Remote environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      );
      expect(yield* Fiber.join(fiber)).toMatchObject({ environmentId: "environment-remote" });
    }),
  );

  it.effect("keeps analytics out of the handshake when consent is missing or withdrawn", () =>
    Effect.gen(function* () {
      let enabled = false;
      let reads = 0;
      const connect = resolveDirectBearerWebSocketConnection({
        wsBaseUrl: "wss://remote.example.com/",
        bearerToken: "bearer-token",
        clientMetadata: { label: "Test", surface: "mobile", deviceType: "mobile" },
        connectionMethod: "direct",
      }).pipe(
        Effect.provideService(ClientCapabilities.CloudSession, {
          identity: Effect.succeedSome({ accountId: "user_connect" }),
          clerkToken: Effect.succeed("clerk-token"),
        }),
        Effect.provideService(ClientCapabilities.AnalyticsDevice, {
          enabled: () => enabled,
          id: Effect.gen(function* () {
            reads++;
            enabled = false;
            return yield* Effect.succeedSome("device-1");
          }),
        }),
      );
      const expected = {
        socketUrl: "wss://remote.example.com/ws",
        socketHeaders: { authorization: "Bearer bearer-token" },
      };
      expect(yield* connect).toEqual(expected);
      expect(reads).toBe(0);
      enabled = true;
      expect(yield* connect).toEqual(expected);
      expect(reads).toBe(1);
    }),
  );

  it.effect("resolves direct DPoP WebSocket headers without leaking credentials into the URL", () =>
    Effect.gen(function* () {
      const proofs: Array<{ method: string; url: string; accessToken: string }> = [];
      const connection = yield* resolveDirectDpopWebSocketConnection({
        wsBaseUrl: "wss://remote.example.com/",
        accessToken: "dpop-access-token",
        createProof: (input) => {
          proofs.push(input);
          return Effect.succeed(`direct-dpop-proof-${proofs.length}`);
        },
        connectionMethod: "relay",
      });

      expect(proofs).toEqual([
        {
          method: "GET",
          url: "https://remote.example.com/ws",
          accessToken: "dpop-access-token",
        },
      ]);
      expect(connection).toEqual({
        socketUrl: "wss://remote.example.com/ws?connectionMethod=relay",
        socketHeaders: {
          authorization: "DPoP dpop-access-token",
          dpop: "direct-dpop-proof-1",
        },
      });
    }),
  );
});

const makeDescriptor = (
  environmentId: EnvironmentId,
  protocolVersion: number = ORCHESTRATION_PROTOCOL_VERSION,
): ExecutionEnvironmentDescriptor => ({
  environmentId,
  label: "Remote Box",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.50",
  orchestrationProtocolVersion: protocolVersion,
  capabilities: {
    repositoryIdentity: true,
    wsAckWindow: 4,
    serverSelfUpdate: "boot-service",
  },
});

const makeNoopSession = (): RpcSession.RpcSession => ({
  client: {} as WsRpcProtocolClient,
  initialConfig: Effect.never,
  subscribeServerConfig: () => Stream.never,
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
});

const ticketExpiryIso = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

describe("connection driver & auth fast-path caching and self-healing", () => {
  const makeTestRuntime = Effect.fnUntraced(function* (input: {
    readonly fetchFn: typeof fetch;
    readonly directWebSocketHeaders?: boolean;
    readonly primaryAuth?: ClientCapabilities.PrimaryEnvironmentAuth["Service"];
    readonly credentials?: ReadonlyArray<
      readonly [string, BearerConnectionCredential | DpopConnectionCredential]
    >;
    readonly onConnectSocket: (
      prepared: Parameters<RpcSession.RpcSessionFactory["Service"]["connect"]>[0],
    ) => Effect.Effect<RpcSession.RpcSession, ConnectionTransientError | ConnectionBlockedError>;
  }) {
    const storage = makeInMemoryStorage();
    for (const [id, credential] of input.credentials ?? []) {
      storage.credentials.set(id, credential);
    }
    const platform = yield* makeFakePlatform({ storage });
    const relay = yield* makeFakeRelay();
    const signer = makeFakeDpopSigner("thumbprint-test");
    const httpLayer = RpcHttp.layerRemoteHttpClient(input.fetchFn);
    const platformLayer =
      input.primaryAuth === undefined
        ? platform.makeLayer()
        : Layer.merge(
            platform.makeLayer(),
            Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, input.primaryAuth),
          );
    const relayClientLayer = relay.layerClient.pipe(
      Layer.provide(Layer.merge(signer.layer, httpLayer)),
    );
    const baseDeps = Layer.mergeAll(
      httpLayer,
      platformLayer,
      relayClientLayer,
      signer.layer,
      Layer.succeed(
        RpcSession.RpcSessionFactory,
        RpcSession.RpcSessionFactory.of({ connect: input.onConnectSocket }),
      ),
    );
    const authLayer = RemoteEnvironmentAuthorization.layerWithOptions(
      input.directWebSocketHeaders === true ? { directWebSocketHeaders: true } : {},
    ).pipe(Layer.provideMerge(baseDeps));
    const resolverLayer = ConnectionResolver.layer.pipe(Layer.provideMerge(authLayer));
    const driverLayer = ConnectionDriver.layer.pipe(Layer.provideMerge(resolverLayer));
    return { layer: driverLayer, proofs: signer.proofs, platform };
  });

  it.effect(
    "reuses cached HTTPS descriptor and 5-minute RPC wsTicket on reconnect, then surfaces HTTP 426 on pre-open failure",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-https-fast");
        const httpBaseUrl = "https://box.example.test/";
        const wsBaseUrl = "wss://box.example.test/";
        const connectionId = "bearer:https-fast";
        const entry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({ environmentId: envId, label: "Box", connectionId }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId,
              environmentId: envId,
              label: "Box",
              httpBaseUrl,
              wsBaseUrl,
            }),
          ),
          enabled: true,
        };

        let protocolVersion = ORCHESTRATION_PROTOCOL_VERSION;
        let descriptorFetches = 0;
        let ticketFetches = 0;
        const fetchFn = ((input) => {
          const url = new URL(String(input));
          if (url.pathname === "/.well-known/t3/environment") {
            descriptorFetches += 1;
            return Promise.resolve(Response.json(makeDescriptor(envId, protocolVersion)));
          }
          if (url.pathname === "/api/auth/websocket-ticket/rpc") {
            ticketFetches += 1;
            return Promise.resolve(
              Response.json({
                ticket: `rpc-ticket-${ticketFetches}`,
                expiresAt: ticketExpiryIso(300_000),
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected URL ${url.toString()}`));
        }) satisfies typeof fetch;

        let failSocket = false;
        const { layer } = yield* makeTestRuntime({
          fetchFn,
          credentials: [[connectionId, new BearerConnectionCredential({ token: "tok-1" })]],
          onConnectSocket: () =>
            failSocket
              ? Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "426" }))
              : Effect.succeed(makeNoopSession()),
        });

        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          // Cold connect: 1 descriptor fetch + 1 ticket fetch.
          const first = yield* driver.connect(entry, () => Effect.void);
          expect(first.prepared.descriptor?.capabilities.wsAckWindow).toBe(4);
          expect(descriptorFetches).toBe(1);
          expect(ticketFetches).toBe(1);

          // Warm reconnect within ticket TTL: 0 HTTP RTTs, still provides descriptor.
          const second = yield* driver.connect(entry, () => Effect.void);
          expect(second.prepared.descriptor?.capabilities.wsAckWindow).toBe(4);
          expect(descriptorFetches).toBe(1);
          expect(ticketFetches).toBe(1);

          // Server becomes outdated and rejects /ws with 426: pre-open error path probes descriptor and surfaces serverUpdateRequired.
          protocolVersion = 1;
          failSocket = true;
          const exit = yield* Effect.exit(driver.connect(entry, () => Effect.void));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons[0];
            expect(failure?._tag).toBe("Fail");
            if (failure?._tag === "Fail") {
              expect(failure.error).toMatchObject({
                _tag: "ConnectionBlockedError",
                reason: "unsupported",
                serverUpdateRequired: true,
              });
            }
          }
          expect(descriptorFetches).toBe(2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "always re-verifies plain-HTTP descriptors before sending credentials on multi-route connect (SECURITY.md #6)",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-lan-single-get");
        const lanUrl = "http://192.168.1.55:3773/";
        const altUrl = "http://100.101.102.55:3773/";
        const lanId = "bearer:lan-55";
        const altId = "bearer:alt-55";
        const entry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({
            environmentId: envId,
            label: "LAN Box",
            connectionId: lanId,
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: lanId,
              environmentId: envId,
              label: "LAN Box",
              httpBaseUrl: lanUrl,
              wsBaseUrl: "ws://192.168.1.55:3773/",
            }),
          ),
          alternateRoutes: [
            {
              target: new BearerConnectionTarget({
                environmentId: envId,
                label: "LAN Box",
                connectionId: altId,
              }),
              profile: Option.some(
                new BearerConnectionProfile({
                  connectionId: altId,
                  environmentId: envId,
                  label: "LAN Box",
                  httpBaseUrl: altUrl,
                  wsBaseUrl: "ws://100.101.102.55:3773/",
                }),
              ),
            },
          ],
          enabled: true,
        };

        let lanDescriptorFetches = 0;
        let altDescriptorFetches = 0;
        const fetchFn = ((input) => {
          const url = new URL(String(input));
          if (url.pathname === "/.well-known/t3/environment") {
            if (url.origin === "http://192.168.1.55:3773") lanDescriptorFetches += 1;
            if (url.origin === "http://100.101.102.55:3773") altDescriptorFetches += 1;
            return Promise.resolve(Response.json(makeDescriptor(envId)));
          }
          if (url.pathname === "/api/auth/websocket-ticket/rpc") {
            return Promise.resolve(
              Response.json({
                ticket: "lan-ticket",
                expiresAt: ticketExpiryIso(300_000),
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected URL ${url.toString()}`));
        }) satisfies typeof fetch;

        const { layer } = yield* makeTestRuntime({
          fetchFn,
          credentials: [
            [lanId, new BearerConnectionCredential({ token: "lan-tok" })],
            [altId, new BearerConnectionCredential({ token: "alt-tok" })],
          ],
          onConnectSocket: () => Effect.succeed(makeNoopSession()),
        });

        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          yield* driver.connect(entry, () => Effect.void);
          // Plain-HTTP routes never reuse an earlier tier-check descriptor: checkRoute + resolver both verify.
          expect(lanDescriptorFetches).toBe(2);

          // Second attempt also verifies plain HTTP fresh (never cached across attempts).
          yield* driver.connect(entry, () => Effect.void);
          expect(lanDescriptorFetches).toBe(4);

          // Preflight on a plain-HTTP route (e.g. Tailnet HTTP) also re-verifies before sending credentials.
          altDescriptorFetches = 0;
          const preflightStatus = yield* driver.preflight(entry, entry.alternateRoutes![0]!);
          expect(preflightStatus).toBe("ready");
          expect(altDescriptorFetches).toBe(2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "self-heals direct DPoP with directWebSocketHeaders on pre-open 401 and refreshes Desktop Primary bearer token on 401",
    () =>
      Effect.gen(function* () {
        const dpopEnvId = EnvironmentId.make("env-dpop-direct-headers");
        const dpopConnId = "dpop:direct-1";
        const dpopEntry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({
            environmentId: dpopEnvId,
            label: "DPoP Box",
            connectionId: dpopConnId,
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: dpopConnId,
              environmentId: dpopEnvId,
              label: "DPoP Box",
              httpBaseUrl: "https://dpop-direct.example.test/",
              wsBaseUrl: "wss://dpop-direct.example.test/",
            }),
          ),
          enabled: true,
        };

        const primaryEnvId = EnvironmentId.make("env-primary-refresh");
        const primaryEntry: ConnectionCatalogEntry = {
          target: new PrimaryConnectionTarget({
            environmentId: primaryEnvId,
            label: "Primary",
            httpBaseUrl: "http://127.0.0.1:3773/",
            wsBaseUrl: "ws://127.0.0.1:3773/",
          }),
          profile: Option.none(),
          enabled: true,
        };

        let dpopRenewals = 0;
        const primaryRefreshes: Array<string> = [];
        const fetchFn = ((input, init) => {
          const url = new URL(String(input));
          const headers = new Headers(init?.headers);
          const auth = headers.get("authorization") ?? "";
          if (url.pathname === "/.well-known/t3/environment") {
            const id = url.host.startsWith("127.0.0.1") ? primaryEnvId : dpopEnvId;
            return Promise.resolve(Response.json(makeDescriptor(id)));
          }
          if (url.pathname === "/oauth/token") {
            dpopRenewals += 1;
            return Promise.resolve(
              Response.json({
                access_token: "renewed-dpop-token",
                issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                token_type: "DPoP",
                expires_in: 3600,
                scope: "orchestration:read orchestration:operate",
              }),
            );
          }
          if (url.pathname === "/api/auth/websocket-ticket/rpc") {
            if (auth === "DPoP stale-dpop-token" || auth === "Bearer stale-primary-token") {
              return Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason: "session_expired",
                    traceId: "trace-expired",
                  },
                  { status: 401 },
                ),
              );
            }
            return Promise.resolve(
              Response.json({
                ticket: "fresh-rpc-ticket",
                expiresAt: ticketExpiryIso(300_000),
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected URL ${url.toString()}`));
        }) satisfies typeof fetch;

        const socketCalls: Array<{
          readonly url: string;
          readonly headers: Readonly<Record<string, string>> | undefined;
        }> = [];
        const { layer } = yield* makeTestRuntime({
          fetchFn,
          directWebSocketHeaders: true,
          credentials: [
            [
              dpopConnId,
              new DpopConnectionCredential({
                accessToken: "stale-dpop-token",
                expiresAtEpochMs: 3_600_000,
              }),
            ],
          ],
          primaryAuth: ClientCapabilities.PrimaryEnvironmentAuth.of({
            bearerToken: Effect.succeedSome("stale-primary-token"),
            refreshBearerToken: (rejectedToken) =>
              Effect.sync(() => {
                primaryRefreshes.push(rejectedToken);
                return Option.some("refreshed-primary-token");
              }),
          }),
          onConnectSocket: (prepared) => {
            socketCalls.push({ url: prepared.socketUrl, headers: prepared.socketHeaders });
            const auth = prepared.socketHeaders?.authorization;
            if (auth === "DPoP stale-dpop-token" || auth === "Bearer stale-primary-token") {
              return Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "401 upgrade" }),
              );
            }
            return Effect.succeed(makeNoopSession());
          },
        });

        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          const dpopLease = yield* driver.connect(dpopEntry, () => Effect.void);
          expect(dpopRenewals).toBe(1);
          expect(dpopLease.prepared.httpAuthorization).toMatchObject({
            _tag: "Dpop",
            accessToken: "renewed-dpop-token",
          });
          expect(socketCalls[0]?.headers?.authorization).toBe("DPoP stale-dpop-token");
          expect(socketCalls[0]?.headers?.dpop).toBeDefined();

          const primaryLease = yield* driver.connect(primaryEntry, () => Effect.void);
          expect(primaryRefreshes).toEqual(["stale-primary-token"]);
          expect(primaryLease.prepared.httpAuthorization).toEqual({
            _tag: "Bearer",
            token: "refreshed-primary-token",
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "preserves transient refresh/dial errors and HTTP 426 unsupported on Desktop Primary 401 self-healing",
    () =>
      Effect.gen(function* () {
        const primaryEnvId = EnvironmentId.make("env-primary-transient");
        const primaryEntry: ConnectionCatalogEntry = {
          target: new PrimaryConnectionTarget({
            environmentId: primaryEnvId,
            label: "Primary",
            httpBaseUrl: "http://127.0.0.1:3773/",
            wsBaseUrl: "ws://127.0.0.1:3773/",
          }),
          profile: Option.none(),
          enabled: true,
        };

        let mode: "refresh-transient" | "dial-transient" | "unsupported" = "refresh-transient";
        let protocolVersion = ORCHESTRATION_PROTOCOL_VERSION;
        const fetchFn = ((input, init) => {
          const url = new URL(String(input));
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          if (url.pathname === "/.well-known/t3/environment") {
            return Promise.resolve(Response.json(makeDescriptor(primaryEnvId, protocolVersion)));
          }
          if (url.pathname === "/api/auth/websocket-ticket/rpc") {
            if (auth === "Bearer stale-primary-token") {
              return Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason: "session_expired",
                    traceId: "trace-primary-401",
                  },
                  { status: 401 },
                ),
              );
            }
            return Promise.resolve(
              Response.json({
                ticket: "fresh-primary-ticket",
                expiresAt: ticketExpiryIso(300_000),
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected URL ${url.toString()}`));
        }) satisfies typeof fetch;

        const { layer } = yield* makeTestRuntime({
          fetchFn,
          directWebSocketHeaders: true,
          primaryAuth: ClientCapabilities.PrimaryEnvironmentAuth.of({
            bearerToken: Effect.succeedSome("stale-primary-token"),
            refreshBearerToken: () => {
              if (mode === "refresh-transient") {
                return Effect.fail(
                  new ConnectionTransientError({
                    reason: "remote-unavailable",
                    detail: "desktop IPC restarting",
                  }),
                );
              }
              if (mode === "unsupported") {
                protocolVersion = 1;
              }
              return Effect.succeedSome("refreshed-primary-token");
            },
          }),
          onConnectSocket: () =>
            Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "ws down" })),
        });

        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;

          mode = "refresh-transient";
          protocolVersion = ORCHESTRATION_PROTOCOL_VERSION;
          const refreshErr = yield* driver
            .connect(primaryEntry, () => Effect.void)
            .pipe(Effect.flip);
          expect(refreshErr).toMatchObject({
            _tag: "ConnectionTransientError",
            reason: "remote-unavailable",
          });

          mode = "dial-transient";
          protocolVersion = ORCHESTRATION_PROTOCOL_VERSION;
          const dialErr = yield* driver.connect(primaryEntry, () => Effect.void).pipe(Effect.flip);
          expect(dialErr).toMatchObject({
            _tag: "ConnectionTransientError",
            reason: "transport",
          });

          mode = "unsupported";
          protocolVersion = ORCHESTRATION_PROTOCOL_VERSION;
          const compatErr = yield* driver
            .connect(primaryEntry, () => Effect.void)
            .pipe(Effect.flip);
          expect(compatErr).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "unsupported",
            serverUpdateRequired: true,
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "probes descriptor before ws-ticket on pre-open failure so ticket errors never mask HTTP 426 serverUpdateRequired",
    () =>
      Effect.gen(function* () {
        const bearerEnvId = EnvironmentId.make("env-426-ticket");
        const bearerConnId = "bearer:426-ticket";
        const bearerEntry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({
            environmentId: bearerEnvId,
            label: "Downgraded Bearer",
            connectionId: bearerConnId,
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: bearerConnId,
              environmentId: bearerEnvId,
              label: "Downgraded Bearer",
              httpBaseUrl: "https://downgraded-bearer.example.test/",
              wsBaseUrl: "wss://downgraded-bearer.example.test/",
            }),
          ),
          enabled: true,
        };

        const dpopEnvId = EnvironmentId.make("env-426-dpop");
        const dpopConnId = "dpop:426-direct";
        const dpopEntry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({
            environmentId: dpopEnvId,
            label: "Downgraded DPoP",
            connectionId: dpopConnId,
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: dpopConnId,
              environmentId: dpopEnvId,
              label: "Downgraded DPoP",
              httpBaseUrl: "https://downgraded-dpop.example.test/",
              wsBaseUrl: "wss://downgraded-dpop.example.test/",
            }),
          ),
          enabled: true,
        };

        let downgraded = false;
        let ticketRequestsAfterDowngrade = 0;
        const fetchFn = ((input) => {
          const url = new URL(String(input));
          const envId = url.hostname.includes("dpop") ? dpopEnvId : bearerEnvId;
          if (url.pathname === "/.well-known/t3/environment") {
            return Promise.resolve(
              Response.json(makeDescriptor(envId, downgraded ? 1 : ORCHESTRATION_PROTOCOL_VERSION)),
            );
          }
          if (url.pathname.startsWith("/api/auth/websocket-ticket")) {
            if (downgraded) {
              ticketRequestsAfterDowngrade += 1;
              return Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason: "session_revoked",
                    traceId: "trace-masked-401",
                  },
                  { status: 401 },
                ),
              );
            }
            return Promise.resolve(
              Response.json({
                ticket: "cached-rpc-ticket",
                expiresAt: ticketExpiryIso(300_000),
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected URL ${url.toString()}`));
        }) satisfies typeof fetch;

        let failMode: "none" | "transport" | "unsupported-config" = "none";
        const bearerRuntime = yield* makeTestRuntime({
          fetchFn,
          credentials: [[bearerConnId, new BearerConnectionCredential({ token: "tok-1" })]],
          onConnectSocket: () =>
            failMode === "transport"
              ? Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "426" }))
              : failMode === "unsupported-config"
                ? Effect.fail(
                    new ConnectionBlockedError({
                      reason: "unsupported",
                      detail: "Server sent an incompatible server configuration.",
                    }),
                  )
                : Effect.succeed(makeNoopSession()),
        });

        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          yield* driver.connect(bearerEntry, () => Effect.void);
          downgraded = true;
          failMode = "transport";
          const err = yield* driver.connect(bearerEntry, () => Effect.void).pipe(Effect.flip);
          expect(err).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "unsupported",
            serverUpdateRequired: true,
          });
          expect(ticketRequestsAfterDowngrade).toBe(0);

          // Re-warm with compatible server, then downgrade so initialConfig fails schema decode:
          // driver evicts cached descriptor and surfaces serverUpdateRequired instead of generic unsupported.
          downgraded = false;
          failMode = "none";
          yield* driver.connect(bearerEntry, () => Effect.void);
          downgraded = true;
          failMode = "unsupported-config";
          const configErr = yield* driver.connect(bearerEntry, () => Effect.void).pipe(Effect.flip);
          expect(configErr).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "unsupported",
            serverUpdateRequired: true,
          });
          expect(ticketRequestsAfterDowngrade).toBe(0);
        }).pipe(Effect.provide(bearerRuntime.layer));

        downgraded = false;
        let failSocket = false;
        const dpopRuntime = yield* makeTestRuntime({
          fetchFn,
          directWebSocketHeaders: true,
          credentials: [
            [
              dpopConnId,
              new DpopConnectionCredential({
                accessToken: "valid-dpop-token",
                expiresAtEpochMs: 3_600_000,
              }),
            ],
          ],
          onConnectSocket: () =>
            failSocket
              ? Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "426" }))
              : Effect.succeed(makeNoopSession()),
        });

        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          yield* driver.connect(dpopEntry, () => Effect.void);
          downgraded = true;
          failSocket = true;
          const err = yield* driver.connect(dpopEntry, () => Effect.void).pipe(Effect.flip);
          expect(err).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "unsupported",
            serverUpdateRequired: true,
          });
          expect(ticketRequestsAfterDowngrade).toBe(0);
        }).pipe(Effect.provide(dpopRuntime.layer));
      }),
  );

  it.effect(
    "eagerly evicts DPoP caches on credentials-changed, caps wsTicket cache at 64, normalizes checkedDescriptors, and excludes manual loopback Bearer from checkHost caching",
    () =>
      Effect.gen(function* () {
        const dpopEnvId = EnvironmentId.make("env-dpop-evict");
        const dpopConnId = "dpop:evict-1";
        const dpopUrl = "https://dpop-evict.example.test/";
        const loopbackBearerEnvId = EnvironmentId.make("env-loopback-bearer");
        const primaryLoopbackEnvId = EnvironmentId.make("env-loopback-primary");

        let dpopDescriptorFetches = 0;
        let dpopTicketFetches = 0;
        let bearerTicketFetchesByHost = new Map<string, number>();
        let loopbackBearerDescriptorFetches = 0;
        let primaryLoopbackDescriptorFetches = 0;

        const fetchFn = ((input) => {
          const url = new URL(String(input));
          if (url.pathname === "/.well-known/t3/environment") {
            if (url.origin === "https://dpop-evict.example.test") {
              dpopDescriptorFetches += 1;
              return Promise.resolve(Response.json(makeDescriptor(dpopEnvId)));
            }
            if (url.origin === "http://127.0.0.1:4101") {
              loopbackBearerDescriptorFetches += 1;
              return Promise.resolve(Response.json(makeDescriptor(loopbackBearerEnvId)));
            }
            if (url.origin === "http://127.0.0.1:4102") {
              primaryLoopbackDescriptorFetches += 1;
              return Promise.resolve(Response.json(makeDescriptor(primaryLoopbackEnvId)));
            }
            const hostIndex = url.hostname.split(".")[0]!;
            return Promise.resolve(
              Response.json(makeDescriptor(EnvironmentId.make(`env-cap-${hostIndex}`))),
            );
          }
          if (url.pathname === "/api/auth/websocket-ticket/rpc") {
            if (url.origin === "https://dpop-evict.example.test") {
              dpopTicketFetches += 1;
              return Promise.resolve(
                Response.json({
                  ticket: `dpop-ticket-${dpopTicketFetches}`,
                  expiresAt: ticketExpiryIso(300_000),
                }),
              );
            }
            const count = (bearerTicketFetchesByHost.get(url.origin) ?? 0) + 1;
            bearerTicketFetchesByHost.set(url.origin, count);
            return Promise.resolve(
              Response.json({
                ticket: `cap-ticket-${url.hostname}-${count}`,
                expiresAt: ticketExpiryIso(300_000),
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected URL ${url.toString()}`));
        }) satisfies typeof fetch;

        const { layer, platform } = yield* makeTestRuntime({
          fetchFn,
          credentials: [
            [
              dpopConnId,
              new DpopConnectionCredential({
                accessToken: "dpop-access-token",
                expiresAtEpochMs: 3_600_000,
              }),
            ],
          ],
          onConnectSocket: () => Effect.succeed(makeNoopSession()),
        });

        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const driver = yield* ConnectionDriver.ConnectionDriver;

          // Warm DPoP cache (descriptor + ticket), confirm cache hit, then emit credentials-changed.
          yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: dpopEnvId,
            connectionId: dpopConnId,
            httpBaseUrl: dpopUrl,
            wsBaseUrl: "wss://dpop-evict.example.test/",
            fastPath: true,
          });
          yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: dpopEnvId,
            connectionId: dpopConnId,
            httpBaseUrl: dpopUrl,
            wsBaseUrl: "wss://dpop-evict.example.test/",
            fastPath: true,
          });
          expect(dpopDescriptorFetches).toBe(1);
          expect(dpopTicketFetches).toBe(1);

          yield* platform.emitWakeup("credentials-changed");
          yield* TestClock.adjust("1 millis");

          // After eager sign-out eviction, both descriptor and ticket must be re-fetched.
          yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: dpopEnvId,
            connectionId: dpopConnId,
            httpBaseUrl: dpopUrl,
            wsBaseUrl: "wss://dpop-evict.example.test/",
            fastPath: true,
          });
          expect(dpopDescriptorFetches).toBe(2);
          expect(dpopTicketFetches).toBe(2);

          // checkedDescriptors normalizes trailing slashes and clears on evictConnectionCaches.
          yield* remote.rememberCheckedDescriptor(
            "http://127.0.0.1:4102",
            Option.some(makeDescriptor(primaryLoopbackEnvId)),
            true,
          );
          yield* remote.evictConnectionCaches!({ httpBaseUrl: "http://127.0.0.1:4102/" });
          yield* remote.authorizeBearer({
            expectedEnvironmentId: primaryLoopbackEnvId,
            httpBaseUrl: "http://127.0.0.1:4102/",
            wsBaseUrl: "ws://127.0.0.1:4102/",
            bearerToken: "primary-tok",
            connectionMethod: "direct",
          });
          expect(primaryLoopbackDescriptorFetches).toBe(1);

          // checkHost caches checkedDescriptors for PrimaryConnectionTarget loopback, NOT manual Bearer loopback (ssh -L).
          yield* driver.checkHost({
            environmentId: primaryLoopbackEnvId,
            label: "Primary",
            httpBaseUrl: "http://127.0.0.1:4102/",
            socketUrl: "ws://127.0.0.1:4102/ws",
            httpAuthorization: null,
            target: new PrimaryConnectionTarget({
              environmentId: primaryLoopbackEnvId,
              label: "Primary",
              httpBaseUrl: "http://127.0.0.1:4102/",
              wsBaseUrl: "ws://127.0.0.1:4102/",
            }),
          });
          yield* remote.authorizeBearer({
            expectedEnvironmentId: primaryLoopbackEnvId,
            httpBaseUrl: "http://127.0.0.1:4102",
            wsBaseUrl: "ws://127.0.0.1:4102",
            bearerToken: "primary-tok",
            connectionMethod: "direct",
          });
          // 1 initial + 1 checkHost + 0 duplicate in authorizeBearer = 2.
          expect(primaryLoopbackDescriptorFetches).toBe(2);

          yield* driver.checkHost({
            environmentId: loopbackBearerEnvId,
            label: "SSH Forward",
            httpBaseUrl: "http://127.0.0.1:4101/",
            socketUrl: "ws://127.0.0.1:4101/ws",
            httpAuthorization: null,
            target: new BearerConnectionTarget({
              environmentId: loopbackBearerEnvId,
              label: "SSH Forward",
              connectionId: "bearer:ssh-forward",
            }),
          });
          yield* remote.authorizeBearer({
            expectedEnvironmentId: loopbackBearerEnvId,
            httpBaseUrl: "http://127.0.0.1:4101/",
            wsBaseUrl: "ws://127.0.0.1:4101/",
            bearerToken: "forward-tok",
            connectionMethod: "direct",
          });
          // 1 checkHost + 1 fresh verify in authorizeBearer = 2 (not cached).
          expect(loopbackBearerDescriptorFetches).toBe(2);

          // Caching 65 unexpired tickets evicts the oldest entry (cap = 64).
          for (let i = 0; i < 65; i += 1) {
            const origin = `https://host-${i}.example.test`;
            yield* remote.authorizeBearer({
              expectedEnvironmentId: EnvironmentId.make(`env-cap-host-${i}`),
              httpBaseUrl: `${origin}/`,
              wsBaseUrl: `wss://host-${i}.example.test/`,
              bearerToken: `tok-${i}`,
              connectionMethod: "direct",
              fastPath: true,
            });
          }
          expect(bearerTicketFetchesByHost.get("https://host-0.example.test")).toBe(1);
          expect(bearerTicketFetchesByHost.get("https://host-64.example.test")).toBe(1);

          // Entry 64 is still cached; entry 0 was evicted and must re-mint.
          yield* remote.authorizeBearer({
            expectedEnvironmentId: EnvironmentId.make("env-cap-host-64"),
            httpBaseUrl: "https://host-64.example.test/",
            wsBaseUrl: "wss://host-64.example.test/",
            bearerToken: "tok-64",
            connectionMethod: "direct",
            fastPath: true,
          });
          yield* remote.authorizeBearer({
            expectedEnvironmentId: EnvironmentId.make("env-cap-host-0"),
            httpBaseUrl: "https://host-0.example.test/",
            wsBaseUrl: "wss://host-0.example.test/",
            bearerToken: "tok-0",
            connectionMethod: "direct",
            fastPath: true,
          });
          expect(bearerTicketFetchesByHost.get("https://host-64.example.test")).toBe(1);
          expect(bearerTicketFetchesByHost.get("https://host-0.example.test")).toBe(2);
        }).pipe(Effect.provide(layer));
      }),
  );
});
