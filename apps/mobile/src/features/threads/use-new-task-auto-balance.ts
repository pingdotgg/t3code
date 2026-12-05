import { useAtomValue } from "@effect/atom-react";
import {
  canLoadBalanceProvider,
  createHostResourcesAtom,
  selectLoadBalancedEnvironment,
} from "@t3tools/client-runtime/load-balancing";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";
import { useEffect } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { isModelSelectionUnavailable } from "../../lib/modelOptions";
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

const hostResourcesAtom = createHostResourcesAtom(serverEnvironment.hostResources);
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
            const access =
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
const SAME_FOLDER = {
  sidebarProjectGroupingMode: "repository_path",
  sidebarProjectGroupingOverrides: {},
} as const;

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

  // The selected project's copy on each machine of its logical project.
  const scope = selectedProject
    ? input.projectScopes.find((candidate) =>
        candidate.projects.some(
          (project) =>
            project.environmentId === selectedProject.environmentId &&
            project.id === selectedProject.id,
        ),
      )
    : undefined;
  // Only the same folder: a repository group also holds its sub-folder projects.
  const selectedFolder = selectedProject
    ? deriveLogicalProjectKeyFromSettings(selectedProject, SAME_FOLDER)
    : null;
  const balancedProjects = new Map<EnvironmentId, EnvironmentProject>();
  if (selectedProject) balancedProjects.set(selectedProject.environmentId, selectedProject);
  for (const project of scope?.projects ?? []) {
    if (
      !balancedProjects.has(project.environmentId) &&
      isPickableProjectMember(project) &&
      deriveLogicalProjectKeyFromSettings(project, SAME_FOLDER) === selectedFolder
    ) {
      balancedProjects.set(project.environmentId, project);
    }
  }

  const canAutoBalance =
    input.allowed &&
    selectedProject !== null &&
    isPickableProjectMember(selectedProject) &&
    enabled &&
    balancedProjects.size > 1 &&
    // The pull request checkout is made for the machine that opened it.
    draft.workspaceSelection?.pullRequestReference === undefined;
  const automatic = canAutoBalance && flow.environmentSelection === "auto";
  const needsBalancing =
    automatic && flow.loadBalancedEnvironmentId === null && !hasMachineChoice(draft);
  const candidates = needsBalancing
    ? [...balancedProjects.values()]
        .filter((project) => {
          const config = serverConfigs.get(project.environmentId);
          return (
            (weights[project.environmentId] ?? 50) > 0 &&
            connectedEnvironments.some(
              (environment) =>
                environment.environmentId === project.environmentId &&
                environment.connectionState === "connected",
            ) &&
            (operateAccess.get(project.environmentId) ?? "denied") !== "denied" &&
            threadContextsOutsideEnvironment({
              text: draft.text,
              records: draft.context?.records ?? [],
              environmentId: project.environmentId,
              // Only the current machine's links are loaded.
              linkedEnvironments:
                project.environmentId === selectedProject?.environmentId
                  ? input.linkedEnvironments
                  : NO_LINKED_ENVIRONMENTS,
            }).length === 0 &&
            canLoadBalanceProvider({
              providers: config?.providers,
              settings: config?.settings,
              projectId: project.id,
              instanceId: input.selectedModel?.instanceId ?? null,
              driver: input.selectedProviderDriver,
            }) &&
            // The model itself must run there too (Antigravity lists models per machine).
            !isModelSelectionUnavailable(config, input.selectedModel, project.id)
          );
        })
        .map((project) => project.environmentId)
    : [];
  const selection = selectLoadBalancedEnvironment(
    useAtomValue(hostResourcesAtom(candidates.join("\n"))),
    weights,
  );
  // A pasted context lands after its files copy and may reference a thread on this machine.
  const contextImports = useAtomValue(composerContextImportsAtom);
  const importingContext = draftKey !== null && contextImports[draftKey] === true;

  const accessPending = candidates.some(
    (environmentId) => operateAccess.get(environmentId) === "pending",
  );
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the draft once the asynchronous host resource checks pick a machine
  useEffect(() => {
    if (!target || draftKey === null) return;
    // A send, machine pick, or import begun in this commit has not rendered yet.
    const live = readFlow();
    if (
      live.submitting ||
      live.environmentSelection !== "auto" ||
      live.loadBalancedEnvironmentId !== null ||
      live.draftKey !== draftKey ||
      // The target was chosen for the project on screen at render.
      live.projectKey !== projectKey ||
      live.environmentId !== flowEnvironmentId ||
      appAtomRegistry.get(composerContextImportsAtom)[draftKey] === true ||
      hasMachineChoice(getComposerDraftSnapshot(draftKey))
    ) {
      return;
    }
    // Moving drops the workspace choice; its mode holds nothing machine-specific here, so it moves.
    const { workspaceSelection } = getComposerDraftSnapshot(draftKey);
    const movedDraftKey = carryDraftContentTo(target);
    if (workspaceSelection) updateComposerDraftSettings(movedDraftKey, { workspaceSelection });
    updateFlow({
      draftKey: movedDraftKey,
      environmentId: target.environmentId,
      projectKey: scopedProjectKey(target.environmentId, target.id),
      loadBalancedEnvironmentId: target.environmentId,
    });
  }, [target, draftKey, projectKey, flowEnvironmentId, readFlow, updateFlow, carryDraftContentTo]);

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
