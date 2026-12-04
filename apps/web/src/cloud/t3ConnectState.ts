import type {
  EnvironmentCloudLinkStateResult,
  EnvironmentConnectReachability,
} from "@t3tools/contracts";
import type {
  RelayManagedEndpoint,
  RelayManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";
import { parseUrl } from "@t3tools/shared/url";

// Require managed discovery: stale tunnel config after a publish-only switch causes endpoint_provider_not_managed.
export function isManagedTunnelActive(
  linkState: EnvironmentCloudLinkStateResult,
  relayProviderKind: RelayManagedEndpointProviderKind | undefined,
) {
  const localManagedTunnel = linkState.managedTunnelActive ?? linkState.linked;
  return (
    linkState.linkRevoked !== true &&
    localManagedTunnel &&
    (relayProviderKind === undefined || relayProviderKind === "cloudflare_tunnel")
  );
}

/**
 * Whether reaching `desired` links or relinks the environment, which needs `relay:configure`.
 * Unlinking and preference changes on the current link only need `relay:write`.
 */
export function cloudChangeReplacesLink(
  linkState: EnvironmentCloudLinkStateResult,
  relayProviderKind: RelayManagedEndpointProviderKind | undefined,
  desired: { readonly managedTunnel: boolean; readonly publish: boolean },
) {
  return (
    (desired.managedTunnel || desired.publish) &&
    (!linkState.linked ||
      linkState.linkRevoked === true ||
      isManagedTunnelActive(linkState, relayProviderKind) !== desired.managedTunnel)
  );
}

// The URL ends up in commands people paste into a shell, so only plain DNS names pass.
const TUNNEL_HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * An environment's MCP URL on its T3 Connect tunnel, or null. This machine reports its own
 * tunnel hostname; a saved machine's comes from T3 Connect, and only a tunnel counts there,
 * since a publish-only link registers its local address as `manual`.
 */
export function t3ConnectMcpUrl(input: {
  readonly thisMachine: boolean;
  readonly tunnelHostname: string | undefined;
  readonly relayEndpoint: RelayManagedEndpoint | undefined;
}): string | null {
  const url = input.thisMachine
    ? parseUrl(`https://${input.tunnelHostname ?? ""}`)
    : input.relayEndpoint?.providerKind === "cloudflare_tunnel"
      ? parseUrl(input.relayEndpoint.httpBaseUrl)
      : null;
  return url?.protocol === "https:" && TUNNEL_HOSTNAME.test(url.hostname)
    ? `${url.origin}/mcp`
    : null;
}

/** Where T3 Connect can be turned on for an environment: from here, only by policy, or on its host. */
export type T3ConnectTurnOn =
  | { readonly kind: "here" }
  | { readonly kind: "policy"; readonly reason: string }
  | { readonly kind: "on-host" };

/**
 * Settings and the MCP wizard share this, so a Turn on control shows only where linking works.
 * `linkableHere` is the environment's own answer for this session (its link state).
 */
export type CloudLinkOwnershipState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "unlinked" }
  | { readonly kind: "revoked" }
  | { readonly kind: "other-account"; readonly linkedUserId: string }
  | { readonly kind: "unknown-owner" }
  | { readonly kind: "activity-only" }
  | { readonly kind: "checking-reachability" }
  | {
      readonly kind: "unreachable";
      readonly reachability: Extract<
        EnvironmentConnectReachability,
        { readonly status: "unreachable" }
      >;
    }
  | {
      readonly kind: "ready";
      readonly reachability: Extract<
        EnvironmentConnectReachability,
        { readonly status: "reachable" }
      >;
    };

/**
 * Compares the host's linked account ID against the signed-in T3 account before reporting it
 * ready. Shared by Connect your phone, Welcome, and Settings so every surface agrees.
 */
export function resolveCloudLinkOwnership(input: {
  readonly linkData: EnvironmentCloudLinkStateResult | null;
  readonly signedInUserId: string | null | undefined;
  readonly relayProviderKind: RelayManagedEndpointProviderKind | undefined;
  readonly error: string | null;
}): CloudLinkOwnershipState {
  if (input.error !== null) {
    return { kind: "error", message: input.error };
  }
  const { linkData } = input;
  if (linkData === null) {
    return { kind: "loading" };
  }
  if (linkData.linkRevoked === true) {
    return { kind: "revoked" };
  }
  if (!linkData.linked) {
    return { kind: "unlinked" };
  }
  if (input.signedInUserId) {
    if (linkData.cloudUserId === null) {
      return { kind: "unknown-owner" };
    }
    if (linkData.cloudUserId !== input.signedInUserId) {
      return { kind: "other-account", linkedUserId: linkData.cloudUserId };
    }
  }
  if (!isManagedTunnelActive(linkData, input.relayProviderKind)) {
    return { kind: "activity-only" };
  }
  if (linkData.reachability?.status === "reachable") {
    return { kind: "ready", reachability: linkData.reachability };
  }
  if (linkData.reachability?.status === "unreachable") {
    return { kind: "unreachable", reachability: linkData.reachability };
  }
  return { kind: "checking-reachability" };
}

export function resolveT3ConnectTurnOn(input: {
  readonly linkableHere: boolean;
  readonly cloudConfigured: boolean;
  readonly canReadRelay: boolean;
  readonly canWriteRelay: boolean;
  readonly connectDenial: string | undefined;
}): T3ConnectTurnOn {
  if (input.connectDenial !== undefined) return { kind: "policy", reason: input.connectDenial };
  return input.linkableHere && input.cloudConfigured && input.canReadRelay && input.canWriteRelay
    ? { kind: "here" }
    : { kind: "on-host" };
}
