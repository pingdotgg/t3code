import { isMuseBridgeInstance } from "@t3tools/client-runtime/provider-clients";
import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderInstanceAcpRegistryIconUrl } from "./ProviderInstanceIcon";

describe("resolveProviderInstanceAcpRegistryIconUrl", () => {
  it("uses allowlisted catalog metadata and rejects untrusted overrides", () => {
    expect(
      resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: ProviderDriverKind.make("acpRegistry"),
        agentId: "kilo",
        iconUrl: "https://cdn.agentclientprotocol.com/registry/icons/kilo.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/icons/kilo.svg");
    expect(
      resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: ProviderDriverKind.make("acpRegistry"),
        agentId: "generic-agent",
        iconUrl: "https://example.com/not-official.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/v1/latest/generic-agent.svg");
  });
});

describe("isMuseBridgeInstance", () => {
  it("matches only the non-coding Muse agentBridge instance and not Muse Code", () => {
    expect(isMuseBridgeInstance("agentBridge", "Muse")).toBe(true);
    expect(isMuseBridgeInstance("agentBridge", " muse ")).toBe(true);
    expect(isMuseBridgeInstance("agentBridge", "Grok Bot")).toBe(false);
    expect(isMuseBridgeInstance("muse", "Muse")).toBe(false);
    expect(isMuseBridgeInstance("muse", "Muse Code")).toBe(false);
  });
});
