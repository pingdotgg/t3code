import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { EnvironmentMachineKind } from "./environment.ts";
import { DesktopSshEnvironmentTargetSchema } from "./ipc.ts";

export const SSH_BRIDGE_ROUTE_PREFIX = "/api/ssh-bridge";
export const SSH_BRIDGE_AUTH_HEADER = "x-t3-bridge-authorization";
export const SSH_BRIDGE_AUTH_STATUS_HEADER = "x-t3-bridge-auth";
export const SSH_BRIDGE_MARKER_HEADER = "x-t3-ssh-bridged";
export const SSH_BRIDGE_TICKET_QUERY_PARAM = "t3BridgeTicket";
export const SSH_BRIDGE_ASSET_SEGMENT = "a";
export const SSH_BRIDGE_INTERNAL_SCHEME = "ssh-bridge://";

export const SshBridgeId = TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/u));
export type SshBridgeId = typeof SshBridgeId.Type;

export const SshBridgePeerTokenId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/u),
);
export type SshBridgePeerTokenId = typeof SshBridgePeerTokenId.Type;

/** Exact validated prefix for a bridged environment URL on a relay host A. */
const SSH_BRIDGE_PREFIX_PATTERN = /^\/api\/ssh-bridge\/([A-Za-z0-9_-]{8,64})$/u;

export function buildSshBridgePathPrefix(bridgeId: string): string {
  return `${SSH_BRIDGE_ROUTE_PREFIX}/${bridgeId}`;
}

export function buildSshBridgeAssetPathPrefix(bridgeId: string, assetTicket: string): string {
  return `${SSH_BRIDGE_ROUTE_PREFIX}/${bridgeId}/${SSH_BRIDGE_ASSET_SEGMENT}/${assetTicket}`;
}

function extractSshBridgeIdFromPrefix(pathname: string): string | null {
  const normalized = pathname.replace(/\/+$/u, "");
  const match = SSH_BRIDGE_PREFIX_PATTERN.exec(normalized);
  return match?.[1] ?? null;
}

export function parseSshBridgeBaseUrl(url: string): {
  readonly origin: string;
  readonly bridgeId: string;
  readonly baseUrl: string;
} | null {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return null;
  }
  const bridgeId = extractSshBridgeIdFromPrefix(parsed.pathname);
  if (bridgeId === null) return null;
  return {
    origin: parsed.origin,
    bridgeId,
    baseUrl: `${parsed.origin}${buildSshBridgePathPrefix(bridgeId)}`,
  };
}

export function parseInternalSshBridgeUrl(url: string): string | null {
  if (!url.startsWith(SSH_BRIDGE_INTERNAL_SCHEME)) return null;
  const bridgeId = url.slice(SSH_BRIDGE_INTERNAL_SCHEME.length).replace(/\/+$/u, "");
  return /^[A-Za-z0-9_-]{8,64}$/u.test(bridgeId) ? bridgeId : null;
}

export const SshEnvironmentStatus = Schema.Literals(["idle", "connected", "unreachable"]);
export type SshEnvironmentStatus = typeof SshEnvironmentStatus.Type;

