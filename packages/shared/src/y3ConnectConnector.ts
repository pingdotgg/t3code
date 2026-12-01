// @effect-diagnostics nodeBuiltinImport:off -- The connector proxies native HTTP/2 streams to a loopback HTTP origin.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeStream from "node:stream";

import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  Y3_CONNECT_PATHS,
  parseY3ConnectPublicBaseUrl,
  type ParsedY3ConnectPublicBaseUrl,
} from "@t3tools/contracts/y3Connect";

import {
  bridge,
  maxStreamsPerHost,
  streamAuthority,
  transport,
  tunnelProtocol,
  websocketLimits,
} from "./y3ConnectTransport.ts";

const heartbeatMs = 5_000;
const publicBaseHeader = "x-y3-connect-public-base-url";
const signatureHeader = "x-y3-connect-proxy-sig";
export const Y3_CONNECT_PROXY_SECRET_ENV = "T3CODE_Y3_CONNECT_PROXY_SECRET";

interface ConnectorOptions {
  serverOrigin: URL;
  hostToken: string;
  localPort: number;
  proxySecret?: string;
  expectedPublicBaseUrl?: string;
}

function localProxy(
  input: ConnectorOptions,
  expected: ParsedY3ConnectPublicBaseUrl | null | undefined,
) {
  const server = NodeHttp.createServer({ maxHeaderSize: 17_408 });
  server.maxRequestsPerSocket = 1;

  function localRequest(req: NodeHttp.IncomingMessage, upgrade: boolean) {
    const method = req.method;
    const path = req.url;
    if (!method || !path?.startsWith("/") || path.startsWith("//") || (upgrade && method !== "GET"))
      return null;
    const headers = { ...req.headers };
    delete headers[signatureHeader];
    delete headers["x-forwarded-prefix"];
    const claimed = headers[publicBaseHeader];
    delete headers[publicBaseHeader];
    if (expected === null) return null;
    if (claimed !== undefined || expected?.kind === "scoped") {
      if (!expected || !input.proxySecret || claimed !== expected.baseUrl) return null;
      headers[publicBaseHeader] = expected.baseUrl;
      headers[signatureHeader] = NodeCrypto.createHmac("sha256", input.proxySecret)
        .update(`${method.toUpperCase()}\n${path}\n${expected.baseUrl}`)
        .digest("hex");
    }
    headers.connection = upgrade ? "Upgrade" : "close";
    const upstream = NodeHttp.request({
      host: "127.0.0.1",
      port: input.localPort,
      agent: false,
      method,
      path,
      headers,
    });
    upstream.once("socket", (socket) => {
      if (!socket.connecting) return;
      const timeout = () => upstream.destroy();
      socket.setTimeout(5_000, timeout);
      socket.once("connect", () => {
        socket.off("timeout", timeout);
        socket.setTimeout(0);
      });
    });
    return upstream;
  }

  server.on("request", (req, res) => {
    res.sendDate = false;
    const upstream = localRequest(req, false);
    if (!upstream) return res.writeHead(403).end();
    upstream.once("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    upstream.once("response", (response) => {
      response.once("error", () => res.destroy());
      res.writeHead(response.statusCode ?? 502, response.headers);
      // HTTP/2 streams require the string header and Buffer body to be written separately.
      res.flushHeaders();
      response.pipe(res);
    });
    req.once("error", () => upstream.destroy());
    res.once("close", () => upstream.destroy());
    upstream.flushHeaders();
    req.pipe(upstream);
  });

  function reject(socket: NodeStream.Duplex, status: number) {
    if (!socket.destroyed && !socket.writableEnded) {
      socket.end(
        `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    }
  }

  server.on("upgrade", (req, socket, head) => {
    const upstream = localRequest(req, true);
    if (!upstream) return reject(socket, 403);
    socket.once("close", () => upstream.destroy());
    upstream.once("error", () => reject(socket, 502));
    upstream.once("response", (response) => {
      reject(socket, response.statusCode ?? 502);
      upstream.destroy();
    });
    upstream.once("upgrade", (response, local, localHead) => {
      if (socket.destroyed || socket.writableEnded) return local.destroy();
      let handshake = "HTTP/1.1 101 Switching Protocols\r\n";
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        handshake += `${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(handshake + "\r\n");
      if (localHead.length > 0) socket.write(localHead);
      if (head.length > 0) local.write(head);
      bridge(socket, local);
    });
    upstream.end();
  });
  return server;
}

export function openConnector(input: ConnectorOptions): NodeWS.WebSocket {
  const expected =
    input.expectedPublicBaseUrl === undefined
      ? undefined
      : parseY3ConnectPublicBaseUrl(input.expectedPublicBaseUrl);
  const endpoint = new URL(Y3_CONNECT_PATHS.tunnel, input.serverOrigin);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const socket = new NodeWS.WebSocket(endpoint, tunnelProtocol, {
    ...websocketLimits,
    followRedirects: false,
    handshakeTimeout: 8_000,
    headers: {
      authorization: `Bearer ${input.hostToken}`,
      ...(input.proxySecret && expected ? { "x-y3-connect-capabilities": "scoped-routes" } : {}),
    },
  });
  socket.once("open", () => {
    let awaitingPong = false;
    socket.on("pong", () => {
      awaitingPong = false;
    });
    // @effect-diagnostics-next-line globalTimers:off -- The heartbeat follows the native socket lifecycle.
    const heartbeat = setInterval(() => {
      if (socket.readyState !== NodeWS.WebSocket.OPEN) return;
      if (awaitingPong) {
        socket.terminate();
        return;
      }
      awaitingPong = true;
      socket.ping();
    }, heartbeatMs).unref();

    const server = NodeHttp2.createServer({
      settings: { maxConcurrentStreams: maxStreamsPerHost },
    });
    const local = localProxy(input, expected);
    let session: NodeHttp2.ServerHttp2Session | undefined;
    server.on("session", (connected) => {
      session = connected;
      connected.on("error", () => socket.terminate());
      connected.once("close", () => socket.terminate());
    });
    server.on("stream", (stream, headers) => {
      if (
        headers[":method"] !== "CONNECT" ||
        headers[":authority"] !== streamAuthority ||
        headers[":path"] !== undefined ||
        headers[":protocol"] !== undefined
      ) {
        stream.on("error", () => {});
        stream.respond({ ":status": 400 }, { endStream: true });
        return;
      }
      stream.on("error", () => stream.destroy());
      stream.respond({ ":status": 200 });
      local.emit("connection", stream);
    });
    server.on("error", () => socket.terminate());
    socket.once("close", () => {
      clearInterval(heartbeat);
      session?.destroy();
      local.close();
      server.close();
    });
    server.emit("connection", transport(socket));
  });
  return socket;
}

export function parseConnectorOrigin(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return null;
    return url;
  } catch {
    return null;
  }
}
