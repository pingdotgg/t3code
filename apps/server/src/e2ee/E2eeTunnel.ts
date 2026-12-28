/**
 * Terminates the E2EE tunnel: each WebSocket carries one TLS connection, and once decrypted
 * the connection is handed to this server's own HTTP listener as if it had just been
 * accepted. Auth, RPC sockets and every route then run unchanged; nothing is
 * tunnel-specific past this file.
 */
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { GUEST_PAGE_PATH, GUEST_ROUTE_PREFIX } from "@t3tools/contracts/guestShare";
import { E2EE_TUNNEL_PATH } from "@t3tools/shared/e2eeTunnel";
import { socketDuplex } from "@t3tools/shared/e2eeTunnelNode";
import * as NodeTls from "node:tls";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  isDirectRouteRequest,
  isTailscalePeerRequest,
  resolveClientIpAddress,
} from "../auth/utils.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TlsIdentity } from "./TlsIdentity.ts";
import { markTunnelConnection, tunnelOrigin } from "./tunnelConnections.ts";

// The upgrade needs no credential, so unfinished handshakes are capped and given a deadline:
// otherwise anyone could hold sockets open by never finishing TLS.
const MAX_PENDING_HANDSHAKES = 64;
const HANDSHAKE_DEADLINE = "10 seconds";
let pendingHandshakes = 0;

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const outer = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const server = (
    outer as {
      readonly server?: { readonly emit: (event: "connection", socket: unknown) => boolean };
    }
  ).server;
  // A tunnel inside a tunnel only multiplies the cost and loses the outer listener's port.
  if (
    request.headers.upgrade?.toLowerCase() !== "websocket" ||
    server === undefined ||
    tunnelOrigin(outer) !== undefined
  ) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  if (pendingHandshakes >= MAX_PENDING_HANDSHAKES) {
    return HttpServerResponse.text("Service Unavailable", { status: 503 });
  }
  const identity = yield* TlsIdentity;
  // TLS records don't compress, so permessage-deflate here would only burn CPU. The inner
  // connection still negotiates its own compression for /ws.
  delete NodeHttpServerRequest.toIncomingMessage(request).headers["sec-websocket-extensions"];
  return yield* Effect.gen(function* () {
    const duplex = yield* socketDuplex(yield* request.upgrade, outer);
    const connection = new NodeTls.TLSSocket(duplex, {
      isServer: true,
      key: identity.keyPem,
      cert: identity.certPem,
    });
    // The client addressed this connection as http://127.0.0.1:<port> and signs DPoP proofs for
    // that URL; marked encrypted, the request URL would read https and every proof would fail.
    connection.encrypted = false as true;
    markTunnelConnection(connection, {
      clientIpAddress: resolveClientIpAddress(request),
      localPort: outer.localPort,
      direct: isDirectRouteRequest(request),
      tailscalePeer: isTailscalePeerRequest(request),
    });
    pendingHandshakes += 1;
    let handshaking = true;
    const settle = () => {
      if (!handshaking) return;
      handshaking = false;
      pendingHandshakes -= 1;
    };
    connection.once("secure", settle).once("close", settle);
    yield* Effect.sleep(HANDSHAKE_DEADLINE).pipe(
      Effect.andThen(Effect.sync(() => handshaking && connection.destroy())),
      Effect.forkScoped,
    );
    server.emit("connection", connection);
    yield* Effect.callback<void>((resume) => {
      connection.once("close", () => resume(Effect.void));
      return Effect.sync(() => connection.destroy());
    });
    return HttpServerResponse.empty();
  }).pipe(Effect.scoped);
});

export const routeLayer = HttpRouter.add("GET", E2EE_TUNNEL_PATH, handler);

const isLoopbackAddress = (address: string) =>
  address === "::1" || /^(::ffff:)?127\./.test(address);

