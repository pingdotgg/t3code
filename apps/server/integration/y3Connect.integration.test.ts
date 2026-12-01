// @effect-diagnostics nodeBuiltinImport:off -- The fixture drives native HTTP and WebSocket connections.
import * as NodeEvents from "node:events";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthMcpApprovalRedirect,
  AuthMcpRegisteredClient,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
} from "@t3tools/contracts";
import { Y3_CONNECT_PATHS } from "@t3tools/contracts/y3Connect";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { openConnector } from "@t3tools/shared/y3ConnectConnector";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpServer } from "effect/http";
import { request } from "undici";
import { vi } from "vite-plus/test";
import { parseRoutes } from "../../../infra/y3-connect/src/config.ts";
import type { GatewayRoute } from "../../../infra/y3-connect/src/Gateway.ts";
import * as HostBindings from "../../../infra/y3-connect/src/HostBindings.ts";
import { makeGateway } from "../../../infra/y3-connect/src/http.ts";
import { makeDpopKey } from "../src/auth/dpop.testkit.ts";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { layerServer } from "../src/server.ts";
import * as ServerRuntimeStartup from "../src/serverRuntimeStartup.ts";

const domain = "connect.example.test";
const origin = `https://${domain}`;
const descriptorPath = "/.well-known/t3/environment";
const sessionPath = "/api/auth/session";
const decodeAccessToken = Schema.decodeUnknownSync(AuthAccessTokenResult);
const decodeMcpApproval = Schema.decodeUnknownSync(AuthMcpApprovalRedirect);
const decodeMcpClient = Schema.decodeUnknownSync(AuthMcpRegisteredClient);
const decodeTicket = Schema.decodeUnknownSync(Schema.Struct({ ticket: Schema.String }));
const socketProtocol = {
  [ORCHESTRATION_PROTOCOL_QUERY_PARAM]: String(ORCHESTRATION_PROTOCOL_VERSION),
};

const startHost = Effect.fnUntraced(function* (staticDir?: string) {
  const proxySecret = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      host: "127.0.0.1",
      noBrowser: true,
      shellEnvironmentPrepared: true,
      staticDir,
      y3ConnectProxySecret: proxySecret,
    })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "y3-connect-host-" })));
  const context = yield* layerServer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_TELEMETRY_ENABLED: "false" } })),
    ),
    Layer.build,
  );
  return yield* Effect.gen(function* () {
    yield* (yield* ServerRuntimeStartup.ServerRuntimeStartup).awaitCommandReady;
    const address = (yield* HttpServer.HttpServer).address;
    if (!("port" in address)) return yield* Effect.die("Expected a TCP listener");
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return {
      environmentId: yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId,
      localPort: address.port,
      proxySecret,
      pairingCode: auth.issuePairingCredential().pipe(Effect.map(({ credential }) => credential)),
    };
  }).pipe(Effect.provideContext(context));
});

type Host = Effect.Success<ReturnType<typeof startHost>>;

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  HostBindings.layer.pipe(
    Layer.provide(NodeSqliteClient.layer({ filename: ":memory:", readerWorker: false })),
  ),
);

const startGateway = Effect.fnUntraced(function* (
  routes: ReadonlyMap<string, GatewayRoute>,
  webDistDir?: string,
) {
  const gateway = yield* makeGateway({
    routes,
    ...(webDistDir === undefined ? {} : { webDistDir }),
  });
  const loopback = yield* Effect.promise(async () => {
    const listening = NodeEvents.EventEmitter.once(gateway.server, "listening");
    gateway.server.listen(0, "127.0.0.1");
    await listening;
    const address = gateway.server.address();
    if (!address || typeof address === "string") throw new Error("Expected a gateway port");
    return new URL(`http://127.0.0.1:${address.port}`);
  });
  return {
    url: loopback,
    request: async (
      path: string,
      init?: { method?: "POST" | "GET"; headers?: Record<string, string>; body?: string },
    ) => {
      const { statusCode, body, headers } = await request(new URL(path, loopback), {
        ...init,
        headers: { ...init?.headers, host: domain },
      });
      const bytes = await body.arrayBuffer();
      return new Response(statusCode === 204 || statusCode === 304 ? null : bytes, {
        status: statusCode,
        headers: Object.entries(headers).flatMap(([name, values]) =>
          (typeof values === "string" ? [values] : (values ?? [])).map(
            (value): [string, string] => [name, value],
          ),
        ),
      });
    },
    connect: async (host: Host, hostToken: string, expectedPublicBaseUrl?: string) => {
      const upgraded = NodeEvents.EventEmitter.once(gateway.server, "upgrade");
      const socket = openConnector({
        serverOrigin: loopback,
        hostToken,
        localPort: host.localPort,
        ...(expectedPublicBaseUrl === undefined
          ? {}
          : { proxySecret: host.proxySecret, expectedPublicBaseUrl }),
      });
      const [[, peer]] = await Promise.all([
        upgraded,
        NodeEvents.EventEmitter.once(socket, "open"),
      ]);
      const closed = new Promise<void>((resolve) => peer.once("close", resolve));
      return { closed, disconnect: () => socket.terminate() };
    },
  };
});

