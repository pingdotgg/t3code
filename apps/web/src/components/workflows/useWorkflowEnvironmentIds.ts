import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  environmentPresentations,
  environmentSummaries,
  environmentUnreachableAtom,
} from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { expectsPrimaryEnvironment } from "../../state/shell";
import { environmentStarting } from "./workflowsStartup.logic";

const workflowEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  const next = connectedIds.filter((id) => configs.get(id)?.settings.workflowsEnabled === true);
  // Any settings push recomputes this; keep the array so readers skip unrelated changes.
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every((id, index) => id === previous[index])
    ? previous
    : next;
});

const environmentStartingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    return environmentStarting({
      phase: presentation?.connection.phase ?? null,
      unreachable: get(environmentUnreachableAtom(environmentId)),
      hasServerConfig: presentation?.serverConfig != null,
      // Counted from when this page first reads it, which is as long as an open editor has been up.
      connectedBefore: get(environmentCatalog.sessionGenerationAtom(environmentId)) > 0,
    });
  }),
);

const workflowsStartingAtom = Atom.family((asked: EnvironmentId | null) =>
  Atom.make((get) => {
    if (asked !== null) return get(environmentStartingAtom(asked));
    if (get(workflowEnvironmentIdsAtom).length > 0) return false;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return true;
    if (expectsPrimaryEnvironment() && get(primaryEnvironmentIdAtom) === null) return true;
    return Array.from(enabledEnvironmentIds(catalog)).some((id) =>
      get(environmentStartingAtom(id)),
    );
  }),
);

/** The connected environments whose server has workflows turned on in Labs. */
export function useWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(workflowEnvironmentIdsAtom);
}

/**
 * Whether the app is still starting up for `asked`, or with none asked for any environment that
 * could have workflows: until then the page cannot say one is away or has workflows off.
 */
export function useWorkflowsStarting(asked: EnvironmentId | null): boolean {
  return useAtomValue(workflowsStartingAtom(asked));
}

export function readWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(workflowEnvironmentIdsAtom);
}
