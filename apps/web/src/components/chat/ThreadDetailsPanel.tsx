import type {
  EditorId,
  EnvironmentId,
  ProjectId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  ThreadId,
} from "@t3tools/contracts";

import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";

import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { type EnvMode, type EnvironmentOption } from "../BranchToolbar.logic";
import { BranchToolbar } from "../BranchToolbar";
import type ProjectScriptsControlType from "../ProjectScriptsControl";
import type { ProjectScriptActionResult } from "../ProjectScriptsControl";
import { T } from "gt-react";
import { lazy, memo, Suspense, useState, type ComponentProps, type ReactNode } from "react";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";
import type { ThreadRepositorySections as ThreadRepositorySectionsType } from "./ThreadRepositorySections";

const GitActionsControl = lazy(() => import("../GitActionsControl"));
const ProjectScriptsControl = lazy(() => import("../ProjectScriptsControl"));
const ThreadAutomationsPanel = lazy(() =>
  import("./ThreadAutomationsPanel").then((module) => ({ default: module.ThreadAutomationsPanel })),
);
const ThreadRelationshipsPanel = lazy(() =>
  import("./ThreadRelationshipsControl").then((module) => ({
    default: module.ThreadRelationshipsPanel,
  })),
);
const ThreadRepositorySections = lazy(() =>
  import("./ThreadRepositorySections").then((module) => ({
    default: module.ThreadRepositorySections,
  })),
);
const ThreadServersPanel = lazy(() =>
  import("./ThreadServersPanel").then((module) => ({ default: module.ThreadServersPanel })),
);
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
import { useProject, useServerConfigs } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadDetailsThreadIssueRows } from "./ThreadDetailsIssueRows";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import { cn } from "../../lib/utils";
import { SlidersHorizontalIcon } from "lucide-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { Menu, MenuPopup } from "../ui/menu";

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
  onAddProjectScript: ComponentProps<typeof ProjectScriptsControlType>["onAddScript"];
  onUpdateProjectScript: ComponentProps<typeof ProjectScriptsControlType>["onUpdateScript"];
  onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  usage: ThreadDetailsUsageInput;
  taskList: TaskListPlan | null;
}

interface ThreadDetailsPanelBodyProps {
  readonly panelProps: ThreadDetailsPanelProps;
  readonly density: "full" | "compact" | "essential";
  readonly visible: ReturnType<typeof resolveThreadDetailsVisibility>;
  readonly order: ReturnType<typeof resolveThreadDetailsOrder>;
  readonly activeThreadRef: ComponentProps<typeof ThreadDetailsCard>["threadRef"];
  readonly project: ComponentProps<typeof ThreadDetailsThreadPrRows>["project"];
  readonly tracksFolders: boolean;
  readonly taskFolder: ComponentProps<typeof ThreadRepositorySectionsType>["taskFolder"];
  readonly onTaskFolderChange: ComponentProps<
    typeof ThreadRepositorySectionsType
  >["onTaskFolderChange"];
  readonly folderIsRepo: boolean;
  readonly offersGit: boolean;
  readonly t3FileScripts: ComponentProps<typeof ProjectScriptsControlType>["fileScripts"];
  readonly onT3FileRefresh: ComponentProps<typeof ProjectScriptsControlType>["onActionsMenuOpen"];
  readonly onOpenMenu: (position: { x: number; y: number }) => void;
}

