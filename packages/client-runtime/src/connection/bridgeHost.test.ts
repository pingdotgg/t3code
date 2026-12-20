import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  SSH_BRIDGE_AUTH_HEADER,
  SSH_BRIDGE_AUTH_STATUS_HEADER,
  SSH_BRIDGE_TICKET_QUERY_PARAM,
  SshBridgeId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import {
  ClientPresentation,
  CloudSession,
  PrimaryEnvironmentAuth,
  RelayDeviceIdentity,
  SshEnvironmentGateway,
} from "../platform/capabilities.ts";
import * as DpopProof from "../relay/dpopProof.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { NOISE_PREVIEW_ORIGIN, previewPdfAssetUrl } from "@t3tools/shared/preview";
import { resolveDeviceHubAccess } from "../state/deviceHubAccess.ts";
import { createPreviewTunnelUrlReader } from "../state/previewTunnel.ts";
import { webhookAddress } from "../webhookAddress.ts";
import {
  hostTransportIdentity,
  type LiveSshBridgeHost,
  prepareBridgeTransport,
  sameHostTransport,
  SshBridgeHostGateway,
} from "./bridgeHost.ts";
import {
  BearerConnectionCredential,
  BridgedConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  BearerConnectionTarget,
  BridgedConnectionTarget,
  ConnectionBlockedError,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as ConnectionResolver from "./resolver.ts";

const VIA_ENV_ID = EnvironmentId.make("env-host-a");
const TARGET_ENV_ID = EnvironmentId.make("env-host-b");
const BRIDGE_ID = SshBridgeId.make("bridge_1234");
const BRIDGE_CONNECTION_ID = "bridge:env-host-a:bridge_1234";

const hostBDescriptor = {
  environmentId: TARGET_ENV_ID,
  label: "Host B",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: { repositoryIdentity: true },
} as const;

const makeResolverTestLayer = (input: {
  readonly baseHttpClient: HttpClient.HttpClient;
  readonly host: LiveSshBridgeHost;
  readonly credentials: ReadonlyMap<string, ConnectionCredential>;
}) => {
  const tokens = new Map<EnvironmentId, TokenStore.RemoteDpopAccessToken>();
  const dpopSignerLayer = DpopProof.layerSigner({
    keyStore: "indexed-db",
    loadOrCreateKey: Effect.succeed({
      publicJwk: {
        kty: "EC",
        crv: "P-256",
        x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        y: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      },
      sign: () => Effect.succeed(new Uint8Array(64)),
    }),
  }).pipe(Layer.provide(Digest.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto));
  const httpLayer = Layer.succeed(HttpClient.HttpClient, input.baseHttpClient);
  const managedRelayLayer = ManagedRelay.layer({
    relayUrl: "",
    clientId: "t3-web",
  }).pipe(Layer.provide(dpopSignerLayer), Layer.provide(httpLayer));
  const credentialLayer = Layer.succeed(
    ConnectionCredentialStore.ConnectionCredentialStore,
    ConnectionCredentialStore.make({
      get: (id) => Effect.succeed(Option.fromUndefinedOr(input.credentials.get(id))),
      put: () => Effect.void,
      remove: () => Effect.void,
    }),
  );
  const profileLayer = Layer.succeed(
    ConnectionProfileStore.ConnectionProfileStore,
    ConnectionProfileStore.make({
      get: () => Effect.succeedNone,
      put: () => Effect.void,
      remove: () => Effect.void,
    }),
  );
  const authDeps = Layer.mergeAll(
    managedRelayLayer,
    dpopSignerLayer,
    credentialLayer,
    Layer.succeed(CloudSession, {
      identity: Effect.succeedSome({ accountId: "acct-test" }),
      clerkToken: Effect.succeed("clerk-test"),
    }),
    Layer.succeed(RelayDeviceIdentity, {
      deviceId: Effect.succeedSome("device-test"),
    }),
    Layer.succeed(
      ClientPresentation,
      ClientPresentation.of({
        metadata: { label: "T3 Code Test", deviceType: "desktop", os: "test" },
      }),
    ),
    Layer.succeed(
      TokenStore.RemoteDpopAccessTokenStore,
      TokenStore.make({
        get: (id) => Effect.succeed(Option.fromUndefinedOr(tokens.get(id))),
        put: (token) => Effect.sync(() => void tokens.set(token.environmentId, token)),
        remove: (id) => Effect.sync(() => void tokens.delete(id)),
      }),
    ),
  ).pipe(Layer.provideMerge(httpLayer));
  const remoteAuthLayer = RemoteEnvironmentAuthorization.layerWithOptions().pipe(
    Layer.provide(authDeps),
  );
  return ConnectionResolver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        credentialLayer,
        profileLayer,
        remoteAuthLayer,
        Layer.succeed(PrimaryEnvironmentAuth, { bearerToken: Effect.succeedNone }),
        Layer.succeed(
          SshEnvironmentGateway,
          SshEnvironmentGateway.of({
            provision: () =>
              Effect.fail(
                new ConnectionBlockedError({
                  reason: "configuration",
                  detail: "Direct SSH connections are unavailable in this runtime.",
                }),
              ),
            prepare: () =>
              Effect.fail(
                new ConnectionBlockedError({
                  reason: "configuration",
                  detail: "Direct SSH connections are unavailable in this runtime.",
                }),
              ),
            disconnect: () => Effect.void,
          }),
        ),
        Layer.succeed(SshBridgeHostGateway, {
          getHost: (viaEnvironmentId) =>
            Effect.succeed(viaEnvironmentId === VIA_ENV_ID ? input.host : null),
        }),
      ).pipe(Layer.provideMerge(httpLayer)),
    ),
  );
};

