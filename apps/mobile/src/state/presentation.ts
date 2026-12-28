import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPresentation,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  reuseProvidersIgnoringCheckedAt,
  stripPresentationHostPressure,
  type PresentationServerConfig,
} from "@t3tools/client-runtime/state/presentation";
import { createMcpFailuresAtom } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";

function sameMapEntries<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) return false;
  const leftIter = left.entries();
  const rightIter = right.entries();
  for (let index = 0; index < left.size; index += 1) {
    const leftEntry = leftIter.next().value!;
    const rightEntry = rightIter.next().value!;
    if (leftEntry[0] !== rightEntry[0] || leftEntry[1] !== rightEntry[1]) return false;
  }
  return true;
}

const presentationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    stripPresentationHostPressure(
      get(serverEnvironment.configValueAtom(environmentId)),
      Option.getOrNull(get.self<PresentationServerConfig | null>()),
    ),
  ).pipe(Atom.withLabel(`mobile-environment-presentation-config:${environmentId}`)),
);

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: presentationConfigAtom,
});

const environmentProvidersIgnoringCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ServerProvider> | null => {
    const providers = get(serverEnvironment.providersValueAtom(environmentId));
    if (providers === null) return null;
    return reuseProvidersIgnoringCheckedAt(
      Option.getOrNull(get.self<ReadonlyArray<ServerProvider> | null>()),
      providers,
    );
  }).pipe(Atom.withLabel(`mobile-environment-providers-ignoring-checked-at:${environmentId}`)),
);

const providersByEnvironmentIgnoringCheckedAtAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const providers = get(environmentProvidersIgnoringCheckedAtAtom(environmentId));
    if (providers !== null) next.set(environmentId, providers);
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(),
  );
  return previous !== null && sameMapEntries(previous, next) ? previous : next;
}).pipe(Atom.withLabel("mobile-environment-providers-ignoring-checked-at"));

export const presentationsWithProvidersIgnoringCheckedAtAtom =
  environmentPresentations.presentationsWithProvidersIgnoringCheckedAtAtom;

export const mcpFailuresByEnvironmentAtom = createMcpFailuresAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersByEnvironmentAtom: providersByEnvironmentIgnoringCheckedAtAtom,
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