export const SshEnvironmentSummary = Schema.Struct({
  id: SshBridgeId,
  target: DesktopSshEnvironmentTargetSchema,
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.String,
  machine: Schema.NullOr(EnvironmentMachineKind),
  bridgeEnabled: Schema.Boolean,
  hasSavedPassword: Schema.Boolean,
  status: SshEnvironmentStatus,
  lastReachedAt: Schema.NullOr(Schema.DateTimeUtc),
  lastError: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type SshEnvironmentSummary = typeof SshEnvironmentSummary.Type;

/** Exposed to non-admin clients connected to A: omits raw SSH alias, hostname, username, and port. */
export const SharedSshEnvironmentSummary = Schema.Struct({
  bridgeId: SshBridgeId,
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.String,
  machine: Schema.NullOr(EnvironmentMachineKind),
  status: SshEnvironmentStatus,
  lastReachedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type SharedSshEnvironmentSummary = typeof SharedSshEnvironmentSummary.Type;

export const SshEnvironmentAddInput = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  bridgeEnabled: Schema.optionalKey(Schema.Boolean),
  password: Schema.optionalKey(Schema.String),
  savePassword: Schema.optionalKey(Schema.Boolean),
  connectNow: Schema.optionalKey(Schema.Boolean),
});
export type SshEnvironmentAddInput = typeof SshEnvironmentAddInput.Type;

export const SshEnvironmentIdInput = Schema.Struct({
  id: SshBridgeId,
});
export type SshEnvironmentIdInput = typeof SshEnvironmentIdInput.Type;

export const SshEnvironmentSetBridgeEnabledInput = Schema.Struct({
  id: SshBridgeId,
  bridgeEnabled: Schema.Boolean,
});
export type SshEnvironmentSetBridgeEnabledInput = typeof SshEnvironmentSetBridgeEnabledInput.Type;

export const SshEnvironmentConnectInput = Schema.Struct({
  id: SshBridgeId,
  password: Schema.optionalKey(Schema.String),
  bypassUnreachableBackoff: Schema.optionalKey(Schema.Boolean),
  targetVersion: Schema.optionalKey(TrimmedNonEmptyString),
});
export type SshEnvironmentConnectInput = typeof SshEnvironmentConnectInput.Type;

export const SshBridgeTicketInput = Schema.Struct({
  bridgeId: SshBridgeId,
});
export type SshBridgeTicketInput = typeof SshBridgeTicketInput.Type;

export const SshBridgeTicketResult = Schema.Struct({
  bridgeId: SshBridgeId,
  environmentId: Schema.NullOr(EnvironmentId),
  apiTicket: TrimmedNonEmptyString,
  apiExpiresAt: Schema.DateTimeUtc,
  assetTicket: TrimmedNonEmptyString,
  assetExpiresAt: Schema.DateTimeUtc,
});
export type SshBridgeTicketResult = typeof SshBridgeTicketResult.Type;

export const SshBridgeClientPairingInput = Schema.Struct({
  bridgeId: SshBridgeId,
  clientLabel: Schema.optionalKey(TrimmedNonEmptyString),
});
export type SshBridgeClientPairingInput = typeof SshBridgeClientPairingInput.Type;

export const SshBridgeClientPairingResult = Schema.Struct({
  bridgeId: SshBridgeId,
  environmentId: EnvironmentId,
  label: Schema.String,
  credential: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type SshBridgeClientPairingResult = typeof SshBridgeClientPairingResult.Type;

export const SshBridgePeerPairingInput = Schema.Struct({
  bridgeId: SshBridgeId,
  access: AuthMcpClientAccess,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  includeBridgeToken: Schema.optionalKey(Schema.Boolean),
});
export type SshBridgePeerPairingInput = typeof SshBridgePeerPairingInput.Type;

export const SshBridgePeerPairingResult = Schema.Struct({
  bridgeId: SshBridgeId,
  environmentId: EnvironmentId,
  label: Schema.String,
  credential: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
  bridgeTokenId: Schema.NullOr(SshBridgePeerTokenId),
  bridgeToken: Schema.NullOr(TrimmedNonEmptyString),
});
export type SshBridgePeerPairingResult = typeof SshBridgePeerPairingResult.Type;

export const SshBridgePeerTokenSummary = Schema.Struct({
  id: SshBridgePeerTokenId,
  bridgeId: SshBridgeId,
  targetLabel: Schema.String,
  label: Schema.String,
  createdAt: Schema.DateTimeUtc,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type SshBridgePeerTokenSummary = typeof SshBridgePeerTokenSummary.Type;

export const SshBridgePeerTokenRevokeInput = Schema.Struct({
  tokenId: SshBridgePeerTokenId,
});
export type SshBridgePeerTokenRevokeInput = typeof SshBridgePeerTokenRevokeInput.Type;

export class SshEnvironmentError extends Schema.TaggedError<
  SshEnvironmentError,
  { readonly brand: unique symbol }
>()("SshEnvironmentError", {
  reason: Schema.Literals([
    "not_found",
    "duplicate",
    "bridge_disabled",
    "invalid_target",
    "unreachable",
    "auth_failed",
    "environment_mismatch",
    "pairing_failed",
    "storage",
    "disabled",
  ]),
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
