import * as Schema from "effect/Schema";
import { UsageHostChoice } from "./usage/host.ts";

import { EnvironmentId, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

/** Fork-only HTTP route for GitHub-verified direct fleet pairing exchange. */
export const MTALK_FLEET_AUTH_EXCHANGE_ROUTE = "/api/mtalk/fleet-auth/exchange" as const;

export const MTALK_REMOTE_WS_METHODS = {
  mtalkTunnelStatus: "mtalk.tunnel.status",
  mtalkTunnelConfigure: "mtalk.tunnel.configure",
  mtalkTunnelDisconnect: "mtalk.tunnel.disconnect",
  mtalkUsageHostSet: "mtalk.usage.host.set",
  mtalkUsageHostClear: "mtalk.usage.host.clear",
  mtalkProfileStatus: "mtalk.profile.status",
  mtalkProfileStartDeviceAuth: "mtalk.profile.startDeviceAuth",
  mtalkProfilePollDeviceAuth: "mtalk.profile.pollDeviceAuth",
  mtalkProfileConfigure: "mtalk.profile.configure",
  mtalkProfileSyncNow: "mtalk.profile.syncNow",
  mtalkProfileSignOut: "mtalk.profile.signOut",
  mtalkProfileMintRemotePairing: "mtalk.profile.mintRemotePairing",
  mtalkUpdateCheck: "mtalk.update.check",
  mtalkUpdateApply: "mtalk.update.apply",
} as const;

export const MtalkTunnelRuntimePhase = Schema.Literals([
  "disabled",
  "starting",
  "running",
  "error",
]);
export type MtalkTunnelRuntimePhase = typeof MtalkTunnelRuntimePhase.Type;

export const MtalkTunnelStatus = Schema.Struct({
  configured: Schema.Boolean,
  enabled: Schema.Boolean,
  phase: MtalkTunnelRuntimePhase,
  hostname: Schema.NullOr(Schema.String),
  publicUrl: Schema.NullOr(Schema.String),
  tunnelId: Schema.NullOr(Schema.String),
  tunnelName: Schema.NullOr(Schema.String),
  cloudflaredAvailable: Schema.Boolean,
  cloudflaredVersion: Schema.NullOr(Schema.String),
  readyConnections: Schema.NullOr(NonNegativeInt),
  suggestedSlug: Schema.optionalKey(Schema.String),
  cloudflaredCertPresent: Schema.optionalKey(Schema.Boolean),
  detectedDomain: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastError: Schema.NullOr(Schema.String),
});
export type MtalkTunnelStatus = typeof MtalkTunnelStatus.Type;

export const MtalkTunnelConfigureAutoInput = Schema.Struct({
  mode: Schema.Literal("cloudflared_auto"),
  slug: Schema.optionalKey(TrimmedNonEmptyString),
  domain: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MtalkTunnelConfigureAutoInput = typeof MtalkTunnelConfigureAutoInput.Type;

export const MtalkTunnelConfigureApiInput = Schema.Struct({
  mode: Schema.Literal("cloudflare_api"),
  apiToken: TrimmedNonEmptyString,
  domain: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
});
export type MtalkTunnelConfigureApiInput = typeof MtalkTunnelConfigureApiInput.Type;

export const MtalkTunnelConfigureManualInput = Schema.Struct({
  mode: Schema.Literal("manual_token"),
  hostname: TrimmedNonEmptyString,
  tunnelToken: TrimmedNonEmptyString,
  tunnelId: Schema.optionalKey(TrimmedNonEmptyString),
  tunnelName: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MtalkTunnelConfigureManualInput = typeof MtalkTunnelConfigureManualInput.Type;

export const MtalkTunnelConfigureInput = Schema.Union([
  MtalkTunnelConfigureAutoInput,
  MtalkTunnelConfigureApiInput,
  MtalkTunnelConfigureManualInput,
]);
export type MtalkTunnelConfigureInput = typeof MtalkTunnelConfigureInput.Type;

export const MtalkEndpointKind = Schema.Literals(["cloudflare", "tailscale", "lan"]);
export type MtalkEndpointKind = typeof MtalkEndpointKind.Type;

export const MtalkPublishedEndpoint = Schema.Struct({
  kind: MtalkEndpointKind,
  url: TrimmedNonEmptyString,
});
export type MtalkPublishedEndpoint = typeof MtalkPublishedEndpoint.Type;

export const MtalkPublishedEnvironment = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  platform: Schema.String,
  endpoints: Schema.Array(MtalkPublishedEndpoint),
  updatedAt: TrimmedNonEmptyString,
});
export type MtalkPublishedEnvironment = typeof MtalkPublishedEnvironment.Type;

export const MtalkUserProfileDoc = Schema.Struct({
  version: Schema.Literal(1),
  ownerGithubId: NonNegativeInt,
  ownerLogin: TrimmedNonEmptyString,
  baseDomain: Schema.optionalKey(TrimmedNonEmptyString),
  updatedAt: TrimmedNonEmptyString,
});
export type MtalkUserProfileDoc = typeof MtalkUserProfileDoc.Type;

export const MtalkConfigRepoRef = Schema.Struct({
  owner: TrimmedNonEmptyString,
  repo: TrimmedNonEmptyString,
  fullName: TrimmedNonEmptyString,
  htmlUrl: TrimmedNonEmptyString,
  isPrivate: Schema.Boolean,
});
export type MtalkConfigRepoRef = typeof MtalkConfigRepoRef.Type;

export const MtalkProfileStatus = Schema.Struct({
  usageHost: Schema.optionalKey(Schema.NullOr(UsageHostChoice)),
  signedIn: Schema.Boolean,
  githubClientId: Schema.NullOr(Schema.String),
  githubAppSlug: Schema.NullOr(Schema.String),
  ownerGithubId: Schema.NullOr(NonNegativeInt),
  ownerLogin: Schema.NullOr(Schema.String),
  configRepo: Schema.NullOr(MtalkConfigRepoRef),
  availableRepos: Schema.Array(MtalkConfigRepoRef),
  requireDeviceApproval: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastSyncError: Schema.NullOr(Schema.String),
  localEnvironmentId: EnvironmentId,
  environments: Schema.Array(MtalkPublishedEnvironment),
});
export type MtalkProfileStatus = typeof MtalkProfileStatus.Type;

export const MtalkProfileStartDeviceAuthInput = Schema.Struct({
  githubClientId: Schema.optionalKey(TrimmedNonEmptyString),
  githubAppSlug: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MtalkProfileStartDeviceAuthInput = typeof MtalkProfileStartDeviceAuthInput.Type;

export const MtalkProfileStartDeviceAuthResult = Schema.Struct({
  deviceCode: TrimmedNonEmptyString,
  userCode: TrimmedNonEmptyString,
  verificationUri: TrimmedNonEmptyString,
  expiresIn: NonNegativeInt,
  interval: NonNegativeInt,
});
export type MtalkProfileStartDeviceAuthResult = typeof MtalkProfileStartDeviceAuthResult.Type;

export const MtalkProfilePollDeviceAuthInput = Schema.Struct({
  deviceCode: TrimmedNonEmptyString,
  githubClientId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MtalkProfilePollDeviceAuthInput = typeof MtalkProfilePollDeviceAuthInput.Type;

export const MtalkProfilePollDeviceAuthResult = Schema.Struct({
  status: Schema.Literals(["pending", "slow_down", "expired", "denied", "authorized"]),
  interval: Schema.optionalKey(NonNegativeInt),
  profile: Schema.optionalKey(MtalkProfileStatus),
});
export type MtalkProfilePollDeviceAuthResult = typeof MtalkProfilePollDeviceAuthResult.Type;

export const MtalkProfileConfigureInput = Schema.Struct({
  githubClientId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  githubAppSlug: Schema.optionalKey(Schema.NullOr(Schema.String)),
  configRepoFullName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  requireDeviceApproval: Schema.optionalKey(Schema.Boolean),
});
export type MtalkProfileConfigureInput = typeof MtalkProfileConfigureInput.Type;

export const MtalkFleetExchangePurpose = Schema.Literals(["client", "peer-link"]);
export type MtalkFleetExchangePurpose = typeof MtalkFleetExchangePurpose.Type;

export const MtalkProfileMintRemotePairingInput = Schema.Struct({
  targetBaseUrl: TrimmedNonEmptyString,
  expectedEnvironmentId: Schema.optionalKey(EnvironmentId),
  clientLabel: Schema.optionalKey(TrimmedNonEmptyString),
  purpose: Schema.optionalKey(MtalkFleetExchangePurpose),
});
export type MtalkProfileMintRemotePairingInput = typeof MtalkProfileMintRemotePairingInput.Type;

export const MtalkFleetAuthExchangeRequest = Schema.Struct({
  githubAccessToken: TrimmedNonEmptyString,
  clientLabel: Schema.optionalKey(TrimmedNonEmptyString),
  purpose: Schema.optionalKey(MtalkFleetExchangePurpose),
});
export type MtalkFleetAuthExchangeRequest = typeof MtalkFleetAuthExchangeRequest.Type;

export const MtalkFleetAuthExchangeResponse = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  pairingCode: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
});
export type MtalkFleetAuthExchangeResponse = typeof MtalkFleetAuthExchangeResponse.Type;

export const MtalkBuildInfo = Schema.Struct({
  releaseTag: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  builtAt: Schema.NullOr(Schema.String),
  releaseRepo: Schema.String,
  arch: Schema.String,
  platform: Schema.String,
  canSelfUpdate: Schema.Boolean,
});
export type MtalkBuildInfo = typeof MtalkBuildInfo.Type;

export const MtalkUpdateCheckResult = Schema.Struct({
  current: MtalkBuildInfo,
  latestTag: Schema.NullOr(Schema.String),
  latestTitle: Schema.NullOr(Schema.String),
  latestPublishedAt: Schema.NullOr(Schema.String),
  latestNotes: Schema.NullOr(Schema.String),
  releaseUrl: Schema.NullOr(Schema.String),
  assetUrl: Schema.NullOr(Schema.String),
  checksumsUrl: Schema.NullOr(Schema.String),
  updateAvailable: Schema.Boolean,
  checkedAt: Schema.String,
});
export type MtalkUpdateCheckResult = typeof MtalkUpdateCheckResult.Type;

export const MtalkUpdateApplyInput = Schema.Struct({
  tag: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MtalkUpdateApplyInput = typeof MtalkUpdateApplyInput.Type;

export const MtalkUpdateApplyResult = Schema.Struct({
  started: Schema.Boolean,
  targetTag: TrimmedNonEmptyString,
  message: Schema.String,
});
export type MtalkUpdateApplyResult = typeof MtalkUpdateApplyResult.Type;

export class MtalkRemoteError extends Schema.TaggedError<MtalkRemoteError>()("MtalkRemoteError", {
  message: Schema.String,
}) {}