type Gateway = Effect.Success<ReturnType<typeof startGateway>>;

const json = (body: unknown) => ({
  method: "POST" as const,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const form = (body: Record<string, string>, headers?: Record<string, string>) => ({
  method: "POST" as const,
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams(body).toString(),
});

async function enroll(gateway: Gateway, route: GatewayRoute, bindingCode: string) {
  const hostToken = crypto.getRandomValues(new Uint8Array(32)).toHex();
  const response = await gateway.request(
    Y3_CONNECT_PATHS.bind,
    json({ environmentId: route.environmentId, bindingCode, hostToken }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    environmentId: route.environmentId,
    publicBaseUrl: route.publicBaseUrl,
  });
  return hostToken;
}

const exchange = (code: string, headers?: Record<string, string>) =>
  form(
    {
      grant_type: AuthTokenExchangeGrantType,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
      subject_token: code,
    },
    headers,
  );

const redirectUri = "http://localhost:51234/callback";
const verifier = `${"a".repeat(43)}-verifier-for-tests`;
const challenge = "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c";
const register = async (gateway: Gateway, path: string): Promise<string> => {
  const response = await gateway.request(
    `${path}/oauth/mcp/register`,
    json({ redirect_uris: [redirectUri] }),
  );
  expect(response.status).toBe(201);
  return decodeMcpClient(await response.json()).client_id;
};

function openClient(
  gateway: Gateway,
  cleanup: AsyncDisposableStack,
  path: string,
  query = socketProtocol,
) {
  const socket = new NodeWS.WebSocket(
    `ws://${gateway.url.host}${path}/ws?${new URLSearchParams(query)}`,
    {
      headers: { host: domain },
    },
  );
  cleanup.defer(() => socket.terminate());
  return socket;
}

async function upgradeStatus(socket: NodeWS.WebSocket) {
  const status = await new Promise<number | undefined>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("open", () => resolve(101));
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
  return status;
}

async function probe(socket: NodeWS.WebSocket, id: string) {
  const message = NodeEvents.EventEmitter.once(socket, "message");
  socket.send(
    JSON.stringify({ _tag: "Request", id, tag: WS_METHODS.serverProbe, payload: {}, headers: [] }),
  );
  expect(JSON.parse(String((await message)[0]))).toMatchObject({
    _tag: "Exit",
    requestId: id,
    exit: { _tag: "Success" },
  });
}

async function assertPairedSession(input: {
  gateway: Gateway;
  cleanup: AsyncDisposableStack;
  path: string;
  otherPath: string;
  pairing: string;
  type: "Bearer" | "DPoP";
  clock: Clock.Clock;
}) {
  const { gateway, cleanup, path, otherPath, pairing, type, clock } = input;
  const base = `${origin}${path}`;
  const key = makeDpopKey();
  const sign = (method: string, url: string, token: string) =>
    key.sign({ method, url, token, iat: Math.floor(clock.currentTimeMillisUnsafe() / 1000) });
  const tokenPath = "/oauth/token";
  const redeemPairing = (target: string) =>
    gateway.request(
      `${target}${tokenPath}`,
      exchange(
        pairing,
        type === "DPoP" ? { dpop: sign("POST", `${origin}${target}${tokenPath}`, pairing) } : {},
      ),
    );
  expect((await redeemPairing(otherPath)).status).toBe(401);
  const paired = await redeemPairing(path);
  expect(paired.status).toBe(200);
  const { access_token: token, token_type: tokenType } = decodeAccessToken(await paired.json());
  expect(tokenType).toBe(type);
  const authorize = (method: string, url: string) => ({
    authorization: `${type} ${token}`,
    ...(type === "DPoP" ? { dpop: sign(method, url, token) } : {}),
  });
  const checkSession = async (target: string, authenticated: boolean) => {
    const response = await gateway.request(`${target}${sessionPath}`, {
      headers: authorize("GET", `${origin}${target}${sessionPath}`),
    });
    expect(await response.json()).toMatchObject({ authenticated });
  };
  await checkSession(path, true);
  await checkSession(otherPath, false);

  const ticketPath = "/api/auth/websocket-ticket/rpc";
  const minted = await gateway.request(`${path}${ticketPath}`, {
    method: "POST",
    headers: authorize("POST", `${base}${ticketPath}`),
  });
  expect(minted.status).toBe(200);
  const { ticket } = decodeTicket(await minted.json());
  const socketQuery = (target: string) => ({
    ...socketProtocol,
    wsTicket: ticket,
    ...(type === "DPoP" ? { dpop: sign("GET", `${origin}${target}/ws`, ticket) } : {}),
  });
  expect(await upgradeStatus(openClient(gateway, cleanup, otherPath, socketQuery(otherPath)))).toBe(
    401,
  );
  const socket = openClient(gateway, cleanup, path, socketQuery(path));
  await NodeEvents.EventEmitter.once(socket, "open");
  await probe(socket, "initial");
  return { socket, checkSession: () => checkSession(path, true) };
}

it.live(
  "isolates paired HTTP, WebSocket and MCP sessions on two routes of one Y3 Connect domain",
  () =>
    Effect.gen(function* () {
      const [a, b] = yield* Effect.all([startHost(), startHost()], { concurrency: 2 });
      const bindings = yield* HostBindings.HostBindings;
      const routes = yield* parseRoutes(
        JSON.stringify({ [`${origin}/e/a`]: a.environmentId, [`${origin}/e/b`]: b.environmentId }),
      );
      const routeA = routes.get(`${origin}/e/a`)!;
      const routeB = routes.get(`${origin}/e/b`)!;
      const [enrollmentA, enrollmentB] = yield* Effect.all([
        bindings.issueCode(routeA),
        bindings.issueCode(routeB),
      ]);
      const issueCodes = (host: Host) =>
        Effect.all({ Bearer: host.pairingCode, DPoP: host.pairingCode, mcp: host.pairingCode });
      const codes = yield* Effect.all([issueCodes(a), issueCodes(b)]);
      const clock = yield* Clock.Clock;
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })),
        () =>
          Effect.sync(() => {
            vi.useRealTimers();
          }),
      );
      // Keep the gateway and connector heartbeats on the same controlled clock.
      const gateway = yield* startGateway(routes);
      const cleanup = yield* Effect.acquireRelease(
        Effect.sync(() => new AsyncDisposableStack()),
        (stack) => Effect.promise(() => stack.disposeAsync()),
      );
      const { reconnected, assertHostB } = yield* Effect.promise(async () => {
        const tokenA = await enroll(gateway, routeA, enrollmentA);
        const tokenB = await enroll(gateway, routeB, enrollmentB);
        const connectorA = await gateway.connect(a, tokenA, routeA.publicBaseUrl);
        await gateway.connect(b, tokenB, routeB.publicBaseUrl);
        const paths = ["/e/a", "/e/b"] as const;
        const clients = await Promise.all(paths.map((path) => register(gateway, path)));
        const sessions: Array<Awaited<ReturnType<typeof assertPairedSession>>> = [];
        for (const [index, path] of paths.entries()) {
          const other = 1 - index;
          const otherPath = paths[other]!;
          const base = `${origin}${path}`;
          expect(await (await gateway.request(`${path}${descriptorPath}`)).json()).toMatchObject({
            environmentId: [a, b][index]!.environmentId,
          });
          for (const type of ["Bearer", "DPoP"] as const) {
            const session = await assertPairedSession({
              gateway,
              cleanup,
              path,
              otherPath,
              pairing: codes[index]![type],
              type,
              clock,
            });
            if (type === "DPoP") sessions.push(session);
          }

          expect(
            await (
              await gateway.request(`/.well-known/oauth-protected-resource${path}/mcp`)
            ).json(),
          ).toMatchObject({
            resource: `${base}/mcp`,
            authorization_servers: [base],
          });
          expect(
            await (await gateway.request(`/.well-known/oauth-authorization-server${path}`)).json(),
          ).toMatchObject({
            issuer: base,
            token_endpoint: `${base}/oauth/mcp/token`,
          });
          const authorization = {
            response_type: "code",
            client_id: clients[index]!,
            redirect_uri: redirectUri,
            resource: `${base}/mcp`,
            code_challenge: challenge,
            code_challenge_method: "S256",
            state: "integration",
          };
          const search = new URLSearchParams(authorization);
          const handoff = await gateway.request(`${path}/oauth/mcp/authorize?${search}`);
          expect(handoff.status).toBe(302);
          expect(handoff.headers.get("location")).toBe(`${base}/connect-agent?${search}`);
          const approval = await gateway.request(
            `${path}/oauth/mcp/decision`,
            json({
              authorization,
              decision: {
                _tag: "pairing-code",
                access: "read-only",
                code: codes[index]!.mcp,
              },
            }),
          );
          expect(approval.status).toBe(200);
          const callback = new URL(decodeMcpApproval(await approval.json()).redirectTo);
          expect(callback.searchParams.get("iss")).toBe(base);
          const redeem = (target: string, client: string) =>
            gateway.request(
              `${target}/oauth/mcp/token`,
              form({
                grant_type: "authorization_code",
                client_id: client,
                redirect_uri: redirectUri,
                code: callback.searchParams.get("code")!,
                code_verifier: verifier,
                resource: `${origin}${target}/mcp`,
              }),
            );
          const wrong = await redeem(otherPath, clients[other]!);
          expect(wrong.status).toBe(400);
          expect(await wrong.json()).toMatchObject({ error: "invalid_grant" });
          expect((await redeem(path, clients[index]!)).status).toBe(200);
        }
        expect((await gateway.request(`/e/missing${descriptorPath}`)).status).toBe(404);
        expect(await upgradeStatus(openClient(gateway, cleanup, "/e/missing"))).toBe(404);
        const [sessionA, sessionB] = sessions;
        const closed = NodeEvents.EventEmitter.once(sessionA!.socket, "close");
        connectorA.disconnect();
        await Promise.all([closed, connectorA.closed]);
        expect((await gateway.request(`/e/a${descriptorPath}`)).status).toBe(503);
        await sessionB!.checkSession();
        await probe(sessionB!.socket, "after-disconnect");

        const reconnected = await gateway.connect(a, tokenA, routeA.publicBaseUrl);
        expect((await gateway.request(`/e/a${descriptorPath}`)).status).toBe(200);
        const assertHostB = async () => {
          await sessionB!.checkSession();
          await probe(sessionB!.socket, "after-revocation");
        };
        return { reconnected, assertHostB };
      });
      yield* bindings.revokeHost(a.environmentId);
      yield* Effect.promise(async () => {
        vi.advanceTimersByTime(5_000);
        await reconnected.closed;
        expect((await gateway.request(`/e/a${descriptorPath}`)).status).toBe(503);
        expect(await upgradeStatus(openClient(gateway, cleanup, "/e/a"))).toBe(503);
        await assertHostB();
      });
    }).pipe(Effect.provide(layerTest)),
);

