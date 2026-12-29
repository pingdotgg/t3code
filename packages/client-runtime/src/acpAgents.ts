import {
  ACP_REGISTRY_MAX_AGENTS,
  ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH,
  type AcpRegistrySearchAgent,
  type AcpRegistrySearchInput,
  type AcpRegistrySearchResult,
  resolveOfficialAcpRegistryIconUrl,
} from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, type Msg } from "gt-i18n";

import { errorDisplayMessage } from "./errors/translatable.ts";
import { providerClients } from "./providerClients.ts";
import { readProviderConfigText } from "./providerInstanceSettings.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";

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

interface AcpAgentSearch {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<AcpRegistrySearchAgent> | null;
  readonly pending: boolean;
  readonly cause: Cause.Cause<unknown> | null;
}

/** Searches the registry on several environments, each of which knows what runs on it. */
export function createAcpAgentSearchAtom(
  search: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: AcpRegistrySearchInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<AcpRegistrySearchResult, unknown>>,
) {
  return Atom.family((key: string) => {
    const [ids, query] = JSON.parse(key) as [EnvironmentId[], string];
    return Atom.make((get) =>
      ids.map((environmentId): AcpAgentSearch => {
        const result = get(search({ environmentId, input: acpRegistrySearchInput(query) }));
        return {
          environmentId,
          agents: AsyncResult.getOrElse(result, () => null)?.agents ?? null,
          pending: result.waiting,
          cause: result._tag === "Failure" ? result.cause : null,
        };
      }),
    ).pipe(Atom.withLabel(`acp-agent-search:${key}`));
  });
}

export const acpAgentSearchKey = (
  environments: ReadonlyArray<Pick<ProvidersEnvironment, "environmentId">>,
  query: string,
): string => JSON.stringify([environments.map(({ environmentId }) => environmentId), query.trim()]);

export interface AcpAgentChoice {
  readonly agent: AcpRegistrySearchAgent;
  /** Where it is already added, or can't run. */
  readonly note: Msg | string | null;
  /** Every chosen environment has it. */
  readonly added: boolean;
}

/** How many agents one page lists before it asks for a narrower search. */
const MAX_CHOICES = 60;

/** One list of what the chosen environments found, each agent once. */
export function acpAgentChoices(
  searches: ReadonlyArray<AcpAgentSearch>,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M,
) {
  const labels = (ids: ReadonlyArray<EnvironmentId>) =>
    environments
      .filter(({ environmentId }) => ids.includes(environmentId))
      .map(({ label }) => label)
      .join(", ");
  const answered = searches.filter(({ agents }) => agents !== null);
  const found = new Map<string, AcpRegistrySearchAgent>();
  for (const { agents } of answered) {
    for (const agent of agents ?? []) {
      if (!isFirstClassAcpAgent(agent) && !found.has(agent.id)) found.set(agent.id, agent);
    }
  }
  const all = [...found.values()];
  const choices = all.slice(0, MAX_CHOICES).map((agent): AcpAgentChoice => {
    const having = environments.filter(({ config }) =>
      isConfiguredAcpRegistryAgent(config?.settings.providerInstances ?? {}, agent.id),
    );
    const without = answered.filter(({ agents }) => !agents?.some(({ id }) => id === agent.id));
    const added = having.length > 0 && having.length === environments.length;
    return {
      agent,
      added,
      note: added
        ? null
        : having.length > 0
          ? msg`Already added on ${{ environments: labels(having.map(({ environmentId }) => environmentId)) }}`
          : without.length > 0
            ? msg`Not available on ${{ environments: labels(without.map(({ environmentId }) => environmentId)) }}`
            : null,
    };
  });
  const failed = searches.find(({ cause }) => cause !== null);
  return {
    choices,
    more: all.length > choices.length,
    pending: answered.length < searches.length && searches.some(({ pending }) => pending),
    problem:
      failed === undefined || failed.cause === null
        ? null
        : Cause.hasInterruptsOnly(failed.cause)
          ? resolve(msg("The connection dropped before this finished."))
          : (errorDisplayMessage(Cause.squash(failed.cause), resolve) ??
            resolve(msg("The environment request failed."))),
  };
}
