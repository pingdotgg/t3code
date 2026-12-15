import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  buildIssueChatLaunchPlan,
  canLaunchFromIssue,
  issueLaunchBranchName,
  issueLaunchGapNote,
  issueLaunchSupport,
  launchProjectChoiceKey,
  readLaunchProjectChoice,
  resolveIssueLaunchProject,
  writeLaunchProjectChoice,
  type IssueLaunchContextRecord,
  type IssueLaunchWorkspace,
} from "@t3tools/client-runtime/issue-launch";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type IssueDetail,
  type ProjectId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, MessageSquarePlusIcon, WorkflowIcon } from "lucide-react";
import { useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useProjects, useServerConfigs } from "../../state/entities";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { issueContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { Button } from "../ui/button";
import { Group, GroupSeparator } from "../ui/group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { IssuePipelineDialog } from "./IssuePipelineDialog";

const formatReference = (record: IssueLaunchContextRecord) =>
  formatInlineContextReference(issueContextReference(record));

/**
 * Start chat and Run pipeline from an issue of any tracker the server launches from. Both start
 * in the project bound to the issue's scope in Settings (a git host's issue: its own project);
 * otherwise the bar asks for a project and remembers the pick for the scope on this device.
 */
export function IssueLaunchBar({
  environmentId,
  detail,
}: {
  readonly environmentId: EnvironmentId;
  readonly detail: IssueDetail;
}) {
  const gt = useGT();
  const messages = useMessages();
  const newThread = useNewThreadHandler();
  const [pipelineOpen, setPipelineOpen] = useState(false);
  const starting = useRef(false);
  const serverConfig = useServerConfigs().get(environmentId);
  const support = issueLaunchSupport(serverConfig);
  const canStartChat = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canStartPipelines = useAtomValue(
    serverEnvironment.startPipelineRun.permissionAtom(environmentId),
  );
  const canRunPipeline =
    canStartPipelines && serverConfig?.environment.capabilities.pipelines === true;
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const connections = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  ).data;
  const storage = typeof window === "undefined" ? undefined : window.localStorage;
  const choiceKey = launchProjectChoiceKey(environmentId, detail.tracker, detail.scope);
  const [picked, setPicked] = useState<string | null>(() =>
    readLaunchProjectChoice(storage, choiceKey),
  );
  if (!canLaunchFromIssue(detail, support) || (!canStartChat && !canRunPipeline)) return null;

  const target = resolveIssueLaunchProject({
    detail,
    connections,
    remembered: picked,
    available: projects.map((project) => project.id),
  });
  const launchDetail =
    target.projectId === null ? null : { ...detail, projectId: target.projectId };
  const branchName = issueLaunchBranchName(detail, support);
  const gapNote = issueLaunchGapNote(detail, messages);
  const pick = (projectId: ProjectId) => {
    setPicked(projectId);
    writeLaunchProjectChoice(storage, choiceKey, projectId);
  };

  const startChat = async (workspace: IssueLaunchWorkspace) => {
    if (launchDetail === null || starting.current) return;
    starting.current = true;
    const plan = buildIssueChatLaunchPlan({
      detail: launchDetail,
      workspace,
      support,
      formatReference,
    });
    const opened = await newThread(scopeProjectRef(environmentId, launchDetail.projectId), {
      ...plan.workspace,
      prompt: plan.prompt,
    })
      .catch(() => null)
      .finally(() => {
        starting.current = false;
      });
    if (opened === null) {
      toastManager.add({
        type: "error",
        title: m(msg`Could not open a chat for ${{ displayKey: detail.displayKey }}`),
        description: m(msg("Try again from the project, or open a thread first.")),
      });
      return;
    }
    const store = useComposerDraftStore.getState();
    store.addIssueContexts(opened.draftId, [plan.record], { appendReference: false });
    store.setDraftLaunchIssue(opened.draftId, plan.draftIssue);
  };

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {target.bound ? null : (
        <Select
          value={target.projectId ?? ""}
          onValueChange={(next) => {
            if (next) pick(next as ProjectId);
          }}
        >
          <SelectTrigger aria-label={gt`Project to start in`} className="w-48" size="sm">
            <SelectValue>
              {projects.find((project) => project.id === target.projectId)?.title ??
                gt`Choose a project`}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      {canStartChat ? (
        <Group>
          <Button
            size="sm"
            variant="outline"
            disabled={launchDetail === null}
            onClick={() => void startChat("worktree")}
          >
            <MessageSquarePlusIcon aria-hidden />
            <T>Start chat</T>
          </Button>
          <GroupSeparator />
          <Menu>
            <MenuTrigger
              disabled={launchDetail === null}
              render={
                <Button size="icon-sm" variant="outline" aria-label={gt`More ways to start`} />
              }
            >
              <ChevronDownIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => void startChat("worktree")}>
                {branchName ? (
                  <T>
                    New worktree · <Var>{branchName}</Var>
                  </T>
                ) : (
                  <T>New worktree</T>
                )}
              </MenuItem>
              <MenuItem onClick={() => void startChat("local")}>
                <T>Local checkout</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </Group>
      ) : null}
      {canRunPipeline ? (
        <Button
          size="sm"
          variant="outline"
          disabled={launchDetail === null}
          onClick={() => setPipelineOpen(true)}
        >
          <WorkflowIcon aria-hidden />
          <T>Run pipeline</T>
        </Button>
      ) : null}
      {pipelineOpen && launchDetail !== null ? (
        <IssuePipelineDialog
          environmentId={environmentId}
          detail={launchDetail}
          onClose={() => setPipelineOpen(false)}
        />
      ) : null}
      {gapNote !== null ? <p className="w-full text-xs text-muted-foreground">{gapNote}</p> : null}
    </div>
  );
}
