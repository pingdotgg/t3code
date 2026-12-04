// Shapes servers and clients share: agent activity on phones, the managed
// endpoints machines are reached at, and the T3 Chat plan that raises the tunnel
// cap. T3 Connect's Spacetime module (infra/spacetime-relay) does not import them
// but mirrors them, and module tests check its copies.
import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const RelayAgentAwarenessPhase = Schema.Literals([
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "completed",
  "failed",
  "stale",
]);
export type RelayAgentAwarenessPhase = typeof RelayAgentAwarenessPhase.Type;

export const RelayAgentActivityState = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectTitle: TrimmedNonEmptyString,
  threadTitle: TrimmedNonEmptyString,
  phase: RelayAgentAwarenessPhase,
  headline: TrimmedNonEmptyString,
  detail: Schema.optional(TrimmedNonEmptyString),
  modelTitle: TrimmedNonEmptyString,
  updatedAt: TrimmedNonEmptyString,
  deepLink: TrimmedNonEmptyString,
});
export type RelayAgentActivityState = typeof RelayAgentActivityState.Type;

const RelayAgentActivityAggregateRow = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectTitle: TrimmedNonEmptyString,
  threadTitle: TrimmedNonEmptyString,
  modelTitle: TrimmedNonEmptyString,
  phase: RelayAgentAwarenessPhase,
  status: TrimmedNonEmptyString,
  updatedAt: TrimmedNonEmptyString,
  deepLink: TrimmedNonEmptyString,
});

export const RelayAgentActivityAggregateState = Schema.Struct({
  title: TrimmedNonEmptyString,
  subtitle: TrimmedNonEmptyString,
  activeCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: TrimmedNonEmptyString,
  activities: Schema.Array(RelayAgentActivityAggregateRow),
});
export type RelayAgentActivityAggregateState = typeof RelayAgentActivityAggregateState.Type;

export const RelayManagedEndpointProviderKind = Schema.Literals([
  "manual",
  "cloudflare_tunnel",
  "t3_relay",
]);
export type RelayManagedEndpointProviderKind = typeof RelayManagedEndpointProviderKind.Type;

export const RelayManagedEndpoint = Schema.Struct({
  httpBaseUrl: TrimmedNonEmptyString,
  wsBaseUrl: TrimmedNonEmptyString,
  providerKind: RelayManagedEndpointProviderKind,
});
export type RelayManagedEndpoint = typeof RelayManagedEndpoint.Type;

export const RelayEnvironmentEndpointFailure = Schema.Literals([
  "tunnel_down",
  "origin_unreachable",
  "dns",
  "tls",
  "refused",
  "timeout",
  "invalid_response",
  "unknown",
]);
export type RelayEnvironmentEndpointFailure = typeof RelayEnvironmentEndpointFailure.Type;

export const RelayEnvironmentStatusResponse = Schema.Struct({
  status: Schema.Literals(["online", "offline"]),
  endpointFailure: Schema.optional(RelayEnvironmentEndpointFailure),
  endpointStatus: Schema.optional(Schema.Number),
  offlineReason: Schema.optional(Schema.Literals(["tunnel_released"])),
});
export type RelayEnvironmentStatusResponse = typeof RelayEnvironmentStatusResponse.Type;

export const RelayT3ChatPlan = Schema.Literals(["free", "pro", "premier"]);
export type RelayT3ChatPlan = typeof RelayT3ChatPlan.Type;

// A linked paid T3 Chat plan raises the default managed tunnel cap.
export const T3CHAT_PLAN_TUNNEL_LIMITS = { pro: 10, premier: 100 } as const;

export const RelayT3ChatLink = Schema.Struct({
  email: Schema.String,
  plan: RelayT3ChatPlan,
});
export type RelayT3ChatLink = typeof RelayT3ChatLink.Type;

/** The module's `t3chat_account` answer. */
export const RelayT3ChatAccount = Schema.Struct({
  // False when the module has no T3 Chat settings, so clients hide the feature.
  available: Schema.Boolean,
  link: Schema.NullOr(RelayT3ChatLink),
  // The account's tunnel cap; null while the module has no tunnels.
  maxTunnels: Schema.NullOr(Schema.Number),
  // A manual cap replaces the plan's, so T3 Chat upgrades don't raise it.
  override: Schema.Boolean,
});
export type RelayT3ChatAccount = typeof RelayT3ChatAccount.Type;

/** The cap in the module's refusal of a tunnel for an account at it, or null for another error. */
export function tunnelCapFromRefusal(message: string): number | null {
  const match = /maximum of (\d+) T3 Connect tunnels/.exec(message);
  return match ? Number(match[1]) : null;
}
