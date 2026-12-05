import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId, WorkflowCounts, WorkflowRunsSnapshot } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations, environmentUnreachableAtom } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { formatEnvironmentQueryError } from "../../state/query";
import {
  serverEnvironment,
  workflowCountsAtom,
  workflowEnvironmentIdsAtom,
} from "../../state/server";
import { expectsPrimaryEnvironment } from "../../state/shell";
import { environmentStarting } from "./workflowsStartup.logic";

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

/** What waits on a person and what is under way, summed over those environments. */
export function useWorkflowCounts(): WorkflowCounts {
  return useAtomValue(workflowCountsAtom);
}

export interface WorkflowSnapshotSource {
  readonly environmentId: EnvironmentId;
  /** Null until its first list arrives, or while it cannot be read. */
  readonly snapshot: WorkflowRunsSnapshot | null;
  readonly error: string | null;
}

/** Live run lists per environment, in the order given. */
export function useWorkflowSnapshots(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<WorkflowSnapshotSource> {
  const live = useAtomValue(serverEnvironment.workflowsLiveAcross(JSON.stringify(environmentIds)));
  return live.map(({ environmentId, result }) => ({
    environmentId,
    snapshot: Option.getOrNull(AsyncResult.value(result)),
    error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause) : null,
  }));
}

/**
 * Whether the app is still starting up for `asked`, or with none asked for any environment that
 * could have workflows: until then the page cannot say one is away or has workflows off.
 */
export function useWorkflowsStarting(asked: EnvironmentId | null): boolean {
  return useAtomValue(workflowsStartingAtom(asked));
}

/** True on `/workflows` while enabled or still starting, so turned-off servers keep the threads sidebar. */
export function useWorkflowsMode(): boolean {
  const onWorkflows = useLocation({ select: (location) => location.pathname === "/workflows" });
  const enabled = useWorkflowEnvironmentIds().length > 0;
  const starting = useWorkflowsStarting(null);
  return onWorkflows && (enabled || starting);
}

export function readWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(workflowEnvironmentIdsAtom);
}
