// oxlint-disable effecttsgo/node-builtin-import -- Test spins up a real local upstream HTTP + WebSocket server to prove end-to-end proxy semantics.
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessTokenType,
  AuthAccessWriteScope,
  AuthBrowserBridgeConnectScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  PEER_LINK_THREAD_STREAM_ROUTE,
  SSH_BRIDGE_AUTH_HEADER,
  SSH_BRIDGE_AUTH_STATUS_HEADER,
  SSH_BRIDGE_MARKER_HEADER,
  SSH_BRIDGE_TICKET_QUERY_PARAM,
  buildSshBridgeAssetPathPrefix,
  buildSshBridgePathPrefix,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { isDirectRouteRequest, isTailscalePeerRequest } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isPeerRoute } from "../peer/noiseTrust.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSshEnvironmentManager from "./ServerSshEnvironmentManager.ts";
import * as SshBridgeProxy from "./SshBridgeProxy.ts";
import * as SshBridgeTickets from "./SshBridgeTickets.ts";

interface UpstreamRequestLog {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

const REMOTE_ENV_ID = EnvironmentId.make("env-remote-b");

const startMockRemoteServer = Effect.acquireRelease(
  Effect.promise(async () => {
    const requests: Array<UpstreamRequestLog> = [];
    const pairingCalls: Array<Record<string, unknown>> = [];
    let hostTokenVersion = 1;
    let rejectFirstHostToken: false | "auth" | "scope" = false;

    const server = NodeHttp.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers });

        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              environmentId: REMOTE_ENV_ID,
              label: "Isolated Host B",
              platform: { os: "linux", arch: "x64", machine: "server" },
              serverVersion: "0.1.14",
              capabilities: {
                repositoryIdentity: true,
                peerLinks: true,
                mcpModeLimitHeader: true,
                linkFence: true,
              },
            }),
          );
          return;
        }
        if (req.url === "/oauth/token" && req.method === "POST") {
          const token = `host-b-token-v${hostTokenVersion++}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: token,
              issued_token_type: AuthAccessTokenType,
              token_type: "Bearer",
              expires_in: 3600,
              scope: "orchestration:read orchestration:operate access:write",
            }),
          );
          return;
        }
        if (req.url === "/api/auth/pairing-token" && req.method === "POST") {
          if (rejectFirstHostToken === "auth") {
            rejectFirstHostToken = false;
            res.writeHead(401, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                _tag: "EnvironmentAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_token",
                message: "Revoked",
              }),
            );
            return;
          }
          if (rejectFirstHostToken === "scope") {
            rejectFirstHostToken = false;
            res.writeHead(403, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                _tag: "EnvironmentScopeRequiredError",
                code: "insufficient_scope",
                requiredScope: AuthBrowserBridgeConnectScope,
                traceId: "trace-scope-1",
              }),
            );
            return;
          }
          const payload = JSON.parse(rawBody) as Record<string, unknown>;
          pairingCalls.push(payload);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `pair-${pairingCalls.length}`,
              credential: `code-for-${String(payload.purpose ?? "client")}-${String(payload.access ?? "scopes")}`,
              label: payload.label,
              expiresAt: "2099-01-01T00:00:00.000Z",
              ...(payload.purpose ? { purpose: payload.purpose } : {}),
              ...(payload.access ? { access: payload.access } : {}),
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/assets/tok/")) {
          const file = req.url.slice("/api/assets/tok/".length);
          const body = file.endsWith(".css")
            ? "body{color:red}"
            : '<link rel="stylesheet" href="style.css">';
          res.writeHead(200, {
            "content-type": file.endsWith(".css") ? "text/css" : "text/html",
            "content-length": String(Buffer.byteLength(body)),
            "set-cookie": "b_cookie=should_not_leak",
            "access-control-allow-origin": "https://evil.invalid",
            "access-control-allow-credentials": "true",
          });
          res.end(body);
          return;
        }
        if (req.url === PEER_LINK_THREAD_STREAM_ROUTE && req.method === "GET") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.write("data: hello\n\n");
          // Hold open until client/proxy disconnects.
          req.on("close", () => {
            res.end();
          });
          return;
        }
        if (
          req.url === "/api/device-hub/screenshot" ||
          req.url === "/api/preview-stream/download" ||
          req.url === "/api/preview-stream/upload"
        ) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ route: req.url, method: req.method }));
          return;
        }
        if (req.url === "/mcp" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              host: req.headers.host,
              proto: req.headers["x-forwarded-proto"],
            }),
          );
          return;
        }
        if (req.url === "/api/auth/session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              authorization: req.headers.authorization ?? null,
              cookie: req.headers.cookie ?? null,
              bridgeHeader: req.headers[SSH_BRIDGE_AUTH_HEADER] ?? null,
              host: req.headers.host ?? null,
              forwardedProto: req.headers["x-forwarded-proto"] ?? null,
              forwarded: req.headers.forwarded ?? null,
              sshBridged: req.headers[SSH_BRIDGE_MARKER_HEADER] ?? null,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    });

    const wss = new NodeWS.WebSocketServer({ noServer: true });
    const wsConnections: Array<{ readonly url: string }> = [];
    server.on("upgrade", (req, socket, head) => {
      wsConnections.push({ url: req.url ?? "/" });
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => {
          ws.send(`echo:${String(data)}`);
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return {
      httpBaseUrl: `http://127.0.0.1:${port}`,
      wsBaseUrl: `ws://127.0.0.1:${port}`,
      port,
      requests,
      pairingCalls,
      wsConnections,
      setRejectFirstHostToken: (value: false | "auth" | "scope") => {
        rejectFirstHostToken = value;
      },
      close: () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => server.close(() => resolve()));
        }),
    };
  }),
  (mock) => Effect.promise(() => mock.close()),
);

