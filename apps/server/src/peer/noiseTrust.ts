import {
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  SSH_BRIDGE_AUTH_HEADER,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpServerRequest } from "effect/http";

const origin = Schema.String.check(
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      url.origin === value &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLocalLoopbackHost(url.hostname)))
    );
  }),
);
const key = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{43}$/u));
const Peer = Schema.Struct({
  origin,
  environmentId: Schema.String.check(Schema.isNonEmpty()),
  pin: key,
  token: key,
});
export type TrustedPeer = typeof Peer.Type;
export const peerHostPin = (peer: TrustedPeer) =>
  "t3noise://pair#" + new URLSearchParams({ env: peer.environmentId, pin: peer.pin });
const Trust = Schema.Struct({ origin, peers: Schema.Array(Peer) }).check(
  Schema.makeFilter(
    (trust) =>
      new Set(trust.peers.map((p) => p.origin)).size === trust.peers.length &&
      new Set(trust.peers.map((p) => p.environmentId)).size === trust.peers.length &&
      new Set(trust.peers.map((p) => p.token)).size === trust.peers.length &&
      trust.peers.every((p) => p.origin !== trust.origin),
  ),
);
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Trust));
export class PeerTrust extends Context.Reference<typeof Trust.Type | null>("t3/peer/NoiseTrust", {
  defaultValue: () => null,
}) {}
class InvalidPeerTrust extends Schema.TaggedError<
  InvalidPeerTrust,
  { readonly brand: unique symbol }
>()("InvalidPeerTrust", {
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return "Could not read valid host trust settings from T3CODE_NOISE_PEERS_FILE.";
  }
}
export const layer = Layer.effect(
  PeerTrust,
  Effect.gen(function* () {
    const file = yield* Config.option(Config.String("T3CODE_NOISE_PEERS_FILE"));
    if (Option.isNone(file)) return null;
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(file.value).pipe(
      Effect.flatMap(decode),
      Effect.mapError((cause) => new InvalidPeerTrust({ cause })),
    );
  }),
);
export const NoisePeerCall = Context.Reference<boolean>("t3/peer/NoisePeerCall", {
  defaultValue: () => false,
});
export interface PeerPrincipal {
  readonly kind: "peer";
  readonly origin: string;
}
const sources = new WeakSet<object>();
export const registerPeerSource = (source: object) => sources.add(source);
export const isPeerRequest = (request: HttpServerRequest.HttpServerRequest) =>
  typeof request.source === "object" && request.source !== null && sources.has(request.source);
const reads = new Set<string>([
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
]);
const posts = new Set([
  "/oauth/mcp/register",
  "/oauth/mcp/decision",
  "/oauth/mcp/token",
  "/oauth/mcp/revoke",
  "/mcp",
  "/api/peer-link/client-pairing",
]);
const SSH_BRIDGE_PEER_PREFIX = /^\/api\/ssh-bridge\/[A-Za-z0-9_-]{8,64}(\/.*)$/;

function isDirectPeerRoute(method: string, pathname: string, pathWithSearch: string) {
  if (method === "GET") {
    return reads.has(pathname) || pathWithSearch === "/.well-known/t3/environment";
  }
  return (
    method === "POST" &&
    (posts.has(pathWithSearch) ||
      /^\/api\/attachments\/upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(pathWithSearch))
  );
}

export function isPeerRoute(method: string, path: string) {
  const url = URL.parse(path, "https://peer.invalid");
  if (
    !url ||
    url.origin !== "https://peer.invalid" ||
    path !== url.pathname + url.search ||
    /[%](?:2f|5c|2e|25)/i.test(url.pathname)
  )
    return false;
  if (isDirectPeerRoute(method, url.pathname, path)) return true;
  const bridged = SSH_BRIDGE_PEER_PREFIX.exec(url.pathname);
  if (!bridged?.[1]) return false;
  return isDirectPeerRoute(method, bridged[1], `${bridged[1]}${url.search}`);
}
export const peerRequestHeaders = [
  "authorization",
  SSH_BRIDGE_AUTH_HEADER,
  "mcp-session-id",
  "mcp-protocol-version",
  "t3-mode-limit",
  "t3-sender-thread",
];
export const peerResponseHeaders = ["mcp-session-id", "mcp-protocol-version", "t3-link-expires-at"];
