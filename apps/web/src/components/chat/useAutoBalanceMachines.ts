import { useAtomValue } from "@effect/atom-react";
import {
  environmentsOfferingModels,
  type MachineModels,
} from "@t3tools/client-runtime/load-balancing";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";

import {
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { mergeEnvironmentSettings, useClientSettings } from "../../hooks/useSettings";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import { type ProviderInstanceEntry, providerInstanceEntriesFor } from "../../providerInstances";
import type { EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import {
  useWorkspaceSnapshotScans,
  type WorkspaceScanTarget,
} from "./useProviderWorkspaceSnapshotRefresh";

export interface AutoBalanceMachine extends MachineModels<ProviderInstanceEntry, AppModelOption> {
  readonly workspaceRoot: string | null;
  /** With the models the project's own provider config adds on this machine. */
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
}

export const NO_AUTO_BALANCE_MACHINES: ReadonlyArray<AutoBalanceMachine> = [];

/** Builds the list on first read: routing reads one instance, and only an open picker reads all. */
function instanceModels(settings: UnifiedSettings, entry: ProviderInstanceEntry) {
  let options: ReadonlyArray<AppModelOption> | undefined;
  return {
    entry,
    get options() {
      return (options ??= getAppModelOptionsForInstance(settings, entry));
    },
  };
}

/** The machines automatic routing may use, each with the models it offers in this project. */
export function useAutoBalanceMachines(input: {
  readonly enabled: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly weights: Readonly<Record<string, number>>;
}): ReadonlyArray<AutoBalanceMachine> {
  const {
    enabled,
    logicalProjectEnvironments,
    projects,
    environmentById,
    providersByEnvironment,
    weights,
  } = input;
  const clientSettings = useClientSettings((settings) => (enabled ? settings : null));
  if (clientSettings === null) return NO_AUTO_BALANCE_MACHINES;
  return logicalProjectEnvironments
    .filter(
      ({ environmentId }) =>
        environmentById.get(environmentId)?.connection.phase === "connected" &&
        (weights[environmentId] ?? 50) > 0,
    )
    .toSorted((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
    })
    .map(({ environmentId, projectId }) => {
      const workspaceRoot =
        projects.find(
          (project) => project.environmentId === environmentId && project.id === projectId,
        )?.workspaceRoot ?? null;
      const providers = resolveProvidersForCwd(
        providersByEnvironment.get(environmentId) ?? [],
        workspaceRoot,
      );
      const settings = mergeEnvironmentSettings(
        environmentById.get(environmentId)?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
        clientSettings,
      );
      return {
        environmentId,
        workspaceRoot,
        providers,
        settings,
        instances: providerInstanceEntriesFor(providers, settings, projectId)
          .filter(
            (entry) =>
              entry.enabled &&
              entry.installed &&
              entry.status !== "error" &&
              entry.snapshot.auth.status !== "unauthenticated" &&
              entry.isAvailable,
          )
          .map((entry) => instanceModels(settings, entry)),
      };
    });
}

/**
 * The project folders to scan for models that only a project's own provider config lists, for
 * these instances or, with null, for every instance.
 */
export function workspaceScanTargets(
  machines: ReadonlyArray<AutoBalanceMachine>,
  instanceIds: ReadonlyArray<ProviderInstanceEntry["instanceId"]> | null,
): WorkspaceScanTarget[] {
  return machines.flatMap(({ environmentId, workspaceRoot, instances }) =>
    workspaceRoot === null
      ? []
      : instances.flatMap(({ entry: { instanceId, driverKind } }) =>
          getProviderClient(driverKind)?.projectModels &&
          (instanceIds === null || instanceIds.includes(instanceId))
            ? [{ environmentId, instanceId, cwd: workspaceRoot }]
            : [],
        ),
  );
}

const NO_SCAN_TARGETS: ReadonlyArray<WorkspaceScanTarget> = [];

/** The machines that offer what the draft selected, and whether one may still turn out to. */
export function useDraftModelMachines(input: {
  readonly machines: ReadonlyArray<AutoBalanceMachine>;
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  /** Whether the draft can still move, so machines are worth scanning. */
  readonly movable: boolean;
}): { readonly environmentIds: ReadonlyArray<EnvironmentId>; readonly searching: boolean } {
  const { machines, draftId, draftThread, movable } = input;
  // The draft's own pick: the composer shows another model while this machine lacks it.
  const draftSelection = useComposerDraftStore((store) => {
    const draft = draftId ? store.getComposerDraft(draftId) : null;
    return (draft?.activeProvider && draft.modelSelectionByProvider[draft.activeProvider]) || null;
  });
  const fanoutSelections = useAtomValue(
    draftFanoutSelectionsAtom(
      draftThread
        ? scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId))
        : "",
    ),
  );
  const selections = fanoutSelections ?? (draftSelection ? [draftSelection] : []);
  const environmentIds = environmentsOfferingModels(
    machines,
    selections,
    draftThread?.environmentId ?? null,
  );
  const searching = useWorkspaceSnapshotScans(
    movable && environmentIds.length === 0
      ? workspaceScanTargets(
          machines,
          selections.map(({ instanceId }) => instanceId),
        )
      : NO_SCAN_TARGETS,
  );
  return { environmentIds, searching };
}
