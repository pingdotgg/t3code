import * as NodeEvents from "node:events";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture captures the actual loopback request.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it, vi } from "vite-plus/test";

import { openConnector } from "./y3ConnectConnector.ts";
import { streamAuthority, transport } from "./y3ConnectTransport.ts";

it("closes a half-open gateway connection after a missed heartbeat", async () => {
  const gateway = new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 });
  await using _gateway = {
    [Symbol.asyncDispose]: async () => {
      for (const client of gateway.clients) client.terminate();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    },
  };
  await NodeEvents.EventEmitter.once(gateway, "listening");
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  const connected = NodeEvents.EventEmitter.once(gateway, "connection");
  const connector = openConnector({
    serverOrigin: new URL(`http://127.0.0.1:${address.port}`),
    hostToken: "a".repeat(64),
    localPort: 1,
  });
  using _connector = { [Symbol.dispose]: () => connector.terminate() };
  const [[peer]] = await Promise.all([connected, NodeEvents.EventEmitter.once(connector, "open")]);

  using ping = vi.spyOn(connector, "ping");
  const pong = NodeEvents.EventEmitter.once(connector, "pong");
  vi.advanceTimersByTime(5_000);
  expect(ping).toHaveBeenCalledTimes(1);
  await pong;
  expect(connector.readyState).toBe(NodeWS.WebSocket.OPEN);

  peer.pause();
  const closed = NodeEvents.EventEmitter.once(connector, "close");
  vi.advanceTimersByTime(5_000);
  expect(ping).toHaveBeenCalledTimes(2);
  expect(connector.readyState).toBe(NodeWS.WebSocket.OPEN);
  vi.advanceTimersByTime(5_000);
  await closed;
  expect(connector.readyState).toBe(NodeWS.WebSocket.CLOSED);
  expect(vi.getTimerCount()).toBe(0);
});

const publicOrigin = "https://connect.example.test";
const routed = `${publicOrigin}/e/work`;

it.each([
  { name: "scoped pin", pin: routed, secret: true, capable: true, allowRoot: false },
  { name: "root pin", pin: publicOrigin, secret: true, capable: true, allowRoot: true },
  { name: "no pin", pin: undefined, secret: true, capable: false, allowRoot: true },
  { name: "invalid pin", pin: "invalid", secret: true, capable: false, allowRoot: false },
  {
    name: "scoped pin without secret",
    pin: routed,
    secret: false,
    capable: false,
    allowRoot: false,
  },
])(
  "validates tunneled URLs and signing with $name",
  async ({ pin, secret, capable, allowRoot }) => {
    await using cleanup = new AsyncDisposableStack();
    const target = "/api/value?arg=%2f&arg=+";
    let requests = 0;
    const local = NodeHttp.createServer((req, res) => {
      requests++;
      res.end(
        JSON.stringify({
          path: req.url,
          base: req.headers["x-y3-connect-public-base-url"],
          sig: req.headers["x-y3-connect-proxy-sig"],
        }),
      );
    });
    local.on("upgrade", (_req, socket) => {
      requests++;
      socket.end("HTTP/1.1 500 Unexpected upgrade\r\nConnection: close\r\n\r\n");
    });
    cleanup.defer(async () => {
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    });
    local.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(local, "listening");
    const localAddress = local.address();
    if (localAddress === null || typeof localAddress === "string") throw new Error("Expected TCP");
    const gateway = new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanup.defer(async () => {
      for (const client of gateway.clients) client.terminate();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    });
    await NodeEvents.EventEmitter.once(gateway, "listening");
    const address = gateway.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP");
    const connected = NodeEvents.EventEmitter.once(gateway, "connection");
    const connector = openConnector({
      serverOrigin: new URL(`http://127.0.0.1:${address.port}`),
      hostToken: "a".repeat(64),
      localPort: localAddress.port,
      ...(pin === undefined ? {} : { expectedPublicBaseUrl: pin }),
      ...(secret ? { proxySecret: "test-key" } : {}),
    });
    cleanup.defer(() => connector.terminate());
    const [[peer, upgrade]] = await Promise.all([
      connected,
      NodeEvents.EventEmitter.once(connector, "open"),
    ]);
    expect(upgrade.headers["x-y3-connect-capabilities"]).toBe(
      capable ? "scoped-routes" : undefined,
    );
    const session = NodeHttp2.connect("http://y3-tunnel.invalid", {
      createConnection: () => transport(peer),
    });
    cleanup.defer(() => {
      session.destroy();
    });
    const send = async (base?: string, upgrade = false) => {
      const stream = session.request(
        { ":method": "CONNECT", ":authority": streamAuthority },
        { endStream: false },
      );
      await NodeEvents.EventEmitter.once(stream, "response");
      stream.write(
        [
          `${upgrade ? "GET" : "POST"} ${target} HTTP/1.1`,
          "Host: connect.example.test",
          ...(upgrade ? ["Connection: Upgrade", "Upgrade: websocket"] : ["Connection: close"]),
          "Content-Length: 0",
          "X-Y3-Connect-Proxy-Sig: forged",
          ...(base === undefined ? [] : [`X-Y3-Connect-Public-Base-Url: ${base}`]),
          "",
          "",
        ].join("\r\n"),
      );
      stream.setEncoding("utf8");
      let raw = "";
      for await (const chunk of stream) raw += chunk;
      stream.destroy();
      return raw;
    };
    const rejected = /^HTTP\/1\.1 403 /u;
    const signsScoped = capable && pin === routed;
    if (signsScoped) {
      expect(await send(routed)).toContain(
        JSON.stringify({
          path: target,
          base: routed,
          sig: "33fb09cf982890b0d04e1cd84ac3c06aee51103a87210369a95e4bcaf4ad4787",
        }),
      );
    } else {
      const result = await send(routed);
      expect(result).toMatch(rejected);
    }
    if (allowRoot) expect(await send()).toContain(JSON.stringify({ path: target }));
    else {
      expect(await send()).toMatch(rejected);
      expect(await send(undefined, true)).toMatch(rejected);
    }
    expect(await send(`${routed}/`)).toMatch(rejected);
    expect(await send(`${publicOrigin}/e/wrong`)).toMatch(rejected);
    expect(await send(`${publicOrigin}/e/wrong`, true)).toMatch(rejected);
    expect(requests).toBe(allowRoot || signsScoped ? 1 : 0);
  },
);
