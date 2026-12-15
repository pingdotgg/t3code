import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  canLaunchFromIssue,
  issueLaunchBranchName,
  issueLaunchGapNote,
  issueLaunchSupport,
  launchProjectChoiceKey,
  resolveIssueLaunchProject,
  type IssueLaunchWorkspace,
} from "@t3tools/client-runtime/issue-launch";
import {
  AuthOrchestrationOperateScope,
  ProjectId,
  type EnvironmentId,
  type IssueDetail,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { SplitButton } from "../../components/ui/SplitButton";
import { useProjects, useServerConfigs } from "../../state/entities";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { createIssueChatDraft } from "./issueChatDraft";
import type { IssueParams } from "./issueParams";

/**
 * Start chat and Run pipeline for an issue. Both start in the project bound to its scope in
 * Settings, or a git host issue's own project; otherwise a Project row asks, and the pick is
 * remembered for the scope on this device.
 */
export function IssueLaunchBar(props: {
  readonly environmentId: EnvironmentId;
  readonly identity: Omit<IssueParams, "initialSummary">;
  readonly detail: IssueDetail;
}) {
  const { environmentId, detail } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const canStartPipelines = useAtomValue(
    serverEnvironment.startPipelineRun.permissionAtom(environmentId),
  );
  const canStartChat = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const serverConfig = useServerConfigs().get(environmentId);
  const canRunPipeline =
    canStartPipelines && serverConfig?.environment.capabilities.pipelines === true;
  // A second tap while the draft is created would create a second draft.
  const starting = useRef(false);
  const [startingChat, setStartingChat] = useState(false);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const connections = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  ).data;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const choices = AsyncResult.isSuccess(preferences)
    ? (preferences.value.issueLaunchProjects ?? {})
    : {};
  const choiceKey = launchProjectChoiceKey(environmentId, detail.tracker, detail.scope);
  const support = issueLaunchSupport(serverConfig);
  if (!canLaunchFromIssue(detail, support) || (!canStartChat && !canRunPipeline)) return null;

  const gapNote = issueLaunchGapNote(detail, messages);
  const target = resolveIssueLaunchProject({
    detail,
    connections,
    remembered: choices[choiceKey],
    available: projects.map((project) => project.id),
  });
  const launchProjectId = target.projectId;
  const branchName = issueLaunchBranchName(detail, support);
  const pick = (projectId: string) =>
    void savePreferences({ issueLaunchProjects: { ...choices, [choiceKey]: projectId } });

  const startChat = (workspace: IssueLaunchWorkspace) => {
    if (starting.current || launchProjectId === null) return;
    starting.current = true;
    setStartingChat(true);
    void createIssueChatDraft({
      environmentId,
      detail: { ...detail, projectId: launchProjectId },
      workspace,
      support,
    })
      .then((draftKey) => {
        const destination = {
          draft: {
            environmentId: String(environmentId),
            projectId: String(launchProjectId),
            draftId: draftKey,
            title: detail.displayKey,
          },
        };
        // Android shows one page at a time; iOS pushes the draft over the issue, so Back returns.
        if (Platform.OS === "android") selectDetail({ name: "Thread", params: destination });
        else navigation.dispatch(StackActions.push("Thread", destination));
      })
      .catch((error: unknown) =>
        Dialog.alert(
          gt`Could not start a chat`,
          error instanceof Error ? error.message : gt`The draft could not be created.`,
        ),
      )
      .finally(() => {
        starting.current = false;
        setStartingChat(false);
      });
  };

  return (
    <View className="gap-2">
      {target.bound ? null : (
        <Menu
          title={gt`Start in project`}
          actions={projects.map((project) => ({
            id: project.id,
            title: project.title,
            state: project.id === launchProjectId ? ("on" as const) : ("off" as const),
          }))}
          onPressAction={({ nativeEvent }) => pick(ProjectId.make(nativeEvent.event))}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Project to start in`}
            className="min-h-11 flex-row items-center gap-2 rounded-xl bg-grouped-card px-3 active:opacity-70"
          >
            <SymbolView name="folder.fill" size={14} tintColorClassName="accent-icon-muted" />
            <Text className="min-w-0 flex-1 text-sm" numberOfLines={1}>
              {projects.find((project) => project.id === launchProjectId)?.title ??
                gt`Choose a project to start in`}
            </Text>
            <SymbolView name="chevron.down" size={12} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </Menu>
      )}
      {canStartChat ? (
        <SplitButton
          label={gt`Start chat`}
          icon="plus.bubble"
          loading={startingChat}
          disabled={startingChat || launchProjectId === null}
          onPress={() => startChat("worktree")}
          menuTitle={gt`Start chat in`}
          actions={[
            {
              id: "worktree",
              title: branchName ? gt`New worktree · ${{ branch: branchName }}` : gt`New worktree`,
            },
            { id: "local", title: gt`Local checkout` },
          ]}
          onPressAction={(id) => {
            if (id === "worktree" || id === "local") startChat(id);
          }}
        />
      ) : null}
      {canRunPipeline ? (
        <Button
          label={gt`Run pipeline`}
          icon="point.3.connected.trianglepath.dotted"
          tone="secondary"
          fullWidth
          disabled={launchProjectId === null}
          onPress={() =>
            launchProjectId === null
              ? undefined
              : navigation.dispatch(
                  StackActions.push("IssuePipeline", { ...props.identity, launchProjectId }),
                )
          }
        />
      ) : null}
      {gapNote === null ? null : <Text className="text-xs text-foreground-muted">{gapNote}</Text>}
    </View>
  );
}
