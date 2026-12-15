import {
  handoffProjectSelection,
  type HandoffRequestSelection,
} from "@t3tools/client-runtime/handoff-request";
import { useAtomValue } from "@effect/atom-react";
import {
  getCloneDirectoryPath,
  projectSubdirectory,
} from "@t3tools/client-runtime/operations/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useHandoffAction } from "../../state/peerLinks.ts";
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
  chosen: ThreadHandoffOption | undefined,
  disabled: boolean,
  request?: HandoffRequestSelection,
) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const source = useAtomValue(projectAtomOrNone(threadRef.environmentId, thread?.projectId));
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [picked, setPicked] = useState<{ environmentId: EnvironmentId; projectId: ProjectId }>();
  const selection = handoffProjectSelection({
    threadRef,
    chosen,
    request,
    projects,
    picked,
    repositoryKey: source?.repositoryIdentity?.canonicalKey,
  });
  const { candidates, project, needsProject, start } = selection;
  const targetId = start?.environmentId;
  const mayClone = useEnvironmentScope(targetId ?? null, AuthSourceControlWriteScope);
  const mayCreate = useEnvironmentScope(targetId ?? null, AuthOrchestrationOperateScope);
  const remoteUrl = withoutRemoteUrlCredentials(
    source?.repositoryIdentity?.origin?.remoteUrl ??
      source?.repositoryIdentity?.locator.remoteUrl ??
      "",
  );

  const turnItemId = request?.item.id;
  const clone =
    needsProject && project === undefined && targetId && mayClone && mayCreate && remoteUrl
      ? () =>
          navigation.push("AddProjectDestination", {
            environmentId: targetId,
            remoteUrl,
            repositoryTitle: source?.title ?? getCloneDirectoryPath(remoteUrl, false),
            repositoryName: getCloneDirectoryPath(remoteUrl, false),
            subdirectory: source
              ? projectSubdirectory(source.repositoryIdentity?.rootPath, source.workspaceRoot)
              : "",
            handoff: {
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
              ...(turnItemId === undefined ? {} : { turnItemId }),
            },
          })
      : undefined;
  const { action, permitted, retryPreview } = useHandoffAction(selection, clone !== undefined);
  const showPicker = action.showPicker && candidates.length > 0;
  return {
    action,
    disabled: disabled || !permitted || action.kind === "disabled",
    clone,
    details: action.error ? (
      <>
        <Text fontSize={14} color={theme.danger}>
          {action.error}
        </Text>
        <Button
          tone="text"
          compact
          disabled={disabled || !permitted}
          label={m(msg("Try again"))}
          onPress={retryPreview}
        />
      </>
    ) : action.note ? (
      <Text fontSize={14} color={theme.secondary}>
        {action.note}
      </Text>
    ) : null,
    picker: showPicker ? (
      <GroupedSection title={m(msg("Choose a project"))}>
        {candidates.map((candidate) => (
          <ProjectChoiceRow
            key={candidate.id}
            label={candidate.title}
            description={candidate.workspaceRoot}
            selected={project?.id === candidate.id}
            disabled={disabled || !permitted}
            onPress={() => {
              if (targetId) setPicked({ environmentId: targetId, projectId: candidate.id });
            }}
          />
        ))}
      </GroupedSection>
    ) : null,
  };
}
