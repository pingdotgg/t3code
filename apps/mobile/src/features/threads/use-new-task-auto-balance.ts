import { useAtomValue } from "@effect/atom-react";
import {
  canLoadBalanceProvider,
  createHostResourcesAtom,
  selectLoadBalancedEnvironment,
} from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";
import { useEffect } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { isModelSelectionUnavailable, serverConfigForCwd } from "../../lib/modelOptions";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useServerConfigs } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  composerContextImportsAtom,
  type ComposerDraftWorkspaceSelection,
  getComposerDraftSnapshot,
  updateComposerDraftSettings,
  type useComposerDraft,
} from "../../state/use-composer-drafts";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import type { HomeProjectScope } from "../home/homeThreadList";
import type { NewTaskFlowState } from "./new-task-flow-state";
import {
  balancedProjectCopies,
  balancingCandidates,
  type OperateAccess,
} from "./use-new-task-auto-balance.logic";

const hostResourcesAtom = createHostResourcesAtom(serverEnvironment);
/**
 * Whether this session may start threads on each machine, keyed by newline-joined ids. A session
 * that has not answered yet is "pending": the pick waits for it.
 */
const operateAccessAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make(
    (get) =>
      new Map(
        (environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])).map(
          (environmentId) => {
            const session = get(environmentSession.sessionStateAtom(environmentId));
            const access: OperateAccess =
              session._tag === "Initial"
                ? "pending"
                : sessionHasScope(session, AuthOrchestrationOperateScope)
                  ? "granted"
                  : "denied";
            return [environmentId, access] as const;
          },
        ),
      ),
  ),
);
const NO_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();
const NO_WEIGHTS: Readonly<Record<string, number>> = {};

export type AutoBalanceStatus = "checking" | "unavailable" | "balanced";

/** A picked branch, checkout, repository set, or attachment belongs to the machine on screen. */
function hasMachineChoice(draft: {
  readonly attachments: ReadonlyArray<unknown>;
  readonly workspaceSelection?: ComposerDraftWorkspaceSelection | undefined;
}) {
  return (
    draft.attachments.length > 0 ||
    draft.workspaceSelection?.repositories !== undefined ||
    draft.workspaceSelection?.branch != null ||
    draft.workspaceSelection?.worktreePath != null
  );
}

/**
 * Moves a new draft once to the machine with the most free resources among its
 * project's machines, like web's Auto balance, until the user picks a machine.
 */
