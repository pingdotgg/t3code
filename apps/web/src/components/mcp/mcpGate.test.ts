import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { afterFailedCheck, resolveMcpGate } from "./mcpGate";

const reachable = {
  status: "reachable",
  checkedAt: "2026-11-08T00:00:00.000Z",
  readyConnections: 4,
  protocol: "libp2p",
} as const;

const tunnel: EnvironmentCloudLinkStateResult = {
  linked: true,
  cloudUserId: "user_1",
  relayUrl: "https://relay.example.test",
  relayIssuer: "https://relay.example.test",
  managedTunnelActive: true,
  publishAgentActivity: true,
};

const savedTunnel = {
  httpBaseUrl: "https://prod-b2.t3coderelay.com",
  wsBaseUrl: "wss://prod-b2.t3coderelay.com",
  providerKind: "libp2p_tunnel",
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
  it("does not expose a public MCP URL for an encrypted environment connection", () => {
    expect(resolveMcpGate(open)).toEqual({
      kind: "unsupported",
    });
    // A saved machine's address comes from Cove Connect, not from what it reports itself.
    expect(resolveMcpGate(saved)).toEqual({
      kind: "unsupported",
    });
    // A disconnected saved machine follows Cove Connect's list. Offline or an unreadable list keeps
    // a retry; only a list showing nothing wrong asks to reconnect.
    const away = { ...saved, connected: false };
    const listed = (
      availability: "checking" | "online" | "offline" | "error",
      providerKind: "libp2p_tunnel" | "manual" = "libp2p_tunnel",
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
    // Cove Connect refuses to check a publish-only link, so that failure says nothing.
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
    ).toBe("unsupported");
  });

  it.each([
    ["no Cove Connect sign-in", { ...open, signedIn: false }, "sign-in"],
    ["no permission to read Cove Connect", { ...open, canReadRelay: false }, "no-relay-read"],
    ["a server without approval codes", { ...open, approvalCodes: false }, "update"],
    ["no tunnel", { ...open, linkState: { ...tunnel, managedTunnelActive: false } }, "turn-on"],
    ["a removed link", { ...open, linkState: { ...tunnel, linkRevoked: true } }, "turn-on"],
    [
      "a publish-only link's local address",
      {
        ...saved,
        relay: {
          status: "listed",
          endpoint: {
            ...savedTunnel,
            httpBaseUrl: "http://127.0.0.1:3773",
            providerKind: "manual",
          },
        },
      },
      "turn-on",
    ],
    [
      "a saved machine Cove Connect does not list",
      { ...saved, relay: { status: "listed", endpoint: undefined } },
      "turn-on",
    ],
    ["Cove Connect's list still loading", { ...saved, relay: { status: "loading" } }, "checking"],
    [
      "a disconnected saved machine while Cove Connect's list refreshes",
      { ...saved, connected: false, relay: { status: "loading" } },
      "checking",
    ],
    [
      "no tunnel, before Cove Connect's list loads",
      {
        ...saved,
        linkState: { ...tunnel, managedTunnelActive: false },
        relay: { status: "loading" },
      },
      "turn-on",
    ],
    ["the check still running", { ...open, reachability: "checking" }, "checking"],
    [
      "an offline tunnel",
      {
        ...open,
        reachability: {
          status: "unreachable",
          checkedAt: "2026-11-08T00:00:00.000Z",
          cause: "no_connector",
          reason: "The relay has no live connection from this machine.",
          hint: null,
          fix: "Restart Cove Code.",
        },
      },
      "offline",
    ],
    ["a failed check", { ...open, reachability: null }, "offline"],
  ] as const)("stays closed with %s", (_, input, kind) => {
    expect(resolveMcpGate(input).kind).toBe(kind);
  });
});

describe("afterFailedCheck", () => {
  const at = (checkedAt: string) => ({ ...tunnel, reachability: { ...reachable, checkedAt } });
  const older = at("2026-11-08T00:00:00.000Z");
  const newer = at("2026-11-08T00:01:00.000Z");

  it.each([
    [
      "a check the server finished anyway",
      older,
      newer,
      { result: newer.reachability, since: newer.reachability.checkedAt },
    ],
    ["no newer check", newer, newer, { result: null, since: newer.reachability.checkedAt }],
    [
      "nothing known before, so the read is only a baseline",
      null,
      newer,
      { result: null, since: newer.reachability.checkedAt },
    ],
    [
      "no read after, so the old result is the baseline",
      older,
      null,
      { result: null, since: older.reachability.checkedAt },
    ],
    ["nothing read at all, so only a retry counts", null, null, { result: null, since: null }],
    [
      "a first server check",
      tunnel,
      newer,
      { result: newer.reachability, since: newer.reachability.checkedAt },
    ],
    ["no server check yet, so any later one counts", tunnel, null, { result: null, since: "" }],
  ] as const)("with %s", (_, prior, latest, expected) => {
    expect(afterFailedCheck(prior, latest)).toEqual(expected);
  });
});
