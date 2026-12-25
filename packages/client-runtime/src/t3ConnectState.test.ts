import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { describe, expect, it } from "vite-plus/test";

import { cloudChangeReplacesLink } from "./t3ConnectState.ts";

function linkState(input: {
  readonly linked: boolean;
  readonly tunnel: boolean;
  readonly revoked?: boolean;
  readonly direct?: boolean;
}): EnvironmentCloudLinkStateResult {
  return {
    linked: input.linked,
    cloudUserId: input.linked ? "user" : null,
    relayUrl: input.linked ? "https://relay.example.test" : null,
    relayIssuer: null,
    managedTunnelActive: input.tunnel,
    ...(input.direct === undefined ? {} : { directAccess: input.direct }),
    publishAgentActivity: input.linked,
    linkRevoked: input.revoked ?? false,
  };
}

describe("cloudChangeReplacesLink", () => {
  it.each([
    {
      name: "linking a tunnel",
      state: { linked: false, tunnel: false },
      connect: true,
      publish: false,
      expected: true,
    },
    {
      name: "repairing a revoked link",
      state: { linked: true, tunnel: true, revoked: true },
      connect: true,
      publish: true,
      expected: true,
    },
    {
      name: "dropping the tunnel but keeping publish",
      state: { linked: true, tunnel: true },
      connect: false,
      publish: true,
      expected: true,
    },
    {
      name: "unlinking",
      state: { linked: true, tunnel: true },
      connect: false,
      publish: false,
      expected: false,
    },
    {
      name: "toggling publish on a tunnel link",
      state: { linked: true, tunnel: true },
      connect: true,
      publish: false,
      expected: false,
    },
    {
      name: "toggling publish on a machine without a tunnel",
      state: { linked: true, tunnel: false, direct: true },
      connect: true,
      publish: false,
      expected: false,
    },
  ])("$name → $expected", ({ state, connect, publish, expected }) => {
    expect(cloudChangeReplacesLink(linkState(state), undefined, { connect, publish })).toBe(
      expected,
    );
  });
});
