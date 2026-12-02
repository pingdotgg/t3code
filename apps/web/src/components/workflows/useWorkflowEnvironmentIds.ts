import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  environmentPresentations,
  environmentSummaries,
  environmentUnreachableAtom,
} from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { expectsPrimaryEnvironment } from "../../state/shell";

const workflowEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((id) => configs.get(id)?.settings.workflowsEnabled === true);
});

const settingUpAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    if (get(environmentUnreachableAtom(environmentId))) return false;
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (presentation === null) return true;
    const { phase } = presentation.connection;
    return phase === "connecting" || (phase === "connected" && presentation.serverConfig === null);
  }),
);

const workflowsPendingAtom = Atom.family((asked: EnvironmentId | null) =>
  Atom.make((get) => {
    if (asked !== null) return get(settingUpAtom(asked));
    const catalog = get(environmentCatalog.catalogValueAtom);
    const primary = get(primaryEnvironmentIdAtom);
    if (!catalog.isReady || (primary === null && expectsPrimaryEnvironment())) return true;
    if (primary !== null && get(settingUpAtom(primary))) return true;
    return (
      get(workflowEnvironmentIdsAtom).length === 0 &&
      Array.from(enabledEnvironmentIds(catalog)).some((id) => get(settingUpAtom(id)))
    );
  }),
);

/** The connected environments whose server has workflows turned on in Labs. */
export function useWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(workflowEnvironmentIdsAtom);
}

export function useWorkflowsPending(asked: EnvironmentId | null): boolean {
  return useAtomValue(workflowsPendingAtom(asked));
}

export function readWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(workflowEnvironmentIdsAtom);
}
