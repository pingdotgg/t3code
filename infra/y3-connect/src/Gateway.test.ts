import * as NodeEvents from "node:events";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- This fixture writes an isolated static build.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- These are native fixture file paths.
import * as NodePath from "node:path";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests use a real loopback HTTP and WebSocket origin.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The rejected upgrade is tested with a half-open native stream.
import * as NodeStream from "node:stream";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { EnvironmentId } from "@t3tools/contracts";
import {
  Y3_CONNECT_PATHS,
  formatY3ConnectPublicBaseUrl,
  type Y3ConnectRouteId,
} from "@t3tools/contracts/y3Connect";
import { expect, it, vi } from "vite-plus/test";

import { openConnector } from "@t3tools/shared/y3ConnectConnector";
import { createGateway } from "./Gateway.ts";
import { rejectUpgrade } from "./proxy.ts";
import { maxStreamsPerHost, tunnelProtocol } from "@t3tools/shared/y3ConnectTransport";

it("flushes an upgrade rejection and closes the socket even if the peer keeps writing", async () => {
  let reply = "";
  const socket = new NodeStream.Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      reply += chunk.toString();
      callback();
    },
  });
  using _socket = { [Symbol.dispose]: () => socket.destroy() };
  const finished = NodeEvents.EventEmitter.once(socket, "finish");
  rejectUpgrade(socket, 401);
  await finished;
  expect(reply).toBe(
    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n",
  );
  expect(socket.destroyed).toBe(true);
});

async function listen(server: NodeHttp.Server) {
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP listener");
  return new URL(`http://127.0.0.1:${address.port}`);
}

function request(url: URL, options: NodeHttp.RequestOptions, body?: string) {
  return new Promise<{
    status: number | undefined;
    headers: NodeHttp.IncomingHttpHeaders;
    body: string;
  }>((resolve, reject) => {
    const req = NodeHttp.request(url, options, (res) => {
      res.setEncoding("utf8");
      let responseBody = "";
      res.on("data", (chunk: string) => (responseBody += chunk));
      res.once("error", reject);
      res.once("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: responseBody }),
      );
    });
    req.once("error", reject);
    req.end(body);
  });
}

