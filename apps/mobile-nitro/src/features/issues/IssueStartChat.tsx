import { useAtomValue } from "@effect/atom-react";
import {
  buildIssueChatLaunchPlan,
  canLaunchFromIssue,
  issueLaunchGapNote,
  issueLaunchSupport,
  type IssueLaunchSupport,
  type IssueLaunchWorkspace,
  launchProjectChoiceKey,
  resolveIssueLaunchProject,
} from "@t3tools/client-runtime/issue-launch";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type IssueDetail,
  type ProjectId,
  type ServerConfig,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { addComposerDraftRecord, waitForComposerDraftsLoaded } from "../../state/composerDrafts.ts";
import {
  beginNewChat,
  defaultWorkspaceMode,
  newChatDraftAtom,
  updateNewChat,
} from "../../state/newChat.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { issueTrackerEnvironment } from "../../state/sourceControl.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import { draftKeyOf, queueComposerDraft } from "../thread/Composer.tsx";

/**
 * Replaces the new-chat draft with one for the issue: the launch project, the issue chip and
 * prompt in its composer, and the issue to link (and name the worktree branch) once it is sent.
 */
async function openIssueChatDraft(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly detail: IssueDetail;
  readonly workspace: IssueLaunchWorkspace;
  readonly support: IssueLaunchSupport;
}): Promise<boolean> {
  const plan = buildIssueChatLaunchPlan({
    detail: { ...input.detail, projectId: input.projectId },
    workspace: input.workspace,
    support: input.support,
    formatReference: formatComposerContextReference,
  });
  await waitForComposerDraftsLoaded();
  beginNewChat();
  updateNewChat({
    environmentId: input.environmentId,
    projectId: input.projectId,
    workspaceMode: plan.workspace.envMode,
    baseBranch: null,
    repositories: null,
    issue: plan.draftIssue,
  });
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) return false;
  const ref = { environmentId: input.environmentId, threadId: draft.threadId };
  // The record first, so the chip resolves as soon as the text names it.
  if (!addComposerDraftRecord(draftKeyOf(ref), plan.record)) return false;
  queueComposerDraft(ref, plan.prompt);
  return true;
}

/** Start chat from any tracker's issue, on servers that take it; with a note on what it omits. */
export function IssueStartChat(props: {
  readonly environmentId: EnvironmentId;
  readonly detail: IssueDetail;
}) {
  const { environmentId, detail } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const support = issueLaunchSupport(config);
  if (!canOperate || !canLaunchFromIssue(detail, support)) return null;
  return <IssueStartChatButton {...props} config={config} support={support} />;
}

// Apart from the checks above, so a screen that cannot launch never probes tracker credentials.
function IssueStartChatButton(props: {
  readonly environmentId: EnvironmentId;
  readonly detail: IssueDetail;
  readonly config: ServerConfig | null;
  readonly support: IssueLaunchSupport;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, detail, config, support } = props;
  const connections = AsyncResult.getOrElse(
    useAtomValue(issueTrackerEnvironment.connections({ environmentId, input: {} })),
    () => null,
  );
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const { issueLaunchProjects } = useAtomValue(preferencesAtom);
  const [opening, setOpening] = useState(false);
  const projects = allProjects.filter(
    (project) =>
      project.environmentId === environmentId &&
      !isScratchProject(project, config?.scratchWorkspaceRoot),
  );
  const gapNote = issueLaunchGapNote(detail, m);

  const pickProject = async (): Promise<ProjectId | null> => {
    const choiceKey = launchProjectChoiceKey(environmentId, detail.tracker, detail.scope);
    const resolved = resolveIssueLaunchProject({
      detail,
      connections,
      remembered: issueLaunchProjects[choiceKey],
      available: projects.map((project) => project.id),
    });
    if (resolved.bound) return resolved.projectId;
    if (projects.length === 1) return projects[0]!.id;
    if (projects.length === 0) {
      alert(
        mNow(msg("Could not start a chat")),
        mNow(msg("Add a project on this environment to start a chat from this issue.")),
      );
      return null;
    }
    // The remembered pick is preselected rather than taken, so it can still be changed.
    const index = await chooseOption(
      mNow(msg("Start the chat in")),
      projects.map((project) => ({
        title: project.title,
        selected: project.id === resolved.projectId,
      })),
    );
    const picked = projects[index]?.id ?? null;
    if (picked !== null && picked !== resolved.projectId)
      void savePreferences({
        issueLaunchProjects: { ...issueLaunchProjects, [choiceKey]: picked },
      });
    return picked;
  };

  const start = async () => {
    if (opening) return;
    setOpening(true);
    try {
      const projectId = await pickProject();
      if (projectId === null) return;
      const project = projects.find((candidate) => candidate.id === projectId) ?? null;
      const opened = await openIssueChatDraft({
        environmentId,
        projectId,
        detail,
        workspace: defaultWorkspaceMode(config, project),
        support,
      });
      if (!opened) {
        alert(mNow(msg("Could not start a chat")), mNow(msg("The issue could not be attached.")));
        return;
      }
      navigation.push("NewChat");
    } finally {
      setOpening(false);
    }
  };

  return (
    <View layout={{ gap: 8, paddingBottom: 20 }}>
      <Button
        label={m(msg("Start chat"))}
        icon="plus.bubble"
        tone="secondary"
        compact
        disabled={opening}
        onPress={() => void start()}
      />
      {gapNote === null ? null : (
        <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
          {gapNote}
        </Text>
      )}
    </View>
  );
}
