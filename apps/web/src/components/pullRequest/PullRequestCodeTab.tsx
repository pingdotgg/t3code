import { usePullRequestReviewKey } from "./usePullRequestReviewKey";
import { ReviewIcon as MorphIcon } from "~/components/ReviewIcon";
import { FlaskConicalOffIcon } from "lucide-react";
import {
  EMPTY_PULL_REQUEST_DIFF_FOLDS,
  foldAllPullRequestDiffs,
  isFileDiffCollapsed,
  withFileDiffFold,
  withPullRequestDiffFold,
  type FileDiffFoldChoices,
  type PullRequestDiffFolds,
} from "@t3tools/client-runtime/pull-request-diff-fold";
import {
  parsePullRequestAnchor,
  pullRequestDiffPathMatches,
  pullRequestLinkCommit,
  resolvePullRequestAnchorRange,
} from "@t3tools/shared/pullRequestAnchor";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { textDirection } from "~/textDirection";
import {
  reviewFileChapterIndex,
  reviewFileGroup,
  type ReviewFileGroup,
} from "@t3tools/shared/reviewFileClassification";
import { createPortal } from "react-dom";
import { ReviewPath } from "../diffs/ReviewPath";
import { reviewPositionLabel } from "@t3tools/client-runtime/review-selection";
import { PullRequestAttachments } from "./PullRequestAttachments";
import type {
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewAnnotationArgs, CodeViewDiffItem, CodeViewHandle } from "@pierre/diffs/react";
import type {
  EnvironmentId,
  PullRequestDetailView,
  PullRequestDiffSide,
  PullRequestDiffResult,
  PullRequestOmittedFileStat,
  PullRequestRef,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestThreadCommentsResult,
  ScopedThreadRef,
  PullRequestThreadComment,
} from "@t3tools/contracts";
import { SOURCE_CONTROL_MEDIA_ASSET } from "@t3tools/contracts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderTreeIcon,
  InfoIcon,
  MessageSquareOffIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  createContext,
  use,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { mSource, msg, T, useGT, useMessages, Var, plural, part, select } from "gt-react";

import { observeIntersection } from "~/lib/observeIntersection";
import {
  isReviewFileVisible,
  reviewCommentCounts,
  toggleReviewCommit,
  reviewCommitSelection,
  reviewCommitScope,
  latestReviewedCommit,
} from "@t3tools/client-runtime/review-workspace";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useClientSettings, updateClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { areAllDiffFilesCollapsed } from "~/lib/diffCollapse";
import {
  pullRequestFindingKey,
  type PullRequestChatSubject,
  type PullRequestFinding,
} from "./pullRequestDetail.logic";
import {
  canEditPullRequestComment,
  groupPendingReviewComments,
  reviewThreadReplyTarget,
  canResolvePullRequestThread,
} from "@t3tools/client-runtime/review-editing";
import { fileDiffRows } from "@t3tools/client-runtime/review-guide-tour";
import { PullRequestDiffUnavailableState } from "./PullRequestDiffUnavailableState";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { orderDiffFilesForReview } from "@t3tools/client-runtime/diff-file-order";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import {
  buildFileDiffContentVersion,
  buildFileDiffIdentityKey,
  buildFileDiffRenderKey,
  fnv1a32,
  getDiffLineStat,
  getRenderablePatch,
  useDiffThemeName,
  resolveFileDiffPath,
  resolveFileDiffPreviousPath,
  type RenderablePatch,
} from "~/lib/diffRendering";
import { APP_BASE_NAME } from "~/branding";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import { createPullRequestDiffFileContentsLoader } from "~/lib/diffFileContents";
import {
  buildDiffReviewComment,
  diffReviewSelectionId,
  resolveDiffReviewAnchor,
  type ReviewCommentContext,
} from "~/reviewCommentContext";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { ChatMarkdownAssetImage } from "../chat/ChatMarkdownMedia";
import { DiffPanelLoadingState } from "../DiffPanelShell";
import { useDiffWorkerPool, useDiffWorkerPoolReady } from "../DiffWorkerPoolProvider";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { DiffFileTree } from "../diffs/DiffFileTree";
import { getDiffHeaderFileKey } from "../diffs/diffHeaderClick";
import { FileExplorerPane } from "../files/FileExplorerPane";
import { ReviewChapterRail, ReviewChapterFileLink } from "./ReviewChapterRail";
import { GuideChapterPanel } from "./guide/GuideChapterPanel";
import { ReviewChapterHeader, ReviewChapterProgress } from "./ReviewChapterHeader";
import { useCodeViewFileReveal } from "../diffs/useCodeViewFileReveal";
import { useCodeViewScrollRestore } from "../diffs/useCodeViewScrollRestore";
import { useHideTestFiles } from "../diffs/useHideTestFiles";
import { diffFileTreeEntries } from "../diffs/diffFileTree.logic";
import { StyledDiffCodeView } from "../diffs/StyledDiffCodeView";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";
import { Toggle } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  explainUnanchoredReviewSelection,
  getReviewPositionAnchor,
  InlineReviewThreads,
  PendingReviewCommentCard,
  ReviewThreadCard,
  toViewerSide,
} from "./PullRequestReviewAnnotation";
import { pullRequestCompletionScope } from "./PullRequestMarkdownTextarea";
import { getFileViewedRange, isLineInFileDiff } from "./pullRequestDiff.logic";
import { PullRequestDiffStat, PullRequestMetaLine } from "./pullRequestPresentation";
import { usePullRequestFilesViewed } from "./usePullRequestFilesViewed";
import { hasCutLines } from "@t3tools/shared/diffCutLines";
import { CUT_LINES_CSS, markCutLineNotes } from "./cutLineNotes";
import { DiffDisplayControls } from "../diffs/DiffDisplayControls";
import {
  nextPendingReviewCommentId,
  pullRequestReviewKey,
  usePendingReviewComments,
  type PendingReviewComment,
} from "./pullRequestReviewStore";
import { usePendingReviewCommentActions } from "./usePendingReviewCommentActions";

import { changeRequestTermKind } from "./changeRequestTerm";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TooltipPath } from "../ui/tooltip";

/** Everything pinned to one line of one file: what is already there, and what is being added. */
interface ReviewAnnotationGroup {
  readonly threads: ReadonlyArray<PullRequestReviewThread>;
  readonly pending: ReadonlyArray<PendingReviewComment>;
  readonly draft: boolean;
  readonly image?: { readonly url: string; readonly path: string };
  readonly withheld?: { readonly path: string; readonly status: WithheldFileStatus };
}

type WithheldFileStatus = "idle" | "loading" | "error" | "empty";

type PullRequestDiffTarget = Parameters<typeof pullRequestEnvironment.diff>[0];

// One read per withheld file the reader asked for, so only that file's diff crosses the wire.
const withheldFileDiffsAtom = Atom.family((key: string) => {
  const { environmentId, input, paths } = JSON.parse(key) as {
    readonly environmentId: PullRequestDiffTarget["environmentId"];
    readonly input: PullRequestDiffTarget["input"];
    readonly paths: ReadonlyArray<string>;
  };
  return Atom.make((get) =>
    paths.map((path) =>
      get(pullRequestEnvironment.diff({ environmentId, input: { ...input, path } })),
    ),
  ).pipe(Atom.withLabel(`pull-request-withheld-file-diffs:${key}`));
});

const NO_PATHS: ReadonlyArray<string> = [];

type ReviewAnnotation = DiffLineAnnotation<ReviewAnnotationGroup>;

/** Commits per press of "Show more" in the scope menu. */
const COMMIT_PAGE_SIZE = 10;

const PULL_REQUEST_FILE_TREE_STORAGE_KEY = "t3code.pullRequestFileTreeOpen";

/** One answer from the host: a whole number of files, and where the next one carries on. */
interface DiffSlice {
  readonly source: PullRequestDiffResult;
  readonly cursor: string | null;
  readonly patch: string;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly omittedFileStats: ReadonlyArray<PullRequestOmittedFileStat>;
}

// Show host counts outside the shadow root; hunk totals are zero when hosts withhold hunks.
const REPLACE_FILE_COUNTS_CSS = `
[data-diffs-header] [data-additions-count],
[data-diffs-header] [data-deletions-count] {
  display: none !important;
}`;

/** Nothing loaded yet, as one identity, so the memos below do not see a new array every render. */
const NO_SLICES: ReadonlyArray<DiffSlice> = [];
const NO_PENDING_COMMENTS: ReadonlyArray<PendingReviewComment> = [];

// Query results outlive the panel's slices, so their parses survive closing and reopening
// without retaining anything beyond the query cache's lifetime.
const sliceParses = new WeakMap<PullRequestDiffResult, Map<string, RenderablePatch | null>>();

function parseSlice(slice: DiffSlice, cacheKey: string, ignoreWhitespace: boolean) {
  let parses = sliceParses.get(slice.source);
  if (parses === undefined) {
    parses = new Map();
    sliceParses.set(slice.source, parses);
  }
  if (parses.has(cacheKey)) return parses.get(cacheKey) ?? null;
  const parsed = getRenderablePatch(
    slice.patch,
    cacheKey,
    { compactPartialHunkOffsets: true, ignoreWhitespace },
    // Cached parses keep a raw patch's reason in English; the view resolves it in the UI language.
    mSource,
  );
  parses.set(cacheKey, parsed);
  return parsed;
}

type DiffModel = {
  readonly parsedSlices: ReadonlyArray<RenderablePatch | null>;
  readonly loadedFiles: ReadonlyArray<Extract<RenderablePatch, { kind: "files" }>["files"][number]>;
  readonly sourceFileStats: ReadonlyMap<string, ReturnType<typeof getDiffLineStat>>;
};
const diffModels = new WeakMap<ReadonlyArray<DiffSlice>, Map<string, DiffModel>>();
const patchHashes = new WeakMap<DiffSlice, number>();

// Hashing, ordering and counting every file of a huge pull request costs a second, and the tab
// renders far more often than its slices change, so the model is kept per slice list.
function diffModel(
  slices: ReadonlyArray<DiffSlice>,
  keyPrefix: string,
  ignoreWhitespace: boolean,
): DiffModel {
  let models = diffModels.get(slices);
  if (models === undefined) diffModels.set(slices, (models = new Map()));
  const cached = models.get(keyPrefix);
  if (cached !== undefined) return cached;
  const parsedSlices = slices.map((slice) => {
    let hash = patchHashes.get(slice);
    if (hash === undefined) patchHashes.set(slice, (hash = fnv1a32(slice.patch)));
    // The cache key carries the theme, which the tokenizer caches against, and the patch's
    // hash: a refreshed page reuses its cursor, so position alone would return a stale parse.
    return parseSlice(slice, `${keyPrefix}:${slice.cursor ?? "first"}:${hash}`, ignoreWhitespace);
  });
  const model: DiffModel = {
    parsedSlices,
    loadedFiles: orderDiffFilesForReview(
      parsedSlices.flatMap((parsed) => (parsed?.kind === "files" ? parsed.files : [])),
      resolveFileDiffPath,
    ),
    sourceFileStats: new Map(
      parsedSlices.flatMap((parsed) =>
        parsed?.kind === "files"
          ? parsed.files.map(
              (file, index) =>
                [
                  buildFileDiffRenderKey(file),
                  getDiffLineStat([parsed.sourceFiles[index] ?? file]),
                ] as const,
            )
          : [],
      ),
    ),
  };
  models.set(keyPrefix, model);
  return model;
}

const threadsByPathCache = new WeakMap<
  ReadonlyArray<PullRequestReviewThread>,
  ReadonlyMap<string, ReadonlyArray<PullRequestReviewThread>>
>();

function reviewThreadsByPath(threads: ReadonlyArray<PullRequestReviewThread>) {
  let byPath = threadsByPathCache.get(threads);
  if (byPath === undefined) {
    const grouped = new Map<string, PullRequestReviewThread[]>();
    for (const thread of threads) {
      const list = grouped.get(thread.path);
      if (list) list.push(thread);
      else grouped.set(thread.path, [thread]);
    }
    threadsByPathCache.set(threads, (byPath = grouped));
  }
  return byPath;
}

interface FileViewedToggleState {
  readonly enabled: boolean;
  readonly isViewed: (path: string) => boolean;
  readonly isStale: (path: string) => boolean;
  readonly setFileViewed: (fileKey: string, viewed: boolean, extendRange: boolean) => void;
}

