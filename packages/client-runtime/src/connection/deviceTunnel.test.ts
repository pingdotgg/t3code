import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { BearerConnectionProfile, type ConnectionRoute } from "./catalog.ts";
import {
  connectedOverTailscale,
  DEVICE_TUNNEL_SEEN_WINDOW_MS,
  type DeviceTunnelEnvironment,
  type DeviceTunnelObservation,
  type DeviceTunnelProbeResult,
  stalledDeviceTunnelEnvironments,
} from "./deviceTunnel.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  RelayConnectionTarget,
  type SupervisorConnectionState,
  BearerConnectionTarget,
} from "./model.ts";
import { entryWithRoutes } from "./routes.ts";

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

function direct(environmentId: EnvironmentId, id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({ environmentId, label: "Desk", connectionId: id }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const relay = (environmentId: EnvironmentId): ConnectionRoute => ({
  target: new RelayConnectionTarget({ environmentId, label: "Desk" }),
  profile: Option.none(),
});

const unanswered = new ConnectionTransientError({ reason: "timeout", detail: "No answer." });
const failing = (lastFailure = unanswered): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 2,
  lastFailure,
});
const CONNECTED: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
};

function environment(
  id: string,
  routes: (environmentId: EnvironmentId) => ReadonlyArray<ConnectionRoute>,
  state: SupervisorConnectionState,
  connectedRouteIndex?: number,
): DeviceTunnelEnvironment {
  const environmentId = EnvironmentId.make(id);
  const all = routes(environmentId);
  return {
    environmentId,
    entry: entryWithRoutes(
      { target: all[0]!.target, profile: all[0]!.profile, enabled: true },
      all,
    ),
    state,
    connectedTarget: connectedRouteIndex === undefined ? null : all[connectedRouteIndex]!.target,
  };
}

// A Tailscale MagicDNS route with T3 Connect as a fallback, and a bare 100.64/10 route.
const tailnetHost = (state: SupervisorConnectionState, connectedRouteIndex?: number) =>
  environment(
    "mac-mini",
    (id) => [direct(id, "tailnet", "http://mac-mini.tail1234.ts.net:3773/"), relay(id)],
    state,
    connectedRouteIndex,
  );
const cgnatHost = (state: SupervisorConnectionState, connectedRouteIndex?: number) =>
  environment(
    "studio",
    (id) => [direct(id, "cgnat", "http://100.101.1.2:3773/")],
    state,
    connectedRouteIndex,
  );
const relayOnlyHost = (state: SupervisorConnectionState) =>
  environment("laptop", (id) => [relay(id)], state);

const FROZEN: DeviceTunnelObservation = {
  network: "online",
  environments: [tailnetHost(failing()), cgnatHost(failing()), relayOnlyHost(failing())],
};
const SILENT: ReadonlyArray<DeviceTunnelProbeResult> = ["silent", "silent"];

const cases: ReadonlyArray<{
  readonly name: string;
  readonly observation?: DeviceTunnelObservation;
  readonly tunnelSeenAt?: number | null;
  readonly probes?: ReadonlyArray<DeviceTunnelProbeResult>;
  readonly stalled: ReadonlyArray<string>;
}> = [
  {
    name: "frozen: blames Tailscale for every host behind it, not the relay-only one",
    stalled: ["mac-mini", "studio"],
  },
  { name: "host off: Tailscale's own address answers", probes: ["answered"], stalled: [] },
  {
    name: "probe answers on the second try",
    probes: ["silent", "answered"],
    stalled: [],
  },
  { name: "one silent probe is not enough", probes: ["silent"], stalled: [] },
  {
    name: "device offline",
    observation: { ...FROZEN, network: "offline" },
    stalled: [],
  },
  {
    name: "connectivity unknown",
    observation: { ...FROZEN, network: "unknown" },
    stalled: [],
  },
  { name: "Tailscale never seen working here", tunnelSeenAt: null, stalled: [] },
  {
    name: "Tailscale last seen working too long ago",
    tunnelSeenAt: NOW - DEVICE_TUNNEL_SEEN_WINDOW_MS - 1,
    stalled: [],
  },
  {
    name: "another host still connects over the tunnel",
    observation: { ...FROZEN, environments: [tailnetHost(failing()), cgnatHost(CONNECTED, 0)] },
    stalled: [],
  },
  {
    name: "a host that answered with an HTTP status is not blamed on the tunnel",
    observation: {
      ...FROZEN,
      environments: [
        tailnetHost(
          failing(
            new ConnectionTransientError({
              reason: "network",
              detail: "Bad gateway.",
              httpStatus: 502,
            }),
          ),
        ),
        cgnatHost(failing()),
      ],
    },
    stalled: ["studio"],
  },
  {
    name: "an unanswered relay fallback (exit node frozen) still blames Tailscale, while a relay error status does not",
    observation: {
      ...FROZEN,
      environments: [
        tailnetHost(
          failing(
            new ConnectionTransientError({
              reason: "relay-unavailable",
              detail: "Failed to fetch",
              hop: "relay",
            }),
          ),
        ),
        cgnatHost(
          failing(
            new ConnectionTransientError({
              reason: "relay-unavailable",
              detail: "Bad gateway.",
              hop: "relay",
              httpStatus: 502,
              failureCause: "relay_error",
            }),
          ),
        ),
      ],
    },
    stalled: ["mac-mini"],
  },
];

describe("stalledDeviceTunnelEnvironments", () => {
  it.each(cases)("$name", (testCase) => {
    const stalled = stalledDeviceTunnelEnvironments({
      observation: testCase.observation ?? FROZEN,
      tunnelSeenAt: testCase.tunnelSeenAt === undefined ? NOW - 5 * 60_000 : testCase.tunnelSeenAt,
      now: NOW,
      probes: testCase.probes ?? SILENT,
    });
    expect(stalled).toEqual(testCase.stalled);
  });
});

describe("connectedOverTailscale", () => {
  it("counts a Tailscale route but not a bare 100.64/10 address another VPN could own", () => {
    expect(
      connectedOverTailscale({ network: "online", environments: [tailnetHost(CONNECTED, 0)] }),
    ).toBe(true);
    expect(
      connectedOverTailscale({ network: "online", environments: [cgnatHost(CONNECTED, 0)] }),
    ).toBe(false);
    expect(
      connectedOverTailscale({ network: "online", environments: [tailnetHost(CONNECTED, 1)] }),
    ).toBe(false);
  });
});
