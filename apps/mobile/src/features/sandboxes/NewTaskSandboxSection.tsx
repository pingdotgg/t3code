import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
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
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useEnvironmentServerConfig } from "../../state/entities";
import {
  findLiveSandboxWorkspace,
  openSandbox,
  sandboxEnvironment,
  type PreparedSandboxWorkspace,
} from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNewTaskFlow } from "../threads/new-task-flow-provider";
import { SandboxOperationCard } from "./SandboxOperationCard";
import {
  projectSandboxImageInput,
  sandboxSourceLabel,
  sandboxStatusLabel,
} from "./sandbox-presentation";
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
  // The draft's own machine knows the project's sandbox settings, so it hosts when it can. With
  // a control plane set, this device asks it directly, and the machine only names the project.
  const direct = isControlPlaneSandboxHost(preferred.host?.environmentId);
  const draftMachine = preferred.candidates.find(
    (candidate) =>
      candidate.environmentId === flow.selectedEnvironmentId &&
      !(candidate.environmentId in sandboxEnvironments),
  );
  const host = direct ? preferred.host : (draftMachine ?? preferred.host);
  const hostId = host?.environmentId ?? null;
  const sourceProject = draftMachine ? flow.selectedProject : null;
  const projectCwd = sourceProject?.workspaceRoot;
  const status = useSandboxStatus(hostId, projectCwd ? { projectCwd } : {});
  const hostConfig = useEnvironmentServerConfig(direct ? null : hostId);
  const actions = useSandboxActions(hostId);
  const connectionOf = useSandboxConnections();
  const trustRepo = useAtomCommand(sandboxEnvironment.trustRepo, {
    label: "sandbox trust repo",
    reportFailure: false,
  });
  // Only a host's own sbxctl trusts a repository's config; a control plane has none to trust.
  const canTrust = useAtomValue(
    sandboxEnvironment.trustRepo.permissionAtom(direct ? null : hostId),
  );

  if (hostId === null || !status.data?.available) return null;
  const { sandboxes, profiles, defaultProfile, untrustedRepoConfig } = status.data;
  const repo =
    sourceProject?.repositoryIdentity?.origin?.remoteUrl ??
    sourceProject?.repositoryIdentity?.locator.remoteUrl ??
    null;
  const effectiveDefaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    defaultProfile,
    defaultProfileOverride,
  );
  const profile = resolveEffectiveProfile(profiles, effectiveDefaultProfile);
  const ranked = rankSandboxesForProject({ sandboxes, projectRepoUrl: repo });
  const disabled = !actions.canOperate || actions.busy || flow.switchingToEnvironmentId !== null;

  const pick = async (rpcInput: SandboxEnsureInput, live: PreparedSandboxWorkspace | null) => {
    void Haptics.selectionAsync();
    const workspace = live ?? (await openSandbox({ hostEnvironmentId: hostId, rpcInput }));
    if (workspace === null) return;
    flow.setProject(workspace.project);
    props.onPicked();
  };

  const trust = async () => {
    if (!projectCwd) return;
    const result = await trustRepo({ environmentId: hostId, input: { projectCwd } });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt`Could not trust the sandbox config`,
          String(squashAtomCommandFailure(result)),
        );
      }
    } else if (!result.value.ok) {
      Dialog.alert(gt`Could not trust the sandbox config`, result.value.message);
    }
  };

  return (
    <View className="gap-3 pt-6">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {gt`Sandboxes`}
      </Text>
      <SandboxOperationCard />
      {untrustedRepoConfig ? (
        <View className="gap-3 rounded-2xl bg-grouped-card p-4">
          <Text className="text-sm text-foreground">
            {untrustedRepoConfig.changed
              ? gt`This repository's sandbox config, ${{ file: untrustedRepoConfig.file }}, changed since you trusted it. New sandboxes wait until you trust it again.`
              : gt`This repository has a sandbox config, ${{ file: untrustedRepoConfig.file }}, that you have not trusted. New sandboxes wait until you do.`}
          </Text>
          <Button
            label={gt`Trust this config`}
            size="compact"
            disabled={!canTrust}
            onPress={() => void trust()}
          />
        </View>
      ) : null}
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
                ? gt`Clones this project on ${{ profile }}`
                : gt`An empty sandbox on ${{ profile }}`
          }
          selected={false}
          disabled={disabled || profile === null || untrustedRepoConfig !== null}
          onPress={() =>
            void pick(
              {
                mode: "new",
                ...(profile ? { profile } : {}),
                ...(repo ? { repo } : {}),
                ...(projectCwd ? { projectCwd } : {}),
                ...projectSandboxImageInput(
                  hostConfig && sourceProject
                    ? resolveProjectSettings(hostConfig.settings, sourceProject.id).settings
                    : null,
                ),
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
                    ...(projectCwd ? { projectCwd } : {}),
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