const ThreadDetailsPanelBody = memo(function ThreadDetailsPanelBody({
  panelProps: props,
  density,
  visible,
  order,
  activeThreadRef,
  project,
  tracksFolders,
  taskFolder,
  onTaskFolderChange,
  folderIsRepo,
  offersGit,
  t3FileScripts,
  onT3FileRefresh,
  onOpenMenu,
}: ThreadDetailsPanelBodyProps) {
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

  // Section flags follow the rows that will render, so no empty section steals the divider rule.
  const show = {
    environment: density === "full" && visible.environment,
    openIn: density !== "essential" && visible.openIn && props.showOpenInPicker,
    scripts: visible.scripts && props.activeProjectScripts !== undefined,
    branch: offersGit && folderIsRepo && visible.branch,
    // Without a branch selector, linked pull requests and issues still need somewhere to show.
    pullRequests: !(offersGit && folderIsRepo) && visible.branch,
    // A plain folder that tracks repositories is not asked to become one itself.
    git:
      offersGit &&
      props.activeProjectName !== undefined &&
      (folderIsRepo || (!tracksFolders && taskFolder === null)) &&
      (visible.gitActions || (visible.changes && folderIsRepo)),
    // Also for a project that tracks nothing: a thread can change a submodule.
    repositories: offersGit && density !== "essential" && visible.repositories,
  };
  const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
    environment: show.environment ? (
      <BranchToolbar
        layout="panel"
        panelSection="workspace"
        availableEnvironments={props.availableEnvironments}
        {...(props.onEnvironmentChange ? { onEnvironmentChange: props.onEnvironmentChange } : {})}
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
        <Suspense fallback={null}>
          <ProjectScriptsControl
            environmentId={props.environmentId}
            displayMode="panel"
            scripts={props.activeProjectScripts}
            {...(t3FileScripts !== undefined ? { fileScripts: t3FileScripts } : {})}
            {...(onT3FileRefresh !== undefined ? { onActionsMenuOpen: onT3FileRefresh } : {})}
            preferredScriptId={props.preferredScriptId}
            onRunScript={props.onRunProjectScript}
            onAddScript={props.onAddProjectScript}
            onUpdateScript={props.onUpdateProjectScript}
            onDeleteScript={props.onDeleteProjectScript}
          />
        </Suspense>
      ) : null,
    branch:
      show.branch || show.pullRequests ? (
        <>
          {show.branch ? (
            <BranchToolbar layout="panel" panelSection="branch" {...branchToolbarProps} />
          ) : null}
          {show.pullRequests ? (
            <>
              <ThreadDetailsThreadPrRows
                threadRef={activeThreadRef}
                project={project}
                composerTarget={props.composerDraftTarget}
              />
              <ThreadDetailsThreadIssueRows threadRef={activeThreadRef} />
            </>
          ) : null}
        </>
      ) : null,
    git:
      show.git && props.gitCwd ? (
        <Suspense fallback={null}>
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
        </Suspense>
      ) : null,
    repositories: show.repositories ? (
      <Suspense fallback={null}>
        <ThreadRepositorySections
          environmentId={props.environmentId}
          threadId={props.threadId}
          projectId={props.projectId}
          isServerThread={props.isServerThread}
          threadCwd={props.gitCwd}
          taskFolder={taskFolder}
          reachesTracked={props.worktreePath === null ? tracksFolders : taskFolder !== null}
          onTaskFolderChange={onTaskFolderChange}
          explainsEmpty={!folderIsRepo}
          showActions={visible.gitActions}
        />
      </Suspense>
    ) : null,
    servers:
      density === "full" && !props.draftId && visible.servers ? (
        <Suspense fallback={null}>
          <ThreadServersPanel environmentId={props.environmentId} threadId={props.threadId} />
        </Suspense>
      ) : null,
    automations:
      density === "full" && !props.draftId && visible.automations ? (
        <Suspense fallback={null}>
          <ThreadAutomationsPanel environmentId={props.environmentId} threadId={props.threadId} />
        </Suspense>
      ) : null,
    relationships:
      density === "full" && !props.draftId && (visible.lineage || visible.sideChats) ? (
        <Suspense fallback={null}>
          <ThreadRelationshipsPanel
            environmentId={props.environmentId}
            threadId={props.threadId}
            showLineage={visible.lineage}
            showSideChats={visible.sideChats}
          />
        </Suspense>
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
    <div className="group/details-items">
      <ThreadDetailsBlocks order={order} blocks={blocks} density={density} />

      {/* Shown only when no section above has content, so an emptied card can be refilled. */}
      <div className="p-2 group-has-[[data-thread-details-block]:not(:empty)]/details-items:hidden">
        <ThreadDetailsControl
          size="xs"
          variant="ghost"
          part="row"
          panel
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenMenu({ x: rect.left, y: rect.bottom });
          }}
        >
          <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
            <T>Choose what to show</T>
          </span>
        </ThreadDetailsControl>
      </div>
    </div>
  );
});

export const ThreadDetailsPanel = memo(function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const t3File = useT3ProjectFileState(
    props.environmentId,
    props.activeProjectScripts && visible.scripts ? props.gitCwd : null,
  );
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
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

  return (
    <>
      <ThreadDetailsCard
        threadRef={activeThreadRef}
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
        {(density) => (
          <ThreadDetailsPanelBody
            panelProps={props}
            density={density}
            visible={visible}
            order={order}
            activeThreadRef={activeThreadRef}
            project={project}
            tracksFolders={tracksFolders}
            taskFolder={taskFolder}
            onTaskFolderChange={taskFolderQuery.refresh}
            folderIsRepo={folderIsRepo}
            offersGit={offersGit}
            t3FileScripts={t3File.scripts}
            onT3FileRefresh={t3File.refresh}
            onOpenMenu={setMenuPosition}
          />
        )}
      </ThreadDetailsCard>

      <Menu open={menuPosition !== null} onOpenChange={(open) => !open && setMenuPosition(null)}>
        <MenuPopup
          anchor={
            menuPosition
              ? {
                  getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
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
});
