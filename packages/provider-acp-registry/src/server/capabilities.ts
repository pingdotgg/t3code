import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/capabilities";

import type { AcpRegistrySettings } from "../settings.ts";

// Local installs launch the `copilot` binary directly with no registry id.
export const isCopilotAcpSettings = (settings: AcpRegistrySettings): boolean =>
  settings.source === "local"
    ? /^copilot(\.exe|\.cmd)?$/i.test(settings.commandPath.split(/[\\/]/).pop() ?? "")
    : settings.agentId === "github-copilot-cli";

// Cancelling a Copilot prompt also kills the background agents it started.
export const acpRegistryCapabilities = (copilot: boolean) =>
  (copilot
    ? {
        ...AcpProviderCapabilitiesV2,
        turns: { ...AcpProviderCapabilitiesV2.turns, supportsSteeringByInterruptRestart: false },
      }
    : AcpProviderCapabilitiesV2) satisfies OrchestrationV2ProviderCapabilities;
