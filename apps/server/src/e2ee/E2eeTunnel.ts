/**
 * Terminates the E2EE tunnel: each WebSocket carries one TLS connection, and once decrypted
 * the connection is handed to this server's own HTTP listener as if it had just been
 * accepted. Auth, RPC sockets and every route then run unchanged; nothing is
 * tunnel-specific past this file.
 */
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { GUEST_PAGE_PATH, GUEST_ROUTE_PREFIX } from "@t3tools/contracts/guestShare";
import { E2EE_TUNNEL_PATH, spkiPin } from "@t3tools/shared/e2eeTunnel";
import { E2EE_TLS_OPTIONS, socketDuplex } from "@t3tools/shared/e2eeTunnelNode";
import type * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  isDirectRouteRequest,
  isTailscalePeerRequest,
  resolveClientIpAddress,
} from "../auth/utils.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TlsIdentity from "./TlsIdentity.ts";
import { markTunnelConnection, tunnelOrigin } from "./tunnelConnections.ts";

// The upgrade needs no credential, so unfinished handshakes are given a deadline and capped, per
// client address too: otherwise one client could hold every slot and lock the others out.
const MAX_PENDING_HANDSHAKES = 256;
const MAX_PENDING_HANDSHAKES_PER_CLIENT = 32;
const HANDSHAKE_DEADLINE = "10 seconds";
// A proven tunnel that never sends a request costs as much, and Node times out only connections
// that started one.
const FIRST_BYTE_DEADLINE = "60 seconds";
const MAX_TUNNELS_PER_CLIENT = 512;
const openTunnels = new Map<string, number>();
const pendingHandshakes = new Map<string, number>();
// Forwarders send at most a few TLS records per message; `ws` alone would buffer 100 MB.
const MAX_MESSAGE_BYTES = 1024 * 1024;

