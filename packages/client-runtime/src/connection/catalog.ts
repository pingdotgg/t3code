import { DesktopSshEnvironmentTargetSchema, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
} from "./model.ts";

const ConnectionProfileBase = {
  connectionId: Schema.String,
  environmentId: EnvironmentId,
  label: Schema.String,
};

/**
 * How a route passes a company gateway. The sign-in the gateway asks for lives in a native
 * profile local to this device and pinned to the route's HTTPS origin; no other route shares it.
 */
export const GatewayTransport = Schema.Struct({
  profileId: Schema.String,
  /**
   * Where the T3 session came from: a pairing code, or the gateway's own identity on a host
   * that trusts it. Saved with the route. Only the person changes it, never a retry.
   */
  grant: Schema.Literals(["pairing", "proxy"]),
  /** The person signed out here. The address is kept, without a sign-in or a T3 credential. */
  signedOut: Schema.optionalKey(Schema.Literal(true)),
});
export type GatewayTransport = typeof GatewayTransport.Type;

export class BearerConnectionProfile extends Schema.TaggedClass<BearerConnectionProfile>()(
  "BearerConnectionProfile",
  {
    ...ConnectionProfileBase,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
    learned: Schema.optionalKey(Schema.Literal(true)),
    authorization: Schema.optionalKey(Schema.Literal("t3-connect")),
    /**
     * "tailscale" on a learned route the server found on its Tailscale
     * interface. A bare 100.64.0.0/10 address could belong to any VPN.
     */
    network: Schema.optionalKey(Schema.Literal("tailscale")),
    /**
     * Paired with a code minted over T3 Connect. The session is the host's own, but this device
     * holds it for the signed-in account, so signing out or switching accounts removes it.
     */
    pairedOver: Schema.optionalKey(Schema.Literal("t3-connect")),
    gateway: Schema.optionalKey(GatewayTransport),
  },
) {}

export class SshConnectionProfile extends Schema.TaggedClass<SshConnectionProfile>()(
  "SshConnectionProfile",
  {
    ...ConnectionProfileBase,
    target: DesktopSshEnvironmentTargetSchema,
  },
) {}

export const ConnectionProfile = Schema.Union([BearerConnectionProfile, SshConnectionProfile]);
export type ConnectionProfile = typeof ConnectionProfile.Type;

export interface ConnectionRoute {
  readonly target: ConnectionTarget;
  readonly profile: Option.Option<ConnectionProfile>;
}

export interface ConnectionCatalogEntry {
  readonly target: ConnectionTarget;
  readonly profile: Option.Option<ConnectionProfile>;
  readonly alternateRoutes?: ReadonlyArray<ConnectionRoute>;
  readonly enabled: boolean;
  readonly pinned?: boolean;
  readonly unsupportedReason?: string;
  readonly serverUpdateRequired?: boolean;
}

export class BearerConnectionCredential extends Schema.TaggedClass<BearerConnectionCredential>()(
  "BearerConnectionCredential",
  {
    token: Schema.String,
  },
) {}

/** A token bound to this device's DPoP key, which the host renews while the device uses it. */
export class DpopConnectionCredential extends Schema.TaggedClass<DpopConnectionCredential>()(
  "DpopConnectionCredential",
  {
    accessToken: Schema.String,
    expiresAtEpochMs: Schema.Number,
  },
) {}

/**
 * A session a host issued for the person its gateway signed in. Bound to this device's DPoP key
 * and renewed like a `DpopConnectionCredential`, but only through the gateway and only until
 * `resumeUntilEpochMs`. Its own type, so it is never read as a paired device's token.
 */
export class ProxyConnectionCredential extends Schema.TaggedClass<ProxyConnectionCredential>()(
  "ProxyConnectionCredential",
  {
    accessToken: Schema.String,
    expiresAtEpochMs: Schema.Number,
    /** When to renew: a minute before expiry, or sooner into a lease shorter than five. */
    renewAtEpochMs: Schema.Number,
    resumeUntilEpochMs: Schema.Number,
    sessionId: Schema.String,
    /** Opaque and local to the host. A different value means a different person signed in. */
    principalId: Schema.String,
  },
) {}

export const ConnectionCredential = Schema.Union([
  BearerConnectionCredential,
  DpopConnectionCredential,
  ProxyConnectionCredential,
]);
export type ConnectionCredential = typeof ConnectionCredential.Type;

export class PrimaryConnectionRegistration extends Schema.TaggedClass<PrimaryConnectionRegistration>()(
  "PrimaryConnectionRegistration",
  {
    target: PrimaryConnectionTarget,
  },
) {}

export class RelayConnectionRegistration extends Schema.TaggedClass<RelayConnectionRegistration>()(
  "RelayConnectionRegistration",
  {
    target: RelayConnectionTarget,
  },
) {}

export class BearerConnectionRegistration extends Schema.TaggedClass<BearerConnectionRegistration>()(
  "BearerConnectionRegistration",
  {
    target: BearerConnectionTarget,
    profile: BearerConnectionProfile,
    credential: ConnectionCredential,
  },
) {}

export class SshConnectionRegistration extends Schema.TaggedClass<SshConnectionRegistration>()(
  "SshConnectionRegistration",
  {
    target: SshConnectionTarget,
    profile: SshConnectionProfile,
    /** The token from pairing over SSH, which later connects reuse. */
    credential: BearerConnectionCredential,
  },
) {}

export const ConnectionRegistration = Schema.Union([
  RelayConnectionRegistration,
  BearerConnectionRegistration,
  SshConnectionRegistration,
]);
export type ConnectionRegistration = typeof ConnectionRegistration.Type;

/**
 * The primary stays on same-origin cookie auth
 * (`PrimaryConnectionRegistration`); secondary local backends live on a
 * separate loopback origin and authenticate with a bearer token minted from
 * their bootstrap credential (`BearerConnectionRegistration`).
 */
export const PlatformConnectionRegistration = Schema.Union([
  PrimaryConnectionRegistration,
  BearerConnectionRegistration,
]);
export type PlatformConnectionRegistration = typeof PlatformConnectionRegistration.Type;

export function connectionRegistrationCatalogEntry(
  registration: ConnectionRegistration | PrimaryConnectionRegistration,
): ConnectionCatalogEntry {
  switch (registration._tag) {
    case "PrimaryConnectionRegistration":
    case "RelayConnectionRegistration":
      return {
        target: registration.target,
        profile: Option.none(),
        enabled: true,
      };
    case "BearerConnectionRegistration":
    case "SshConnectionRegistration":
      return {
        target: registration.target,
        profile: Option.some(registration.profile),
        enabled: true,
      };
  }
}
