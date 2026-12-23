import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  type ReviewBranchCommitsResult,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type RunId,
} from "@t3tools/contracts";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  FileCheckIcon,
  FileDiffIcon,
  FolderGit2Icon,
  HistoryIcon,
  TriangleAlertIcon,
  ChevronRightIcon,
} from "lucide-react";

import * as Schema from "effect/Schema";
import { memo, type MouseEvent, useContext, useEffect, useRef, useState } from "react";
import { useCodeViewFileReveal } from "./diffs/useCodeViewFileReveal";
import { useCodeViewScrollRestore } from "./diffs/useCodeViewScrollRestore";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { useFileContextMenuHandler } from "../fileContextMenu";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  joinDiffFilePath,
  openDiffFilePrimaryAction,
  resolveDiffPathForWorkspace,
} from "../diffFileActions";
import { toolCallDiff } from "../lib/toolCallDiff";
import { useCheckpointDiff, useTurnItemDetail } from "~/state/queries";
import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  type DiffPanelSelection,
  resolveToolCallDiffTarget,
  selectThreadBranchBaseRef,
  selectThreadGitRepositoryPath,
  selectThreadDiffPanelSelection,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "../diffPanelStore";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { ChatMarkdownAssetImage } from "./chat/ChatMarkdownMedia";
import { workspaceAssetResource } from "./files/filePreviewMode";
import { useHideTestFiles } from "./diffs/useHideTestFiles";
import { useRenderedAppearance } from "../hooks/useTheme";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  buildFileDiffEntries,
  getDiffCollapseIconClassName,
  getDiffLineStat,
  getRenderablePatch,
  getRenderablePatchSections,
  useDiffThemeName,
  resolveFileDiffPath,
} from "../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";
import {
  areAllDiffFilesCollapsed,
  toggleAllDiffFiles,
  withNewFilesFolded,
} from "../lib/diffCollapse";
import { LIVE_REFRESH_MIN_INTERVAL_MS, useLiveRefresh } from "../hooks/useLiveRefresh";
import {
  useProject,
  useThreadCheckpointSummaries,
  useQuietThreadShell,
  useQuietThreadVisibleTurnItems,
  useQuietThreadProjection,
} from "../state/entities";
import { useClientSettings } from "../hooks/useSettings";
import { useNowMinute } from "../hooks/useNowMinute";
import { formatRelativeTimeLabel, formatShortTimestamp } from "../timestampFormat";
import { DiffFilePathCopyButton } from "./DiffFilePathCopyButton";
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from "./DiffPanelShell";
import { PanelEmptyState } from "./PanelEmptyState";
import { useDiffWorkerPool, useDiffWorkerPoolReady } from "./DiffWorkerPoolProvider";
import { AnnotatableCodeView, type AnnotatableCodeViewHandle } from "./diffs/AnnotatableCodeView";
import { DiffFileTree } from "./diffs/DiffFileTree";
import { FileExplorerPane } from "./files/FileExplorerPane";
import { DiffViewControls } from "./diffs/DiffViewControls";
import { diffFileTreeEntries } from "./diffs/diffFileTree.logic";
import { getDiffHeaderClickAction } from "./diffs/diffHeaderClick";
import { Button, InlineButton } from "./ui/button";
import { PanelFrame } from "./ui/panel-frame";
import { Switch } from "./ui/switch";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
} from "./ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { serverEnvironment } from "../state/server";
import { reviewEnvironment } from "../state/review";
import { filesystemEnvironment } from "../state/filesystem";
import { vcsEnvironment } from "../state/vcs";
import { buildBaseRefChoices, filterBaseRefChoices } from "../lib/baseRefChoices";
import { createGitDiffFileContentsLoader } from "../lib/diffFileContents";

import { observeIntersection } from "~/lib/observeIntersection";
import { useReviewFilePatches } from "./diffs/useReviewFilePatches";
import { DiffFileLoadingBoundary } from "./diffs/DiffFileLoadingBoundary";
import { DiffFileStatus } from "./diffs/DiffFileStatus";
import { projectCommitUrl } from "@t3tools/client-runtime/change-request-links";
import {
  isRelativePathInsideFolder,
  repositorySectionForPath,
  threadChangedRepositories,
  threadGitRepositories,
  turnDiffSections,
  type TurnDiffSection,
} from "@t3tools/client-runtime/state/thread-repositories";
import { useOpenLink } from "../browser/useOpenLink";
import { Text } from "./ui/text";
import { DiffReviewTray } from "./diffs/DiffReviewTray";
import {
  DiffFileBasename,
  DiffFileChangeIcon,
  DiffFileHeaderStat,
  diffHeaderTitlePath,
} from "./diffs/DiffFileHeaderParts";

type DiffThemeType = "light" | "dark";
const AUTOMATIC_BASE_REF = "__automatic_base_ref__";
const ALL_REPOSITORIES = "__all_repositories__";
const THREAD_FOLDER = "__thread_folder__";
const NO_GIT_REPOSITORIES: ReturnType<typeof threadChangedRepositories> = Object.freeze([]);
const NO_TURN_DIFF_SECTIONS: ReadonlyArray<TurnDiffSection> = [];
const EMPTY_FILE_TREE_ENTRIES: ReturnType<typeof diffFileTreeEntries> = [];
const DIFF_FILE_TREE_STORAGE_KEY = "t3code.diffFileTreeOpen";

const EMPTY_COLLAPSED_DIFF_FILE_KEYS: ReadonlySet<string> = new Set();

// The diff view calls its header slots again for every file whenever the panel renders;
// memo keeps a file's header from rendering again while its own props are unchanged.
const DiffFileCollapseToggle = memo(function DiffFileCollapseToggle({
  filePath,
  fileKey,
  collapsed,
  iconClassName,
  needsLoad,
  onToggle,
  onLoadFile,
}: {
  filePath: string;
  fileKey: string;
  collapsed: boolean;
  iconClassName: string;
  needsLoad: boolean;
  onToggle: (fileKey: string) => void;
  onLoadFile: (filePath: string) => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-micro"
          variant="ghost"
          className="-ms-0.5"
          aria-label={
            collapsed ? gt`Expand ${{ path: filePath }}` : gt`Collapse ${{ path: filePath }}`
          }
          aria-expanded={!collapsed}
          ref={(node) => {
            if (!node || !needsLoad) return;
            return observeIntersection(
              node,
              (entry) => {
                if (entry.isIntersecting) onLoadFile(filePath);
              },
              { rootMargin: "600px" },
            );
          }}
          data-diff-file-key={fileKey}
          onClick={(event) => {
            event.stopPropagation();
            onToggle(fileKey);
          }}
        />
      }
      label={collapsed ? gt`Expand diff` : gt`Collapse diff`}
    >
      {collapsed ? (
        <ChevronRightIcon className={cn("size-4", iconClassName)} />
      ) : (
        <ChevronDownIcon className={cn("size-4", iconClassName)} />
      )}
    </SharedTooltipTrigger>
  );
});

const DiffFileHeaderSuffix = memo(function DiffFileHeaderSuffix({
  filePath,
  workspaceRoot,
  hasStat,
  error,
  truncated,
  onRetry,
}: {
  filePath: string;
  workspaceRoot: string | undefined;
  hasStat: boolean;
  error: boolean;
  truncated: boolean;
  onRetry: (path: string) => void;
}) {
  return (
    <>
      <span data-diff-copy-path className="inline-flex">
        <DiffFilePathCopyButton filePath={filePath} workspaceRoot={workspaceRoot} />
      </span>
      {hasStat && (error || truncated) ? (
        <DiffFileStatus error={error} retry={() => onRetry(filePath)} />
      ) : null}
    </>
  );
});

function useRetainedScopedValue<T>(
  scopeKey: string | null,
  value: T | null,
  retain: boolean,
): T | null {
  const [retained, setRetained] = useState<{ readonly scopeKey: string; readonly value: T } | null>(
    null,
  );
  if (
    scopeKey !== null &&
    value !== null &&
    (retained?.scopeKey !== scopeKey || retained.value !== value)
  ) {
    setRetained({ scopeKey, value });
  } else if (
    retained !== null &&
    (scopeKey === null || (value === null && retained.scopeKey !== scopeKey))
  ) {
    setRetained(null);
  }
  if (value !== null) return value;
  return retain && scopeKey !== null && retained?.scopeKey === scopeKey ? retained.value : null;
}

interface DiffPanelProps {
  mode?: DiffPanelMode;
  /** The composer comments go to; without one (a threadless surface) there are none. */
  composerDraftTarget?: ScopedThreadRef | DraftId | undefined;
  workspaceMutationId: string | null;
  visible: boolean;
  /**
   * The thread whose changes to show. A chat beside others in the layout
   * passes its own; unset follows the route, as a lone thread view does.
   */
  threadRef?: ScopedThreadRef | null | undefined;
  /** With no thread to follow (a threadless surface), the project checkout whose changes to show. */
  projectRef?: ScopedProjectRef | null | undefined;
  /** With no project either, the folder whose changes to show: the server's home. */
  folder?: string | null | undefined;
}