// Context updates viewed toggles without invalidating memoized header portals.
const FileViewedToggleContext = createContext<FileViewedToggleState | null>(null);

function FileViewedToggle({
  fileKey,
  path,
  stat,
}: {
  readonly fileKey: string;
  readonly path: string;
  readonly stat: ReactNode;
}) {
  const gt = useGT();
  const viewedFiles = use(FileViewedToggleContext);
  if (viewedFiles === null || !viewedFiles.enabled) return stat;
  const viewed = viewedFiles.isViewed(path);
  const stale = viewedFiles.isStale(path);
  return (
    <span className="flex items-center gap-3">
      {stat}
      <label
        data-viewed-toggle=""
        className="flex h-8 w-18 shrink-0 cursor-pointer select-none items-center gap-1.5 text-2xs text-muted-foreground"
        onClick={(event) => event.stopPropagation()}
      >
        <Checkbox
          aria-label={
            stale
              ? gt({ context: "file changed since viewed" })`Changed`
              : gt({ context: "file marked as viewed" })`Viewed`
          }
          checked={viewed}
          onCheckedChange={(next, details) =>
            viewedFiles.setFileViewed(
              fileKey,
              next === true,
              "shiftKey" in details.event && details.event.shiftKey === true,
            )
          }
        />
        {stale ? (
          <SharedTooltipTrigger
            render={<span className="text-warning-foreground" />}
            label={
              <>
                <T>This file has been pushed to since you marked it viewed.</T>
              </>
            }
            side="bottom"
          >
            <T context="file changed since viewed">Changed</T>
          </SharedTooltipTrigger>
        ) : (
          <span className="@max-xs:hidden">
            <T context="file marked as viewed">Viewed</T>
          </span>
        )}
      </label>
    </span>
  );
}

/** A group while it is still gathering what belongs on its line. */
interface MutableAnnotationGroup {
  readonly side: PullRequestDiffSide;
  readonly line: number;
  readonly threads: PullRequestReviewThread[];
  readonly pending: PendingReviewComment[];
  draft: boolean;
}

interface DraftAnchor {
  // A refresh re-keys every file's render key, so the draft finds its file by identity and content.
  readonly identityKey: string;
  readonly fileVersion: number;
  readonly path: string;
  /** What the file was called before the change, for the hosts that resolve a position by both. */
  readonly oldPath: string | null;
  readonly position: PullRequestReviewPosition;
  readonly startPosition?: PullRequestReviewPosition;
  /** The selected lines used for the comment and composer context. */
  readonly range: SelectedLineRange;
}

// The viewer remounts a file's annotations when a refresh re-keys it, so draft text lives outside.
const draftCommentTexts = new WeakMap<DraftAnchor, string>();

function PullRequestDraftCommentAnnotation({
  draft,
  ...props
}: Omit<ComponentProps<typeof DiffCommentAnnotation>, "text" | "onTextChange"> & {
  readonly draft: DraftAnchor;
}) {
  const [text, setText] = useState(() => draftCommentTexts.get(draft) ?? "");
  return (
    <DiffCommentAnnotation
      {...props}
      text={text}
      onTextChange={(next) => {
        setText(next);
        draftCommentTexts.set(draft, next);
      }}
    />
  );
}

/** A range of the diff and the reader's request for the agent. */
export interface PullRequestAgentSelectionInput {
  /** The marked lines, already in the shape the composer draws and the agent reads. */
  readonly comment: ReviewCommentContext;
  readonly request: string;
}

// A fold belongs to the file even when filtering or a refresh replaces its viewer item.
function buildFileDiffFoldKey(fileDiff: FileDiffMetadata): string {
  return buildFileDiffIdentityKey(fileDiff);
}

function isRemovedLine(fileDiff: FileDiffMetadata, oldLine: number): boolean {
  return fileDiff.hunks.some((hunk) => {
    let next = hunk.deletionStart;
    return hunk.hunkContent.some((content) => {
      const count = content.type === "context" ? content.lines : content.deletions;
      const removed = content.type === "change" && oldLine >= next && oldLine < next + count;
      next += count;
      return removed;
    });
  });
}

function newestCommitsFirst({ commits, provider }: PullRequestDetailView) {
  // GitHub already lists a PR's commits oldest first, even ones that share a timestamp.
  if (provider === "github") return commits.toReversed();
  // GitLab preserves UTC offsets, so compare instants.
  return commits
    .map((commit) => ({ commit, at: Date.parse(commit.committedDate) }))
    .sort((a, b) => b.at - a.at)
    .map(({ commit }) => commit);
}

// Session-only: switching threads unmounts the panel, and the Code tab comes back as it was left.
const foldsByScopeKey = new Map<string, PullRequestDiffFolds>();

