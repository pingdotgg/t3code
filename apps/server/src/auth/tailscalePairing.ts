import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthStandardClientScopes,
  TAILSCALE_PAIRING_CONFIRMATION,
  TAILSCALE_PAIRING_PATH,
} from "@t3tools/contracts/auth";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { readTailscaleServeRootHolder, readTailscaleStatusJson } from "@t3tools/tailscale";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import * as Pairing from "../persistence/TailscalePairing.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";

const device = Schema.Struct({
  ID: Schema.String,
  UserID: Schema.Int,
  DNSName: Schema.String,
  Tags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  TailscaleIPs: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  Expired: Schema.optional(Schema.Boolean),
});
const parseStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      BackendState: Schema.Literal("Running"),
      Self: device,
      User: Schema.Record(Schema.String, Schema.Struct({ LoginName: Schema.String })),
      Peer: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
    }),
  ),
);
const isDevice = Schema.is(device);

export function pairingOwner(json: string, host: string) {
  const status = Option.getOrNull(parseStatus(json));
  if (!status) return null;
  const self = status.Self;
  const url = URL.parse(host);
  const ownerId = String(self.UserID);
  const login = status.User[ownerId]?.LoginName;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.origin !== host ||
    !url.hostname.endsWith(".ts.net") ||
    self.DNSName.toLowerCase().replace(/\.$/, "") !== url.hostname ||
    self.UserID <= 0 ||
    !self.ID ||
    self.Expired ||
    self.Tags?.length ||
    !login
  )
    return null;
  return { ownerId, login, selfId: self.ID, peers: Object.values(status.Peer ?? {}) };
}

export function confirmedPeer(
  json: string,
  window: { readonly host: string; readonly ownerId: string },
  headers: Readonly<Record<string, string | undefined>>,
) {
  const owner = pairingOwner(json, window.host);
  const address = headers["x-forwarded-for"];
  if (
    !owner ||
    owner.ownerId !== window.ownerId ||
    owner.login !== headers["tailscale-user-login"] ||
    !address
  ) {
    return null;
  }
  for (const peer of owner.peers) {
    if (
      isDevice(peer) &&
      peer.ID &&
      peer.ID !== owner.selfId &&
      !peer.Expired &&
      !peer.Tags?.length &&
      String(peer.UserID) === owner.ownerId &&
      peer.TailscaleIPs?.includes(address)
    ) {
      return peer.ID;
    }
  }
  return null;
}

export function isServeRequest(
  headers: Readonly<Record<string, string | undefined>>,
  origin: string,
) {
  const browser = headers.origin;
  return (
    headers["x-forwarded-proto"] === "https" &&
    "https://" + headers["x-forwarded-host"] === origin &&
    headers["tailscale-user-login"] !== undefined &&
    headers["tailscale-funnel-request"] === undefined &&
    headers["cf-connecting-ip"] === undefined &&
    headers["cf-ray"] === undefined &&
    headers.forwarded === undefined &&
    headers["content-type"]?.toLowerCase() === "application/json" &&
    headers["content-length"] === String(TAILSCALE_PAIRING_CONFIRMATION.length) &&
    (browser === undefined ||
      browser === origin ||
      browser === "https://app.t3.codes" ||
      DESKTOP_RENDERER_ORIGINS.some((allowed) => browser === allowed))
  );
}

const denied = HttpServerResponse.empty({ status: 403, headers: { "cache-control": "no-store" } });

export const layer = HttpRouter.add(
  "POST",
  TAILSCALE_PAIRING_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    // Only trust Serve's rewritten identity on a loopback listener with its own verified proxy.
    // Never use the forwarded address to decide whether this is a local socket.
    const socket = NodeHttpServerRequest.toIncomingMessage(request)?.socket;
    if (
      !socket?.remoteAddress ||
      !socket.localAddress ||
      !socket.localPort ||
      !isLocalLoopbackHost(socket.remoteAddress) ||
      !isLocalLoopbackHost(socket.localAddress) ||
      !isLocalLoopbackHost(config.host ?? "127.0.0.1") ||
      config.devUrl ||
      !request.headers["tailscale-user-login"]
    )
      return denied;
    const window = Option.getOrNull(yield* Pairing.readWindow());
    if (!window || !isServeRequest(request.headers, window.host)) return denied;
    if ((yield* request.text) !== TAILSCALE_PAIRING_CONFIRMATION) return denied;
    const peerId = confirmedPeer(yield* readTailscaleStatusJson, window, request.headers);
    if (!peerId) return denied;
    const port = Number(new URL(window.host).port || 443);
    const route = yield* readTailscaleServeRootHolder(port, {
      host: socket.localAddress,
      port: socket.localPort,
    });
    if (route !== "ours") return denied;
    const ttlMs = Math.min(
      30_000,
      DateTime.toEpochMillis(window.expiresAt) - (yield* Clock.currentTimeMillis),
    );
    if (ttlMs <= 0 || !(yield* Pairing.claimDevice({ id: window.id, peerId }))) return denied;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* auth.createPairingLink({
      ttl: Duration.millis(ttlMs),
      label: "Tailscale",
      scopes: AuthStandardClientScopes,
    });
    return HttpServerResponse.text(issued.credential, {
      headers: { "cache-control": "no-store", pragma: "no-cache" },
    });
  }).pipe(Effect.orElseSucceed(() => denied)),
);
