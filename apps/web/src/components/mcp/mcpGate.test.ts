import { EnvironmentId, type EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { Discovery } from "@t3tools/client-runtime/relay";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { mcpGateRelay, resolveMcpGate } from "./mcpGate";

const reachable = {
  status: "reachable",
  checkedAt: "2026-11-08T00:00:00.000Z",
  readyConnections: 4,
  protocol: "quic",
} as const;

const tunnel: EnvironmentCloudLinkStateResult = {
  linked: true,
  cloudUserId: "user_1",
  relayUrl: "https://relay.example.test",
  relayIssuer: "https://relay.example.test",
  managedTunnelActive: true,
  publishAgentActivity: true,
  tunnelHostname: "prod-a1.t3coderelay.com",
};

const savedTunnel = {
  httpBaseUrl: "https://prod-b2.t3coderelay.com",
  wsBaseUrl: "wss://prod-b2.t3coderelay.com",
  providerKind: "cloudflare_tunnel",
} as const;

const open = {
  signedIn: true,
  connected: true,
  approvalCodes: true,
  canReadRelay: true,
  linkState: tunnel,
  linkStateError: null,
  thisMachine: true,
  relay: { status: "listed", endpoint: undefined },
  reachability: reachable,
} satisfies Parameters<typeof resolveMcpGate>[0];

const saved = {
  ...open,
  thisMachine: false,
  relay: { status: "listed", endpoint: savedTunnel },
} satisfies Parameters<typeof resolveMcpGate>[0];

describe("resolveMcpGate", () => {
  it("opens on a fresh reachable check, at the tunnel's MCP URL", () => {
    expect(resolveMcpGate(open)).toEqual({
      kind: "open",
      mcpUrl: "https://prod-a1.t3coderelay.com/mcp",
    });
    // A saved machine's address comes from T3 Connect, not from what it reports itself.
    expect(resolveMcpGate(saved)).toEqual({
      kind: "open",
      mcpUrl: "https://prod-b2.t3coderelay.com/mcp",
    });
    // A disconnected saved machine follows T3 Connect's list. Offline or an unreadable list keeps
    // a retry; only a list showing nothing wrong asks to reconnect.
    const away = { ...saved, connected: false };
    const listed = (
      availability: "checking" | "online" | "offline" | "error",
      providerKind: "cloudflare_tunnel" | "manual" = "cloudflare_tunnel",
    ) => ({
      ...away,
      relay: {
        status: "listed",
        endpoint: { ...savedTunnel, providerKind },
        availability,
      } as const,
    });
    expect(resolveMcpGate(listed("checking")).kind).toBe("checking");
    expect(resolveMcpGate(listed("offline"))).toEqual({ kind: "disconnected", relay: "offline" });
    expect(resolveMcpGate(listed("error"))).toEqual({ kind: "disconnected", relay: "failed" });
    // T3 Connect refuses to check a publish-only link, so that failure says nothing.
    expect(resolveMcpGate(listed("error", "manual"))).toEqual({
      kind: "disconnected",
      relay: null,
    });
    expect(resolveMcpGate({ ...away, relay: { status: "failed" } })).toEqual({
      kind: "disconnected",
      relay: "failed",
    });
    expect(resolveMcpGate(listed("online"))).toEqual({ kind: "disconnected", relay: null });
    // This machine's probe outranks a stale publish-only record in that list.
    expect(
      resolveMcpGate({
        ...open,
        relay: { status: "listed", endpoint: { ...savedTunnel, providerKind: "manual" } },
      }).kind,
    ).toBe("open");
  });

  it.each([
    ["no T3 Connect sign-in", { ...open, signedIn: false }, "sign-in"],
    ["no tunnel", { ...open, linkState: { ...tunnel, managedTunnelActive: false } }, "turn-on"],
    [
      "an offline tunnel",
      {
        ...open,
        reachability: {
          status: "unreachable",
          checkedAt: "2026-11-08T00:00:00.000Z",
          cause: "no_connector",
          reason: "Cloudflare has no live connection from this machine for the tunnel.",
          hint: null,
          fix: "Restart T3 Code.",
        },
      },
      "offline",
    ],
    [
      "a hostname that is not a plain DNS name",
      { ...open, linkState: { ...tunnel, tunnelHostname: "a.com;touch$IFS/tmp/x" } },
      "offline",
    ],
  ] as const)("stays closed with %s", (_, input, kind) => {
    expect(resolveMcpGate(input).kind).toBe(kind);
  });
});

describe("mcpGateRelay", () => {
  const listedMachine = EnvironmentId.make("environment-1");
  const addedSince = EnvironmentId.make("environment-2");
  const record = {
    environmentId: listedMachine,
    label: "Listed machine",
    endpoint: savedTunnel,
    linkedAt: "2026-11-08T00:00:00.000Z",
  };
  const state = (
    membership: { readonly accountId: string; readonly fresh: boolean },
    overrides: Partial<Discovery.RelayEnvironmentDiscoveryState> = {},
  ): Discovery.RelayEnvironmentDiscoveryState => ({
    ...Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
    listing: 1,
    membership: Option.some({ ...membership, records: [record], listing: 1, listedAt: 0 }),
    environments: new Map([
      [
        listedMachine,
        {
          environment: record,
          availability: "online",
          status: Option.none(),
          error: Option.none(),
        },
      ],
    ]),
    ...overrides,
  });

  it("takes a missing machine as absent only from a settled, fresh list for this account", () => {
    const fresh = state({ accountId: "account-1", fresh: true });
    const stale = state({ accountId: "account-1", fresh: false });
    expect(mcpGateRelay(fresh, addedSince, "account-1")).toEqual({
      status: "listed",
      endpoint: undefined,
    });
    // Kept rows answer for machines they hold, even while the list is asked again.
    expect(mcpGateRelay({ ...stale, refreshing: true }, listedMachine, "account-1")).toEqual({
      status: "listed",
      endpoint: savedTunnel,
      availability: "online",
    });
    expect(mcpGateRelay({ ...fresh, refreshing: true }, addedSince, "account-1")).toEqual({
      status: "loading",
    });
    expect(mcpGateRelay(stale, addedSince, "account-1")).toEqual({ status: "failed" });
    expect(mcpGateRelay(fresh, listedMachine, "account-2")).toEqual({ status: "loading" });
    expect(mcpGateRelay({ ...fresh, offline: true }, listedMachine, "account-1")).toEqual({
      status: "failed",
    });
  });
});
