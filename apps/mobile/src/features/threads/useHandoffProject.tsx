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
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadHandoffProjectChoice } from "@t3tools/contracts/rpc";
import { repositoryCloneUrls } from "@t3tools/shared/cloneUrl";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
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
  const identity = source?.repositoryIdentity;
  const matches = identity && !projectChoices ? projectsWithRepository(synced, identity) : [];
  const project =
    candidates.find(
      (candidate) => picked?.environmentId === targetId && picked?.projectId === candidate.id,
    ) ?? (matches.length === 1 ? matches[0] : undefined);
  const cloneUrls = repositoryCloneUrls(source?.repositoryIdentity);
  const remoteUrl = cloneUrls.resolvedRemoteUrl ?? cloneUrls.remoteUrl;

  return {
    projectId: project?.id,
    clone:
      needsProject && project === undefined && targetId && mayClone && mayCreate && remoteUrl
        ? () =>
            navigation.dispatch(
              StackActions.push("AddProjectDestination", {
                environmentId: targetId,
                remoteUrl,
                ...(cloneUrls.resolvedRemoteUrl
                  ? { configuredRemoteUrl: cloneUrls.remoteUrl }
                  : {}),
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
