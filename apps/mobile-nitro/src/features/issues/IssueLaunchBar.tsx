import { useAtomValue } from "@effect/atom-react";
import {
  canLaunchFromIssue,
  issueLaunchSupport,
  launchProjectChoiceKey,
  resolveIssueLaunchProject,
} from "@t3tools/client-runtime/issue-launch";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { IssueDetail, ServerConfig } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { issueTrackerEnvironment } from "../../state/sourceControl.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { IssueParams } from "./issueAccess.ts";
import { IssueStartChat } from "./IssueStartChat.tsx";

/**
 * apps/mobile's IssueLaunchBar: Start chat, unchanged, with Run pipeline beside it. Run pipeline
 * starts in the project bound to the issue's scope in Settings, or a git host issue's own
 * project; otherwise a Project row asks, and the pick is remembered for the scope on this device.
 */
export function IssueLaunchBar(props: {
  readonly params: IssueParams;
  readonly detail: IssueDetail;
}) {
  const { params, detail } = props;
  const canStartPipelines = useAtomValue(
    serverEnvironment.startPipelineRun.permissionAtom(params.environmentId),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(params.environmentId));
  const canRunPipeline =
    canStartPipelines &&
    config?.environment.capabilities.pipelines === true &&
    canLaunchFromIssue(detail, issueLaunchSupport(config));
  const startChat = <IssueStartChat environmentId={params.environmentId} detail={detail} />;
  if (!canRunPipeline) return startChat;
  return <RunPipelineBar params={params} detail={detail} config={config} startChat={startChat} />;
}

// Apart from the checks above, so a screen that cannot run a pipeline never probes tracker credentials.
function RunPipelineBar(props: {
  readonly params: IssueParams;
  readonly detail: IssueDetail;
  readonly config: ServerConfig | null;
  readonly startChat: ReactNode;
}) {
  const { params, detail, config, startChat } = props;
  const { environmentId } = params;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const connections = AsyncResult.getOrElse(
    useAtomValue(issueTrackerEnvironment.connections({ environmentId, input: {} })),
    () => null,
  );
  const choices = useAtomValue(preferencesAtom, (p) => p.issueLaunchProjects);
  const projects = allProjects.filter(
    (project) =>
      project.environmentId === environmentId &&
      !isScratchProject(project, config?.scratchWorkspaceRoot),
  );
  const choiceKey = launchProjectChoiceKey(environmentId, detail.tracker, detail.scope);
  const target = resolveIssueLaunchProject({
    detail,
    connections,
    remembered: choices[choiceKey],
    available: projects.map((project) => project.id),
  });
  const launchProjectId = target.projectId;
  const pick = (projectId: string) =>
    void savePreferences({ issueLaunchProjects: { ...choices, [choiceKey]: projectId } });

  return (
    <View layout={{ gap: 8 }}>
      {!target.bound ? (
        <View
          layout={{
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 12 }}
        >
          <Icon name="folder.fill" size={14} color={theme.iconMuted} />
          <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
            {projects.find((project) => project.id === launchProjectId)?.title ??
              m(msg("Choose a project to run in"))}
          </Text>
          <Icon name="chevron.down" size={12} color={theme.iconMuted} />
          <MenuOverlay
            accessibilityTitle={m(msg("Run in project"))}
            items={projects.map((project) => ({
              id: project.id,
              title: project.title,
              group: "project",
              on: project.id === launchProjectId,
            }))}
            onSelect={pick}
          />
        </View>
      ) : null}
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View layout={{ flex: 1 }}>{startChat}</View>
        <Button
          label={m(msg("Run pipeline"))}
          icon="point.3.connected.trianglepath.dotted"
          tone="secondary"
          compact
          disabled={launchProjectId === null}
          onPress={() => {
            if (launchProjectId === null) return;
            navigation.push("IssuePipeline", { ...params, launchProjectId });
          }}
        />
      </View>
    </View>
  );
}
