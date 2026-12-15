import {
  handoffProjectSelection,
  type HandoffRequestSelection,
} from "@t3tools/client-runtime/handoff-request";
import { StackActions, useNavigation } from "@react-navigation/native";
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
import { useGT } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useHandoffAction } from "../../state/threadHandoff";
import { SettingsSection } from "../settings/components/SettingsSection";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  chosen: ThreadHandoffOption | undefined,
  disabled: boolean,
  request?: HandoffRequestSelection,
) {
  const gt = useGT();
  const navigation = useNavigation();
  const thread = useThreadShell(threadRef);
  const source = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
  );
  const projects = useProjects();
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
          navigation.dispatch(
            StackActions.push("AddProjectDestination", {
              environmentId: targetId,
              remoteUrl,
              repositoryTitle: source?.title,
              repositoryName: getCloneDirectoryPath(remoteUrl, false),
              subdirectory: source
                ? projectSubdirectory(source.repositoryIdentity?.rootPath, source.workspaceRoot)
                : "",
              handoff: { ...threadRef, turnItemId },
            }),
          )
      : undefined;
  const { action, permitted, retryPreview } = useHandoffAction(selection, clone !== undefined);
  const showPicker = action.showPicker && candidates.length > 0;
  return {
    action,
    disabled: disabled || !permitted || action.kind === "disabled",
    clone,
    details: action.error ? (
      <>
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {action.error}
        </Text>
        <Button
          tone="text"
          size="compact"
          disabled={disabled || !permitted}
          label={gt`Try again`}
          onPress={retryPreview}
        />
      </>
    ) : action.note ? (
      <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-secondary">
        {action.note}
      </Text>
    ) : null,
    picker: showPicker ? (
      <SettingsSection title={gt`Choose a project`}>
        {candidates.map((candidate, index) => (
          <ListChoiceRow
            key={candidate.id}
            label={candidate.title}
            description={candidate.workspaceRoot}
            selected={project?.id === candidate.id}
            separated={index > 0}
            disabled={disabled || !permitted}
            onPress={() => {
              if (targetId) setPicked({ environmentId: targetId, projectId: candidate.id });
            }}
          />
        ))}
      </SettingsSection>
    ) : null,
  };
}