const makeBridgedCatalogEntry = (): ConnectionCatalogEntry => {
  const target = new BridgedConnectionTarget({
    environmentId: TARGET_ENV_ID,
    label: "Host B",
    connectionId: BRIDGE_CONNECTION_ID,
  });
  return {
    target,
    profile: Option.some(
      new BridgedConnectionProfile({
        connectionId: BRIDGE_CONNECTION_ID,
        environmentId: TARGET_ENV_ID,
        label: "Host B",
        viaEnvironmentId: VIA_ENV_ID,
        viaLabel: "Host A",
        bridgeId: BRIDGE_ID,
      }),
    ),
    enabled: true,
    alternateRoutes: [],
  };
};

describe("prepareBridgeTransport", () => {
  it.effect(
    "uses mediaOrigins.bridge for Desktop/Android Noise and rejects missing bridge origin",
    () =>
      Effect.gen(function* () {
        const baseHttpClient = HttpClient.make((req) =>
          Effect.succeed(HttpClientResponse.fromWeb(req, new Response("ok", { status: 200 }))),
        );
        const ready = yield* prepareBridgeTransport({
          viaEnvironmentId: VIA_ENV_ID,
          viaLabel: "Host A",
          bridgeId: BRIDGE_ID,
          baseHttpClient,
          host: {
            prepared: {
              environmentId: VIA_ENV_ID,
              label: "Host A",
              httpBaseUrl: "t3noise://environment",
              socketUrl: "t3noise://environment",
              httpAuthorization: null,
              transport: "noise",
              target: new BearerConnectionTarget({
                environmentId: VIA_ENV_ID,
                label: "Host A",
                connectionId: "conn-a",
              }),
              mediaOrigins: {
                asset: "http://127.0.0.1:4567/asset-uuid",
                device: "http://127.0.0.1:4567/device-uuid",
                browser: "http://127.0.0.1:4567/browser-uuid",
                tunnel: "http://127.0.0.1:4567/tunnel-uuid",
                bridge: "http://127.0.0.1:4567/bridge-uuid",
              },
            },
            session: { client: {} } as never,
          },
        });
        expect(ready.isNoise).toBe(true);
        expect(ready.httpBaseUrl).toBe(
          "http://127.0.0.1:4567/bridge-uuid/api/ssh-bridge/bridge_1234",
        );
        expect(ready.mediaOrigins?.asset).toBe(ready.httpBaseUrl);
        expect(ready.bridgeAuth.assetBaseUrl).toBe(ready.httpBaseUrl);

        const missingBridgeOrigin = yield* prepareBridgeTransport({
          viaEnvironmentId: VIA_ENV_ID,
          viaLabel: "Host A",
          bridgeId: BRIDGE_ID,
          baseHttpClient,
          host: {
            prepared: {
              environmentId: VIA_ENV_ID,
              label: "Host A",
              httpBaseUrl: "t3noise://environment",
              socketUrl: "t3noise://environment",
              httpAuthorization: null,
              transport: "noise",
              target: new BearerConnectionTarget({
                environmentId: VIA_ENV_ID,
                label: "Host A",
                connectionId: "conn-a",
              }),
              mediaOrigins: {
                asset: "http://127.0.0.1:4567/asset-uuid",
                device: "http://127.0.0.1:4567/device-uuid",
                browser: "http://127.0.0.1:4567/browser-uuid",
                tunnel: "http://127.0.0.1:4567/tunnel-uuid",
              },
            },
            session: { client: {} } as never,
          },
        }).pipe(Effect.result);
        expect(missingBridgeOrigin._tag).toBe("Failure");
      }),
  );

  it.effect(
    "only refreshes outer bridge tickets on marked 401s and updates assetBaseUrl live",
    () =>
      Effect.gen(function* () {
        let issueCount = 0;
        const seenAuthHeaders: Array<string | undefined> = [];
        let responseMode: "inner-401" | "outer-401-once" | "ok" = "inner-401";

        const baseHttpClient = HttpClient.make((req) => {
          seenAuthHeaders.push(req.headers[SSH_BRIDGE_AUTH_HEADER]);
          if (responseMode === "inner-401") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(req, new Response("inner b 401", { status: 401 })),
            );
          }
          if (responseMode === "outer-401-once") {
            responseMode = "ok";
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                new Response("outer a 401", {
                  status: 401,
                  headers: { [SSH_BRIDGE_AUTH_STATUS_HEADER]: "invalid" },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(req, new Response("ok", { status: 200 })),
          );
        });

        const transport = yield* prepareBridgeTransport({
          viaEnvironmentId: VIA_ENV_ID,
          viaLabel: "Host A",
          bridgeId: BRIDGE_ID,
          baseHttpClient,
          host: {
            prepared: {
              environmentId: VIA_ENV_ID,
              label: "Host A",
              httpBaseUrl: "https://host-a.example.com",
              socketUrl: "wss://host-a.example.com/ws",
              httpAuthorization: null,
              target: new BearerConnectionTarget({
                environmentId: VIA_ENV_ID,
                label: "Host A",
                connectionId: "conn-a",
              }),
            },
            session: {
              client: {
                [WS_METHODS.sshEnvironmentsIssueBridgeTicket]: () => {
                  issueCount += 1;
                  return Effect.succeed({
                    bridgeId: BRIDGE_ID,
                    environmentId: null,
                    apiTicket: `api-ticket-${issueCount}`,
                    apiExpiresAt: DateTime.makeUnsafe("2099-01-01T00:05:00.000Z"),
                    assetTicket: `asset-ticket-${issueCount}`,
                    assetExpiresAt: DateTime.makeUnsafe("2099-01-01T01:00:00.000Z"),
                  });
                },
              },
            } as never,
          },
        });

        expect(issueCount).toBe(1);
        expect(transport.bridgeAuth.assetBaseUrl).toBe(
          "https://host-a.example.com/api/ssh-bridge/bridge_1234/a/asset-ticket-1",
        );

        // Inner Host B 401 (no x-t3-bridge-auth header) must NOT refresh tickets or retry.
        const inner401 = yield* transport.httpClient.execute(
          HttpClientRequest.get(`${transport.httpBaseUrl}/api/auth/session`),
        );
        expect(inner401.status).toBe(401);
        expect(issueCount).toBe(1);
        expect(seenAuthHeaders).toEqual(["Bearer api-ticket-1"]);

        // Outer Host A 401 (x-t3-bridge-auth: invalid) refreshes once, retries, and rotates assetBaseUrl.
        responseMode = "outer-401-once";
        const recovered = yield* transport.httpClient.execute(
          HttpClientRequest.get(`${transport.httpBaseUrl}/api/auth/session`),
        );
        expect(recovered.status).toBe(200);
        expect(issueCount).toBe(2);
        expect(seenAuthHeaders).toEqual([
          "Bearer api-ticket-1",
          "Bearer api-ticket-1",
          "Bearer api-ticket-2",
        ]);
        expect(transport.bridgeAuth.assetBaseUrl).toBe(
          "https://host-a.example.com/api/ssh-bridge/bridge_1234/a/asset-ticket-2",
        );
      }),
  );

  it.effect(
    "prefixes Web browser Noise fetch and WebSocket paths with /api/ssh-bridge/:bridgeId",
    () =>
      Effect.gen(function* () {
        const fetchedUrls: Array<string> = [];
        const openedSocketUrls: Array<string> = [];
        const baseHttpClient = HttpClient.make((req) =>
          Effect.succeed(HttpClientResponse.fromWeb(req, new Response("unused", { status: 500 }))),
        );
        const transport = yield* prepareBridgeTransport({
          viaEnvironmentId: VIA_ENV_ID,
          viaLabel: "Host A",
          bridgeId: BRIDGE_ID,
          baseHttpClient,
          host: {
            prepared: {
              environmentId: VIA_ENV_ID,
              label: "Host A",
              httpBaseUrl: "t3noise://environment",
              socketUrl: "t3noise://environment",
              httpAuthorization: null,
              transport: "noise",
              target: new BearerConnectionTarget({
                environmentId: VIA_ENV_ID,
                label: "Host A",
                connectionId: "conn-a",
              }),
              browserMedia: {
                fetch: async (url) => {
                  fetchedUrls.push(url);
                  return new Response('{"ok":true}', {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  });
                },
                openSocket: (url) => {
                  openedSocketUrls.push(url);
                  return {} as never;
                },
              },
            },
            session: { client: {} } as never,
          },
        });

        expect(transport.isNoise).toBe(true);
        expect(transport.browserMedia).toBeDefined();
        const res = yield* transport.httpClient.execute(
          HttpClientRequest.get(`${transport.httpBaseUrl}/.well-known/t3/environment`),
        );
        expect(res.status).toBe(200);
        yield* Effect.promise(() => transport.browserMedia!.fetch("/api/assets/tok/a.png"));
        transport.bridgeAuth.openBrowserSocket?.("/ws?wsTicket=abc");
        expect(fetchedUrls).toEqual([
          "https://noise.invalid/api/ssh-bridge/bridge_1234/.well-known/t3/environment",
          "https://noise.invalid/api/ssh-bridge/bridge_1234/api/assets/tok/a.png",
        ]);
        expect(openedSocketUrls).toEqual([
          "wss://noise.invalid/api/ssh-bridge/bridge_1234/ws?wsTicket=abc",
        ]);
      }),
  );
});

