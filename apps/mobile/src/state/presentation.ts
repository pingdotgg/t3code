import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPresentation,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId, ServerConfig, UsageLimitSourceSnapshots } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const { connectedEnvironmentIdsAtom, identitiesAtom: environmentIdentitiesAtom } =
  createEnvironmentSummaryAtoms({
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    presentationAtom: environmentPresentations.presentationAtom,
  });

export const threadListEnvironmentsAtom = createThreadListEnvironmentsAtom(
  environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom,
);

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("mobile-environment-presentation:empty"),
);

const EMPTY_USAGE_LIMIT_SOURCES_ATOM = Atom.make<UsageLimitSourceSnapshots>([]).pipe(
  Atom.withLabel("mobile-usage-limit-sources:empty"),
);

/** The config with the hubs other connected environments read for its instances. */
export function useUsageLimitConfig(serverConfig: ServerConfig | null) {
  const usageLimitSources = useAtomValue(
    serverConfig === null
      ? EMPTY_USAGE_LIMIT_SOURCES_ATOM
      : environmentPresentations.usageLimitSourcesAtom(serverConfig.environment.environmentId),
  );
  // The atom only appends hubs, so an equal length means nothing was added.
  return serverConfig === null ||
    usageLimitSources.length === (serverConfig.usageLimitSources?.length ?? 0)
    ? serverConfig
    : { ...serverConfig, usageLimitSources };
}

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return {
    isReady: catalog.isReady,
    presentation,
  };
}

const EMPTY_ENVIRONMENT_CONNECTION_ATOM = Atom.make<EnvironmentConnectionPresentation | null>(
  null,
).pipe(Atom.withLabel("mobile-environment-connection:empty"));

export function useEnvironmentConnection(environmentId: EnvironmentId | null) {
  const isReady = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  const connection = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_CONNECTION_ATOM
      : environmentPresentations.connectionAtom(environmentId),
  );
  return { isReady, connection };
}
