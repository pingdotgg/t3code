import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Wire contract shared with the team-relay repo: docs/internals/23_mobile-account.md. */
export const TEAM_RELAY_TUNNEL_HOST_PATH = "/tunnel/host";
export const TEAM_RELAY_TUNNEL_ENVIRONMENTS_PATH = "/tunnel/environments";
export const TEAM_RELAY_CONNECT_PATH = "/api/team-relay/connect";
export const TAILSCALE_AUTH_CONNECT_PATH = "/api/auth/tailscale/connect";

export const TUNNEL_FRAME = {
  open: 1,
  head: 2,
  data: 3,
  end: 4,
  reset: 5,
  window: 6,
} as const;
export const TUNNEL_INITIAL_WINDOW_BYTES = 262_144;
export const TUNNEL_MAX_DATA_BYTES = 65_536;

const TunnelHeaders = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));

export const TunnelOpen = Schema.Struct({
  method: Schema.String,
  /** Path and query as the listener should see them, without `prefix`. */
  path: Schema.String,
  headers: TunnelHeaders,
  upgrade: Schema.Boolean,
  prefix: Schema.String,
  clientIp: Schema.String,
});
export type TunnelOpen = typeof TunnelOpen.Type;

export const TunnelHead = Schema.Struct({ status: Schema.Int, headers: TunnelHeaders });
export type TunnelHead = typeof TunnelHead.Type;

export const TunnelReset = Schema.Struct({ reason: Schema.String });
export type TunnelReset = typeof TunnelReset.Type;

export const TeamRelayTunnelEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  httpBaseUrl: TrimmedNonEmptyString,
  online: Schema.Boolean,
  linkedAt: TrimmedNonEmptyString,
  /** True when another person's environment was shared with this caller via a group or direct share. */
  shared: Schema.optionalKey(Schema.Boolean),
  ownerEmail: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type TeamRelayTunnelEnvironment = typeof TeamRelayTunnelEnvironment.Type;

export const TeamRelayTunnelEnvironments = Schema.Struct({
  environments: Schema.Array(TeamRelayTunnelEnvironment),
});
export type TeamRelayTunnelEnvironments = typeof TeamRelayTunnelEnvironments.Type;

export const TeamRelayConnectRequest = Schema.Struct({
  /** The environment the phone means to reach, so a request signed for one is no use at another. */
  environmentId: EnvironmentId,
  clientProofKeyThumbprint: TrimmedNonEmptyString,
});
export type TeamRelayConnectRequest = typeof TeamRelayConnectRequest.Type;

export const TeamRelayConnectResponse = Schema.Struct({
  environmentId: EnvironmentId,
  credential: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
});
export type TeamRelayConnectResponse = typeof TeamRelayConnectResponse.Type;

/** Direct Tailscale Serve identity sign-in on a shared environment (docs/internals/27_shared-factory-server.md). */
export const TailscaleConnectRequest = Schema.Struct({
  clientProofKeyThumbprint: TrimmedNonEmptyString,
});
export type TailscaleConnectRequest = typeof TailscaleConnectRequest.Type;

export const TailscaleConnectResponse = Schema.Struct({
  environmentId: EnvironmentId,
  credential: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
  email: TrimmedNonEmptyString,
});
export type TailscaleConnectResponse = typeof TailscaleConnectResponse.Type;
