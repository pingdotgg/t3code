import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/capabilities";

export const acpRegistryCapabilities = (copilot: boolean) =>
  (copilot
    ? {
        ...AcpProviderCapabilitiesV2,
        turns: { ...AcpProviderCapabilitiesV2.turns, supportsSteeringByInterruptRestart: false },
      }
    : AcpProviderCapabilitiesV2) satisfies OrchestrationV2ProviderCapabilities;
