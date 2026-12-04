import {
  disambiguateRelayEnvironmentLabels,
  isConnectedMobileClientSession,
} from "@t3tools/client-runtime/relay";
import type {
  AdvertisedEndpoint,
  AuthClientSession,
  EnvironmentId,
  ServerDirectEndpoint,
} from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";

import { isLoopbackHostname } from "~/environments/primary";
import {
  isQrShareableEndpoint,
  resolveAdvertisedEndpointPairingUrl,
  resolveCurrentOriginPairingUrl,
} from "../settings/ConnectionsSettings.logic";
import { resolveDesktopPairingUrl, resolveHostedPairingUrl } from "../settings/pairingUrls";

export interface ConnectPhoneCandidate {
  readonly environmentId: EnvironmentId;
}

export type ConnectPhoneTargetResolution<T extends ConnectPhoneCandidate> =
  | { readonly kind: "none" }
  | { readonly kind: "selected"; readonly environment: T }
  | {
      readonly kind: "choose";
      readonly reason: "unclear" | "missing";
      readonly candidates: ReadonlyArray<T>;
    };

/**
 * Resolves the target computer for Connect your phone without silently switching to a fallback
 * when an explicit target disappears or multiple computers make the target unclear.
 */
export function resolveConnectPhoneTarget<T extends ConnectPhoneCandidate>(input: {
  readonly candidates: ReadonlyArray<T>;
  readonly requestedId: EnvironmentId | null;
  readonly explicitSelection: boolean;
}): ConnectPhoneTargetResolution<T> {
  const { candidates, requestedId, explicitSelection } = input;
  if (candidates.length === 0) {
    return { kind: "none" };
  }
  if (requestedId !== null) {
    const match = candidates.find((candidate) => candidate.environmentId === requestedId);
    if (match) {
      return { kind: "selected", environment: match };
    }
    return {
      kind: "choose",
      reason: explicitSelection ? "missing" : "unclear",
      candidates,
    };
  }
  if (candidates.length === 1) {
    return { kind: "selected", environment: candidates[0]! };
  }
  return {
    kind: "choose",
    reason: "unclear",
    candidates,
  };
}

/**
 * Picks the computer name the phone will display on T3 Connect, matching by environment ID and
 * applying the same short ID suffix when two computers share a name.
 */
export function resolvePhoneTargetDisplayName(input: {
  readonly environmentId: EnvironmentId;
  readonly localLabel: string;
  readonly serverLabel: string | undefined;
  readonly discoveredEnvironments: ReadonlyArray<RelayClientEnvironmentRecord>;
}): string {
  const labels = disambiguateRelayEnvironmentLabels(input.discoveredEnvironments);
  const discoveredName = labels.get(input.environmentId);
  if (discoveredName) return discoveredName;
  const serverLabel = input.serverLabel?.trim();
  return serverLabel && serverLabel.length > 0 ? serverLabel : input.localLabel;
}

/**
 * Returns a newly connected mobile session that was not already present in the baseline snapshot.
 * Pre-existing sessions, non-mobile clients, and disconnected entries do not qualify.
 */
export function findNewConnectedMobileSession(input: {
  readonly baselineSessionIds: ReadonlySet<string> | null;
  readonly sessions: ReadonlyArray<AuthClientSession>;
}): AuthClientSession | null {
  const { baselineSessionIds, sessions } = input;
  if (baselineSessionIds === null) return null;
  const matches = sessions.filter(
    (session) =>
      isConnectedMobileClientSession(session) && !baselineSessionIds.has(session.sessionId),
  );
  if (matches.length === 0) return null;
  return (
    [...matches].toSorted(
      (left, right) => right.issuedAt.epochMilliseconds - left.issuedAt.epochMilliseconds,
    )[0] ?? null
  );
}

/** Never display a loopback or unavailable endpoint as a phone pairing QR target. */
export function selectPhoneQrEndpoints(
  endpoints: ReadonlyArray<AdvertisedEndpoint>,
): ReadonlyArray<AdvertisedEndpoint> {
  return endpoints.filter(isQrShareableEndpoint);
}

/**
 * Resolves a non-loopback pairing URL for the Advanced phone QR, checking advertised desktop
 * endpoints first, then server direct endpoints (tailnet before LAN), then the current browser
 * origin when talking to the primary environment.
 */
export function resolveDirectPhonePairingUrl(input: {
  readonly selectedAdvertisedEndpoint: AdvertisedEndpoint | null;
  readonly directEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined;
  readonly isPrimaryAccess: boolean;
  readonly credential: string;
  readonly currentHref?: string;
}): string | null {
  if (input.selectedAdvertisedEndpoint !== null) {
    return resolveAdvertisedEndpointPairingUrl(input.selectedAdvertisedEndpoint, input.credential);
  }
  const directCandidates = input.directEndpoints ?? [];
  const orderedDirect = [
    ...directCandidates.filter((endpoint) => endpoint.kind === "tailnet"),
    ...directCandidates.filter((endpoint) => endpoint.kind !== "tailnet"),
  ];
  for (const endpoint of orderedDirect) {
    try {
      const parsed = new URL(endpoint.httpBaseUrl);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !isLoopbackHostname(parsed.hostname)
      ) {
        return (
          resolveHostedPairingUrl(endpoint.httpBaseUrl, input.credential) ??
          resolveDesktopPairingUrl(endpoint.httpBaseUrl, input.credential)
        );
      }
    } catch {
      continue;
    }
  }
  if (input.isPrimaryAccess) {
    return resolveCurrentOriginPairingUrl(input.credential, input.currentHref);
  }
  return null;
}
