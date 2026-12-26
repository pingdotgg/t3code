import type { DesktopTailscalePeers } from "@t3tools/contracts/ipc";
import { isTailscaleOffError, readTailscaleStatusJson } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const identity = Schema.Struct({
  ID: Schema.optional(Schema.String),
  DNSName: Schema.optional(Schema.String),
});
const decodeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      BackendState: Schema.String,
      Self: Schema.optional(Schema.NullOr(identity)),
      Peer: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
    }),
  ),
);
const isOnlinePeer = Schema.is(
  Schema.Struct({
    ...identity.fields,
    Online: Schema.Literal(true),
    InNetworkMap: Schema.optional(Schema.Literal(true)),
    Expired: Schema.optional(Schema.Literal(false)),
  }),
);

function normalizeDnsName(value: string | undefined) {
  return value?.toLowerCase().replace(/\.$/u, "");
}

// The status includes node keys, addresses and account details. Only expose hostnames
// eligible for Tailscale HTTPS to the renderer, and never probe the list in bulk.
export function parseTailscalePeers(raw: string): DesktopTailscalePeers {
  const status = decodeStatus(raw);
  if (Option.isNone(status)) return { status: "unknown", hosts: [] };
  const { BackendState, Self, Peer } = status.value;
  if (BackendState !== "Running") {
    return { status: "off", hosts: [] };
  }

  const selfName = normalizeDnsName(Self?.DNSName);
  const hosts = new Set<string>();
  for (const peer of Object.values(Peer ?? {})) {
    if (!isOnlinePeer(peer) || (Self?.ID && peer.ID === Self.ID)) continue;
    const host = normalizeDnsName(peer.DNSName);
    if (
      host &&
      host !== selfName &&
      host.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/u.test(host)
    ) {
      hosts.add(host);
    }
  }
  return { status: "running", hosts: Array.from(hosts).sort() };
}

export const readTailscalePeers = readTailscaleStatusJson.pipe(
  Effect.match({
    onFailure: (error): DesktopTailscalePeers => ({
      status: isTailscaleOffError(error) ? "off" : "unknown",
      hosts: [],
    }),
    onSuccess: parseTailscalePeers,
  }),
);
