import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cloudChangeReplacesLink, resolveCloudLinkOwnership } from "./t3ConnectState";

function linkState(input: {
  readonly linked: boolean;
  readonly tunnel: boolean;
  readonly revoked?: boolean;
}): EnvironmentCloudLinkStateResult {
  return {
    linked: input.linked,
    cloudUserId: input.linked ? "user" : null,
    relayUrl: input.linked ? "https://relay.example.test" : null,
    relayIssuer: null,
    managedTunnelActive: input.tunnel,
    publishAgentActivity: input.linked,
    linkRevoked: input.revoked ?? false,
  };
}

describe("cloudChangeReplacesLink", () => {
  it.each([
    {
      name: "linking a tunnel",
      state: { linked: false, tunnel: false },
      tunnel: true,
      publish: false,
      expected: true,
    },
    {
      name: "linking publish-only",
      state: { linked: false, tunnel: false },
      tunnel: false,
      publish: true,
      expected: true,
    },
    {
      name: "repairing a revoked link",
      state: { linked: true, tunnel: true, revoked: true },
      tunnel: true,
      publish: true,
      expected: true,
    },
    {
      name: "dropping the tunnel but keeping publish",
      state: { linked: true, tunnel: true },
      tunnel: false,
      publish: true,
      expected: true,
    },
    {
      name: "adding a tunnel to a publish-only link",
      state: { linked: true, tunnel: false },
      tunnel: true,
      publish: true,
      expected: true,
    },
    {
      name: "unlinking",
      state: { linked: true, tunnel: true },
      tunnel: false,
      publish: false,
      expected: false,
    },
    {
      name: "toggling publish on a tunnel link",
      state: { linked: true, tunnel: true },
      tunnel: true,
      publish: false,
      expected: false,
    },
  ])("$name → $expected", ({ state, tunnel, publish, expected }) => {
    expect(
      cloudChangeReplacesLink(linkState(state), undefined, { managedTunnel: tunnel, publish }),
    ).toBe(expected);
  });
});

describe("resolveCloudLinkOwnership", () => {
  const reachable = {
    status: "reachable" as const,
    checkedAt: "2026-01-01T00:00:00.000Z",
    readyConnections: 2,
    protocol: "quic",
  };
  const unreachable = {
    status: "unreachable" as const,
    checkedAt: "2026-01-01T00:00:00.000Z",
    cause: "connector_not_running" as const,
    reason: "Tunnel is stopped.",
    hint: null,
    fix: "Restart T3 Connect.",
  };

  it("distinguishes ownership mismatch, unknown owner, revoked, activity-only, checking, unreachable, and ready", () => {
    expect(
      resolveCloudLinkOwnership({
        linkData: {
          ...linkState({ linked: true, tunnel: true }),
          cloudUserId: "other-user",
          reachability: reachable,
        },
        signedInUserId: "user",
        relayProviderKind: "cloudflare_tunnel",
        error: null,
      }),
    ).toEqual({ kind: "other-account", linkedUserId: "other-user" });

    expect(
      resolveCloudLinkOwnership({
        linkData: {
          ...linkState({ linked: true, tunnel: true }),
          cloudUserId: null,
          reachability: reachable,
        },
        signedInUserId: "user",
        relayProviderKind: "cloudflare_tunnel",
        error: null,
      }),
    ).toEqual({ kind: "unknown-owner" });

    expect(
      resolveCloudLinkOwnership({
        linkData: linkState({ linked: true, tunnel: true, revoked: true }),
        signedInUserId: "user",
        relayProviderKind: "cloudflare_tunnel",
        error: null,
      }),
    ).toEqual({ kind: "revoked" });

    expect(
      resolveCloudLinkOwnership({
        linkData: linkState({ linked: true, tunnel: false }),
        signedInUserId: "user",
        relayProviderKind: "manual",
        error: null,
      }),
    ).toEqual({ kind: "activity-only" });

    expect(
      resolveCloudLinkOwnership({
        linkData: linkState({ linked: true, tunnel: true }),
        signedInUserId: "user",
        relayProviderKind: "cloudflare_tunnel",
        error: null,
      }),
    ).toEqual({ kind: "checking-reachability" });

    expect(
      resolveCloudLinkOwnership({
        linkData: { ...linkState({ linked: true, tunnel: true }), reachability: unreachable },
        signedInUserId: "user",
        relayProviderKind: "cloudflare_tunnel",
        error: null,
      }),
    ).toEqual({ kind: "unreachable", reachability: unreachable });

    expect(
      resolveCloudLinkOwnership({
        linkData: { ...linkState({ linked: true, tunnel: true }), reachability: reachable },
        signedInUserId: "user",
        relayProviderKind: "cloudflare_tunnel",
        error: null,
      }),
    ).toEqual({ kind: "ready", reachability: reachable });
  });
});