export default function DiffPanel({
  mode = "inline",
  composerDraftTarget,
  workspaceMutationId,
  visible,
  threadRef: explicitThreadRef,
  projectRef,
  folder,
}: DiffPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const now = useNowMinute();
  const settings = useClientSettings((settings) => ({
    diffFilesCollapsed: settings.diffFilesCollapsed,
    diffIgnoreWhitespace: settings.diffIgnoreWhitespace,
    diffLayout: settings.diffLayout,
    timestampFormat: settings.timestampFormat,
    wordWrap: settings.wordWrap,
  }));
  const diffLayout = settings.diffLayout;
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? settings.wordWrap;
  const diffIgnoreWhitespace =
    useDiffPanelSessionStore((state) => state.ignoreWhitespace) ?? settings.diffIgnoreWhitespace;
  const [fileTreeOpen, setFileTreeOpen] = useLocalStorage(
    DIFF_FILE_TREE_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const [hideTestFiles, setHideTestFiles] = useHideTestFiles();
  const [baseRefQuery, setBaseRefQuery] = useState("");
  const [baseRefPickerOpen, setBaseRefPickerOpen] = useState(false);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  // The open commit menu keeps the list it opened with, so rows do not move under the pointer.
  const [openCommitMenu, setOpenCommitMenu] = useState<ReviewBranchCommitsResult | null>(null);
  // The comments written here since the review tray was last dismissed, for its one-press Undo.
  // Tied to the draft they went into, so switching threads does not carry a batch across.
  const composerDraftKey =
    composerDraftTarget === undefined
      ? ""
      : typeof composerDraftTarget === "string"
        ? composerDraftTarget
        : scopedThreadKey(composerDraftTarget);
  const [reviewBatch, setReviewBatch] = useState<{
    draftKey: string;
    commentIds: ReadonlyArray<string>;
  } | null>(null);
  const reviewBatchIds = reviewBatch?.draftKey === composerDraftKey ? reviewBatch.commentIds : [];
  const addToReviewBatch = (commentId: string) =>
    setReviewBatch((current) => ({
      draftKey: composerDraftKey,
      commentIds:
        current?.draftKey === composerDraftKey ? [...current.commentIds, commentId] : [commentId],
    }));
  const dismissReviewBatch = () => setReviewBatch(null);

  const urlThreadRef = useThreadRouteRef();
  const threadRef = explicitThreadRef === undefined ? urlThreadRef : explicitThreadRef;
  const activeThreadId = threadRef?.threadId ?? null;
  const threadShell = useQuietThreadShell(threadRef);
  // A new thread has no server thread yet; its draft names the checkout to diff.
  const draftThread = useComposerDraftStore((store) =>
    threadRef === null && typeof composerDraftTarget === "string"
      ? store.getDraftSession(composerDraftTarget)
      : null,
  );
  const projectEnvironmentId = projectRef?.environmentId ?? null;
  const projectCheckoutId = projectRef?.projectId ?? null;
  const folderEnvironmentId = folder ? (threadRef?.environmentId ?? null) : null;
  // A project's own checkout, or a folder, stands in for a thread's; it has no turns.
  const projectCheckout =
    projectEnvironmentId !== null && projectCheckoutId !== null
      ? { environmentId: projectEnvironmentId, projectId: projectCheckoutId, worktreePath: null }
      : folder && folderEnvironmentId !== null
        ? { environmentId: folderEnvironmentId, projectId: null, worktreePath: folder }
        : null;
  const activeThread = threadShell ?? draftThread ?? projectCheckout;
  const panelThreadRef =
    threadRef ??
    (draftThread ? scopeThreadRef(draftThread.environmentId, draftThread.threadId) : null);
  const fileAccess = useFilesystemReadAccess(activeThread?.environmentId ?? null, messages);
  const { canReadFiles } = fileAccess;
  const activeProjectId = activeThread?.projectId ?? null;
  const activeProject = useProject(
    activeThread && activeProjectId
      ? {
          environmentId: activeThread.environmentId,
          projectId: activeProjectId,
        }
      : null,
  );
  const activeCwd = activeThread?.worktreePath ?? activeProject?.workspaceRoot;
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(activeThread?.environmentId ?? null),
  );
  const onFileContextMenu = useFileContextMenuHandler(activeThread?.environmentId ?? null);
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeThread?.environmentId ?? null,
    serverConfig?.availableEditors ?? [],
  );
  const getDiffFileContents = useAtomCommand(reviewEnvironment.diffFileContents);
  const atomRegistry = useContext(RegistryContext);
  const gitStatusScopeKey =
    activeThread !== null && activeThread !== undefined && activeCwd != null
      ? JSON.stringify([activeThread.environmentId, activeCwd])
      : null;
  const gitStatusQuery = useEnvironmentQuery(
    visible && activeThread !== null && activeThread !== undefined && activeCwd != null
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: activeCwd },
        })
      : null,
  );
  const gitStatusData = useRetainedScopedValue(gitStatusScopeKey, gitStatusQuery.data, !visible);
  const activeRepositoryRoot =
    gitStatusData?.workingTree.rootPath ??
    (activeThread?.worktreePath ? undefined : activeProject?.repositoryIdentity?.rootPath);
  const storedDiffSelection = useDiffPanelStore((state) =>
    selectThreadDiffPanelSelection(state, panelThreadRef),
  );
  const threadFolderIsRepo = gitStatusData?.isRepo ?? true;
  // The checkout the Git scopes read: the thread's folder, or a repository the thread changed.
  // A plain folder has no history of its own, so it starts on the latest one changed.
  const repositoryStructure = useQuietThreadProjection(threadRef);
  const tracksFolders = (activeProject?.trackedFolders?.length ?? 0) > 0;
  const threadWorktreePath = activeThread?.worktreePath ?? null;
  // Unchanged repositories are listed too: work done outside a turn only shows in these scopes.
  const taskFolderScopeKey =
    tracksFolders && activeThread != null && threadWorktreePath !== null
      ? JSON.stringify([activeThread.environmentId, threadWorktreePath])
      : null;
  const taskFolderQuery = useEnvironmentQuery(
    visible && tracksFolders && activeThread != null && threadWorktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: activeThread.environmentId,
          input: { worktreePath: threadWorktreePath },
        })
      : null,
  );
  const taskFolderData = useRetainedScopedValue(taskFolderScopeKey, taskFolderQuery.data, !visible);
  const projectFoldersScopeKey =
    tracksFolders && activeThread != null && threadWorktreePath === null
      ? JSON.stringify([activeThread.environmentId, activeThread.projectId])
      : null;
  const projectFoldersQuery = useEnvironmentQuery(
    visible &&
      tracksFolders &&
      activeThread != null &&
      activeThread.projectId !== null &&
      threadWorktreePath === null
      ? filesystemEnvironment.listFolders({
          environmentId: activeThread.environmentId,
          input: { projectId: activeThread.projectId },
        })
      : null,
  );
  const projectFoldersData = useRetainedScopedValue(
    projectFoldersScopeKey,
    projectFoldersQuery.data,
    !visible,
  );
  const gitRepositories = threadGitRepositories({
    changed:
      repositoryStructure === null
        ? NO_GIT_REPOSITORIES
        : threadChangedRepositories(repositoryStructure.projection),
    taskFolder: taskFolderData?.taskFolder ?? null,
    folders: projectFoldersData?.folders ?? null,
    threadCwd: activeCwd ?? null,
  });
  const gitRepositoryPath = useDiffPanelStore((state) =>
    selectThreadGitRepositoryPath(state, panelThreadRef),
  );
  const savedGitRepository = gitRepositories.find(
    (repository) => repository.repositoryPath === gitRepositoryPath,
  );
  // Until the listing names the saved repository, reading the thread folder would show its history.
  const gitRepositoryResolving =
    gitRepositoryPath !== null &&
    savedGitRepository === undefined &&
    (taskFolderQuery.isPending || projectFoldersQuery.isPending);
  const gitRepository =
    savedGitRepository ?? (threadFolderIsRepo ? null : (gitRepositories[0] ?? null));
  const gitCwd = gitRepositoryResolving ? null : (gitRepository?.cwd ?? activeCwd);
  const isGitRepo = threadFolderIsRepo || gitRepository !== null;
  const turnDiffSummaries = useThreadCheckpointSummaries(projectCheckout ? null : threadRef);
  const orderedTurnDiffSummaries = turnDiffSummaries.toSorted((left, right) => {
    if (left.checkpointTurnCount !== right.checkpointTurnCount) {
      return right.checkpointTurnCount - left.checkpointTurnCount;
    }
    return right.completedAt.localeCompare(left.completedAt);
  });
  const latestTurn = orderedTurnDiffSummaries[0];
  const hasRepositoryChanges = turnDiffSummaries.some(
    (summary) => summary.repositories !== undefined,
  );
  // A plain folder holding tracked repositories has no branch or working tree of its own; every
  // way into the panel lands on its latest turn.
  const turnDiffsOnly = !isGitRepo && hasRepositoryChanges;
  const rememberedBaseRef = useDiffPanelStore((state) =>
    selectThreadBranchBaseRef(state, panelThreadRef),
  );
  const diffSelection: DiffPanelSelection =
    latestTurn !== undefined &&
    (storedDiffSelection.kind === "latest-turn" ||
      (turnDiffsOnly &&
        storedDiffSelection.kind !== "turn" &&
        storedDiffSelection.kind !== "tool-call"))
      ? { kind: "turn", turnId: latestTurn.runId, filePath: null, revealRequestId: 0 }
      : storedDiffSelection.kind === "latest-turn"
        ? { kind: "branch", baseRef: rememberedBaseRef }
        : storedDiffSelection;
  const toolCallSelection = diffSelection.kind === "tool-call" ? diffSelection : null;
  // Turn and git diffs name files from the repository root; a tool call's diff names them as
  // its provider recorded them, absolute or relative to the workspace.
  const diffPathRepositoryRoot = toolCallSelection ? undefined : activeRepositoryRoot;
  const isGitSelection =
    diffSelection.kind === "branch" ||
    diffSelection.kind === "unstaged" ||
    diffSelection.kind === "commit";
  const toolCallItems = useQuietThreadVisibleTurnItems(toolCallSelection ? threadRef : null);
  const toolCallTarget =
    toolCallSelection && threadRef
      ? {
          ...resolveToolCallDiffTarget(toolCallSelection, toolCallItems),
          environmentId: threadRef.environmentId,
        }
      : null;
  const toolCallScopeKey = toolCallTarget
    ? JSON.stringify([
        toolCallTarget.environmentId,
        toolCallTarget.threadId,
        toolCallTarget.itemId,
        toolCallTarget.revision,
      ])
    : null;
  const toolCallDetail = useTurnItemDetail(visible ? toolCallTarget : null);
  const toolCallItem = useRetainedScopedValue(
    toolCallScopeKey,
    toolCallDetail.data?.item ?? null,
    toolCallDetail.error === null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rewrites the persisted diff store selection to the latest turn when the selected turn disappears
  useEffect(() => {
    if (!threadRef || storedDiffSelection.kind !== "turn") return;
    useDiffPanelStore.getState().reconcileTurnSelection(
      threadRef,
      orderedTurnDiffSummaries.map((summary) => summary.runId),
    );
  }, [storedDiffSelection, orderedTurnDiffSummaries, threadRef]);

  // A side chat's or subagent's tool call lives on its own thread, whose runs the parent lacks.
  const toolCallThread = useQuietThreadProjection(
    toolCallSelection && threadRef && toolCallSelection.threadId !== threadRef.threadId
      ? scopeThreadRef(threadRef.environmentId, toolCallSelection.threadId)
      : null,
  );
  const runRolledBack = (
    thread: EnvironmentThreadStructure | null,
    runId: RunId | null | undefined,
  ) =>
    thread?.projection.runs.some((run) => run.id === runId && run.status === "rolled_back") ??
    false;
  const toolCallRolledBack =
    toolCallSelection !== null &&
    (runRolledBack(toolCallThread ?? repositoryStructure, toolCallItem?.runId) ||
      (repositoryStructure?.projection.subagents.some(
        (subagent) =>
          subagent.childThreadId === toolCallSelection.threadId &&
          runRolledBack(repositoryStructure, subagent.runId),
      ) ??
        false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rewrites the persisted diff store selection when a rewind discards the selected tool call
  useEffect(() => {
    if (!threadRef || !toolCallRolledBack) return;
    useDiffPanelStore.getState().selectGitScope(threadRef, "branch");
  }, [toolCallRolledBack, threadRef]);

  const selectedRunId = diffSelection.kind === "turn" ? diffSelection.turnId : null;
  const selectedGitScope =
    diffSelection.kind === "unstaged" || diffSelection.kind === "commit"
      ? diffSelection.kind
      : "branch";
  const selectedCommitSha = diffSelection.kind === "commit" ? diffSelection.sha : null;
  const selectedBaseRef =
    diffSelection.kind === "branch" || diffSelection.kind === "commit"
      ? diffSelection.baseRef
      : null;
  const selectedFilePath = diffSelection.kind === "turn" ? (diffSelection.filePath ?? null) : null;
  const selectedFileRevealRequestId =
    diffSelection.kind === "turn" ? diffSelection.revealRequestId : 0;
  const selectedTurn =
    selectedRunId === null
      ? undefined
      : (orderedTurnDiffSummaries.find((summary) => summary.runId === selectedRunId) ??
        orderedTurnDiffSummaries[0]);
  const selectedCheckpointTurnCount = selectedTurn?.checkpointTurnCount;
  const reviewSectionId = toolCallSelection
    ? `tool-call:${toolCallSelection.threadId}:${toolCallSelection.itemId}`
    : selectedTurn
      ? `turn:${selectedTurn.runId}`
      : selectedCommitSha !== null
        ? `commit:${selectedCommitSha}`
        : selectedGitScope;
  const collapseScopeKey = panelThreadRef
    ? `${panelThreadRef.environmentId}:${panelThreadRef.threadId}:${reviewSectionId}`
    : null;
  const codeViewMountKey = collapseScopeKey ?? reviewSectionId;
  const selectedCheckpointRange =
    typeof selectedCheckpointTurnCount === "number"
      ? {
          fromTurnCount: Math.max(0, selectedCheckpointTurnCount - 1),
          toTurnCount: selectedCheckpointTurnCount,
        }
      : null;
  const checkpointDiffScopeKey =
    (isGitRepo || hasRepositoryChanges) &&
    selectedTurn !== undefined &&
    activeThread &&
    selectedCheckpointRange
      ? JSON.stringify([
          activeThread.environmentId,
          activeThreadId,
          selectedTurn.runId,
          selectedCheckpointRange.fromTurnCount,
          selectedCheckpointRange.toTurnCount,
          diffIgnoreWhitespace,
        ])
      : null;
  const activeCheckpointDiff = useCheckpointDiff(
    {
      environmentId: activeThread?.environmentId ?? null,
      threadId: activeThreadId,
      fromTurnCount: selectedCheckpointRange?.fromTurnCount ?? null,
      toTurnCount: selectedCheckpointRange?.toTurnCount ?? null,
      ignoreWhitespace: diffIgnoreWhitespace,
      cacheScope: selectedTurn ? `turn:${selectedTurn.runId}` : null,
    },
    { enabled: visible && (isGitRepo || hasRepositoryChanges) && selectedTurn !== undefined },
  );
  const checkpointDiffData = useRetainedScopedValue(
    checkpointDiffScopeKey,
    activeCheckpointDiff.data,
    activeCheckpointDiff.error === null,
  );
  const branchDiffPreviewScopeKey =
    canReadFiles && isGitSelection && activeThread && gitCwd
      ? JSON.stringify([
          activeThread.environmentId,
          panelThreadRef?.threadId ?? null,
          gitCwd,
          selectedBaseRef,
          selectedCommitSha,
          selectedGitScope,
          diffIgnoreWhitespace,
        ])
      : null;
  const branchDiffPreviewInput =
    visible && canReadFiles && isGitSelection && activeThread && gitCwd
      ? {
          cwd: gitCwd,
          ...(selectedBaseRef ? { baseRef: selectedBaseRef } : {}),
          ...(selectedCommitSha !== null ? { commitSha: selectedCommitSha } : {}),
          ignoreWhitespace: diffIgnoreWhitespace,
          metadataOnly: true,
          ...(selectedCommitSha === null
            ? {
                sourceKind:
                  selectedGitScope === "unstaged"
                    ? ("working-tree" as const)
                    : ("branch-range" as const),
              }
            : {}),
        }
      : undefined;
  const canRefreshGitDiff = isGitRepo && isGitSelection && activeThread != null && gitCwd != null;
  // The repository the preview reads; the same query as the thread folder's when they match.
  const gitCwdStatusQuery = useEnvironmentQuery(
    branchDiffPreviewInput && selectedCommitSha === null && activeThread && gitCwd
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const statusRevision =
    selectedGitScope === "unstaged"
      ? workingTreeStatusRevision(gitCwdStatusQuery.data)
      : branchChangesStatusRevision(gitCwdStatusQuery.data);
  // Read under the workspace mutation id so mutations made while hidden still refetch on show.
  const branchDiffPreviewAtom =
    branchDiffPreviewInput && activeThread
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId: activeThread.environmentId,
            input: branchDiffPreviewInput,
          }),
          canRefreshGitDiff ? workspaceMutationId : undefined,
          statusRevision === undefined ? {} : { detail: statusRevision },
        )
      : null;
  const branchDiffPreview = useEnvironmentQuery(branchDiffPreviewAtom, messages);
  // Keep the last loaded preview for this scope while hidden so AnnotatableCodeView stays mounted.
  const preview = useRetainedScopedValue(
    branchDiffPreviewScopeKey,
    branchDiffPreview.data,
    branchDiffPreview.error === null,
  );
  const previewDataUpdatedAt =
    useRetainedScopedValue(
      branchDiffPreviewScopeKey,
      branchDiffPreview.data !== null ? branchDiffPreview.dataUpdatedAt : null,
      branchDiffPreview.error === null,
    ) ?? 0;
  const workerPoolReady = useDiffWorkerPoolReady(useDiffWorkerPool());
  const branchDiffPreviewIsPending = useEnvironmentQueryRefresh(branchDiffPreviewAtom).isPending;
  const branchCommitsQuery = useEnvironmentQuery(
    visible && scopeMenuOpen && isGitRepo && canReadFiles && activeThread && gitCwd
      ? reviewEnvironment.branchCommits({
          environmentId: activeThread.environmentId,
          input: {
            cwd: gitCwd,
            ...(rememberedBaseRef ? { baseRef: rememberedBaseRef } : {}),
          },
        })
      : null,
    messages,
  );
  const branchCommits = openCommitMenu ?? branchCommitsQuery.data;
  const activeThreadRefreshKey = panelThreadRef
    ? `${panelThreadRef.environmentId}:${panelThreadRef.threadId}`
    : null;

  const selectedGitSource = preview?.sources.find(
    (source) =>
      source.kind ===
      (selectedGitScope === "unstaged"
        ? "working-tree"
        : selectedGitScope === "commit"
          ? "commit"
          : "branch-range"),
  );
  const comparisonHeadRef =
    selectedGitSource?.headRef ??
    (gitRepository === null ? gitStatusData?.refName : null) ??
    "HEAD";
  const comparisonBaseRef =
    selectedGitSource?.baseRef ??
    selectedBaseRef ??
    gt({ context: "compare against the default base ref" })`Automatic`;
  const selectedCommitSubject =
    selectedCommitSha !== null && selectedGitSource?.headRef === selectedCommitSha
      ? selectedGitSource.commitSubject
      : undefined;
  const selectedGitScopeLabel =
    selectedCommitSha !== null
      ? (selectedCommitSubject ?? gt`Commit ${{ sha: selectedCommitSha.slice(0, 7) }}`)
      : selectedGitScope === "unstaged"
        ? gt`Working tree`
        : gt`Branch changes`;
  const selectedTurnLabel = gt`Turn ${{ count: selectedCheckpointTurnCount ?? "?" }}`;
  const selectedScopeLabel = toolCallSelection
    ? gt`Tool call`
    : selectedRunId === null
      ? selectedCommitSha !== null
        ? (selectedCommitSubject ?? gt({ context: "a git commit" })`Commit`)
        : selectedGitScopeLabel
      : selectedTurn?.runId === latestTurn?.runId
        ? gt`Latest turn`
        : selectedTurnLabel;
  const reviewSectionTitle = toolCallSelection
    ? gt`Tool call`
    : selectedTurn
      ? selectedTurnLabel
      : selectedGitScopeLabel;
  const headerCommitSha = selectedRunId === null ? selectedCommitSha : null;
  // The project's remote is the thread folder's; another repository's commits are not on it.
  const commitLinkIdentity =
    gitRepository === null && !gitRepositoryResolving ? activeProject?.repositoryIdentity : null;
  const selectedCommitUrl =
    headerCommitSha !== null ? projectCommitUrl(commitLinkIdentity, headerCommitSha) : null;
  const openLink = useOpenLink(threadRef);
  // A SHA link goes to the code host; it must not route back into this pane's commit selection.
  const openCommitUrl = (event: MouseEvent<HTMLElement>, url: string) => {
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1)
      return;
    event.preventDefault();
    void openLink(url, { event });
  };
  const refreshPreviewQuery = branchDiffPreview.refresh;
  const refreshDiffFromUserAction = () => {
    if (activeThread && branchDiffPreviewInput) {
      reviewEnvironment.markDiffPreviewUserRefresh(atomRegistry, {
        environmentId: activeThread.environmentId,
        input: branchDiffPreviewInput,
      });
    }
    refreshPreviewQuery();
  };

  const threadFolderName = activeProject?.title ?? gt`Project folder`;
  const gitDiff = selectedGitSource?.diff;

  const toolCallPreview =
    toolCallSelection && toolCallItem?.type === "file_change"
      ? toolCallDiff(toolCallItem, activeCwd, messages)
      : null;
  const turnSections =
    selectedTurn && checkpointDiffData
      ? turnDiffSections(checkpointDiffData, threadFolderName)
      : NO_TURN_DIFF_SECTIONS;
  // Sections only matter when a repository changed; otherwise the turn has its one patch.
  const repositorySections = turnSections.some((section) => section.repositoryPath !== null)
    ? turnSections
    : NO_TURN_DIFF_SECTIONS;
  const repositoryFilter =
    diffSelection.kind === "turn" ? (diffSelection.repository ?? null) : null;
  const selectedSection =
    repositorySections.find((section) => section.key === repositoryFilter) ?? null;
  const shownSections = selectedSection ? [selectedSection] : repositorySections;
  const selectedPatch = toolCallSelection
    ? toolCallPreview?.patch
    : selectedTurn
      ? shownSections.length > 0
        ? shownSections.map((section) => section.diff).join("\n")
        : checkpointDiffData?.diff
      : gitDiff;
  const isSelectedPatchTruncated =
    toolCallPreview?.truncated === true ||
    (isGitSelection && selectedGitSource?.truncated === true) ||
    (!toolCallSelection &&
      selectedTurn !== undefined &&
      selectedPatch?.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER) === true);
  const selectedPatchQuery = toolCallSelection
    ? toolCallDetail
    : selectedTurn
      ? activeCheckpointDiff
      : branchDiffPreview;
  const selectedPatchData = toolCallSelection
    ? toolCallItem
    : selectedTurn
      ? checkpointDiffData
      : preview;
  const isLoadingSelectedPatch =
    selectedPatchQuery.isPending &&
    (selectedPatchData === null ||
      (isGitSelection && preview?.incomplete === true && selectedGitSource?.files?.length === 0));
  const selectedPatchError = toolCallSelection
    ? toolCallDetail.error
    : selectedTurn
      ? activeCheckpointDiff.error
      : branchDiffPreview.error;
  const selectedPatchLoadingLabel = toolCallSelection
    ? gt`Loading tool call diff...`
    : selectedTurn
      ? gt`Loading checkpoint diff...`
      : selectedGitScope === "unstaged"
        ? gt`Loading uncommitted changes...`
        : selectedGitScope === "commit"
          ? gt`Loading commit...`
          : gt`Loading changes...`;
  const hasResolvedPatch = typeof selectedPatch === "string";
  const hasNoNetChanges =
    hasResolvedPatch &&
    selectedPatch.trim().length === 0 &&
    !preview?.incomplete &&
    (!selectedGitSource?.patchesDeferred || selectedGitSource.files?.length === 0);
  const lazySource =
    isGitSelection &&
    (selectedGitSource?.truncated || selectedGitSource?.patchesDeferred) &&
    selectedGitSource.files?.length
      ? selectedGitSource
      : null;
  const renderablePatch =
    shownSections.length > 0
      ? getRenderablePatchSections(shownSections, `diff-panel:${resolvedTheme}`)
      : getRenderablePatch(
          lazySource ? undefined : selectedPatch,
          `diff-panel:${resolvedTheme}`,
          {
            compactPartialHunkOffsets: isGitSelection,
            ...(toolCallSelection ? { ignoreWhitespace: diffIgnoreWhitespace } : {}),
          },
          messages,
        );
  const recordedToolCallFileCount =
    toolCallSelection && toolCallItem?.type === "file_change"
      ? (toolCallItem.changes?.length ?? 0)
      : 0;
  const omittedToolCallFiles =
    renderablePatch?.kind === "files"
      ? Math.max(0, recordedToolCallFileCount - renderablePatch.files.length)
      : 0;
  const fileStats = new Map(lazySource?.files?.map((file) => [file.path, file]));
  const currentLoadDiffFiles =
    isGitSelection && activeThread && preview && selectedGitSource && canReadFiles
      ? createGitDiffFileContentsLoader(getDiffFileContents, {
          environmentId: activeThread.environmentId,
          cwd: preview.cwd,
          sourceKind: selectedGitSource.kind,
          baseRef: selectedGitSource.baseRef,
          headRef: selectedGitSource.headRef,
          cacheKey: selectedGitSource.diffHash,
        })
      : undefined;
  const loadDiffFiles: FileDiffContentsLoader = useStableCallback(async (fileDiff) => {
    if (!currentLoadDiffFiles) {
      throw new Error(gt`Diff file contents are unavailable for this selection.`);
    }
    return currentLoadDiffFiles(fileDiff);
  });
  const canSelectBranchBase = canReadFiles && canRefreshGitDiff && selectedGitScope === "branch";
  const branchRefsCwd = preview?.cwd ?? gitCwd;
  const branchRefsTarget =
    visible && baseRefPickerOpen && canSelectBranchBase && activeThread && branchRefsCwd
      ? { environmentId: activeThread.environmentId, cwd: branchRefsCwd }
      : null;
  const localBranchRefs = useEnvironmentQuery(
    branchRefsTarget
      ? vcsEnvironment.listRefs({
          environmentId: branchRefsTarget.environmentId,
          input: {
            cwd: branchRefsTarget.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "local",
            ...(baseRefQuery.trim().length > 0 ? { query: baseRefQuery.trim() } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const remoteBranchRefs = useEnvironmentQuery(
    branchRefsTarget
      ? vcsEnvironment.listRefs({
          environmentId: branchRefsTarget.environmentId,
          input: {
            cwd: branchRefsTarget.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "remote",
            ...(baseRefQuery.trim().length > 0 ? { query: baseRefQuery.trim() } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const baseRefChoices = buildBaseRefChoices(
    localBranchRefs.data?.refs.filter((ref) => ref.name !== comparisonHeadRef) ?? [],
    remoteBranchRefs.data?.refs ?? [],
  );
  const matchingBaseRefChoices = filterBaseRefChoices(baseRefChoices, baseRefQuery);
  const valueForBaseRefChoice = (choice: (typeof baseRefChoices)[number]) =>
    selectedBaseRef && selectedBaseRef === choice.remote?.name
      ? selectedBaseRef
      : (choice.local?.name ?? choice.remote?.name ?? choice.id);
  const baseRefChoiceByItem = new Map(
    baseRefChoices.map((choice) => [valueForBaseRefChoice(choice), choice]),
  );
  const baseRefItems = [AUTOMATIC_BASE_REF, ...baseRefChoiceByItem.keys()];
  const filteredBaseRefItems = [
    ...(baseRefQuery.trim().length === 0 ? [AUTOMATIC_BASE_REF] : []),
    ...matchingBaseRefChoices.map(valueForBaseRefChoice),
  ];
  const {
    isPending: areFilePatchesPending,
    fileStates,
    retry,
    requestFile,
    renderableFiles,
    remainingFileCount,
    loadNextFiles,
  } = useReviewFilePatches({
    enabled: visible,
    environmentId: activeThread?.environmentId,
    cwd: preview?.cwd,
    source: lazySource,
    baseRef:
      selectedCommitSha !== null ? selectedBaseRef : (lazySource?.baseRef ?? selectedBaseRef),
    ignoreWhitespace: diffIgnoreWhitespace,
    theme: resolvedTheme,
    previewInput: branchDiffPreviewInput,
    preview: renderablePatch,
  });
  const refreshBranchDiffPreview = refreshPreviewQuery;
  const diffRefreshKey = `diff:${activeThreadRefreshKey ?? ""}`;

  // The panel stays mounted while hidden, and edits made outside T3 Code bump no mutation id, so
  // showing it revalidates the diff; that also stands in for focus events missed while hidden.
  // A git diff is too costly to repeat on a timer nobody asked for. A diff read within the floor,
  // such as a mutation's refetch while hidden, already counts as that revalidation.
  useLiveRefresh(
    branchDiffPreview.data !== null && !branchDiffPreview.isPending
      ? () => {
          // A read that began after this render, as a thread switch's, is that revalidation.
          if (branchDiffPreviewIsPending()) return false;
          if (Date.now() - branchDiffPreview.dataUpdatedAt < LIVE_REFRESH_MIN_INTERVAL_MS) {
            return false;
          }
          refreshBranchDiffPreview();
          return true;
        }
      : null,
    {
      enabled: visible && canReadFiles && canRefreshGitDiff,
      key: diffRefreshKey,
      intervalMs: null,
      refreshOnShow: true,
    },
  );

  const isRefreshingDiff = branchDiffPreview.isPending || areFilePatchesPending;
  const repeatedStatPaths = new Set<string>();
  if (lazySource) {
    const seenPaths = new Set<string>();
    for (const file of renderableFiles) {
      const path = resolveFileDiffPath(file);
      if (seenPaths.has(path)) repeatedStatPaths.add(path);
      seenPaths.add(path);
    }
  }
  const pathOccurrences = new Map<string, number>();
  const renderableFileEntries = buildFileDiffEntries(renderableFiles).map((entry) => {
    if (!isGitSelection) return entry;
    const { fileDiff } = entry;
    // Metadata's change type can be missing or differ from the patch's; key each path's identity by path.
    const pathKey = JSON.stringify([fileDiff.prevName ?? fileDiff.name, fileDiff.name]);
    const occurrence = pathOccurrences.get(pathKey) ?? 0;
    pathOccurrences.set(pathKey, occurrence + 1);
    return { ...entry, fileKey: `${pathKey}:${occurrence}` };
  });
  const diffFileKeys = renderableFileEntries.map((file) => file.fileKey);
  const testFileCount = renderableFiles.filter((file) =>
    isTestChangedFile(resolveFileDiffPath(file)),
  ).length;
  // Hiding is display-only: lazy loading indexes into the full list. A requested file stays visible.
  const isFileShown = (file: FileDiffMetadata) => {
    const path = resolveFileDiffPath(file);
    return !hideTestFiles || path === selectedFilePath || !isTestChangedFile(path);
  };
  const shownFileEntries = renderableFileEntries.filter(({ fileDiff }) => isFileShown(fileDiff));
  const shownFileKeys = shownFileEntries.map((file) => file.fileKey);
  const defaultCollapsedDiffFileKeys =
    !toolCallSelection && settings.diffFilesCollapsed
      ? new Set(diffFileKeys)
      : EMPTY_COLLAPSED_DIFF_FILE_KEYS;
  const storedCollapsedDiffFileKeys = useDiffPanelSessionStore((state) =>
    collapseScopeKey ? state.collapsedFileKeysByScopeKey[collapseScopeKey] : undefined,
  );
  const knownDiffFileKeys = useDiffPanelSessionStore((state) =>
    collapseScopeKey ? state.knownFileKeysByScopeKey[collapseScopeKey] : undefined,
  );
  const collapsedDiffFileKeys = withNewFilesFolded(
    storedCollapsedDiffFileKeys,
    knownDiffFileKeys,
    defaultCollapsedDiffFileKeys,
  );
  const updateCollapsedDiffFiles = (
    update: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => {
    if (!collapseScopeKey) return;
    useDiffPanelSessionStore
      .getState()
      .updateCollapsedFileKeys(
        collapseScopeKey,
        diffFileKeys,
        defaultCollapsedDiffFileKeys,
        update,
      );
  };
  const renderLoadingBoundary = () =>
    remainingFileCount > 0 ? (
      <DiffFileLoadingBoundary load={loadNextFiles} count={remainingFileCount} />
    ) : null;
  const codeViewFiles = shownFileEntries.map(({ fileDiff, fileKey, fileVersion }) => ({
    fileDiff,
    filePath: resolveFileDiffPath(fileDiff),
    fileKey,
    fileVersion,
    collapsed:
      collapsedDiffFileKeys.has(fileKey) || fileDiff.cacheKey?.endsWith(":pending") === true,
  }));
  const pendingFiles = renderableFiles.filter(
    (file) => file.cacheKey?.endsWith(":pending") && isFileShown(file),
  );
  const allDiffFilesCollapsed = areAllDiffFilesCollapsed(shownFileKeys, collapsedDiffFileKeys);
  const fileTreeEntries = fileTreeOpen
    ? diffFileTreeEntries(shownFileEntries.map((entry) => entry.fileDiff))
    : EMPTY_FILE_TREE_ENTRIES;
  const codeViewReveal = useCodeViewFileReveal();
  // Lazy files that sat above the saved position load again only when asked for.
  const codeViewScroll = useCodeViewScrollRestore(
    collapseScopeKey,
    !isRefreshingDiff && remainingFileCount === 0,
    remainingFileCount > 0 ? loadNextFiles : null,
  );
  const attachCodeView = useStableCallback((handle: AnnotatableCodeViewHandle | null) => {
    codeViewScroll.attach(handle);
    codeViewReveal.attach(handle);
  });
  const flushCodeView = useStableCallback(() => {
    codeViewScroll.flush();
    codeViewReveal.flush();
  });
  const revealDiffFile = (filePath: string) => {
    const index = renderableFileEntries.findIndex(
      (candidate) => resolveFileDiffPath(candidate.fileDiff) === filePath,
    );
    const file = renderableFileEntries[index];
    if (!file) return false;
    codeViewScroll.discard();
    updateCollapsedDiffFiles((current) => {
      const next = new Set(current);
      next.delete(file.fileKey);
      return next;
    });
    if (lazySource) requestFile(filePath);
    codeViewReveal.request(file.fileKey);
    return true;
  };

  // A file another view asked to reveal (a chat diff link): retried as the diff loads until it
  // holds the file, then not again until a new request, so it does not undo what the user did since.
  const externalRevealRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals an externally requested file in the diff viewer, retrying as the diff DOM loads
  useEffect(() => {
    if (!selectedFilePath) {
      externalRevealRef.current = null;
      return;
    }
    const key = JSON.stringify([collapseScopeKey, selectedFilePath, selectedFileRevealRequestId]);
    if (externalRevealRef.current === key) return;
    if (revealDiffFile(selectedFilePath)) {
      externalRevealRef.current = key;
    }
  }, [collapseScopeKey, selectedFilePath, selectedFileRevealRequestId, revealDiffFile]);

  // A tracked repository's file is named from the thread's folder; on disk it belongs to the
  // repository's own folder, which may sit outside the thread's.
  const repositoryFileTarget = (filePath: string) => {
    // A Git scope of a repository lists paths from that repository's folder.
    if (isGitSelection && gitRepository !== null) {
      const folder = workspaceRelativeFilePath(gitRepository.cwd, activeCwd);
      // A leading `~` reads as the home folder and a POSIX backslash as a separator.
      const readable = folder !== null && !folder.startsWith("~") && !folder.includes("\\");
      const threadPath = !readable ? null : folder === "." ? filePath : `${folder}/${filePath}`;
      return {
        path: filePath,
        // A path the file action would refuse (a POSIX folder named `a:repo`) opens in the editor.
        threadPath:
          threadPath !== null &&
          resolveDiffPathForWorkspace({
            filePath: threadPath,
            workspaceRoot: activeCwd,
            repositoryRoot: undefined,
          }) !== null
            ? threadPath
            : null,
        cwd: gitRepository.cwd,
      };
    }
    const match = repositorySectionForPath(repositorySections, filePath);
    if (match === null) return null;
    return {
      path: match.path,
      threadPath: isRelativePathInsideFolder(match.section.relativePath) ? filePath : null,
      cwd: selectedTurn?.repositories?.find(
        (repository) => repository.repositoryPath === match.section.repositoryPath,
      )?.cwd,
    };
  };
  // Only uncommitted and branch changes end at the working tree, the one version that can be shown.
  const workingTreeImagePath = (filePath: string) => {
    if (
      !isGitSelection ||
      selectedCommitSha !== null ||
      !activeCwd ||
      !isWorkspaceImagePreviewPath(filePath)
    ) {
      return null;
    }
    if (gitRepository !== null) return joinDiffFilePath(gitRepository.cwd, filePath);
    const workspacePath = resolveDiffPathForWorkspace({
      filePath,
      workspaceRoot: activeCwd,
      repositoryRoot: activeRepositoryRoot,
    });
    return workspacePath === null ? null : joinDiffFilePath(activeCwd, workspacePath);
  };
  const imagePreviewPath = (fileDiff: FileDiffMetadata) => {
    const filePath = resolveFileDiffPath(fileDiff);
    return fileDiff.hunks.length === 0 &&
      fileDiff.type !== "deleted" &&
      workingTreeImagePath(filePath) !== null
      ? filePath
      : null;
  };
  const renderImagePreview = (filePath: string) => {
    const absolutePath = workingTreeImagePath(filePath);
    if (!panelThreadRef || !activeCwd || absolutePath === null) return null;
    const resource = workspaceAssetResource({
      kind: "workspace-file",
      threadRef: panelThreadRef,
      draft: threadRef === null,
      workspaceRoot: activeCwd,
      absolutePath,
    });
    return resource._tag === "workspace-file" ||
      resource._tag === "media-file" ||
      resource._tag === "draft-workspace-file" ? (
      <div className="flex justify-center p-3">
        <ChatMarkdownAssetImage
          environmentId={panelThreadRef.environmentId}
          resource={resource}
          alt={filePath}
          workspaceRoot={activeCwd}
          // A binary change keeps the same diff metadata, and a draft has no mutation id: follow
          // each diff fetch so Refresh diff also re-reads the image.
          workspaceMutationId={`${workspaceMutationId ?? ""}:${previewDataUpdatedAt}`}
        />
      </div>
    ) : null;
  };
  const openDiffFile = (filePath: string) => {
    const repositoryFile = repositoryFileTarget(filePath);
    openDiffFilePrimaryAction({
      // The file viewer reads below the thread's folder; a repository outside it opens in the editor.
      threadRef: repositoryFile?.threadPath === null ? null : panelThreadRef,
      filePath:
        repositoryFile === null ? filePath : (repositoryFile.threadPath ?? repositoryFile.path),
      activeCwd: repositoryFile?.threadPath === null ? repositoryFile.cwd : activeCwd,
      repositoryRoot: repositoryFile ? undefined : diffPathRepositoryRoot,
      openInEditor: (targetPath, options) => {
        void (async () => {
          const result = await openInPreferredEditor(targetPath, options);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            console.warn("Failed to open diff file in editor.", {
              operation: "open-diff-file",
              ...(threadRef
                ? {
                    environmentId: threadRef.environmentId,
                    threadId: threadRef.threadId,
                  }
                : {}),
              ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
            });
          }
        })();
      },
    });
  };
  const toggleDiffFileCollapsed = useStableCallback((fileKey: string) => {
    const file = renderableFileEntries.find((file) => file.fileKey === fileKey);
    if (lazySource && file) requestFile(resolveFileDiffPath(file.fileDiff));
    const pending = file?.fileDiff.cacheKey?.endsWith(":pending") === true;
    updateCollapsedDiffFiles((current) => {
      const next = new Set(current);
      if (pending || next.has(fileKey)) {
        next.delete(fileKey);
      } else {
        next.add(fileKey);
      }
      return next;
    });
  });
  const setDiffFileCollapsed = useStableCallback((fileKey: string, collapsed: boolean) => {
    updateCollapsedDiffFiles((current) => {
      if (current.has(fileKey) === collapsed) return current;
      const next = new Set(current);
      if (collapsed) next.add(fileKey);
      else next.delete(fileKey);
      return next;
    });
  });

  const toggleDiffFileCollapse = () => {
    codeViewScroll.discard();
    updateCollapsedDiffFiles((current) => toggleAllDiffFiles(shownFileKeys, current));
  };

  const selectTurn = (runId: RunId) => {
    if (!threadRef) return;
    useDiffPanelStore.getState().selectTurn(threadRef, runId);
  };
  const selectGitScope = (scope: "branch" | "unstaged") => {
    if (!panelThreadRef) return;
    useDiffPanelStore.getState().selectGitScope(panelThreadRef, scope);
  };
  const selectBranchBaseRef = (baseRef: string | null) => {
    if (!panelThreadRef) return;
    useDiffPanelStore.getState().selectBranchBaseRef(panelThreadRef, baseRef);
  };
  const selectGitRepository = (value: string) => {
    const nextPath = value === THREAD_FOLDER ? null : value;
    if (nextPath === (gitRepository?.repositoryPath ?? null)) return;
    if (panelThreadRef) useDiffPanelStore.getState().selectGitRepository(panelThreadRef, nextPath);
    // A commit or base ref of the repository being left means nothing in the next one.
    if (selectedCommitSha === null && rememberedBaseRef === null) return;
    selectBranchBaseRef(null);
    if (selectedGitScope === "unstaged") selectGitScope("unstaged");
  };
  const selectedTurnValue = selectedTurn ? `turn:${selectedTurn.runId}` : "";
  const selectedCommitValue = selectedCommitSha !== null ? `commit:${selectedCommitSha}` : "";
  const selectedScopeValue = toolCallSelection
    ? ""
    : selectedRunId === null
      ? selectedCommitValue || selectedGitScope
      : selectedTurn?.runId === latestTurn?.runId
        ? "latest"
        : selectedTurnValue;
  const selectRepository = (key: string) => {
    if (!threadRef || !selectedTurn) return;
    useDiffPanelStore
      .getState()
      .selectTurnRepository(threadRef, selectedTurn.runId, key === ALL_REPOSITORIES ? null : key);
  };
  const selectScopeValue = (value: string) => {
    if (value === "unstaged" || value === "branch") {
      selectGitScope(value);
      useDiffPanelStore.getState().setDefaultScope(value);
    } else if (value === selectedCommitValue) {
      selectGitScope("branch");
    } else if (value.startsWith("commit:")) {
      if (panelThreadRef) {
        useDiffPanelStore
          .getState()
          .selectCommit(
            panelThreadRef,
            value.slice("commit:".length),
            gitRepository?.repositoryPath ?? null,
          );
      }
    } else if (value === "latest") {
      if (latestTurn) selectTurn(latestTurn.runId);
      useDiffPanelStore.getState().setDefaultScope("latest-turn");
    } else {
      const turn = orderedTurnDiffSummaries.find((summary) => `turn:${summary.runId}` === value);
      if (turn) selectTurn(turn.runId);
    }
  };

  const scopeCrumb = (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      <DropdownMenu
        onOpenChange={(open) => {
          setScopeMenuOpen(open);
          if (!open) setOpenCommitMenu(null);
        }}
      >
        <DropdownMenuTrigger
          render={<Button size="xs" variant="ghost" />}
          className={cn(
            headerCommitSha === null ? "shrink-0" : "min-w-0 shrink",
            repositorySections.length > 0 && "min-w-14 shrink",
          )}
          title={selectedScopeLabel}
          aria-label={gt`Diff scope: ${{ scope: selectedScopeLabel }}`}
          data-workspace-focus-default
        >
          <span className="truncate" dir={textDirection(selectedScopeLabel)}>
            {selectedScopeLabel}
          </span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        {headerCommitSha !== null ? (
          selectedCommitUrl ? (
            <SharedTooltipTrigger
              render={
                <InlineButton
                  tone="muted"
                  className="shrink-0"
                  render={<a href={selectedCommitUrl} target="_blank" rel="noopener noreferrer" />}
                  onClick={(event) => openCommitUrl(event, selectedCommitUrl)}
                />
              }
              label={selectedCommitUrl}
            >
              <Text variant="meta" mono>
                {headerCommitSha.slice(0, 7)}
              </Text>
            </SharedTooltipTrigger>
          ) : (
            <span className="shrink-0 font-mono text-meta text-muted-foreground">
              {headerCommitSha.slice(0, 7)}
            </span>
          )
        ) : null}
        <DropdownMenuContent align="start" className="w-49">
          <DropdownMenuRadioGroup value={selectedScopeValue} onValueChange={selectScopeValue}>
            {turnDiffsOnly ? null : (
              <>
                <DropdownMenuRadioItem value="unstaged" closeOnClick>
                  <span>
                    <T>Working tree</T>
                  </span>
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="branch" closeOnClick>
                  <span>
                    <T>Branch changes</T>
                  </span>
                </DropdownMenuRadioItem>
              </>
            )}
            <DropdownMenuRadioItem value="latest" closeOnClick>
              <span>
                <T>Latest turn</T>
              </span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          {orderedTurnDiffSummaries.length > 0 || !turnDiffsOnly ? <DropdownMenuSeparator /> : null}
          {orderedTurnDiffSummaries.length > 0 ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <T context="agent turn">Turn</T>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-50">
                <DropdownMenuRadioGroup value={selectedTurnValue} onValueChange={selectScopeValue}>
                  {orderedTurnDiffSummaries.map((summary) => {
                    const turnCount = summary.checkpointTurnCount;
                    return (
                      <DropdownMenuRadioItem
                        key={summary.runId}
                        value={`turn:${summary.runId}`}
                        closeOnClick
                      >
                        <span className="flex items-center gap-2">
                          <span>
                            <T>
                              Turn <Var>{turnCount}</Var>
                            </T>
                          </span>
                          <span className="ml-auto text-meta tabular-nums text-muted-foreground">
                            {formatShortTimestamp(summary.completedAt, settings.timestampFormat)}
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          {turnDiffsOnly ? null : (
            <DropdownMenuSub
              onOpenChange={(open) => {
                setOpenCommitMenu(open ? (branchCommitsQuery.data ?? null) : null);
                if (!open || branchCommitsQuery.isPending) return;
                // The menu keeps the list it opened with; the refreshed one shows next time.
                branchCommitsQuery.refresh();
              }}
            >
              <DropdownMenuSubTrigger>
                <T>Commits</T>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 w-96">
                <DropdownMenuRadioGroup
                  value={selectedCommitValue}
                  onValueChange={selectScopeValue}
                >
                  {branchCommits?.commits.map((commit) => {
                    const commitUrl = projectCommitUrl(commitLinkIdentity, commit.sha);
                    return (
                      <div
                        key={commit.sha}
                        className={cn(
                          "flex items-center rounded-item hover:surface-selected-soft has-data-highlighted:surface-selected-soft has-focus-visible:surface-selected-soft [&_[data-checked]]:bg-transparent [&_[data-highlighted]]:bg-transparent",
                          selectedCommitSha === commit.sha && "surface-selected-soft",
                        )}
                      >
                        <SharedTooltipTrigger
                          render={
                            <DropdownMenuRadioItem
                              className="min-w-0 flex-1"
                              value={`commit:${commit.sha}`}
                              closeOnClick
                            />
                          }
                          label={commit.subject}
                          side="right"
                          className="max-w-80"
                        >
                          <span className="flex items-center gap-3">
                            <span
                              className="min-w-0 flex-1 truncate"
                              dir={textDirection(commit.subject)}
                            >
                              {commit.subject}
                            </span>
                            <span className="shrink-0 text-meta tabular-nums text-muted-foreground">
                              {formatRelativeTimeLabel(
                                commit.committedAt,
                                Date.parse(now),
                                messages,
                              )}
                            </span>
                          </span>
                        </SharedTooltipTrigger>
                        {commitUrl ? (
                          <DropdownMenuItem
                            className="shrink-0"
                            render={
                              <a
                                href={commitUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={gt`Open commit ${{ sha: commit.sha.slice(0, 7) }}`}
                              />
                            }
                            onClick={(event) => openCommitUrl(event, commitUrl)}
                          >
                            <span className="font-mono text-meta text-muted-foreground underline underline-offset-4">
                              {commit.sha.slice(0, 7)}
                            </span>
                          </DropdownMenuItem>
                        ) : (
                          <span className="shrink-0 px-2 font-mono text-meta text-muted-foreground">
                            {commit.sha.slice(0, 7)}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </DropdownMenuRadioGroup>
                {branchCommitsQuery.error ? (
                  <DropdownMenuItem disabled>{branchCommitsQuery.error}</DropdownMenuItem>
                ) : !canReadFiles ? (
                  <DropdownMenuItem disabled>
                    {fileAccess.isPending
                      ? gt`Checking file access...`
                      : (fileAccess.error ?? gt`This connection cannot read local diffs.`)}
                  </DropdownMenuItem>
                ) : branchCommits === null ? (
                  <DropdownMenuItem disabled>
                    <T>Loading commits...</T>
                  </DropdownMenuItem>
                ) : branchCommits.commits.length === 0 ? (
                  <DropdownMenuItem disabled>
                    <T>No commits on this branch.</T>
                  </DropdownMenuItem>
                ) : branchCommits.truncated ? (
                  <DropdownMenuItem disabled>
                    {gt`${plural(
                      { count: branchCommits.commits.length },
                      {
                        one: part`Showing latest ${{ count: branchCommits.commits.length }} commits`,
                        other: part`Showing latest ${{ count: branchCommits.commits.length }} commits`,
                      },
                    )}`}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {isGitSelection && gitRepositories.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="xs" variant="ghost-muted" />}
            className="min-w-14 max-w-48 shrink"
            aria-label={gt`Repository: ${{ name: gitRepository?.name ?? threadFolderName }}`}
          >
            <span className="truncate">{gitRepository?.name ?? threadFolderName}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 max-w-72">
            <DropdownMenuRadioGroup
              value={gitRepository?.repositoryPath ?? THREAD_FOLDER}
              onValueChange={selectGitRepository}
            >
              {threadFolderIsRepo ? (
                <DropdownMenuRadioItem value={THREAD_FOLDER} closeOnClick>
                  <span className="min-w-0 truncate">{threadFolderName}</span>
                </DropdownMenuRadioItem>
              ) : null}
              {gitRepositories.map((repository) => (
                <DropdownMenuRadioItem
                  key={repository.repositoryPath}
                  value={repository.repositoryPath}
                  closeOnClick
                >
                  <span className="min-w-0 truncate">{repository.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {repositorySections.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="xs" variant="ghost-muted" />}
            className="min-w-14 max-w-48 shrink"
            aria-label={gt`Repository: ${{ name: selectedSection?.name ?? gt`All repositories` }}`}
          >
            <span className="truncate">{selectedSection?.name ?? gt`All repositories`}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 max-w-72">
            <DropdownMenuRadioGroup
              value={selectedSection?.key ?? ALL_REPOSITORIES}
              onValueChange={selectRepository}
            >
              <DropdownMenuRadioItem value={ALL_REPOSITORIES} closeOnClick>
                <span>
                  <T>All repositories</T>
                </span>
              </DropdownMenuRadioItem>
              {repositorySections.map((section) => (
                <DropdownMenuRadioItem key={section.key} value={section.key} closeOnClick>
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="min-w-0 truncate">{section.name}</span>
                    {section.relativePath !== "" && section.relativePath !== section.name ? (
                      <span className="ml-auto min-w-0 truncate text-meta text-muted-foreground">
                        {section.relativePath}
                      </span>
                    ) : null}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {canSelectBranchBase && (
        <div
          className="flex min-w-16 max-w-full items-center gap-2 overflow-hidden text-meta text-muted-foreground"
          aria-label={gt`Comparing ${{ head: comparisonHeadRef }} against ${{ base: comparisonBaseRef }}`}
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="hidden min-w-[min(3rem,calc(100%-2.75rem))] items-center gap-2 overflow-hidden @xl/diff-toolbar:flex" />
              }
            >
              <span className="min-w-0 max-w-48 truncate">{comparisonHeadRef}</span>
              <ArrowRightIcon className="size-3.5 shrink-0 opacity-70" />
            </TooltipTrigger>
            <TooltipPopup side="top">{`${comparisonHeadRef} → ${comparisonBaseRef}`}</TooltipPopup>
          </Tooltip>
          <SharedTooltipTrigger
            render={<span aria-hidden className="hidden" />}
            label={`${comparisonHeadRef} → ${comparisonBaseRef}`}
          >
            <T>vs</T>
          </SharedTooltipTrigger>
          <Combobox
            items={baseRefItems}
            filteredItems={filteredBaseRefItems}
            value={selectedBaseRef ?? AUTOMATIC_BASE_REF}
            onOpenChange={(open) => {
              setBaseRefPickerOpen(open);
              if (!open) setBaseRefQuery("");
            }}
            onValueChange={(value) => {
              if (!value) return;
              selectBranchBaseRef(value === AUTOMATIC_BASE_REF ? null : value);
            }}
            autoHighlight
          >
            <ComboboxTrigger
              render={<Button variant="ghost-muted" size="xs" />}
              className="min-w-9 max-w-48 shrink"
              aria-label={gt`Change comparison target. Currently ${{ base: comparisonBaseRef }}`}
            >
              <span className="min-w-0 truncate font-normal">{comparisonBaseRef}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            </ComboboxTrigger>
            <ComboboxPopup
              align="start"
              className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden"
            >
              <ComboboxSearchInput
                placeholder={gt`Search refs...`}
                value={baseRefQuery}
                onChange={(event) => setBaseRefQuery(event.target.value)}
              />
              <div className="grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border ps-3 pe-6.5 pt-2 pb-1.5 text-micro text-muted-foreground">
                <span aria-hidden="true" />
                <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center">
                  <span>
                    <T context="git branch">Branch</T>
                  </span>
                  <span className="text-right">
                    <T context="git remote">Remote</T>
                  </span>
                </div>
              </div>
              <ComboboxEmpty>
                <T>No matching refs.</T>
              </ComboboxEmpty>
              <ComboboxList className="min-w-0 overflow-x-hidden" scrollAreaClassName="max-h-64">
                {(item: string) => {
                  if (item === AUTOMATIC_BASE_REF) {
                    return (
                      <ComboboxItem
                        key={AUTOMATIC_BASE_REF}
                        className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                        value={AUTOMATIC_BASE_REF}
                      >
                        <span className="block min-w-0 truncate">
                          <T context="compare against the default base ref">Automatic</T>
                        </span>
                      </ComboboxItem>
                    );
                  }
                  const choice = baseRefChoiceByItem.get(item);
                  if (!choice) return null;
                  const hasBoth = choice.local !== null && choice.remote !== null;
                  const useRemote = choice.remote?.name === item;
                  return (
                    <ComboboxItem
                      key={choice.id}
                      className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]"
                      value={item}
                    >
                      <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center overflow-hidden">
                        <span className="block min-w-0 truncate pe-2">{choice.label}</span>
                        {hasBoth ? (
                          <div
                            className="flex justify-end"
                            onClick={(event) => event.stopPropagation()}
                            onPointerDown={(event) => event.stopPropagation()}
                          >
                            <Switch
                              aria-label={gt`Use remote version of ${{ ref: choice.label }}`}
                              checked={useRemote}
                              className="[--thumb-size:--spacing(3)]"
                              onCheckedChange={(checked) => {
                                const nextRef = checked ? choice.remote?.name : choice.local?.name;
                                if (nextRef) selectBranchBaseRef(nextRef);
                              }}
                            />
                          </div>
                        ) : choice.remote ? (
                          <SharedTooltipTrigger
                            render={
                              <span className="flex justify-end text-muted-foreground">
                                <CheckIcon
                                  role="img"
                                  aria-label={gt`Remote only`}
                                  className="size-3"
                                />
                              </span>
                            }
                            label={<T>Remote only</T>}
                          />
                        ) : null}
                      </div>
                    </ComboboxItem>
                  );
                }}
              </ComboboxList>
            </ComboboxPopup>
          </Combobox>
        </div>
      )}
    </span>
  );
  const viewControls = (
    <DiffViewControls
      diffLayout={diffLayout}
      wordWrap={wordWrap}
      onWordWrapChange={setWordWrapOverride}
      ignoreWhitespace={diffIgnoreWhitespace}
      onIgnoreWhitespaceChange={(value) =>
        useDiffPanelSessionStore.getState().setIgnoreWhitespace(value)
      }
      hasFiles={diffFileKeys.length > 0}
      testFileCount={testFileCount}
      hideTestFiles={hideTestFiles}
      onHideTestFilesChange={setHideTestFiles}
      foldBelow="2xl"
      fileTreeOpen={fileTreeOpen}
      onFileTreeOpenChange={setFileTreeOpen}
      allFilesCollapsed={allDiffFilesCollapsed}
      onToggleAllFiles={toggleDiffFileCollapse}
      refresh={
        canRefreshGitDiff
          ? { refreshing: isRefreshingDiff, onRefresh: refreshDiffFromUserAction }
          : undefined
      }
    />
  );
  const headerRow = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-3 [-webkit-app-region:no-drag]">
        {scopeCrumb}
      </div>
      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        {viewControls}
      </div>
    </>
  );

  return (
    <DiffPanelShell mode={mode} header={headerRow}>
      {!activeThread ? (
        <PanelEmptyState
          icon={<FileDiffIcon />}
          title={gt`No thread selected`}
          description={gt`Pick a thread to see what its turns changed.`}
        />
      ) : !isGitRepo && !hasRepositoryChanges && !toolCallSelection ? (
        <PanelEmptyState
          icon={<FolderGit2Icon />}
          title={gt`Not a git repository`}
          description={gt`Diffs compare git checkpoints, so this folder has none to show.`}
        />
      ) : selectedRunId !== null && orderedTurnDiffSummaries.length === 0 ? (
        <PanelEmptyState
          icon={<HistoryIcon />}
          title={gt`No turns yet`}
          description={gt`Each finished turn's changes land here.`}
        />
      ) : isGitSelection && !canReadFiles ? (
        fileAccess.isPending ? (
          <DiffPanelLoadingState label={gt`Checking file access...`} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-5 text-center text-meta text-dim-foreground">
            {fileAccess.error ?? gt`This connection cannot read local diffs.`}
          </div>
        )
      ) : (
        <>
          <div
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
              // The notice takes the band under a pane header the diff scrolls under.
              ((isSelectedPatchTruncated && !lazySource) ||
                (preview?.incomplete && (selectedPatchError || !isLoadingSelectedPatch))) &&
                "pt-under-header *:[--surface-top-inset:0px]",
            )}
          >
            {preview?.incomplete && (selectedPatchError || !isLoadingSelectedPatch) && (
              <PanelFrame.Notice density="compact" render={<p />}>
                {selectedPatchError
                  ? gt`Showing tracked changes. Untracked changes could not be loaded. Refresh to retry.`
                  : gt`Showing tracked changes. Checking untracked files...`}
              </PanelFrame.Notice>
            )}
            {isSelectedPatchTruncated && !lazySource && (
              <PanelFrame.Notice density="compact" render={<p />}>
                {isGitSelection && selectedGitSource?.files && !preview?.incomplete
                  ? gt`This preview exceeds the size limit. Changes shown are incomplete. Totals include all changes.`
                  : gt`This preview exceeds the size limit. Changes shown are incomplete.`}
              </PanelFrame.Notice>
            )}
            {selectedPatchError && lazySource ? (
              <p className="shrink-0 px-3 text-caption text-error-foreground">
                {selectedPatchError}
              </p>
            ) : null}
            {omittedToolCallFiles > 0 && (
              <PanelFrame.Notice density="compact" render={<p />}>
                {gt`This tool call changed ${{ recorded: recordedToolCallFileCount }} files. The recorded patch omits ${{ omitted: omittedToolCallFiles }} of them.`}
              </PanelFrame.Notice>
            )}
            {!renderablePatch && toolCallPreview && toolCallPreview.content.length > 0 ? (
              <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3 text-meta">
                {selectedPatchError ? (
                  <p className="text-error-foreground">{selectedPatchError}</p>
                ) : null}
                <p className="text-muted-foreground">
                  <T>The provider recorded file content without a diff.</T>
                </p>
                {toolCallPreview.content.map(({ label, text }) => (
                  <div key={label} className="space-y-1">
                    <p className="text-muted-foreground">{label}</p>
                    <pre
                      className={cn(
                        "overflow-auto font-mono text-meta",
                        wordWrap && "whitespace-pre-wrap wrap-break-word",
                      )}
                    >
                      {text === "" ? gt`Empty content.` : text}
                    </pre>
                  </div>
                ))}
              </div>
            ) : !renderablePatch && !lazySource ? (
              isLoadingSelectedPatch ? (
                <DiffPanelLoadingState label={selectedPatchLoadingLabel} />
              ) : selectedPatchError ? (
                <PanelEmptyState
                  tone="error"
                  icon={<TriangleAlertIcon />}
                  title={gt`Couldn't load this diff`}
                  description={selectedPatchError}
                  action={
                    !selectedTurn && canRefreshGitDiff ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => refreshDiffFromUserAction()}
                      >
                        <T>Try again</T>
                      </Button>
                    ) : null
                  }
                />
              ) : hasNoNetChanges ? (
                <PanelEmptyState
                  icon={<FileCheckIcon />}
                  title={gt`No changes`}
                  description={
                    selectedTurn
                      ? gt`This turn left every file as it was.`
                      : selectedGitScope === "unstaged"
                        ? gt`The working tree matches the last commit.`
                        : selectedGitScope === "commit"
                          ? gt`This commit has no changes.`
                          : gt`This branch has no changes against its base.`
                  }
                />
              ) : (
                <PanelEmptyState
                  icon={<FileDiffIcon />}
                  title={gt`No patch available`}
                  description={gt`There is nothing to show for this selection.`}
                />
              )
            ) : shownFileEntries.length === 0 && testFileCount > 0 ? (
              <div className="flex h-full flex-wrap items-center justify-center gap-2 px-3 py-2 text-meta text-dim-foreground">
                <p>
                  {gt`${plural(
                    { count: testFileCount },
                    {
                      one: part`${{ count: testFileCount }} test file hidden`,
                      other: part`${{ count: testFileCount }} test files hidden`,
                    },
                  )}`}
                </p>
                <InlineButton onClick={() => setHideTestFiles(false)}>
                  {gt`Show test files`}
                </InlineButton>
              </div>
            ) : (lazySource || renderablePatch?.kind === "files") && !workerPoolReady ? (
              <DiffPanelLoadingState label={selectedPatchLoadingLabel} />
            ) : lazySource || renderablePatch?.kind === "files" ? (
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div
                  className="min-h-0 min-w-0 flex-1"
                  aria-keyshortcuts="Space Shift+Space"
                  onWheelCapture={codeViewReveal.cancel}
                  onTouchStartCapture={codeViewReveal.cancel}
                  onPointerDownCapture={codeViewReveal.cancel}
                  onKeyDownCapture={codeViewReveal.cancel}
                  onClickCapture={(event) => {
                    const action = getDiffHeaderClickAction(event.nativeEvent);
                    if (!action) return;
                    // The redesign's basename in the header prefix names its file for Open.
                    const filePath = diffHeaderTitlePath(event.nativeEvent.composedPath());
                    if (filePath) openDiffFile(filePath);
                    else if (action.type === "toggle") toggleDiffFileCollapsed(action.fileKey);
                  }}
                  onContextMenuCapture={(event) => {
                    const composedPath = event.nativeEvent.composedPath?.() ?? [];
                    const filePath = diffHeaderTitlePath(composedPath);
                    if (!filePath) return;
                    event.preventDefault();
                    const repositoryFile = repositoryFileTarget(filePath);
                    onFileContextMenu(
                      repositoryFile?.cwd === undefined
                        ? {
                            environmentId: activeThread?.environmentId ?? null,
                            filePath,
                            workspaceRoot: activeCwd,
                            repositoryRoot: repositoryFile ? undefined : diffPathRepositoryRoot,
                          }
                        : {
                            environmentId: activeThread?.environmentId ?? null,
                            filePath: repositoryFile.path,
                            workspaceRoot: repositoryFile.cwd,
                          },
                      event,
                    );
                  }}
                >
                  <AnnotatableCodeView
                    key={collapseScopeKey ?? reviewSectionId}
                    environmentId={activeThread?.environmentId}
                    projectId={activeThread?.projectId}
                    viewerRef={attachCodeView}
                    onScroll={codeViewScroll.onScroll}
                    codeViewKey={codeViewMountKey}
                    className="h-full min-h-0 overflow-auto"
                    files={codeViewFiles}
                    pendingFiles={pendingFiles}
                    renderCodeViewFooter={renderLoadingBoundary}
                    sectionId={reviewSectionId}
                    sectionTitle={reviewSectionTitle}
                    composerDraftTarget={composerDraftTarget}
                    onCommentAdded={addToReviewBatch}
                    renderHeaderFilenameSuffix={(fileDiff) => {
                      const path = resolveFileDiffPath(fileDiff);
                      const state = fileStates.get(path);
                      return (
                        <DiffFileHeaderSuffix
                          filePath={path}
                          workspaceRoot={activeCwd}
                          hasStat={fileStats.has(path)}
                          error={state?.error ?? false}
                          truncated={state?.truncated ?? false}
                          onRetry={retry}
                        />
                      );
                    }}
                    renderHeaderMetadata={(fileDiff) => {
                      // A lazily loaded file's hunks may not be here yet; the scope's stats are.
                      const path = resolveFileDiffPath(fileDiff);
                      const stat = lazySource
                        ? repeatedStatPaths.has(path)
                          ? undefined
                          : fileStats.get(path)
                        : getDiffLineStat([fileDiff]);
                      return stat ? (
                        <DiffFileHeaderStat additions={stat.additions} deletions={stat.deletions} />
                      ) : null;
                    }}
                    onFileCollapsedChange={setDiffFileCollapsed}
                    imagePreviewPath={imagePreviewPath}
                    renderImagePreview={renderImagePreview}
                    renderHeaderPrefix={(fileDiff, fileKey, collapsed) => {
                      const filePath = resolveFileDiffPath(fileDiff);
                      // One flex row: the slot wraps it in a block div, and bare svgs would stack.
                      return (
                        <span className="flex min-w-0 items-center gap-1.25">
                          <DiffFileCollapseToggle
                            filePath={filePath}
                            fileKey={fileKey}
                            collapsed={collapsed}
                            iconClassName={getDiffCollapseIconClassName(fileDiff)}
                            needsLoad={Boolean(
                              fileDiff.cacheKey?.endsWith(":pending") &&
                              !collapsedDiffFileKeys.has(fileKey),
                            )}
                            onToggle={toggleDiffFileCollapsed}
                            onLoadFile={requestFile}
                          />
                          <DiffFileChangeIcon type={fileDiff.type} />
                          <DiffFileBasename path={filePath} />
                        </span>
                      );
                    }}
                    options={{
                      diffStyle: diffLayout === "split" ? "split" : "unified",
                      lineDiffType: "none",
                      overflow: wordWrap ? "wrap" : "scroll",
                      theme: diffThemeName,
                      preferredHighlighter: PREFERRED_HIGHLIGHTER,
                      themeType: resolvedTheme as DiffThemeType,
                      stickyHeaders: true,
                      onPostRender: flushCodeView,
                      ...(currentLoadDiffFiles ? { loadDiffFiles } : {}),
                    }}
                  />
                </div>
                {fileTreeOpen ? (
                  <FileExplorerPane
                    className="mt-[var(--surface-top-inset,0px)]"
                    resizable
                    storageKey="t3code:diff-file-tree-width"
                    defaultWidthFraction={0.4}
                    resizeLabel={gt`Resize Changes files`}
                  >
                    <DiffFileTree
                      ariaLabel={gt`${{ section: reviewSectionTitle }} files`}
                      entries={fileTreeEntries}
                      selectedPath={selectedFilePath}
                      revealRequestId={selectedFileRevealRequestId}
                      onSelectFile={revealDiffFile}
                    />
                  </FileExplorerPane>
                ) : null}
              </div>
            ) : (
              <div className="min-h-0 flex-1 scroll-pt-[var(--surface-top-inset,0px)] overflow-auto p-2 pt-under-header-2">
                <div className="space-y-2">
                  <p className="text-caption text-dim-foreground">
                    {renderablePatch?.kind === "raw" ? renderablePatch.reason : null}
                  </p>
                  <pre
                    className={cn(
                      "max-h-[72vh] rounded-control surface-well p-3 font-mono text-caption leading-relaxed text-muted-foreground",
                      wordWrap
                        ? "overflow-auto whitespace-pre-wrap wrap-break-word"
                        : "overflow-auto",
                    )}
                  >
                    {renderablePatch?.kind === "raw" ? renderablePatch.text : null}
                  </pre>
                </div>
              </div>
            )}
            {composerDraftTarget ? (
              <DiffReviewTray
                composerDraftTarget={composerDraftTarget}
                commentIds={reviewBatchIds}
                onDismiss={dismissReviewBatch}
              />
            ) : null}
          </div>
        </>
      )}
    </DiffPanelShell>
  );
}
