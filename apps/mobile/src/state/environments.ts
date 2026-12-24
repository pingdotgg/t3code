import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import type { ComposerEnvironmentCandidate } from "@t3tools/client-runtime/composerThreadItems";
import { catalogEntryDisplayLabel } from "@t3tools/client-runtime/state/sandbox-logic";
import type { SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import { environmentCatalog } from "../connection/catalog";
import { sandboxNameScriptAtom } from "./preferences";
import { environmentPresentations } from "./presentation";

export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayLabel: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly pinned: boolean;
}

export function projectEnvironmentPresentation(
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
  const isReady = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);
  const sandboxNameScript = useAtomValue(sandboxNameScriptAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation, sandboxNameScript),
  );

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
    label: environment.label,
    machine: resolveEnvironmentMachineKind(environment.serverConfig),
  }));
}
