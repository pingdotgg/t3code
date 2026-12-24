import { mSource as m, msg, useMessages } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t2code/client-runtime/connection";
import type { ComposerEnvironmentCandidate } from "@t2code/client-runtime/composerThreadItems";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t2code/contracts/server";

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
  resolve: MessageResolver = m,
): EnvironmentPresentation {
  const displayUrl = connectionCatalogDisplayUrl(presentation.entry);
  return {
    ...presentation,
    environmentId,
    label:
      presentation.serverConfig?.environment.label ??
      (presentation.entry.target._tag === "RelayConnectionTarget"
        ? presentation.entry.target.label
        : (displayUrl ?? resolve(msg("Environment")))),
    displayUrl,
    relayManaged: hasRelayRoute(presentation.entry),
    pinned: presentation.entry.pinned === true,
  };
}

export function useEnvironments() {
  const resolve = useMessages();
  const isReady = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation, resolve),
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
