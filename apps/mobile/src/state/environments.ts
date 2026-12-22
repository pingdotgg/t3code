import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  environmentDisplayLabel,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import type { ComposerEnvironmentCandidate } from "@t3tools/client-runtime/composerThreadItems";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "./presentation";

export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly pinned: boolean;
}

export function projectEnvironmentPresentation(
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
  const isReady = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);

  const m = useMessages();
  const replaced = useAtomValue(environmentPresentations.replacedEnvironmentsAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) => {
    const environment = projectEnvironmentPresentation(environmentId, presentation);
    return replaced.has(environmentId)
      ? { ...environment, label: environmentDisplayLabel(environment.label, true, m) }
      : environment;
  });

  return {
    isReady,
    environments,
    presentationById,
  };
}

/** The user's machines as `@` mention candidates, drawn with their machine kind. */
export function useMentionableEnvironments(): ReadonlyArray<ComposerEnvironmentCandidate> {
  const { environments } = useEnvironments();
  return environments.map((environment) => ({
    environmentId: environment.environmentId,
    // The message keeps this name.
    label: environment.entry.target.label,
    machine: resolveEnvironmentMachineKind(environment.serverConfig),
  }));
}