describe("ConnectionResolver + RemoteEnvironmentAuthorization over SSH bridge", () => {
  it.effect(
    "routes descriptor and websocket-ticket requests through transport.httpClient for direct HTTP bridges",
    () =>
      Effect.gen(function* () {
        const seenRequests: Array<{
          readonly method: string;
          readonly path: string;
          readonly bridgeAuth: string | undefined;
          readonly auth: string | undefined;
        }> = [];

        const baseHttpClient = HttpClient.make((req) => {
          const parsed = new URL(req.url);
          const bridgeAuth = req.headers[SSH_BRIDGE_AUTH_HEADER];
          const auth = req.headers.authorization;
          seenRequests.push({
            method: req.method,
            path: parsed.pathname,
            bridgeAuth,
            auth,
          });
          if (bridgeAuth !== "Bearer api-ticket-1") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                new Response("missing outer bridge auth", {
                  status: 401,
                  headers: { [SSH_BRIDGE_AUTH_STATUS_HEADER]: "invalid" },
                }),
              ),
            );
          }
          if (parsed.pathname === "/api/ssh-bridge/bridge_1234/.well-known/t3/environment") {
            return Effect.succeed(HttpClientResponse.fromWeb(req, Response.json(hostBDescriptor)));
          }
          if (parsed.pathname === "/api/ssh-bridge/bridge_1234/api/auth/websocket-ticket/rpc") {
            expect(auth).toBe("Bearer host-b-token");
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                Response.json({
                  ticket: "ws-ticket-b",
                  expiresAt: "2099-01-01T00:05:00.000Z",
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(req, new Response("unexpected", { status: 404 })),
          );
        });

        const host: LiveSshBridgeHost = {
          prepared: {
            environmentId: VIA_ENV_ID,
            label: "Host A",
            httpBaseUrl: "https://host-a.example.com",
            socketUrl: "wss://host-a.example.com/ws",
            httpAuthorization: null,
            target: new BearerConnectionTarget({
              environmentId: VIA_ENV_ID,
              label: "Host A",
              connectionId: "conn-a",
            }),
          },
          session: {
            client: {
              [WS_METHODS.sshEnvironmentsIssueBridgeTicket]: () =>
                Effect.succeed({
                  bridgeId: BRIDGE_ID,
                  environmentId: TARGET_ENV_ID,
                  apiTicket: "api-ticket-1",
                  apiExpiresAt: DateTime.makeUnsafe("2099-01-01T00:05:00.000Z"),
                  assetTicket: "asset-ticket-1",
                  assetExpiresAt: DateTime.makeUnsafe("2099-01-01T01:00:00.000Z"),
                }),
            },
          } as never,
        };

        const layer = makeResolverTestLayer({
          baseHttpClient,
          host,
          credentials: new Map([
            [BRIDGE_CONNECTION_ID, new BearerConnectionCredential({ token: "host-b-token" })],
          ]),
        });

        const prepared = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.flatMap((resolver) => resolver.prepare(makeBridgedCatalogEntry())),
          Effect.provide(layer),
        );

        expect(seenRequests.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
          "GET /api/ssh-bridge/bridge_1234/.well-known/t3/environment",
          "POST /api/ssh-bridge/bridge_1234/api/auth/websocket-ticket/rpc",
        ]);
        expect(seenRequests.every((entry) => entry.bridgeAuth === "Bearer api-ticket-1")).toBe(
          true,
        );
        const socketUrl = new URL(prepared.socketUrl);
        expect(socketUrl.pathname).toBe("/api/ssh-bridge/bridge_1234/ws");
        expect(socketUrl.searchParams.get("wsTicket")).toBe("ws-ticket-b");
        expect(socketUrl.searchParams.get(SSH_BRIDGE_TICKET_QUERY_PARAM)).toBe("api-ticket-1");
        expect(prepared.bridgeAuth?.assetBaseUrl).toBe(
          "https://host-a.example.com/api/ssh-bridge/bridge_1234/a/asset-ticket-1",
        );
      }),
  );

  it.effect(
    "routes descriptor and websocket-ticket requests through browserMedia without calling base HttpClient",
    () =>
      Effect.gen(function* () {
        let baseHttpCalls = 0;
        const baseHttpClient = HttpClient.make((req) => {
          baseHttpCalls += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(req, new Response("base client forbidden", { status: 500 })),
          );
        });

        const fetched: Array<{
          readonly url: string;
          readonly method: string;
          readonly auth: string | null;
        }> = [];
        const host: LiveSshBridgeHost = {
          prepared: {
            environmentId: VIA_ENV_ID,
            label: "Host A",
            httpBaseUrl: "t3noise://environment",
            socketUrl: "t3noise://environment",
            httpAuthorization: null,
            transport: "noise",
            target: new BearerConnectionTarget({
              environmentId: VIA_ENV_ID,
              label: "Host A",
              connectionId: "conn-a",
            }),
            browserMedia: {
              fetch: async (url, init) => {
                const headers = new Headers(init?.headers);
                fetched.push({
                  url,
                  method: init?.method ?? "GET",
                  auth: headers.get("authorization"),
                });
                if (url.endsWith("/.well-known/t3/environment")) {
                  return Response.json(hostBDescriptor);
                }
                if (url.endsWith("/api/auth/websocket-ticket/rpc")) {
                  return Response.json({
                    ticket: "ws-ticket-noise-b",
                    expiresAt: "2099-01-01T00:05:00.000Z",
                  });
                }
                return new Response("unexpected", { status: 404 });
              },
              openSocket: () => ({}) as never,
            },
          },
          session: { client: {} } as never,
        };

        const layer = makeResolverTestLayer({
          baseHttpClient,
          host,
          credentials: new Map([
            [BRIDGE_CONNECTION_ID, new BearerConnectionCredential({ token: "host-b-token" })],
          ]),
        });

        const prepared = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.flatMap((resolver) => resolver.prepare(makeBridgedCatalogEntry())),
          Effect.provide(layer),
        );

        expect(baseHttpCalls).toBe(0);
        expect(fetched).toEqual([
          {
            url: "https://noise.invalid/api/ssh-bridge/bridge_1234/.well-known/t3/environment",
            method: "GET",
            auth: null,
          },
          {
            url: "https://noise.invalid/api/ssh-bridge/bridge_1234/api/auth/websocket-ticket/rpc",
            method: "POST",
            auth: "Bearer host-b-token",
          },
        ]);
        const socketUrl = new URL(prepared.socketUrl);
        expect(socketUrl.origin).toBe("wss://noise.invalid");
        expect(socketUrl.pathname).toBe("/api/ssh-bridge/bridge_1234/ws");
        expect(socketUrl.searchParams.get("wsTicket")).toBe("ws-ticket-noise-b");
      }),
  );
});