// Tailscale's ranges: WireGuard already encrypts these end to end.
const isTailnetAddress = (address: string) => {
  const ipv4 = /^(?:::ffff:)?100\.(\d+)\./.exec(address);
  if (ipv4) return Number(ipv4[1]) >= 64 && Number(ipv4[1]) <= 127;
  return address.toLowerCase().startsWith("fd7a:115c:a1e0:");
};

// The tunnel itself and the public description clients read its pin from.
const OPEN_EXACT_PATHS = [E2EE_TUNNEL_PATH, "/.well-known/t3/environment"];
// The relay's own calls and forwarded webhooks, which carry no client secrets.
const OPEN_PATH_PREFIXES = ["/api/t3-connect/", "/api/hooks/"];

/**
 * The path the gate judges. Dot segments, raw or percent-encoded, return undefined: the router
 * matches unnormalized paths while the static handler normalizes them, so `/api/hooks/../x`
 * would pass as a hook and be served as `/x`.
 */
const gatePath = (url: string) => {
  const path = url.split(/[?#]/, 1)[0] ?? "";
  return /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path) ? undefined : path;
};

/** The guest page, its static bundle and its API; nothing else the host serves. */
const isGuestPageRequest = (method: string, path: string) => {
  if (path.startsWith(`${GUEST_ROUTE_PREFIX}/`)) return true;
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    path === GUEST_PAGE_PATH ||
    path.startsWith("/assets/") ||
    // Icons and the manifest at the bundle root.
    /^\/[\w.-]+\.(?:png|ico|svg|webmanifest)$/.test(path)
  );
};

/**
 * With `requireEncryptedConnections`, refuses requests that reached this server any other way
 * than the tunnel, this machine or the tailnet. Cloudflare marks what it forwards through
 * cloudflared, which otherwise looks like this machine. It keeps browsers from being used over
 * a relay; against a hostile relay, only the tunnel itself protects a client.
 */
export const layerEncryptedConnectionsOnly = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = NodeHttpServerRequest.toIncomingMessage(request).socket;
      const path = gatePath(request.url);
      if (
        tunnelOrigin(socket) !== undefined ||
        (path !== undefined &&
          (OPEN_EXACT_PATHS.includes(path) ||
            OPEN_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))))
      ) {
        return yield* httpEffect;
      }
      const peer = socket.remoteAddress ?? "";
      // Behind a local proxy, the client it reports: Tailscale Serve passes on tailnet
      // clients, while ngrok or nginx would pass on anyone.
      const client = resolveClientIpAddress(request) ?? peer;
      const crossedCloudflare =
        request.headers["cf-ray"] !== undefined ||
        request.headers["cf-connecting-ip"] !== undefined;
      const onThisMachine = isLoopbackAddress(peer) && isLoopbackAddress(client);
      // 100.64.0.0/10 is also carrier-grade NAT, so a direct peer must reach a Tailscale address.
      const onTheTailnet =
        isTailnetAddress(client) &&
        (isLoopbackAddress(peer) || isTailnetAddress(socket.localAddress ?? ""));
      // A connector on another tailnet machine forwards from a tailnet address, so relay
      // headers rule out both exemptions.
      if (!crossedCloudflare && (onThisMachine || onTheTailnet)) {
        return yield* httpEffect;
      }
      const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
        Effect.map((current) => ({
          required: current.requireEncryptedConnections,
          guests: current.guestSharingEnabled,
        })),
        // Unreadable settings fail closed: the switch exists to keep plaintext out.
        Effect.orElseSucceed(() => ({ required: true, guests: false })),
      );
      if (!settings.required) return yield* httpEffect;
      // Guests open their link in a plain browser, which can't run the tunnel. Settings warn
      // that guest links cross the relay unencrypted when both are on.
      if (settings.guests && path !== undefined && isGuestPageRequest(request.method, path)) {
        return yield* httpEffect;
      }
      return HttpServerResponse.jsonUnsafe(
        {
          code: "encryption_required",
          message:
            "This environment only accepts encrypted connections. Use the T3 Code desktop or mobile app.",
        },
        { status: 403 },
      );
    }),
  { global: true },
);
