import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/capabilities";

import type { AcpRegistrySettings } from "../settings.ts";

// What a disabled instance reports, kept free of the adapter and ACP runtime so the server can
// build it without loading them.

type AgentSettings = Pick<AcpRegistrySettings, "source" | "agentId" | "commandPath">;

// Local installs launch the `copilot` binary directly with no registry id.
export const isCopilotAcpRegistryAgent = (settings: AgentSettings): boolean =>
  settings.source === "local"
    ? /^copilot(\.exe|\.cmd)?$/i.test(settings.commandPath.split(/[\\/]/).pop() ?? "")
    : settings.agentId === "github-copilot-cli";

export const acpRegistryCapabilities = (
  settings: AgentSettings,
): OrchestrationV2ProviderCapabilities =>
  // Cancelling a Copilot prompt also kills the background agents it started.
  isCopilotAcpRegistryAgent(settings)
    ? {
        ...AcpProviderCapabilitiesV2,
        turns: { ...AcpProviderCapabilitiesV2.turns, supportsSteeringByInterruptRestart: false },
      }
    : AcpProviderCapabilitiesV2;
