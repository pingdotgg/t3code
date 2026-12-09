import { StackActions, useNavigation } from "@react-navigation/native";
import { getCloneDirectoryName } from "@t3tools/client-runtime/operations/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadHandoffProjectChoice,
  type TurnItemId,
} from "@t3tools/contracts";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  options: {
    readonly projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice> | undefined;
    readonly turnItemId?: TurnItemId;
    readonly prepareClone?: ((open: () => void) => void) | undefined;
  },
) {
  const gt = useGT();
  const { projectChoices, turnItemId, prepareClone } = options;
  const navigation = useNavigation();
  const thread = useThreadShell(threadRef);
  const source = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
  );
  const projects = useProjects();
  const mayClone = useEnvironmentScope(targetId ?? null, AuthSourceControlWriteScope);
  const mayCreate = useEnvironmentScope(targetId ?? null, AuthOrchestrationOperateScope);
  const [picked, setPicked] = useState<{ environmentId: EnvironmentId; projectId: ProjectId }>();
  const synced = needsProject
    ? projects.filter((project) => project.environmentId === targetId)
    : [];
  const candidates =
    needsProject && projectChoices
      ? [
          ...projectChoices,
          ...synced.filter((project) => !projectChoices.some(({ id }) => id === project.id)),
        ]
      : synced;
  const key = source?.repositoryIdentity?.canonicalKey;
  const matches =
    key && !projectChoices
      ? synced.filter((project) => project.repositoryIdentity?.canonicalKey === key)
      : [];
  const project =
    candidates.find(
      (candidate) => picked?.environmentId === targetId && picked?.projectId === candidate.id,
    ) ?? (matches.length === 1 ? matches[0] : undefined);
  const remoteUrl = withoutRemoteUrlCredentials(
    source?.repositoryIdentity?.origin?.remoteUrl ??
      source?.repositoryIdentity?.locator.remoteUrl ??
      "",
  );
  const clone =
    needsProject && matches.length !== 1 && targetId && mayClone && mayCreate && remoteUrl
      ? () =>
          navigation.dispatch(
            StackActions.push("AddProjectDestination", {
              environmentId: targetId,
              remoteUrl,
              repositoryTitle: source?.title,
              repositoryName: getCloneDirectoryName(remoteUrl),
              handoff: { ...threadRef, turnItemId },
            }),
          )
      : undefined;

  return {
    projectId: project?.id,
    picker:
      candidates.length > 0 || clone ? (
        <SettingsSection title={gt`Choose a project`}>
          {candidates.map((candidate, index) => (
            <ListChoiceRow
              key={candidate.id}
              label={candidate.title}
              description={candidate.workspaceRoot}
              selected={project?.id === candidate.id}
              separated={index > 0}
              disabled={disabled}
              onPress={() => {
                if (targetId) setPicked({ environmentId: targetId, projectId: candidate.id });
              }}
            />
          ))}
          {clone ? (
            <View className={candidates.length > 0 ? "border-t border-border-subtle" : undefined}>
              <Button
                label={prepareClone ? gt`Link and set up clone…` : gt`Add project and move`}
                tone="text"
                disabled={disabled}
                onPress={() => {
                  if (prepareClone) prepareClone(clone);
                  else clone();
                }}
              />
            </View>
          ) : null}
        </SettingsSection>
      ) : null,
  };
}
