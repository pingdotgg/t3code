import { useAtomValue } from "@effect/atom-react";
import { handoffTargetProjects } from "@t3tools/client-runtime/handoff-request";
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
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

function ProjectChoiceRow(props: {
  readonly label: string;
  readonly description: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={15}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.label}
        </Text>
        <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="label">
          {props.description}
        </Text>
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.primaryText} /> : null}
    </Pressable>
  );
}

/**
 * Resolves the destination project for a thread handoff, offering a picker when several projects
 * exist on the target or a clone action when the source repo is not yet on the target.
 */
export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
  turnItemId?: TurnItemId,
  leaveDirtyTrackedRepositoriesBehind?: boolean,
) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const source = useAtomValue(projectAtomOrNone(threadRef.environmentId, thread?.projectId));
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const mayClone = useEnvironmentScope(targetId ?? null, AuthSourceControlWriteScope);
  const mayCreate = useEnvironmentScope(targetId ?? null, AuthOrchestrationOperateScope);
  const [picked, setPicked] = useState<{ environmentId: EnvironmentId; projectId: ProjectId }>();
  const synced = needsProject ? handoffTargetProjects(projects, targetId) : [];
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
            navigation.push("AddProjectDestination", {
              environmentId: targetId,
              remoteUrl,
              repositoryTitle: source?.title ?? getCloneDirectoryName(remoteUrl),
              repositoryName: getCloneDirectoryName(remoteUrl),
              subdirectory: source
                ? projectSubdirectory(source.repositoryIdentity?.rootPath, source.workspaceRoot)
                : "",
              handoff: {
                environmentId: threadRef.environmentId,
                threadId: threadRef.threadId,
                ...(turnItemId === undefined ? {} : { turnItemId }),
                ...(leaveDirtyTrackedRepositoriesBehind === true
                  ? { leaveDirtyTrackedRepositoriesBehind: true }
                  : {}),
              },
            })
        : undefined,
    picker:
      needsProject && candidates.length > 0 ? (
        <GroupedSection title={m(msg("Choose a project"))}>
          {candidates.map((candidate) => (
            <ProjectChoiceRow
              key={candidate.id}
              label={candidate.title}
              description={candidate.workspaceRoot}
              selected={project?.id === candidate.id}
              disabled={disabled}
              onPress={() => {
                if (targetId) setPicked({ environmentId: targetId, projectId: candidate.id });
              }}
            />
          ))}
        </GroupedSection>
      ) : null,
  };
}
