import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPresentation,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import { createMcpFailuresAtom } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { startupListSettingsAtom } from "./startup-shells";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const mcpFailuresByEnvironmentAtom = createMcpFailuresAtom(environmentPresentations);

export const { connectedEnvironmentIdsAtom, identitiesAtom: environmentIdentitiesAtom } =
  createEnvironmentSummaryAtoms({
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    presentationAtom: environmentPresentations.presentationAtom,
  });

export const threadListEnvironmentsAtom = createThreadListEnvironmentsAtom(
  environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom,
);

/**
 * The snooze presets of each machine whose config is known, or was stored by the last launch. Every
 * such machine settles and snoozes. Without the stored ones, each row gets its swipe and menu after
 * the first frame of a launch, which builds all of it again.
 */
export const threadListSnoozePresetsAtom = Atom.make(
  (get) =>
    new Map([
      ...Array.from(
        get(startupListSettingsAtom),
        ([id, settings]) => [id, settings.snoozePresets] as const,
      ),
      ...get(threadListEnvironmentsAtom).snoozePresetsByEnvironmentId,
    ]),
).pipe(
  // A config that says the same as the stored one must not render the rows again.
  Atom.withEquality(
    (left: ReadonlyMap<EnvironmentId, unknown>, right: ReadonlyMap<EnvironmentId, unknown>) =>
      JSON.stringify([...left]) === JSON.stringify([...right]),
  ),
  Atom.withLabel("thread-list-snooze-presets"),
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
