import type { EnvironmentId } from "@t3tools/contracts";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionTarget,
  NetworkStatus,
  SupervisorConnectionState,
} from "./model.ts";
import { connectionRouteId, connectionRouteKind, connectionRoutes } from "./routes.ts";

/**
 * Tailscale's own address. It is answered inside the Tailscale client on the device and never
 * leaves it, so it answers while Tailscale works even when every host is off. When Tailscale on
 * iOS stalls its packet reader while still saying Connected, this address goes unanswered too.
 */
export const DEVICE_TUNNEL_PROBE_URL = "http://100.100.100.100/";
export const DEVICE_TUNNEL_PROBE_TIMEOUT_MS = 2_000;
export const DEVICE_TUNNEL_PROBE_GAP_MS = 5_000;
export const DEVICE_TUNNEL_PROBE_ATTEMPTS = 2;
/** How long a sign that Tailscale worked on this device keeps a silent probe meaningful. */
export const DEVICE_TUNNEL_SEEN_WINDOW_MS = 30 * 60_000;

export interface DeviceTunnelEnvironment {
  readonly environmentId: EnvironmentId;
  readonly entry: ConnectionCatalogEntry;
  readonly state: SupervisorConnectionState;
  /** The route in use while connected. */
  readonly connectedTarget: ConnectionTarget | null;
}

export interface DeviceTunnelObservation {
  readonly network: NetworkStatus;
  readonly environments: ReadonlyArray<DeviceTunnelEnvironment>;
}

type TunnelKind = "tailnet" | "vpn";

const isTunnelKind = (kind: string | null): kind is TunnelKind =>
  kind === "tailnet" || kind === "vpn";

/** Whether any of the environment's routes crosses Tailscale or another 100.64/10 VPN. */
export function hasTunnelRoute(entry: ConnectionCatalogEntry): boolean {
  return connectionRoutes(entry).some((route) => isTunnelKind(connectionRouteKind(route)));
}

function connectedKind(environment: DeviceTunnelEnvironment) {
  if (environment.state.phase !== "connected" || environment.connectedTarget === null) return null;
  const id = connectionRouteId(environment.connectedTarget);
  const route = connectionRoutes(environment.entry).find(
    (candidate) => connectionRouteId(candidate.target) === id,
  );
  return route === undefined ? null : connectionRouteKind(route);
}

/**
 * A request that nothing answered: no HTTP status and no cause T3 Connect reported. A host that
 * refused, or a relay that answered with an error, proves the path works. A relay this device
 * never reached counts: with a Tailscale exit node, T3 Connect rides the same stalled tunnel.
 */
export function isUnansweredFailure(failure: ConnectionAttemptError | null): boolean {
  return (
    failure !== null &&
    (failure.reason === "network" ||
      failure.reason === "timeout" ||
      failure.reason === "transport" ||
      failure.reason === "relay-unavailable") &&
    failure.httpStatus === undefined &&
    failure.failureCause === undefined
  );
}

/**
 * Proof that Tailscale itself carried a session on this device. A bare 100.64/10 address does not
 * count: other VPNs use that range too, and a silent probe says nothing about them.
 */
export function connectedOverTailscale(observation: DeviceTunnelObservation): boolean {
  return observation.environments.some(
    (environment) => environment.entry.enabled && connectedKind(environment) === "tailnet",
  );
}

/**
 * The environments that would blame Tailscale on this device if Tailscale's own address stays
 * silent: this device is online, no route over the tunnel works, and Tailscale worked here within
 * the window. Empty means do not probe.
 */
export function deviceTunnelSuspects(input: {
  readonly observation: DeviceTunnelObservation;
  readonly tunnelSeenAt: number | null;
  readonly now: number;
}): ReadonlyArray<EnvironmentId> {
  const { observation } = input;
  if (observation.network !== "online") return [];
  if (input.tunnelSeenAt === null || input.now - input.tunnelSeenAt > DEVICE_TUNNEL_SEEN_WINDOW_MS)
    return [];
  const tunnelEnvironments = observation.environments.filter(
    (environment) => environment.entry.enabled && hasTunnelRoute(environment.entry),
  );
  if (tunnelEnvironments.some((environment) => isTunnelKind(connectedKind(environment)))) return [];
  return tunnelEnvironments
    .filter(
      (environment) =>
        environment.state.desired &&
        (environment.state.phase === "backoff" || environment.state.phase === "connecting") &&
        isUnansweredFailure(environment.state.lastFailure),
    )
    .map((environment) => environment.environmentId);
}

export type DeviceTunnelProbeResult = "answered" | "silent";

/**
 * The environments to tell that Tailscale on this device stopped passing traffic. Any answer from
 * Tailscale's own address vetoes the claim: then the hosts are simply unreachable.
 */
export function stalledDeviceTunnelEnvironments(input: {
  readonly observation: DeviceTunnelObservation;
  readonly tunnelSeenAt: number | null;
  readonly now: number;
  readonly probes: ReadonlyArray<DeviceTunnelProbeResult>;
}): ReadonlyArray<EnvironmentId> {
  const silent =
    input.probes.length >= DEVICE_TUNNEL_PROBE_ATTEMPTS &&
    input.probes.every((result) => result === "silent");
  return silent ? deviceTunnelSuspects(input) : [];
}
