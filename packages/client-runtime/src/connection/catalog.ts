import { DesktopSshEnvironmentTargetSchema, EnvironmentId, SshBridgeId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  BearerConnectionTarget,
  BridgedConnectionTarget,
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

export class BearerConnectionProfile extends Schema.TaggedClass<
  BearerConnectionProfile,
  { readonly brand: unique symbol }
>()("BearerConnectionProfile", {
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
}) {}

export class SshConnectionProfile extends Schema.TaggedClass<
  SshConnectionProfile,
  { readonly brand: unique symbol }
>()("SshConnectionProfile", {
  ...ConnectionProfileBase,
  target: DesktopSshEnvironmentTargetSchema,
}) {}

export class BridgedConnectionProfile extends Schema.TaggedClass<
  BridgedConnectionProfile,
  { readonly brand: unique symbol }
>()("BridgedConnectionProfile", {
  ...ConnectionProfileBase,
  viaEnvironmentId: EnvironmentId,
  viaLabel: Schema.String,
  bridgeId: SshBridgeId,
}) {}

export const ConnectionProfile = Schema.Union([
  BearerConnectionProfile,
  SshConnectionProfile,
  BridgedConnectionProfile,
]);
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

export class BearerConnectionCredential extends Schema.TaggedClass<
  BearerConnectionCredential,
  { readonly brand: unique symbol }
>()("BearerConnectionCredential", {
  token: Schema.String,
}) {}

/** A token bound to this device's DPoP key, which the host renews while the device uses it. */
export class DpopConnectionCredential extends Schema.TaggedClass<DpopConnectionCredential>()(
  "DpopConnectionCredential",
  {
    accessToken: Schema.String,
    expiresAtEpochMs: Schema.Number,
  },
) {}

export const ConnectionCredential = Schema.Union([
  BearerConnectionCredential,
  DpopConnectionCredential,
]);
export type ConnectionCredential = typeof ConnectionCredential.Type;

export class PrimaryConnectionRegistration extends Schema.TaggedClass<
  PrimaryConnectionRegistration,
  { readonly brand: unique symbol }
>()("PrimaryConnectionRegistration", {
  target: PrimaryConnectionTarget,
}) {}

export class RelayConnectionRegistration extends Schema.TaggedClass<
  RelayConnectionRegistration,
  { readonly brand: unique symbol }
>()("RelayConnectionRegistration", {
  target: RelayConnectionTarget,
}) {}

export class BearerConnectionRegistration extends Schema.TaggedClass<
  BearerConnectionRegistration,
  { readonly brand: unique symbol }
>()("BearerConnectionRegistration", {
  target: BearerConnectionTarget,
  profile: BearerConnectionProfile,
  credential: ConnectionCredential,
}) {}

export class SshConnectionRegistration extends Schema.TaggedClass<
  SshConnectionRegistration,
  { readonly brand: unique symbol }
>()("SshConnectionRegistration", {
  target: SshConnectionTarget,
  profile: SshConnectionProfile,
  /** The token from pairing over SSH, which later connects reuse. */
  credential: BearerConnectionCredential,
}) {}

export class BridgedConnectionRegistration extends Schema.TaggedClass<
  BridgedConnectionRegistration,
  { readonly brand: unique symbol }
>()("BridgedConnectionRegistration", {
  target: BridgedConnectionTarget,
  profile: BridgedConnectionProfile,
  credential: ConnectionCredential,
}) {}

export const ConnectionRegistration = Schema.Union([
  RelayConnectionRegistration,
  BearerConnectionRegistration,
  SshConnectionRegistration,
  BridgedConnectionRegistration,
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
    case "BridgedConnectionRegistration":
      return {
        target: registration.target,
        profile: Option.some(registration.profile),
        enabled: true,
      };
  }
}