/** Counts one more for `client` and returns what takes it back, which only works once. */
const countFor = (counts: Map<string, number>, client: string) => {
  counts.set(client, (counts.get(client) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (counts.get(client) ?? 1) - 1;
    if (left === 0) counts.delete(client);
    else counts.set(client, left);
  };
};

const mayOpenTunnel = (client: string) => {
  let pending = 0;
  for (const count of pendingHandshakes.values()) pending += count;
  return (
    pending < MAX_PENDING_HANDSHAKES &&
    (pendingHandshakes.get(client) ?? 0) < MAX_PENDING_HANDSHAKES_PER_CLIENT &&
    (openTunnels.get(client) ?? 0) < MAX_TUNNELS_PER_CLIENT
  );
};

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
  const identity = yield* TlsIdentity.TlsIdentity;
  const client = resolveClientIpAddress(request) ?? "";
  if (!mayOpenTunnel(client)) {
    return HttpServerResponse.text("Service Unavailable", { status: 503 });
  }
  const releaseHandshake = countFor(pendingHandshakes, client);
  const releaseTunnel = countFor(openTunnels, client);
  // TLS records don't compress, so permessage-deflate here would only burn CPU. The inner
  // connection still negotiates its own compression for /ws.
  delete NodeHttpServerRequest.toIncomingMessage(request).headers["sec-websocket-extensions"];
  return yield* Effect.gen(function* () {
    const duplex = yield* socketDuplex(yield* request.upgrade, outer, MAX_MESSAGE_BYTES);
    const connection = new NodeTls.TLSSocket(duplex, {
      ...E2EE_TLS_OPTIONS,
      isServer: true,
      key: identity.keyPem,
      cert: identity.certPem,
      // Optional, so devices without a key still connect. TLS checks that a device holds the key
      // it presents; who may use that key is decided per session, never by the certificate.
      requestCert: true,
      rejectUnauthorized: false,
    });
    // The client addressed this connection as http://127.0.0.1:<port> and signs DPoP proofs for
    // that URL; marked encrypted, the request URL would read https and every proof would fail.
    connection.encrypted = false as true;
    const origin = {
      clientIpAddress: resolveClientIpAddress(request),
      localPort: outer.localPort,
      direct: isDirectRouteRequest(request),
      tailscalePeer: isTailscalePeerRequest(request),
    };
    markTunnelConnection(connection, origin);
    let handshaking = true;
    connection
      .once("secure", () => {
        handshaking = false;
        releaseHandshake();
        const spki = connection
          .getPeerX509Certificate()
          ?.publicKey.export({ type: "spki", format: "der" });
        if (spki === undefined) return;
        markTunnelConnection(connection, { ...origin, tunnelKey: spkiPin(spki) });
      })
      .once("close", releaseHandshake);
    yield* Effect.sleep(HANDSHAKE_DEADLINE).pipe(
      Effect.andThen(Effect.sync(() => handshaking && connection.destroy())),
      Effect.andThen(Effect.sleep(FIRST_BYTE_DEADLINE)),
      Effect.andThen(Effect.sync(() => connection.bytesRead === 0 && connection.destroy())),
      Effect.forkScoped,
    );
    server.emit("connection", connection);
    yield* Effect.callback<void>((resume) => {
      connection.once("close", () => resume(Effect.void));
      return Effect.sync(() => connection.destroy());
    });
    return HttpServerResponse.empty();
  }).pipe(
    Effect.scoped,
    Effect.ensuring(
      Effect.sync(() => {
        releaseHandshake();
        releaseTunnel();
      }),
    ),
  );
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

// The tunnel, the public description clients read its pin from, and the relay's own calls.
const OPEN_EXACT_PATHS = [
  E2EE_TUNNEL_PATH,
  "/.well-known/t3/environment",
  "/api/t3-connect/health",
  "/api/t3-connect/mint-credential",
];
// Forwarded webhooks, which carry no client secrets.
const OPEN_PATH_PREFIXES = ["/api/hooks/"];

/**
 * The path the gate judges. Dot segments, raw or percent-encoded, return undefined: the router
 * matches unnormalized paths while the static handler normalizes them, so `/api/hooks/../x`
 * would pass as a hook and be served as `/x`.
 */
const gatePath = (url: string) => {
  const path = url.split(/[?#]/, 1)[0] ?? "";
  // An encoded separator hides a segment from this check that a later decode would reveal.
  return /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c|\\/i.test(path) ? undefined : path;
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

// Headers a local reverse proxy may add. `resolveClientIpAddress` falls back to the proxy's own
// loopback address when it can't read one, so their presence alone rules out "this machine".
const FORWARDING_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"];

/**
 * With `requireEncryptedConnections`, admits only the tunnel, this machine and the tailnet, and
 * closes other connections when it turns on. cloudflared looks like this machine but for its
 * headers. This is policy for honest clients; against a hostile relay only the tunnel protects.
 */
export const layerEncryptedConnectionsOnly = HttpRouter.middleware(
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const inTheClear = new Set<NodeNet.Socket>();
    yield* (yield* serverSettings.subscribeChanges).pipe(
      Stream.filter((settings) => settings.requireEncryptedConnections),
      Stream.runForEach(() =>
        Effect.sync(() => {
          for (const socket of inTheClear) socket.destroy();
        }),
      ),
      Effect.forkScoped,
    );
    return (httpEffect) =>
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
        const forwarded = FORWARDING_HEADERS.some((name) => request.headers[name] !== undefined);
        const reportedClient = request.headers["x-forwarded-for"]?.split(",").at(-1)?.trim();
        const onThisMachine =
          isLoopbackAddress(peer) &&
          isLoopbackAddress(client) &&
          (!forwarded || isLoopbackAddress(reportedClient ?? ""));
        // 100.64.0.0/10 is also carrier-grade NAT, so a direct peer must reach a Tailscale address.
        const onTheTailnet =
          isTailnetAddress(client) &&
          (isLoopbackAddress(peer) || isTailnetAddress(socket.localAddress ?? ""));
        // A connector on another tailnet machine forwards from a tailnet address, so relay
        // headers rule out both exemptions.
        if (!crossedCloudflare && (onThisMachine || onTheTailnet)) {
          return yield* httpEffect;
        }
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.map((current) => ({
            required: current.requireEncryptedConnections,
            guests: current.guestSharingEnabled,
          })),
          // Unreadable settings fail closed: the switch exists to keep plaintext out.
          Effect.orElseSucceed(() => ({ required: true, guests: false })),
        );
        if (!settings.required) {
          if (!inTheClear.has(socket)) {
            inTheClear.add(socket);
            socket.once("close", () => inTheClear.delete(socket));
          }
          return yield* httpEffect;
        }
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
      });
  }),
  { global: true },
);
