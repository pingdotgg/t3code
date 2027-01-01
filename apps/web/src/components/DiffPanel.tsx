import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { CHECKPOINT_DIFF_TRUNCATED_MARKER } from "@t3tools/contracts/checkpointDiff";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ReviewBranchCommitsResult } from "@t3tools/contracts/review";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  Columns2Icon,
  FlaskConicalOffIcon,
  FolderTreeIcon,
  PilcrowIcon,
  Rows3Icon,
  TextWrapIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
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
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { ChatMarkdownAssetImage } from "./chat/ChatMarkdownMedia";
import { isMarkdownPreviewFile, workspaceAssetResource } from "./files/filePreviewMode";
import { useHideTestFiles } from "./diffs/useHideTestFiles";
import { useRenderedAppearance } from "../hooks/useTheme";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  buildFileDiffEntries,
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
  useThreadWorkspace,
  useQuietThreadVisibleTurnItems,
  useQuietThreadProjection,
} from "../state/entities";
import { useClientSettings, updateClientSettings } from "../hooks/useSettings";
import { formatShortTimestamp } from "../timestampFormat";
import { DiffFilePathCopyButton } from "./DiffFilePathCopyButton";
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from "./DiffPanelShell";
import { useDiffWorkerPool, useDiffWorkerPoolReady } from "./DiffWorkerPoolProvider";
import { DiffStatLabel } from "./chat/DiffStatLabel";
import { AnnotatableCodeView, type AnnotatableCodeViewHandle } from "./diffs/AnnotatableCodeView";
import { DiffMarkdownPreview, DiffMarkdownToggle } from "./diffs/DiffMarkdownPreview";
import {
  reconstructMarkdownFromFileDiff,
  selectDiffMarkdownContents,
} from "./diffs/diffMarkdownPreview.logic";
import { DiffFileTree } from "./diffs/DiffFileTree";
import { FileExplorerPane } from "./files/FileExplorerPane";
import { diffFileTreeEntries } from "./diffs/diffFileTree.logic";
import { getDiffHeaderClickAction, getDiffHeaderTitle } from "./diffs/diffHeaderClick";
import { Button, InlineButton } from "./ui/button";
import { ToggleGroup, Toggle } from "./ui/toggle-group";
import { Switch } from "./ui/switch";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxStatus,
  ComboboxTrigger,
} from "./ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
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
import { RelativeTime } from "./RelativeTime";
import { projectCommitUrl } from "@t3tools/client-runtime/change-request-links";
import {
  isRelativePathInsideFolder,
  repositorySectionForPath,
  resolveThreadGitCheckout,
  reviewSectionForRepository,
  turnDiffSections,
  type TurnDiffSection,
} from "@t3tools/client-runtime/state/thread-repositories";
import { useOpenLink } from "../browser/useOpenLink";

type DiffThemeType = "light" | "dark";
const AUTOMATIC_BASE_REF = "__automatic_base_ref__";
const ALL_REPOSITORIES = "__all_repositories__";
const THREAD_FOLDER = "__thread_folder__";
const NO_TURN_DIFF_SECTIONS: ReadonlyArray<TurnDiffSection> = [];
const EMPTY_FILE_TREE_ENTRIES: ReturnType<typeof diffFileTreeEntries> = [];
const DIFF_FILE_TREE_STORAGE_KEY = "t3code.diffFileTreeOpen";

const EMPTY_COLLAPSED_DIFF_FILE_KEYS: ReadonlySet<string> = new Set();

type MarkdownPreviewEntry =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly contents: string };

const EMPTY_MARKDOWN_PREVIEW_ENTRIES: ReadonlyMap<string, MarkdownPreviewEntry> = new Map();

// The diff view calls its header slots again for every file whenever the panel renders;
// memo keeps a file's header from rendering again while its own props are unchanged.
const DiffFileCollapseToggle = memo(function DiffFileCollapseToggle({
  filePath,
  fileKey,
  collapsed,
  needsLoad,
  onToggle,
  onLoadFile,
}: {
  filePath: string;
  fileKey: string;
  collapsed: boolean;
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
        <ChevronRightIcon className="size-4 text-muted-foreground/80" />
      ) : (
        <ChevronDownIcon className="size-4 text-muted-foreground/80" />
      )}
    </SharedTooltipTrigger>
  );
});