it("forwards HTTP and live WebSockets only to the mapped host and closes them with the connector", async () => {
  const echo = new NodeWS.WebSocketServer({ noServer: true });
  const releaseAssets = Promise.withResolvers<void>();
  const origin = NodeHttp.createServer((req, res) => {
    if (req.url?.startsWith("/assets/")) {
      void releaseAssets.promise.then(() => res.writeHead(200).end(req.url));
      return;
    }
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("set-cookie", ["one=1", "two=2"]);
    res.setHeader("x-environment-host", req.headers.host ?? "");
    res.setHeader("x-environment-proto", req.headers["x-forwarded-proto"] ?? "");
    req.pipe(res);
  });
  origin.on("upgrade", (req, socket, head) => {
    echo.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
    });
  });
  await using _origin = {
    [Symbol.asyncDispose]: async () => {
      for (const client of echo.clients) client.terminate();
      echo.close();
      origin.closeAllConnections();
      await new Promise<void>((resolve) => origin.close(() => resolve()));
    },
  };
  const upstream = await listen(origin);
  const host = { environmentId: EnvironmentId.make("host") };
  const hostToken = "a".repeat(64);
  const gateway = createGateway({
    routes: new Map([
      [
        "host.example.test",
        {
          ...host,
          origin: new URL("https://host.example.test"),
          publicBaseUrl: "https://host.example.test",
        },
      ],
      [
        "other.example.test",
        {
          environmentId: EnvironmentId.make("other"),
          origin: new URL("https://other.example.test"),
          publicBaseUrl: "https://other.example.test",
        },
      ],
    ]),
    authorize: (token) => Promise.resolve(token === hostToken ? host : null),
    control: (_req, res) => res.writeHead(204).end(),
  });
  await using _gateway = { [Symbol.asyncDispose]: gateway.close };
  const gatewayOrigin = await listen(gateway.server);
  const address = new URL("/echo", gatewayOrigin);
  function attemptTunnel(token: string) {
    return request(new URL(Y3_CONNECT_PATHS.tunnel, gatewayOrigin), {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        "sec-websocket-protocol": tunnelProtocol,
        authorization: `Bearer ${token}`,
      },
    });
  }
  expect((await attemptTunnel("b".repeat(64))).status).toBe(401);
  const connector = openConnector({
    serverOrigin: gatewayOrigin,
    localPort: Number(upstream.port),
    hostToken,
  });
  using _connector = { [Symbol.dispose]: () => connector.terminate() };
  await NodeEvents.EventEmitter.once(connector, "open");
  expect((await attemptTunnel(hostToken)).status).toBe(409);

  const approval = await request(
    new URL("/oauth/mcp/approval", gatewayOrigin),
    { method: "POST", headers: { host: "host.example.test", "content-type": "application/json" } },
    '{"decision":"test"}',
  );
  expect(approval.status).toBe(200);
  expect(approval.body).toBe('{"decision":"test"}');

  const body = "Y3".repeat(256 * 1024);
  const response = await request(
    address,
    {
      method: "POST",
      headers: { host: "host.example.test", "x-forwarded-proto": "http" },
    },
    body,
  );
  expect(response.status).toBe(200);
  expect(response.body).toBe(body);
  expect(response.headers["set-cookie"]).toEqual(["one=1", "two=2"]);
  expect(response.headers["x-environment-host"]).toBe("host.example.test");
  expect(response.headers["x-environment-proto"]).toBe("https");
  expect((await request(address, { headers: { host: "other.example.test" } })).status).toBe(503);

  const assetPaths = Array.from({ length: 219 }, (_, index) => `/assets/chunk-${index}.js`);
  const assetAgent = new NodeHttp.Agent({ maxSockets: maxStreamsPerHost + 16 });
  using _assetAgent = { [Symbol.dispose]: () => assetAgent.destroy() };
  const receivedAssets = Promise.withResolvers<void>();
  let receivedCount = 0;
  gateway.server.on("request", (req) => {
    if (req.url?.startsWith("/assets/") && ++receivedCount === maxStreamsPerHost + 1) {
      receivedAssets.resolve();
    }
  });
  const [responses] = await Promise.all([
    Promise.all(
      assetPaths.map((path) =>
        request(new URL(path, gatewayOrigin), {
          agent: assetAgent,
          headers: { host: "host.example.test" },
        }),
      ),
    ),
    receivedAssets.promise.then(() => releaseAssets.resolve()),
  ]);
  expect(responses.filter((response) => response.status !== 200)).toEqual([]);
  expect(responses.map((response) => response.body)).toEqual(assetPaths);

  address.protocol = "ws:";
  const client = new NodeWS.WebSocket(address, { headers: { host: "host.example.test" } });
  using _client = { [Symbol.dispose]: () => client.terminate() };
  await NodeEvents.EventEmitter.once(client, "open");
  const received = NodeEvents.EventEmitter.once(client, "message");
  client.send("Y3 WebSocket");
  expect(String((await received)[0])).toBe("Y3 WebSocket");

  const closed = NodeEvents.EventEmitter.once(client, "close");
  connector.terminate();
  await closed;
  address.protocol = "http:";
  expect((await request(address, { headers: { host: "host.example.test" } })).status).toBe(503);
});

function mappedRoutes(origin: string, paths: ReadonlyArray<Y3ConnectRouteId | undefined>) {
  return new Map(
    paths.map((routeId) => {
      const publicBaseUrl = formatY3ConnectPublicBaseUrl(origin, routeId);
      return [
        publicBaseUrl,
        {
          environmentId: EnvironmentId.make(routeId ?? "root"),
          origin: new URL(origin),
          publicBaseUrl,
          ...(routeId === undefined ? {} : { routeId }),
        },
      ];
    }),
  );
}

