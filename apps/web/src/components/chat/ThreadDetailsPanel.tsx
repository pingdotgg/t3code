import type { EditorId } from "@t3tools/contracts";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ProjectId } from "@t3tools/contracts";
import type { ProjectScript } from "@t3tools/contracts";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import type { ThreadId } from "@t3tools/contracts";
import { ProjectLabel } from "../ProjectLabel";
import type { BranchToolbarHandle } from "../BranchToolbar";
import type { ProjectScriptActionResult } from "../ProjectScriptsControl";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { WorkspaceRecoveryControl } from "./WorkspaceRecoveryControl";
import { useProject, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { useDiffPanelStore } from "../../diffPanelStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { useThreadTerminalActions } from "../terminal/useThreadTerminalActions";
import { RepositoryDetails, RepositorySummary } from "./RepositoryDetails";
import { BranchIssuesPanel } from "./BranchIssuesPanel";
import { GroupedBranchIssuesPanel } from "./GroupedBranchIssuesPanel";
import { BranchIssueAssociationProvider } from "./branchIssueAssociation";

import { isScratchProject } from "@t3tools/client-runtime/state/projects";

import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { type EnvMode, type EnvironmentOption } from "../BranchToolbar.logic";
import { BranchToolbar } from "../BranchToolbar";
import GitActionsControl from "../GitActionsControl";
import ProjectScriptsControl from "../ProjectScriptsControl";
import { useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { ThreadServersPanel } from "./ThreadServersPanel";
import { ThreadDetailsContext, ThreadDetailsUsage } from "./ThreadDetailsUsage";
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
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadDetailsThreadIssueRows } from "./ThreadDetailsIssueRows";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import { cn } from "../../lib/utils";
import { SlidersHorizontalIcon, LayersIcon } from "lucide-react";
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
  branchToolbarRef?: Ref<BranchToolbarHandle>;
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
  machineLocked?: boolean;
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
  return (
    <BranchIssueAssociationProvider key={`${props.environmentId}:${props.threadId}`}>
      <ThreadDetailsPanelContents {...props} />
    </BranchIssueAssociationProvider>
  );
}

