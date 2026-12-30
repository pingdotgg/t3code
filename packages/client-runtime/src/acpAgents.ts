import {
  ACP_REGISTRY_MAX_AGENTS,
  ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH,
  type AcpRegistrySearchAgent,
  type AcpRegistrySearchInput,
  resolveOfficialAcpRegistryIconUrl,
} from "@t3tools/contracts/acpRegistry";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import { type Msg } from "gt-i18n";
import { providerClients } from "./providerClients.ts";
import { readProviderConfigText } from "./providerInstanceSettings.ts";

const ACP_REGISTRY_DRIVER = "acpRegistry";

const FIRST_CLASS_AGENT_IDS: ReadonlySet<string> = new Set(
  providerClients.definitions.flatMap((definition) => definition.acpRegistryAgentIds ?? []),
);

/** Whether T3 Code runs this registry agent as a provider of its own, so the search leaves it out. */
export const isFirstClassAcpAgent = ({ id }: Pick<AcpRegistrySearchAgent, "id">): boolean =>
  FIRST_CLASS_AGENT_IDS.has(id);

export const isConfiguredAcpRegistryAgent = (
  instances: Readonly<Record<string, Pick<ProviderInstanceConfig, "config"> & { driver: string }>>,
  agentId: string,
): boolean =>
  Object.values(instances).some(
    ({ driver, config }) =>
      driver === ACP_REGISTRY_DRIVER &&
      readProviderConfigText(config, "source") !== "local" &&
      readProviderConfigText(config, "agentId") === agentId,
  );

export function acpRegistryAgentConfig(
  agent: Pick<AcpRegistrySearchAgent, "id" | "icon">,
): Record<string, unknown> {
  const registryIconUrl = resolveOfficialAcpRegistryIconUrl(agent.icon);
  return {
    agentId: agent.id,
    distribution: "auto",
    ...(registryIconUrl ? { registryIconUrl } : {}),
  };
}

export const acpRegistrySearchInput = (query: string): AcpRegistrySearchInput => {
  const text = query.trim().slice(0, ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH);
  return text === "" ? { query: "", limit: ACP_REGISTRY_MAX_AGENTS } : { query: text };
};

/** The agent an instance runs from the registry, which its environment downloads first. */
export function acpAgentToPrepare({ driver, config }: ProviderInstanceConfig): string | null {
  return driver === ACP_REGISTRY_DRIVER &&
    readProviderConfigText(config, "source") !== "local" &&
    readProviderConfigText(config, "commandPath") === null
    ? readProviderConfigText(config, "agentId")
    : null;
}

export interface AcpAgentChoice {
  readonly agent: AcpRegistrySearchAgent;
  /** Where it is already added, or can't run. */
  readonly note: Msg | string | null;
  /** Every chosen environment has it. */
  readonly added: boolean;
}
