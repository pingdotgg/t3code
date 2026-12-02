// @effect-diagnostics nodeBuiltinImport:off -- Proxy HTTP and upgrades through a native HTTP/2 stream.
import * as NodeHttp from "node:http";
import type * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { parseY3ConnectPath } from "@t3tools/contracts/y3Connect";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { bridge, streamAuthority } from "@t3tools/shared/y3ConnectTransport";
import type { ProxyRoute } from "./routing.ts";

const hopHeaders = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function endToEnd(headers: NodeHttp.IncomingHttpHeaders): NodeHttp.OutgoingHttpHeaders {
  const connectionTokens = headers.connection
    ?.toLowerCase()
    .split(",")
    .map((name) => name.trim());
  const result: NodeHttp.OutgoingHttpHeaders = Object.create(null);
  for (const [name, value] of Object.entries(headers)) {
    if (
      value === undefined ||
      hopHeaders.has(name) ||
      connectionTokens?.includes(name) ||
      name === "forwarded" ||
      name.startsWith("x-forwarded-")
    )
      continue;
    result[name] = value;
  }
  return result;
}

const publicBaseHeader = "x-y3-connect-public-base-url";
const proxySignatureHeader = "x-y3-connect-proxy-sig";

export function stripPublicProxyClaims(headers: NodeHttp.IncomingHttpHeaders) {
  delete headers[publicBaseHeader];
  delete headers[proxySignatureHeader];
  delete headers["x-forwarded-prefix"];
}

const sessionCookie =
  /^(?:t3_session(?:_(?:\d+|[0-9a-f]{12}|\d+_[0-9a-f]{12}))?|t3_dev_session_[0-9a-f]{12})=/u;

function outgoingHeaders(req: NodeHttp.IncomingMessage, route: ProxyRoute, upgrade: boolean) {
  const headers = endToEnd(req.headers);
  const { origin, routeId, publicBaseUrl } = route.host;
  if (route.shared) {
    delete headers.cookie2;
    if (req.method === "GET" || req.method === "HEAD") {
      delete headers["if-none-match"];
      delete headers["if-modified-since"];
    }
  }
  if (routeId !== undefined) {
    headers[publicBaseHeader] = publicBaseUrl;
    delete headers.cookie;
  } else if (route.shared && typeof headers.cookie === "string") {
    const cookies = headers.cookie
      .split(";")
      .map((cookie) => cookie.trim())
      .filter((cookie) => sessionCookie.test(cookie));
    if (cookies.length > 0) headers.cookie = cookies.join("; ");
    else delete headers.cookie;
  }
  headers.host = origin.host;
  headers["x-forwarded-proto"] = origin.protocol.slice(0, -1);
  const peer = req.socket.remoteAddress?.replace(/^::ffff:/u, "");
  if (peer) {
    const header = req.headers["x-forwarded-for"];
    const forwarded = (Array.isArray(header) ? header.at(-1) : header)?.split(",").at(-1)?.trim();
    const trustedProxy = peer === "::1" || peer.startsWith("127.");
    headers["x-forwarded-for"] =
      trustedProxy && forwarded && NodeNet.isIP(forwarded) ? forwarded : peer;
  }
  if (upgrade) {
    headers.upgrade = "websocket";
    headers.connection = "Upgrade";
  } else {
    headers.connection = "close";
  }
  return headers;
}

const originHeaders = [
  "clear-site-data",
  "set-cookie2",
  "refresh",
  "service-worker-allowed",
  "strict-transport-security",
  "alt-svc",
  "link",
  "speculation-rules",
  "origin-trial",
  "accept-ch",
  "critical-ch",
  "report-to",
  "reporting-endpoints",
  "nel",
];
const safeType =
  /^(?:application\/(?:json|[\w.+-]+\+json|octet-stream)|text\/(?:plain|event-stream|csv)|image\/(?:avif|gif|jpeg|png|webp|x-icon)|(?:audio|video)\/[\w.+-]+|multipart\/x-mixed-replace)$/u;

function responseHeaders(
  response: NodeHttp.IncomingMessage,
  route: ProxyRoute,
  upgrade: boolean,
  method?: string,
) {
  const headers = endToEnd(response.headers);
  if (!route.shared) return headers;
  for (const name of originHeaders) delete headers[name];
  headers["cache-control"] = "no-store";
  if (
    !upgrade &&
    route.host.routeId === undefined &&
    (route.pathname === "/api/auth/browser-session" || route.pathname === "/api/auth/session")
  ) {
    const allowed = response.headers["set-cookie"]?.filter(
      (cookie) =>
        sessionCookie.test(cookie) &&
        /(?:^|;)\s*Path=\/(?:;|$)/iu.test(cookie) &&
        /;\s*HttpOnly(?:;|$)/iu.test(cookie) &&
        /;\s*Secure(?:;|$)/iu.test(cookie) &&
        !/;\s*Domain\s*=/iu.test(cookie),
    );
    if (allowed?.length && headers["set-cookie"]) headers["set-cookie"] = allowed;
    else delete headers["set-cookie"];
  } else delete headers["set-cookie"];

  headers["x-content-type-options"] = "nosniff";
  headers["content-security-policy"] = "sandbox; default-src 'none'";
  const status = response.statusCode ?? 502;
  if (upgrade || !allowsRedirect(route, method, status, headers.location)) delete headers.location;
  const type = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (!upgrade && !(status >= 300 && status < 400) && (!type || !safeType.test(type))) {
    headers["content-type"] = "application/octet-stream";
    headers["content-disposition"] = "attachment";
  }
  return headers;
}

