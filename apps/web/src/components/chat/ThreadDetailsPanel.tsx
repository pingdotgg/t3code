import type {
  EditorId,
  EnvironmentId,
  ProjectId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  RunId,
  ScheduledTaskId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";

import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { deriveThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";

import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { type EnvMode, type EnvironmentOption } from "../BranchToolbar.logic";
import { BranchToolbar } from "../BranchToolbar";
import GitActionsControl from "../GitActionsControl";
import ProjectScriptsControl, { type ProjectScriptActionResult } from "../ProjectScriptsControl";
import { T, useGT } from "gt-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import {
  ACTIVITY_KINDS,
  type ActivityItem,
  type ActivityKind,
} from "../activity/activityOverview.logic";
import { ActivityOverview } from "../activity/ActivityOverview";
import { deriveThreadPendingBackgroundTasks } from "../ChatView.logic";
import { toastManager } from "../ui/toast";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { orchestrationEnvironment } from "../../state/orchestration";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { ThreadServersPanel } from "./ThreadServersPanel";
import {
  ThreadDetailsContext,
  ThreadDetailsUsage,
  type ThreadDetailsUsageInput,
} from "./ThreadDetailsUsage";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import type { TaskListPlan } from "../../session-logic";
import { ThreadDetailsItemsMenuItems } from "./ThreadDetailsItemsMenu";
import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  THREAD_DETAILS_ITEMS,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";
import { ThreadDetailsBlocks } from "./ThreadDetailsBlocks";
import { useClientSettings } from "../../hooks/useSettings";
import {
  useProject,
  useQuietThreadProjection,
  useServerConfigs,
  useThreadShells,
} from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import { cn } from "../../lib/utils";
import { SlidersHorizontalIcon } from "lucide-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { Menu, MenuPopup } from "../ui/menu";

const ACTIVITY_ID_PREFIX = {
  background: "background:",
  queued: "queued:",
  scheduled: "scheduled:",
  delegate: "delegate:",
} as const;

function toActivityKind(kind: string): ActivityKind {
  return ACTIVITY_KINDS.includes(kind as ActivityKind) ? (kind as ActivityKind) : "background_task";
}

function firstLine(value: string | undefined, fallback: string): string {
  const line = value?.trim().split(/\r?\n/u)[0]?.trim();
  return line ? line : fallback;
}

function epochMillis(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

interface ThreadDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  forceNewWorktree?: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  worktreePath: string | null;
  isServerThread: boolean;
  draftId?: DraftId;
  composerDraftTarget: ComposerThreadTarget;
  activeProjectName: string | undefined;
  activeProjectScripts: ReadonlyArray<ProjectScript> | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  showOpenInPicker: boolean;
  openInShortcutEnabled: boolean;
  gitCwd: string | null;
  workspaceMutationId: string | null;
  isGitRepo: boolean;
  /** False when no worktree can come from this folder, so it offers no workspace modes. */
  offersWorkspaceModes: boolean;
  envLocked: boolean;
  availableEnvironments: readonly EnvironmentOption[];
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onEnvModeChange: (mode: EnvMode) => void;
  envMode: EnvMode;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest: () => void;
  onOpenChanges?: () => void;
  onRunProjectScript: (script: ProjectScript) => void;
  onAddProjectScript: ComponentProps<typeof ProjectScriptsControl>["onAddScript"];
  onUpdateProjectScript: ComponentProps<typeof ProjectScriptsControl>["onUpdateScript"];
  onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  usage: ThreadDetailsUsageInput;
  taskList: TaskListPlan | null;
}

export function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const t3File = useT3ProjectFileState(
    props.environmentId,
    props.activeProjectScripts && visible.scripts ? props.gitCwd : null,
  );
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const gt = useGT();
  const navigate = useNavigate();
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const cancelQueuedRun = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const pauseScheduledTask = useAtomCommand(serverEnvironment.setScheduledTaskEnabled);
  const forceStopThread = useAtomCommand(orchestrationEnvironment.forceStopThread);

  // Every activity source is read from the thread's own state, not synthesized.
  const threadStructure = useQuietThreadProjection(props.draftId ? null : activeThreadRef);
  const projection = threadStructure?.projection ?? null;
  const pendingBackgroundTasks = projection ? deriveThreadPendingBackgroundTasks(projection) : [];
  const queuedRuns = projection ? deriveThreadQueueWorkflowState(projection).queuedRuns : [];
  const scheduledTasksQuery = useEnvironmentQuery(
    props.draftId
      ? null
      : serverEnvironment.scheduledTasksLive({
          environmentId: props.environmentId,
          input: {},
        }),
  );
  const scheduledTasks = (scheduledTasksQuery.data?.tasks ?? []).filter(
    (task) => task.threadId === props.threadId,
  );
  // A delegate is a child thread another environment owns, named by its parent here.
  const delegates = useThreadShells().filter(
    (shell) =>
      shell.delegatedFrom?.environmentId === props.environmentId &&
      shell.delegatedFrom.threadId === props.threadId,
  );

  const activityItems: ActivityItem[] = [];
  const activityThreadRefs = new Map<string, ScopedThreadRef>();
  const activityRunIds = new Map<string, RunId>();
  const activityScheduledIds = new Map<string, ScheduledTaskId>();

  const backgroundKindLabel = (kind: string) => {
    switch (kind) {
      case "subagent":
        return gt({ context: "kind of background work" })`subagent`;
      case "command":
        return gt({ context: "kind of background work" })`command`;
      case "monitor":
        return gt({ context: "kind of background work" })`monitor`;
      case "background_task":
        return gt({ context: "kind of background work" })`background task`;
      default:
        return kind.replaceAll("_", " ");
    }
  };

  for (const task of pendingBackgroundTasks) {
    const turnItem = projection?.turnItems.findLast((candidate) =>
      task.itemId === undefined
        ? (candidate.nativeItemRef?.nativeId || candidate.id) === (task.nativeItemId ?? task.taskId)
        : candidate.id === task.itemId,
    );
    const command =
      task.command ?? (turnItem?.type === "command_execution" ? turnItem.input : undefined);
    const description = task.description?.trim();
    const title =
      description && description !== command?.trim()
        ? description
        : command
          ? gt`Command`
          : backgroundKindLabel(task.kind);
    const id = `${ACTIVITY_ID_PREFIX.background}${task.taskId}`;
    activityItems.push({
      id,
      kind: toActivityKind(task.kind),
      title,
      status: "running",
      startedAtMs: turnItem?.startedAt ? DateTime.toEpochMillis(turnItem.startedAt) : null,
      detail: command ?? description ?? null,
    });
    if (task.kind === "subagent" && task.childThreadId !== undefined) {
      activityThreadRefs.set(id, {
        environmentId: props.environmentId,
        threadId: task.childThreadId,
      });
    }
  }

  for (const { run, text, message } of queuedRuns) {
    const id = `${ACTIVITY_ID_PREFIX.queued}${run.id}`;
    activityItems.push({
      id,
      kind: "queued_message",
      title: firstLine(text, gt`Queued message`),
      status: "queued",
      startedAtMs: message ? DateTime.toEpochMillis(message.createdAt) : null,
      detail: text,
    });
    activityRunIds.set(id, run.id);
  }

  for (const task of scheduledTasks) {
    const id = `${ACTIVITY_ID_PREFIX.scheduled}${task.id}`;
    activityItems.push({
      id,
      kind: "scheduled_task",
      title: task.title,
      status: task.lastRunStatus === "running" ? "running" : "scheduled",
      startedAtMs: epochMillis(task.lastRunAt),
      detail: task.prompt,
    });
    activityScheduledIds.set(id, task.id);
  }

  for (const shell of delegates) {
    const id = `${ACTIVITY_ID_PREFIX.delegate}${shell.environmentId}:${shell.id}`;
    activityItems.push({
      id,
      kind: "delegate",
      title: shell.title.trim() || shell.delegatedFrom?.title || "",
      status: threadRuntimeIsActive(shell.runtime) ? "running" : "idle",
      startedAtMs: epochMillis(shell.createdAt),
      finishedAtMs: epochMillis(shell.settledAt),
    });
    activityThreadRefs.set(id, { environmentId: shell.environmentId, threadId: shell.id });
  }

  const onActivityDetails = (item: ActivityItem) => {
    const threadRef = activityThreadRefs.get(item.id);
    if (threadRef) {
      void navigate({ to: "/$environmentId/$threadId", params: threadRef });
      return;
    }
    const scheduledTaskId = activityScheduledIds.get(item.id);
    if (scheduledTaskId !== undefined) {
      void navigate({
        to: "/settings/scheduled-tasks",
        search: { environmentId: props.environmentId, taskId: scheduledTaskId },
      });
      return;
    }
    toastManager.add({ type: "info", title: item.title, description: item.detail ?? undefined });
  };

  const onActivityStop = (item: ActivityItem) => {
    const runId = activityRunIds.get(item.id);
    if (runId !== undefined) {
      void cancelQueuedRun({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, runId },
      });
      return;
    }
    const scheduledTaskId = activityScheduledIds.get(item.id);
    if (scheduledTaskId !== undefined) {
      void pauseScheduledTask({
        environmentId: props.environmentId,
        input: { id: scheduledTaskId, enabled: false },
      });
      return;
    }
    const threadRef = activityThreadRefs.get(item.id);
    if (threadRef && threadRef.environmentId !== props.environmentId) {
      void forceStopThread({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
      return;
    }
    void interruptTurn({ environmentId: props.environmentId, input: { threadId: props.threadId } });
  };

  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));
  const serverConfig = useServerConfigs().get(props.environmentId);
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  // A worktree thread reaches tracked repositories only through its own task folder.
  const taskFolderQuery = useEnvironmentQuery(
    // Asked whatever the project tracks now: a thread keeps its task folder when that changes.
    props.isServerThread && props.worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.worktreePath },
        })
      : null,
  );
  const taskFolder = taskFolderQuery.data?.taskFolder ?? null;
  // A task folder's plain project directory can sit inside someone else's repository.
  const folderIsRepo = props.isGitRepo && taskFolder?.projectIsWorktree !== false;
  // A No project thread's folder sits inside the shared scratch root, so it must never get git.
  // Until the config and project load, a No project thread looks like any other folder.
  const offersGit =
    props.gitCwd !== null &&
    serverConfig !== undefined &&
    project !== null &&
    !isScratchProject(project, serverConfig.scratchWorkspaceRoot);
  const branchToolbarProps = {
    showGitControls: folderIsRepo,
    environmentId: props.environmentId,
    threadId: props.threadId,
    projectId: props.projectId,
    worktreePath: props.worktreePath,
    isServerThread: props.isServerThread,
    ...(props.draftId ? { draftId: props.draftId } : {}),
    onEnvModeChange: props.onEnvModeChange,
    startFromOrigin: props.startFromOrigin,
    onStartFromOriginChange: props.onStartFromOriginChange,
    envMode: props.envMode,
    ...(props.activeThreadBranchOverride !== undefined
      ? { activeThreadBranchOverride: props.activeThreadBranchOverride }
      : {}),
    ...(props.onActiveThreadBranchOverrideChange
      ? { onActiveThreadBranchOverrideChange: props.onActiveThreadBranchOverrideChange }
      : {}),
    envLocked: props.envLocked,
    forceNewWorktree: props.forceNewWorktree ?? false,
    onComposerFocusRequest: props.onComposerFocusRequest,
    ...(props.onCheckoutPullRequestRequest
      ? { onCheckoutPullRequestRequest: props.onCheckoutPullRequestRequest }
      : {}),
  };

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      contentKey={`${order.join()}:${THREAD_DETAILS_ITEMS.filter((item) => visible[item.id])
        .map((item) => item.id)
        .join()}`}
      onContextMenu={(event) => {
        // Popups the card opens bubble here through React; they, fields, links, and selected text
        // keep their own menus.
        const target = event.target;
        const selection = window.getSelection();
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]") ||
          (selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode)))
        )
          return;
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {(density) => {
        // Section flags follow the rows that will render, so no empty section steals the divider rule.
        const show = {
          environment: density === "full" && visible.environment,
          openIn: density !== "essential" && visible.openIn && props.showOpenInPicker,
          scripts: visible.scripts && props.activeProjectScripts !== undefined,
          branch: offersGit && folderIsRepo && visible.branch,
          // Without a branch selector, linked pull requests still need somewhere to show.
          pullRequests: !(offersGit && folderIsRepo) && visible.branch,
          // A plain folder that tracks repositories is not asked to become one itself.
          git:
            offersGit &&
            props.activeProjectName !== undefined &&
            (folderIsRepo || (!tracksFolders && taskFolder === null)) &&
            (visible.gitActions || (visible.changes && folderIsRepo)),
          // Also for a project that tracks nothing: a thread can change a submodule.
          repositories: offersGit && density !== "essential" && visible.gitActions,
        };
        const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
          environment: show.environment ? (
            <BranchToolbar
              layout="panel"
              panelSection="workspace"
              availableEnvironments={props.availableEnvironments}
              {...(props.onEnvironmentChange
                ? { onEnvironmentChange: props.onEnvironmentChange }
                : {})}
              autoEnvironmentLabel={props.autoEnvironmentLabel}
              onAutoEnvironment={props.onAutoEnvironment}
              {...branchToolbarProps}
              // Workspace modes follow the composer's rule, not this folder's own status.
              showGitControls={props.offersWorkspaceModes}
            />
          ) : null,
          openIn: show.openIn ? (
            <OpenInPicker
              keybindings={props.keybindings}
              environmentId={props.environmentId}
              availableEditors={props.availableEditors}
              openInCwd={props.gitCwd}
              enableShortcut={props.openInShortcutEnabled}
              displayMode="panel"
            />
          ) : null,
          scripts:
            show.scripts && props.activeProjectScripts ? (
              <ProjectScriptsControl
                environmentId={props.environmentId}
                displayMode="panel"
                scripts={props.activeProjectScripts}
                fileScripts={t3File.scripts}
                onActionsMenuOpen={t3File.refresh}
                preferredScriptId={props.preferredScriptId}
                onRunScript={props.onRunProjectScript}
                onAddScript={props.onAddProjectScript}
                onUpdateScript={props.onUpdateProjectScript}
                onDeleteScript={props.onDeleteProjectScript}
              />
            ) : null,
          branch:
            show.branch || show.pullRequests ? (
              <>
                {show.branch ? (
                  <BranchToolbar layout="panel" panelSection="branch" {...branchToolbarProps} />
                ) : null}
                {show.pullRequests ? (
                  <ThreadDetailsThreadPrRows
                    threadRef={activeThreadRef}
                    project={project}
                    composerTarget={props.composerDraftTarget}
                  />
                ) : null}
              </>
            ) : null,
          git:
            show.git && props.gitCwd ? (
              <GitActionsControl
                compact={density !== "full"}
                showActions={visible.gitActions}
                showChanges={visible.changes}
                gitCwd={props.gitCwd}
                name={props.activeProjectName ?? ""}
                workspaceMutationId={props.workspaceMutationId}
                activeThreadRef={activeThreadRef}
                {...(props.draftId ? { draftId: props.draftId } : {})}
                {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
              />
            ) : null,
          repositories: show.repositories ? (
            <ThreadRepositorySections
              environmentId={props.environmentId}
              threadId={props.threadId}
              projectId={props.projectId}
              isServerThread={props.isServerThread}
              threadCwd={props.gitCwd}
              taskFolder={taskFolder}
              reachesTracked={props.worktreePath === null ? tracksFolders : taskFolder !== null}
              onTaskFolderChange={taskFolderQuery.refresh}
              explainsEmpty={!folderIsRepo}
              showActions={visible.gitActions}
            />
          ) : null,
          servers:
            density === "full" && !props.draftId && visible.servers ? (
              <ThreadServersPanel environmentId={props.environmentId} threadId={props.threadId} />
            ) : null,
          automations:
            density === "full" && !props.draftId && visible.automations ? (
              <ThreadAutomationsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
              />
            ) : null,
          relationships:
            density === "full" && !props.draftId && (visible.lineage || visible.sideChats) ? (
              <ThreadRelationshipsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
                showLineage={visible.lineage}
                showSideChats={visible.sideChats}
              />
            ) : null,
          tasks:
            visible.tasks && props.taskList ? (
              <ThreadDetailsTasks plan={props.taskList} compact={density !== "full"} />
            ) : null,
          usage: visible.usage ? (
            <ThreadDetailsUsage {...props.usage} environmentId={props.environmentId} />
          ) : null,
          context:
            visible.context && props.usage.contextWindow ? (
              <ThreadDetailsContext usage={props.usage.contextWindow} />
            ) : null,
          machineLoad: visible.machineLoad ? (
            <ThreadDetailsMachineLoad environmentId={props.environmentId} />
          ) : null,
        };
        return (
          <>
            <div className="group/details-items">
              <ThreadDetailsBlocks order={order} blocks={blocks} density={density} />

              {activityItems.length > 0 ? (
                <ActivityOverview
                  items={activityItems}
                  onDetails={onActivityDetails}
                  onStop={onActivityStop}
                  title={<T>Running work</T>}
                />
              ) : null}

              {/* Shown only when no section above has content, so an emptied card can be refilled. */}
              <div className="p-2 group-has-[[data-thread-details-block]:not(:empty)]/details-items:hidden">
                <ThreadDetailsControl
                  size="xs"
                  variant="ghost"
                  part="row"
                  panel
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setMenuPosition({ x: rect.left, y: rect.bottom });
                  }}
                >
                  <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                  <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Choose what to show</T>
                  </span>
                </ThreadDetailsControl>
              </div>
            </div>

            <Menu
              open={menuPosition !== null}
              onOpenChange={(open) => !open && setMenuPosition(null)}
            >
              <MenuPopup
                anchor={
                  menuPosition
                    ? {
                        getBoundingClientRect: () =>
                          new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                      }
                    : undefined
                }
                align="start"
                side="bottom"
              >
                <ThreadDetailsItemsMenuItems />
              </MenuPopup>
            </Menu>
          </>
        );
      }}
    </ThreadDetailsCard>
  );
}