const makeHostALayer = (
  mockRemote: { readonly httpBaseUrl: string; readonly wsBaseUrl: string; readonly port: number },
  ensureCalls: Array<string>,
  options?: { readonly onEnsure?: () => Effect.Effect<void> },
) => {
  const layerBase = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    FetchHttpClient.layer,
    NetService.layer,
  );
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "ssh-bridge-test-" });
  const layerSqlite = SqlitePersistence.layerMemory;
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerPolicy = ManagedPolicy.layerTest();
  const layerSettings = ServerSettings.layer.pipe(
    Layer.provide(layerPolicy),
    Layer.provide(layerSecrets),
    Layer.provide(layerSqlite),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerEnv = ServerEnvironment.layer.pipe(
    Layer.provide(layerSettings),
    Layer.provide(layerSecrets),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(layerSqlite),
    Layer.provide(layerPolicy),
    Layer.provide(layerSecrets),
    Layer.provide(layerEnv),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const fakeTunnelManager = Layer.succeed(
    SshTunnel.SshEnvironmentManager,
    SshTunnel.SshEnvironmentManager.of({
      ensureEnvironment: (target, ensureOptions) =>
        Effect.gen(function* () {
          ensureCalls.push(
            `${target.alias}:${ensureOptions?.issuePairingToken ? "pair" : "ensure"}`,
          );
          if (options?.onEnsure !== undefined) {
            yield* options.onEnsure();
          }
          return {
            target,
            remotePort: mockRemote.port,
            httpBaseUrl: mockRemote.httpBaseUrl,
            wsBaseUrl: mockRemote.wsBaseUrl,
            pairingToken: ensureOptions?.issuePairingToken ? "ssh-bootstrap-token" : null,
            remoteServerKind: "managed" as const,
          };
        }),
      finishTunnelClaim: () => Effect.void,
      disconnectEnvironment: () => Effect.void,
      closeAllTunnels: Effect.void,
      markTunnelsUnverified: Effect.void,
    }),
  );
  const layerManager = ServerSshEnvironmentManager.layerWithTunnelManager.pipe(
    Layer.provide(fakeTunnelManager),
    Layer.provide(layerEnv),
    Layer.provide(layerSecrets),
    Layer.provide(layerSqlite),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerHttpServer = HttpRouter.serve(SshBridgeProxy.layer, {
    disableLogger: true,
    disableListenLog: true,
  }).pipe(
    Layer.provide(layerManager),
    Layer.provide(layerAuth),
    Layer.provide(layerBase),
    Layer.provideMerge(NodeHttpServer.layerTest),
  );
  return Layer.mergeAll(
    layerHttpServer,
    layerManager,
    layerAuth,
    SshBridgeTickets.layer,
    NodeHttpClient.layerNodeHttp,
  ).pipe(Layer.provide(layerSecrets), Layer.provide(layerConfig), Layer.provide(layerBase));
};

it.live(
  "enforces bridge_enabled, outer auth, path hygiene, asset path-tickets, peer tokens, and live WS revocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        const layer = makeHostALayer(mockRemote, ensureCalls);

        yield* Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (!("port" in address)) throw new Error("Expected TCP/Inet server address");
          const hostAOrigin = `http://127.0.0.1:${address.port}`;
          const http = yield* HttpClient.HttpClient;
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
          const sessions = yield* SessionStore.SessionStore;
          const tickets = yield* SshBridgeTickets.SshBridgeTickets;

          const send = (
            path: string,
            options?: {
              readonly method?: "GET" | "POST";
              readonly headers?: Record<string, string>;
              readonly body?: string;
            },
          ) => {
            const req = HttpClientRequest.make(options?.method ?? "GET")(
              `${hostAOrigin}${path}`,
            ).pipe(
              HttpClientRequest.setHeaders(options?.headers ?? {}),
              options?.body !== undefined
                ? HttpClientRequest.bodyText(
                    options.body,
                    options.headers?.["content-type"] ?? "application/json",
                  )
                : (self) => self,
            );
            return http.execute(req);
          };

          // 1. Add SSH target with default bridge_enabled = false.
          const added = yield* manager.add({
            target: { alias: "box-b", hostname: "10.0.0.2", username: "dev", port: 22 },
            label: "Isolated Host B",
          });
          assert.strictEqual(added.bridgeEnabled, false);

          const clientSession = yield* sessions.issue({
            scopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthAccessWriteScope,
            ],
          });

          // Hitting unshared bridge returns 404 WITHOUT waking SSH.
          const unsharedRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/api/auth/session`);
          assert.strictEqual(unsharedRes.status, 404);
          assert.strictEqual(ensureCalls.length, 0);

          // Enable bridging on target B.
          yield* manager.setBridgeEnabled(added.id, true);

          // Unauthenticated request returns 401 WITHOUT waking SSH.
          const unauthRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/api/auth/session`);
          assert.strictEqual(unauthRes.status, 401);
          assert.strictEqual(ensureCalls.length, 0);

          // Path traversal & nested bridge are rejected BEFORE touching SSH.
          for (const badPath of [
            `${buildSshBridgePathPrefix(added.id)}/..%2fetc/passwd`,
            `${buildSshBridgePathPrefix(added.id)}/api/ssh-bridge/otherid123/api/auth/session`,
            `${buildSshBridgePathPrefix(added.id)}/a/fake-ticket/api/auth/session`,
          ]) {
            const badRes = yield* send(badPath);
            assert.strictEqual(badRes.status, 400);
          }
          assert.strictEqual(ensureCalls.length, 0);

          // 2. Issue bridge tickets and verify HTTP proxy + header/cookie stripping.
          const issuedTickets = yield* manager.issueBridgeTicket({
            bridgeId: added.id,
            sessionId: clientSession.sessionId,
          });
          const okRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/api/auth/session`, {
            headers: {
              [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${issuedTickets.apiTicket}`,
              authorization: "Bearer inner-b-session-token",
              cookie: "t3_session=outer-a-cookie",
            },
          });
          assert.strictEqual(okRes.status, 200);
          const echoed = (yield* okRes.json) as Record<string, unknown>;
          assert.strictEqual(echoed.authorization, "Bearer inner-b-session-token");
          assert.strictEqual(echoed.cookie, null);
          assert.strictEqual(echoed.bridgeHeader, null);
          assert.strictEqual(echoed.host, `127.0.0.1:${address.port}`);
          assert.strictEqual(echoed.sshBridged, "1");
          assert.strictEqual(echoed.forwarded, "for=_t3sshbridge");
          assert.strictEqual(ensureCalls.length, 1);

          // Verify loopback/direct route checks treat bridged requests as non-direct.
          const fakeBridgedRequest = {
            headers: {
              [SSH_BRIDGE_MARKER_HEADER]: "1",
              forwarded: "for=_t3sshbridge",
            },
            source: { socket: { remoteAddress: "127.0.0.1" } },
          } as unknown as Parameters<typeof isDirectRouteRequest>[0];
          assert.strictEqual(isDirectRouteRequest(fakeBridgedRequest), false);
          assert.strictEqual(isTailscalePeerRequest(fakeBridgedRequest), false);

          // Verify outer-gate 401 carries the marker header so clients distinguish A vs B 401s.
          const unauthMarkedRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session`,
          );
          assert.strictEqual(unauthMarkedRes.status, 401);
          assert.strictEqual(unauthMarkedRes.headers[SSH_BRIDGE_AUTH_STATUS_HEADER], "invalid");

          // Verify mixed dot-encoding and double-slash nested bridge / mcp paths are rejected.
          for (const badPath of [
            `${buildSshBridgePathPrefix(added.id)}/.%2e/secret`,
            `${buildSshBridgePathPrefix(added.id)}/%2e./secret`,
            `${buildSshBridgePathPrefix(added.id)}//api/ssh-bridge/other1234/mcp`,
            `${buildSshBridgePathPrefix(added.id)}//mcp`,
          ]) {
            const badRes = yield* send(badPath, {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${issuedTickets.apiTicket}` },
            });
            assert.strictEqual(badRes.status, 400);
          }

          // Verify query-param ticket auth works on device-hub and preview-stream HTTP routes,
          // and remains rejected on non-media HTTP routes like /api/auth/session.
          for (const mediaPath of ["/api/device-hub/screenshot", "/api/preview-stream/download"]) {
            const mediaRes = yield* send(
              `${buildSshBridgePathPrefix(added.id)}${mediaPath}?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`,
            );
            assert.strictEqual(mediaRes.status, 200);
          }
          const uploadRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/preview-stream/upload?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`,
            { method: "POST", body: "abc" },
          );
          assert.strictEqual(uploadRes.status, 200);
          const sessionQueryRejected = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`,
          );
          assert.strictEqual(sessionQueryRejected.status, 401);

          // 3. Asset path-segment ticket works for HTML + relative sub-resources & strips B's CORS headers while keeping content-length.
          const assetPrefix = buildSshBridgeAssetPathPrefix(added.id, issuedTickets.assetTicket);
          const htmlRes = yield* send(`${assetPrefix}/api/assets/tok/index.html`);
          assert.strictEqual(htmlRes.status, 200);
          assert.strictEqual(htmlRes.headers["set-cookie"], undefined);
          assert.strictEqual(htmlRes.headers["access-control-allow-origin"], undefined);
          assert.strictEqual(htmlRes.headers["access-control-allow-credentials"], undefined);
          assert.strictEqual(
            htmlRes.headers["content-length"],
            String(Buffer.byteLength('<link rel="stylesheet" href="style.css">')),
          );
          const cssRes = yield* send(`${assetPrefix}/api/assets/tok/style.css`);
          assert.strictEqual(cssRes.status, 200);
          assert.strictEqual(yield* cssRes.text, "body{color:red}");
          // Asset path-ticket forbids POST mutations.
          const postAssetRes = yield* send(`${assetPrefix}/api/assets/tok/index.html`, {
            method: "POST",
          });
          assert.strictEqual(postAssetRes.status, 405);

          // 4. Bridge peer token allows peer-link routes and blocks non-peer routes.
          const peerPairing = yield* manager.mintBridgePeerPairing({
            bridgeId: added.id,
            access: "auto",
            label: "Server C",
          });
          assert.strictEqual(peerPairing.environmentId, REMOTE_ENV_ID);
          assert.strictEqual(peerPairing.credential, "code-for-peer-link-auto");
          assert.strictEqual(mockRemote.pairingCalls.at(-1)?.purpose, "peer-link");
          assert.strictEqual(mockRemote.pairingCalls.at(-1)?.access, "auto");

          // Verify re-bootstrapping host session when B rejects cached host token with 401 or 403 missing scope.
          mockRemote.setRejectFirstHostToken("auth");
          const clientPairing = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            clientLabel: "Phone C",
          });
          assert.strictEqual(clientPairing.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);

          mockRemote.setRejectFirstHostToken("scope");
          const clientPairingAfterScopeUpgrade = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Phone C",
          });
          assert.strictEqual(clientPairingAfterScopeUpgrade.environmentId, REMOTE_ENV_ID);
          // Host B's fresh token omits `browser-bridge:connect`, so retry narrows to B's granted scopes.
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);

          const peerMcpRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/mcp`, {
            method: "POST",
            headers: {
              [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}`,
              authorization: "Bearer b-mcp-token",
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.strictEqual(peerMcpRes.status, 200);

          const peerBlockedRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session`,
            {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}` },
            },
          );
          assert.strictEqual(peerBlockedRes.status, 403);

          // Revoking peer token immediately blocks further peer-link calls and aborts open SSE streams.
          assert.isNotNull(peerPairing.bridgeTokenId);
          const sseResponse = yield* send(
            `${buildSshBridgePathPrefix(added.id)}${PEER_LINK_THREAD_STREAM_ROUTE}`,
            {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}` },
            },
          );
          assert.strictEqual(sseResponse.status, 200);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const pull = yield* Stream.toPull(sseResponse.stream);
              const firstChunk = yield* pull;
              assert.isAbove(firstChunk.length, 0);
              assert.strictEqual(
                yield* manager.revokeBridgePeerToken(peerPairing.bridgeTokenId!),
                true,
              );
              const ended = yield* pull.pipe(Effect.result);
              assert.strictEqual(ended._tag, "Failure");
            }),
          );

          const revokedPeerRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/mcp`, {
            method: "POST",
            headers: {
              [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}`,
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.strictEqual(revokedPeerRes.status, 401);

          // 5. Real WebSocket proxying strips t3BridgeTicket and closes immediately on session revoke.
          const wsUrl = `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/ws?wsTicket=b-ticket&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`;
          const ws = new globalThis.WebSocket(wsUrl);
          const opened = yield* Deferred.make<void>();
          const firstMessage = yield* Deferred.make<string>();
          const closed = yield* Deferred.make<void>();
          ws.addEventListener("open", () => {
            Deferred.doneUnsafe(opened, Exit.succeed(undefined));
          });
          ws.addEventListener("message", (event) => {
            Deferred.doneUnsafe(firstMessage, Exit.succeed(String(event.data)));
          });
          ws.addEventListener("close", () => {
            Deferred.doneUnsafe(closed, Exit.succeed(undefined));
          });
          yield* Deferred.await(opened);
          assert.strictEqual(mockRemote.wsConnections.at(-1)?.url, "/ws?wsTicket=b-ticket");
          ws.send("ping-b");
          assert.strictEqual(yield* Deferred.await(firstMessage), "echo:ping-b");

          // Revoke C's session on A -> live WS closes and asset path-ticket immediately fails 401.
          yield* sessions.revoke(clientSession.sessionId);
          yield* Deferred.await(closed);
          const revokedAssetRes = yield* send(`${assetPrefix}/api/assets/tok/index.html`);
          assert.strictEqual(revokedAssetRes.status, 401);

          // Verify disabling sharing closes an active WS immediately.
          const ws2Session = yield* sessions.issue({
            scopes: [AuthOrchestrationReadScope],
          });
          const ws2Tickets = yield* tickets.issue({
            sessionId: ws2Session.sessionId,
            bridgeId: added.id,
          });
          const ws2 = new globalThis.WebSocket(
            `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/ws?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(ws2Tickets.apiTicket)}`,
          );
          const ws2Opened = yield* Deferred.make<void>();
          const ws2Closed = yield* Deferred.make<void>();
          ws2.addEventListener("open", () => {
            Deferred.doneUnsafe(ws2Opened, Exit.succeed(undefined));
          });
          ws2.addEventListener("close", () => {
            Deferred.doneUnsafe(ws2Closed, Exit.succeed(undefined));
          });
          yield* Deferred.await(ws2Opened);
          yield* manager.setBridgeEnabled(added.id, false);
          yield* Deferred.await(ws2Closed);
          yield* manager.setBridgeEnabled(added.id, true);

          // Verify Noise peer route matching and asset path-ticket observability redaction.
          assert.strictEqual(
            isPeerRoute("POST", `${buildSshBridgePathPrefix(added.id)}/mcp`),
            true,
          );
          assert.strictEqual(
            isPeerRoute("GET", `${buildSshBridgePathPrefix(added.id)}/.well-known/t3/environment`),
            true,
          );
          assert.strictEqual(
            isPeerRoute("GET", `${buildSshBridgePathPrefix(added.id)}/api/auth/session`),
            false,
          );
          assert.strictEqual(
            isPeerRoute("POST", `${buildSshBridgePathPrefix(added.id)}/api/ssh-bridge/x/mcp`),
            false,
          );

          // Verify listShared hides raw SSH alias/hostname/username/port.
          const shared = yield* manager.listShared;
          assert.strictEqual(shared.length, 1);
          assert.strictEqual(shared[0]?.bridgeId, added.id);
          assert.strictEqual(shared[0]?.environmentId, REMOTE_ENV_ID);
          assert.strictEqual("target" in (shared[0] ?? {}), false);

          // Verify direct A -> B peer pairing works with bridge_enabled=false and leaks no bridge tokens.
          yield* manager.setBridgeEnabled(added.id, false);
          const tokensBeforeDirect = (yield* manager.listBridgePeerTokens).length;
          const directPairing = yield* manager.mintBridgePeerPairing({
            bridgeId: added.id,
            access: "auto",
            includeBridgeToken: false,
          });
          assert.strictEqual(directPairing.bridgeToken, null);
          assert.strictEqual(directPairing.bridgeTokenId, null);
          assert.strictEqual((yield* manager.listBridgePeerTokens).length, tokensBeforeDirect);
          yield* manager.setBridgeEnabled(added.id, true);

          // Verify /ws/voice is allowed through WS upgrade proxy.
          const voiceSession = yield* sessions.issue({
            scopes: [AuthOrchestrationReadScope],
          });
          const voiceTickets = yield* tickets.issue({
            sessionId: voiceSession.sessionId,
            bridgeId: added.id,
          });
          const voiceWs = new globalThis.WebSocket(
            `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/ws/voice?wsTicket=voice-b&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(voiceTickets.apiTicket)}`,
          );
          const voiceOpened = yield* Deferred.make<void>();
          voiceWs.addEventListener("open", () => {
            Deferred.doneUnsafe(voiceOpened, Exit.succeed(undefined));
          });
          yield* Deferred.await(voiceOpened);
          assert.strictEqual(mockRemote.wsConnections.at(-1)?.url, "/ws/voice?wsTicket=voice-b");
          voiceWs.close();

          assert.strictEqual(Option.isSome(yield* manager.get(added.id)), true);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.live(
  "deduplicates cold SSH wakeups across interrupted callers, cancels on disconnect, and rejects revoked/disabled callers before forwarding",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        let gate: Deferred.Deferred<void> | null = null;
        let started: Deferred.Deferred<void> | null = null;
        const layer = makeHostALayer(mockRemote, ensureCalls, {
          onEnsure: () =>
            Effect.gen(function* () {
              if (started !== null) {
                yield* Deferred.succeed(started, undefined).pipe(Effect.ignore);
              }
              if (gate !== null) {
                yield* Deferred.await(gate);
              }
            }),
        });

        yield* Effect.gen(function* () {
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
          const httpClient = yield* HttpClient.HttpClient;
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (address._tag === "UnixPathAddress") {
            throw new Error("Expected TCP server address");
          }
          const origin = `http://127.0.0.1:${address.port}`;

          const added = yield* manager.add({
            target: { alias: "cold-b", hostname: "10.0.0.99", username: "dev", port: 22 },
            label: "Cold B",
            bridgeEnabled: true,
          });
          const peerToken = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C",
          });

          // 1. Two concurrent callers share one cold wakeup; interrupting caller 1 does NOT kill caller 2.
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const caller1 = yield* Effect.forkChild(manager.ensureBridgeUpstream(added.id));
          yield* Deferred.await(started);
          const caller2 = yield* Effect.forkChild(manager.ensureBridgeUpstream(added.id));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(caller1);
          yield* Deferred.succeed(gate, undefined);
          const upstream2 = yield* Fiber.join(caller2);
          assert.strictEqual(upstream2.httpBaseUrl, mockRemote.httpBaseUrl);
          assert.strictEqual(ensureCalls.length, 1);

          // 2. Revoking a peer token during a cold wakeup immediately returns 401 and never forwards to Host B.
          yield* manager.invalidateTunnel(added.id);
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const requestsBeforeRevoke = mockRemote.requests.length;
          const revokedFetch = yield* Effect.forkChild(
            httpClient.execute(
              HttpClientRequest.post(`${origin}${buildSshBridgePathPrefix(added.id)}/mcp`).pipe(
                HttpClientRequest.setHeader(SSH_BRIDGE_AUTH_HEADER, `Bearer ${peerToken.secret}`),
                HttpClientRequest.bodyText('{"jsonrpc":"2.0","method":"ping"}'),
              ),
            ),
          );
          yield* Deferred.await(started);
          yield* manager.revokeBridgePeerToken(peerToken.token.id);
          const revokedRes = yield* Fiber.join(revokedFetch);
          assert.strictEqual(revokedRes.status, 401);
          yield* revokedRes.text.pipe(Effect.ignore);
          yield* Deferred.succeed(gate, undefined);
          // Even after the background wakeup finishes, no /mcp request ever hit Host B.
          yield* manager.ensureBridgeUpstream(added.id);
          assert.strictEqual(
            mockRemote.requests
              .slice(requestsBeforeRevoke)
              .some((req) => req.url.startsWith("/mcp")),
            false,
          );

          // 3. Disabling bridge sharing during a cold wakeup immediately returns 404 and never forwards to Host B.
          const peerToken2 = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C2",
          });
          yield* manager.invalidateTunnel(added.id);
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const requestsBeforeDisable = mockRemote.requests.length;
          const disabledFetch = yield* Effect.forkChild(
            httpClient.execute(
              HttpClientRequest.post(`${origin}${buildSshBridgePathPrefix(added.id)}/mcp`).pipe(
                HttpClientRequest.setHeader(SSH_BRIDGE_AUTH_HEADER, `Bearer ${peerToken2.secret}`),
                HttpClientRequest.bodyText('{"jsonrpc":"2.0","method":"ping"}'),
              ),
            ),
          );
          yield* Deferred.await(started);
          yield* manager.setBridgeEnabled(added.id, false);
          const disabledRes = yield* Fiber.join(disabledFetch);
          assert.strictEqual(disabledRes.status, 404);
          yield* disabledRes.text.pipe(Effect.ignore);
          yield* Deferred.succeed(gate, undefined);
          // Drain/cancel step 3's background wakeup before starting step 4.
          yield* manager.disconnect(added.id);
          assert.strictEqual(
            mockRemote.requests
              .slice(requestsBeforeDisable)
              .some((req) => req.url.startsWith("/mcp")),
            false,
          );

          // 4. `disconnect` cancels an in-flight wakeup immediately without waiting on the SSH dial.
          yield* manager.setBridgeEnabled(added.id, true);
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const blockedWakeup = yield* Effect.forkChild(manager.ensureBridgeUpstream(added.id));
          yield* Deferred.await(started);
          yield* manager.disconnect(added.id);
          const cancelled = yield* Fiber.join(blockedWakeup).pipe(Effect.flip);
          assert.strictEqual(cancelled.reason, "bridge_disabled");
        }).pipe(Effect.provide(layer));
      }),
    ),
);