function PullRequestCodeTab({
  scrollerRef,
  environmentId,
  threadRef = null,
  reference,
  detail,
  selectedCommitOid,
  onSelectedCommitChange,
  pendingFinding,
  fixFindingLabel: requestedFixFindingLabel,
  onFixFinding,
  onAddToChat,
  onAddToAgentSelection,
  onAddThreadCommentToComposer,
  onAddPendingToComposer,
  onRefresh,
  refreshToken = 0,
  backgroundRefreshToken = 0,
  revealRequest = null,
  revealUrl,
  onRevealSettled,
  guideFallback = false,
  guideStatus,
  viewControlsTarget,
}: {
  guideStatus?: ReactNode;
  viewControlsTarget?: HTMLElement | null;
  /** Before a Guide is ready, keep its chapter layout with files grouped by type. */
  guideFallback?: boolean;
  scrollerRef: (node: HTMLDivElement | null) => void;
  environmentId: EnvironmentId;
  threadRef?: ScopedThreadRef | null;
  reference: PullRequestRef;
  detail: PullRequestDetailView;
  /** Commit whose diff is open. Null keeps the whole pull-request diff selected. */
  selectedCommitOid: string | null;
  onSelectedCommitChange: (oid: string | null) => void;
  /** The hand-off currently preparing, if any, so only the finding it belongs to says so. */
  pendingFinding?: string | null;
  fixFindingLabel?: string;
  onFixFinding?: (finding: PullRequestFinding) => void;
  /** Absent where there is no composer beside the panel to add a conversation to. */
  onAddToChat?: (subject: PullRequestChatSubject) => void;
  onAddToAgentSelection?: (input: PullRequestAgentSelectionInput) => void;
  onAddThreadCommentToComposer?:
    | ((thread: PullRequestReviewThread, comment: PullRequestThreadComment) => void)
    | undefined;
  onAddPendingToComposer?: ((comment: PendingReviewComment) => void) | undefined;
  onRefresh: () => void;
  /** Bumped by the panel's refresh button: drop the accumulated pages and re-read the diff. */
  refreshToken?: number;
  backgroundRefreshToken?: number;
  /** A clicked link to a file or line range, until onRevealSettled reports it shown. */
  revealUrl?: string | undefined;
  onRevealSettled?: ((revealUrl: string) => void) | undefined;
  /** A file another tab asked to show. A new nonce asks again for the same path. */
  revealRequest?: {
    readonly path: string;
    readonly nonce: number;
    readonly line?: number | null;
    readonly side?: PullRequestDiffSide;
    readonly threadId?: string;
  } | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const fixFindingLabel = requestedFixFindingLabel ?? gt`Fix in a thread`;
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  // Initialize the shared tokenizer and workers while the diff request is still pending.
  const workerPoolReady = useDiffWorkerPoolReady(useDiffWorkerPool());
  const settings = useClientSettings((settings) => ({
    pullRequestViewing: settings.pullRequestViewing,
    diffFilesCollapsed: settings.diffFilesCollapsed,
    diffIgnoreWhitespace: settings.diffIgnoreWhitespace,
    diffLayout: settings.diffLayout,
    wordWrap: settings.wordWrap,
  }));
  const [lastViewedFileKey, setLastViewedFileKey] = useState<string | null>(null);
  // A change of any size can carry hundreds of commits, and a menu that long is a scroll rather
  // than a choice. The rest arrive ten at a time, on request.
  const [visibleCommitCount, setVisibleCommitCount] = useState(COMMIT_PAGE_SIZE);
  const diffLayout = settings.diffLayout;
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? settings.wordWrap;
  const [ignoreWhitespaceOverride, setIgnoreWhitespaceOverride] = useState<boolean | null>(null);
  const ignoreWhitespace = ignoreWhitespaceOverride ?? settings.diffIgnoreWhitespace;
  const [fileTreeOpen, setFileTreeOpen] = useLocalStorage(
    PULL_REQUEST_FILE_TREE_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const [hideTestFiles, setHideTestFiles] = useHideTestFiles();
  const commentsOnly = !guideFallback && settings.pullRequestViewing.commentsOnly;
  const hideReviewed = !guideFallback && settings.pullRequestViewing.hideReviewed;
  const groupByType = guideFallback || settings.pullRequestViewing.groupByType;
  const [selectedChapter, setSelectedChapter] = useState<ReviewFileGroup>("code");
  const [chapterRailOpen, setChapterRailOpen] = useState(false);
  const canSetChapterViewed = useAtomValue(
    pullRequestEnvironment.setFilesViewed.permissionAtom(environmentId),
  );
  const scrollElement = useRef<HTMLDivElement | null>(null);
  const savedScroll = useRef<number | null>(null);
  const setScroller = (node: HTMLDivElement | null) => {
    scrollElement.current = node;
    scrollerRef(node);
  };
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  const [draft, setDraft] = useState<DraftAnchor | null>(null);
  const [threadPending, setThreadPending] = useState(false);
  const [orphansOpen, setOrphansOpen] = useState(false);
  // Scope slices before reset to prevent using a previous pull request's data or cursor.
  const [sliceState, setSliceState] = useState<{
    readonly key: string;
    readonly cursor: string | null;
    readonly slices: ReadonlyArray<DiffSlice>;
  }>({ key: "", cursor: null, slices: NO_SLICES });

  const referenceKey = pullRequestReviewKey(reference);
  const orderedCommits = newestCommitsFirst(detail);
  const commitOids = orderedCommits.toReversed().map((entry) => entry.oid);
  // A commit opened from the timeline or left selected across a force-push may no longer be
  // part of the pull request; read it as "All commits" instead of requesting its diff.
  const commit =
    selectedCommitOid !== null && reviewCommitSelection(commitOids, selectedCommitOid).length > 0
      ? selectedCommitOid
      : null;
  const scopeKey = JSON.stringify([environmentId, referenceKey, commit]);
  // The panel keeps this mounted across pull requests, so an open composer would otherwise
  // survive the switch and attach its comment to whichever one is on screen when it is sent.
  const [stateScopeKey, setStateScopeKey] = useState(scopeKey);
  const [folds, setFoldsState] = useState(
    () => foldsByScopeKey.get(scopeKey) ?? EMPTY_PULL_REQUEST_DIFF_FOLDS,
  );
  const setFolds = (update: (current: PullRequestDiffFolds) => PullRequestDiffFolds) =>
    setFoldsState((current) => {
      const next = update(current);
      foldsByScopeKey.set(scopeKey, next);
      return next;
    });
  const foldGroup = (path: string) => {
    const group = isTestChangedFile(path) ? folds.test : folds.source;
    return group.override === null && settings.diffFilesCollapsed
      ? { ...group, override: "folded" as const }
      : group;
  };
  const setFoldChoices = (
    path: string,
    update: (choices: FileDiffFoldChoices) => FileDiffFoldChoices,
  ) => setFolds((current) => withPullRequestDiffFold(current, isTestChangedFile(path), update));
  if (stateScopeKey !== scopeKey) {
    setStateScopeKey(scopeKey);
    setLastViewedFileKey(null);
    setDraft(null);
    setSelectedLines(null);
    setFoldsState(foldsByScopeKey.get(scopeKey) ?? EMPTY_PULL_REQUEST_DIFF_FOLDS);
    setVisibleCommitCount(COMMIT_PAGE_SIZE);
    setOrphansOpen(false);
    setSelectedChapter("code");
    setChapterRailOpen(false);
    setSliceState({ key: scopeKey, cursor: null, slices: NO_SLICES });
  }

  const loadedSlices = sliceState.key === scopeKey ? sliceState.slices : NO_SLICES;
  const cursor = sliceState.key === scopeKey ? sliceState.cursor : null;
  const diffQuery = useEnvironmentQuery(
    pullRequestEnvironment.diff({
      environmentId,
      input: {
        ...reference,
        ...(cursor === null ? {} : { cursor }),
        ...(commit === null ? {} : { commit }),
      },
    }),
    messages,
  );
  const [appliedPage, setAppliedPage] = useState<{
    readonly data: typeof diffQuery.data;
    readonly cursor: string | null;
    readonly scopeKey: string;
  } | null>(null);
  const data = diffQuery.data;
  if (
    data !== null &&
    (appliedPage?.data !== data ||
      appliedPage.cursor !== cursor ||
      appliedPage.scopeKey !== scopeKey)
  ) {
    setAppliedPage({ data, cursor, scopeKey });
    setSliceState((previous) => {
      const slices = previous.key === scopeKey ? previous.slices : NO_SLICES;
      const next = {
        source: data,
        cursor,
        patch: data.patch,
        truncated: data.truncated,
        nextCursor: data.nextCursor,
        omittedFileStats: data.omittedFileStats ?? [],
      };
      const index = slices.findIndex((slice) => slice.cursor === cursor);
      if (index === -1) {
        return { key: scopeKey, cursor, slices: [...slices, next] };
      }
      const existing = slices[index];
      if (
        existing !== undefined &&
        existing.patch === next.patch &&
        existing.truncated === next.truncated &&
        existing.nextCursor === next.nextCursor &&
        existing.source.withheldFilesReadable === next.source.withheldFilesReadable &&
        existing.omittedFileStats.length === next.omittedFileStats.length &&
        existing.omittedFileStats.every((file, index) => {
          const refreshed = next.omittedFileStats[index];
          return (
            refreshed !== undefined &&
            refreshed.path === file.path &&
            refreshed.additions === file.additions &&
            refreshed.deletions === file.deletions
          );
        })
      ) {
        return previous;
      }
      // Drop later slices when replacing a changed page; their cursors target the old diff.
      return { key: scopeKey, cursor, slices: [...slices.slice(0, index), next] };
    });
  }
  // The refresh button rereads from the first page rather than the page the reader is on:
  // pages are positions in one snapshot of the diff, and a fresh snapshot starts over.
  const refreshFirstDiffPage = useAtomRefresh(
    pullRequestEnvironment.diff({
      environmentId,
      input: { ...reference, ...(commit === null ? {} : { commit }) },
    }),
  );
  const reviewKey = usePullRequestReviewKey(environmentId, reference);
  const [editingReviewKey, setEditingReviewKey] = useState(reviewKey);
  if (editingReviewKey !== reviewKey) {
    setEditingReviewKey(reviewKey);
    setDraft(null);
    setSelectedLines(null);
  }
  const storedPendingComments = usePendingReviewComments(reviewKey, detail.reviewThreads);
  const { add: addComment, ready: reviewReady } = usePendingReviewCommentActions(
    environmentId,
    reference,
  );
  const pendingComments = reviewReady ? storedPendingComments : NO_PENDING_COMMENTS;
  const replyToThread = useAtomCommand(pullRequestEnvironment.replyToThread, {
    reportFailure: false,
  });
  const setThreadResolution = useAtomCommand(pullRequestEnvironment.setThreadResolution, {
    reportFailure: false,
  });
  const updateComment = useAtomCommand(pullRequestEnvironment.updateComment, {
    reportFailure: false,
  });
  const loadThreadComments = useAtomCommand(pullRequestEnvironment.threadComments, {
    reportFailure: false,
  });
  const getDiffFileContents = useAtomCommand(pullRequestEnvironment.diffFileContents);
  const loadDiffFiles = createPullRequestDiffFileContentsLoader(getDiffFileContents, {
    environmentId,
    reference,
    commit,
    cacheKey: `pull-request:${referenceKey}:${detail.updatedAt}:${commit ?? "all"}`,
  });

  // What is offered is the intersection of two different questions: what this host can do at
  // all, and what this account may do on this repository. Either one saying no means a control
  // that would only ever end in a refusal.
  const review = (() => {
    const hostReview = detail.capabilities.review;
    const viewer = detail.viewerPermissions;
    return {
      inlineComment: hostReview.inlineComment && viewer.comment,
      reply: hostReview.reply && viewer.comment,
      resolve: hostReview.resolve && viewer.resolve,
    };
  })();
  // A comment is posted against the pull request's head diff, so a line number taken from one
  // commit's own diff would land somewhere else entirely. Commenting waits for the whole change.
  const canCommentOnLines = reviewReady && review.inlineComment && commit === null;
  const rangeComments = detail.capabilities.review.rangeComment === true;
  const canSelectLines =
    commit === null && (canCommentOnLines || onAddToAgentSelection !== undefined);
  const [withheldLoads, setWithheldLoads] = useState<{
    readonly scope: string;
    readonly paths: ReadonlyArray<string>;
    /** The fold key each loaded file was last shown under. */
    readonly shownKeys: ReadonlyMap<string, string>;
  }>({ scope: "", paths: NO_PATHS, shownKeys: new Map() });
  const withheldPaths = withheldLoads.scope === scopeKey ? withheldLoads.paths : NO_PATHS;
  const withheldInput = { ...reference, ...(commit === null ? {} : { commit }) };
  const atomRegistry = useContext(RegistryContext);
  const withheldFileDiff = (path: string) =>
    pullRequestEnvironment.diff({ environmentId, input: { ...withheldInput, path } });
  const refreshWithheldFiles = useEffectEvent(() => {
    for (const path of withheldPaths) atomRegistry.refresh(withheldFileDiff(path));
  });
  const {
    parsedSlices,
    loadedFiles: pagedFiles,
    sourceFileStats,
  } = diffModel(
    loadedSlices,
    `pull-request:${scopeKey}:${ignoreWhitespace}:${groupByType}`,
    ignoreWhitespace,
  );
  const withheldResults = useAtomValue(
    withheldFileDiffsAtom(
      JSON.stringify({ environmentId, input: withheldInput, paths: withheldPaths }),
    ),
  );
  // A refetch keeps showing the last patch, whose lines may not exist at the new head.
  const withheldRefetching = withheldResults.some((result) => result.waiting);
  const withheldStatuses = new Map<string, WithheldFileStatus>();
  const withheldFiles = new Map<string, (typeof pagedFiles)[number]>();
  const cutFiles = new Set<unknown>();
  withheldPaths.forEach((path, index) => {
    const result = withheldResults[index];
    if (result === undefined) return;
    // A failed refresh still carries the earlier patch; show the failure instead of stale code.
    const data = result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null);
    if (data === null) {
      withheldStatuses.set(path, result._tag === "Failure" ? "error" : "loading");
      return;
    }
    const parsed = parseSlice(
      {
        source: data,
        cursor: null,
        patch: data.patch,
        truncated: false,
        nextCursor: null,
        omittedFileStats: [],
      },
      `pull-request:${scopeKey}:withheld:${path}`,
      // Cut lines can match up to the cut and differ after it; hiding them would drop changes.
      false,
    );
    const file = parsed?.kind === "files" ? parsed.files[0] : undefined;
    if (file !== undefined && file.hunks.length > 0) {
      withheldFiles.set(path, file);
      if (hasCutLines(data.patch)) cutFiles.add(file);
    } else withheldStatuses.set(path, "empty");
  });
  // A withheld patch opens on first load and keeps its choice when its fold key changes.
  const rekeyed = [...withheldFiles].flatMap(([path, file]) => {
    const key = buildFileDiffFoldKey(file);
    return withheldLoads.shownKeys.get(path) === key ? [] : [[path, key] as const];
  });
  if (withheldLoads.scope === scopeKey && rekeyed.length > 0) {
    setWithheldLoads({
      ...withheldLoads,
      shownKeys: new Map([...withheldLoads.shownKeys, ...rekeyed]),
    });
    for (const [path, key] of rekeyed) {
      const shown = withheldLoads.shownKeys.get(path);
      setFoldChoices(path, (current) => {
        const collapsed = shown === undefined ? (current.get(key) ?? false) : current.get(shown);
        return collapsed === undefined ? current : withFileDiffFold(current, key, collapsed);
      });
    }
  }
  const loadedFiles =
    withheldFiles.size === 0
      ? pagedFiles
      : // A refreshed page may carry the file's patch itself now.
        pagedFiles.map((file) =>
          file.hunks.length === 0 ? (withheldFiles.get(resolveFileDiffPath(file)) ?? file) : file,
        );
  const loadWithheldFile = (path: string) => {
    // The read is keyed without the head, so even a first load must not reuse an older one.
    atomRegistry.refresh(withheldFileDiff(path));
    if (withheldPaths.includes(path)) return;
    setWithheldLoads({
      scope: scopeKey,
      paths: [...withheldPaths, path],
      shownKeys: withheldLoads.scope === scopeKey ? withheldLoads.shownKeys : new Map(),
    });
  };
  const linkAnchor = parsePullRequestAnchor(revealUrl);
  const linkFile =
    linkAnchor?.kind === "diff"
      ? loadedFiles.find((file) =>
          pullRequestDiffPathMatches(linkAnchor.digest, resolveFileDiffPath(file)),
        )
      : undefined;
  const pendingLinkPath = linkFile ? resolveFileDiffPath(linkFile) : null;
  // The linked file stays shown past the test-file filter after the link settles.
  const [revealedLink, setRevealedLink] = useState<{
    readonly scope: string;
    readonly path: string;
  } | null>(null);
  const linkPath = pendingLinkPath ?? (revealedLink?.scope === scopeKey ? revealedLink.path : null);
  const testFileCount = loadedFiles.filter((file) =>
    isTestChangedFile(resolveFileDiffPath(file)),
  ).length;
  const files = hideTestFiles
    ? loadedFiles.filter((file) => {
        const path = resolveFileDiffPath(file);
        return path === revealRequest?.path || path === linkPath || !isTestChangedFile(path);
      })
    : loadedFiles;
  const hiddenTestFileCount = loadedFiles.length - files.length;
  const nextCursor = loadedSlices.at(-1)?.nextCursor ?? null;
  const draftFile =
    draft === null
      ? undefined
      : loadedFiles.find((file) => buildFileDiffIdentityKey(file) === draft.identityKey);
  const draftFileKey =
    draftFile !== undefined && buildFileDiffContentVersion(draftFile) === draft?.fileVersion
      ? buildFileDiffRenderKey(draftFile)
      : null;
  if (draft !== null && draftFileKey === null) {
    // Never attach the draft to lines of a changed file; one missing mid-refresh may come back.
    if (draftFile !== undefined || (loadedSlices.length > 0 && nextCursor === null)) {
      setDraft(null);
      setSelectedLines(null);
    }
  }
  const filePaths = files.map((file) => resolveFileDiffPath(file));
  // Offered under a commit scope as well as from the whole change, because reading a change one
  // commit at a time is what the scope is for. The tick is kept against the change request rather
  // than the scope it was made in, so clearing a file here clears it everywhere.
  const viewedFilesStore = detail.capabilities.viewedFiles;
  const filesViewed = usePullRequestFilesViewed({
    environmentId,
    reference,
    enabled: viewedFilesStore !== undefined,
  });
  const {
    setViewed,
    refresh: refreshFilesViewed,
    enabled: filesViewedEnabled,
    isViewed: isFileViewed,
    isStale: isFileViewedStale,
  } = filesViewed;
  const appliedRefreshToken = useRef(refreshToken);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new refresh token clears loaded slices and refetches the first diff page and viewed files
  useEffect(() => {
    if (appliedRefreshToken.current === refreshToken) return;
    appliedRefreshToken.current = refreshToken;
    setSliceState({ key: scopeKey, cursor: null, slices: NO_SLICES });
    // An equal refetch keeps the answer's identity, so the emptied slices refill only if the
    // applied page is forgotten too.
    setAppliedPage(null);
    refreshFirstDiffPage();
    refreshWithheldFiles();
    refreshFilesViewed();
  }, [refreshToken, scopeKey, refreshFirstDiffPage, refreshFilesViewed]);
  const appliedBackgroundRefreshToken = useRef(backgroundRefreshToken);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a background refresh token refetches the first diff page and viewed files while keeping slices
  useEffect(() => {
    if (appliedBackgroundRefreshToken.current === backgroundRefreshToken) return;
    appliedBackgroundRefreshToken.current = backgroundRefreshToken;
    // Keeping slices mounted preserves scroll; the page merge invalidates changed pages.
    setSliceState((previous) => ({ ...previous, cursor: null }));
    refreshFirstDiffPage();
    refreshWithheldFiles();
    refreshFilesViewed();
  }, [backgroundRefreshToken, refreshFirstDiffPage, refreshFilesViewed]);
  // What a slice withheld: the host declining to inline part of it, or a patch the viewer could
  // not structure and so dropped. Neither says anything about there being more to fetch.
  const withheldContent =
    loadedSlices.some((slice) => slice.truncated) ||
    parsedSlices.some((parsed) => parsed?.kind === "raw");

  const codeViewReveal = useCodeViewFileReveal();
  // Placing a conversation takes more than its file being in the diff: its line has to fall
  // inside a hunk that was rendered. One that does not is drawn nowhere, so it belongs in the
  // off-diff list rather than disappearing between the two.
  const { threads: visibleHostThreads, pendingComments: unthreadedPendingComments } =
    groupPendingReviewComments(detail.reviewThreads, pendingComments);

  const completionScope = pullRequestCompletionScope(detail, environmentId, reference);
  const threadsByPath = reviewThreadsByPath(visibleHostThreads);
  const placedThreadIds = (() => {
    const placed = new Set<string>();
    // Commit diffs use different line coordinates; list conversations separately.
    if (commit !== null) return placed;
    for (const file of files) {
      for (const thread of threadsByPath.get(resolveFileDiffPath(file)) ?? []) {
        if (thread.line !== null && isLineInFileDiff(file, thread.side, thread.line)) {
          placed.add(thread.id);
        }
      }
    }
    return placed;
  })();

  const imageRevision = commit ?? detail.headSha;
  const rawFileUrl = sourceControlClients.find(detail.provider)?.rawFileUrl;
  const repositoryUrl = sourceControlClients.parseChangeRequestUrl(detail.url)?.link.repositoryUrl;
  // Hosts send no patch for an image, so its expanded row shows the file at this revision.
  const imagePreviewUrl = (fileDiff: FileDiffMetadata, path: string) =>
    fileDiff.hunks.length === 0 &&
    fileDiff.type !== "deleted" &&
    isWorkspaceImagePreviewPath(path) &&
    imageRevision !== undefined &&
    rawFileUrl !== undefined &&
    repositoryUrl !== undefined
      ? rawFileUrl({ repositoryUrl, sha: imageRevision, path })
      : null;

  // Hashing what the annotations show is the costly part of an item's version, and none of it
  // moves when a file is ticked or folded, so it is kept apart from the two that do.
  const annotatedFiles = files.map((fileDiff) => {
    const fileKey = buildFileDiffRenderKey(fileDiff);
    const path = resolveFileDiffPath(fileDiff);
    // One annotation per line, so a line that already carries a conversation shows a new
    // comment underneath it rather than in place of it.
    const groups = new Map<string, MutableAnnotationGroup>();
    // Stacked view draws a context row once, so its old side shares the new side's annotation.
    const contextNewLines = new Map<number, number>();
    const groupAt = (anchorSide: PullRequestDiffSide, anchorLine: number) => {
      if (anchorSide === "left" && diffLayout !== "split" && contextNewLines.size === 0) {
        for (const row of fileDiffRows(fileDiff)) {
          if (row.oldLine !== null && row.newLine !== null) {
            contextNewLines.set(row.oldLine, row.newLine);
          }
        }
      }
      const contextLine = anchorSide === "left" ? contextNewLines.get(anchorLine) : undefined;
      const side = contextLine === undefined ? anchorSide : "right";
      const line = contextLine ?? anchorLine;
      const key = `${side}:${line}`;
      const existing = groups.get(key);
      if (existing) return existing;
      const created: MutableAnnotationGroup = {
        side,
        line,
        threads: [],
        pending: [],
        draft: false,
      };
      groups.set(key, created);
      return created;
    };

    for (const thread of threadsByPath.get(path) ?? []) {
      if (thread.line === null || !placedThreadIds.has(thread.id)) continue;
      groupAt(thread.side, thread.line).threads.push(thread);
    }
    // Pending comments anchor to the head diff exactly like host threads do, so a
    // commit's diff must not place them either — the same line means other code there.
    if (commit === null) {
      for (const comment of unthreadedPendingComments) {
        if (comment.path !== path) continue;
        const anchor = getReviewPositionAnchor(comment.position);
        groupAt(anchor.side, anchor.line).pending.push(comment);
      }
    }
    if (draft !== null && draftFileKey === fileKey) {
      const anchor = getReviewPositionAnchor(draft.position);
      groupAt(anchor.side, anchor.line).draft = true;
    }

    const annotations: ReviewAnnotation[] = [...groups.values()].map((group) => ({
      side: toViewerSide(group.side),
      lineNumber: group.line,
      metadata: { threads: group.threads, pending: group.pending, draft: group.draft },
    }));
    const imageUrl = imagePreviewUrl(fileDiff, path);
    if (imageUrl !== null) {
      annotations.push({
        side: "additions",
        lineNumber: 0,
        metadata: { threads: [], pending: [], draft: false, image: { url: imageUrl, path } },
      });
    } else if (fileDiff.hunks.length === 0 && omittedFileStats.has(path)) {
      annotations.push({
        side: "additions",
        lineNumber: 0,
        metadata: {
          threads: [],
          pending: [],
          draft: false,
          withheld: { path, status: withheldStatuses.get(path) ?? "idle" },
        },
      });
    }
    return {
      fileKey,
      foldKey: buildFileDiffFoldKey(fileDiff),
      path,
      fileDiff,
      annotations,
      // The viewer redraws annotations only when their version changes.
      annotationsVersion: fnv1a32(
        annotations
          .map(
            ({ side, lineNumber, metadata }) =>
              `${side}:${lineNumber}:${metadata.image?.url ?? ""}:${metadata.withheld?.status ?? ""}:${metadata.draft ? "d" : ""}:${metadata.pending
                .map(
                  (comment) =>
                    `${comment.id}:${comment.body}:${comment.hostedComment?.commentId ?? ""}`,
                )
                .join(",")}:${metadata.threads
                .map(
                  (thread) =>
                    `${thread.id}:${thread.isResolved ? "r" : ""}:${
                      thread.isOutdated ? "o" : ""
                    }:${thread.commentCount ?? ""}:${thread.nextCommentsCursor ?? ""}:${thread.comments
                      .map(
                        (comment) =>
                          `${comment.id}:${comment.author?.login ?? ""}:${comment.createdAt}:${comment.body}:${(
                            comment.reactions ?? []
                          )
                            .map((r) => `${r.content}:${r.count}:${r.viewerHasReacted ? "v" : ""}`)
                            .join(",")}`,
                      )
                      .join(";")}`,
                )
                .join(",")}`,
          )
          .join("|"),
      ),
    };
  });

  const withheldFilesReadable = loadedSlices[0]?.source.withheldFilesReadable === true;
  // A stale mark means the file changed since it was viewed; Fold all and Expand all outrank marks.
  const foldsAsViewed = (path: string) =>
    filesViewedEnabled && isFileViewed(path) && !isFileViewedStale(path);
  const commentCounts = reviewCommentCounts(
    files.map((file) => ({
      path: resolveFileDiffPath(file),
      previousPath: resolveFileDiffPreviousPath(file),
    })),
    detail.reviewThreads,
    pendingComments,
  );
  const filteredFiles = annotatedFiles.filter(
    ({ path }) =>
      path === revealRequest?.path ||
      path === linkPath ||
      isReviewFileVisible(
        { hideReviewed, commentsOnly },
        isFileViewed(path),
        (commentCounts.get(path)?.unresolved ?? 0) > 0,
      ),
  );
  const diffComplete =
    loadedSlices.length > 0 &&
    nextCursor === null &&
    !diffQuery.isPending &&
    diffQuery.error === null;
  const chapterIndex = reviewFileChapterIndex({
    completePaths:
      commit === null && viewedFilesStore === "host" && filesViewed.filePaths !== null
        ? filesViewed.filePaths
        : diffComplete && !withheldContent
          ? filePaths
          : null,
    loadedFiles: annotatedFiles,
    visibleFiles: filteredFiles,
    getPath: (file) => file.path,
  });
  const chapters = groupByType ? chapterIndex.chapters : [];
  const chapterPosition = Math.max(
    0,
    chapters.findIndex((chapter) => chapter.id === selectedChapter),
  );
  const chapter = chapters[chapterPosition] ?? null;
  const chapterReviewComplete =
    chapterIndex.complete && (!filesViewedEnabled || (filesViewed.ready && !filesViewed.truncated));
  const chapterCountsPending =
    filesViewed.error || filesViewed.truncated || diffQuery.error
      ? gt("File counts unavailable")
      : gt("Loading file counts…");
  const items = ((): CodeViewDiffItem<ReviewAnnotationGroup>[] =>
    (chapter?.visibleFiles ?? filteredFiles).map(
      ({ fileKey, foldKey, path, fileDiff, annotations, annotationsVersion }) => {
        const group = foldGroup(path);
        const collapsed = isFileDiffCollapsed(
          foldKey,
          group.override,
          group.choices,
          foldsAsViewed(path),
        );
        // Ticking a file that is already folded changes no fold, so without this the box on
        // screen would keep saying the opposite of what the count says.
        const viewedMark = filesViewedEnabled
          ? `e${isFileViewed(path) ? "v" : ""}${isFileViewedStale(path) ? "s" : ""}`
          : "";
        return {
          id: fileKey,
          type: "diff" as const,
          fileDiff,
          annotations,
          collapsed,
          version: fnv1a32(`${collapsed ? "1" : "0"}:${viewedMark}:${annotationsVersion}`),
        };
      },
    ))();
  const omittedFileStats = new Map(
    loadedSlices.flatMap((slice) =>
      slice.omittedFileStats.map((file) => [file.path, file] as const),
    ),
  );
  const fileKeys = items.map((item) => item.id);
  const collapsedFileKeys = new Set(
    items.filter((item) => item.collapsed === true).map((item) => item.id),
  );
  const allFilesCollapsed = areAllDiffFilesCollapsed(fileKeys, collapsedFileKeys);
  const fileTreeEntries = diffFileTreeEntries(items.map((item) => item.fileDiff)).map((entry) => ({
    ...entry,
    reviewed: isFileViewed(entry.path),
    unresolvedComments: commentCounts.get(entry.path)?.unresolved ?? 0,
  }));
  const folderReviewEntries = diffFileTreeEntries(annotatedFiles.map((file) => file.fileDiff)).map(
    (entry) => ({
      ...entry,
      reviewed: isFileViewed(entry.path),
    }),
  );
  const displayedChapter = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores the code viewer DOM scroll position after chapter and reviewed-file changes
  useLayoutEffect(() => {
    const chapterId = chapter?.id ?? null;
    if (displayedChapter.current !== chapterId) {
      displayedChapter.current = chapterId;
      savedScroll.current = null;
      scrollElement.current?.scrollTo({ top: 0 });
    }
    if (savedScroll.current !== null && scrollElement.current) {
      scrollElement.current.scrollTop = savedScroll.current;
      savedScroll.current = null;
    }
  });
  const chapterId = chapter?.id ?? null;
  const [selectionChapter, setSelectionChapter] = useState(chapterId);
  if (selectionChapter !== chapterId) {
    setSelectionChapter(chapterId);
    setSelectedLines(null);
  }

  // Do not re-arm the visible sentinel after failure; it would retry indefinitely.
  const canLoadNextSlice =
    nextCursor !== null &&
    nextCursor !== cursor &&
    !diffQuery.isPending &&
    diffQuery.error === null;
  const loadNextSlice = () => {
    if (nextCursor === null) return;
    setSliceState((previous) => ({ ...previous, cursor: nextCursor }));
  };
  const codeViewScroll = useCodeViewScrollRestore(
    scopeKey,
    loadedSlices.length > 0 && nextCursor === null,
    canLoadNextSlice ? loadNextSlice : null,
  );
  const attachCodeView = useStableCallback(
    (handle: CodeViewHandle<ReviewAnnotationGroup, undefined> | null) => {
      codeViewScroll.attach(handle);
      codeViewReveal.attach(handle);
    },
  );
  const sentinelRef = (node: HTMLDivElement | null) => {
    if (node === null || !canLoadNextSlice) return;
    return observeIntersection(
      node,
      (entry) => {
        if (entry.isIntersecting) loadNextSlice();
      },
      { rootMargin: "240px" },
    );
  };

  const toggleFile = (fileKey: string) => {
    const file = annotatedFiles.find((file) => file.fileKey === fileKey);
    if (file === undefined) return;
    const { path, foldKey } = file;
    const { override } = foldGroup(path);
    const viewed = foldsAsViewed(path);
    setFoldChoices(path, (current) =>
      withFileDiffFold(current, foldKey, !isFileDiffCollapsed(foldKey, override, current, viewed)),
    );
  };

  const setFileViewed = (fileKey: string, viewed: boolean, extendRange: boolean) => {
    savedScroll.current = scrollElement.current?.scrollTop ?? null;
    const range = getFileViewedRange(
      annotatedFiles,
      fileKey,
      extendRange ? lastViewedFileKey : null,
    );
    setLastViewedFileKey(fileKey);
    for (const file of range) {
      // A commit's diff names that commit's version of the file, not the head's.
      setViewed(file.path, viewed, commit === null ? file.fileDiff.newObjectId : undefined);
    }
    for (const file of range) {
      const collapsed = foldGroup(file.path).override === null ? undefined : viewed;
      setFoldChoices(file.path, (current) => withFileDiffFold(current, file.foldKey, collapsed));
    }
  };

  const revealFile = (path: string, range?: SelectedLineRange) => {
    const file = filteredFiles.find((candidate) => candidate.path === path);
    if (file && groupByType) setSelectedChapter(reviewFileGroup(path));
    if (file === undefined) return;
    codeViewScroll.discard();
    // Record the unfold even when already open, so a Viewed mark that loads later cannot fold it.
    setFoldChoices(path, (current) => withFileDiffFold(current, file.foldKey, false));
    if (range) setSelectedLines({ id: file.fileKey, range });
    codeViewReveal.request(file.fileKey, range);
  };

  const setChapterViewed = (paths: ReadonlyArray<string>, reviewed: boolean) => {
    const selected = new Set(paths);
    const remaining = new Set(paths);
    for (const file of annotatedFiles) {
      if (!selected.has(file.path)) continue;
      setFileViewed(file.fileKey, reviewed, false);
      remaining.delete(file.path);
    }
    for (const path of remaining) setViewed(path, reviewed);
  };
  const chapterSummaries = chapters.map((candidate, index) => {
    const members = candidate.files;
    const reviewedCount = members.filter(isFileViewed).length;
    const stat = annotatedFiles
      .filter((file) => reviewFileGroup(file.path) === candidate.id)
      .reduce(
        (total, file) => {
          const next = sourceFileStats.get(file.fileKey) ?? getDiffLineStat([file.fileDiff]);
          return {
            additions: total.additions + next.additions,
            deletions: total.deletions + next.deletions,
          };
        },
        { additions: 0, deletions: 0 },
      );
    return {
      title: candidate.title,
      reviewed: chapterReviewComplete && reviewedCount === members.length,
      stat: diffComplete ? stat : null,
      detail:
        index !== chapterPosition ? (
          <span>
            {chapterReviewComplete
              ? gt(
                  "{total, plural, one {{reviewed} of {total} files reviewed} other {{reviewed} of {total} files reviewed}}",
                  { reviewed: reviewedCount, total: members.length },
                )
              : chapterCountsPending}
          </span>
        ) : null,
      ...(filesViewed.enabled && canSetChapterViewed
        ? {
            review: {
              reviewedCount,
              fileCount: members.length,
              disabled: !chapterReviewComplete,
              onSetReviewed: (reviewed: boolean) => {
                setChapterViewed(members, reviewed);
              },
            },
          }
        : {}),
    };
  });

  // Answered once the requested file has arrived: a large diff may still be paging when the
  // request comes in, so it waits for the slice that carries the path rather than dropping it.
  const answeredReveal = useRef<number | null>(null);
  const answerReveal = useEffectEvent(() => {
    if (revealRequest === null || answeredReveal.current === revealRequest.nonce) return;
    if (diffQuery.isPending || diffQuery.error !== null) return;
    if (
      revealRequest.threadId &&
      !placedThreadIds.has(revealRequest.threadId) &&
      nextCursor === null
    ) {
      setOrphansOpen(true);
      scrollElement.current?.scrollTo({ top: 0 });
      answeredReveal.current = revealRequest.nonce;
      return;
    }
    if (!filteredFiles.some((file) => file.path === revealRequest.path)) {
      // The reader is not scrolling toward it, so the sentinel would never ask for its slice.
      if (canLoadNextSlice) loadNextSlice();
      return;
    }
    answeredReveal.current = revealRequest.nonce;
    revealFile(
      revealRequest.path,
      revealRequest.line == null
        ? undefined
        : {
            start: revealRequest.line,
            end: revealRequest.line,
            side: toViewerSide(revealRequest.side ?? "right"),
          },
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the mounted code viewer once a requested file and its conversation load
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- A reveal may open its conversation or advance the diff cursor.
    answerReveal();
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Re-check the external reveal as its files and conversations load.
    canLoadNextSlice,
    diffQuery.isPending,
    diffQuery.error,
    nextCursor,
    files,
    filteredFiles,
    placedThreadIds,
    revealRequest,
  ]);

  const toggleAllFiles = () => {
    const shownTestKeys = annotatedFiles.flatMap((file) =>
      isTestChangedFile(file.path) ? [file.foldKey] : [],
    );
    codeViewScroll.discard();
    setFolds((current) =>
      foldAllPullRequestDiffs(
        current,
        allFilesCollapsed ? "expanded" : "folded",
        hideTestFiles ? { shownKeys: shownTestKeys } : null,
      ),
    );
  };

  const beginComment = (
    range: SelectedLineRange | null,
    context: { item: CodeViewItem<ReviewAnnotationGroup> },
    explainInvalidSelection = false,
  ) => {
    if (!range || !canSelectLines || withheldRefetching) return;
    const item = context.item;
    if (item.type !== "diff") return;
    const file = files.find((candidate) => buildFileDiffRenderKey(candidate) === item.id);
    if (!file) return;
    // On a host without ranged comments a range collapses to its last line: one that silently
    // lost its first line there would be worse than one line.
    const path = resolveFileDiffPath(file);
    const previousPath = resolveFileDiffPreviousPath(file);
    const sourceFile = parsedSlices
      .flatMap((slice) => (slice?.kind === "files" ? slice.sourceFiles : []))
      .find((candidate) => resolveFileDiffPath(candidate) === path);
    const anchor =
      (sourceFile && resolveDiffReviewAnchor(sourceFile, range, rangeComments)) ??
      resolveDiffReviewAnchor(file, range, rangeComments);
    if (anchor === null) {
      if (explainInvalidSelection) explainUnanchoredReviewSelection(messages);
      return;
    }
    setDraft({
      identityKey: buildFileDiffIdentityKey(file),
      fileVersion: buildFileDiffContentVersion(file),
      path,
      oldPath: previousPath === path ? null : previousPath,
      ...anchor,
      range,
    });
  };

  // Built here because the parsed diff only lives here, and built by the same function the
  // thread panel's own line selection uses — the gesture is the same one, so a second reading of
  // the hunks would only be a second place for it to drift.
  const finishSelection = (
    anchor: DraftAnchor,
    text: string,
    onFinish: (comment: ReviewCommentContext) => void,
  ) => {
    const comment =
      draftFile === undefined || draftFileKey === null
        ? null
        : buildDiffReviewComment({
            id: `pull-request-selection:${diffReviewSelectionId(draftFileKey, anchor.range)}`,
            sectionId: `pull-request:${detail.number}`,
            // oxlint-disable-next-line t3code/no-untranslated-copy -- context title sent to the agent
            sectionTitle: `PR #${detail.number} review`,
            filePath: anchor.path,
            fileDiff: draftFile,
            range: anchor.range,
            text,
          });
    setDraft(null);
    setSelectedLines(null);
    if (comment !== null) onFinish(comment);
  };

  // Stable props preserve viewer portals during selection, typing, and review updates.
  const refreshDiffQuery = diffQuery.refresh;
  const hasVisibleItems = items.length > 0;
  const renderCodeViewFooter = () =>
    // An empty filtered chapter keeps its navigation and totals. Loading failures belong
    // only to an outstanding cursor, rather than a failed refresh of a finished diff.
    nextCursor === null ? (
      !hasVisibleItems ? (
        <p className="px-4 py-5 text-sm text-muted-foreground">
          <T>No files match the viewing options.</T>
        </p>
      ) : null
    ) : (
      <div
        ref={sentinelRef}
        className="flex items-center justify-center gap-2 py-2 text-xs text-muted-foreground"
      >
        {diffQuery.error !== null ? (
          <>
            <span>
              <T>The rest of this diff could not be loaded.</T>
            </span>
            <Button size="xs" variant="outline" onClick={refreshDiffQuery}>
              <T>Retry</T>
            </Button>
          </>
        ) : diffQuery.isPending ? (
          gt`Loading more files...`
        ) : null}
      </div>
    );

  const renderHeaderPrefix = (item: CodeViewItem<ReviewAnnotationGroup>) => {
    // The item the viewer is drawing already carries the state the memo settled on, so the
    // chevron follows it rather than recomputing the default here.
    const collapsed = item.collapsed === true;
    return (
      <Button
        size="icon-micro"
        variant="ghost-muted"
        data-diff-file-key={item.id}
        aria-expanded={!collapsed}
        aria-label={collapsed ? gt`Expand diff` : gt`Collapse diff`}
        className="mr-1"
        onClick={(event) => {
          event.stopPropagation();
          toggleFile(item.id);
        }}
      >
        {collapsed ? (
          <ChevronRightIcon className="size-4" />
        ) : (
          <ChevronDownIcon className="size-4" />
        )}
      </Button>
    );
  };

  const fileViewedToggle = {
    enabled: filesViewed.enabled,
    isViewed: filesViewed.isViewed,
    isStale: filesViewed.isStale,
    setFileViewed,
  };
  const renderHeaderMetadata = (item: CodeViewItem<ReviewAnnotationGroup>) => {
    if (item.type !== "diff") return null;
    let { additions, deletions } = sourceFileStats.get(item.id) ?? getDiffLineStat([item.fileDiff]);
    const path = resolveFileDiffPath(item.fileDiff);
    if (additions === 0 && deletions === 0) {
      const withheld = omittedFileStats.get(path);
      if (withheld) ({ additions, deletions } = withheld);
    }
    return (
      <FileViewedToggle
        fileKey={item.id}
        path={path}
        stat={
          <PullRequestDiffStat
            additions={additions}
            deletions={deletions}
            className="font-mono text-2xs [&>span]:w-[5ch] [&>span]:text-right"
          />
        }
      />
    );
  };

  const diffViewOptions = {
    diffStyle: diffLayout === "split" ? ("split" as const) : ("unified" as const),
    lineDiffType: "none" as const,
    overflow: wordWrap ? ("wrap" as const) : ("scroll" as const),
    theme: diffThemeName,
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
    themeType: resolvedTheme,
    stickyHeaders: true,
    // Full contents would not match the cut lines, and would bring back the lines just cut.
    loadDiffFiles: (fileDiff: FileDiffMetadata) =>
      cutFiles.has(fileDiff)
        ? Promise.reject(
            new Error(messages(msg("Unchanged lines are unavailable in a file with cut lines."))),
          )
        : loadDiffFiles(fileDiff),
    enableGutterUtility: canSelectLines && draft === null && !withheldRefetching,
    enableLineSelection: canSelectLines && draft === null && !withheldRefetching,
    onGutterUtilityClick: beginComment,
    // A gutter click also ends a selection, so only the selection explains a missing anchor.
    onLineSelectionEnd: (
      range: SelectedLineRange | null,
      context: { item: CodeViewItem<ReviewAnnotationGroup> },
    ) => beginComment(range, context, true),
    onPostRender: (fileContainer: HTMLElement, instance: object) => {
      codeViewScroll.flush();
      codeViewReveal.flush();
      // Containers are reused across files, so the flag is set or cleared on every render.
      fileContainer.toggleAttribute(
        "data-cut-lines",
        "fileDiff" in instance && cutFiles.has(instance.fileDiff),
      );
      if (withheldFiles.size > 0) markCutLineNotes(fileContainer);
    },
    onItemCollapsedChange: (
      _item: CodeViewItem<ReviewAnnotationGroup>,
      nextItem: CodeViewItem<ReviewAnnotationGroup>,
    ) => {
      if (nextItem.type !== "diff") return;
      setFoldChoices(resolveFileDiffPath(nextItem.fileDiff), (current) =>
        withFileDiffFold(
          current,
          buildFileDiffFoldKey(nextItem.fileDiff),
          nextItem.collapsed === true,
        ),
      );
    },
  };

  const runThreadCommand = async (
    label: string,
    run: () => Promise<{ readonly _tag: string }>,
  ): Promise<boolean> => {
    if (threadPending) return false;
    setThreadPending(true);
    const result = await run();
    setThreadPending(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: label });
      return false;
    }
    onRefresh();
    return true;
  };

  const renderThreadCard = (thread: PullRequestReviewThread, hidden?: boolean) => (
    <ReviewThreadCard
      // Host thread ids can collide across pull requests.
      key={`${reference.projectId}#${reference.number}:${thread.id}`}
      thread={thread}
      revealRequest={revealRequest?.threadId === thread.id ? revealRequest.nonce : undefined}
      workspaceRoot={detail.workspaceRoot}
      canReply={review.reply}
      canResolve={review.resolve && canResolvePullRequestThread(detail, thread)}
      canReact={detail.capabilities.reactions === true}
      environmentId={environmentId}
      reference={reference}
      completionScope={completionScope}
      pending={threadPending}
      fixPending={pendingFinding === pullRequestFindingKey({ kind: "thread", thread })}
      fixLabel={fixFindingLabel}
      {...(onFixFinding ? { onFix: () => onFixFinding({ kind: "thread", thread }) } : {})}
      {...(onAddToChat
        ? { onAddToChat: (loaded) => onAddToChat({ kind: "thread", thread: loaded }) }
        : {})}
      onLoadMore={async (cursor): Promise<PullRequestThreadCommentsResult | null> => {
        const result = await loadThreadComments({
          environmentId,
          input: { ...reference, threadId: thread.id, cursor },
        });
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: messages(msg("More comments could not be loaded")),
          });
          return null;
        }
        return result.value;
      }}
      onReply={(body) =>
        runThreadCommand(messages(msg("Reply could not be posted")), () =>
          replyToThread({
            environmentId,
            input: { ...reference, ...reviewThreadReplyTarget(thread), body },
          }),
        )
      }
      // A conversation on a line is made of review comments, whatever the host filed them as.
      canEditComment={(comment) =>
        canEditPullRequestComment(detail, {
          author: comment.author,
          kind: "review-comment",
          canEdit: comment.canEdit,
        })
      }
      onEditComment={(commentId, body) =>
        runThreadCommand(messages(msg("The comment could not be saved")), () =>
          updateComment({
            environmentId,
            input: { ...reference, commentId, kind: "review-comment", body },
          }),
        )
      }
      onToggleResolved={() =>
        void setThreadResolution({
          environmentId,
          input: { ...reference, threadId: thread.id, resolved: !thread.isResolved },
        }).then((result) => {
          if (result._tag === "Failure") {
            toastManager.add({
              type: "error",
              title: messages(msg("The conversation could not be updated")),
            });
          }
        })
      }
      onReacted={onRefresh}
      {...(hidden === undefined ? {} : { hidden })}
      onAddToComposer={
        onAddThreadCommentToComposer
          ? (comment) => onAddThreadCommentToComposer(thread, comment)
          : undefined
      }
    />
  );

  const renderAnnotation = (...[annotation]: CodeViewAnnotationArgs<ReviewAnnotationGroup>) => (
    // Folded resolved conversations alone add no row, so the code reads straight through.
    <div className="relative font-sans text-foreground has-[>:not([data-resolved-threads])]:py-1">
      {annotation.metadata.image ? (
        <div className="flex justify-center p-3">
          <ChatMarkdownAssetImage
            environmentId={environmentId}
            resource={{
              _tag: SOURCE_CONTROL_MEDIA_ASSET,
              cwd: detail.workspaceRoot,
              url: annotation.metadata.image.url,
              repository: detail.repository,
            }}
            alt={annotation.metadata.image.path}
          />
        </div>
      ) : null}
      {annotation.metadata.withheld ? (
        <WithheldFileNotice
          {...annotation.metadata.withheld}
          onLoad={withheldFilesReadable ? loadWithheldFile : undefined}
        />
      ) : null}
      <InlineReviewThreads
        threads={annotation.metadata.threads}
        renderThread={renderThreadCard}
        revealedThreadId={revealRequest?.threadId}
      />
      {annotation.metadata.pending.map((comment) => (
        <PendingReviewCommentCard
          key={comment.id}
          onAddToComposer={
            onAddPendingToComposer ? () => onAddPendingToComposer(comment) : undefined
          }
          comment={comment}
          environmentId={environmentId}
          reference={reference}
          canCopyLink={detail.capabilities.review.draftComment === true}
        />
      ))}
      {annotation.metadata.draft && draft && canSelectLines ? (
        <PullRequestDraftCommentAnnotation
          draft={draft}
          environmentId={environmentId}
          projectId={reference.projectId}
          ownerKey={JSON.stringify([reviewKey, draft])}
          kind="draft"
          renderAttachments={(onTextChange, onBusyChange, textarea) => (
            <PullRequestAttachments
              environmentId={environmentId}
              reference={reference}
              onTextChange={onTextChange}
              textareaRef={{ current: textarea }}
              onBusyChange={onBusyChange}
            />
          )}
          rangeLabel={`${draft.path} · ${reviewPositionLabel(draft.position, draft.startPosition, messages)}`}
          completionScope={canCommentOnLines ? completionScope : null}
          submitLabel={canCommentOnLines ? gt`Add to review` : gt`Add to agent`}
          {...(canCommentOnLines && onAddToAgentSelection
            ? {
                secondaryAction: {
                  label: gt`Add to agent`,
                  onAction: (text: string) =>
                    finishSelection(draft, text, (comment) =>
                      onAddToAgentSelection({ comment, request: text }),
                    ),
                },
              }
            : {})}
          onCancel={() => {
            setDraft(null);
            setSelectedLines(null);
          }}
          onComment={(body) => {
            if (!canCommentOnLines) {
              if (onAddToAgentSelection) {
                finishSelection(draft, body, (comment) =>
                  onAddToAgentSelection({ comment, request: body }),
                );
              }
              return;
            }
            addComment(
              {
                id: nextPendingReviewCommentId(),
                path: draft.path,
                ...(draft.oldPath === null ? {} : { oldPath: draft.oldPath }),
                ...(draft.startPosition === undefined
                  ? {}
                  : { startPosition: draft.startPosition }),
                position: draft.position,
                body,
              },
              detail.capabilities.review.draftComment === true,
            );
            setDraft(null);
            setSelectedLines(null);
          }}
        />
      ) : null}
    </div>
  );

  // Clear obsolete commit scopes even when an empty list hides the dropdown.
  const selectedOids = reviewCommitSelection(commitOids, commit);
  const selectedCommit = orderedCommits.find((entry) => entry.oid === commit);
  const lastReviewedSha = latestReviewedCommit(detail.comments, detail.viewer);
  const lastReviewedIndex = lastReviewedSha === null ? -1 : commitOids.indexOf(lastReviewedSha);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A refreshed host commit list can invalidate the parent selection.
  useEffect(() => {
    if (selectedCommitOid !== null && selectedOids.length === 0) onSelectedCommitChange(null);
  }, [selectedCommitOid, onSelectedCommitChange, selectedOids.length]);
  const scopeLabel = selectedCommit
    ? selectedCommit.messageHeadline
    : commit === null
      ? gt("All commits")
      : gt("{count, plural, one {{count} commit} other {{count} commits}}", {
          count: selectedOids.length,
        });
  const reportedFileCount = selectedCommit ? selectedCommit.changedFiles : detail.changedFiles;
  const scopeFileCount = hideTestFiles ? 0 : (reportedFileCount ?? 0);
  const fileCount = Math.max(scopeFileCount, files.length);
  const fileCountSuffix =
    nextCursor !== null && (scopeFileCount === 0 || scopeFileCount < fileCount) ? "+" : "";
  const usePullRequestViewedCount =
    viewedFilesStore === "host" &&
    commit === null &&
    !hideTestFiles &&
    filesViewed.viewedCount <= fileCount;
  const viewedCount = usePullRequestViewedCount
    ? filesViewed.viewedCount
    : filePaths.filter(isFileViewed).length;
  const viewedCountSuffix =
    !usePullRequestViewedCount &&
    (nextCursor !== null || files.length < fileCount) &&
    viewedCount < filesViewed.viewedCount
      ? "+"
      : "";
  const hiddenTestFilesLabel =
    hiddenTestFileCount > 0
      ? gt`${plural(
          { count: hiddenTestFileCount },
          {
            one: part`${{ count: hiddenTestFileCount }} test file hidden`,
            other: part`${{ count: hiddenTestFileCount }} test files hidden`,
          },
        )}`
      : null;
  const changeIgnoreWhitespace = (next: boolean) => {
    setIgnoreWhitespaceOverride(next);
    setDraft(null);
    setSelectedLines(null);
  };
  const displayControls = (
    <DiffDisplayControls
      whitespace={ignoreWhitespace}
      wordWrap={wordWrap}
      onWrapChange={setWordWrapOverride}
      onWhitespaceChange={changeIgnoreWhitespace}
      filters={
        guideFallback
          ? []
          : [
              {
                label: gt("Hide reviewed"),
                checked: hideReviewed,
                disabled: !filesViewed.enabled,
                onCheckedChange: (checked) =>
                  updateClientSettings({
                    pullRequestViewing: {
                      ...settings.pullRequestViewing,
                      hideReviewed: checked,
                    },
                  }),
              },
              {
                label: gt("Hide without unresolved comments"),
                checked: commentsOnly,
                onCheckedChange: (checked) =>
                  updateClientSettings({
                    pullRequestViewing: {
                      ...settings.pullRequestViewing,
                      commentsOnly: checked,
                    },
                  }),
              },
              {
                label: gt("Group by file type"),
                checked: groupByType,
                onCheckedChange: (checked) =>
                  updateClientSettings({
                    pullRequestViewing: {
                      ...settings.pullRequestViewing,
                      groupByType: checked,
                    },
                  }),
              },
            ]
      }
    />
  );
  const toolbarContent = (
    <div className="@container flex h-10 min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background px-4 text-xs text-muted-foreground">
      <div className="flex min-w-0 flex-1 items-center gap-3 overflow-x-clip">
        {/* A host that reports no commits has nothing to scope by, and a dropdown whose only
            entry is the scope already showing is a control that does nothing. */}
        {!guideFallback && orderedCommits.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size="xs" variant="secondary" />}
              className="min-w-0 max-w-64 shrink-[999]"
              aria-label={gt`Diff scope: ${{ scope: scopeLabel }}`}
            >
              <span
                className={cn("truncate", selectedCommit && "hidden @xl:inline")}
                dir={textDirection(scopeLabel)}
              >
                {scopeLabel}
              </span>
              {selectedCommit ? (
                <span className="truncate font-mono @xl:hidden">
                  {selectedCommit.oid.slice(0, 7)}
                </span>
              ) : null}
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-w-[min(28rem,calc(100vw-2rem))]">
              <DropdownMenuItem closeOnClick onClick={() => onSelectedCommitChange(null)}>
                <T>All commits</T>
              </DropdownMenuItem>
              <DropdownMenuItem
                closeOnClick
                disabled={lastReviewedIndex < 0 || lastReviewedIndex === commitOids.length - 1}
                onClick={() =>
                  onSelectedCommitChange(reviewCommitScope(commitOids.slice(lastReviewedIndex + 1)))
                }
              >
                <T>Since last reviewed</T>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {orderedCommits.slice(0, visibleCommitCount).map((entry) =>
                detail.provider === "github" ? (
                  <DropdownMenuCheckboxItem
                    key={entry.oid}
                    closeOnClick={false}
                    checked={selectedOids.includes(entry.oid)}
                    onCheckedChange={() =>
                      onSelectedCommitChange(
                        reviewCommitScope(
                          toggleReviewCommit(
                            commitOids,
                            commit === null ? [] : selectedOids,
                            entry.oid,
                          ),
                        ),
                      )
                    }
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ReviewPath
                        className="min-w-0 truncate"
                        dir={textDirection(entry.messageHeadline)}
                        path={entry.messageHeadline}
                      />
                      <span className="ml-auto shrink-0 font-mono text-xs">
                        {entry.oid.slice(0, 7)}
                      </span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ) : (
                  <DropdownMenuItem
                    key={entry.oid}
                    closeOnClick
                    onClick={() => onSelectedCommitChange(entry.oid)}
                  >
                    {entry.messageHeadline}
                  </DropdownMenuItem>
                ),
              )}
              {orderedCommits.length > visibleCommitCount ? (
                // Kept out of the radio group: it changes how much of the list is on screen
                // rather than what the diff is scoped to.
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => setVisibleCommitCount((count) => count + COMMIT_PAGE_SIZE)}
                >
                  <span className="text-muted-foreground">
                    {gt`${plural(
                      { count: orderedCommits.length - visibleCommitCount },
                      {
                        one: part`Show more (${{ count: orderedCommits.length - visibleCommitCount }} left)`,
                        other: part`Show more (${{ count: orderedCommits.length - visibleCommitCount }} left)`,
                      },
                    )}`}
                  </span>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {/* One count, and the caveats as icons that carry their own words. Spelled out they
            competed for a strip this narrow and every one of them truncated to nothing. */}
        <PullRequestMetaLine>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="tabular-nums">
              {gt`${plural(
                { count: fileCount },
                {
                  one: part`${{ count: fileCount }} file`,
                  other: part`${{ count: fileCount }} files`,
                },
              )}`}
              {fileCountSuffix}
            </span>
            {hiddenTestFilesLabel !== null && (files.length > 0 || nextCursor !== null) ? (
              <span className="hidden items-center gap-1.5 @2xl:flex">
                <span aria-hidden className="text-muted-foreground/50">
                  ·
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="link"
                  onClick={() => setHideTestFiles(false)}
                >
                  {hiddenTestFilesLabel}
                </Button>
              </span>
            ) : null}
          </span>
          {filesViewed.enabled && files.length > 0 ? (
            <span className="flex min-w-0 items-center gap-1 tabular-nums">
              {/* Named on a host that keeps no record of its own, so the reader is told whose
                  ticks these are without having to find the icon beside them. The count holds its
                  width and the wording gives way, so the narrow right panel keeps its controls. */}
              <span className="shrink-0">
                {viewedCount}
                {viewedCountSuffix} / {fileCount}
                {fileCountSuffix}
              </span>
              <span className="truncate">
                {viewedFilesStore === "environment"
                  ? gt`viewed in ${{ app: APP_BASE_NAME }}`
                  : gt({ context: "files marked as viewed" })`viewed`}
              </span>
              {viewedFilesStore === "environment" ? (
                <SharedTooltipTrigger
                  render={<span className="flex shrink-0 items-center" />}
                  label={
                    <>
                      <T>
                        This host keeps no shared record of which files you have read, so these
                        ticks are kept by this environment. They follow you between the apps
                        connected to it, but the host's own web UI will not show them.
                      </T>
                    </>
                  }
                  side="bottom"
                >
                  <InfoIcon
                    aria-label={gt`These ticks are kept here, not on the host`}
                    className="text-muted-foreground size-3.5"
                  />
                </SharedTooltipTrigger>
              ) : null}
              {filesViewed.error !== null ? (
                <SharedTooltipTrigger
                  render={<span className="flex shrink-0 items-center" />}
                  label={
                    <>
                      <T>
                        The boxes below are whatever was last read, and empty if nothing has been
                        read yet. <Var>{filesViewed.error}</Var>
                      </T>
                    </>
                  }
                  side="bottom"
                >
                  <TriangleAlertIcon
                    aria-label={gt`Your ticks could not be read`}
                    className="size-3.5 text-warning-foreground"
                  />
                </SharedTooltipTrigger>
              ) : null}
              {filesViewed.truncated ? (
                <SharedTooltipTrigger
                  render={<span className="flex shrink-0 items-center" />}
                  label={
                    <>
                      <T>
                        This change has more files than the host will report ticks for in one read,
                        so the count is short and some boxes below start empty.
                      </T>
                    </>
                  }
                  side="bottom"
                >
                  <TriangleAlertIcon
                    aria-label={gt`This count covers only part of the change`}
                    className="size-3.5 text-warning-foreground"
                  />
                </SharedTooltipTrigger>
              ) : null}
            </span>
          ) : null}
          {withheldContent ? (
            <SharedTooltipTrigger
              render={<span className="flex shrink-0 items-center" />}
              label={
                <>
                  <T>
                    The host withheld part of this diff: a binary file, or a change too large to
                    inline.
                  </T>
                </>
              }
              side="bottom"
            >
              <TriangleAlertIcon
                aria-label={gt`Some of this diff was not shown`}
                className="size-3.5 text-warning-foreground"
              />
            </SharedTooltipTrigger>
          ) : null}
          {commit !== null && review.inlineComment ? (
            <SharedTooltipTrigger
              render={<span className="flex shrink-0 items-center" />}
              label={
                <>
                  <T>
                    A comment is anchored to the whole change, so switch to All commits to write
                    one.
                  </T>
                </>
              }
              side="bottom"
            >
              <MessageSquareOffIcon
                aria-label={gt`Line comments are written from the whole change`}
                className="size-3.5"
              />
            </SharedTooltipTrigger>
          ) : null}
        </PullRequestMetaLine>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {viewControlsTarget === undefined ? displayControls : null}
        {fileKeys.length > 0 ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={allFilesCollapsed ? gt("Expand all files") : gt("Collapse all files")}
                  onClick={toggleAllFiles}
                />
              }
            >
              <MorphIcon
                className="size-3.5"
                icon={allFilesCollapsed ? ChevronsUpDown : ChevronsDownUp}
              />
              {allFilesCollapsed ? gt("Expand all") : gt("Collapse all")}
            </TooltipTrigger>
            <TooltipPopup side="top">
              {allFilesCollapsed ? gt("Expand all files") : gt("Collapse all files")}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {testFileCount > 0 ? (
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
            label={hideTestFiles ? gt`Show test files` : gt`Hide test files`}
          >
            <FlaskConicalOffIcon className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        {fileKeys.length > 0 ? (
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
        ) : null}
      </div>
    </div>
  );
  // The store clears a settled link after this render, so one link must not reveal twice.
  const answeredLink = useRef<string | null>(null);
  const revealLink = useEffectEvent(() => {
    if (revealUrl === undefined) answeredLink.current = null;
    if (revealUrl === undefined || linkAnchor?.kind !== "diff") return;
    // The panel selects the link's commit after this tab's effects run, so the files on screen
    // can still be another commit's.
    const linkCommit = pullRequestLinkCommit(revealUrl);
    if ((detail.commits.some((entry) => entry.oid === linkCommit) ? linkCommit : null) !== commit) {
      return;
    }
    const key = `${scopeKey}:${revealUrl}`;
    if (answeredLink.current === key) return;
    if (!pendingLinkPath || !filteredFiles.some((file) => file.path === pendingLinkPath)) {
      if (canLoadNextSlice) loadNextSlice();
      // Every page is loaded and none has the file.
      else if (!pendingLinkPath && loadedSlices.length > 0 && nextCursor === null) {
        answeredLink.current = key;
        onRevealSettled?.(revealUrl);
      }
      return;
    }
    answeredLink.current = key;
    setRevealedLink({ scope: scopeKey, path: pendingLinkPath });
    onRevealSettled?.(revealUrl);
    const range =
      linkAnchor.range &&
      resolvePullRequestAnchorRange(
        linkAnchor.range,
        (line) => linkFile !== undefined && isRemovedLine(linkFile, line),
      );
    revealFile(
      pendingLinkPath,
      range
        ? {
            start: range.start,
            end: range.end,
            side: toViewerSide(range.side),
            endSide: toViewerSide(range.endSide),
          }
        : undefined,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages and scrolls the virtual diff to a clicked file or line range
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- revealing unfolds the target and may request the next diff page
    revealLink();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- retries the reveal as diff pages and viewer items arrive
  }, [revealUrl, pendingLinkPath, canLoadNextSlice, items]);
  const toolbar = (
    <>
      {viewControlsTarget ? createPortal(displayControls, viewControlsTarget) : null}
      {guideFallback ? null : toolbarContent}
    </>
  );
  // The toolbar rides above every branch below, not just the one with a patch in it: a commit
  // whose diff is empty or unreadable still needs the scope dropdown that got the reader there.
  const withToolbar = (body: ReactNode) => (
    <div className="flex h-full min-h-0 flex-col">
      {toolbar}
      <div className="@container/guide flex min-h-0 flex-1">
        {guideFallback && guideStatus ? <GuideChapterPanel>{guideStatus}</GuideChapterPanel> : null}
        <div
          key="status"
          ref={setScroller}
          tabIndex={-1}
          data-workspace-focus-default
          className="min-h-0 min-w-0 flex-1 overflow-auto outline-none"
        >
          {guideFallback && guideStatus ? (
            <div className="px-4 py-3 @min-[56rem]/guide:hidden">{guideStatus}</div>
          ) : null}
          {body}
        </div>
      </div>
    </div>
  );

  const term = changeRequestTermKind(sourceControlClients.get(detail.provider).changeRequest);
  const diffLoading = (
    <DiffPanelLoadingState
      label={gt`Loading ${select(
        { term },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} diff...`}
    />
  );
  if (diffQuery.isPending && loadedSlices.length === 0) {
    return withToolbar(diffLoading);
  }

  // A slice that fails once there are files on screen is reported at the end of them instead:
  // the diff already read is worth more than the error that stopped it growing.
  if (diffQuery.error && loadedSlices.length === 0) {
    return withToolbar(
      <PullRequestDiffUnavailableState
        error={diffQuery.error}
        provider={detail.provider}
        url={detail.url}
        threadRef={threadRef}
        onRetry={() => diffQuery.refresh()}
      />,
    );
  }

  // A patch the viewer cannot structure (binary, or a format it does not parse) still has to
  // be readable, so it falls back to the raw text rather than an empty tab. Only once the diff
  // is whole: returning here while a cursor is outstanding would take the sentinel off screen
  // and end the walk, leaving the rest of the change unasked for.
  const rawSlices =
    nextCursor === null
      ? parsedSlices.flatMap((parsed) => (parsed?.kind === "raw" ? [parsed] : []))
      : [];
  if (files.length === 0 && rawSlices.length > 0) {
    return withToolbar(
      <div className="space-y-4 px-4 py-5">
        {rawSlices.map((slice) => (
          <div key={`${slice.reason}:${slice.text.slice(0, 64)}`} className="space-y-2">
            <p className="text-xs text-muted-foreground">{messages(slice.reason)}</p>
            <pre className="whitespace-pre-wrap break-words font-mono text-xs">{slice.text}</pre>
          </div>
        ))}
      </div>,
    );
  }

  if (items.length === 0 && nextCursor === null && chapter === null) {
    if (hiddenTestFilesLabel !== null && files.length === 0) {
      return withToolbar(
        <div className="flex flex-wrap items-center gap-2 px-4 py-5 text-sm text-muted-foreground">
          <p>{hiddenTestFilesLabel}</p>
          <InlineButton onClick={() => setHideTestFiles(false)}>{gt`Show test files`}</InlineButton>
        </div>,
      );
    }
    return withToolbar(
      <p className="px-4 py-5 text-sm text-muted-foreground">
        {files.length > 0
          ? gt("No files match the viewing options.")
          : commit === null
            ? gt(
                "This {term, select, mr {merge request} cr {change request} other {pull request}} has no file changes.",
                { term },
              )
            : gt("This commit has no file changes.")}
      </p>,
    );
  }

  // Wait here rather than in the viewer's own placeholder, so panel focus stays on this scroller.
  if (!workerPoolReady) {
    return withToolbar(diffLoading);
  }

  const orphanThreads = visibleHostThreads.filter((thread) => !placedThreadIds.has(thread.id));
  // A file carrying five stranded conversations should read as that file once rather than as
  // five copies of its path.
  const orphanFiles = new Map<string, PullRequestReviewThread[]>();
  for (const thread of orphanThreads) {
    const existing = orphanFiles.get(thread.path);
    if (existing) existing.push(thread);
    else orphanFiles.set(thread.path, [thread]);
  }

  const unstructured =
    rawSlices.length === 0 ? null : (
      // A slice the viewer cannot structure is still part of the change. Shown under the files
      // that did parse rather than dropped, because the alternative is a diff that silently
      // omits whatever the viewer could not read.
      <div className="space-y-4 border-t border-border/60 px-4 py-5">
        {rawSlices.map((slice) => (
          <div key={`${slice.reason}:${slice.text.slice(0, 64)}`} className="space-y-2">
            <p className="text-xs text-muted-foreground">{messages(slice.reason)}</p>
            <pre className="whitespace-pre-wrap break-words font-mono text-xs">{slice.text}</pre>
          </div>
        ))}
      </div>
    );

  const selectChapter = (position: number) => {
    const next = chapters[position];
    if (!next) return;
    savedScroll.current = null;
    scrollElement.current?.scrollTo({ top: 0 });
    setSelectedLines(null);
    setSelectedChapter(next.id);
    setChapterRailOpen(false);
  };
  const chapterRail = chapter ? (
    <ReviewChapterRail
      ariaLabel={gt("Code review chapters")}
      chapters={chapterSummaries.map((summary, index) => {
        const members = chapters[index]?.files ?? [];
        const reviewedCount = members.filter(isFileViewed).length;
        return {
          ...summary,
          selectedContent:
            index === chapterPosition ? (
              <div className="flex min-w-0 flex-col gap-2 px-2 pb-2">
                {chapterReviewComplete ? (
                  <ReviewChapterProgress
                    reviewedCount={reviewedCount}
                    fileCount={members.length}
                    disabled={!chapterReviewComplete}
                    onSetReviewed={
                      filesViewed.enabled && canSetChapterViewed
                        ? (reviewed) => {
                            setChapterViewed(members, reviewed);
                          }
                        : null
                    }
                  />
                ) : null}
                {!chapterReviewComplete ? (
                  <p className="text-xs text-muted-foreground">{chapterCountsPending}</p>
                ) : null}
                {guideFallback ? (
                  <ul className="flex min-w-0 flex-col gap-0.5">
                    {chapters[index]?.visibleFiles.map((file) => (
                      <li key={file.path}>
                        <ReviewChapterFileLink
                          path={file.path}
                          stat={
                            sourceFileStats.get(file.fileKey) ?? getDiffLineStat([file.fileDiff])
                          }
                          onSelect={() => revealFile(file.path)}
                        />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null,
        };
      })}
      position={chapterPosition}
      onSelect={selectChapter}
    />
  ) : null;

  const chapterHeader = chapter ? (
    <div className="space-y-2 border-b border-border/60 px-4 py-3">
      {guideFallback && guideStatus ? (
        <div className="@min-[56rem]/guide:hidden">{guideStatus}</div>
      ) : null}
      <ReviewChapterHeader
        index={chapterPosition}
        count={chapters.length}
        railOpen={chapterRailOpen}
        onRailOpenChange={setChapterRailOpen}
        rail={chapterRail}
        onStep={(delta) => selectChapter(chapterPosition + delta)}
      />
      <h2 className="text-lg font-semibold text-foreground">{chapter.title}</h2>
    </div>
  ) : null;
  return (
    <div className="@container/guide flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {toolbar}
      {/* Above the code, closed, and counted: these belong to the change rather than to any
            line of it, and in the stream they read as cards dropped into the patch. */}
      {orphanFiles.size > 0 ? (
        <div className="shrink-0 border-b border-border/60">
          <Collapsible open={orphansOpen} onOpenChange={setOrphansOpen}>
            {/* Still a heading, so the section keeps its place in a screen reader's outline;
                the count is spelled out there rather than left as a bare number. */}
            <h2>
              <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-4 py-2 text-left text-xs text-muted-foreground">
                {/* While slices are still arriving a conversation may simply belong to a file
                    that has not landed yet, which is not the same as being off the diff. */}
                <span>
                  {nextCursor === null
                    ? gt`Conversations not on the current diff`
                    : gt`Conversations not on the diff loaded so far`}
                </span>
                <ChevronRightIcon
                  aria-hidden
                  className={cn("size-3.5 transition-transform", orphansOpen && "rotate-90")}
                />
                <span aria-hidden className="tabular-nums">
                  {orphanThreads.length}
                </span>
                <span className="sr-only">
                  {gt`${plural(
                    { count: orphanThreads.length },
                    {
                      one: part`${{ count: orphanThreads.length }} conversation`,
                      other: part`${{ count: orphanThreads.length }} conversations`,
                    },
                  )}`}
                </span>
              </CollapsibleTrigger>
            </h2>
            <CollapsiblePanel>
              {/* Keep room for the diff, but let an active reply form fit at its full height. */}
              <div
                data-review-conversations
                className="max-h-64 space-y-3 overflow-auto px-4 pb-3 has-[[data-review-reply-composer]]:max-h-[min(32rem,50vh)]"
              >
                {[...orphanFiles].map(([path, threads]) => (
                  <div key={path}>
                    <SharedTooltipTrigger
                      render={<p className="truncate px-3 text-xs text-muted-foreground">{path}</p>}
                      label={<TooltipPath>{path}</TooltipPath>}
                    />
                    <div className="mt-1 space-y-2">
                      {threads.map((thread) => (
                        <div key={thread.id}>
                          {thread.line === null ? null : (
                            <p className="px-3 text-xs text-muted-foreground">
                              {thread.startLine === undefined
                                ? gt("{side, select, left {Old line} other {Line}} {line}", {
                                    side: thread.side,
                                    line: thread.line,
                                  })
                                : (thread.startSide ?? thread.side) === thread.side
                                  ? gt(
                                      "{side, select, left {Old lines} other {Lines}} {start}–{end}",
                                      {
                                        side: thread.side,
                                        start: thread.startLine,
                                        end: thread.line,
                                      },
                                    )
                                  : gt(
                                      "{startSide, select, left {Old line} other {Line}} {start} → {side, select, left {old line} other {line}} {end}",
                                      {
                                        startSide: thread.startSide,
                                        side: thread.side,
                                        start: thread.startLine,
                                        end: thread.line,
                                      },
                                    )}
                            </p>
                          )}
                          {renderThreadCard(thread)}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {chapter && guideFallback ? (
          <GuideChapterPanel>
            {guideStatus}
            {chapterRail}
          </GuideChapterPanel>
        ) : chapter ? (
          <aside className="w-64 shrink-0 overflow-y-auto border-r border-border/60 px-3 py-4 @max-[56rem]/guide:hidden">
            {guideStatus}
            {chapterRail}
          </aside>
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Relative wrapper so the review overlay floats over the diff rather than pushing it
              up; the viewer inside still owns its own scrolling. */}
          <div
            className="relative min-h-0 min-w-0 flex-1"
            onWheelCapture={codeViewReveal.cancel}
            onTouchStartCapture={codeViewReveal.cancel}
            onPointerDownCapture={codeViewReveal.cancel}
            onKeyDownCapture={codeViewReveal.cancel}
            // The chevron answers this too, but the whole header row is the target a reader
            // actually aims for. The header lives in the viewer's shadow tree, so the capture
            // listener walks `composedPath` — the only way to see through the shadow boundary.
            onClickCapture={(event) => {
              const composedPath = event.nativeEvent.composedPath?.() ?? [];
              for (const node of composedPath) {
                if (!(node instanceof HTMLElement)) continue;
                // A control inside the header — the collapse chevron — handles itself, and
                // this capture listener fires before its own click does. Leave it alone or
                // the two toggles cancel out.
                if (node instanceof HTMLButtonElement || node instanceof HTMLAnchorElement) {
                  return;
                }
                // A label answers for the control it names and this listener runs before it hears
                // anything, so stopping the press keeps the header from folding what the tick folds.
                if (node.hasAttribute("data-viewed-toggle")) return;
                if (node.hasAttribute("data-diffs-header")) {
                  const filePath = node.querySelector("[data-title]")?.textContent?.trim();
                  if (filePath === undefined || filePath === "") return;
                  const item = items.find(
                    (candidate) => resolveFileDiffPath(candidate.fileDiff) === filePath,
                  );
                  if (item !== undefined) toggleFile(item.id);
                  return;
                }
              }
            }}
          >
            {/* The viewer virtualizes against the element it is told is scrolling and places its
              rows absolutely, so it has to own that element — the thread diff panel hands it the
              same one. Scrolling from a parent instead leaves it painting over its neighbours. */}
            <FileViewedToggleContext value={fileViewedToggle}>
              <StyledDiffCodeView<ReviewAnnotationGroup>
                // Keep scrollbar space stable so file metadata and line numbers do not shift as a
                // diff crosses the overflow boundary. The viewer is itself focusable for keyboard
                // interaction, but its native host outline clips and competes with the focus
                // indicators on its actual controls.
                className="@container h-full overflow-auto [scrollbar-gutter:stable]"
                containerRef={(node) => {
                  node?.setAttribute("data-workspace-focus-default", "");
                  setScroller(node);
                }}
                viewerRef={codeViewReveal.attach}
                items={items}
                selectedLines={selectedLines}
                onSelectedLinesChange={setSelectedLines}
                options={diffViewOptions}
                // The viewer owns the scroll container, so the sentinel that asks for the next slice
                // has to live inside it — at the end of the files, where reaching it means the reader
                // is running out of diff.
                renderCodeViewHeader={() => chapterHeader}
                renderCodeViewFooter={renderCodeViewFooter}
                renderHeaderPrefix={renderHeaderPrefix}
                renderHeaderMetadata={renderHeaderMetadata}
                renderAnnotation={renderAnnotation}
                // Find can ask again before the unfolded file arrives, so this unfolds and never folds.
                unsafeCSSExtra={`${REPLACE_FILE_COUNTS_CSS}\n${CUT_LINES_CSS}`}
              />
            </FileViewedToggleContext>
          </div>
        </div>
        {!guideFallback && fileTreeOpen ? (
          <FileExplorerPane
            resizable
            storageKey="t3code:diff-file-tree-width"
            defaultWidth={320}
            defaultWidthFraction={0.4}
            minWidth={192}
            resizeLabel={gt`Resize PR Code files`}
          >
            <DiffFileTree
              key={chapter?.id ?? "all"}
              headerLabel={chapter ? gt`Files in this chapter` : gt`Files`}
              ariaLabel={gt`${select(
                { term },
                {
                  mr: "Merge request",
                  cr: "Change request",
                  other: "Pull request",
                },
              )} #${{ number: detail.number }} files`}
              entries={fileTreeEntries}
              expansionKey={scopeKey}
              reviewEntries={
                chapter
                  ? folderReviewEntries.filter(
                      (entry) => reviewFileGroup(entry.path) === chapter.id,
                    )
                  : folderReviewEntries
              }
              onSelectFile={revealFile}
              onReviewFiles={
                filesViewed.enabled && canSetChapterViewed && nextCursor === null
                  ? (paths, reviewed) => {
                      const selectedPaths = new Set(paths);
                      for (const item of annotatedFiles) {
                        if (selectedPaths.has(item.path))
                          setFileViewed(item.fileKey, reviewed, false);
                      }
                    }
                  : undefined
              }
              // The tree lists only what has arrived; a footer says so while the diff is still
              // paging, and lets the reader pull the rest in without scrolling for it.
              footer={
                nextCursor === null ? null : (
                  <div className="shrink-0 border-t border-border/60 p-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="w-full"
                      disabled={diffQuery.isPending}
                      onClick={diffQuery.error !== null ? () => diffQuery.refresh() : loadNextSlice}
                    >
                      {diffQuery.error !== null
                        ? gt`Retry`
                        : diffQuery.isPending
                          ? gt`Loading more files...`
                          : gt`Load more files`}
                    </Button>
                  </div>
                )
              }
            />
          </FileExplorerPane>
        ) : null}
      </div>
      {unstructured}
    </div>
  );
}

function WithheldFileNotice({
  path,
  status,
  onLoad,
}: {
  readonly path: string;
  readonly status: WithheldFileStatus;
  readonly onLoad: ((path: string) => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-2 bg-warning/8 px-3 py-2 text-xs text-warning-foreground">
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
      <span>
        {status === "error"
          ? gt`Couldn't load this diff.`
          : status === "empty"
            ? gt`No text diff for this file.`
            : gt`Diff too large to display.`}
      </span>
      {onLoad === undefined || status === "empty" ? null : (
        <Button
          size="micro"
          variant="warning-outline"
          disabled={status === "loading"}
          onClick={() => onLoad(path)}
        >
          {status === "loading" ? gt`Loading...` : status === "error" ? gt`Retry` : gt`Load diff`}
        </Button>
      )}
    </div>
  );
}

export default PullRequestCodeTab;