it("isolates two scoped tunnels and a legacy root on one hostname", async () => {
  const host = "shared.example.test";
  const rootUrl = `https://${host}`;
  const headers = { host, cookie: "t3_session_1234=legacy; unrelated=ignored" };
  const scopedRoutes = mappedRoutes(rootUrl, [undefined, "a", "b"]);
  const token = { root: "0".repeat(64), a: "a".repeat(64), b: "b".repeat(64) };
  const authorized = new Map([
    [token.root, scopedRoutes.get(rootUrl)!],
    [token.a, scopedRoutes.get(`${rootUrl}/e/a`)!],
    [token.b, scopedRoutes.get(`${rootUrl}/e/b`)!],
  ]);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  await using cleanup = new AsyncDisposableStack();
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sessionCookie = "t3_session_1234=legacy; Path=/; HttpOnly; Secure; SameSite=Lax";
  const inspect = (req: NodeHttp.IncomingMessage) => ({
    path: req.url,
    cookie: req.headers.cookie,
    base: req.headers["x-y3-connect-public-base-url"],
    sig: req.headers["x-y3-connect-proxy-sig"],
    prefix: req.headers["x-forwarded-prefix"],
  });
  async function fixture(id: string) {
    const ws = new NodeWS.WebSocketServer({ noServer: true });
    ws.on("headers", (headers) =>
      headers.push(
        `Set-Cookie: ${sessionCookie}`,
        'Clear-Site-Data: "storage"',
        `Location: ${rootUrl}/e/b/pair`,
      ),
    );
    const server = NodeHttp.createServer((req, res) => {
      const data = JSON.stringify({ id, ...inspect(req) });
      res.setHeader("content-type", "application/json");
      res.setHeader("set-cookie", [sessionCookie, "foreign=blocked"]);
      res.setHeader("cache-control", "public, max-age=3600");
      res.setHeader("clear-site-data", '"storage"');
      res.setHeader("refresh", "0; url=/pair");
      res.setHeader("service-worker-allowed", "/");
      if (req.url === "/api/hold") {
        held.resolve();
        void release.promise.then(() => res.end(data));
      } else if (req.url?.startsWith("/api/content/")) {
        res.setHeader("content-type", decodeURIComponent(req.url.slice("/api/content/".length)));
        res.end("active format");
      } else {
        const url = new URL(req.url ?? "/", rootUrl);
        const location = url.searchParams.get("location");
        if (location !== null) {
          res.writeHead(Number(url.searchParams.get("status")), { location }).end();
        } else res.end(data);
      }
    });
    server.on("upgrade", (req, socket, head) => {
      ws.handleUpgrade(req, socket, head, (client) => {
        client.on("message", () => client.send(JSON.stringify({ id, ...inspect(req) })));
      });
    });
    cleanup.defer(async () => {
      for (const client of ws.clients) client.terminate();
      ws.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return Number((await listen(server)).port);
  }
  const [localA, localB, localRoot] = await Promise.all([
    fixture("a"),
    fixture("b"),
    fixture("root"),
  ]);
  const gateway = createGateway({
    routes: scopedRoutes,
    control: (_req, res) => res.writeHead(204).end(),
    authorize: (credential) => Promise.resolve(authorized.get(credential) ?? null),
  });
  cleanup.defer(gateway.close);
  const origin = await listen(gateway.server);
  const get = (path: string) => request(origin, { path, headers });
  const start = async (id: keyof typeof token, localPort: number, capable = true) => {
    const upgraded = NodeEvents.EventEmitter.once(gateway.server, "upgrade");
    const socket = openConnector({
      serverOrigin: origin,
      hostToken: token[id],
      localPort,
      ...(capable
        ? { proxySecret: "x".repeat(64), expectedPublicBaseUrl: `${rootUrl}/e/${id}` }
        : {}),
    });
    cleanup.defer(() => socket.terminate());
    const open = NodeEvents.EventEmitter.once(socket, "open");
    const [, peer] = await upgraded;
    const closed = new Promise<void>((resolve) => peer.once("close", resolve));
    await open;
    return { socket, closed };
  };
  await start("root", localRoot, false);
  await start("b", localB);
  const outdatedA = await start("a", localA, false);
  expect(await get("/e/a/api/echo")).toMatchObject({
    status: 503,
    headers: { "cache-control": "no-store" },
  });
  outdatedA.socket.terminate();
  await outdatedA.closed;
  const connectorA = await start("a", localA);

  for (const path of [
    "/e/missing/api/echo",
    "/e/A/api/echo",
    "/e/a/../b/api/echo",
    "/e/a%2fb/ws",
    "/e/a/api/a%5Cb",
    "/%65/a/api/echo",
    "/x/../e/a/api/echo",
    "/.well-known/oauth-protected-resource/e/a/ws",
    "/.well-known/oauth-protected-resource/e/A/mcp",
    "/.well-known/oauth-protected-resource%2fe/a/mcp",
    "/.well-known/oauth-authorization-server/e/missing",
    "/.well-known/oauth-authorization-server/e/a/",
  ]) {
    expect(await get(path), path).toMatchObject({
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  }
  expect((await get("/")).status).toBe(503);
  expect((await get("/e/a/pair")).status).toBe(503);
  expect((await get(Y3_CONNECT_PATHS.descriptor)).status).toBe(204);
  const scoped = await request(origin, {
    path: "/e/a/api/echo?key=%2F&key=two",
    headers: {
      ...headers,
      "x-y3-connect-public-base-url": `${rootUrl}/e/b`,
      "x-y3-connect-proxy-sig": "spoof",
      "x-forwarded-prefix": "/bogus",
    },
  });
  expect(scoped.status).toBe(200);
  expect(JSON.parse(scoped.body)).toEqual({
    id: "a",
    path: "/api/echo?key=%2F&key=two",
    base: `${rootUrl}/e/a`,
    sig: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
  expect(scoped.headers).toMatchObject({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  for (const name of ["set-cookie", "clear-site-data", "refresh", "service-worker-allowed"])
    expect(scoped.headers[name]).toBeUndefined();
  const legacy = await get("/api/auth/session");
  expect(JSON.parse(legacy.body)).toEqual({
    id: "root",
    path: "/api/auth/session",
    cookie: "t3_session_1234=legacy",
  });
  expect(legacy.headers["set-cookie"]).toEqual([sessionCookie]);
  expect((await get("/api/echo")).headers["set-cookie"]).toBeUndefined();
  expect(
    JSON.parse((await get("/.well-known/oauth-protected-resource/e/b/mcp?x=1")).body),
  ).toMatchObject({
    id: "b",
    path: "/.well-known/oauth-protected-resource?x=1",
    base: `${rootUrl}/e/b`,
  });
  expect(JSON.parse((await get("/.well-known/oauth-authorization-server/e/a")).body)).toMatchObject(
    { id: "a", path: "/.well-known/oauth-authorization-server", base: `${rootUrl}/e/a` },
  );
  const authorize = "/oauth/mcp/authorize";
  const localApproval = "/e/b/connect-agent?state=opaque";
  for (const [path, status, location, method, expectedStatus, allowed] of [
    ...[302, 307, 308].map(
      (status) => ["/api/redirect", status, localApproval, "GET", 502, false] as const,
    ),
    ["/api/redirect", 200, localApproval, "GET", 200, false],
    [authorize, 200, localApproval, "GET", 200, false],
    [authorize, 307, localApproval, "GET", 502, false],
    [authorize, 308, localApproval, "GET", 502, false],
    [authorize, 302, localApproval, "DELETE", 502, false],
    ["/oauth/mcp/decision", 303, localApproval, "POST", 502, false],
    [authorize, 302, `${rootUrl}/e/a/connect-agent`, "GET", 502, false],
    [authorize, 302, "/", "GET", 502, false],
    [authorize, 302, "../../../connect-agent", "GET", 502, false],
    [authorize, 302, "/e/b/../a/connect-agent", "GET", 502, false],
    [authorize, 302, "/e/b", "GET", 502, false],
    [authorize, 302, "http://external.test/callback", "GET", 502, false],
    [authorize, 302, "//external.test/callback", "GET", 502, false],
    [authorize, 302, "javascript:void(0)", "GET", 502, false],
    [authorize, 302, "data:text/html,blocked", "GET", 502, false],
    [authorize, 302, "vbscript:blocked", "GET", 502, false],
    [authorize, 302, `${rootUrl}${localApproval}`, "GET", 302, true],
    [authorize, 302, "../../connect-agent?state=opaque", "GET", 302, true],
    [authorize, 303, localApproval, "HEAD", 303, true],
    [authorize, 302, "https://external.test/callback?code=opaque", "GET", 302, true],
    [authorize, 302, "http://127.0.0.1:7890/callback", "GET", 302, true],
    [authorize, 302, "http://localhost:7890/callback", "GET", 302, true],
    [authorize, 302, "cursor://extension/callback?code=opaque", "GET", 302, true],
    [authorize, 302, "vscode://extension/callback?code=opaque", "GET", 302, true],
  ] as const) {
    const query = new URLSearchParams({ status: String(status), location });
    const result = await request(origin, { path: `/e/b${path}?${query}`, method, headers });
    const testCase = `${method} ${path} with ${status} Location: ${location}`;
    expect(result.status, testCase).toBe(expectedStatus);
    expect(result.headers.location, testCase).toBe(allowed ? location : undefined);
  }
  const rootAuthorize = (location: string) =>
    get(`${authorize}?${new URLSearchParams({ status: "302", location })}`);
  expect(await rootAuthorize("/connect-agent")).toMatchObject({
    status: 302,
    headers: { location: "/connect-agent" },
  });
  for (const location of [
    localApproval,
    "/.well-known/oauth-authorization-server/e/b",
    "/.well-known/oauth-protected-resource/e/b/mcp",
    `blob:${rootUrl}/callback`,
  ]) {
    const result = await rootAuthorize(location);
    expect(result.status).toBe(502);
    expect(result.headers.location).toBeUndefined();
  }
  for (const type of ["text/html", "application/xhtml+xml", "image/svg+xml", "text/javascript"]) {
    const path = "/api/content/" + type;
    expect(await get(`/e/b${path}`)).toMatchObject({
      status: 200,
      headers: {
        "content-disposition": "attachment",
        "content-security-policy": "sandbox; default-src 'none'",
        "x-content-type-options": "nosniff",
        "content-type": "application/octet-stream",
      },
    });
  }
  const mjpeg = await get("/e/b/api/content/multipart/x-mixed-replace;%20boundary=frame");
  expect(mjpeg).toMatchObject({
    status: 200,
    headers: {
      "content-type": "multipart/x-mixed-replace; boundary=frame",
      "content-security-policy": "sandbox; default-src 'none'",
      "x-content-type-options": "nosniff",
    },
  });
  expect(mjpeg.headers["content-disposition"]).toBeUndefined();

  const makeWs = (id: string) => {
    const ws = new NodeWS.WebSocket(`ws://${origin.host}/e/${id}/ws?ticket=sample`, { headers });
    cleanup.defer(() => ws.terminate());
    return ws;
  };
  const unknownWs = makeWs("missing");
  const rejected = NodeEvents.EventEmitter.once(unknownWs, "unexpected-response");
  expect((await rejected)[1].statusCode).toBe(404);
  unknownWs.on("error", () => {});
  unknownWs.terminate();
  const clientA = makeWs("a");
  const clientB = makeWs("b");
  const upgradedB = NodeEvents.EventEmitter.once(clientB, "upgrade");
  await Promise.all([
    NodeEvents.EventEmitter.once(clientA, "open"),
    NodeEvents.EventEmitter.once(clientB, "open"),
  ]);
  const [upgradeResponseB] = await upgradedB;
  expect(upgradeResponseB.headers["set-cookie"]).toBeUndefined();
  expect(upgradeResponseB.headers["clear-site-data"]).toBeUndefined();
  expect(upgradeResponseB.headers.location).toBeUndefined();
  async function echoB() {
    const message = NodeEvents.EventEmitter.once(clientB, "message");
    clientB.send("test");
    expect(JSON.parse(String((await message)[0]))).toEqual({
      id: "b",
      path: "/ws?ticket=sample",
      base: `${rootUrl}/e/b`,
      sig: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
  }
  await echoB();
  const pending = get("/e/b/api/hold");
  await held.promise;
  const closed = NodeEvents.EventEmitter.once(clientA, "close");
  connectorA.socket.terminate();
  await Promise.all([closed, connectorA.closed]);
  expect((await get("/e/a/api/echo")).status).toBe(503);
  await echoB();
  const reconnected = await start("a", localA);
  expect((await get("/e/a/api/echo")).status).toBe(200);
  authorized.delete(token.a);
  vi.advanceTimersByTime(5_000);
  await reconnected.closed;
  expect((await get("/e/a/api/echo")).status).toBe(503);
  await echoB();
  release.resolve();
  expect(JSON.parse((await pending).body)).toMatchObject({ id: "b", path: "/api/hold" });
});

it.each([false, true])(
  "serves only trusted navigation and assets (forced root-only: %s)",
  async (forceGatewayWeb) => {
    await using cleanup = new AsyncDisposableStack();
    const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "y3-web-"));
    cleanup.defer(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
    const dist = NodePath.join(tmp, "dist");
    await NodeFSP.mkdir(NodePath.join(dist, "assets"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(tmp, "secret.js"), "outside");
    await NodeFSP.symlink(NodePath.join(tmp, "secret.js"), NodePath.join(dist, "escape.js"));
    const html = '<!doctype html><script>console.log("trusted")</script>';
    await NodeFSP.writeFile(NodePath.join(dist, "index.html"), html);
    await NodeFSP.writeFile(NodePath.join(dist, "assets", "entry-AbCd1234.js"), "trusted asset");
    const host = "app.example.test";
    const root = `https://${host}`;
    const publicBaseUrl = forceGatewayWeb ? root : `${root}/e/a`;
    const routes = mappedRoutes(root, forceGatewayWeb ? [undefined] : ["a"]);
    const local = NodeHttp.createServer((_req, res) =>
      res.writeHead(200, { "content-type": "text/html" }).end("<script>untrusted()</script>"),
    );
    cleanup.defer(async () => {
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    });
    const localOrigin = await listen(local);
    const token = "a".repeat(64);
    const gateway = createGateway({
      routes,
      webDistDir: dist,
      forceGatewayWeb,
      authorize: async (value) => (value === token ? routes.get(publicBaseUrl)! : null),
      control: (_req, res) => res.writeHead(404).end(),
    });
    cleanup.defer(gateway.close);
    const origin = await listen(gateway.server);
    const connector = openConnector({
      serverOrigin: origin,
      hostToken: token,
      localPort: Number(localOrigin.port),
      proxySecret: "configured",
      expectedPublicBaseUrl: publicBaseUrl,
    });
    cleanup.defer(() => connector.terminate());
    await NodeEvents.EventEmitter.once(connector, "open");
    const get = (path: string, method = "GET") =>
      request(origin, { path, method, headers: { host, accept: "text/html" } });
    const prefix = forceGatewayWeb ? "" : "/e/a";
    for (const path of [
      "/",
      ...(forceGatewayWeb ? [] : [prefix, `${prefix}/`]),
      `${prefix}/pair`,
      `${prefix}/connect-agent`,
      `${prefix}/threads/123`,
    ]) {
      expect(await get(path)).toMatchObject({
        status: 200,
        body: html,
        headers: { "cache-control": "no-store" },
      });
    }
    const policy = (await get("/")).headers["content-security-policy"];
    const csp = typeof policy === "string" ? policy.split("; ") : [];
    expect(csp).toContain("connect-src 'self' https: wss: http: ws:");
    expect(csp).toContain("frame-src 'self' https: http: blob:");
    expect(csp.find((directive) => directive.startsWith("script-src "))).toMatch(
      /^script-src https:\/\/app\.example\.test\/__y3-web\/ 'wasm-unsafe-eval' 'sha256-[\w+/]+=*'$/u,
    );
    expect(csp.find((directive) => directive.startsWith("worker-src "))).toBe(
      `worker-src https://${host}/__y3-web/ blob:`,
    );
    expect(await get(`${prefix}/pair`, "HEAD")).toMatchObject({ status: 200, body: "" });
    if (forceGatewayWeb) {
      expect(await get("/assets/untrusted.js")).toMatchObject({
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff",
        },
      });
      expect((await get("/e/a/pair")).status).toBe(404);
    }
    expect(await get("/__y3-web/assets/entry-AbCd1234.js")).toMatchObject({
      status: 200,
      body: "trusted asset",
      headers: { "cache-control": "public, max-age=31536000, immutable" },
    });
    for (const path of [
      "/__y3-web/escape.js",
      "/__y3-web/%2e%2e/secret.js",
      "/__y3-web/assets%2fentry-AbCd1234.js",
      ...(forceGatewayWeb ? [] : ["/.well-known/t3/environment"]),
    ]) {
      expect((await get(path)).status, path).toBe(404);
    }
  },
);
