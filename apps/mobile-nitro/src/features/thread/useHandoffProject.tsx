import { useAtomValue } from "@effect/atom-react";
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
import { Button } from "../../ui/Button.tsx";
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
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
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
      {props.selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
    </Pressable>
  );
}

/**
 * Resolves the destination project and offers cloning alongside the available projects.
 */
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
  const m = useMessages();
  const { projectChoices, turnItemId, prepareClone } = options;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const source = useAtomValue(projectAtomOrNone(threadRef.environmentId, thread?.projectId));
  const projects = useAtomValue(environmentProjects.projectsAtom);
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
          navigation.push("AddProjectDestination", {
            environmentId: targetId,
            remoteUrl,
            repositoryTitle: source?.title ?? getCloneDirectoryName(remoteUrl),
            repositoryName: getCloneDirectoryName(remoteUrl),
            handoff: {
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
              ...(turnItemId === undefined ? {} : { turnItemId }),
            },
          })
      : undefined;

  return {
    projectId: project?.id,
    picker:
      candidates.length > 0 || clone ? (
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
          {clone ? (
            <Button
              label={m(prepareClone ? msg("Link and set up clone…") : msg("Add project and move"))}
              tone="text"
              disabled={disabled}
              onPress={() => {
                if (prepareClone) prepareClone(clone);
                else clone();
              }}
            />
          ) : null}
        </GroupedSection>
      ) : null,
  };
}
