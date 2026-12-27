import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { describe, expect, it } from "vite-plus/test";

import { cloudChangeReplacesLink, t3ConnectMcpUrl } from "./t3ConnectState.ts";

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

it("keeps the cloud's own port in this machine's MCP URL", () => {
  const mcpUrl = (relayUrl: string) =>
    t3ConnectMcpUrl({
      thisMachine: true,
      tunnelHostname: "abc.tunnel.example.test",
      relayUrl,
      relayEndpoint: undefined,
    });
  expect(mcpUrl("https://cloud.example.test:8443")).toBe(
    "https://abc.tunnel.example.test:8443/mcp",
  );
  expect(mcpUrl("https://cloud.example.test")).toBe("https://abc.tunnel.example.test/mcp");
});
