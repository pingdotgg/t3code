import {
  rankSandboxesForProject,
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
  sandboxProfileMemoryKey,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { SandboxEnsureInput, SandboxEntry } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Haptics from "expo-haptics";

import { useEnvironmentServerConfig } from "../../state/entities";
import {
  findLiveSandboxWorkspace,
  openSandbox,
  rememberSandboxProfile,
  type PreparedSandboxWorkspace,
} from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import { useNewTaskFlow } from "../threads/new-task-flow-provider";
import { useSandboxActions } from "./useSandboxActions";
import { useSandboxHost, useSandboxPreferences } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

/**
 * Sandboxes a new-thread draft can move into, and the profile to offer first: the project's
 * default, else this device's last used for the project, else its default, else the control
 * plane's. Picking one wakes or creates it and moves the draft into its workspace.
 */
export function useNewTaskSandbox(options: { readonly skipInsideSandbox?: boolean } = {}) {
  const flow = useNewTaskFlow();
  const preferred = useSandboxHost();
  const { sandboxEnvironments, defaultProfileOverride, sandboxProfileByProject } =
    useSandboxPreferences();
  // The draft's own machine hosts when it can. With a control plane set, this device asks it
  // directly, and the machine only names the project.
  const direct = isControlPlaneSandboxHost(preferred.host?.environmentId);
  const draftInSandbox =
    flow.selectedEnvironmentId !== null && flow.selectedEnvironmentId in sandboxEnvironments;
  const draftMachine = preferred.candidates.find(
    (candidate) =>
      candidate.environmentId === flow.selectedEnvironmentId &&
      !(candidate.environmentId in sandboxEnvironments),
  );
  const host = direct ? preferred.host : (draftMachine ?? preferred.host);
  const hostId = host?.environmentId ?? null;
  const sourceProject = draftMachine && !flow.isScratchDraft ? flow.selectedProject : null;
  const localProjectCwd =
    !direct && sourceProject?.workspaceRoot ? sourceProject.workspaceRoot : undefined;
  // The workspace chip offers nothing from inside a sandbox, so it need not ask the host.
  const skip = options.skipInsideSandbox === true && draftInSandbox;
  const status = useSandboxStatus(
    skip ? null : hostId,
    localProjectCwd ? { projectCwd: localProjectCwd } : {},
  );
  const hostConfig = useEnvironmentServerConfig(
    draftMachine?.environmentId ?? (direct ? null : hostId),
  );
  const actions = useSandboxActions(hostId);

  const data = !skip && hostId !== null && status.data?.available ? status.data : null;
  const repo =
    sourceProject?.repositoryIdentity?.origin?.remoteUrl ??
    sourceProject?.repositoryIdentity?.locator.remoteUrl ??
    null;
  const projectKey = sandboxProfileMemoryKey({ repo, fallback: sourceProject?.id });
  const lastUsedProfile = projectKey ? sandboxProfileByProject[projectKey] : undefined;
  const projectDefaultProfile =
    hostConfig && sourceProject
      ? resolveProjectSettings(
          hostConfig.settings,
          sourceProject.id,
        ).settings.sandboxProfile?.trim() || null
      : null;
  const profiles = data?.profiles ?? [];
  const profile = data
    ? resolveEffectiveProfile(
        profiles,
        resolveEffectiveDefaultProfile(profiles, data.defaultProfile, [
          projectDefaultProfile,
          lastUsedProfile,
          defaultProfileOverride,
        ]),
      )
    : null;
  const sandboxes = data
    ? rankSandboxesForProject({
        sandboxes: data.sandboxes,
        projectRepoUrl: repo,
        preferredOwner: data.currentOwner,
      })
    : [];
  const busy = actions.busy || flow.switchingToEnvironmentId !== null;
  const canCreate = data !== null && actions.canOperate && profiles.length > 0;

  /** Why a profile is offered, for its label. */
  const profileReason = (name: string): "project" | "last-used" | "default" | null =>
    name === projectDefaultProfile
      ? "project"
      : name === lastUsedProfile
        ? "last-used"
        : name === profile ||
            profiles.find((candidate) => candidate.name === name)?.isDefault === true
          ? "default"
          : null;

  const open = async (
    rpcInput: SandboxEnsureInput,
    live: PreparedSandboxWorkspace | null,
  ): Promise<boolean> => {
    if (hostId === null) return false;
    void Haptics.selectionAsync();
    const workspace = live ?? (await openSandbox({ hostEnvironmentId: hostId, rpcInput }));
    if (workspace === null) return false;
    flow.setProject(workspace.project);
    return true;
  };

  const createSandbox = async (input: SandboxEnsureInput): Promise<boolean> => {
    if (!canCreate || busy || draftInSandbox || !input.profile) return false;
    const opened = await open(
      { ...input, ...(localProjectCwd ? { projectCwd: localProjectCwd } : {}) },
      null,
    );
    if (opened && projectKey) void rememberSandboxProfile(projectKey, input.profile);
    return opened;
  };

  const openExisting = (sandbox: SandboxEntry): Promise<boolean> =>
    open(
      {
        mode: "existing",
        name: sandbox.name,
        profile: sandbox.profile,
        ...(localProjectCwd ? { projectCwd: localProjectCwd } : {}),
      },
      findLiveSandboxWorkspace(sandbox),
    );

  return {
    available: data !== null,
    hostId,
    draftInSandbox,
    repo,
    profiles,
    /** The profile offered first. */
    profile,
    profileReason,
    sandboxes,
    canOperate: actions.canOperate,
    canCreate,
    busy,
    isPending: status.isPending,
    error: status.error ?? status.data?.error,
    createSandbox,
    openExisting,
  };
}
