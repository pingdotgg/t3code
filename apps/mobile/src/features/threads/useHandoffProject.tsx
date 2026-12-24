import { StackActions, useNavigation } from "@react-navigation/native";
import {
  getCloneDirectoryName,
  projectSubdirectory,
} from "@t3tools/client-runtime/operations/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadHandoffProjectChoice } from "@t3tools/contracts/rpc";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
  turnItemId?: TurnItemId,
) {
  const gt = useGT();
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
  const key = source?.repositoryIdentity
    ? repositoryGroupingKeyOf(source.repositoryIdentity)
    : undefined;
  const matches =
    key && !projectChoices
      ? synced.filter(
          (project) =>
            project.repositoryIdentity &&
            repositoryGroupingKeyOf(project.repositoryIdentity) === key,
        )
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

  return {
    projectId: project?.id,
    clone:
      needsProject && project === undefined && targetId && mayClone && mayCreate && remoteUrl
        ? () =>
            navigation.dispatch(
              StackActions.push("AddProjectDestination", {
                environmentId: targetId,
                remoteUrl,
                repositoryTitle: source?.title,
                repositoryName: getCloneDirectoryName(remoteUrl),
                subdirectory: source
                  ? projectSubdirectory(source.repositoryIdentity?.rootPath, source.workspaceRoot)
                  : "",
                handoff: { ...threadRef, turnItemId },
              }),
            )
        : undefined,
    picker:
      needsProject && candidates.length > 0 ? (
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
        </SettingsSection>
      ) : null,
  };
}
