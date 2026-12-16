import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";

import { resolveAcpRegistryBranding } from "./providerInstanceDisplay.ts";

const acpRegistry = ProviderDriverKind.make("acpRegistry");
const instanceId = ProviderInstanceId.make("custom-acp");
const snapshotIconUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/stale.svg";

function settingsWith(config: Record<string, unknown>) {
  return {
    providerInstances: { [instanceId]: { driver: acpRegistry, enabled: true, config } },
  };
}

describe("resolveAcpRegistryBranding", () => {
  it("drops the snapshot's registry icon for a local command", () => {
    expect(
      resolveAcpRegistryBranding(
        { instanceId, driver: acpRegistry, iconUrl: snapshotIconUrl },
        settingsWith({ source: "local", commandPath: "/usr/local/bin/custom-acp" }),
      ),
    ).toEqual({ acpRegistryAgentId: undefined, acpRegistryIconUrl: undefined });
  });

  it("prefers the configured registry agent and icon over the snapshot", () => {
    expect(
      resolveAcpRegistryBranding(
        { instanceId, driver: acpRegistry, iconUrl: snapshotIconUrl },
        settingsWith({
          source: "registry",
          agentId: " codex-acp ",
          registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/codex.svg",
        }),
      ),
    ).toEqual({
      acpRegistryAgentId: "codex-acp",
      acpRegistryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/codex.svg",
    });
  });
});
