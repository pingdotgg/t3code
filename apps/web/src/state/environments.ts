import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { Discovery } from "@t3tools/client-runtime/relay";
import { catalogEntryDisplayLabel } from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { SandboxNameScript } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { environmentCatalog } from "../connection/catalog";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  environmentPresentations,
  environmentSummaries,
  useEnvironmentPresentation,
} from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { relayEnvironmentDiscovery } from "./relay";
import {
  providerUpdateCandidatesByEnvironmentAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
  uncheckedProvidersByEnvironmentAtom,
} from "./server";
import { usePreparedConnection } from "./session";

export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayLabel: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly pinned: boolean;
}

function projectEnvironmentPresentation(
  environmentId: EnvironmentId,
  presentation: BaseEnvironmentPresentation,
  sandboxNameScript: SandboxNameScript,
): EnvironmentPresentation {
  return {
    ...presentation,
    environmentId,
    label: presentation.entry.target.label,
    displayLabel: catalogEntryDisplayLabel(presentation.entry, sandboxNameScript),
    displayUrl: connectionCatalogDisplayUrl(presentation.entry),
    relayManaged: hasRelayRoute(presentation.entry),
    pinned: presentation.entry.pinned === true,
  };
}

export function useEnvironments() {
  const isReady = useEnvironmentCatalogReady();
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation, sandboxNameScript),
  );

  return {
    isReady,
    environments,
    presentationById,
  };
}

/** Provider statuses change on every push, so they live apart from the presentations. */
export function useEnvironmentProviders() {
  return useAtomValue(environmentPresentations.providersByEnvironmentAtom);
}

/** Provider statuses across environments, ignoring checkedAt-only refreshes. */
export function useEnvironmentProvidersIgnoringCheckedAt() {
  return useAtomValue(providersByEnvironmentIgnoringCheckedAtAtom);
}

/** One-click provider update targets per environment, ignoring checkedAt-only refreshes. */
export function useProviderUpdateCandidates() {
  return useAtomValue(providerUpdateCandidatesByEnvironmentAtom);
}

/** Providers T3 Code could update, by environment, whose latest version it could not look up. */
export function useUncheckedProviders() {
  return useAtomValue(uncheckedProvidersByEnvironmentAtom);
}

export function readEnvironmentProviders(environmentId: EnvironmentId) {
  return appAtomRegistry
    .get(environmentPresentations.providersByEnvironmentAtom)
    .get(environmentId);
}

export function usePrimaryEnvironmentId(): EnvironmentId | null {
  return useAtomValue(primaryEnvironmentIdAtom);
}

export function readPrimaryEnvironmentId(): EnvironmentId | null {
  return appAtomRegistry.get(primaryEnvironmentIdAtom);
}

/** The environment's state now, for handlers that should not re-render on every change. */
export function readEnvironment(environmentId: EnvironmentId): EnvironmentPresentation | null {
  const presentation = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(environmentId);
  return presentation
    ? projectEnvironmentPresentation(
        environmentId,
        presentation,
        getClientSettings().sandboxNameScript,
      )
    : null;
}

export function useEnvironment(
  environmentId: EnvironmentId | null,
): EnvironmentPresentation | null {
  const { presentation } = useEnvironmentPresentation(environmentId);
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  return environmentId === null || presentation === null
    ? null
    : projectEnvironmentPresentation(environmentId, presentation, sandboxNameScript);
}

const NO_ENVIRONMENT_CATALOG_ATOM = Atom.make<null>(null);
const NO_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<null>(null);
const NO_CONNECTION_PHASE_ATOM = Atom.make<undefined>(undefined);

/** Whether `environmentId` is in this client's catalog. Unrelated environment changes do not re-render. */
export function useEnvironmentSaved(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NO_ENVIRONMENT_CATALOG_ATOM : environmentCatalog.catalogValueAtom,
    (catalog) => environmentId !== null && catalog !== null && catalog.entries.has(environmentId),
  );
}

/** The environment's label, or null when this client has no such environment. Connection changes do not re-render. */
export function useEnvironmentLabel(environmentId: EnvironmentId | null): string | null {
  return useAtomValue(
    environmentId === null ? NO_ENVIRONMENT_CATALOG_ATOM : environmentCatalog.catalogValueAtom,
    (catalog) =>
      environmentId === null || catalog === null
        ? null
        : (catalog.entries.get(environmentId)?.target.label ?? null),
  );
}

/** Whether `environmentId` is connected. Unrelated config updates do not re-render. */
export function useEnvironmentConnected(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_CONNECTION_PHASE_ATOM
      : environmentPresentations.connectionPhaseAtom(environmentId),
    (phase) => phase === "connected",
  );
}

/** Whether `environmentId` is connected and its server config has loaded. Config updates do not re-render. */
export function useEnvironmentConnectedWithConfig(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
    (presentation) =>
      presentation?.connection.phase === "connected" && presentation.serverConfig !== null,
  );
}

/** The machine kind the environment reports, for its icon. Unrelated config updates do not re-render. */
export function useEnvironmentMachineKind(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null
      ? NO_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
    (presentation) => resolveEnvironmentMachineKind(presentation?.serverConfig ?? null),
  );
}

export function usePrimaryEnvironment(): EnvironmentPresentation | null {
  return useEnvironment(usePrimaryEnvironmentId());
}

export function useEnvironmentHttpBaseUrl(environmentId: EnvironmentId | null): string | null {
  const prepared = usePreparedConnection(environmentId);
  return Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
}

export function useRelayEnvironmentDiscovery(): Discovery.RelayEnvironmentDiscoveryState {
  return useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
}

/**
 * The account's T3 Connect machines for a view that keeps one in front of the user. A refresh
 * empties the list until it answers; the machines last seen stay meanwhile.
 */
export function useRetainedRelayEnvironments() {
  const discovery = useRelayEnvironmentDiscovery();
  const [seen, setSeen] = useState(discovery.environments);
  const emptied = discovery.refreshing && discovery.environments.size === 0;
  if (!emptied && seen !== discovery.environments) setSeen(discovery.environments);
  return emptied ? seen : discovery.environments;
}

export function useEnvironmentCatalogReady() {
  return useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
}

export function useEnvironmentIdentities() {
  return useAtomValue(environmentSummaries.identitiesAtom);
}

export function useEnvironmentDisplayLabels(): ReadonlyMap<EnvironmentId, string> {
  const identities = useEnvironmentIdentities();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  return new Map(
    identities.map(({ environmentId, label }) => {
      const entry = catalog.entries.get(environmentId);
      return [
        environmentId,
        entry ? catalogEntryDisplayLabel(entry, sandboxNameScript) : label,
      ] as const;
    }),
  );
}

export function usePullRequestsSupported() {
  return useAtomValue(environmentSummaries.pullRequestsSupportedAtom);
}

export function useIssuesSupported() {
  return useAtomValue(environmentSummaries.issuesSupportedAtom);
}

export function useEnvironmentMachines() {
  return useAtomValue(environmentSummaries.machineByIdAtom);
}

export function useEnvironmentMachine(environmentId: EnvironmentId | null) {
  return useAtomValue(environmentSummaries.machineByIdAtom, (machines) =>
    environmentId === null ? "server" : (machines.get(environmentId) ?? "server"),
  );
}

export function useConnectedEnvironmentIds() {
  return useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
}