describe("Noise-bridged device hub and preview tunnel auth", () => {
  it.effect(
    "mints Host B media wsTicket for Noise-bridged device hub access and omits it on direct Noise",
    () =>
      Effect.gen(function* () {
        const mediaTicketCalls: Array<{ readonly url: string; readonly auth: string | undefined }> =
          [];
        const bridgeHttpClient = HttpClient.make((req) => {
          mediaTicketCalls.push({ url: req.url, auth: req.headers.authorization });
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              req,
              Response.json({
                ticket: "media-ticket-b",
                expiresAt: "2099-01-01T00:05:00.000Z",
              }),
            ),
          );
        });
        const unusedBaseHttp = HttpClient.make((req) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(req, new Response("unused base", { status: 500 })),
          ),
        );

        const directBrowserNoise: PreparedConnection = {
          environmentId: VIA_ENV_ID,
          label: "Host A",
          httpBaseUrl: "t3noise://environment",
          socketUrl: "t3noise://environment",
          httpAuthorization: null,
          transport: "noise",
          target: new BearerConnectionTarget({
            environmentId: VIA_ENV_ID,
            label: "Host A",
            connectionId: "conn-a",
          }),
          browserMedia: {
            fetch: async () => new Response("ok"),
            openSocket: () => ({}) as never,
          },
        };
        const directAccess = yield* resolveDeviceHubAccess({
          prepared: directBrowserNoise,
          hubBasePath: "/api/device-hub",
        }).pipe(Effect.provideService(HttpClient.HttpClient, unusedBaseHttp));
        expect(directAccess.query).toEqual({});
        expect(mediaTicketCalls).toEqual([]);

        const bridgedTarget = new BridgedConnectionTarget({
          environmentId: TARGET_ENV_ID,
          label: "Host B",
          connectionId: BRIDGE_CONNECTION_ID,
        });
        const bridgedBrowserNoise: PreparedConnection = {
          environmentId: TARGET_ENV_ID,
          label: "Host B",
          httpBaseUrl: "https://noise.invalid/api/ssh-bridge/bridge_1234",
          socketUrl: "wss://noise.invalid/api/ssh-bridge/bridge_1234/ws",
          httpAuthorization: { _tag: "Bearer", token: "host-b-token" },
          target: bridgedTarget,
          browserMedia: {
            fetch: async () => new Response("ok"),
            openSocket: () => ({}) as never,
          },
          bridgeAuth: {
            viaEnvironmentId: VIA_ENV_ID,
            viaLabel: "Host A",
            bridgeId: BRIDGE_ID,
            httpClient: bridgeHttpClient,
          },
        };
        const bridgedBrowserAccess = yield* resolveDeviceHubAccess({
          prepared: bridgedBrowserNoise,
          hubBasePath: "/api/device-hub",
        }).pipe(Effect.provideService(HttpClient.HttpClient, unusedBaseHttp));
        expect(bridgedBrowserAccess.httpBase).toBe("https://noise.invalid/api/device-hub");
        expect(bridgedBrowserAccess.query).toEqual({ wsTicket: "media-ticket-b" });

        const bridgeOrigin = "http://127.0.0.1:4567/bridge-uuid/api/ssh-bridge/bridge_1234";
        const bridgedLoopbackNoise: PreparedConnection = {
          environmentId: TARGET_ENV_ID,
          label: "Host B",
          httpBaseUrl: bridgeOrigin,
          socketUrl: bridgeOrigin.replace(/^http/, "ws") + "/ws",
          httpAuthorization: { _tag: "Bearer", token: "host-b-token" },
          target: bridgedTarget,
          mediaOrigins: {
            asset: bridgeOrigin,
            device: bridgeOrigin,
            browser: bridgeOrigin,
            tunnel: bridgeOrigin,
            bridge: bridgeOrigin,
          },
          bridgeAuth: {
            viaEnvironmentId: VIA_ENV_ID,
            viaLabel: "Host A",
            bridgeId: BRIDGE_ID,
            httpClient: bridgeHttpClient,
            assetBaseUrl: bridgeOrigin,
          },
        };
        const bridgedLoopbackAccess = yield* resolveDeviceHubAccess({
          prepared: bridgedLoopbackNoise,
          hubBasePath: "/api/preview-stream",
        }).pipe(Effect.provideService(HttpClient.HttpClient, unusedBaseHttp));
        expect(bridgedLoopbackAccess.httpBase).toBe(`${bridgeOrigin}/api/preview-stream`);
        expect(bridgedLoopbackAccess.query).toEqual({ wsTicket: "media-ticket-b" });
        expect(mediaTicketCalls).toEqual([
          {
            url: "https://noise.invalid/api/ssh-bridge/bridge_1234/api/auth/websocket-ticket/media",
            auth: "Bearer host-b-token",
          },
          {
            url: `${bridgeOrigin}/api/auth/websocket-ticket/media`,
            auth: "Bearer host-b-token",
          },
        ]);
      }),
  );

  it.effect(
    "attaches Host B media wsTicket for Noise-bridged preview tunnels and omits it on direct Noise",
    () =>
      Effect.gen(function* () {
        const ticketCalls: Array<string> = [];
        const bridgeHttpClient = HttpClient.make((req) => {
          ticketCalls.push(req.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              req,
              Response.json({
                ticket: "tunnel-ticket-b",
                expiresAt: "2099-01-01T00:05:00.000Z",
              }),
            ),
          );
        });
        const registry = AtomRegistry.make();
        const runtime = Atom.runtime(Layer.succeed(HttpClient.HttpClient, bridgeHttpClient));

        const bridgeOrigin = "http://127.0.0.1:4567/bridge-uuid/api/ssh-bridge/bridge_1234";
        const preparedByEnv = new Map<EnvironmentId, PreparedConnection>([
          [
            VIA_ENV_ID,
            {
              environmentId: VIA_ENV_ID,
              label: "Host A",
              httpBaseUrl: "t3noise://environment",
              socketUrl: "t3noise://environment",
              httpAuthorization: null,
              transport: "noise",
              target: new BearerConnectionTarget({
                environmentId: VIA_ENV_ID,
                label: "Host A",
                connectionId: "conn-a",
              }),
              mediaOrigins: {
                asset: "http://127.0.0.1:4567/asset-uuid",
                device: "http://127.0.0.1:4567/device-uuid",
                browser: "http://127.0.0.1:4567/browser-uuid",
                tunnel: "http://127.0.0.1:4567/tunnel-uuid",
                bridge: "http://127.0.0.1:4567/bridge-uuid",
              },
            },
          ],
          [
            TARGET_ENV_ID,
            {
              environmentId: TARGET_ENV_ID,
              label: "Host B",
              httpBaseUrl: bridgeOrigin,
              socketUrl: bridgeOrigin.replace(/^http/, "ws") + "/ws",
              httpAuthorization: { _tag: "Bearer", token: "host-b-token" },
              target: new BridgedConnectionTarget({
                environmentId: TARGET_ENV_ID,
                label: "Host B",
                connectionId: BRIDGE_CONNECTION_ID,
              }),
              mediaOrigins: {
                asset: bridgeOrigin,
                device: bridgeOrigin,
                browser: bridgeOrigin,
                tunnel: bridgeOrigin,
                bridge: bridgeOrigin,
              },
              bridgeAuth: {
                viaEnvironmentId: VIA_ENV_ID,
                viaLabel: "Host A",
                bridgeId: BRIDGE_ID,
                httpClient: bridgeHttpClient,
                assetBaseUrl: bridgeOrigin,
              },
            },
          ],
        ]);

        const readTunnelUrl = createPreviewTunnelUrlReader({
          runtime,
          registry,
          preparedConnectionAtom: (environmentId) =>
            Atom.make(Option.fromUndefinedOr(preparedByEnv.get(environmentId))),
        });

        const directUrl = yield* Effect.promise(() => readTunnelUrl(VIA_ENV_ID));
        expect(directUrl).toBe("ws://127.0.0.1:4567/tunnel-uuid/api/preview/tunnel");
        expect(ticketCalls).toEqual([]);

        const bridgedUrl = yield* Effect.promise(() => readTunnelUrl(TARGET_ENV_ID));
        expect(bridgedUrl).toBe(
          `${bridgeOrigin.replace(/^http/, "ws")}/api/preview/tunnel?wsTicket=tunnel-ticket-b`,
        );
        expect(ticketCalls).toEqual([`${bridgeOrigin}/api/auth/websocket-ticket/media`]);
        registry.dispose();
      }),
  );

  it("detects Browser Noise lease replacement via browserMedia reference identity", () => {
    const mediaA = { fetch: async () => new Response("ok"), openSocket: () => ({}) as never };
    const mediaB = { fetch: async () => new Response("ok"), openSocket: () => ({}) as never };
    const makeHost = (browserMedia: typeof mediaA): PreparedConnection => ({
      environmentId: VIA_ENV_ID,
      label: "Host A",
      httpBaseUrl: "t3noise://environment",
      socketUrl: "t3noise://environment",
      httpAuthorization: null,
      transport: "noise",
      target: new BearerConnectionTarget({
        environmentId: VIA_ENV_ID,
        label: "Host A",
        connectionId: "conn-a",
      }),
      browserMedia,
    });
    const first = hostTransportIdentity(Option.some(makeHost(mediaA)), true);
    const same = hostTransportIdentity(Option.some(makeHost(mediaA)), true);
    const swapped = hostTransportIdentity(Option.some(makeHost(mediaB)), true);
    expect(sameHostTransport(first, same)).toBe(true);
    expect(sameHostTransport(first, swapped)).toBe(false);
    expect(
      sameHostTransport(first, hostTransportIdentity(Option.some(makeHost(mediaA)), false)),
    ).toBe(false);
  });

  it("treats bridged and .invalid bases as non-copyable webhook addresses and resolves bridged PDF preview URLs", () => {
    const endpoint = { path: "/api/webhooks/hook_1", url: null, hasSecret: true };
    expect(
      webhookAddress(endpoint, "https://host-a.example.com/api/ssh-bridge/bridge_1234").copyable,
    ).toBe(false);
    expect(
      webhookAddress(endpoint, "https://noise.invalid/api/ssh-bridge/bridge_1234").copyable,
    ).toBe(false);
    expect(
      webhookAddress(endpoint, "http://127.0.0.1:4567/bridge-uuid/api/ssh-bridge/bridge_1234")
        .copyable,
    ).toBe(false);
    expect(webhookAddress(endpoint, "https://host-a.example.com").copyable).toBe(true);

    expect(
      previewPdfAssetUrl(
        `${NOISE_PREVIEW_ORIGIN}/api/assets/tok123/doc.pdf`,
        "https://host-a.example.com/api/ssh-bridge/bridge_1234/a/asset-tok",
      ),
    ).toBe(
      "https://host-a.example.com/api/ssh-bridge/bridge_1234/a/asset-tok/api/assets/tok123/doc.pdf",
    );
    expect(
      previewPdfAssetUrl(
        "http://127.0.0.1:4567/bridge-uuid/api/ssh-bridge/bridge_1234/api/assets/tok123/doc.pdf",
        "http://127.0.0.1:4567/bridge-uuid/api/ssh-bridge/bridge_1234",
      ),
    ).toBe(
      "http://127.0.0.1:4567/bridge-uuid/api/ssh-bridge/bridge_1234/api/assets/tok123/doc.pdf",
    );
  });
});
