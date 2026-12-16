/**
 * Public access: one optional public base URL for this host, set by hand or by a tunnel helper that
 * starts a CLI the user installed. Fork-owned; replaces T3 Connect's public address.
 */
import * as Schema from "effect/Schema";

import { PortSchema, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PublicAccessTunnelProvider = Schema.Literals([
  "tailscale-funnel",
  "zrok",
  "ngrok",
  "cloudflared",
]);
export type PublicAccessTunnelProvider = typeof PublicAccessTunnelProvider.Type;

export const PublicAccessTunnelSettings = Schema.Struct({
  provider: PublicAccessTunnelProvider,
  /** Reserved zrok share, ngrok static domain, or nothing for an ephemeral URL. Ignored by Funnel and cloudflared. */
  name: Schema.optionalKey(TrimmedNonEmptyString),
  /** Funnel's public HTTPS port: 443, 8443 or 10000. Ignored by the other providers. */
  port: Schema.optionalKey(PortSchema),
});
export type PublicAccessTunnelSettings = typeof PublicAccessTunnelSettings.Type;

/** A tunnel wins over `url` when both are set. */
export const PublicAccessSettings = Schema.Struct({
  url: Schema.optionalKey(TrimmedNonEmptyString),
  tunnel: Schema.optionalKey(PublicAccessTunnelSettings),
});
export type PublicAccessSettings = typeof PublicAccessSettings.Type;

export const PublicAccessStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("off") }),
  Schema.Struct({ state: Schema.Literal("starting"), provider: PublicAccessTunnelProvider }),
  Schema.Struct({
    state: Schema.Literal("running"),
    provider: PublicAccessTunnelProvider,
    url: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    state: Schema.Literal("failed"),
    provider: PublicAccessTunnelProvider,
    error: Schema.String,
  }),
  Schema.Struct({
    state: Schema.Literal("cli-missing"),
    provider: PublicAccessTunnelProvider,
  }),
]);
export type PublicAccessStatus = typeof PublicAccessStatus.Type;

/** What clients show: the manual URL, the running tunnel and why a setting is refused. */
export const ServerPublicAccess = Schema.Struct({
  /** The URL webhooks and pairing links use; absent when there is none. */
  effectiveUrl: Schema.optionalKey(TrimmedNonEmptyString),
  tunnel: PublicAccessStatus,
  /** The administrator's organization when its policy refuses public access. */
  refusedBy: Schema.optionalKey(Schema.String),
});
export type ServerPublicAccess = typeof ServerPublicAccess.Type;