function ThreadDetailsPanelContents(props: ThreadDetailsPanelProps) {
  const t = useUiTranslation();
  const showTerminalButton = useClientSettings((settings) => settings.showRepositoryTerminalButton);
  const project = useProject({ environmentId: props.environmentId, projectId: props.projectId });
  const thread = useQuietThreadShell({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const workspace = thread?.workspace;
  const configuredRoots = (
    thread?.workspaceConfiguration ?? project?.workspaceConfig
  )?.roots.filter((root) => root.defaultSelected);
  const primaryResourceId = workspace?.bindings.find(
    (binding) => binding.rootId === workspace.primaryRootId,
  )?.resourceId;
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const issuesPlacement = useClientSettings((settings) => settings.branchIssuesPlacement);
  const showIssues = visible.issues && !(props.draftId && props.envMode === "worktree");
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const t3File = useT3ProjectFileState(
    props.environmentId,
    props.activeProjectScripts && visible.scripts ? props.gitCwd : null,
  );
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const terminals = useThreadTerminalActions(workspace ? null : activeThreadRef);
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
  const scratch =
    serverConfig !== undefined &&
    project !== null &&
    isScratchProject(project, serverConfig.scratchWorkspaceRoot);
  const offersGit =
    props.gitCwd !== null && serverConfig !== undefined && project !== null && !scratch;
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
    machineLocked: props.machineLocked ?? props.envLocked,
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
        const selection = event.currentTarget.ownerDocument.getSelection();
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
          // The inline toolbar also owns composer controls while the duplicate strip is hidden.
          environment:
            (density === "full" || props.branchToolbarRef !== undefined) && visible.environment,
          workspace: density === "full" && visible.workspace,
          openIn:
            visible.openIn &&
            ((density !== "essential" && props.showOpenInPicker) ||
              (showTerminalButton && props.gitCwd !== null)),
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
        const runContextProps = {
          layout: "panel",
          availableEnvironments: props.availableEnvironments,
          ...(props.onEnvironmentChange ? { onEnvironmentChange: props.onEnvironmentChange } : {}),
          autoEnvironmentLabel: props.autoEnvironmentLabel,
          onAutoEnvironment: props.onAutoEnvironment,
          ...branchToolbarProps,
          // Workspace modes follow the composer's rule, not this folder's own status.
          showGitControls: props.offersWorkspaceModes,
        } satisfies ComponentProps<typeof BranchToolbar>;
        const showWorkspace =
          show.workspace && (!props.envLocked || !show.environment || !offersGit);
        const editorInMachineRow = scratch && show.environment;
        const scripts =
          show.scripts && props.activeProjectScripts ? (
            <ProjectScriptsControl
              environmentId={props.environmentId}
              displayMode="panel"
              overflow
              showScriptIcon
              scripts={props.activeProjectScripts}
              repositories={project?.workspaceConfig?.roots}
              fileScripts={t3File.scripts}
              onActionsMenuOpen={t3File.refresh}
              preferredScriptId={props.preferredScriptId}
              onRunScript={props.onRunProjectScript}
              onAddScript={props.onAddProjectScript}
              onUpdateScript={props.onUpdateProjectScript}
              onDeleteScript={props.onDeleteProjectScript}
            />
          ) : null;
        const editor =
          show.openIn && !workspace ? (
            <OpenInPicker
              keybindings={props.keybindings}
              environmentId={props.environmentId}
              availableEditors={props.availableEditors}
              openInCwd={props.gitCwd}
              enableShortcut={props.openInShortcutEnabled}
              displayMode="panel"
              overflow
              canOpenTerminal={terminals.canWrite()}
              onOpenTerminal={
                showTerminalButton && props.gitCwd
                  ? () => {
                      if (!props.gitCwd) return;
                      const launched = terminals.launchTerminal({
                        location: {
                          cwd: props.gitCwd,
                          worktreePath: props.worktreePath,
                        },
                        place: (terminalId) =>
                          useRightPanelStore.getState().openTerminal(activeThreadRef, terminalId),
                      });
                      if (launched) void launched.result;
                    }
                  : undefined
              }
            />
          ) : null;
        const showSummary =
          !workspace &&
          offersGit &&
          folderIsRepo &&
          props.gitCwd !== null &&
          (show.branch || show.git || Boolean(editor));
        const summaryGit =
          showSummary && show.git
            ? {
                showActions: visible.gitActions,
                showChanges: visible.changes,
                gitCwd: props.gitCwd,
                name: props.activeProjectName ?? "",
                workspaceMutationId: props.workspaceMutationId,
                activeThreadRef,
                ...(props.draftId ? { draftId: props.draftId } : {}),
                ...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {}),
              }
            : null;
        const summaryActions = summaryGit?.showActions ? (
          <GitActionsControl {...summaryGit} inlinePart="actions" />
        ) : null;
        const summary =
          showSummary && props.gitCwd !== null ? (
            <RepositorySummary
              name={props.activeProjectName ?? project?.title ?? props.gitCwd}
              path={props.gitCwd}
              changes={
                summaryGit?.showChanges ? (
                  <GitActionsControl {...summaryGit} inlinePart="changes" />
                ) : null
              }
              editor={editor}
              {...(show.branch
                ? {
                    branch: (
                      <BranchToolbar
                        layout="panel"
                        panelSection="branch"
                        panelBranchActions={summaryActions}
                        {...(props.branchToolbarRef ? { ref: props.branchToolbarRef } : {})}
                        {...branchToolbarProps}
                      />
                    ),
                  }
                : { actions: summaryActions })}
            />
          ) : null;
        const showMultiRepoSummary =
          !workspace && configuredRoots !== undefined && configuredRoots.length > 1;
        const showEnvironmentRow =
          Boolean(workspace && props.activeProjectName) ||
          show.environment ||
          Boolean(scripts) ||
          Boolean(editorInMachineRow && editor);
        const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
          environment:
            showMultiRepoSummary || showEnvironmentRow ? (
              <div className="flex min-w-0 flex-col">
                {showMultiRepoSummary ? (
                  <div
                    className={cn(
                      "min-w-0 px-2.5 pt-1.5 pb-2 text-xs/5 text-muted-foreground",
                      (showEnvironmentRow || showWorkspace) &&
                        "mb-1 border-b border-border/65 pb-2.5",
                    )}
                  >
                    <p data-privacy="project" className="break-words font-medium text-foreground">
                      {configuredRoots.map((root) => root.alias).join(" · ")}
                    </p>
                    <p className="mt-1">
                      {t(
                        props.envMode === "worktree"
                          ? "Creates one worktree per repository. The task starts when all repositories are ready."
                          : "This task uses all configured repositories in their current directories.",
                      )}
                    </p>
                  </div>
                ) : null}
                {showEnvironmentRow ? (
                  <div className="flex min-w-0 items-center pe-1">
                    {workspace && props.activeProjectName ? (
                      <div className="flex min-w-0 flex-1 items-center gap-2 ps-2.5 text-sm font-semibold">
                        <LayersIcon className="size-4 shrink-0" aria-hidden />
                        <span className="truncate">
                          <ProjectLabel name={props.activeProjectName} />
                        </span>
                      </div>
                    ) : null}
                    {show.environment ? (
                      <div
                        className={cn(
                          "min-w-0",
                          workspace && props.activeProjectName ? "max-w-[45%]" : "flex-1",
                        )}
                      >
                        <BranchToolbar
                          {...runContextProps}
                          panelSection="machine"
                          panelMenuAlign={workspace ? "end" : "start"}
                          badgeWorkspaceMode={!showWorkspace}
                        />
                      </div>
                    ) : null}
                    {scripts}
                    {editorInMachineRow ? editor : null}
                  </div>
                ) : null}
              </div>
            ) : null,
          workspace: showWorkspace ? (
            <BranchToolbar
              {...runContextProps}
              panelSection="workspace"
              machineRowHidden={!show.environment}
            />
          ) : null,
          openIn: summary || editorInMachineRow ? null : editor,
          scripts: null,
          branch:
            !workspace &&
            (summary ||
              show.pullRequests ||
              (props.gitCwd && showIssues && issuesPlacement === "inline")) ? (
              <>
                {summary}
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
                {!workspace && props.gitCwd && showIssues && issuesPlacement === "inline" ? (
                  <div className="space-y-1">
                    <BranchIssuesPanel
                      environmentId={props.environmentId}
                      cwd={props.gitCwd}
                      projectId={props.projectId}
                      {...(props.isServerThread ? { threadId: props.threadId } : {})}
                    />
                  </div>
                ) : null}
              </>
            ) : null,
          git:
            !summary && !workspace && show.git && props.gitCwd ? (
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
          repositories: workspace ? (
            <>
              {workspace.resources.map((resource) => (
                <RepositoryDetails
                  key={`${workspace.id}:${resource.id}`}
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  workspace={workspace}
                  resource={resource}
                  openInOptions={{
                    keybindings: props.keybindings,
                    availableEditors: props.availableEditors,
                    enableShortcut:
                      props.openInShortcutEnabled && resource.id === primaryResourceId,
                  }}
                  showOpenInPicker={show.openIn}
                  showBranch={visible.branch}
                  showActions={visible.gitActions}
                  showChanges={visible.changes}
                  onOpenChanges={() => {
                    useDiffPanelStore.getState().selectRepository(activeThreadRef, resource.id);
                    props.onOpenChanges?.();
                  }}
                />
              ))}
              {visible.branch ? <ThreadDetailsThreadIssueRows threadRef={activeThreadRef} /> : null}
            </>
          ) : show.repositories ? (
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
            !props.draftId && visible.automations && density === "full" ? (
              <ThreadAutomationsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
              />
            ) : null,
          relationships:
            !props.draftId && (visible.lineage || visible.sideChats) && density === "full" ? (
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
            <ThreadDetailsUsage environmentId={props.environmentId} {...props.usage} />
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
              <div className="border-t border-border/60 p-2 empty:hidden">
                {showIssues && issuesPlacement === "separate" ? (
                  <GroupedBranchIssuesPanel
                    key={`${props.environmentId}:${props.threadId}`}
                    environmentId={props.environmentId}
                    cwds={
                      workspace
                        ? workspace.resources.map((resource) => resource.checkoutRoot)
                        : props.gitCwd
                          ? [props.gitCwd]
                          : []
                    }
                    {...(workspace
                      ? {
                          repositoryNames: new Map(
                            workspace.resources.map((resource) => [
                              resource.checkoutRoot,
                              workspace.bindings
                                .filter((binding) => binding.resourceId === resource.id)
                                .map((binding) => binding.alias)
                                .join(" / ") || resource.name,
                            ]),
                          ),
                        }
                      : {})}
                    currentCwd={props.gitCwd}
                    projectId={props.projectId}
                    {...(props.isServerThread ? { threadId: props.threadId } : {})}
                  />
                ) : null}
              </div>
              {thread?.workspaceConfiguration &&
              (workspace !== undefined || thread.runtime?.status !== "preparing") ? (
                <WorkspaceRecoveryControl
                  key={`${props.environmentId}:${props.threadId}:${workspace?.id ?? "preparation"}`}
                  threadRef={activeThreadRef}
                  revisionId={workspace?.id ?? null}
                />
              ) : null}

              {/* Shown only when no section above has content, so an emptied card can be refilled.
                  `:not(:empty)` instead of `>*` makes WebKit restyle the page for each added icon. */}
              <div className="p-2 group-has-[[data-thread-details-block]>*]/details-items:hidden">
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
                    {t("Choose what to show")}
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