function allowsRedirect(
  route: ProxyRoute,
  method: string | undefined,
  status: number,
  location: NodeHttp.OutgoingHttpHeader | undefined,
) {
  if (
    route.pathname !== "/oauth/mcp/authorize" ||
    (method !== "GET" && method !== "HEAD") ||
    (status !== 302 && status !== 303) ||
    typeof location !== "string" ||
    !location
  )
    return false;
  try {
    const url = new URL(location, route.host.publicBaseUrl + route.target);
    if (url.username || url.password) return false;
    if (url.origin === route.host.origin.origin) {
      if (url.protocol !== route.host.origin.protocol) return false;
      const path = parseY3ConnectPath(url.pathname);
      if (/%2f|%5c/iu.test(url.pathname) || path.kind === "invalid") return false;
      if (path.relativePath !== "/connect-agent") return false;
      return route.host.routeId === undefined
        ? path.kind === "root"
        : path.kind === "scoped" && path.routeId === route.host.routeId;
    }
    if (!/^[a-z][a-z\d+.-]*:\/\//iu.test(location) || !url.hostname) return false;
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && isLocalLoopbackHost(url.hostname)) ||
      url.protocol === "cursor:" ||
      url.protocol === "vscode:" ||
      url.protocol === "vscode-insiders:"
    );
  } catch {
    return false;
  }
}

type TunnelSlot = {
  readonly session: NodeHttp2.ClientHttp2Session;
  readonly release: () => void;
};

function requestThroughTunnel(
  slot: TunnelSlot,
  req: NodeHttp.IncomingMessage,
  sink: NodeHttp.ServerResponse | NodeStream.Duplex,
  route: ProxyRoute,
  upgrade: boolean,
  onRequest: (upstream: NodeHttp.ClientRequest) => void,
  onError: () => void,
) {
  let stream: NodeHttp2.ClientHttp2Stream;
  try {
    stream = slot.session.request(
      { ":method": "CONNECT", ":authority": streamAuthority },
      { endStream: false },
    );
  } catch {
    onError();
    slot.release();
    return;
  }
  const release = () => stream.destroy();
  sink.once("close", release);
  stream.once("close", () => {
    sink.off("close", release);
    slot.release();
  });
  stream.on("error", onError);
  stream.setTimeout(8_000, () => {
    release();
    onError();
  });
  stream.once("response", (headers) => {
    stream.setTimeout(0);
    if (sink.destroyed || headers[":status"] !== 200) {
      release();
      onError();
      return;
    }
    const upstream = NodeHttp.request({
      method: req.method,
      path: route.target,
      headers: outgoingHeaders(req, route, upgrade),
      createConnection: () => stream,
    });
    upstream.on("error", () => {
      release();
      onError();
    });
    onRequest(upstream);
  });
}

export function proxyHttp(
  slot: TunnelSlot,
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  route: ProxyRoute,
) {
  const onError = () => {
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.writeHead(502, { "cache-control": "no-store" }).end();
  };
  requestThroughTunnel(
    slot,
    req,
    res,
    route,
    false,
    (upstream) => {
      // An upstream can end before the upload has finished; close the tunnel after the response.
      upstream.once("response", (response) => {
        response.on("error", onError);
        const status = response.statusCode ?? 502;
        const headers = responseHeaders(response, route, false, req.method);
        if (route.shared && status >= 300 && status < 400) {
          if (headers.location === undefined) {
            onError();
            response.destroy();
            return;
          }
          delete headers["content-encoding"];
          headers["content-length"] = "0";
          res.writeHead(status, headers).end();
          response.destroy();
          return;
        }
        res.writeHead(status, headers);
        response.pipe(res);
      });
      res.once("close", () => upstream.destroy());
      req.on("error", () => upstream.destroy());
      // Flush the string header separately from Buffer body chunks on the HTTP/2 duplex.
      upstream.flushHeaders();
      req.pipe(upstream);
    },
    onError,
  );
}

export function rejectUpgrade(socket: NodeStream.Duplex, status: number) {
  if (socket.destroyed || socket.writableEnded) return;
  socket.end(
    `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status]}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n`,
    () => socket.destroy(),
  );
}

export function proxyUpgrade(
  slot: TunnelSlot,
  req: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: Buffer,
  route: ProxyRoute,
) {
  let upgraded = false;
  const onError = () => {
    if (upgraded) socket.destroy();
    else rejectUpgrade(socket, 502);
  };
  requestThroughTunnel(
    slot,
    req,
    socket,
    route,
    true,
    (upstream) => {
      upstream.once("response", (response) => {
        rejectUpgrade(socket, response.statusCode ?? 502);
        upstream.destroy();
      });
      upstream.once("upgrade", (response, stream, upstreamHead) => {
        if (
          response.statusCode !== 101 ||
          response.headers.upgrade?.toLowerCase() !== "websocket"
        ) {
          stream.destroy();
          onError();
          return;
        }
        upgraded = true;
        let handshake =
          "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n";
        for (const [name, value] of Object.entries(responseHeaders(response, route, true))) {
          for (const item of Array.isArray(value) ? value : [value])
            handshake += `${name}: ${item}\r\n`;
        }
        socket.write(handshake + "\r\n");
        if (upstreamHead.length > 0) socket.write(upstreamHead);
        if (head.length > 0) stream.write(head);
        bridge(socket, stream);
      });
      socket.once("close", () => upstream.destroy());
      upstream.end();
    },
    onError,
  );
}