const DiffFileHeaderSuffix = memo(function DiffFileHeaderSuffix({
  fileKey,
  filePath,
  workspaceRoot,
  hasStat,
  error,
  truncated,
  onRetry,
  isMarkdown,
  markdownPreview,
  onToggleMarkdownPreview,
}: {
  fileKey: string;
  filePath: string;
  workspaceRoot: string | undefined;
  hasStat: boolean;
  error: boolean;
  truncated: boolean;
  onRetry: (path: string) => void;
  isMarkdown: boolean;
  markdownPreview: boolean;
  onToggleMarkdownPreview: (fileKey: string, filePath: string) => void;
}) {
  return (
    <>
      <span data-diff-copy-path className="inline-flex">
        <DiffFilePathCopyButton filePath={filePath} workspaceRoot={workspaceRoot} />
      </span>
      {isMarkdown ? (
        <DiffMarkdownToggle
          filePath={filePath}
          pressed={markdownPreview}
          onToggle={() => onToggleMarkdownPreview(fileKey, filePath)}
        />
      ) : null}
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
  /**
   * The thread whose checkout is diffed; null for a new thread, whose draft names it. The chat
   * passes its own thread: the route names the main window's, and a thread pop-out is off it.
   */
  threadRef: ScopedThreadRef | null;
  composerDraftTarget: ScopedThreadRef | DraftId;
  workspaceMutationId: string | null;
  visible: boolean;
}

export default function DiffPanel({
  mode = "inline",
  threadRef,
  composerDraftTarget,
  workspaceMutationId,
  visible,
}: DiffPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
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

  const activeThreadId = threadRef?.threadId ?? null;
  const serverThreadWorkspace = useThreadWorkspace(threadRef);
  // A new thread has no server thread yet; its draft names the checkout to diff.
  const draftThread = useComposerDraftStore((store) =>
    threadRef === null && typeof composerDraftTarget === "string"
      ? store.getDraftSession(composerDraftTarget)
      : null,
  );
  const activeThread =
    threadRef !== null && serverThreadWorkspace !== null
      ? {
          environmentId: threadRef.environmentId,
          projectId: serverThreadWorkspace.projectId,
          worktreePath: serverThreadWorkspace.worktreePath,
        }
      : draftThread;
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
  const availableEditors = useAtomValue(
    serverEnvironment.configValueAtom(activeThread?.environmentId ?? null),
    (config) => config?.availableEditors,
  );
  const onFileContextMenu = useFileContextMenuHandler(activeThread?.environmentId ?? null);
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeThread?.environmentId ?? null,
    availableEditors ?? [],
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
          input: { cwd: activeCwd, includeRemote: false },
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
  // The checkout the Git scopes read: the thread's folder, or a repository the thread changed.
  // A plain folder has no history of its own, so it starts on the latest one changed.
  const repositoryStructure = useQuietThreadProjection(
    visible || storedDiffSelection.kind === "tool-call" ? threadRef : null,
  );
  const tracksFolders = (activeProject?.trackedFolders?.length ?? 0) > 0;
  const threadWorktreePath = activeThread?.worktreePath ?? null;
  // Unchanged repositories are listed too: work done outside a turn only shows in these scopes.
  const taskFolderScopeKey =
    activeThread != null && threadWorktreePath !== null
      ? JSON.stringify([activeThread.environmentId, threadWorktreePath])
      : null;
  const taskFolderQuery = useEnvironmentQuery(
    visible && activeThread != null && threadWorktreePath !== null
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
    visible && tracksFolders && activeThread != null && threadWorktreePath === null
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
  const retainedRepositoryStructure = useRetainedScopedValue(
    threadRef ? JSON.stringify([threadRef.environmentId, threadRef.threadId]) : null,
    repositoryStructure,
    !visible,
  );
  const gitRepositoryPath = useDiffPanelStore((state) =>
    selectThreadGitRepositoryPath(state, panelThreadRef),
  );
  const {
    gitRepositories,
    threadFolderIsRepo,
    gitRepository,
    gitCwd,
    gitRepositoryResolving,
    gitRepositoryError,
  } = resolveThreadGitCheckout({
    projection: retainedRepositoryStructure?.projection ?? null,
    taskFolder: taskFolderData?.taskFolder ?? null,
    folders: projectFoldersData?.folders ?? null,
    threadCwd: activeCwd ?? null,
    threadFolderIsRepo: gitStatusData?.isRepo ?? true,
    repositoryPath: gitRepositoryPath,
    discoveryError: taskFolderQuery.error ?? projectFoldersQuery.error,
    isPending:
      (taskFolderQuery.isPending && taskFolderData === null) ||
      (projectFoldersQuery.isPending && projectFoldersData === null),
  });
  const isGitRepo = threadFolderIsRepo || gitRepository !== null;
  const turnDiffSummaries = useThreadCheckpointSummaries(threadRef);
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
  // Only fall back to turn diffs once a successful listing rules out a Git checkout.
  const turnDiffsOnly =
    !isGitRepo && hasRepositoryChanges && !gitRepositoryError && !gitRepositoryResolving;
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

  const threadLoaded = repositoryStructure !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rewrites the persisted diff store selection when the selected turn disappears
  useEffect(() => {
    if (!threadRef || !threadLoaded || storedDiffSelection.kind !== "turn") return;
    useDiffPanelStore.getState().reconcileTurnSelection(
      threadRef,
      orderedTurnDiffSummaries.map((summary) => summary.runId),
    );
  }, [storedDiffSelection, orderedTurnDiffSummaries, threadRef, threadLoaded]);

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
  const sectionId = toolCallSelection
    ? `tool-call:${toolCallSelection.threadId}:${toolCallSelection.itemId}`
    : selectedTurn
      ? `turn:${selectedTurn.runId}`
      : selectedCommitSha !== null
        ? `commit:${selectedCommitSha}`
        : selectedGitScope;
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
          input: { cwd: gitCwd, includeRemote: false },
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
        ? gt`Uncommitted`
        : gt`Changes`;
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
  const reviewSection = reviewSectionForRepository(
    { id: sectionId, title: reviewSectionTitle, kind: diffSelection.kind },
    isGitSelection ? gitRepository : null,
  );
  const collapseScopeKey = panelThreadRef
    ? `${panelThreadRef.environmentId}:${panelThreadRef.threadId}:${reviewSection.id}`
    : null;
  const codeViewMountKey = collapseScopeKey ?? reviewSection.id;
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
    if (gitRepositoryError) {
      if (threadWorktreePath !== null) taskFolderQuery.refresh();
      else projectFoldersQuery.refresh();
      return;
    }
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
      ? getRenderablePatchSections(
          shownSections,
          `diff-panel:${resolvedTheme}`,
          { source: checkpointDiffData },
          messages,
        )
      : getRenderablePatch(
          lazySource ? undefined : selectedPatch,
          `diff-panel:${resolvedTheme}`,
          {
            compactPartialHunkOffsets: isGitSelection,
            source: selectedPatchData,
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
  const sourceLineStat =
    isGitSelection && selectedGitSource?.files
      ? selectedGitSource.files.reduce(
          (total, file) => ({
            additions: total.additions + file.additions,
            deletions: total.deletions + file.deletions,
          }),
          { additions: 0, deletions: 0 },
        )
      : null;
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
  const baseRefSearch = sanitizeNewRefName(baseRefQuery);
  const localBranchRefs = useEnvironmentQuery(
    branchRefsTarget
      ? vcsEnvironment.listRefs({
          environmentId: branchRefsTarget.environmentId,
          input: {
            cwd: branchRefsTarget.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "local",
            ...(baseRefSearch.length > 0 ? { query: baseRefSearch } : {}),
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
            ...(baseRefSearch.length > 0 ? { query: baseRefSearch } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const isLoadingBaseRefs = [localBranchRefs, remoteBranchRefs].some(
    (refs) => refs.isPending && refs.data === null,
  );
  const baseRefsError = localBranchRefs.error ?? remoteBranchRefs.error;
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
    ...(baseRefSearch.length === 0 ? [AUTOMATIC_BASE_REF] : []),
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
    startsFolded: settings.diffFilesCollapsed,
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
  const diffLineStat = sourceLineStat ?? getDiffLineStat(renderableFiles);
  const fileTreeEntries = fileTreeOpen
    ? diffFileTreeEntries(shownFileEntries.map((entry) => entry.fileDiff))
    : EMPTY_FILE_TREE_ENTRIES;
  const codeViewReveal = useCodeViewFileReveal(codeViewMountKey);
  const loadPlaceholderFile = useStableCallback((fileKey: string) => {
    const file = renderableFileEntries.find((entry) => entry.fileKey === fileKey);
    if (!file?.fileDiff.cacheKey?.endsWith(":pending")) return false;
    requestFile(resolveFileDiffPath(file.fileDiff));
    return true;
  });
  // Lazy files that sat above the saved position load again only when asked for.
  const codeViewScroll = useCodeViewScrollRestore(
    collapseScopeKey,
    !isRefreshingDiff && remainingFileCount === 0,
    remainingFileCount > 0 ? () => loadNextFiles("restore") : null,
    loadPlaceholderFile,
  );
  const attachCodeView = useStableCallback((handle: AnnotatableCodeViewHandle | null) => {
    codeViewScroll.attach(handle);
    codeViewReveal.attach(handle);
  });
  const flushCodeView = useStableCallback(() => {
    codeViewScroll.flushAfterRender();
    codeViewReveal.flush();
  });
  const revealDiffFile = (filePath: string, onPositioned?: () => void) => {
    const index = renderableFileEntries.findIndex(
      (candidate) => resolveFileDiffPath(candidate.fileDiff) === filePath,
    );
    const file = renderableFileEntries[index];
    if (!file) return false;
    codeViewScroll.discard();
    updateCollapsedDiffFiles((current) => {
      // An expanded file in folds that already record every file leaves the session unchanged.
      if (
        !current.has(file.fileKey) &&
        current === storedCollapsedDiffFileKeys &&
        knownDiffFileKeys !== undefined &&
        diffFileKeys.every((fileKey) => knownDiffFileKeys.has(fileKey))
      ) {
        return current;
      }
      const next = new Set(current);
      next.delete(file.fileKey);
      return next;
    });
    if (lazySource) requestFile(filePath);
    codeViewReveal.request(file.fileKey, undefined, onPositioned);
    return true;
  };

  // A file another view asked to reveal (a chat diff link): retried as the diff loads until the
  // viewer positions it, then not again until a new request, so it does not undo what the user did since.
  const externalRevealKey =
    collapseScopeKey === null || !selectedFilePath
      ? null
      : JSON.stringify([selectedFilePath, selectedFileRevealRequestId]);
  const scopedExternalRevealKey =
    externalRevealKey === null ? null : JSON.stringify([collapseScopeKey, externalRevealKey]);
  const queuedExternalRevealRef = useRef<string | null>(null);
  const rememberExternalReveal = () => {
    if (collapseScopeKey === null || externalRevealKey === null) return;
    useDiffPanelSessionStore.getState().rememberRevealedFile(collapseScopeKey, externalRevealKey);
  };
  const cancelCodeViewReveal = () => {
    codeViewReveal.cancel();
    if (
      scopedExternalRevealKey !== null &&
      queuedExternalRevealRef.current === scopedExternalRevealKey
    ) {
      queuedExternalRevealRef.current = null;
      rememberExternalReveal();
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals an externally requested file in the diff viewer, retrying as the diff DOM loads
  useEffect(() => {
    if (
      queuedExternalRevealRef.current !== null &&
      queuedExternalRevealRef.current !== scopedExternalRevealKey
    ) {
      queuedExternalRevealRef.current = null;
      codeViewReveal.cancel();
    }
    if (
      !selectedFilePath ||
      collapseScopeKey === null ||
      queuedExternalRevealRef.current === scopedExternalRevealKey ||
      useDiffPanelSessionStore.getState().revealedFileRequestByScopeKey[collapseScopeKey] ===
        externalRevealKey
    ) {
      return;
    }
    if (revealDiffFile(selectedFilePath, rememberExternalReveal)) {
      queuedExternalRevealRef.current = scopedExternalRevealKey;
    }
  }, [
    codeViewReveal,
    collapseScopeKey,
    externalRevealKey,
    rememberExternalReveal,
    revealDiffFile,
    scopedExternalRevealKey,
    selectedFilePath,
  ]);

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
        // A path the file action would refuse (a POSIX path like `a:/repo`) opens in the editor.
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
  // Until they load, unfolded files are one line high, so a fast scroll reaches many at once.
  const loadUnfoldedFile = useStableCallback((filePath: string) => {
    const unfolded = shownFileEntries.filter(({ fileKey }) => !collapsedDiffFileKeys.has(fileKey));
    requestFile(filePath, new Set(unfolded.map(({ fileDiff }) => resolveFileDiffPath(fileDiff))));
  });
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
  const [markdownPreviewState, setMarkdownPreviewState] = useState<{
    readonly scopeKey: string;
    readonly entries: ReadonlyMap<string, MarkdownPreviewEntry>;
  }>(() => ({ scopeKey: codeViewMountKey, entries: EMPTY_MARKDOWN_PREVIEW_ENTRIES }));
  const markdownPreviewEntries =
    markdownPreviewState.scopeKey === codeViewMountKey
      ? markdownPreviewState.entries
      : EMPTY_MARKDOWN_PREVIEW_ENTRIES;
  const markdownPreviewFileKeys =
    markdownPreviewEntries.size === 0
      ? EMPTY_COLLAPSED_DIFF_FILE_KEYS
      : new Set(markdownPreviewEntries.keys());
  const canLoadMarkdownFileContents = Boolean(
    isGitSelection && activeThread && preview && selectedGitSource && canReadFiles,
  );
  const loadMarkdownFileContents = useStableCallback(async (fileDiff: FileDiffMetadata) => {
    if (!isGitSelection || !activeThread || !preview || !selectedGitSource || !canReadFiles) {
      throw new Error(gt`Diff file contents are unavailable for this selection.`);
    }
    const newPath = resolveFileDiffPath(fileDiff);
    const oldPath = fileDiff.prevName
      ? resolveFileDiffPath({ ...fileDiff, name: fileDiff.prevName })
      : newPath;
    const result = await getDiffFileContents({
      environmentId: activeThread.environmentId,
      input: {
        cwd: preview.cwd,
        sourceKind: selectedGitSource.kind,
        changeType: fileDiff.type,
        baseRef: selectedGitSource.baseRef,
        headRef: selectedGitSource.headRef,
        oldPath,
        newPath,
      },
    });
    if (result._tag !== "Success") {
      throw squashAtomCommandFailure(result);
    }
    return result.value;
  });
  const toggleMarkdownPreview = useStableCallback((fileKey: string, filePath: string) => {
    const enabling = !markdownPreviewEntries.has(fileKey);
    const targetFileDiff = renderableFileEntries.find(
      (entry) => entry.fileKey === fileKey,
    )?.fileDiff;
    const activeScopeKey = codeViewMountKey;
    setMarkdownPreviewState((current) => {
      const base =
        current.scopeKey === activeScopeKey ? current.entries : EMPTY_MARKDOWN_PREVIEW_ENTRIES;
      const next = new Map(base);
      if (next.has(fileKey)) {
        next.delete(fileKey);
      } else {
        next.set(
          fileKey,
          canLoadMarkdownFileContents && targetFileDiff
            ? { status: "loading" }
            : {
                status: "ready",
                contents: targetFileDiff ? reconstructMarkdownFromFileDiff(targetFileDiff) : "",
              },
        );
      }
      return { scopeKey: activeScopeKey, entries: next };
    });
    if (!enabling) return;
    if (collapsedDiffFileKeys.has(fileKey)) {
      setDiffFileCollapsed(fileKey, false);
    }
    if (lazySource) {
      loadUnfoldedFile(filePath);
    }
    if (canLoadMarkdownFileContents && targetFileDiff) {
      void loadMarkdownFileContents(targetFileDiff).then(
        (loaded) => {
          const contents = selectDiffMarkdownContents(targetFileDiff, loaded);
          setMarkdownPreviewState((current) => {
            if (current.scopeKey !== activeScopeKey || !current.entries.has(fileKey)) {
              return current;
            }
            const next = new Map(current.entries);
            next.set(fileKey, { status: "ready", contents });
            return { scopeKey: activeScopeKey, entries: next };
          });
        },
        () => {
          const fallback = reconstructMarkdownFromFileDiff(targetFileDiff);
          setMarkdownPreviewState((current) => {
            if (current.scopeKey !== activeScopeKey || !current.entries.has(fileKey)) {
              return current;
            }
            const next = new Map(current.entries);
            next.set(fileKey, { status: "ready", contents: fallback });
            return { scopeKey: activeScopeKey, entries: next };
          });
        },
      );
    }
  });
  const renderMarkdownPreview = (fileDiff: FileDiffMetadata, filePath: string, fileKey: string) => {
    const repositoryFile = repositoryFileTarget(filePath);
    const previewCwd = repositoryFile?.cwd ?? activeCwd;
    const entry = markdownPreviewEntries.get(fileKey);
    const loading = entry?.status === "loading";
    const markdown =
      entry?.status === "ready" ? entry.contents : reconstructMarkdownFromFileDiff(fileDiff);
    return (
      <DiffMarkdownPreview
        filePath={filePath}
        markdown={loading ? null : markdown}
        loading={loading}
        cwd={previewCwd}
        threadRef={panelThreadRef ?? undefined}
        environmentId={activeThread?.environmentId}
        projectId={activeThread?.projectId}
        workspaceMutationId={`${workspaceMutationId ?? ""}:${previewDataUpdatedAt}`}
      />
    );
  };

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
    useDiffPanelStore
      .getState()
      .selectBranchBaseRef(panelThreadRef, baseRef, gitRepository?.repositoryPath ?? null);
  };
  const selectGitRepository = (value: string) => {
    if (!panelThreadRef) return;
    const nextPath = value === THREAD_FOLDER ? null : value;
    // Saved even when already shown: an unsaved default moves to the repository changed last.
    useDiffPanelStore.getState().selectGitRepository(panelThreadRef, nextPath);
    if (nextPath === (gitRepository?.repositoryPath ?? null)) return;
    // A commit or base ref of the repository being left means nothing in the next one.
    if (selectedCommitSha === null && rememberedBaseRef === null) return;
    useDiffPanelStore.getState().selectBranchBaseRef(panelThreadRef, null);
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

  // Two pickers leave no room for these in a phone-width panel, where a split view cannot fit anyway.
  const hasRepositoryPicker =
    repositorySections.length > 0 || (isGitSelection && gitRepositories.length > 0);
  const narrowHeaderHidden = hasRepositoryPicker ? "@max-[30rem]/diff-header:hidden" : undefined;
  const headerRow = (
    <>
      <div
        className={cn(
          "@container/diff-refs flex min-w-0 flex-1 items-center gap-3 [-webkit-app-region:no-drag]",
          hasRepositoryPicker && (canSelectBranchBase ? "basis-64" : "basis-40"),
        )}
      >
        <DropdownMenu
          onOpenChange={(open) => {
            setScopeMenuOpen(open);
            if (!open) setOpenCommitMenu(null);
          }}
        >
          <DropdownMenuTrigger
            render={<Button size="xs" variant="secondary" />}
            className={cn(
              "max-w-full",
              headerCommitSha !== null && "min-w-0 shrink",
              hasRepositoryPicker && "min-w-14 shrink",
            )}
            aria-label={gt`Diff scope: ${{ scope: selectedScopeLabel }}`}
            data-workspace-focus-default
          >
            <span className="truncate" dir={textDirection(selectedScopeLabel)}>
              {selectedScopeLabel}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </DropdownMenuTrigger>
          {headerCommitSha !== null ? (
            selectedCommitUrl ? (
              <SharedTooltipTrigger
                render={
                  <a
                    href={selectedCommitUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shrink-0 font-mono text-xs text-muted-foreground underline underline-offset-4"
                    onClick={(event) => openCommitUrl(event, selectedCommitUrl)}
                  />
                }
                label={selectedCommitUrl}
              >
                {headerCommitSha.slice(0, 7)}
              </SharedTooltipTrigger>
            ) : (
              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                {headerCommitSha.slice(0, 7)}
              </span>
            )
          ) : null}
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={selectedScopeValue} onValueChange={selectScopeValue}>
              {turnDiffsOnly ? null : (
                <>
                  <DropdownMenuRadioItem value="branch" closeOnClick>
                    <span>
                      <T>Changes</T>
                    </span>
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="unstaged" closeOnClick>
                    <span>
                      <T>Uncommitted</T>
                    </span>
                  </DropdownMenuRadioItem>
                </>
              )}
              {latestTurn !== undefined ? (
                <DropdownMenuRadioItem value="latest" closeOnClick>
                  <span>
                    <T>Latest turn</T>
                  </span>
                </DropdownMenuRadioItem>
              ) : null}
            </DropdownMenuRadioGroup>
            {orderedTurnDiffSummaries.length > 0 ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <T context="agent turn">Turn</T>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup
                    value={selectedTurnValue}
                    onValueChange={selectScopeValue}
                  >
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
                            <span className="ml-auto text-xs tabular-nums text-muted-foreground">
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
                            "flex items-center rounded-sm hover:bg-accent has-data-highlighted:bg-accent has-focus-visible:bg-accent [&_[data-checked]]:bg-transparent [&_[data-highlighted]]:bg-transparent",
                            selectedCommitSha === commit.sha && "bg-foreground/[0.08]",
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
                            label={<div dir={textDirection(commit.subject)}>{commit.subject}</div>}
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
                              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                                <RelativeTime timestamp={commit.committedAt} />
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
                              <span className="font-mono text-xs text-muted-foreground underline underline-offset-4">
                                {commit.sha.slice(0, 7)}
                              </span>
                            </DropdownMenuItem>
                          ) : (
                            <span className="shrink-0 px-2 font-mono text-xs text-muted-foreground">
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
              <span dir={gitRepository ? "ltr" : "auto"} className="truncate">
                {gitRepository?.name ?? threadFolderName}
              </span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 max-w-72">
              <DropdownMenuRadioGroup
                value={gitRepository?.repositoryPath ?? THREAD_FOLDER}
                onValueChange={selectGitRepository}
              >
                {threadFolderIsRepo ? (
                  <DropdownMenuRadioItem value={THREAD_FOLDER} closeOnClick>
                    <span dir="auto" className="min-w-0 truncate">
                      {threadFolderName}
                    </span>
                  </DropdownMenuRadioItem>
                ) : null}
                {gitRepositories.map((repository) => (
                  <DropdownMenuRadioItem
                    key={repository.repositoryPath}
                    value={repository.repositoryPath}
                    closeOnClick
                  >
                    <span dir="ltr" className="min-w-0 truncate">
                      {repository.name}
                    </span>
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
              <span
                dir={selectedSection?.repositoryPath === null ? "auto" : "ltr"}
                className="truncate"
              >
                {selectedSection?.name ?? gt`All repositories`}
              </span>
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
                      <span
                        dir={section.repositoryPath === null ? "auto" : "ltr"}
                        className="min-w-0 truncate"
                      >
                        {section.name}
                      </span>
                      {section.relativePath !== "" && section.relativePath !== section.name ? (
                        <span
                          dir="ltr"
                          className="ml-auto min-w-0 truncate text-xs text-muted-foreground"
                        >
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
            className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground"
            aria-label={gt`Comparing ${{ head: comparisonHeadRef }} against ${{ base: comparisonBaseRef }}`}
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  // Too narrow for both refs, keep the target readable and drop the head, which
                  // is the thread's own branch.
                  <span className="flex min-w-[min(3rem,calc(100%-2.75rem))] items-center gap-2 overflow-hidden @max-[20rem]/diff-refs:hidden" />
                }
              >
                <span dir="ltr" className="min-w-0 max-w-48 truncate">
                  {comparisonHeadRef}
                </span>
                <ArrowRightIcon className="size-3.5 shrink-0 opacity-70" />
              </TooltipTrigger>
              <TooltipPopup side="top" dir="ltr">
                {`${comparisonHeadRef} → ${comparisonBaseRef}`}
              </TooltipPopup>
            </Tooltip>
            <SharedTooltipTrigger
              render={
                <span
                  aria-hidden
                  className="hidden whitespace-nowrap @max-[20rem]/diff-refs:inline"
                />
              }
              label={<bdi dir="ltr">{`${comparisonHeadRef} → ${comparisonBaseRef}`}</bdi>}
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
                className="min-w-9 max-w-48 @max-[20rem]/diff-refs:shrink"
                aria-label={gt`Change comparison target. Currently ${{ base: comparisonBaseRef }}`}
              >
                <span dir="ltr" className="min-w-0 truncate">
                  {comparisonBaseRef}
                </span>
                <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
              </ComboboxTrigger>
              <ComboboxPopup
                align="start"
                className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden"
              >
                <ComboboxSearchInput
                  dir="ltr"
                  pending={isLoadingBaseRefs}
                  placeholder={gt`Search refs...`}
                  value={baseRefQuery}
                  onChange={(event) => setBaseRefQuery(event.target.value)}
                />
                <div className="grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border/70 ps-3 pe-6.5 pt-2 pb-1.5 font-medium text-3xs text-muted-foreground uppercase tracking-wide">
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
                  {isLoadingBaseRefs
                    ? gt`Loading refs...`
                    : baseRefsError === null && <T>No matching refs.</T>}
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
                          <span dir="ltr" className="block min-w-0 truncate pe-2">
                            {choice.label}
                          </span>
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
                                  const nextRef = checked
                                    ? choice.remote?.name
                                    : choice.local?.name;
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
                              label={
                                <>
                                  <T>Remote only</T>
                                </>
                              }
                            />
                          ) : null}
                        </div>
                      </ComboboxItem>
                    );
                  }}
                </ComboboxList>
                {baseRefsError ? <ComboboxStatus>{baseRefsError}</ComboboxStatus> : null}
              </ComboboxPopup>
            </Combobox>
          </div>
        )}
      </div>
      <div
        className={cn(
          "ms-auto flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]",
          headerCommitSha !== null && "gap-0",
        )}
      >
        {codeViewFiles.length > 0 || (isGitSelection && selectedGitSource?.files?.length) ? (
          <span className={cn("contents", narrowHeaderHidden)}>
            <DiffStatLabel
              additions={diffLineStat.additions}
              deletions={diffLineStat.deletions}
              className="mr-1 text-2xs"
              layout="inline"
            />
          </span>
        ) : null}
        {(canRefreshGitDiff || (isGitSelection && !!gitRepositoryError)) && (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={isRefreshingDiff ? gt`Refreshing diff` : gt`Refresh diff`}
                onClick={refreshDiffFromUserAction}
              />
            }
            label={isRefreshingDiff ? gt`Refreshing diff…` : gt`Refresh diff`}
          >
            <RefreshIcon size="sm" refreshing={isRefreshingDiff} />
          </SharedTooltipTrigger>
        )}
        {shownFileKeys.length > 0 && (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={allDiffFilesCollapsed ? gt`Expand all files` : gt`Collapse all files`}
                onClick={toggleDiffFileCollapse}
              />
            }
            label={allDiffFilesCollapsed ? gt`Expand all files` : gt`Collapse all files`}
          >
            {allDiffFilesCollapsed ? (
              <ChevronsUpDownIcon className="size-3.5" />
            ) : (
              <ChevronsDownUpIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        )}
        <span className={cn("contents", narrowHeaderHidden)}>
          <ToggleGroup
            aria-label={gt`Diff layout`}
            className="shrink-0"
            variant="segmented"
            value={[diffLayout]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "stacked" || next === "split") {
                updateClientSettings({ diffLayout: next });
              }
            }}
          >
            <Toggle aria-label={gt`Stacked diff view`} value="stacked">
              <Rows3Icon className="size-3.5" />
            </Toggle>
            <Toggle aria-label={gt`Split diff view`} value="split">
              <Columns2Icon className="size-3.5" />
            </Toggle>
          </ToggleGroup>
        </span>
        <SharedTooltipTrigger
          render={
            <Toggle
              aria-label={wordWrap ? gt`Disable diff line wrapping` : gt`Enable diff line wrapping`}
              variant="ghost"
              size="sm"
              pressed={wordWrap}
              onPressedChange={(pressed) => {
                setWordWrapOverride(Boolean(pressed));
              }}
            />
          }
          label={wordWrap ? gt`Disable line wrapping` : gt`Enable line wrapping`}
        >
          <TextWrapIcon className="size-3.5" />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Toggle
              aria-label={
                diffIgnoreWhitespace ? gt`Show whitespace changes` : gt`Hide whitespace changes`
              }
              variant="ghost"
              size="sm"
              pressed={diffIgnoreWhitespace}
              onPressedChange={(pressed) => {
                useDiffPanelSessionStore.getState().setIgnoreWhitespace(Boolean(pressed));
              }}
            />
          }
          label={diffIgnoreWhitespace ? gt`Show whitespace changes` : gt`Hide whitespace changes`}
        >
          <PilcrowIcon className="size-3.5" />
        </SharedTooltipTrigger>
        {testFileCount > 0 && (
          <SharedTooltipTrigger
            render={
              <Toggle
                aria-label={gt`Hide test files`}
                variant="ghost"
                size="sm"
                pressed={hideTestFiles}
                onPressedChange={(pressed) => setHideTestFiles(Boolean(pressed))}
              />
            }
            label={
              hideTestFiles
                ? gt`${plural(
                    { count: testFileCount },
                    {
                      one: part`Show ${{ count: testFileCount }} hidden test file`,
                      other: part`Show ${{ count: testFileCount }} hidden test files`,
                    },
                  )}`
                : gt`Hide test files`
            }
          >
            <FlaskConicalOffIcon className="size-3.5" />
          </SharedTooltipTrigger>
        )}
        {shownFileKeys.length > 0 && (
          <SharedTooltipTrigger
            render={
              <Toggle
                aria-label={fileTreeOpen ? gt`Hide file tree` : gt`Show file tree`}
                variant="ghost"
                size="sm"
                pressed={fileTreeOpen}
                onPressedChange={(pressed) => setFileTreeOpen(Boolean(pressed))}
              />
            }
            label={fileTreeOpen ? gt`Hide file tree` : gt`Show file tree`}
          >
            <FolderTreeIcon className="size-3.5" />
          </SharedTooltipTrigger>
        )}
      </div>
    </>
  );

  return (
    <DiffPanelShell mode={mode} header={headerRow}>
      {!activeThread ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          <T>Select a thread to inspect turn diffs.</T>
        </div>
      ) : isGitSelection && gitRepositoryResolving ? (
        <DiffPanelLoadingState label={selectedPatchLoadingLabel} />
      ) : isGitSelection && gitRepositoryError ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-error">
          {gitRepositoryError}
        </div>
      ) : !isGitRepo && !hasRepositoryChanges && !toolCallSelection ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          <T>Turn diffs are unavailable because this project is not a git repository.</T>
        </div>
      ) : selectedRunId !== null && orderedTurnDiffSummaries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          <T>No completed turns yet.</T>
        </div>
      ) : isGitSelection && !canReadFiles ? (
        fileAccess.isPending ? (
          <DiffPanelLoadingState label={gt`Checking file access...`} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
            {fileAccess.error ?? gt`This connection cannot read local diffs.`}
          </div>
        )
      ) : (
        <>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
            {preview?.incomplete && (selectedPatchError || !isLoadingSelectedPatch) && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                {selectedPatchError
                  ? gt`Showing tracked changes. Untracked changes could not be loaded. Refresh to retry.`
                  : gt`Showing tracked changes. Checking untracked files...`}
              </p>
            )}
            {isSelectedPatchTruncated && !lazySource && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                {isGitSelection && selectedGitSource?.files && !preview?.incomplete
                  ? gt`This preview exceeds the size limit. Changes shown are incomplete. Totals include all changes.`
                  : gt`This preview exceeds the size limit. Changes shown are incomplete.`}
              </p>
            )}
            {omittedToolCallFiles > 0 && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                {gt`This tool call changed ${{ recorded: recordedToolCallFileCount }} files. The recorded patch omits ${{ omitted: omittedToolCallFiles }} of them.`}
              </p>
            )}
            {selectedPatchError && !renderablePatch && (
              <div className="px-3">
                <p className="mb-2 text-2xs text-error/80">{selectedPatchError}</p>
              </div>
            )}
            {!renderablePatch && toolCallPreview && toolCallPreview.content.length > 0 ? (
              <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3 text-xs">
                <p className="text-muted-foreground">
                  <T>The provider recorded file content without a diff.</T>
                </p>
                {toolCallPreview.content.map(({ label, text }) => (
                  <div key={label} className="space-y-1">
                    <p className="text-muted-foreground">{label}</p>
                    <pre
                      className={cn(
                        "overflow-auto font-mono text-2xs",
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
              ) : (
                <div className="flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground/70">
                  <p>
                    {hasNoNetChanges
                      ? gt`No net changes in this selection.`
                      : gt`No patch available for this selection.`}
                  </p>
                </div>
              )
            ) : shownFileEntries.length === 0 && testFileCount > 0 ? (
              <div className="flex h-full flex-wrap items-center justify-center gap-2 px-3 py-2 text-xs text-muted-foreground/70">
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
                  onWheelCapture={cancelCodeViewReveal}
                  onTouchStartCapture={cancelCodeViewReveal}
                  onPointerDownCapture={cancelCodeViewReveal}
                  onKeyDownCapture={cancelCodeViewReveal}
                  onClickCapture={(event) => {
                    const action = getDiffHeaderClickAction(event.nativeEvent);
                    if (action?.type === "open") openDiffFile(action.filePath);
                    else if (action?.type === "toggle") toggleDiffFileCollapsed(action.fileKey);
                  }}
                  onContextMenuCapture={(event) => {
                    const filePath = getDiffHeaderTitle(event.nativeEvent);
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
                    key={codeViewMountKey}
                    environmentId={activeThread?.environmentId}
                    projectId={activeThread?.projectId}
                    viewerRef={attachCodeView}
                    onScroll={codeViewScroll.onScroll}
                    codeViewKey={codeViewMountKey}
                    className="h-full min-h-0 overflow-auto"
                    files={codeViewFiles}
                    pendingFiles={pendingFiles}
                    renderCodeViewFooter={renderLoadingBoundary}
                    sectionId={reviewSection.id}
                    sectionTitle={reviewSection.title}
                    composerDraftTarget={composerDraftTarget}
                    renderHeaderFilenameSuffix={(fileDiff, fileKey) => {
                      const path = resolveFileDiffPath(fileDiff);
                      const state = fileStates.get(path);
                      return (
                        <DiffFileHeaderSuffix
                          fileKey={fileKey}
                          filePath={path}
                          workspaceRoot={activeCwd}
                          hasStat={fileStats.has(path)}
                          error={state?.error ?? false}
                          truncated={state?.truncated ?? false}
                          onRetry={retry}
                          isMarkdown={isMarkdownPreviewFile(path)}
                          markdownPreview={markdownPreviewFileKeys.has(fileKey)}
                          onToggleMarkdownPreview={toggleMarkdownPreview}
                        />
                      );
                    }}
                    {...(lazySource
                      ? {
                          unsafeCSSExtra:
                            "[data-additions-count], [data-deletions-count] { display: none; }",
                          renderHeaderMetadata: (fileDiff: FileDiffMetadata) => {
                            const path = resolveFileDiffPath(fileDiff);
                            const stat = repeatedStatPaths.has(path)
                              ? undefined
                              : fileStats.get(path);
                            return stat ? (
                              <DiffStatLabel
                                additions={stat.additions}
                                deletions={stat.deletions}
                              />
                            ) : null;
                          },
                        }
                      : {})}
                    onFileCollapsedChange={setDiffFileCollapsed}
                    imagePreviewPath={imagePreviewPath}
                    renderImagePreview={renderImagePreview}
                    markdownPreviewFileKeys={markdownPreviewFileKeys}
                    renderMarkdownPreview={renderMarkdownPreview}
                    renderHeaderPrefix={(fileDiff, fileKey, collapsed) => {
                      return (
                        <DiffFileCollapseToggle
                          filePath={resolveFileDiffPath(fileDiff)}
                          fileKey={fileKey}
                          collapsed={collapsed}
                          needsLoad={Boolean(
                            fileDiff.cacheKey?.endsWith(":pending") &&
                            !collapsedDiffFileKeys.has(fileKey),
                          )}
                          onToggle={toggleDiffFileCollapsed}
                          onLoadFile={loadUnfoldedFile}
                        />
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
                    resizable
                    storageKey="t3code:diff-file-tree-width"
                    defaultWidthFraction={0.4}
                    resizeLabel={gt`Resize Changes files`}
                  >
                    <DiffFileTree
                      ariaLabel={gt`${{ section: reviewSectionTitle }} files`}
                      entries={fileTreeEntries}
                      // Per thread, not per scope, so changing scope keeps folders collapsed.
                      expansionKey={panelThreadRef ? scopedThreadKey(panelThreadRef) : undefined}
                      selectedPath={selectedFilePath}
                      revealRequestId={selectedFileRevealRequestId}
                      onSelectFile={(filePath) => {
                        revealDiffFile(filePath, rememberExternalReveal);
                      }}
                    />
                  </FileExplorerPane>
                ) : null}
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <div className="space-y-2">
                  {/* A failed edit records the provider's message when it has no patch. */}
                  {toolCallSelection && toolCallItem?.status === "failed" ? null : (
                    <p className="text-2xs text-muted-foreground/75">
                      {renderablePatch?.kind === "raw" ? renderablePatch.reason : null}
                    </p>
                  )}
                  <pre
                    className={cn(
                      "max-h-[72vh] rounded-md border border-border/70 bg-background/70 p-3 font-mono text-2xs leading-relaxed text-muted-foreground/90",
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
          </div>
        </>
      )}
    </DiffPanelShell>
  );
}
