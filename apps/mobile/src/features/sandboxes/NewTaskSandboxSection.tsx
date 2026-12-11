import {
  rankSandboxesForProject,
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { SandboxEnsureInput } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useEnvironmentServerConfig } from "../../state/entities";
import {
  findLiveSandboxWorkspace,
  openSandbox,
  type PreparedSandboxWorkspace,
} from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import { useNewTaskFlow } from "../threads/new-task-flow-provider";
import { SandboxOperationCard } from "./SandboxOperationCard";
import { sandboxSourceLabel, sandboxStatusLabel } from "./sandbox-presentation";
import { useSandboxActions, useSandboxConnections } from "./useSandboxActions";
import { useSandboxHost, useSandboxPreferences } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

/**
 * Sandboxes as places to run a new thread, under the machines in the draft's environment
 * picker. Picking one wakes and connects it, then moves the draft into its workspace.
 */
export function NewTaskSandboxSection(props: { readonly onPicked: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const flow = useNewTaskFlow();
  const preferred = useSandboxHost();
  const { sandboxEnvironments, defaultProfileOverride } = useSandboxPreferences();
  // The draft's own machine hosts when it can. With a control plane set, this device asks it
  // directly, and the machine only names the project.
  const direct = isControlPlaneSandboxHost(preferred.host?.environmentId);
  const draftMachine = preferred.candidates.find(
    (candidate) =>
      candidate.environmentId === flow.selectedEnvironmentId &&
      !(candidate.environmentId in sandboxEnvironments),
  );
  const host = direct ? preferred.host : (draftMachine ?? preferred.host);
  const hostId = host?.environmentId ?? null;
  const sourceProject = draftMachine ? flow.selectedProject : null;
  const localProjectCwd =
    !direct && sourceProject?.workspaceRoot ? sourceProject.workspaceRoot : undefined;
  const status = useSandboxStatus(hostId, localProjectCwd ? { projectCwd: localProjectCwd } : {});
  const hostConfig = useEnvironmentServerConfig(
    draftMachine?.environmentId ?? (direct ? null : hostId),
  );
  const actions = useSandboxActions(hostId);
  const connectionOf = useSandboxConnections();

  if (hostId === null || !status.data?.available) return null;
  const { sandboxes, profiles, defaultProfile } = status.data;
  const repo =
    sourceProject?.repositoryIdentity?.origin?.remoteUrl ??
    sourceProject?.repositoryIdentity?.locator.remoteUrl ??
    null;
  const projectDefaultProfile =
    hostConfig && sourceProject
      ? resolveProjectSettings(
          hostConfig.settings,
          sourceProject.id,
        ).settings.sandboxProfile?.trim() || null
      : null;
  const effectiveDefaultProfile = resolveEffectiveDefaultProfile(profiles, defaultProfile, [
    projectDefaultProfile,
    defaultProfileOverride,
  ]);
  const profile = resolveEffectiveProfile(profiles, effectiveDefaultProfile);
  const isProjectDefault = profile !== null && projectDefaultProfile === profile;
  const ranked = rankSandboxesForProject({
    sandboxes,
    projectRepoUrl: repo,
    preferredOwner: status.data.currentOwner,
  });
  const disabled = !actions.canOperate || actions.busy || flow.switchingToEnvironmentId !== null;

  const pick = async (rpcInput: SandboxEnsureInput, live: PreparedSandboxWorkspace | null) => {
    void Haptics.selectionAsync();
    const workspace = live ?? (await openSandbox({ hostEnvironmentId: hostId, rpcInput }));
    if (workspace === null) return;
    flow.setProject(workspace.project);
    props.onPicked();
  };

  return (
    <View className="gap-3 pt-6">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {gt`Sandboxes`}
      </Text>
      <SandboxOperationCard />
      <View
        className={
          Platform.OS === "android"
            ? "overflow-hidden rounded-[28px] bg-grouped-card"
            : "overflow-hidden rounded-2xl bg-grouped-card"
        }
      >
        <SelectionRow
          isFirst
          isLast={ranked.length === 0}
          icon="plus"
          title={gt`New sandbox`}
          subtitle={
            profile === null
              ? gt`No sandbox profile is configured`
              : repo
                ? isProjectDefault
                  ? gt`Clones this project on ${{ profile }} (project default)`
                  : gt`Clones this project on ${{ profile }}`
                : isProjectDefault
                  ? gt`An empty sandbox on ${{ profile }} (project default)`
                  : gt`An empty sandbox on ${{ profile }}`
          }
          selected={false}
          disabled={disabled || profile === null}
          onPress={() =>
            void pick(
              {
                mode: "new",
                ...(profile ? { profile } : {}),
                ...(repo ? { repo } : {}),
                ...(localProjectCwd ? { projectCwd: localProjectCwd } : {}),
              },
              null,
            )
          }
        />
        {ranked.map((sandbox, index) => {
          const connection = connectionOf(sandbox);
          return (
            <SelectionRow
              key={sandbox.name}
              isLast={index === ranked.length - 1}
              icon="cube"
              title={sandbox.name}
              subtitle={[sandboxStatusLabel(sandbox, m), sandboxSourceLabel(sandbox)].join(" · ")}
              selected={
                connection.environmentId !== null &&
                connection.environmentId === flow.selectedEnvironmentId
              }
              disabled={disabled}
              onPress={() =>
                void pick(
                  {
                    mode: "existing",
                    name: sandbox.name,
                    profile: sandbox.profile,
                    ...(localProjectCwd ? { projectCwd: localProjectCwd } : {}),
                  },
                  findLiveSandboxWorkspace(sandbox),
                )
              }
            />
          );
        })}
      </View>
    </View>
  );
}