it.live(
  "keeps a legacy root cookie when a scoped second host and trusted web distribution are added",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "y3-connect-web-" });
      const dist = path.join(tmp, "gateway");
      const upstream = path.join(tmp, "upstream");
      const bundle = "/assets/entry-AbCd1234.js";
      const appHtml = `<!doctype html><script type="module" src="/__y3-web${bundle}"></script>`;
      const hostHtml = '<!doctype html><script src="/assets/untrusted.js"></script>';
      yield* fs.makeDirectory(path.join(dist, "assets"), { recursive: true });
      yield* fs.makeDirectory(path.join(upstream, "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(dist, "index.html"), appHtml);
      yield* fs.writeFileString(path.join(dist, bundle), "// gateway distribution");
      yield* fs.writeFileString(path.join(upstream, "index.html"), hostHtml);
      yield* fs.writeFileString(
        path.join(upstream, "assets/untrusted.js"),
        "// upstream distribution",
      );
      const [a, b] = yield* Effect.all([startHost(upstream), startHost(upstream)], {
        concurrency: 2,
      });
      const bindings = yield* HostBindings.HostBindings;
      const legacyRoutes = yield* parseRoutes(JSON.stringify({ [origin]: a.environmentId }));
      const enrollmentA = yield* bindings.issueCode();
      const pairing = yield* a.pairingCode;
      const [tokenA, cookie] = yield* Effect.scoped(
        Effect.gen(function* () {
          const gateway = yield* startGateway(legacyRoutes);
          return yield* Effect.promise(async () => {
            const token = await enroll(gateway, legacyRoutes.get(origin)!, enrollmentA);
            await gateway.connect(a, token);
            expect(await (await gateway.request("/")).text()).toBe(hostHtml);
            const response = await gateway.request(
              "/api/auth/browser-session",
              json({ credential: pairing }),
            );
            expect(response.status).toBe(200);
            const cookie = response.headers.getSetCookie()[0]!;
            expect(cookie).toMatch(/; HttpOnly(?:;|$)/iu);
            expect(cookie).toMatch(/; Secure(?:;|$)/iu);
            return [token, cookie.split(";", 1)[0]!] as const;
          });
        }),
      );
      const routes = yield* parseRoutes(
        JSON.stringify({ [origin]: a.environmentId, [`${origin}/e/b`]: b.environmentId }),
      );
      const routeB = routes.get(`${origin}/e/b`)!;
      const enrollmentB = yield* bindings.issueCode(routeB);
      const gateway = yield* startGateway(routes, dist);
      yield* Effect.promise(async () => {
        await using cleanup = new AsyncDisposableStack();
        await gateway.connect(a, tokenA);
        await gateway.connect(b, await enroll(gateway, routeB, enrollmentB), routeB.publicBaseUrl);
        expect(
          await (await gateway.request(sessionPath, { headers: { cookie } })).json(),
        ).toMatchObject({ authenticated: true });
        const rootSocket = new NodeWS.WebSocket(
          `ws://${gateway.url.host}/ws?${new URLSearchParams(socketProtocol)}`,
          { headers: { host: domain, cookie } },
        );
        cleanup.defer(() => rootSocket.terminate());
        await NodeEvents.EventEmitter.once(rootSocket, "open");
        await probe(rootSocket, "legacy-cookie");
        expect(
          await (await gateway.request(`/e/b${sessionPath}`, { headers: { cookie } })).json(),
        ).toMatchObject({ authenticated: false });
        for (const page of ["/", "/e/b/pair", "/e/b/connect-agent"]) {
          const response = await gateway.request(page);
          expect(response.status).toBe(200);
          expect(response.headers.get("content-security-policy")).toContain(
            `script-src ${origin}/__y3-web/`,
          );
          expect(await response.text()).toBe(appHtml);
        }
        const js = await gateway.request(`/__y3-web${bundle}`);
        expect(js.headers.get("content-type")).toContain("javascript");
        expect(await js.text()).toBe("// gateway distribution");
        for (const [url, body] of [
          ["/e/b/assets/untrusted.js", "// upstream distribution"],
          ["/e/b/assets/absent.html", hostHtml],
        ]) {
          const response = await gateway.request(url!);
          expect(response.headers.get("content-type")).toBe("application/octet-stream");
          expect(response.headers.get("content-disposition")).toBe("attachment");
          expect(response.headers.get("x-content-type-options")).toBe("nosniff");
          expect(response.headers.get("content-security-policy")).toBe(
            "sandbox; default-src 'none'",
          );
          expect(await response.text()).toBe(body);
        }
      });
    }).pipe(Effect.provide(layerTest)),
);
