import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentConnectionPhase,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { Discovery } from "@t3tools/client-runtime/relay";
import { resolveEnvironmentMachineKind, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../connection/catalog";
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
} from "./server";
import { usePreparedConnection } from "./session";

export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly pinned: boolean;
}

function projectEnvironmentPresentation(
  environmentId: EnvironmentId,
  presentation: BaseEnvironmentPresentation,
): EnvironmentPresentation {
  return {
    ...presentation,
    environmentId,
    label: presentation.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(presentation.entry),
    relayManaged: hasRelayRoute(presentation.entry),
    pinned: presentation.entry.pinned === true,
  };
}

export function useEnvironments() {
  const isReady = useEnvironmentCatalogReady();
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation),
  );

  return {
    isReady,
    environments,
    presentationById,
  };
}

export interface EnvironmentScopeCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
}

const environmentScopeCandidatesAtom = Atom.make((get) => {
  const next: EnvironmentScopeCandidate[] = [];
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
    if (phase !== undefined) {
      next.push({ environmentId, label: entry.target.label, connection: { phase } });
    }
  }
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentScopeCandidate>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every(
      (candidate, index) =>
        candidate.environmentId === previous[index]?.environmentId &&
        candidate.label === previous[index]?.label &&
        candidate.connection.phase === previous[index]?.connection.phase,
    )
    ? previous
    : next;
}).pipe(Atom.withLabel("web-environment-scope-candidates"));

/** Every environment in catalog order, with what choosing among them reads. Config updates do not re-render. */
export function useEnvironmentScopeCandidates(): ReadonlyArray<EnvironmentScopeCandidate> {
  return useAtomValue(environmentScopeCandidatesAtom);
}

/** The listed environments, in the listed order. A change to any other environment does not re-render. */
export function useSelectedEnvironments(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentPresentation> {
  const selected = useAtomValue(environmentPresentations.selectedPresentationsAtom(environmentIds));
  return [...selected].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation),
  );
}

/** An environment as the command palette reads it: its identity, connection, and a few config values. */
export function projectCommandPaletteEnvironment(environment: EnvironmentPresentation) {
  const config = environment.serverConfig;
  return {
    environmentId: environment.environmentId,
    label: environment.label,
    displayUrl: environment.displayUrl,
    pinned: environment.pinned,
    entry: environment.entry,
    connection: environment.connection,
    machine: resolveEnvironmentMachineKind(config),
    hasConfig: config !== null,
    platformOs: config?.environment.platform.os,
    supportsIssues: config?.environment.capabilities.issues === true,
    supportsTriage: config?.environment.capabilities.triage === true,
    supportsThreadFind: config?.threadFind === true,
    newProjectsRoot: config?.newProjectsRoot ?? null,
    addProjectBaseDirectory: config?.settings.addProjectBaseDirectory,
    ghqCloneLayout: config?.settings.ghqCloneLayout === true,
    offeredSourceControlProviders: config?.settings.offeredSourceControlProviders,
  };
}

export type CommandPaletteEnvironment = ReturnType<typeof projectCommandPaletteEnvironment>;

const commandPaletteEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (presentation === null) return null;
    const next = projectCommandPaletteEnvironment(
      projectEnvironmentPresentation(environmentId, presentation),
    );
    const previous = Option.getOrNull(get.self<CommandPaletteEnvironment | null>());
    const keys = Object.keys(next) as ReadonlyArray<keyof CommandPaletteEnvironment>;
    return previous !== null && keys.every((key) => shallow(previous[key], next[key]))
      ? previous
      : next;
  }),
);

const commandPaletteEnvironmentsAtom = Atom.make((get) => {
  const next = get(environmentSummaries.environmentIdsAtom).flatMap((environmentId) => {
    const environment = get(commandPaletteEnvironmentAtom(environmentId));
    return environment === null ? [] : [environment];
  });
  const previous = Option.getOrNull(get.self<ReadonlyArray<CommandPaletteEnvironment>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every((environment, index) => environment === previous[index])
    ? previous
    : next;
}).pipe(Atom.withLabel("web-command-palette-environments"));

/** Every environment, pinned first, as the command palette reads it. Other config updates do not re-render. */
export function useCommandPaletteEnvironments(): ReadonlyArray<CommandPaletteEnvironment> {
  return useAtomValue(commandPaletteEnvironmentsAtom);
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
  return presentation ? projectEnvironmentPresentation(environmentId, presentation) : null;
}

export function useEnvironment(
  environmentId: EnvironmentId | null,
): EnvironmentPresentation | null {
  const { presentation } = useEnvironmentPresentation(environmentId);
  return environmentId === null || presentation === null
    ? null
    : projectEnvironmentPresentation(environmentId, presentation);
}

const NO_ENVIRONMENT_CATALOG_ATOM = Atom.make<null>(null);
const NO_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<null>(null);
const NO_CONNECTION_PHASE_ATOM = Atom.make<undefined>(undefined);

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