export function useNewTaskAutoBalance(input: {
  /** False for drafts the route tied to a machine: saved drafts, shares, and branch links. */
  readonly allowed: boolean;
  readonly flow: NewTaskFlowState;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly selectedProject: EnvironmentProject | null;
  readonly draftKey: string | null;
  readonly draft: ReturnType<typeof useComposerDraft>;
  /** The links of the machine the draft is on. */
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly selectedModel: ModelSelection | null;
  readonly selectedProviderDriver: string | null;
  readonly readFlow: () => NewTaskFlowState;
  readonly updateFlow: (patch: Partial<NewTaskFlowState>) => void;
  readonly carryDraftContentTo: (project: EnvironmentProject) => string;
}) {
  const { flow, selectedProject, draftKey, draft } = input;
  const serverConfigs = useServerConfigs();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const operateAccess = useAtomValue(
    operateAccessAtom(
      connectedEnvironments.map((environment) => environment.environmentId).join("\n"),
    ),
  );
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled =
    AsyncResult.isSuccess(preferences) && preferences.value.loadBalancingEnabled === true;
  const weights =
    (AsyncResult.isSuccess(preferences) ? preferences.value.loadBalancingWeights : undefined) ??
    NO_WEIGHTS;

  const balancedProjects = balancedProjectCopies(selectedProject, input.projectScopes);

  const canAutoBalance =
    input.allowed &&
    enabled &&
    balancedProjects.size > 1 &&
    // The pull request checkout is made for the machine that opened it.
    draft.workspaceSelection?.pullRequestReference === undefined;
  const automatic = canAutoBalance && flow.environmentSelection === "auto";
  const needsBalancing =
    automatic && flow.loadBalancedEnvironmentId === null && !hasMachineChoice(draft);
  const { environmentIds: candidates, accessPending } = needsBalancing
    ? balancingCandidates({
        copies: balancedProjects,
        weights,
        connected: new Set(
          connectedEnvironments
            .filter((environment) => environment.connectionState === "connected")
            .map((environment) => environment.environmentId),
        ),
        access: operateAccess,
        runs: (project) => {
          // Providers and models resolve for the project's folder, as the new-task flow does.
          const config = serverConfigForCwd(
            serverConfigs.get(project.environmentId),
            project.workspaceRoot || null,
          );
          // Only the current machine's links are loaded.
          const linkedEnvironments =
            project.environmentId === selectedProject?.environmentId
              ? input.linkedEnvironments
              : NO_LINKED_ENVIRONMENTS;
          const references = threadContextsOutsideEnvironment({
            text: draft.text,
            records: draft.context?.records ?? [],
            environmentId: project.environmentId,
            linkedEnvironments,
          });
          if (references.length > 0) return false;
          const providerRuns = canLoadBalanceProvider({
            providers: config?.providers,
            settings: config?.settings,
            projectId: project.id,
            instanceId: input.selectedModel?.instanceId ?? null,
            driver: input.selectedProviderDriver,
          });
          if (!providerRuns) return false;
          // The model itself must run there too (Antigravity lists models per machine).
          return !isModelSelectionUnavailable(config, input.selectedModel, project.id);
        },
      })
    : { environmentIds: [], accessPending: false };
  const selection = selectLoadBalancedEnvironment(
    useAtomValue(hostResourcesAtom(candidates.join("\n"))),
    weights,
  );
  // A pasted context lands after its files copy and may reference a thread on this machine.
  const contextImports = useAtomValue(composerContextImportsAtom);
  const importingContext = draftKey !== null && contextImports[draftKey] === true;

  const target =
    needsBalancing &&
    !selection.pending &&
    !accessPending &&
    !importingContext &&
    selection.environmentId
      ? balancedProjects.get(selection.environmentId)
      : undefined;
  const { readFlow, updateFlow, carryDraftContentTo } = input;
  const { projectKey, environmentId: flowEnvironmentId } = flow;
  const { selectedModel } = input;
  const renderedModelSelection = draft.modelSelection;
  const currentEnvironmentId = selectedProject?.environmentId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the draft once the asynchronous host resource checks pick a machine
  useEffect(() => {
    if (!target || draftKey === null) return;
    // A send, machine pick, or import begun in this commit has not rendered yet.
    const live = readFlow();
    const snapshot = getComposerDraftSnapshot(draftKey);
    if (
      live.submitting ||
      live.environmentSelection !== "auto" ||
      live.loadBalancedEnvironmentId !== null ||
      live.draftKey !== draftKey ||
      // The target was chosen for the project on screen at render.
      live.projectKey !== projectKey ||
      live.environmentId !== flowEnvironmentId ||
      appAtomRegistry.get(composerContextImportsAtom)[draftKey] === true ||
      hasMachineChoice(snapshot) ||
      // A pasted thread reference can land after render; it must still resolve on the target.
      (target.environmentId !== currentEnvironmentId &&
        threadContextsOutsideEnvironment({
          text: snapshot.text,
          records: snapshot.context?.records ?? [],
          environmentId: target.environmentId,
          linkedEnvironments: NO_LINKED_ENVIRONMENTS,
        }).length > 0)
    ) {
      return;
    }
    const { workspaceSelection, modelSelection } = snapshot;
    // A model picked since render was not checked against the target; the next render will be.
    if (modelSelection !== renderedModelSelection) {
      if (modelSelection === undefined || renderedModelSelection === undefined) return;
      if (!modelSelectionsEqual(modelSelection, renderedModelSelection)) return;
    }
    const movedDraftKey = carryDraftContentTo(target);
    // Moving drops the workspace choice; its mode holds nothing machine-specific here, so it moves.
    if (workspaceSelection) updateComposerDraftSettings(movedDraftKey, { workspaceSelection });
    // The default model the target was checked against goes along, not the target's own default.
    if (selectedModel !== null) {
      updateComposerDraftSettings(movedDraftKey, { modelSelection: selectedModel });
    }
    updateFlow({
      draftKey: movedDraftKey,
      environmentId: target.environmentId,
      projectKey: scopedProjectKey(target.environmentId, target.id),
      loadBalancedEnvironmentId: target.environmentId,
    });
  }, [
    target,
    draftKey,
    projectKey,
    flowEnvironmentId,
    currentEnvironmentId,
    selectedModel,
    renderedModelSelection,
    readFlow,
    updateFlow,
    carryDraftContentTo,
  ]);

  const status: AutoBalanceStatus | null = !automatic
    ? null
    : flow.loadBalancedEnvironmentId !== null
      ? "balanced"
      : hasMachineChoice(draft)
        ? null
        : selection.pending || accessPending || importingContext || selection.environmentId !== null
          ? "checking"
          : "unavailable";

  const selectAutoBalance = () => {
    if (draft.attachments.length > 0) {
      Dialog.alert(
        m(msg("Keep attachments on this machine")),
        m(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      );
      return false;
    }
    for (const environmentId of balancedProjects.keys()) {
      appAtomRegistry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
    const workspaceSelection = draftKey ? draft.workspaceSelection : undefined;
    if (draftKey && workspaceSelection) {
      // The branch, path and repositories only mean something on the machine they were picked on.
      const { repositories: _repositories, ...rest } = workspaceSelection;
      updateComposerDraftSettings(draftKey, {
        workspaceSelection: {
          ...rest,
          branch: null,
          worktreePath: null,
          ...(workspaceSelection.mode === "local" ? { followsCurrentCheckout: true } : {}),
        },
      });
    }
    updateFlow({ environmentSelection: "auto", loadBalancedEnvironmentId: null });
    return true;
  };

  return { canAutoBalance, autoBalanceStatus: status, selectAutoBalance };
}
