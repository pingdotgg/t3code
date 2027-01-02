import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { editorDisplayName } from "@t3tools/client-runtime/contract-labels";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { bidiTitle } from "../../lib/bidi.ts";
import { compactCount } from "../../lib/diffStats.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Query from "effect/ui/Query";
import { CodeTop, sameCodeTop, trackCodeTop } from "../pullRequest/codeViewTop.ts";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FORCED_COLORS_SELECTED } from "../../ui/internal.ts";
import * as Html from "effect/ui/html/Html";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import {
  isRelativePathInsideFolder,
  resolveThreadGitCheckout,
  reviewSectionForRepository,
} from "@t3tools/client-runtime/state/thread-repositories";
import { isWindowsAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { joinPath } from "@t3tools/shared/fileLinks";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  COMMENT_ANNOTATION_ATTRIBUTE,
  DIFF_EMPTY_SLOT,
  diffAnnotationSlot,
  DiffsContainer,
  type CommentableDiffEvent,
  RenderCommentableReviewDiff,
} from "../../lib/pierreDiff.ts";
import {
  AddReviewComment,
  DraftReviewComments,
  RelocateReviewComments,
  RemoveReviewComment,
  threadReviewCommentsKey,
} from "../composer/reviewComments.ts";
import {
  reviewCommentAnchor,
  reviewCommentRangeText,
  ReviewCommentContext,
} from "./reviewCommentContext.ts";
import {
  BranchCommit,
  FilesRequestError,
  FilesApi,
  filesErrorText,
  type ReachableRepositories,
  type TurnDiff,
  type TurnDiffRepository,
} from "../../services/FilesApi.ts";
import { LiveVcsStatus } from "../../queries/LiveVcsStatus.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { CHECKPOINT_DIFF_TRUNCATED_MARKER } from "@t3tools/contracts/checkpointDiff";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EditorId, FileManagerRevealKind } from "@t3tools/contracts/editor";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { projectCommitUrl } from "@t3tools/client-runtime/change-request-links";
import { reviewFileGroupSize } from "@t3tools/client-runtime/state/review";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { OpenFileInEditor } from "../files/fileActions.ts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  FlaskConicalOff,
  FolderTree,
  Info,
  MessageCircle,
  Pencil,
  Pilcrow,
  RefreshCw,
  RotateCw,
  Rows3,
  TextWrap,
  Trash2,
} from "lucide";

import {
  Button,
  InlineButton,
  Input,
  LucideIcon,
  type LucideIconNode,
  Menu,
  PlainButton,
  Popover,
  Switch,
  Textarea,
  Toast,
  Toggle,
  Tooltip,
  VirtualList,
} from "../../ui/index.ts";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  CopyFile,
  CopyFileOutcome,
  copyFileOutcomeToast,
  copyFileStartedToast,
} from "../../lib/copyFile.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";
import { DesktopCopyFile } from "../../lib/desktop.ts";
import { commentEditorKey, commentSendShortcut } from "../../lib/keybindings.ts";
import { FileTypeIcon } from "./panelIcons.ts";
import * as DiffQueries from "./diffQueries.ts";
import { followOvertakenReads } from "./overtakenReads.ts";
import { PatchFile } from "../../domain/patch.ts";
import { ResizeHandle } from "./resize.ts";
import { DiffFileHeaderSkeleton, DiffPanelLoadingState } from "./diffSkeletons.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { storedJson } from "../../lib/storage.ts";
import {
  type DiffDefaultScope,
  isTurnScope,
  readDiffDefaultScope,
  readDiffSelection,
  RUN_SCOPE_PREFIX,
  SaveDiffDefaultScope,
  SaveDiffSelection,
} from "./diffSelection.ts";
import {
  DiffViewSession,
  type DiffViewSessionState,
  DiffWhitespaceOverride,
  panelViewOf,
  type PanelView,
} from "./diffSession.ts";
import {
  closedTooltip,
  IconButton,
  IconToggle,
  OpenTooltip,
  type Tips,
  WithTooltip,
} from "./chrome.ts";
import { CheckpointTurn, checkpointTurns } from "./checkpointTurns.ts";
import { toolCallDiff } from "./toolCallDiff.ts";
import { formatShortTimestamp } from "../../lib/time.ts";

/** A file edit recorded in the thread timeline (a tool call), as ThreadView passes it. */
export const TimelineDiffFile = Schema.Struct({
  id: Schema.String,
  fileName: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  diffStr: Schema.String,
  oldStr: Schema.String,
  newStr: Schema.String,
  status: Schema.String,
});
export type TimelineDiffFile = typeof TimelineDiffFile.Type;

/**
 * apps/web's chat diff link: shows `path` in `scope` ("branch", "turn:<count>", ...) and keeps it
 * visible while test files are hidden. The panel acts once and emits `HandledReveal` with `seq`.
 */
export const DiffRevealRequest = Schema.Struct({
  seq: Schema.Number,
  path: Schema.String,
  scope: Schema.String,
  /**
   * apps/web's details-panel Changes row: the checkout whose `scope` opens, by its tracked path;
   * null is the thread's folder on the default scope. Omitted keeps the current checkout.
   */
  gitRepository: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DiffRevealRequest = typeof DiffRevealRequest.Type;

export const DiffPanelProps = Schema.Struct({
  cwd: Schema.String,
  threadId: ThreadId,
  /** Turns counted in the loaded timeline; the checkpointed turns read below supersede it. */
  turnCount: Schema.Number,
  /** The thread's environment: its reads, and its thread state listing every checkpointed turn. */
  environmentId: EnvironmentId,
  timelineFiles: Schema.Array(TimelineDiffFile),
  /** The file edits of rewound turns: a diff open on one goes back to the branch, as apps/web. */
  rewoundEdits: Schema.optional(Schema.Array(Schema.String)),
  theme: Schema.Literals(["dark", "light"]),
  revealRequest: Schema.optional(Schema.NullOr(DiffRevealRequest)),
  /** The project's remote, which links a commit's SHA to its code host. */
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  /** False while the panel is closed or another tab is in front: its diffs are not read then. */
  onScreen: Schema.optional(Schema.Boolean),
  /** apps/web's workspace mutation id: a move reads the branch or working tree diff again. */
  workspaceRevision: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DiffPanelProps = typeof DiffPanelProps.Type;

const DiffLayout = Schema.Literals(["stacked", "split"]);
type DiffLayout = typeof DiffLayout.Type;

const DiffPreferences = Schema.Struct({
  hideTestFiles: Schema.Boolean,
  fileTreeOpen: Schema.Boolean,
  /** Null until dragged: 40% of the row, at most 256px, as apps/web's FileExplorerPane. */
  treeWidth: Schema.NullOr(Schema.Number),
});
type DiffPreferences = typeof DiffPreferences.Type;

// apps/web's keys, so both apps (and the PR Code tab) share these choices.
const hideTestFilesStore = storedJson("t3code.diffHideTestFiles", Schema.Boolean);
const fileTreeOpenStore = storedJson("t3code.diffFileTreeOpen", Schema.Boolean);
const treeWidthStore = storedJson("t3code:diff-file-tree-width", Schema.Number);

const TREE_MIN_WIDTH = 160;
const TREE_MAX_WIDTH = 560;
const TREE_DEFAULT_WIDTH = 256;

/** apps/web's draft annotation: the comment a gutter press began, and its text so far. */
const CommentDraft = Schema.Struct({
  fileId: Schema.String,
  comment: ReviewCommentContext,
  text: Schema.String,
});

type FilePatchStatus = "loading" | "loaded" | "partial" | "failed";

export const DiffPanelModel = Schema.Struct({
  /** The workspace revision the git diff was last read under. */
  diffRevision: Schema.NullOr(Schema.String),
  /** "branch", "unstaged", "turn:<count>", "commit:<sha>" or "tool-call:<timeline item id>". */
  scope: Schema.String,
  scopeMenuOpen: Schema.Boolean,
  turnMenuOpen: Schema.Boolean,
  commitMenuOpen: Schema.Boolean,
  /** Every checkpointed turn, newest first, as apps/web's Turn submenu. */
  turns: Schema.Array(CheckpointTurn),
  /** A saved turn by its run, as apps/web keeps it, until the turns load and place it. */
  pendingRun: Schema.NullOr(Schema.String),
  /** Opened on the default "Latest turn": a newer turn takes over until the reader picks a scope. */
  followsLatestTurn: Schema.Boolean,
  timestampFormat: Schema.String,
  preferences: DiffPreferences,
  /** The client's stacked/split setting, which the layout toggle writes. */
  diffLayout: DiffLayout,
  /** The client's default file state; a file the user toggled keeps its own. */
  filesCollapsed: Schema.Boolean,
  collapsed: Schema.Record(Schema.String, Schema.Boolean),
  copiedPath: Schema.NullOr(Schema.String),
  /** An action's failure, such as opening a file; shown above the diff until a refresh. */
  error: Schema.NullOr(Schema.String),
  commentDraft: Schema.NullOr(CommentDraft),
  /** The file header's context menu, at the pointer; `path` is the file's from `cwd`. */
  headerMenu: Schema.NullOr(
    Schema.Struct({
      path: Schema.String,
      cwd: Schema.String,
      x: Schema.Number,
      y: Schema.Number,
    }),
  ),
  openWithOpen: Schema.Boolean,
  editors: Schema.Array(EditorId),
  revealKind: Schema.NullOr(FileManagerRevealKind),
  /** The server reads several files' patches at once, for about one file's cost. */
  readsGroups: Schema.Boolean,
  /** How many of a lazy diff's files from the top have their patches read; opened ones always do. */
  patchLimit: Schema.Number,
  /** The selection whose diff last loaded; a kept diff of another one is not shown. */
  shownSelection: Schema.String,
  /** The loading boundary below the file list is near the viewport. */
  boundaryNear: Schema.Boolean,
  /** The client's word-wrap setting, and this panel's unsaved toggle of it. */
  wordWrap: Schema.Boolean,
  wrapOverride: Schema.NullOr(Schema.Boolean),
  /** The client's setting; the session's toggle (`DiffWhitespaceOverride`) wins over it. */
  whitespaceSetting: Schema.Boolean,
  /** The comparison base the user picked for Changes; empty uses the server's default. */
  baseOverride: Schema.String,
  basePickerOpen: Schema.Boolean,
  refQuery: Schema.String,
  /**
   * A turn's repository section to narrow to: a repository name, `ROOT_SECTION` for the thread's
   * own folder, or empty for every section.
   */
  repository: Schema.String,
  repositoryMenuOpen: Schema.Boolean,
  /** The repository the Git scopes read, by its tracked path; null is the thread's folder. */
  gitRepositoryPath: Schema.NullOr(Schema.String),
  gitRepositoryMenuOpen: Schema.Boolean,
  /**
   * `collapsed` is not taken over yet: the session's (`DiffViewSession`) stands in, as a component
   * reads shared state only after `init`. Where each scope was scrolled is only the session's.
   */
  viewFromSession: Schema.Boolean,
  /** The tree's selected file: the one last picked there, or asked for by a reveal. */
  treeSelected: Schema.NullOr(Schema.String),
  /** The file the tree last jumped to; a new `id` scrolls the list to it again. */
  jump: Schema.NullOr(
    Schema.Struct({
      key: Schema.String,
      id: Schema.Number,
      /** A saved place being put back, until TrackCodeTop reports it done. */
      top: Schema.optional(CodeTop),
    }),
  ),
  tooltip: OpenTooltip,
  /** The file a reveal request asked for; it stays shown while test files are hidden. */
  requestedPath: Schema.NullOr(Schema.String),
  /** The requested file is scrolled to once the diff that holds it has loaded. */
  revealPending: Schema.Boolean,
});
export type DiffPanelModel = typeof DiffPanelModel.Type;

export const DiffPanelMessage = UiSchema.TaggedEnum({
  OpenedScopeMenu: {},
  DismissedScopeMenu: {},
  OpenedTurnMenu: {},
  DismissedTurnMenu: {},
  OpenedCommitMenu: {},
  DismissedCommitMenu: {},
  ObservedTurns: { turns: Schema.Array(CheckpointTurn) },
  ObservedLatestTurn: { count: Schema.Number },
  /** `fromMenu`: the reader's pick in the scope menu, which becomes the default for other threads. */
  PickedScope: { scope: Schema.String, fromMenu: Schema.optional(Schema.Boolean) },
  PressedRefresh: {},
  LoadedDiff: {},
  SettledFilePatch: {},
  PressedRetryFilePatch: { path: Schema.String },
  ChangedBoundaryNear: { near: Schema.Boolean },
  ChangedDiffSettings: {
    wordWrap: Schema.Boolean,
    ignoreWhitespace: Schema.Boolean,
    timestampFormat: Schema.String,
    diffLayout: DiffLayout,
    filesCollapsed: Schema.Boolean,
  },
  OpenedBasePicker: {},
  DismissedBasePicker: {},
  UpdatedRefQuery: { value: Schema.String },
  PickedBaseRef: { ref: Schema.String },
  OpenedRepositoryMenu: {},
  DismissedRepositoryMenu: {},
  PickedRepository: { repository: Schema.String },
  OpenedGitRepositoryMenu: {},
  DismissedGitRepositoryMenu: {},
  PickedGitRepository: { value: Schema.String },
  /** The thread's repositories or its folder's Git status changed. */
  ObservedRepositories: {},
  ChangedWorkspaceRevision: { revision: Schema.NullOr(Schema.String) },
  ScrolledToTop: { top: CodeTop },
  PickedLayout: { layout: DiffLayout },
  ToggledWrap: {},
  ToggledWhitespace: {},
  ToggledHideTests: {},
  ToggledFileTree: {},
  ResizedFileTree: { width: Schema.Number },
  ToggledCollapseAll: {},
  ToggledFile: { id: Schema.String },
  ToggledFolder: { path: Schema.String },
  ToggledAllFolders: { folded: Schema.Boolean },
  PressedTreeFile: { id: Schema.String, path: Schema.String },
  PressedCopyPath: { path: Schema.String },
  CopiedPath: { path: Schema.String },
  FailedCopyPath: { message: Schema.String },
  PressedOpenFile: { path: Schema.String },
  PressedCommentGutter: { fileId: Schema.String, comment: ReviewCommentContext },
  /** A refreshed patch moved these comments (queued, or the open draft) onto the lines they quote. */
  RelocatedComments: { comments: Schema.Array(ReviewCommentContext) },
  UpdatedComment: { text: Schema.String },
  PressedCancelComment: {},
  SubmittedComment: {},
  /** A held send or a held or modified Escape in the draft, which it claims and drops. */
  HeldCommentKey: {},
  PressedRemoveComment: { id: Schema.String },
  OpenedHeaderMenu: {
    path: Schema.String,
    cwd: Schema.String,
    x: Schema.Number,
    y: Schema.Number,
  },
  DismissedHeaderMenu: {},
  OpenedOpenWithMenu: {},
  DismissedOpenWithMenu: {},
  PickedHeaderMenuItem: { value: Schema.String },
  ChangedFileActions: {
    editors: Schema.Array(EditorId),
    revealKind: Schema.NullOr(FileManagerRevealKind),
    readsGroups: Schema.Boolean,
  },
  FailedOpenInEditor: { message: Schema.String },
  SettledCopyFile: { outcome: CopyFileOutcome },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  RequestedRevealFile: { path: Schema.String, scope: Schema.String },
  RequestedOpenChanges: { repositoryPath: Schema.NullOr(Schema.String), scope: Schema.String },
  ActedOnReveal: { seq: Schema.Number },
});
export type DiffPanelMessage = typeof DiffPanelMessage.Type;

export const DiffPanelEvents = UiSchema.TaggedEnum({
  RequestedOpenFile: { path: Schema.String },
  /** The panel acted on `revealRequest`. */
  HandledReveal: { seq: Schema.Number },
});
export type DiffPanelEvents = typeof DiffPanelEvents.Type;

/**
 * Reads the shown git diff again, past its cached reads; the files shown stay until it answers.
 * A workspace that keeps changing restarts a running read only once, as apps/web's.
 */
export class RefreshDiff extends Command.Service<RefreshDiff>()("t3/panel/RefreshDiff", {
  args: DiffQueries.GitComparison,
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<DiffQueries.GitDiffStream | Query.Cache>();
      const refresh = yield* followOvertakenReads<DiffQueries.GitComparison>({
        id: (git) => JSON.stringify(git),
        reading: (git) =>
          DiffQueries.GitDiffStream.peek(git).pipe(
            Effect.map((result) => result.waiting),
            Effect.provideContext(context),
          ),
        ended: (git) =>
          DiffQueries.GitDiffStream.changes(git).pipe(
            Stream.filter((result) => !result.waiting),
            Stream.take(1),
            Stream.runDrain,
            Effect.provideContext(context),
          ),
        restart: (git) => DiffQueries.refreshGitDiff(git).pipe(Effect.provideContext(context)),
      });
      return (git) => refresh(git).pipe(Effect.as(Component.noop));
    }),
  );
}

/** apps/web's DiffFilePathCopyButton write; a refused write is a toast. */
class CopyPath extends Command.Service<CopyPath>()("t3/panel/CopyPath", {
  args: { path: Schema.String, text: Schema.String },
  success: DiffPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ path, text }) =>
      Effect.tryPromise({
        try: () => navigator.clipboard.writeText(text),
        catch: failureReason,
      }).pipe(
        Effect.match({
          onSuccess: () => DiffPanelMessage.CopiedPath({ path }),
          onFailure: (message) => DiffPanelMessage.FailedCopyPath({ message }),
        }),
      ),
    ),
  );
}

/** Reads the commit list again as its submenu opens, as apps/web's. */
class RefreshCommits extends Command.Service<RefreshCommits>()("t3/panel/RefreshCommits", {
  args: DiffQueries.BranchCommitsQuery.args,
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) =>
      DiffQueries.BranchCommitsQuery.invalidate(args).pipe(Effect.as(Component.noop)),
    ),
  );
}

/** Reads a failed file patch again. */
class RetryFilePatch extends Command.Service<RetryFilePatch>()("t3/panel/RetryFilePatch", {
  args: DiffQueries.FilePatchQuery.args,
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) =>
      DiffQueries.FilePatchQuery.invalidate(args).pipe(Effect.as(Component.noop)),
    ),
  );
}

/** apps/web's Refresh on a failed repository listing: the listing is read again. */
class RetryRepositoryListing extends Command.Service<RetryRepositoryListing>()(
  "t3/panel/RetryRepositoryListing",
  { args: DiffQueries.ReachableRepositoriesQuery.args, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) =>
      DiffQueries.ReachableRepositoriesQuery.invalidate(args).pipe(Effect.as(Component.noop)),
    ),
  );
}

/**
 * apps/web's open of a repository file outside the thread's folder, which the file viewer can't
 * read: the preferred editor opens it.
 */
class OpenInPreferredEditor extends Command.Service<OpenInPreferredEditor>()(
  "t3/panel/OpenInPreferredEditor",
  {
    args: { cwd: Schema.String, relativePath: Schema.String, editors: Schema.Array(EditorId) },
    success: Schema.Void,
    error: FilesRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi;
      return ({ cwd, relativePath, editors }) =>
        Effect.gen(function* () {
          const editor = yield* SettingsCoreApi.preferredEditor(editors);
          if (editor === null) return;
          yield* files.openInEditor({
            path: joinPath(cwd, relativePath, isWindowsAbsolutePath(cwd) ? "\\" : "/"),
            editor,
            projectRoot: cwd,
          });
        });
    }),
  );
}

/** The diff the panel shows: a git comparison's preview, or a checkpoint diff as one. */
interface ShownDiff {
  readonly files: ReadonlyArray<PatchFile>;
  readonly truncated: boolean;
  readonly patchesDeferred: boolean;
  readonly fileStats: boolean;
  readonly baseRef: string | null;
  readonly headRef: string | null;
  readonly mergeBase: string | null;
  /** Tracked changes are shown while the untracked files are still being read. */
  readonly incomplete: boolean;
  readonly untrackedFailed: boolean;
  /** A git diff too big to send whole: each file's patch is read when it is needed. */
  readonly lazy: boolean;
  /** Which read this is, so an image preview reads its file again on a refresh. */
  readonly revision: string;
  /** A turn diff's patch text, shown as is when none of it parses. */
  readonly raw: string;
  /** The tracked repositories a turn diff's files belong to. */
  readonly repositories: ReadonlyArray<TurnDiffRepository>;
}

/** A diff read from no git comparison: a turn's or a tool call's. */
const NO_GIT: Omit<ShownDiff, "files"> = {
  truncated: false,
  patchesDeferred: false,
  fileStats: false,
  baseRef: null,
  headRef: null,
  mergeBase: null,
  incomplete: false,
  untrackedFailed: false,
  lazy: false,
  revision: "",
  raw: "",
  repositories: [],
};

interface DiffResults {
  readonly gitDiff: AsyncResult.AsyncResult<DiffQueries.GitDiffPreview, FilesRequestError>;
  readonly turnDiff: AsyncResult.AsyncResult<TurnDiff, FilesRequestError>;
  readonly context: AsyncResult.AsyncResult<DiffQueries.ThreadDiffContext, unknown>;
  readonly vcsStatus: AsyncResult.AsyncResult<{ readonly isRepo: boolean }, unknown>;
  readonly reachable: AsyncResult.AsyncResult<ReachableRepositories, FilesRequestError>;
}

const THREAD_FOLDER = "__thread_folder__";

const valueOf = <A>(result: AsyncResult.AsyncResult<A, unknown>) =>
  Option.getOrNull(AsyncResult.value(result));

/**
 * The listing of repositories besides the thread's folder: a worktree thread's task folder, or,
 * for a thread in the project folder, the project's tracked repositories when it tracks folders.
 */
const reachableArgsOf = (
  props: Pick<DiffPanelProps, "environmentId">,
  context: DiffQueries.ThreadDiffContext | null,
) => {
  if (context === null || context.projectId === null) return undefined;
  const worktreePath = context.worktreePath ?? "";
  return worktreePath.length > 0 || context.tracksFolders
    ? { environmentId: props.environmentId, projectId: context.projectId, worktreePath }
    : undefined;
};

/**
 * apps/web's repository resolution (client-runtime resolveThreadGitCheckout): the checkout the Git
 * scopes read is the thread's folder, or a repository the thread reaches. A plain folder has no
 * history of its own, so it starts on the latest one changed; one holding only turn changes shows
 * turn diffs alone, once a successful listing rules out a Git checkout.
 */
const repositoriesOf = (
  props: DiffPanelProps,
  model: Pick<DiffPanelModel, "gitRepositoryPath">,
  queries: Pick<DiffResults, "context" | "vcsStatus" | "reachable">,
) => {
  const context = valueOf(queries.context);
  const reachable = valueOf(queries.reachable);
  const listed = reachableArgsOf(props, context) !== undefined;
  const failure = listed ? Option.getOrNull(AsyncResult.error(queries.reachable)) : null;
  const checkout = resolveThreadGitCheckout({
    changed: context?.changedRepositories ?? [],
    taskFolder: listed ? (reachable?.taskFolder ?? null) : null,
    folders: listed ? (reachable?.folders ?? null) : null,
    threadCwd: props.cwd.length > 0 ? props.cwd : null,
    threadFolderIsRepo: valueOf(queries.vcsStatus)?.isRepo ?? true,
    repositoryPath: model.gitRepositoryPath,
    isPending: listed && reachable === null && failure === null,
    discoveryError: failure === null ? null : filesErrorText(failure),
  });
  const isGitRepo = checkout.threadFolderIsRepo || checkout.gitRepository !== null;
  const hasRepositoryChanges = context?.hasRepositoryChanges === true;
  return {
    context,
    ...checkout,
    resolving: checkout.gitRepositoryResolving,
    isGitRepo,
    hasRepositoryChanges,
    turnDiffsOnly:
      !isGitRepo &&
      hasRepositoryChanges &&
      checkout.gitRepositoryError === null &&
      !checkout.gitRepositoryResolving,
  };
};

/** The read the panel shows a selection by; null where nothing is read. */
const gitComparisonOf = (
  props: DiffPanelProps,
  model: DiffPanelModel,
  queries: Pick<DiffResults, "context" | "vcsStatus" | "reachable">,
  ignoreWhitespace: boolean,
): DiffQueries.GitComparison | null => {
  const source = gitSourceOf(model.scope);
  const { gitCwd, isGitRepo } = repositoriesOf(props, model, queries);
  if (gitCwd === null || gitCwd.length === 0 || !isGitRepo || source === null) return null;
  return {
    environmentId: props.environmentId,
    cwd: gitCwd,
    source,
    ignoreWhitespace,
    baseRef: model.scope === "branch" ? model.baseOverride : "",
    commitSha: source === "commit" ? model.scope.slice(7) : "",
  };
};

const turnRangeOf = (props: DiffPanelProps, model: DiffPanelModel, ignoreWhitespace: boolean) => {
  if (props.cwd.length === 0 || !model.scope.startsWith("turn:")) return null;
  const turn = Number(model.scope.slice(5));
  // "Latest turn" before any turn completed reads nothing.
  if (turn < 1) return null;
  return {
    environmentId: props.environmentId,
    threadId: props.threadId,
    fromTurnCount: turn - 1,
    toTurnCount: turn,
    ignoreWhitespace,
  };
};

const isToolCallScope = (scope: string) => scope.startsWith("tool-call:");

/** The timeline edit a tool-call scope shows, as apps/web's per-tool-call diff. */
const toolCallOf = (props: Pick<DiffPanelProps, "timelineFiles">, scope: string) =>
  isToolCallScope(scope)
    ? (props.timelineFiles.find((entry) => `tool-call:${entry.id}` === scope) ?? null)
    : null;

const NO_READ = AsyncResult.success(null);

/** Which selection a diff belongs to; a kept diff of another one is not shown while it loads. */
const selectionOf = (props: DiffPanelProps, model: DiffPanelModel) =>
  JSON.stringify([model.gitRepositoryPath ?? props.cwd, model.scope, model.baseOverride]);

/** The selection's main read, as the panel shows it. */
const mainRead = (
  model: DiffPanelModel,
  queries: DiffResults,
): AsyncResult.AsyncResult<unknown, FilesRequestError> =>
  isToolCallScope(model.scope)
    ? NO_READ
    : gitSourceOf(model.scope) === null
      ? queries.turnDiff
      : queries.gitDiff;

/** A read settled for the panel's current args. */
const settled = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  !result.waiting && !AsyncResult.isInitial(result);

/**
 * The diff the panel shows, or null while its selection loads. A kept read of the same selection
 * shows while it is read again; one of another selection doesn't.
 */
const shownDiff = (
  props: DiffPanelProps,
  model: DiffPanelModel,
  queries: DiffResults,
): ShownDiff | null => {
  if (props.cwd.length === 0) return null;
  if (isToolCallScope(model.scope)) {
    const edit = toolCallOf(props, model.scope);
    if (edit === null) return null;
    const { files, truncated } = toolCallDiff(edit, props.cwd);
    // apps/web shows a patch that parses into no files as its text, such as a failed edit's message.
    return { ...NO_GIT, files, truncated, raw: files.length === 0 ? edit.diffStr : "" };
  }
  const git = gitSourceOf(model.scope) !== null;
  const result = mainRead(model, queries);
  if (AsyncResult.isFailure(result) && !result.waiting) return null;
  if (result.waiting && model.shownSelection !== selectionOf(props, model)) return null;
  if (git) {
    const value = Option.getOrNull(AsyncResult.value(queries.gitDiff));
    if (value === null) return null;
    return {
      ...value,
      incomplete: value.completionToken !== null,
      lazy: (value.truncated || value.patchesDeferred) && value.files.length > 0,
      revision: value.revision,
      raw: "",
      repositories: [],
    };
  }
  const turn = Option.getOrNull(AsyncResult.value(queries.turnDiff));
  return turn === null ? null : { ...NO_GIT, ...turn };
};

/** The main read's failure, as the panel shows it. */
const diffError = (props: DiffPanelProps, model: DiffPanelModel, queries: DiffResults) => {
  const result = mainRead(model, queries);
  return AsyncResult.isFailure(result) && !result.waiting
    ? Option.match(AsyncResult.error(result), {
        onNone: () => failureReason(Cause.squash(result.cause)),
        onSome: filesErrorText,
      })
    : null;
};

/** The shown diff, as `update` reads it. */
const diffOf = ($: {
  readonly props: DiffPanelProps;
  readonly model: DiffPanelModel;
  readonly queries: DiffResults;
}) => shownDiff($.props, $.model, $.queries);

/** The panel is reading: a selection loads, a refresh runs, or untracked files are pending. */
const diffLoading = (
  props: DiffPanelProps,
  model: DiffPanelModel,
  queries: DiffResults,
  diff: ShownDiff | null,
) =>
  props.cwd.length > 0 &&
  (!settled(mainRead(model, queries)) ||
    (diff !== null && diff.incomplete && !diff.untrackedFailed));

/**
 * TrackCodeTop on the Diff's file list. A scroll the list unmounts before it reports, as when its
 * thread is left, goes straight to the session: the panel may be gone.
 */
export const TrackDiffTop = Mount.makeStream(
  "TrackDiffTop",
  { args: { restore: Schema.NullOr(CodeTop), panelKey: Schema.String, scope: Schema.String } },
  (node: HTMLElement, initial, changes) =>
    Stream.unwrap(
      Effect.map(AtomRegistry.AtomRegistry, (registry) =>
        trackCodeTop(node, initial, changes, {
          save: (top, { panelKey, scope }) =>
            registry.set(DiffViewSession.atom, { panelKey, anchor: { scope, top } }),
          // A scope change keeps the list and replaces only its files.
          moved: (from, to) => from.scope !== to.scope || from.panelKey !== to.panelKey,
        }),
      ),
    ),
);

/** Reports whether the node is within 600px of the viewport, as apps/web's lazy diff loading. */
const ObserveNear = Mount.makeStream("ObserveNear", { args: {} }, (node: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (typeof IntersectionObserver === "undefined") return () => {};
        const observer = new IntersectionObserver(
          (entries) => {
            const entry = entries.at(-1);
            if (entry) Queue.offerUnsafe(queue, entry.isIntersecting);
          },
          { rootMargin: "600px" },
        );
        observer.observe(node);
        return () => observer.disconnect();
      }),
      (cleanup) => Effect.sync(cleanup),
    ),
  ),
);

/** The newest checkpointed turn; the loaded timeline's count until the thread state answers. */
const latestTurnOf = (
  props: Pick<DiffPanelProps, "turnCount">,
  model: Pick<DiffPanelModel, "turns">,
) => Math.max(props.turnCount, model.turns[0]?.count ?? 0);

/** The Turn submenu's entries: every checkpointed turn, or the timeline's turns before they load. */
const turnEntries = (
  props: Pick<DiffPanelProps, "turnCount" | "threadId">,
  model: Pick<DiffPanelModel, "turns">,
): ReadonlyArray<CheckpointTurn> => {
  if (props.threadId.length === 0) return [];
  if (model.turns.length > 0) return model.turns;
  return Array.from({ length: props.turnCount }, (_, index) => ({
    count: props.turnCount - index,
    completedAt: "",
  }));
};

const editorLabel = (id: EditorId) => editorDisplayName(id);

// apps/web's file context menu on a diff file's header.
const headerMenuItemsFor = (
  model: { readonly editors: ReadonlyArray<EditorId>; readonly revealKind: string | null },
  canCopyFiles: boolean,
  m: Messages,
) => {
  const revealLabel =
    model.revealKind === "finder"
      ? m(msg("Reveal in Finder"))
      : model.revealKind === "file-explorer"
        ? m(msg("Reveal in File Explorer"))
        : m(msg("Reveal in Files"));
  return [
    ...(model.editors.includes("file-manager")
      ? [{ value: "open", label: m(msg({ context: "verb, opens a file" })`Open`) }]
      : []),
    ...(model.revealKind !== null ? [{ value: "reveal-in-folder", label: revealLabel }] : []),
    ...(model.editors.some((id) => id !== "file-manager")
      ? [{ value: "open-with", label: m(msg("Open with")) }]
      : []),
    ...(canCopyFiles ? [{ value: "copy-file", label: m(msg("Copy file")) }] : []),
  ];
};

const revealKindForOs = (os: string): FileManagerRevealKind =>
  os === "darwin" ? "finder" : os === "windows" ? "file-explorer" : "files";

const INITIAL_PATCH_COUNT = 4;

/** The session's whitespace toggle, else the client's setting, as apps/web's. */
const ignoreWhitespaceOf = (
  model: Pick<DiffPanelModel, "whitespaceSetting">,
  reads: { readonly whitespace: boolean | null },
) => reads.whitespace ?? model.whitespaceSetting;

type FilePatches = Component.KeyedResults<typeof DiffQueries.FilePatchQuery>;

const hasPatch = (status: FilePatchStatus | undefined) =>
  status === "loaded" || status === "partial";

/** Each asked-for lazy file's patch read, by path. A refreshed file keeps its patch meanwhile. */
const patchesByPath = (patches: FilePatches) =>
  new Map(
    patches.map(({ args, result }) => {
      const read: { readonly status: FilePatchStatus; readonly diffStr: string } =
        AsyncResult.isSuccess(result)
          ? { status: result.value.truncated ? "partial" : "loaded", diffStr: result.value.diffStr }
          : AsyncResult.isFailure(result) && !result.waiting
            ? { status: "failed", diffStr: "" }
            : { status: "loading", diffStr: "" };
      return [args.path, read] as const;
    }),
  );

/** The lazy diff's files in the order they show; hidden test files load once shown. */
const lazyPaths = (model: DiffPanelModel, diff: ShownDiff) =>
  diff.files.flatMap((file) =>
    model.preferences.hideTestFiles && isTestChangedFile(file.path) ? [] : [file.path],
  );

/**
 * The lazy diff's patch reads: the first files down to the loading boundary, and every file
 * the user opened, as apps/web's lazy review patches.
 */
const patchArgs = (
  props: DiffPanelProps,
  model: DiffPanelModel,
  diff: ShownDiff | null,
  gitCwd: string | null,
  ignoreWhitespace: boolean,
  restoringTop: CodeTop | null,
) => {
  const source = gitSourceOf(model.scope);
  if (diff === null || !diff.lazy || source === null || gitCwd === null) return [];
  const asked = new Set(lazyPaths(model, diff).slice(0, patchLimitOf(model, diff)));
  // apps/web's loadPlaceholderFile: a file a saved line is put back in loads for it.
  const restoring = restoringTop?.line == null ? null : restoringTop.path;
  return diff.files.flatMap((file) =>
    asked.has(file.path) ||
    model.collapsed[fileIdOf(model, file.path)] === false ||
    restoring === fileIdOf(model, file.path)
      ? [
          {
            environmentId: props.environmentId,
            cwd: gitCwd,
            source,
            ignoreWhitespace,
            baseRef:
              source === "commit" ? model.baseOverride : (diff.baseRef ?? model.baseOverride),
            commitSha: source === "commit" ? model.scope.slice(7) : "",
            mergeBase: diff.mergeBase ?? "",
            path: file.path,
            previousPath: file.previousPath,
            reviewChangeType: file.reviewChangeType ?? "",
            additions: file.additions,
            deletions: file.deletions,
          },
        ]
      : [],
  );
};

/** The lazy diff's files from `start` that one read of the next batch takes, as apps/web's. */
const batchEnd = (model: DiffPanelModel, diff: ShownDiff, start: number) => {
  const shown = new Set(lazyPaths(model, diff));
  const rest = diff.files.filter((file) => shown.has(file.path)).slice(start);
  return start + Math.max(INITIAL_PATCH_COUNT, model.readsGroups ? reviewFileGroupSize(rest) : 0);
};

/**
 * How many files from the top are read. Folded files leave the end of a short list in view, so
 * a list that fits one read loads all of it at once.
 */
const patchLimitOf = (model: DiffPanelModel, diff: ShownDiff) => {
  const count = lazyPaths(model, diff).length;
  return model.filesCollapsed && model.readsGroups && batchEnd(model, diff, 0) >= count
    ? Math.max(model.patchLimit, count)
    : model.patchLimit;
};

/** How many files from the top have settled, as apps/web's lazy review patches count them. */
const settledPatchCount = (model: DiffPanelModel, diff: ShownDiff, patches: FilePatches) => {
  const paths = lazyPaths(model, diff);
  const reads = patchesByPath(patches);
  const pending = paths.findIndex((path) => {
    const status = reads.get(path)?.status;
    return status === undefined || status === "loading";
  });
  return { paths, settled: pending < 0 ? paths.length : pending };
};

/** Asks for the next batch below the settled files, unless that batch is still loading. */
const nextPatchLimit = (model: DiffPanelModel, diff: ShownDiff | null, patches: FilePatches) => {
  if (diff === null || !diff.lazy) return model.patchLimit;
  const { paths, settled } = settledPatchCount(model, diff, patches);
  return settled >= paths.length || settled < patchLimitOf(model, diff)
    ? model.patchLimit
    : batchEnd(model, diff, settled);
};

const scopeLabel = (
  scope: string,
  turnCount: number,
  commits: ReadonlyArray<BranchCommit> | null,
  m: Messages,
) => {
  if (scope === "branch") return m(msg("Changes"));
  if (scope === "unstaged") return m(msg("Uncommitted"));
  if (scope.startsWith("tool-call:")) return m(msg("Tool call"));
  if (scope.startsWith("commit:")) {
    const sha = scope.slice(7);
    return (
      commits?.find((commit) => commit.sha === sha)?.subject ??
      m(msg`Commit ${{ sha: sha.slice(0, 7) }}`)
    );
  }
  const turn = Number(scope.slice(5));
  return turn === turnCount ? m(msg("Latest turn")) : m(msg`Turn ${{ count: turn }}`);
};

/** The git source a scope reads from, for fetching full file contents; null for turn diffs. */
const gitSourceOf = (scope: string): "working-tree" | "branch-range" | "commit" | null =>
  scope === "unstaged"
    ? "working-tree"
    : scope === "branch"
      ? "branch-range"
      : scope.startsWith("commit:")
        ? "commit"
        : null;

const PIERRE_RING =
  "M1.788 4.296c.196-.88.478-1.381.802-1.706s.826-.606 1.706-.802C5.194 1.588 6.387 1.5 8 1.5s2.806.088 3.704.288c.88.196 1.381.478 1.706.802s.607.826.802 1.706c.2.898.288 2.091.288 3.704s-.088 2.806-.288 3.704c-.195.88-.478 1.381-.802 1.706s-.826.607-1.706.802c-.898.2-2.091.288-3.704.288s-2.806-.088-3.704-.288c-.88-.195-1.381-.478-1.706-.802s-.606-.826-.802-1.706C1.588 10.806 1.5 9.613 1.5 8s.088-2.806.288-3.704M8 0C1.412 0 0 1.412 0 8s1.412 8 8 8 8-1.412 8-8-1.412-8-8-8";

const STATUS_BADGE: Readonly<Record<string, readonly [string, string]>> = {
  added: ["A", "text-diff-addition-foreground"],
  deleted: ["D", "text-diff-deletion-foreground"],
  renamed: ["R", "text-info-foreground"],
  modified: ["M", "text-info-foreground"],
};

const treeRowKey = (row: TreeRow) =>
  row.kind === "folder" ? `d:${row.path}` : `f:${row.file!.id}`;

interface TreeRow {
  readonly kind: "folder" | "file";
  readonly path: string;
  readonly label: string;
  readonly depth: number;
  readonly file?: { readonly id: string; readonly patch: PatchFile };
}

const middleTruncatedName = <M>(h: Html.H<M>, name: string, color: string) => {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  return h.span
    .class("flex min-w-0 flex-1", color)
    .children(
      h.span.class("min-w-0 truncate").children(stem),
      extension.length > 0 ? h.span.class("shrink-0").children(extension) : null,
    );
};

/** Builds folder/file rows, compressing single-child folders like the React tree. */
function buildTreeRows(
  files: ReadonlyArray<{ readonly id: string; readonly patch: PatchFile }>,
  collapsedFolders: ReadonlySet<string>,
): ReadonlyArray<TreeRow> {
  interface Node {
    readonly folders: Map<string, Node>;
    readonly files: Array<{ readonly id: string; readonly patch: PatchFile }>;
  }
  const root: Node = { folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.patch.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.folders.get(part);
      if (!next) {
        next = { folders: new Map(), files: [] };
        node.folders.set(part, next);
      }
      node = next;
    }
    node.files.push(file);
  }
  const rows: Array<TreeRow> = [];
  const walk = (node: Node, prefix: string, depth: number) => {
    for (const [name, child] of node.folders) {
      let label = name;
      let current = child;
      let path = prefix ? `${prefix}/${name}` : name;
      while (current.files.length === 0 && current.folders.size === 1) {
        const [nextName, nextNode] = [...current.folders][0]!;
        label = `${label}/${nextName}`;
        path = `${path}/${nextName}`;
        current = nextNode;
      }
      rows.push({ kind: "folder", path, label, depth });
      if (!collapsedFolders.has(path)) walk(current, path, depth + 1);
    }
    for (const file of node.files) {
      rows.push({
        kind: "file",
        path: file.patch.path,
        label: file.patch.path.split("/").at(-1) ?? file.patch.path,
        depth,
        file,
      });
    }
  };
  walk(root, "", 0);
  return rows;
}

const lucideIcon = <M>(h: Html.H<M>, node: LucideIconNode, className: string) =>
  LucideIcon(h, node).attr("class", `pointer-events-none ${className}`);

/** A file the user toggled keeps its state; the rest follow the client's default file state. */
const isCollapsed = (
  model: Pick<DiffPanelModel, "collapsed" | "filesCollapsed" | "scope">,
  id: string,
) => model.collapsed[id] ?? (model.filesCollapsed && !isToolCallScope(model.scope));

// Pierre's file change glyphs (the diffs header's sprite), drawn in the change's color.
const CHANGE_ICONS: Readonly<Record<string, readonly [ReadonlyArray<string>, string]>> = {
  added: [
    [
      "M8 4a.75.75 0 0 1 .75.75v2.5h2.5a.75.75 0 0 1 0 1.5h-2.5v2.5a.75.75 0 0 1-1.5 0v-2.5h-2.5a.75.75 0 0 1 0-1.5h2.5v-2.5A.75.75 0 0 1 8 4",
      PIERRE_RING,
    ],
    "text-[var(--diff-added-icon,var(--diff-addition-foreground))]",
  ],
  deleted: [
    ["M4 8a.75.75 0 0 1 .75-.75h6.5a.75.75 0 0 1 0 1.5h-6.5A.75.75 0 0 1 4 8", PIERRE_RING],
    "text-diff-deletion-foreground",
  ],
  modified: [
    [
      "M1.5 8c0 1.613.088 2.806.288 3.704.196.88.478 1.381.802 1.706s.826.607 1.706.802c.898.2 2.091.288 3.704.288s2.806-.088 3.704-.288c.88-.195 1.381-.478 1.706-.802s.607-.826.802-1.706c.2-.898.288-2.091.288-3.704s-.088-2.806-.288-3.704c-.195-.88-.478-1.381-.802-1.706s-.826-.606-1.706-.802C10.806 1.588 9.613 1.5 8 1.5s-2.806.088-3.704.288c-.88.196-1.381.478-1.706.802s-.606.826-.802 1.706C1.588 5.194 1.5 6.387 1.5 8M0 8c0-6.588 1.412-8 8-8s8 1.412 8 8-1.412 8-8 8-8-1.412-8-8m8 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6",
    ],
    "text-[var(--diff-modified-icon)]",
  ],
  renamed: [
    [
      PIERRE_RING,
      "M8.495 4.695a.75.75 0 0 0-.05 1.06L10.486 8l-2.041 2.246a.75.75 0 0 0 1.11 1.008l2.5-2.75a.75.75 0 0 0 0-1.008l-2.5-2.75a.75.75 0 0 0-1.06-.051m-4 0a.75.75 0 0 0-.05 1.06l2.044 2.248-1.796 1.995a.75.75 0 0 0 1.114 1.004l2.25-2.5a.75.75 0 0 0-.002-1.007l-2.5-2.75a.75.75 0 0 0-1.06-.05",
    ],
    "text-[var(--diff-modified-icon)]",
  ],
};

const changeIcon = <M>(h: Html.H<M>, changeType: string) => {
  const [paths, color] = CHANGE_ICONS[changeType] ?? CHANGE_ICONS.modified!;
  return h
    .el("svg")
    .attrs({ width: "16", height: "16", viewBox: "0 0 16 16", fill: "currentColor" })
    .attr("aria-hidden", "true")
    .attr("class", `shrink-0 ${color}`)
    .children(paths.map((d, index) => h.el("path").key(String(index)).attrs({ d })));
};

const readPreferences = (): DiffPreferences => ({
  hideTestFiles: hideTestFilesStore.readOr(false),
  fileTreeOpen: fileTreeOpenStore.readOr(false),
  treeWidth: Option.getOrNull(treeWidthStore.read()),
});

/** apps/web writes the stacked/split choice to the client settings, so every diff follows it. */
class SaveDiffLayout extends Command.Service<SaveDiffLayout>()("t3/panel/SaveDiffLayout", {
  args: { layout: DiffLayout },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ layout }) =>
        settings.updateClientSettings({ diffLayout: layout }).pipe(Effect.as(Component.noop));
    }),
  );
}

const threadKey = (props: Pick<DiffPanelProps, "threadId" | "cwd">) => props.threadId || props.cwd;

const refsArgs = (
  props: DiffPanelProps,
  model: Pick<DiffPanelModel, "basePickerOpen" | "refQuery">,
  gitCwd: string | null,
  refKind: "local" | "remote",
) =>
  gitCwd !== null && gitCwd.length > 0 && model.basePickerOpen
    ? {
        environmentId: props.environmentId,
        cwd: gitCwd,
        refKind,
        query: sanitizeNewRefName(model.refQuery),
      }
    : undefined;

const commitsArgs = (
  props: DiffPanelProps,
  model: Pick<DiffPanelModel, "baseOverride">,
  gitCwd: string,
) => ({
  environmentId: props.environmentId,
  cwd: gitCwd,
  baseRef: model.baseOverride,
});

// apps/web keeps a thread's diff selection across sessions, and its folds and scroll per tab.
// A folder's Diff, with no thread, keeps none.
const persistSelection = (
  props: DiffPanelProps,
  selection: Pick<
    DiffPanelModel,
    "scope" | "baseOverride" | "repository" | "gitRepositoryPath" | "turns"
  > &
    Partial<Pick<DiffPanelModel, "treeSelected">>,
) =>
  props.threadId.length === 0
    ? []
    : [
        SaveDiffSelection.make({
          environmentId: props.environmentId,
          threadId: ThreadId.make(props.threadId),
          scope: selection.scope,
          baseRef: selection.baseOverride,
          repository: selection.repository,
          gitRepository: selection.gitRepositoryPath,
          file:
            isTurnScope(selection.scope) && selection.treeSelected != null
              ? selection.treeSelected
              : null,
          runs: Object.fromEntries(
            selection.turns.flatMap((turn) =>
              turn.runId === undefined ? [] : [[String(turn.count), turn.runId]],
            ),
          ),
        }),
      ];

/** The session key of the panel's folds and anchors: its thread on its machine. */
const panelViewKey = (props: Pick<DiffPanelProps, "environmentId" | "threadId" | "cwd">) =>
  `${props.environmentId}:${threadKey(props)}`;

/** The model with its folds, the session's until it took them over. */
const withView = <M extends Pick<DiffPanelModel, "collapsed" | "viewFromSession">>(
  model: M,
  reads: { readonly diffView: DiffViewSessionState },
  props: Pick<DiffPanelProps, "environmentId" | "threadId" | "cwd">,
): M =>
  model.viewFromSession
    ? {
        ...model,
        collapsed: panelViewOf(reads.diffView, panelViewKey(props)).collapsed,
        viewFromSession: false,
      }
    : model;

/**
 * Where each scope was last scrolled. Only the session holds it: a list that unmounts before its
 * scroll is reported saves its place there, past this panel's model.
 */
const anchorsOf = (
  reads: { readonly diffView: DiffViewSessionState },
  props: Pick<DiffPanelProps, "environmentId" | "threadId" | "cwd">,
) => panelViewOf(reads.diffView, panelViewKey(props)).anchors;

const persistView = (props: DiffPanelProps, model: Pick<DiffPanelModel, "collapsed">) =>
  DiffViewSession.set({ panelKey: panelViewKey(props), collapsed: model.collapsed });

/** apps/web's default selection: its latest turn falls back to the branch while it has none. */
const defaultScopeOf = (props: Pick<DiffPanelProps, "turnCount">, scope: DiffDefaultScope) =>
  scope === "latest-turn" ? (props.turnCount >= 1 ? `turn:${props.turnCount}` : "branch") : scope;

/** The scope menu's "Latest turn", told apart from the same turn picked in the Turn submenu. */
const LATEST_TURN_ITEM = "latest";

const restorableScope = (props: DiffPanelProps, scope: string) => {
  // The checkpointed turns arrive after the panel opens, so any saved turn is kept.
  if (scope.startsWith("turn:")) return Number(scope.slice(5)) >= 1;
  if (scope.startsWith(RUN_SCOPE_PREFIX)) return true;
  if (scope.startsWith("tool-call:")) return toolCallOf(props, scope) !== null;
  return scope === "branch" || scope === "unstaged" || scope.startsWith("commit:");
};

/**
 * The working-tree image a file's change shows instead of its patch, as apps/web's: a binary
 * image change, not a deletion, in a scope that ends at the working tree.
 */
const imagePreviewPath = (
  model: Pick<DiffPanelModel, "scope">,
  patch: PatchFile,
  diffStr: string,
  ownCheckout: boolean,
): string | null =>
  (model.scope === "branch" || model.scope === "unstaged") &&
  ownCheckout &&
  patch.changeType !== "deleted" &&
  !patch.repository &&
  isWorkspaceImagePreviewPath(patch.path) &&
  !/^@@ /m.test(diffStr)
    ? patch.path
    : null;

/** apps/web's key for the thread folder's own section of a turn diff. */
const ROOT_SECTION = ".";

/** apps/web's turn diff sections: the thread folder's own, then each tracked repository's. */
const turnSections = (diff: ShownDiff | null) => {
  if (diff === null || diff.repositories.length === 0) return [];
  const root = diff.files.some((file) => file.repository === undefined)
    ? [{ key: ROOT_SECTION, name: null, relativePath: "" }]
    : [];
  return [
    ...root,
    ...diff.repositories.map((repository) => ({
      key: repository.repositoryPath,
      name: repository.name,
      relativePath: repository.relativePath,
    })),
  ];
};

/** The picked repository section, while the shown turn diff has it; empty shows them all. */
const repositoryFilterOf = (model: Pick<DiffPanelModel, "repository">, diff: ShownDiff | null) =>
  turnSections(diff).some((section) => section.key === model.repository) ? model.repository : "";

/** The files the list shows: the picked repository's, without hidden test files. */
const shownFiles = (model: DiffPanelModel, diff: ShownDiff | null) => {
  const all = activeFiles(model, diff);
  const repository = repositoryFilterOf(model, diff);
  const inRepository =
    repository.length === 0
      ? all
      : all.filter((file) => (file.patch.repository ?? ROOT_SECTION) === repository);
  const visible = model.preferences.hideTestFiles
    ? inRepository.filter(
        (file) => file.patch.path === model.requestedPath || !isTestChangedFile(file.patch.path),
      )
    : inRepository;
  return { all, inRepository, visible };
};

/** Opens and scrolls to the requested file once the loaded diff holds it. */
const revealRequested = (props: DiffPanelProps, model: DiffPanelModel, diff: ShownDiff | null) => {
  const file = model.revealPending
    ? activeFiles(model, diff).find((entry) => entry.patch.path === model.requestedPath)
    : undefined;
  if (file === undefined) return { model, commands: [] };
  const jump = { key: file.id, id: (model.jump?.id ?? 0) + 1 };
  // A file the folds already record as expanded leaves them, and the saved view, unchanged.
  if (model.collapsed[file.id] === false) {
    return { model: { ...model, revealPending: false, jump }, commands: [] };
  }
  const collapsed = { ...model.collapsed, [file.id]: false };
  return {
    model: { ...model, collapsed, revealPending: false, jump },
    commands: [persistView(props, { ...model, collapsed })],
  };
};

/** The saved place being put back: the panel's own jump's, else the session's for a new panel. */
const restoringTopOf = (
  model: DiffPanelModel,
  reads: { readonly diffView: DiffViewSessionState },
  props: Pick<DiffPanelProps, "environmentId" | "threadId" | "cwd">,
) =>
  model.jump?.top ??
  (model.viewFromSession && model.jump === null
    ? (anchorsOf(reads, props)[model.scope] ?? null)
    : null);

const anchorJump = (
  anchors: PanelView["anchors"],
  model: Pick<DiffPanelModel, "jump">,
  scope: string,
) => {
  const top = anchors[scope];
  return top === undefined ? null : { key: top.path, id: (model.jump?.id ?? 0) + 1, top };
};

/**
 * apps/web's turn-only mode: a plain folder holding tracked repositories has no branch or working
 * tree of its own, so every way into the panel lands on its latest turn.
 */
/**
 * apps/web's reconcileTurnSelection: once the turns load, a turn kept by its run is shown, or the
 * latest turn when its run is gone.
 */
const placePendingRun = (model: DiffPanelModel, anchors: PanelView["anchors"]): DiffPanelModel => {
  if (model.pendingRun === null || model.turns.length === 0) return model;
  const turn = model.turns.find((entry) => entry.runId === model.pendingRun) ?? model.turns[0]!;
  const scope = `turn:${turn.count}`;
  return {
    ...model,
    scope,
    pendingRun: null,
    patchLimit: INITIAL_PATCH_COUNT,
    jump: anchorJump(anchors, model, scope),
  };
};

const withTurnOnlyScope = (
  $: {
    readonly props: DiffPanelProps;
    readonly queries: DiffResults;
    readonly reads: { readonly diffView: DiffViewSessionState };
  },
  model: DiffPanelModel,
): DiffPanelModel => {
  if (model.scope.startsWith("turn:") || isToolCallScope(model.scope)) return model;
  if (!repositoriesOf($.props, model, $.queries).turnDiffsOnly) return model;
  const latest = latestTurnOf($.props, model);
  if (latest < 1) return model;
  const scope = `turn:${latest}`;
  return {
    ...model,
    scope,
    scopeMenuOpen: false,
    turnMenuOpen: false,
    commitMenuOpen: false,
    error: null,
    repository: "",
    patchLimit: INITIAL_PATCH_COUNT,
    jump: anchorJump(anchorsOf($.reads, $.props), model, scope),
  };
};

/**
 * Where a listed file is on disk, as apps/web's repositoryFileTarget: `path` from `cwd`, and the
 * path from the thread's folder the file viewer opens, null when the file sits outside it. A
 * turn's repository file is named from the thread's folder; a Git scope of a repository lists
 * paths from that repository's folder.
 */
const fileTargetOf = (
  props: DiffPanelProps,
  model: DiffPanelModel,
  queries: DiffResults,
  diff: ShownDiff | null,
  path: string,
): { readonly path: string; readonly cwd: string | null; readonly threadPath: string | null } => {
  const repositories = repositoriesOf(props, model, queries);
  if (gitSourceOf(model.scope) !== null) {
    const repository = repositories.gitRepository;
    if (repository === null) return { path, cwd: props.cwd, threadPath: path };
    const folder = workspaceRelativeFilePath(repository.cwd, props.cwd);
    // A leading `~` reads as the home folder and a POSIX backslash as a separator.
    const readable = folder !== null && !folder.startsWith("~") && !folder.includes("\\");
    return {
      path,
      cwd: repository.cwd,
      threadPath: !readable ? null : folder === "." ? path : `${folder}/${path}`,
    };
  }
  const repositoryPath = diff?.files.find((file) => file.path === path)?.repository;
  const section =
    repositoryPath === undefined
      ? undefined
      : diff?.repositories.find((repository) => repository.repositoryPath === repositoryPath);
  if (section === undefined) return { path, cwd: props.cwd, threadPath: path };
  const prefix = section.relativePath === "" ? "" : `${section.relativePath}/`;
  return {
    path: path.startsWith(prefix) ? path.slice(prefix.length) : path,
    cwd:
      repositories.context?.changedRepositories.find(
        (repository) => repository.repositoryPath === section.repositoryPath,
      )?.cwd ?? null,
    threadPath: isRelativePathInsideFolder(section.relativePath) ? path : null,
  };
};

export const DiffPanelNoDeps = Html.component({
  name: "DiffPanel",
  props: DiffPanelProps,
  model: DiffPanelModel,
  message: DiffPanelMessage,
  events: DiffPanelEvents,
  reads: {
    now: AppClock,
    i18n: I18n,
    canCopyFiles: DesktopCopyFile,
    whitespace: DiffWhitespaceOverride,
    diffView: DiffViewSession,
    // The thread composer's draft comments, drawn under their lines.
    reviewComments: {
      provider: DraftReviewComments,
      select: (_model, props) => reviewKeyOf(props),
    },
  },
  queries: {
    // The thread's project and the repositories it changed, from the client's synced state.
    context: {
      query: DiffQueries.ThreadDiffContextQuery,
      args: ({ props }) =>
        props.threadId.length > 0
          ? { environmentId: props.environmentId, threadId: props.threadId }
          : undefined,
      onChange: () => DiffPanelMessage.ObservedRepositories(),
    },
    // Whether the thread's folder is a Git repository of its own; its remote is not needed.
    vcsStatus: {
      query: LiveVcsStatus,
      args: ({ props }) =>
        props.cwd.length > 0
          ? { environmentId: props.environmentId, cwd: props.cwd, includeRemote: false }
          : undefined,
      onChange: () => DiffPanelMessage.ObservedRepositories(),
    },
    // apps/web lists a worktree's task folder, or a project's tracked repositories when it tracks
    // folders.
    reachable: {
      query: DiffQueries.ReachableRepositoriesQuery,
      args: ({ props, queries }) => reachableArgsOf(props, valueOf(queries.context)),
      onChange: () => DiffPanelMessage.ObservedRepositories(),
    },
    // The scope menu's commit list, and the label of a picked commit.
    commits: {
      query: DiffQueries.BranchCommitsQuery,
      args: ({ model, props, queries }) => {
        const { gitCwd, isGitRepo } = repositoriesOf(props, model, queries);
        return gitCwd !== null &&
          gitCwd.length > 0 &&
          isGitRepo &&
          (model.scopeMenuOpen || model.scope.startsWith("commit:"))
          ? commitsArgs(props, model, gitCwd)
          : undefined;
      },
      dropPrevious: true,
    },
    // apps/web's base-ref search: the server's 100 best local and remote matches.
    localRefs: {
      query: DiffQueries.VcsRefsQuery,
      args: ({ model, props, queries }) =>
        refsArgs(props, model, repositoriesOf(props, model, queries).gitCwd, "local"),
    },
    remoteRefs: {
      query: DiffQueries.VcsRefsQuery,
      args: ({ model, props, queries }) =>
        refsArgs(props, model, repositoriesOf(props, model, queries).gitCwd, "remote"),
    },
    // The selection's diff. A changed whitespace setting keeps the files shown while it reads.
    gitDiff: {
      query: DiffQueries.GitDiffStream,
      args: ({ model, props, queries, reads }) =>
        props.onScreen === false
          ? undefined
          : (gitComparisonOf(props, model, queries, ignoreWhitespaceOf(model, reads)) ?? undefined),
      onChange: (result) => (settled(result) ? DiffPanelMessage.LoadedDiff() : undefined),
    },
    turnDiff: {
      query: DiffQueries.TurnDiffQuery,
      args: ({ model, props, reads }) =>
        props.onScreen === false
          ? undefined
          : (turnRangeOf(props, model, ignoreWhitespaceOf(model, reads)) ?? undefined),
      onChange: (result) => (settled(result) ? DiffPanelMessage.LoadedDiff() : undefined),
    },
    images: {
      queryMany: DiffQueries.DiffImageUrlQuery,
      args: ({ model: saved, props, queries, reads: shared }) => {
        const model = withView(saved, shared, props);
        const diff = shownDiff(props, model, queries);
        if (diff === null || props.cwd.length === 0 || props.onScreen === false) return [];
        const reads = patchesByPath(queries.patches);
        return shownFiles(model, diff).visible.flatMap(({ id, patch }) => {
          const read = diff.lazy ? reads.get(patch.path) : undefined;
          if (isCollapsed(model, id) || (diff.lazy && !hasPatch(read?.status))) return [];
          const path = imagePreviewPath(
            model,
            patch,
            read?.diffStr ?? patch.diffStr,
            repositoriesOf(props, model, queries).gitRepository === null,
          );
          return path === null
            ? []
            : [
                {
                  environmentId: props.environmentId,
                  threadId: props.threadId.length > 0 ? props.threadId : null,
                  cwd: props.cwd,
                  relativePath: path,
                  revision: diff.revision,
                },
              ];
        });
      },
    },
    patches: {
      queryMany: DiffQueries.FilePatchQuery,
      args: ({ model, props, queries, reads }) =>
        props.onScreen === false
          ? []
          : patchArgs(
              props,
              withView(model, reads, props),
              shownDiff(props, model, queries),
              repositoriesOf(props, model, queries).gitCwd,
              ignoreWhitespaceOf(model, reads),
              restoringTopOf(model, reads, props),
            ),
      onChange: (_, changes) =>
        changes.some(({ result }) => settled(result))
          ? DiffPanelMessage.SettledFilePatch()
          : undefined,
    },
  },
  restore: false,
}).make({
  init: ($) => {
    const selection =
      $.props.threadId.length === 0
        ? null
        : readDiffSelection({
            environmentId: $.props.environmentId,
            threadId: ThreadId.make($.props.threadId),
          });
    const restorable = selection !== null && restorableScope($.props, selection.scope);
    const defaultScope = readDiffDefaultScope();
    const restored =
      selection && restorable ? selection.scope : defaultScopeOf($.props, defaultScope);
    // A turn kept by its run waits on the branch until the turns load and place it.
    const pendingRun = restored.startsWith(RUN_SCOPE_PREFIX)
      ? restored.slice(RUN_SCOPE_PREFIX.length)
      : null;
    const scope = pendingRun === null ? restored : "branch";

    const step = $.set({
      diffRevision: $.props.workspaceRevision ?? null,
      scope,
      scopeMenuOpen: false,
      turnMenuOpen: false,
      commitMenuOpen: false,
      turns: [],
      timestampFormat: DEFAULT_CLIENT_SETTINGS.timestampFormat,
      preferences: readPreferences(),
      diffLayout: DEFAULT_CLIENT_SETTINGS.diffLayout,
      filesCollapsed: DEFAULT_CLIENT_SETTINGS.diffFilesCollapsed,
      collapsed: {},
      copiedPath: null,
      error: null,
      commentDraft: null,
      headerMenu: null,
      openWithOpen: false,
      editors: [],
      revealKind: null,
      readsGroups: false,
      patchLimit: INITIAL_PATCH_COUNT,
      shownSelection: "",
      boundaryNear: false,
      wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
      wrapOverride: null,
      whitespaceSetting: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
      baseOverride: selection?.baseRef ?? "",
      basePickerOpen: false,
      refQuery: "",
      repository:
        scope.startsWith("turn:") || pendingRun !== null ? (selection?.repository ?? "") : "",
      pendingRun,
      followsLatestTurn: !restorable && defaultScope === "latest-turn",
      repositoryMenuOpen: false,
      gitRepositoryPath: selection?.gitRepository ?? null,
      gitRepositoryMenuOpen: false,
      viewFromSession: true,
      // apps/web's selectedFilePath: the file picked in a turn's diff is highlighted again.
      treeSelected: restorable && isTurnScope(restored) ? (selection?.file ?? null) : null,
      // The session's anchor for the scope scrolls the list once the view reads it.
      jump: null,
      tooltip: null,
      requestedPath: null,
      revealPending: false,
    });
    return step;
  },
  update: {
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    OpenedScopeMenu: ($) => $.evolve({ scopeMenuOpen: true }),
    DismissedScopeMenu: ($) =>
      $.evolve({ scopeMenuOpen: false, turnMenuOpen: false, commitMenuOpen: false }),
    OpenedTurnMenu: ($) => $.evolve({ turnMenuOpen: true, commitMenuOpen: false }),
    DismissedTurnMenu: ($) => $.evolve({ turnMenuOpen: false }),
    // As apps/web's, the list shown stays while it is read again behind it.
    OpenedCommitMenu: ($) => {
      const step = $.evolve({ commitMenuOpen: true, turnMenuOpen: false });
      const read = $.queries.commits;
      const { gitCwd } = repositoriesOf($.props, $.model, $.queries);
      return $.model.commitMenuOpen || !AsyncResult.isSuccess(read) || gitCwd === null
        ? step
        : step.run(RefreshCommits.make(commitsArgs($.props, $.model, gitCwd)));
    },
    DismissedCommitMenu: ($) => $.evolve({ commitMenuOpen: false }),
    ObservedTurns: ($, { turns }) => {
      const anchors = anchorsOf($.reads, $.props);
      const placed = placePendingRun(withView({ ...$.model, turns }, $.reads, $.props), anchors);
      const step = $.evolve(withTurnOnlyScope($, placed));
      // apps/web: a turn a revert discarded, with no turns left, goes back to the branch.
      if (turns.length === 0 && (placed.pendingRun !== null || placed.scope.startsWith("turn:"))) {
        const left = { scope: "branch", pendingRun: null, repository: "" };
        return step
          .evolve({
            ...left,
            error: null,
            commentDraft: null,
            patchLimit: INITIAL_PATCH_COUNT,
            jump: anchorJump(anchors, placed, left.scope),
          })
          .run(...persistSelection($.props, { ...placed, ...left }));
      }
      return placed.pendingRun === $.model.pendingRun
        ? step
        : step.run(...persistSelection($.props, placed));
    },
    ObservedLatestTurn: ($, { count }) =>
      !$.model.followsLatestTurn || count < 1 || $.model.scope === `turn:${count}`
        ? $
        : $.evolve({
            scope: `turn:${count}`,
            error: null,
            commentDraft: null,
            repository: "",
            patchLimit: INITIAL_PATCH_COUNT,
            jump: anchorJump(anchorsOf($.reads, $.props), $.model, `turn:${count}`),
          }),
    ObservedRepositories: ($) =>
      $.evolve(withTurnOnlyScope($, withView($.model, $.reads, $.props))),
    // apps/web's canRefreshGitDiff: a commit never changes, a turn's diff is its checkpoint's.
    ChangedWorkspaceRevision: ($, { revision }) => {
      if (revision === $.model.diffRevision) return $;
      const next = $.evolve({ diffRevision: revision });
      const git = gitComparisonOf(
        $.props,
        $.model,
        $.queries,
        ignoreWhitespaceOf($.model, $.reads),
      );
      return git === null || git.source === "commit" ? next : next.run(RefreshDiff.make(git));
    },
    ActedOnReveal: ($, { seq }) => $.emit(DiffPanelEvents.HandledReveal({ seq })),
    // apps/web's openChangesFromThreadPanel: a tracked checkout opens its own branch or
    // uncommitted changes; the thread's folder opens on the default scope. A base ref picked in
    // another checkout means nothing in this one.
    RequestedOpenChanges: ($, { repositoryPath, scope: picked }) => {
      const defaultScope = readDiffDefaultScope();
      const latest = latestTurnOf($.props, $.model);
      const scope =
        repositoryPath !== null
          ? picked
          : defaultScope === "latest-turn"
            ? latest >= 1
              ? `turn:${latest}`
              : "branch"
            : defaultScope;
      const switching = repositoryPath !== $.model.gitRepositoryPath;
      const next = withTurnOnlyScope($, {
        ...$.model,
        followsLatestTurn: repositoryPath === null && defaultScope === "latest-turn",
        gitRepositoryPath: repositoryPath,
        gitRepositoryMenuOpen: false,
        baseOverride: switching ? "" : $.model.baseOverride,
        scope,
        scopeMenuOpen: false,
        turnMenuOpen: false,
        commitMenuOpen: false,
        requestedPath: null,
        revealPending: false,
        treeSelected: null,
        error: null,
        commentDraft: null,
        repository: "",
        patchLimit: INITIAL_PATCH_COUNT,
        jump: anchorJump(anchorsOf($.reads, $.props), $.model, scope),
      });
      return $.evolve(next).run(...persistSelection($.props, next));
    },
    RequestedRevealFile: ($, { path, scope }) => {
      // An empty path selects the scope alone, as a commit link does.
      const requested = {
        ...$.model,
        followsLatestTurn: $.model.followsLatestTurn && scope === $.model.scope,
        requestedPath: path === "" ? null : path,
        revealPending: path !== "",
        treeSelected: path === "" ? null : path,
      };
      const next =
        scope === $.model.scope
          ? requested
          : {
              ...requested,
              scope,
              scopeMenuOpen: false,
              turnMenuOpen: false,
              commitMenuOpen: false,
              error: null,
              commentDraft: null,
              repository: "",
              patchLimit: INITIAL_PATCH_COUNT,
            };
      // apps/web selectCommit: a commit opened from a link is the tab's remembered selection.
      if (scope !== $.model.scope && scope.startsWith("commit:")) {
        return $.evolve(next).run(...persistSelection($.props, next));
      }
      const remembered = isTurnScope(scope) ? persistSelection($.props, next) : [];
      // Another read's diff reveals the file once it loads; a tool call's is held, so it does now.
      if (scope !== $.model.scope && !isToolCallScope(scope)) {
        return $.evolve(next).run(...remembered);
      }
      const viewed = withView(next, $.reads, $.props);
      const { model, commands } = revealRequested($.props, viewed, diffOf({ ...$, model: viewed }));
      return $.evolve(model).run(...commands, ...remembered);
    },
    PickedScope: ($, { scope: picked, fromMenu }) => {
      const scope = picked === LATEST_TURN_ITEM ? `turn:${latestTurnOf($.props, $.model)}` : picked;
      const defaultScope = !fromMenu
        ? null
        : picked === LATEST_TURN_ITEM
          ? "latest-turn"
          : picked === "branch" || picked === "unstaged"
            ? picked
            : null;
      return $.evolve({
        followsLatestTurn: false,
        requestedPath: null,
        revealPending: false,
        treeSelected: null,
        scope,
        scopeMenuOpen: false,
        turnMenuOpen: false,
        commitMenuOpen: false,
        error: null,
        commentDraft: null,
        repository: "",
        patchLimit: INITIAL_PATCH_COUNT,
        jump: anchorJump(anchorsOf($.reads, $.props), $.model, scope),
      }).run(
        ...persistSelection($.props, { ...$.model, scope, repository: "", treeSelected: null }),
        ...(defaultScope === null ? [] : [SaveDiffDefaultScope.make({ scope: defaultScope })]),
      );
    },
    PressedRefresh: ($) => {
      if (repositoriesOf($.props, $.model, $.queries).gitRepositoryError !== null) {
        const listing = reachableArgsOf($.props, valueOf($.queries.context));
        return listing === undefined ? $ : $.run(RetryRepositoryListing.make(listing));
      }
      const git = gitComparisonOf(
        $.props,
        $.model,
        $.queries,
        ignoreWhitespaceOf($.model, $.reads),
      );
      return git === null ? $ : $.evolve({ error: null }).run(RefreshDiff.make(git));
    },
    LoadedDiff: ($) => {
      const shown = withView(
        { ...$.model, shownSelection: selectionOf($.props, $.model) },
        $.reads,
        $.props,
      );
      const revealed = revealRequested($.props, shown, diffOf({ ...$, model: shown }));
      return $.evolve(revealed.model).run(...revealed.commands);
    },
    SettledFilePatch: ($) =>
      $.model.boundaryNear
        ? $.evolve({ patchLimit: nextPatchLimit($.model, diffOf($), $.queries.patches) })
        : $,
    PressedRetryFilePatch: ($, { path }) => {
      const read = $.queries.patches.find(({ args }) => args.path === path);
      return read === undefined ? $ : $.run(RetryFilePatch.make(read.args));
    },
    ChangedBoundaryNear: ($, { near }) =>
      near
        ? $.evolve({
            boundaryNear: true,
            patchLimit: nextPatchLimit($.model, diffOf($), $.queries.patches),
          })
        : $.evolve({ boundaryNear: false }),
    ChangedDiffSettings: ($, { ignoreWhitespace, ...settings }) => {
      const next = { ...$.model, whitespaceSetting: ignoreWhitespace };
      // The first settings can differ from the defaults the first read used.
      const reread =
        ignoreWhitespaceOf(next, $.reads) !== ignoreWhitespaceOf($.model, $.reads) &&
        $.props.cwd.length > 0;
      return $.evolve({
        ...settings,
        whitespaceSetting: ignoreWhitespace,
        ...(reread ? { patchLimit: INITIAL_PATCH_COUNT } : {}),
      });
    },
    OpenedBasePicker: ($) => $.evolve({ basePickerOpen: true, refQuery: "" }),
    DismissedBasePicker: ($) => $.evolve({ basePickerOpen: false }),
    UpdatedRefQuery: ($, { value }) => $.evolve({ refQuery: value }),
    // apps/web: the base belongs to the checkout shown, which is saved with it.
    PickedBaseRef: ($, { ref }) => {
      const gitRepositoryPath =
        repositoriesOf($.props, $.model, $.queries).gitRepository?.repositoryPath ?? null;
      return $.evolve({
        baseOverride: ref,
        basePickerOpen: false,
        scope: "branch",
        gitRepositoryPath,
        patchLimit: INITIAL_PATCH_COUNT,
      }).run(
        ...persistSelection($.props, {
          ...$.model,
          scope: "branch",
          baseOverride: ref,
          gitRepositoryPath,
          repository: "",
        }),
      );
    },
    OpenedRepositoryMenu: ($) => $.evolve({ repositoryMenuOpen: true }),
    DismissedRepositoryMenu: ($) => $.evolve({ repositoryMenuOpen: false }),
    PickedRepository: ($, { repository }) =>
      $.evolve({ repository, repositoryMenuOpen: false }).run(
        ...persistSelection($.props, { ...$.model, repository }),
      ),
    OpenedGitRepositoryMenu: ($) => $.evolve({ gitRepositoryMenuOpen: true }),
    DismissedGitRepositoryMenu: ($) => $.evolve({ gitRepositoryMenuOpen: false }),
    PickedGitRepository: ($, { value }) => {
      const next = value === THREAD_FOLDER ? null : value;
      const current = repositoriesOf($.props, $.model, $.queries).gitRepository;
      if (next === (current?.repositoryPath ?? null)) {
        // Saved even when already shown: an unsaved default moves to the repository changed last.
        const kept = { ...$.model, gitRepositoryPath: next, gitRepositoryMenuOpen: false };
        return $.evolve(kept).run(...persistSelection($.props, kept));
      }
      // A commit or base ref of the repository being left means nothing in the next one.
      const leaving = $.model.scope.startsWith("commit:") || $.model.baseOverride.length > 0;
      const selection = {
        ...$.model,
        gitRepositoryPath: next,
        gitRepositoryMenuOpen: false,
        scope: leaving && $.model.scope !== "unstaged" ? "branch" : $.model.scope,
        baseOverride: leaving ? "" : $.model.baseOverride,
        repository: "",
        error: null,
        patchLimit: INITIAL_PATCH_COUNT,
      };
      return $.evolve(selection).run(...persistSelection($.props, selection));
    },
    // TrackCodeTop reports once a restore is done, the user took over, or a scroll settles.
    ScrolledToTop: ($, { top }) => {
      const view = withView($.model, $.reads, $.props);
      const { top: _restored, ...jump } = $.model.jump ?? { key: "", id: 0 };
      const step = $.evolve({
        jump: $.model.jump === null ? null : jump,
        collapsed: view.collapsed,
        viewFromSession: false,
      });
      return sameCodeTop(anchorsOf($.reads, $.props)[view.scope] ?? null, top)
        ? step
        : step.run(
            DiffViewSession.set({
              panelKey: panelViewKey($.props),
              anchor: { scope: view.scope, top },
            }),
          );
    },
    PickedLayout: ($, { layout }) =>
      $.evolve({ diffLayout: layout }).run(SaveDiffLayout.make({ layout })),
    ToggledWrap: ($) => $.evolve({ wrapOverride: !($.model.wrapOverride ?? $.model.wordWrap) }),
    ToggledWhitespace: ($) =>
      $.evolve({ patchLimit: INITIAL_PATCH_COUNT }).run(
        DiffWhitespaceOverride.set(!ignoreWhitespaceOf($.model, $.reads)),
      ),
    ToggledHideTests: ($) => {
      const preferences = {
        ...$.model.preferences,
        hideTestFiles: !$.model.preferences.hideTestFiles,
      };
      return $.evolve({ preferences }).run(hideTestFilesStore.save(preferences.hideTestFiles));
    },
    ToggledFileTree: ($) => {
      const preferences = {
        ...$.model.preferences,
        fileTreeOpen: !$.model.preferences.fileTreeOpen,
      };
      return $.evolve({ preferences }).run(fileTreeOpenStore.save(preferences.fileTreeOpen));
    },
    ResizedFileTree: ($, { width }) => {
      const preferences = { ...$.model.preferences, treeWidth: width };
      return $.evolve({ preferences }).run(treeWidthStore.save(width));
    },
    ToggledCollapseAll: ($) => {
      const view = withView($.model, $.reads, $.props);
      const ids = activeFiles(view, diffOf($)).map((file) => file.id);
      const allCollapsed = ids.every((id) => isCollapsed(view, id));
      const collapsed = {
        ...view.collapsed,
        ...Object.fromEntries(ids.map((id) => [id, !allCollapsed])),
      };
      return $.evolve({ collapsed, viewFromSession: false }).run(
        persistView($.props, { ...view, collapsed }),
      );
    },
    ToggledFile: ($, { id }) => {
      const diff = diffOf($);
      const path = activeFiles($.model, diff).find((file) => file.id === id)?.patch.path;
      // A file whose patch is still pending shows collapsed; pressing it opens it once read.
      const pending =
        diff?.lazy === true &&
        path !== undefined &&
        !hasPatch(patchesByPath($.queries.patches).get(path)?.status);
      const view = withView($.model, $.reads, $.props);
      const collapsed = { ...view.collapsed, [id]: pending ? false : !isCollapsed(view, id) };
      return $.evolve({ collapsed, viewFromSession: false }).run(
        persistView($.props, { ...view, collapsed }),
      );
    },
    ToggledAllFolders: ($, { folded }) =>
      $.run(
        DiffViewSession.set({
          panelKey: panelViewKey($.props),
          collapsedFolders: folded
            ? buildTreeRows(shownFiles($.model, diffOf($)).visible, new Set()).flatMap((row) =>
                row.kind === "folder" ? [row.path] : [],
              )
            : [],
        }),
      ),
    ToggledFolder: ($, { path }) => {
      const folded = panelViewOf($.reads.diffView, panelViewKey($.props)).collapsedFolders;
      return $.run(
        DiffViewSession.set({
          panelKey: panelViewKey($.props),
          collapsedFolders: folded.has(path)
            ? [...folded].filter((folder) => folder !== path)
            : [...folded, path],
        }),
      );
    },
    PressedTreeFile: ($, { id, path }) => {
      const view = withView($.model, $.reads, $.props);
      const collapsed = { ...view.collapsed, [id]: false };
      return $.evolve({
        collapsed,
        viewFromSession: false,
        treeSelected: path,
        jump: { key: id, id: ($.model.jump?.id ?? 0) + 1 },
      }).run(
        persistView($.props, { ...view, collapsed }),
        // apps/web: the file picked inside a turn's diff is what Cmd+Shift+C copies.
        ...(isTurnScope($.model.scope)
          ? persistSelection($.props, { ...$.model, treeSelected: path })
          : []),
      );
    },
    PressedCopyPath: ($, { path }) => {
      const target = fileTargetOf($.props, $.model, $.queries, diffOf($), path);
      return $.run(
        CopyPath.make({
          path,
          text: formatFilePathForClipboard(target.path, target.cwd ?? $.props.cwd),
        }),
      );
    },
    CopiedPath: ($, { path }) => $.evolve({ copiedPath: path }),
    FailedCopyPath: ($, { message }) =>
      $.evolve({ copiedPath: null }).send(
        Toast.Owner,
        Toast.add({
          id: "diff-copy-path",
          variant: "error",
          title: messagesFor($.reads.i18n.locale)(msg("Failed to copy")),
          description: message,
        }),
      ),
    PressedOpenFile: ($, { path }) => {
      const target = fileTargetOf($.props, $.model, $.queries, diffOf($), path);
      if (target.threadPath !== null) {
        return $.emit(
          DiffPanelEvents.RequestedOpenFile({ path: projectPanelPath(target.threadPath) }),
        );
      }
      // The file viewer reads below the thread's folder; a repository outside it opens in the editor.
      return target.cwd === null
        ? $
        : $.run(
            OpenInPreferredEditor.make({
              cwd: target.cwd,
              relativePath: target.path,
              editors: $.model.editors,
            }).pipe(
              Command.match({
                onSuccess: () => DiffPanelMessage.DismissedHeaderMenu(),
                onFailure: (error) =>
                  DiffPanelMessage.FailedOpenInEditor({ message: filesErrorText(error) }),
              }),
            ),
          );
    },
    RelocatedComments: ($, { comments }) => {
      const draft = $.model.commentDraft;
      const movedDraft =
        draft === null ? undefined : comments.find((comment) => comment.id === draft.comment.id);
      const queued = comments.filter((comment) => comment.id !== movedDraft?.id);
      const step =
        draft === null || movedDraft === undefined
          ? $
          : $.evolve({ commentDraft: { ...draft, comment: movedDraft } });
      return queued.length === 0
        ? step
        : step.run(RelocateReviewComments.make({ key: reviewKeyOf($.props), comments: queued }));
    },
    PressedCommentGutter: ($, { fileId, comment }) =>
      $.evolve({ commentDraft: { fileId, comment, text: "" } }),
    UpdatedComment: ($, { text }) =>
      $.evolve({
        commentDraft: (draft) => (draft === null ? null : { ...draft, text }),
      }),
    PressedCancelComment: ($) => $.evolve({ commentDraft: null }),
    HeldCommentKey: ($) => $,
    OpenedHeaderMenu: ($, menu) => $.evolve({ headerMenu: menu, openWithOpen: false }),
    DismissedHeaderMenu: ($) => $.evolve({ headerMenu: null, openWithOpen: false }),
    OpenedOpenWithMenu: ($) => $.evolve({ openWithOpen: true }),
    DismissedOpenWithMenu: ($) => $.evolve({ openWithOpen: false }),
    ChangedFileActions: ($, { editors, revealKind, readsGroups }) =>
      $.evolve({ editors, revealKind, readsGroups }),
    PickedHeaderMenuItem: ($, { value }) => {
      const menu = $.model.headerMenu;
      if (menu === null) return $;
      const step = $.evolve({ headerMenu: null, openWithOpen: false });
      if (value === "copy-file") {
        return step.send(Toast.Owner, copyFileStartedToast(messagesFor($.reads.i18n.locale))).run(
          CopyFile.make({
            environmentId: $.props.environmentId,
            source: { _tag: "Workspace", cwd: menu.cwd, path: menu.path },
          }).pipe(Command.map((outcome) => DiffPanelMessage.SettledCopyFile({ outcome }))),
        );
      }
      const editor =
        value === "open" || value === "reveal-in-folder"
          ? ("file-manager" as const)
          : $.model.editors.find((id) => `editor:${id}` === value);
      if (editor === undefined) return step;
      return step.run(
        OpenFileInEditor.make({
          cwd: menu.cwd,
          relativePath: menu.path,
          editor,
          line: 0,
          reveal: value === "reveal-in-folder",
        }).pipe(
          Command.match({
            onSuccess: () => DiffPanelMessage.DismissedHeaderMenu(),
            onFailure: (error) =>
              DiffPanelMessage.FailedOpenInEditor({ message: filesErrorText(error) }),
          }),
        ),
      );
    },
    FailedOpenInEditor: ($, { message }) => $.evolve({ error: message }),
    SettledCopyFile: ($, { outcome }) => {
      const toast = copyFileOutcomeToast(messagesFor($.reads.i18n.locale), outcome);
      return toast === null ? $ : $.send(Toast.Owner, toast);
    },
    PressedRemoveComment: ($, { id }) =>
      $.run(RemoveReviewComment.make({ key: reviewKeyOf($.props), id })),
    SubmittedComment: ($) => {
      const draft = $.model.commentDraft;
      if (draft === null || draft.text.trim().length === 0) return $;
      return $.evolve({ commentDraft: null }).run(
        AddReviewComment.make({
          key: reviewKeyOf($.props),
          comment: { ...draft.comment, text: draft.text.trim() },
        }),
      );
    },
  },
  subscriptions: ({ props, model }) => [
    isToolCallScope(model.scope) &&
      (props.rewoundEdits ?? []).some((id) => `tool-call:${id}` === model.scope) &&
      Subscription.make(
        "rewound-edit",
        Stream.succeed(DiffPanelMessage.PickedScope({ scope: "branch" })),
      ),
    model.followsLatestTurn &&
      Subscription.make("follow-latest-turn", [latestTurnOf(props, model)], ([count]) =>
        Stream.succeed(DiffPanelMessage.ObservedLatestTurn({ count })),
      ),
    Subscription.make("workspace-revision", [props.workspaceRevision ?? null], ([revision]) =>
      Stream.succeed(DiffPanelMessage.ChangedWorkspaceRevision({ revision })),
    ),
    props.revealRequest != null &&
      Subscription.make(
        `reveal:${props.revealRequest.seq}`,
        Stream.make(
          props.revealRequest.gitRepository === undefined
            ? DiffPanelMessage.RequestedRevealFile({
                path: props.revealRequest.path,
                scope: props.revealRequest.scope,
              })
            : DiffPanelMessage.RequestedOpenChanges({
                repositoryPath: props.revealRequest.gitRepository,
                scope: props.revealRequest.scope,
              }),
          DiffPanelMessage.ActedOnReveal({ seq: props.revealRequest.seq }),
        ),
      ),
    ...(props.environmentId !== undefined && props.threadId.length > 0
      ? [
          Subscription.make(
            `turns-${props.environmentId}-${props.threadId}`,
            checkpointTurns(props.environmentId, props.threadId).pipe(
              Stream.map((turns) => DiffPanelMessage.ObservedTurns({ turns })),
            ),
          ),
        ]
      : []),
    Subscription.make(
      "file-actions",
      Stream.unwrap(
        Effect.map(ServerConfig.ServerConfig, (server) =>
          server.config.pipe(
            ServerConfig.selectConfig(["availableEditors", "environment"], (config) => ({
              editors: config.availableEditors,
              // apps/web's FileContextMenu: reveal needs the server's file manager.
              revealKind:
                config.shellRevealInFileManager === true &&
                config.availableEditors.includes("file-manager")
                  ? (config.shellRevealInFileManagerKind ??
                    revealKindForOs(config.environment.platform.os))
                  : null,
              readsGroups: config.environment.capabilities.reviewFileGroups === true,
            })),
            Stream.map((actions) => DiffPanelMessage.ChangedFileActions(actions)),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
    Subscription.make(
      "diffSettings",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
          api.clientSettings.pipe(
            Stream.map((settings) => ({
              wordWrap: settings.wordWrap,
              ignoreWhitespace: settings.diffIgnoreWhitespace,
              timestampFormat: settings.timestampFormat,
              diffLayout: settings.diffLayout,
              filesCollapsed: settings.diffFilesCollapsed,
            })),
            Stream.changesWith(
              (a, b) =>
                a.wordWrap === b.wordWrap &&
                a.ignoreWhitespace === b.ignoreWhitespace &&
                a.timestampFormat === b.timestampFormat &&
                a.diffLayout === b.diffLayout &&
                a.filesCollapsed === b.filesCollapsed,
            ),
            Stream.map((settings) => DiffPanelMessage.ChangedDiffSettings(settings)),
          ),
        ),
      ),
    ),
  ],
  view: (h, saved) => {
    const props = h.props;
    const model = withView(saved, h.reads, props);
    const anchors = anchorsOf(h.reads, props);
    // The session's anchor for the scope, until the panel keeps its own jump.
    const jump =
      saved.viewFromSession && saved.jump === null
        ? (anchorJump(anchors, { jump: null }, model.scope) ?? null)
        : saved.jump;
    const wrap = model.wrapOverride ?? model.wordWrap;
    const ignoreWhitespace = ignoreWhitespaceOf(model, h.reads);
    const m = messagesFor(h.reads.i18n.locale);
    const diff = shownDiff(props, model, h.queries);
    const lazy = diff?.lazy === true;
    const patchReads = patchesByPath(h.queries.patches);
    const error = model.error ?? diffError(props, model, h.queries);
    const loading = diffLoading(props, model, h.queries, diff);
    const refreshing = loading || h.queries.patches.some(({ result }) => !settled(result));
    // The compared refs stay labelled while another git selection loads.
    const compared = Option.getOrNull(AsyncResult.value(h.queries.gitDiff));
    const headRef = compared?.headRef ?? null;
    const { all, inRepository, visible } = shownFiles(model, diff);
    const reached = repositoriesOf(props, model, h.queries);
    const threadFolderName = reached.context?.projectTitle ?? m(msg("Project folder"));
    const sections = turnSections(diff);
    const repositoryFilter = repositoryFilterOf(model, diff);
    const sectionName = (key: string) =>
      sections.find((section) => section.key === key)?.name ?? threadFolderName;
    // Two pickers leave no room for these in a phone-width panel.
    const hasRepositoryPicker =
      sections.length > 0 ||
      (gitSourceOf(model.scope) !== null && reached.gitRepositories.length > 0);
    const narrowHidden = hasRepositoryPicker ? "@max-[30rem]/diff-header:hidden" : undefined;
    const testCount = inRepository.filter((file) => isTestChangedFile(file.patch.path)).length;
    // apps/web's totals count hidden test files too; a git scope's count its whole source.
    const counted = gitSourceOf(model.scope) !== null ? all : inRepository;
    const additions = counted.reduce((sum, file) => sum + file.patch.additions, 0);
    const deletions = counted.reduce((sum, file) => sum + file.patch.deletions, 0);
    const allCollapsed = visible.length > 0 && visible.every((file) => isCollapsed(model, file.id));
    const latestTurn = latestTurnOf(props, model);
    const commitList = Option.getOrNull(AsyncResult.value(h.queries.commits));
    const loadedCommits = commitList?.commits ?? null;
    const label = scopeLabel(model.scope, latestTurn, loadedCommits, m);
    const commitsRead = h.queries.commits;
    const commitsError =
      AsyncResult.isFailure(commitsRead) && !commitsRead.waiting
        ? Option.match(AsyncResult.error(commitsRead), {
            onNone: () => failureReason(Cause.squash(commitsRead.cause)),
            onSome: filesErrorText,
          })
        : null;
    const commitsStatus =
      commitsError ??
      (commitList === null
        ? m(msg("Loading commits..."))
        : commitList.commits.length === 0
          ? m(msg("No commits on this branch."))
          : commitList.truncated
            ? m(
                msg`${plural({ count: commitList.commits.length }, { one: gtPart`Showing latest ${{ count: commitList.commits.length }} commits`, other: gtPart`Showing latest ${{ count: commitList.commits.length }} commits` })}`,
              )
            : null);
    // The project's remote is the thread folder's; another repository's commits are not on it.
    const commitIdentity =
      reached.gitRepository === null && !reached.resolving
        ? (props.repositoryIdentity ?? reached.context?.repositoryIdentity ?? null)
        : null;
    const commitUrl = (sha: string) => projectCommitUrl(commitIdentity, sha);
    const headerSha = model.scope.startsWith("commit:") ? model.scope.slice(7) : null;
    const headerShaUrl = headerSha === null ? null : commitUrl(headerSha);
    const shaLink = (sha: string, url: string, className: string) =>
      h.a
        .attr("href", url)
        .attr("target", "_blank")
        .attr("rel", "noopener noreferrer")
        // The code host's page, not this pane's commit selection.
        .on("click", () => undefined)
        .class(className)
        .children(sha.slice(0, 7));
    const gitSource = gitSourceOf(model.scope);
    // apps/web: a Git scope's comments and folds belong to its checkout, so identically named
    // files in two repositories stay apart.
    const reviewSection = reviewSectionForRepository(
      { id: model.scope, title: label, kind: gitSource === null ? "turn" : gitSource },
      gitSource === null ? null : reached.gitRepository,
    );
    const turns = turnEntries(props, model);
    const commits = loadedCommits ?? [];
    const timestampFormat = model.timestampFormat as TimestampFormat;
    const turnsOnly = reached.turnDiffsOnly;
    const topItems = [
      ...(turnsOnly
        ? []
        : [
            { value: "branch", label: m(msg("Changes")) },
            { value: "unstaged", label: m(msg("Uncommitted")) },
          ]),
      // apps/web: there is no latest turn to pick before one completes.
      ...(latestTurn >= 1 ? [{ value: LATEST_TURN_ITEM, label: m(msg("Latest turn")) }] : []),
    ];
    const scopeItems = [
      ...topItems.map((item) => ({
        ...item,
        checked:
          (item.value === LATEST_TURN_ITEM ? `turn:${latestTurn}` : item.value) === model.scope,
      })),
      ...(turns.length > 0
        ? [{ value: "submenu:turns", label: m(msg({ context: "agent turn" })`Turn`) }]
        : []),
      ...(turnsOnly ? [] : [{ value: "submenu:commits", label: m(msg("Commits")) }]),
    ];
    const turnItems = turns.map((turn) => ({
      value: `turn:${turn.count}`,
      label: m(msg`Turn ${{ count: turn.count }}`),
      checked: model.scope === `turn:${turn.count}`,
    }));
    const commitItems = commits.map((commit) => ({
      value: `commit:${commit.sha}`,
      label: commit.subject,
      checked: model.scope === `commit:${commit.sha}`,
    }));

    const tips: Tips<DiffPanelMessage> = {
      openId: model.tooltip,
      onOpen: (id) => DiffPanelMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => DiffPanelMessage.RequestedCloseTooltip({ id }),
    };
    const pickScope = (value: string) =>
      value.startsWith("submenu:")
        ? undefined
        : DiffPanelMessage.PickedScope({ scope: value, fromMenu: true });
    const scopeMenu = Menu.Root(h, {
      props: { open: model.scopeMenuOpen, items: scopeItems, side: "bottom", align: "start" },
      onEmit: Menu.events(h, {
        onOpen: () => DiffPanelMessage.OpenedScopeMenu(),
        onClose: () => DiffPanelMessage.DismissedScopeMenu(),
        onPick: pickScope,
      }),
      view: (menu) =>
        h.div.class("contents").children(
          Button(h, {
            variant: "secondary",
            size: "xs",
            element: menu.trigger({ element: h.button }),
          })
            .attr("aria-label", m(msg`Diff scope: ${{ scope: label }}`))
            .attr("data-workspace-focus-default", "")
            .class("max-w-full")
            .class(headerSha !== null ? "min-w-0 shrink" : undefined)
            .class(hasRepositoryPicker ? "min-w-14 shrink" : undefined)
            .children(
              h.span.class("truncate").attr("dir", textDirection(label)).children(label),
              lucideIcon(h, ChevronDown, "size-3.5 shrink-0 opacity-70"),
            ),
          headerSha === null
            ? null
            : headerShaUrl === null
              ? h.span
                  .class("shrink-0 font-mono text-xs text-muted-foreground")
                  .children(headerSha.slice(0, 7))
              : WithTooltip(h, tips, {
                  id: "commit-sha",
                  label: headerShaUrl,
                  trigger: (tooltip) =>
                    tooltip.trigger(
                      shaLink(
                        headerSha,
                        headerShaUrl,
                        "shrink-0 font-mono text-xs text-muted-foreground underline underline-offset-4",
                      ),
                    ),
                }),
          Menu.Popup(h, menu)
            .attr("aria-label", m(msg("Diff scope")))
            .children(
              menu
                .radioGroup(h.div)
                .children(
                  topItems.map((item) =>
                    Menu.RadioItem(h, menu, { value: item.value })
                      .key(item.value)
                      .children(h.span.class("truncate").children(item.label)),
                  ),
                ),
              turns.length === 0
                ? null
                : Menu.Root(h, {
                    key: "turns-submenu",
                    props: {
                      open: model.turnMenuOpen,
                      items: turnItems,
                      parentItem: "submenu:turns",
                    },
                    onEmit: Menu.events(h, {
                      onOpen: () => DiffPanelMessage.OpenedTurnMenu(),
                      onClose: () => DiffPanelMessage.DismissedTurnMenu(),
                      onPick: pickScope,
                    }),
                    view: (submenu) =>
                      h.div.class("contents").children(
                        Menu.SubmenuTrigger(h, menu, submenu, {
                          value: "submenu:turns",
                          onOpen: DiffPanelMessage.OpenedTurnMenu(),
                        }).children(
                          m(msg({ context: "agent turn" })`Turn`),
                          Menu.SubmenuChevron(h),
                        ),
                        Menu.Popup(h, submenu, { maxHeight: "80" }).children(
                          submenu.radioGroup(h.div).children(
                            turns.map((turn) =>
                              Menu.RadioItem(h, submenu, { value: `turn:${turn.count}` })
                                .key(String(turn.count))
                                .children(
                                  h.span
                                    .class("flex w-full items-center gap-2")
                                    .children(
                                      h.span.children(m(msg`Turn ${{ count: turn.count }}`)),
                                      turn.completedAt.length > 0
                                        ? h.span
                                            .class(
                                              "ml-auto text-xs tabular-nums text-muted-foreground",
                                            )
                                            .children(
                                              formatShortTimestamp(
                                                turn.completedAt,
                                                timestampFormat,
                                              ),
                                            )
                                        : null,
                                    ),
                                ),
                            ),
                          ),
                        ),
                      ),
                  }),
              turnsOnly
                ? null
                : Menu.Root(h, {
                    key: "commits-submenu",
                    props: {
                      open: model.commitMenuOpen,
                      items: commitItems,
                      parentItem: "submenu:commits",
                    },
                    onEmit: Menu.events(h, {
                      onOpen: () => DiffPanelMessage.OpenedCommitMenu(),
                      onClose: () => DiffPanelMessage.DismissedCommitMenu(),
                      onPick: pickScope,
                    }),
                    view: (submenu) =>
                      h.div.class("contents").children(
                        Menu.SubmenuTrigger(h, menu, submenu, {
                          value: "submenu:commits",
                          onOpen: DiffPanelMessage.OpenedCommitMenu(),
                        }).children(m(msg("Commits")), Menu.SubmenuChevron(h)),
                        Menu.Popup(h, submenu, { maxHeight: "80", width: "96" }).children(
                          submenu.radioGroup(h.div).children(
                            commits.map((commit) => {
                              const url = commitUrl(commit.sha);
                              return h.div
                                .key(commit.sha)
                                .class(
                                  "flex items-center rounded-sm hover:bg-accent has-data-highlighted:bg-accent has-focus-visible:bg-accent [&_[data-checked]]:bg-transparent [&_[data-highlighted]]:bg-transparent",
                                  model.scope === `commit:${commit.sha}`
                                    ? "bg-foreground/[0.08]"
                                    : undefined,
                                )
                                .children(
                                  Menu.RadioItem(h, submenu, { value: `commit:${commit.sha}` })
                                    .attr("title", bidiTitle(commit.subject))
                                    .class("min-w-0 flex-1")
                                    .children(
                                      h.span
                                        .class("flex w-full min-w-0 items-center gap-3")
                                        .children(
                                          h.span
                                            .class("min-w-0 flex-1 truncate")
                                            .attr("dir", textDirection(commit.subject))
                                            .children(commit.subject),
                                          h.span
                                            .class(
                                              "shrink-0 text-xs tabular-nums text-muted-foreground",
                                            )
                                            .children(
                                              formatRelativeTimeLabel(
                                                commit.committedAt,
                                                m,
                                                appClockMs(h.reads.now),
                                              ),
                                            ),
                                        ),
                                    ),
                                  url === null
                                    ? h.span
                                        .class(
                                          "shrink-0 px-2 font-mono text-xs text-muted-foreground",
                                        )
                                        .children(commit.sha.slice(0, 7))
                                    : shaLink(
                                        commit.sha,
                                        url,
                                        "shrink-0 rounded-sm px-2 py-1 font-mono text-xs text-muted-foreground underline underline-offset-4 outline-none hover:bg-accent focus-visible:bg-accent",
                                      ).attr(
                                        "aria-label",
                                        m(msg`Open commit ${{ sha: commit.sha.slice(0, 7) }}`),
                                      ),
                                );
                            }),
                          ),
                          commitsStatus === null
                            ? null
                            : h.div
                                .attr("aria-disabled", "true")
                                .class("px-2 py-1.5 text-muted-foreground text-xs opacity-64")
                                .children(commitsStatus),
                        ),
                      ),
                  }),
            ),
        ),
    });

    const refRows = (result: typeof h.queries.localRefs) =>
      Option.getOrElse(AsyncResult.value(result), () => []);
    // apps/web leaves the compared head out of its own targets.
    const refQuery = sanitizeNewRefName(model.refQuery);
    const refsLoading = [h.queries.localRefs, h.queries.remoteRefs].some(
      (result) => !AsyncResult.isFailure(result) && Option.isNone(AsyncResult.value(result)),
    );
    const refsFailure = [h.queries.localRefs, h.queries.remoteRefs].find(
      (result) => AsyncResult.isFailure(result) && !result.waiting,
    );
    const refsError =
      refsFailure === undefined || !AsyncResult.isFailure(refsFailure)
        ? null
        : Option.getOrElse(AsyncResult.error(refsFailure), () =>
            failureReason(Cause.squash(refsFailure.cause)),
          );
    const refs = DiffQueries.filterBaseRefChoices(
      DiffQueries.buildBaseRefChoices(
        refRows(h.queries.localRefs).filter((ref) => ref.name !== headRef),
        refRows(h.queries.remoteRefs),
      ),
      model.refQuery,
    );
    /** The ref a choice compares against: the remote one when it is the picked target. */
    const choiceRef = (choice: DiffQueries.BaseRefChoice) =>
      choice.remote !== null && choice.remote === model.baseOverride
        ? choice.remote
        : (choice.local ?? choice.remote ?? choice.id);
    const automatic = m(msg({ context: "compare against the default base ref" })`Automatic`);
    const baseLabel = model.baseOverride || compared?.baseRef || automatic;
    const headLabel = headRef ?? "HEAD";
    const refItem = (ref: string, text: string, choice: DiffQueries.BaseRefChoice | null = null) =>
      h.div
        .key(choice?.id ?? (ref || "automatic"))
        .class(
          "grid min-h-7 w-full grid-cols-[minmax(0,1fr)_2rem] items-center rounded-sm pe-1 hover:bg-accent",
        )
        .children(
          PlainButton(h, { onPress: DiffPanelMessage.PickedBaseRef({ ref }) })
            .attr("aria-current", ref === model.baseOverride ? "true" : undefined)
            .class(
              "grid min-h-7 w-full cursor-pointer grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 rounded-sm px-2 py-1 text-left text-sm text-foreground outline-none focus-visible:bg-accent",
            )
            .children(
              ref === model.baseOverride
                ? lucideIcon(h, Check, "size-3.5")
                : h.span.attr("aria-hidden", "true"),
              h.span
                .attr("dir", choice === null ? undefined : "ltr")
                .class("block min-w-0 truncate")
                .children(text),
            ),
          choice !== null && choice.local !== null && choice.remote !== null
            ? h.div.class("flex justify-end").children(
                Switch(h, {
                  checked: ref === choice.remote,
                  label: m(msg`Use remote version of ${{ ref: choice.label }}`),
                  size: "sm",
                  onCheckedChange: (checked) =>
                    DiffPanelMessage.PickedBaseRef({
                      ref: (checked ? choice.remote : choice.local) ?? ref,
                    }),
                }),
              )
            : choice !== null && choice.remote !== null
              ? h.span
                  .attr("role", "img")
                  .attr("aria-label", m(msg("Remote only")))
                  .attr("title", m(msg("Remote only")))
                  .class("flex justify-end text-muted-foreground")
                  .children(lucideIcon(h, Check, "size-3"))
              : h.span,
        );
    const basePicker =
      model.scope === "branch" && gitSource !== null && reached.isGitRepo
        ? h.div
            .attr(
              "aria-label",
              m(msg`Comparing ${{ head: headLabel }} against ${{ base: baseLabel }}`),
            )
            .class(
              "flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground",
            )
            .children(
              // Too narrow for both refs, the target stays readable and the head drops.
              WithTooltip(h, tips, {
                id: "refs",
                label: h.bdi.attr("dir", "ltr").children(`${headLabel} → ${baseLabel}`),
                trigger: (tooltip) =>
                  tooltip
                    .trigger(h.button)
                    .attr("type", "button")
                    .attr("tabindex", "-1")
                    .class(
                      "flex min-w-[min(3rem,calc(100%-2.75rem))] cursor-default items-center gap-2 overflow-hidden outline-none @max-[20rem]/diff-refs:hidden",
                    )
                    .children(
                      h.span
                        .attr("dir", "ltr")
                        .class("min-w-0 max-w-48 truncate")
                        .children(headLabel),
                      lucideIcon(h, ArrowRight, "size-3.5 shrink-0 opacity-70"),
                    ),
              }),
              WithTooltip(h, tips, {
                id: "refs-narrow",
                label: h.bdi.attr("dir", "ltr").children(`${headLabel} → ${baseLabel}`),
                trigger: (tooltip) =>
                  tooltip
                    .trigger(h.button)
                    .attr("type", "button")
                    .attr("tabindex", "-1")
                    .attr("aria-hidden", "true")
                    .class(
                      "hidden cursor-default whitespace-nowrap outline-none @max-[20rem]/diff-refs:inline",
                    )
                    .children(m(msg("vs"))),
              }),
              Popover.Root(h, {
                props: { open: model.basePickerOpen },
                onEmit: Popover.events(h, {
                  onOpen: () => DiffPanelMessage.OpenedBasePicker(),
                  onClose: () => DiffPanelMessage.DismissedBasePicker(),
                }),
                view: (popover) =>
                  h.div.class("contents").children(
                    Button(h, {
                      variant: "ghost-muted",
                      size: "xs",
                      element: popover.trigger({ element: h.button }),
                    })
                      .attr("role", "combobox")
                      .attr(
                        "aria-label",
                        m(msg`Change comparison target. Currently ${{ base: baseLabel }}`),
                      )
                      .class("min-w-9 max-w-48 shrink-0 @max-[20rem]/diff-refs:shrink")
                      .children(
                        h.span
                          .attr("dir", baseLabel === automatic ? undefined : "ltr")
                          .class("min-w-0 truncate")
                          .children(baseLabel),
                        lucideIcon(h, ChevronDown, "size-3.5 shrink-0 opacity-70"),
                      ),
                    Popover.Content(h, popover, {
                      padding: "none",
                      popupClass: "w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden",
                      children: [
                        h.div.class("border-b border-border/70 p-2").children(
                          Input(h, {
                            value: model.refQuery,
                            size: "sm",
                            onUpdate: (value) => DiffPanelMessage.UpdatedRefQuery({ value }),
                          })
                            .attr("dir", "ltr")
                            .attr("aria-label", m(msg("Search refs...")))
                            .attr("placeholder", m(msg("Search refs..."))),
                        ),
                        // apps/web's column heads: the branch, then whether to use its remote copy.
                        h.div
                          .class(
                            "grid shrink-0 grid-cols-[minmax(0,1fr)_2rem] items-center border-b border-border/70 ps-8 pe-2 pt-2 pb-1.5 font-medium text-[0.625rem] text-muted-foreground uppercase tracking-wide",
                          )
                          .children(
                            h.span.children(m(msg({ context: "git branch" })`Branch`)),
                            h.span
                              .class("text-right")
                              .children(m(msg({ context: "git remote" })`Remote`)),
                          ),
                        h.div.class("max-h-64 overflow-y-auto p-1").children(
                          // apps/web hides Automatic while a search is typed.
                          refQuery.length === 0 ? refItem("", automatic) : null,
                          refQuery.length > 0 && refs.length === 0
                            ? refsLoading || refsError === null
                              ? h.div
                                  .class("px-2 py-1.5 text-xs text-muted-foreground")
                                  .children(
                                    refsLoading
                                      ? m(msg("Loading refs..."))
                                      : m(msg("No matching refs.")),
                                  )
                              : null
                            : refs.map((choice) =>
                                refItem(choiceRef(choice), choice.label, choice),
                              ),
                        ),
                        refsError === null
                          ? null
                          : h.div
                              .attr("role", "status")
                              .class(
                                "border-t border-border/70 px-3 py-2 text-xs text-muted-foreground",
                              )
                              .children(refsError),
                      ],
                    }),
                  ),
              }),
            )
        : null;

    const repositoryLabel =
      repositoryFilter.length > 0 ? sectionName(repositoryFilter) : m(msg("All repositories"));
    // apps/web: a repository's name reads left to right; the thread's folder, as typed.
    const repositoryItems = [
      { value: "", label: m(msg("All repositories")), hint: "", dir: undefined },
      ...sections.map((section) => {
        const name = section.name ?? threadFolderName;
        return {
          value: section.key,
          label: name,
          dir: section.name === null ? "auto" : "ltr",
          // apps/web names where a repository sits from the thread's folder, unless that's its name.
          hint:
            section.relativePath !== "" && section.relativePath !== name
              ? section.relativePath
              : "",
        };
      }),
    ].map((item) => ({ ...item, checked: item.value === repositoryFilter }));
    // apps/web's repository dropdown: a radio menu on a ghost trigger, like the scope menu.
    const repositoryMenu =
      sections.length > 0
        ? Menu.Root(h, {
            key: "repository",
            props: {
              open: model.repositoryMenuOpen,
              items: repositoryItems,
              side: "bottom",
              align: "start",
            },
            onEmit: Menu.events(h, {
              onOpen: () => DiffPanelMessage.OpenedRepositoryMenu(),
              onClose: () => DiffPanelMessage.DismissedRepositoryMenu(),
              onPick: (repository) => DiffPanelMessage.PickedRepository({ repository }),
            }),
            view: (menu) =>
              h.div.class("contents").children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "xs",
                  flex: "shrink",
                  element: menu.trigger({ element: h.button }),
                })
                  .attr("aria-label", m(msg`Repository: ${{ name: repositoryLabel }}`))
                  .class("min-w-14 max-w-48")
                  .children(
                    h.span
                      .attr(
                        "dir",
                        repositoryItems.find((item) => item.value === repositoryFilter)?.dir,
                      )
                      .class("truncate")
                      .children(repositoryLabel),
                    lucideIcon(h, ChevronDown, "size-3.5 shrink-0 opacity-70"),
                  ),
                Menu.Popup(h, menu, { maxHeight: "80", maxWidth: "72" }).children(
                  menu.radioGroup(h.div).children(
                    repositoryItems.map((item) =>
                      Menu.RadioItem(h, menu, { value: item.value })
                        .key(item.value || "all")
                        .children(
                          h.span
                            .class("flex min-w-0 items-center gap-3")
                            .children(
                              h.span
                                .attr("dir", item.dir)
                                .class("min-w-0 truncate")
                                .children(item.label),
                              item.hint.length > 0
                                ? h.span
                                    .attr("dir", "ltr")
                                    .class("ml-auto min-w-0 truncate text-xs text-muted-foreground")
                                    .children(item.hint)
                                : null,
                            ),
                        ),
                    ),
                  ),
                ),
              ),
          })
        : null;

    // apps/web's Git repository picker: which checkout the Git scopes read.
    const gitRepositoryName = reached.gitRepository?.name ?? threadFolderName;
    const gitRepositoryItems = [
      ...(reached.threadFolderIsRepo
        ? [{ value: THREAD_FOLDER, label: threadFolderName, dir: "auto" }]
        : []),
      ...reached.gitRepositories.map((repository) => ({
        value: repository.repositoryPath,
        label: repository.name,
        dir: "ltr",
      })),
    ].map((item) => ({
      ...item,
      checked: item.value === (reached.gitRepository?.repositoryPath ?? THREAD_FOLDER),
    }));
    const gitRepositoryMenu =
      gitSource !== null && reached.gitRepositories.length > 0
        ? Menu.Root(h, {
            key: "git-repository",
            props: {
              open: model.gitRepositoryMenuOpen,
              items: gitRepositoryItems,
              side: "bottom",
              align: "start",
            },
            onEmit: Menu.events(h, {
              onOpen: () => DiffPanelMessage.OpenedGitRepositoryMenu(),
              onClose: () => DiffPanelMessage.DismissedGitRepositoryMenu(),
              onPick: (value) => DiffPanelMessage.PickedGitRepository({ value }),
            }),
            view: (menu) =>
              h.div.class("contents").children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "xs",
                  flex: "shrink",
                  element: menu.trigger({ element: h.button }),
                })
                  .attr("aria-label", m(msg`Repository: ${{ name: gitRepositoryName }}`))
                  .class("min-w-14 max-w-48")
                  .children(
                    h.span
                      .attr("dir", reached.gitRepository ? "ltr" : "auto")
                      .class("truncate")
                      .children(gitRepositoryName),
                    lucideIcon(h, ChevronDown, "size-3.5 shrink-0 opacity-70"),
                  ),
                Menu.Popup(h, menu, { maxHeight: "80", maxWidth: "72" }).children(
                  menu
                    .radioGroup(h.div)
                    .children(
                      gitRepositoryItems.map((item) =>
                        Menu.RadioItem(h, menu, { value: item.value })
                          .key(item.value)
                          .children(
                            h.span
                              .attr("dir", item.dir)
                              .class("min-w-0 truncate")
                              .children(item.label),
                          ),
                      ),
                    ),
                ),
              ),
          })
        : null;

    const iconButton = (options: {
      readonly id: string;
      readonly label: string;
      readonly onPress: DiffPanelMessage;
      readonly icon: LucideIconNode;
    }) =>
      IconButton(h, tips, {
        id: options.id,
        label: options.label,
        onPress: options.onPress,
        children: lucideIcon(h, options.icon, "size-3.5"),
      });
    const toggle = (options: {
      readonly id: string;
      readonly label: string;
      readonly title?: string;
      readonly pressed: boolean;
      readonly onToggle: DiffPanelMessage;
      readonly icon: LucideIconNode;
    }) =>
      IconToggle(h, tips, {
        id: options.id,
        label: options.label,
        tooltip: options.title ?? options.label,
        pressed: options.pressed,
        onToggle: options.onToggle,
        children: lucideIcon(h, options.icon, "size-3.5"),
      });
    const layoutItem = (layout: DiffLayout, label: string, icon: LucideIconNode) =>
      Toggle(h, {
        pressed: model.diffLayout === layout,
        onPressedChange: () => DiffPanelMessage.PickedLayout({ layout }),
        variant: "segmented",
        size: "xs-wide",
      })
        .attr("aria-label", label)
        .children(lucideIcon(h, icon, "size-3.5"));

    // apps/web's DiffPanel header as the right panel draws it (inline mode).
    // One tooltip group for the toolbar, as apps/web's shared tooltip.
    const header = Tooltip.Provider(h, {
      key: "header-tips",
      props: {},
      view: () =>
        h.div
          .class(
            // apps/web: a header too narrow for both pickers wraps its actions to a second row.
            "@container/diff-header mb-3 flex min-h-7 shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-b-transparent bg-background px-2",
          )
          .children(
            h.div
              .class(
                "@container/diff-refs flex min-w-0 flex-1 items-center gap-3",
                hasRepositoryPicker ? (basePicker !== null ? "basis-64" : "basis-40") : undefined,
              )
              .children(scopeMenu, gitRepositoryMenu, repositoryMenu, basePicker),
            h.div.class("ms-auto flex shrink-0 items-center gap-1").children(
              visible.length > 0 || (gitSourceOf(model.scope) !== null && all.length > 0)
                ? h.span
                    .class(narrowHidden)
                    .attr("role", "group")
                    .attr(
                      "aria-label",
                      m(msg`${{ additions }} additions, ${{ deletions }} deletions`),
                    )
                    .class(
                      "mr-1 inline-flex items-center gap-1 align-middle text-[11px] tabular-nums",
                    )
                    .children(
                      h.span
                        .attr("aria-hidden", "true")
                        .class("font-mono text-diff-addition-foreground")
                        .children(`+${compactCount(additions, h.reads.i18n.locale)}`),
                      h.span
                        .attr("aria-hidden", "true")
                        .class("font-mono text-diff-deletion-foreground")
                        .children(`-${compactCount(deletions, h.reads.i18n.locale)}`),
                    )
                : null,
              // apps/web's RefreshIcon: the same glyph, spinning while the diff reads.
              gitSource !== null && (props.cwd.length > 0 || reached.gitRepositoryError !== null)
                ? IconButton(h, tips, {
                    id: "refresh",
                    label: refreshing ? m(msg("Refreshing diff")) : m(msg("Refresh diff")),
                    tooltip: refreshing ? m(msg("Refreshing diff…")) : m(msg("Refresh diff")),
                    onPress: DiffPanelMessage.PressedRefresh(),
                    children: lucideIcon(
                      h,
                      RefreshCw,
                      refreshing ? "size-3.5 motion-safe:animate-spin" : "size-3.5",
                    ),
                  })
                : null,
              visible.length > 0
                ? iconButton({
                    id: "collapse-all",
                    label: allCollapsed ? m(msg("Expand all files")) : m(msg("Collapse all files")),
                    onPress: DiffPanelMessage.ToggledCollapseAll(),
                    icon: allCollapsed ? ChevronsUpDown : ChevronsDownUp,
                  })
                : null,
              h.div
                .attr("role", "group")
                .attr("aria-label", m(msg("Diff layout")))
                .class(
                  "flex w-fit shrink-0 items-center gap-0.5 rounded-lg bg-input/40 p-0.5",
                  narrowHidden,
                )
                .children(
                  layoutItem("stacked", m(msg("Stacked diff view")), Rows3),
                  layoutItem("split", m(msg("Split diff view")), Columns2),
                ),
              toggle({
                id: "wrap",
                label: wrap
                  ? m(msg("Disable diff line wrapping"))
                  : m(msg("Enable diff line wrapping")),
                title: wrap ? m(msg("Disable line wrapping")) : m(msg("Enable line wrapping")),
                pressed: wrap,
                onToggle: DiffPanelMessage.ToggledWrap(),
                icon: TextWrap,
              }),
              toggle({
                id: "whitespace",
                label: ignoreWhitespace
                  ? m(msg("Show whitespace changes"))
                  : m(msg("Hide whitespace changes")),
                pressed: ignoreWhitespace,
                onToggle: DiffPanelMessage.ToggledWhitespace(),
                icon: Pilcrow,
              }),
              testCount > 0
                ? toggle({
                    id: "tests",
                    label: m(msg("Hide test files")),
                    title: model.preferences.hideTestFiles
                      ? m(
                          msg`${plural({ count: testCount }, { one: gtPart`Show ${{ count: testCount }} hidden test file`, other: gtPart`Show ${{ count: testCount }} hidden test files` })}`,
                        )
                      : m(msg("Hide test files")),
                    pressed: model.preferences.hideTestFiles,
                    onToggle: DiffPanelMessage.ToggledHideTests(),
                    icon: FlaskConicalOff,
                  })
                : null,
              visible.length > 0
                ? toggle({
                    id: "file-tree",
                    label: model.preferences.fileTreeOpen
                      ? m(msg("Hide file tree"))
                      : m(msg("Show file tree")),
                    pressed: model.preferences.fileTreeOpen,
                    onToggle: DiffPanelMessage.ToggledFileTree(),
                    icon: FolderTree,
                  })
                : null,
            ),
          ),
    });

    const fileSection = (file: { readonly id: string; readonly patch: PatchFile }) => {
      const path = file.patch.path;
      const patchRead = lazy ? patchReads.get(path) : undefined;
      const patchStatus = patchRead?.status;
      // A lazy diff's own patch text is cut off or absent, so every file reads its own patch.
      const diffStr = lazy ? (patchRead?.diffStr ?? "") : file.patch.diffStr;
      // A lazy file without its patch yet shows collapsed, as apps/web's pending placeholder.
      const pending = lazy && !hasPatch(patchStatus);
      const collapsed = pending || isCollapsed(model, file.id);
      const imagePath = imagePreviewPath(
        model,
        file.patch,
        diffStr,
        reached.gitRepository === null,
      );
      const imageUrl = Option.flatMap(
        Option.fromNullishOr(
          h.queries.images.find(({ args }) => args.relativePath === imagePath)?.result,
        ),
        AsyncResult.value,
      );
      const draft = model.commentDraft?.fileId === file.id ? model.commentDraft : null;
      const annotations = commentAnnotations(h.reads.reviewComments, reviewSection.id, path, draft);
      // A tracked repository's file is named from the thread's folder; on disk it belongs to the
      // repository's own folder, which may sit outside the thread's.
      const target = fileTargetOf(props, model, h.queries, diff, path);
      const contentsPath = target.path;
      const openable =
        file.patch.changeType !== "deleted" && (target.threadPath !== null || target.cwd !== null);
      return h.section.attr("aria-label", path).children(
        // Pierre's file header, as apps/web's multi-file diff view draws it: clicking the row
        // toggles the file, clicking the name opens it.
        h.div
          .attr("data-diffs-header", "")
          .attr("data-change-type", file.patch.changeType)
          .class(
            "group/header sticky top-0 z-10 flex h-8 cursor-pointer items-center justify-between gap-2 bg-background pr-3 pl-2 text-xs text-foreground",
          )
          .on("click", () => DiffPanelMessage.ToggledFile({ id: file.id }))
          .on(
            "contextmenu",
            ({ x, y }) =>
              openable && target.cwd !== null
                ? DiffPanelMessage.OpenedHeaderMenu({ path: contentsPath, cwd: target.cwd, x, y })
                : undefined,
            { preventDefault: true },
          )
          .children(
            h.div.class("flex min-w-0 items-center gap-2").children(
              Button(h, {
                variant: "ghost",
                size: "icon-micro",
                onPress: DiffPanelMessage.ToggledFile({ id: file.id }),
              })
                .attr(
                  "aria-label",
                  collapsed ? m(msg`Expand ${{ path }}`) : m(msg`Collapse ${{ path }}`),
                )
                .attr("aria-expanded", collapsed ? "false" : "true")
                .class("-ms-0.5 size-5 rounded-sm p-0")
                .children(lucideIcon(h, collapsed ? ChevronRight : ChevronDown, "size-3")),
              changeIcon(h, file.patch.changeType),
              h.button
                .attr("type", "button")
                .attr(
                  "title",
                  file.patch.previousPath ? `${file.patch.previousPath} → ${path}` : path,
                )
                .class("flex min-w-0 cursor-pointer items-center gap-2 text-left outline-none")
                .on("click", () =>
                  openable
                    ? DiffPanelMessage.PressedOpenFile({ path })
                    : DiffPanelMessage.ToggledFile({ id: file.id }),
                )
                // Pierre's title: a long path loses its start, keeping the file name readable. A
                // rename shows where the file came from, then an arrow to where it is.
                .children(
                  file.patch.previousPath
                    ? [
                        h.span
                          .class("min-w-0 flex-1 truncate text-muted-foreground [direction:rtl]")
                          .children(h.bdi.children(file.patch.previousPath)),
                        lucideIcon(h, ArrowRight, "size-3.5 shrink-0"),
                      ]
                    : null,
                  h.span
                    .class("min-w-0 flex-1 truncate [direction:rtl]")
                    .children(h.bdi.children(path)),
                ),
              h.span
                .class(
                  "inline-flex opacity-0 group-hover/header:opacity-100 focus-within:opacity-100",
                )
                .children(
                  IconButton(h, tips, {
                    id: `copy:${path}`,
                    label: model.copiedPath === path ? m(msg("Copied")) : m(msg("Copy file path")),
                    tooltip: model.copiedPath === path ? m(msg("Copied")) : m(msg("Copy path")),
                    onPress: DiffPanelMessage.PressedCopyPath({ path }),
                    size: "icon-micro",
                    children: lucideIcon(h, model.copiedPath === path ? Check : Copy, "size-3"),
                  }),
                ),
              // apps/web's DiffFileStatus: a failed read retries, a cut-off patch explains itself.
              patchStatus === "failed"
                ? IconButton(h, tips, {
                    id: `retry:${path}`,
                    label: m(msg("Retry loading diff")),
                    onPress: DiffPanelMessage.PressedRetryFilePatch({ path }),
                    variant: "ghost-muted",
                    size: "icon-micro",
                    children: lucideIcon(h, RotateCw, "size-3"),
                  })
                : patchStatus === "partial"
                  ? WithTooltip(h, tips, {
                      id: `partial:${path}`,
                      label: m(
                        msg("This file is too large to show in full. Counts include all changes."),
                      ),
                      trigger: (tooltip) =>
                        Button(h, {
                          variant: "ghost-muted",
                          size: "icon-micro",
                          element: tooltip.trigger(h.button),
                        })
                          .attr("aria-label", m(msg("Partial diff preview")))
                          // The innermost click handler wins, so pressing it leaves the file as is.
                          .on("click", () => undefined)
                          .children(lucideIcon(h, Info, "size-3")),
                    })
                  : null,
            ),
            // apps/web's DiffStatLabel in its aligned layout.
            h.span
              .attr("role", "group")
              .attr(
                "aria-label",
                m(
                  msg`${{ additions: file.patch.additions }} additions, ${{ deletions: file.patch.deletions }} deletions`,
                ),
              )
              .class(
                "inline-grid shrink-0 grid-cols-[4ch_4ch] gap-2 text-right align-middle tabular-nums",
              )
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class("font-mono text-diff-addition-foreground")
                  .children(`+${compactCount(file.patch.additions, h.reads.i18n.locale)}`),
                h.span
                  .attr("aria-hidden", "true")
                  .class("font-mono text-diff-deletion-foreground")
                  .children(`-${compactCount(file.patch.deletions, h.reads.i18n.locale)}`),
              ),
          ),
        collapsed
          ? null
          : h.div.children(
              imagePath !== null
                ? h.div.class("flex justify-center p-3").children(
                    Option.match(imageUrl, {
                      onNone: () => null,
                      onSome: (url) =>
                        h.img
                          .attr("src", url)
                          .attr("alt", imagePath)
                          .class("max-h-[60vh] max-w-full rounded-md object-contain"),
                    }),
                  )
                : null,
              // Keyed by file: a new layout, wrap, theme or patch reaches the mount as a change.
              imagePath !== null
                ? null
                : h.div
                    .key(file.id)
                    .class("t3-pierre-diff bg-background")
                    .children(
                      // Plain-text stand-in until the highlighted diff renders; capped to keep the DOM small.
                      h.pre.class("sr-only").children(diffStr.slice(0, 4000)),
                      DiffsContainer(h)
                        .class("block [&:not(:defined)>*]:hidden")
                        .onMount(
                          RenderCommentableReviewDiff({
                            fileName: path,
                            diffStr,
                            theme: props.theme,
                            diffStyle: model.diffLayout === "split" ? "split" : "unified",
                            wrap: wrap,
                            commentable: props.threadId.length > 0,
                            expand:
                              gitSource !== null && file.patch.reviewChangeType
                                ? {
                                    cwd: reached.gitCwd ?? props.cwd,
                                    source: gitSource,
                                    changeType: file.patch.reviewChangeType,
                                    baseRef: diff?.baseRef ?? null,
                                    headRef: diff?.headRef ?? null,
                                    oldPath: file.patch.previousPath ?? contentsPath,
                                    newPath: contentsPath,
                                  }
                                : null,
                            sectionId: reviewSection.id,
                            sectionTitle: reviewSection.title,
                            slots: annotations.map((annotation) => annotation.anchor),
                            drafting: draft?.comment.selection ?? null,
                            comments: [
                              ...h.reads.reviewComments.filter(
                                isFileDiffComment(reviewSection.id, path),
                              ),
                              ...(draft === null ? [] : [draft.comment]),
                            ],
                          }).pipe(
                            Mount.map((event: CommentableDiffEvent) =>
                              event._tag === "Began"
                                ? DiffPanelMessage.PressedCommentGutter({
                                    fileId: file.id,
                                    comment: event.comment,
                                  })
                                : DiffPanelMessage.RelocatedComments({ comments: event.comments }),
                            ),
                          ),
                        )
                        .children(
                          h.div
                            .key(DIFF_EMPTY_SLOT)
                            .attr("slot", DIFF_EMPTY_SLOT)
                            .class("block px-3 py-2 font-mono text-xs opacity-60")
                            .children(m(msg("No patch available for this file."))),
                          annotations.map((annotation) =>
                            commentAnnotationView(h, m, annotation, draft?.text ?? ""),
                          ),
                        ),
                    ),
            ),
      );
    };

    // apps/web's DiffFileLoadingBoundary: header skeletons that read the next files when near.
    const remaining =
      diff !== null && lazy ? settledPatchCount(model, diff, h.queries.patches) : null;
    const remainingCount = remaining ? remaining.paths.length - remaining.settled : 0;
    const loadingBoundary =
      remainingCount > 0
        ? h.div
            .key("loading-boundary")
            .attr("role", "status")
            .attr("aria-label", m(msg("Loading diff…")))
            .onMount(
              ObserveNear({}).pipe(
                Mount.map((near: boolean) => DiffPanelMessage.ChangedBoundaryNear({ near })),
              ),
            )
            .children(
              Array.from({ length: Math.min(remainingCount, 4) }, (_, index) =>
                h.div
                  .key(String(index))
                  .attr("aria-hidden", "true")
                  .class("border-b border-border/40")
                  .children(DiffFileHeaderSkeleton(h, "medium")),
              ),
            )
        : null;

    const collapsedFolders = panelViewOf(h.reads.diffView, panelViewKey(props)).collapsedFolders;
    const tree = buildTreeRows(visible, collapsedFolders);
    // apps/web's Pierre file tree: 24px rows, 18px a level, the file icon in the chevron's slot.
    const treeRow = (row: TreeRow) => {
      const indent = { paddingLeft: `${8 + row.depth * 18}px` };
      const rowClass =
        "flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
      if (row.kind === "folder") {
        const folded = collapsedFolders.has(row.path);
        return PlainButton(h, { onPress: DiffPanelMessage.ToggledFolder({ path: row.path }) })
          .attr("role", "treeitem")
          .attr("aria-expanded", folded ? "false" : "true")
          .attr("title", row.path)
          .class(rowClass, "text-foreground")
          .style(indent)
          .children(
            lucideIcon(
              h,
              folded ? ChevronRight : ChevronDown,
              "size-4 shrink-0 text-muted-foreground",
            ),
            // Pierre's compressed folder path, its segments spaced around the slashes.
            h.span.class("min-w-0 flex-1 truncate").children(row.label.split("/").join(" / ")),
            // apps/web marks every folder that holds a change.
            h.span
              .attr("aria-hidden", "true")
              .class("size-1.5 shrink-0 rounded-full bg-current text-info-foreground opacity-80"),
          );
      }
      const [badge, badgeColor] =
        STATUS_BADGE[row.file!.patch.changeType] ?? STATUS_BADGE.modified!;
      const selected = model.treeSelected === row.path;
      return PlainButton(h, {
        onPress: DiffPanelMessage.PressedTreeFile({ id: row.file!.id, path: row.path }),
      })
        .attr("role", "treeitem")
        .attr("aria-selected", selected ? "true" : "false")
        .attr("title", row.path)
        .class(
          rowClass,
          "text-foreground",
          selected ? `bg-sidebar-row-selected ${FORCED_COLORS_SELECTED}` : undefined,
        )
        .style(indent)
        .children(
          FileTypeIcon(h, row.path, 16),
          // Pierre truncates a long name in the middle, keeping its extension, in its status color.
          middleTruncatedName(h, row.label, badgeColor),
          h.span.class("shrink-0 text-xs font-medium", badgeColor).children(badge),
        );
    };
    const folderPaths = buildTreeRows(visible, new Set()).flatMap((row) =>
      row.kind === "folder" ? [row.path] : [],
    );
    const anyFolded = folderPaths.some((path) => collapsedFolders.has(path));
    const treeHeader = h.div
      .class(
        "mb-3 flex h-7 min-h-7 shrink-0 items-center gap-1 border-b border-b-transparent bg-background px-2 text-xs text-muted-foreground",
      )
      .children(
        h.span.class("px-1 font-medium text-foreground").children(m(msg("Files"))),
        h.span.class("ml-auto tabular-nums").children(String(visible.length)),
        folderPaths.length > 0
          ? IconButton(h, tips, {
              id: "toggle-folders",
              label: anyFolded ? m(msg("Expand all folders")) : m(msg("Collapse all folders")),
              onPress: DiffPanelMessage.ToggledAllFolders({ folded: !anyFolded }),
              size: "icon-xs",
              children: lucideIcon(h, anyFolded ? ChevronsUpDown : ChevronsDownUp, "size-3.5"),
            })
          : null,
      );
    // apps/web's FileExplorerPane: 40% of the row, at most 256px, until dragged; 160 to 560px,
    // leaving the diff 256px.
    const treeWidth = model.preferences.treeWidth;
    const fileTree = h.aside
      .attr("aria-label", m(msg("File explorer")))
      .class(
        "relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-border/60 bg-background",
      )
      .style({
        width:
          treeWidth === null
            ? `max(${TREE_MIN_WIDTH}px, min(${TREE_DEFAULT_WIDTH}px, 40%))`
            : `${treeWidth}px`,
      })
      .children(
        ResizeHandle(h, {
          edge: "left",
          label: m(msg("Resize Changes files")),
          value: treeWidth ?? TREE_DEFAULT_WIDTH,
          min: TREE_MIN_WIDTH,
          max: TREE_MAX_WIDTH,
          siblingMin: TREE_DEFAULT_WIDTH,
          onResize: (width) => DiffPanelMessage.ResizedFileTree({ width }),
        }),
        treeHeader,
        VirtualList.Root(h, {
          key: "tree",
          props: {
            itemSize: 24,
            measure: false,
            initialCount: 60,
            overscan: 10,
            keys: tree.map(treeRowKey),
          },
          view: (virtualList) =>
            VirtualList.Viewport(h, virtualList)
              .attr("role", "tree")
              .attr("aria-label", m(msg`${{ section: label }} files`))
              .class("flex-1 px-1 py-1")
              .children(
                VirtualList.List(h, virtualList)
                  .attr("role", "none")
                  .children(
                    virtualList.items.map((index) => {
                      const row = tree[index]!;
                      return VirtualList.Item(h, virtualList, {
                        index,
                        key: treeRowKey(row),
                      })
                        .attr("role", "none")
                        .children(treeRow(row));
                    }),
                  ),
              ),
        }),
      );

    const notice = (text: string) =>
      h.p
        .class(
          "shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground",
        )
        .children(text);
    const loadingLabel =
      model.scope === "unstaged"
        ? m(msg("Loading uncommitted changes..."))
        : model.scope.startsWith("turn:")
          ? m(msg("Loading checkpoint diff..."))
          : model.scope.startsWith("commit:")
            ? m(msg("Loading commit..."))
            : m(msg("Loading changes..."));
    const toolCall = toolCallOf(props, model.scope);
    const recordedContent = toolCall === null ? null : toolCallDiff(toolCall, props.cwd).content;
    const turnTruncated =
      gitSource === null && all.at(-1)?.patch.diffStr.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER);
    const truncated = diff !== null && (diff.truncated || turnTruncated === true);
    // apps/web's selection column: notices and the read's failure above whatever it can show.
    const content = h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background")
      .children(
        // Not over the loading skeleton, which already says the changes are on their way.
        diff?.incomplete === true && (error !== null || all.length > 0 || !loading)
          ? notice(
              diff.untrackedFailed
                ? m(
                    msg(
                      "Showing tracked changes. Untracked changes could not be loaded. Refresh to retry.",
                    ),
                  )
                : m(msg("Showing tracked changes. Checking untracked files...")),
            )
          : null,
        // A lazy diff reads every file's patch itself, so nothing is left out.
        truncated && !lazy
          ? notice(
              gitSource !== null && diff.fileStats && !diff.incomplete
                ? m(
                    msg(
                      "This preview exceeds the size limit. Changes shown are incomplete. Totals include all changes.",
                    ),
                  )
                : m(msg("This preview exceeds the size limit. Changes shown are incomplete.")),
            )
          : null,
        error !== null && (model.error !== null || all.length === 0)
          ? h.div.class("px-3").children(h.p.class("mb-2 text-2xs text-error/80").children(error))
          : null,
        all.length === 0 && recordedContent !== null
          ? h.div.class("min-h-0 flex-1 space-y-3 overflow-auto p-3 text-xs").children(
              h.p
                .class("text-muted-foreground")
                .children(m(msg("The provider recorded file content without a diff."))),
              [
                { label: m(msg("Recorded content before")), text: recordedContent.before },
                { label: m(msg("Recorded content after")), text: recordedContent.after },
              ].map(({ label: contentLabel, text }) =>
                h.div
                  .key(contentLabel)
                  .class("space-y-1")
                  .children(
                    h.p.class("text-muted-foreground").children(contentLabel),
                    h.pre
                      .class(
                        "overflow-auto font-mono text-2xs",
                        wrap ? "whitespace-pre-wrap wrap-break-word" : undefined,
                      )
                      .children(text === "" ? m(msg("Empty content.")) : text),
                  ),
              ),
            )
          : all.length === 0 && diff !== null && diff.raw.trim().length > 0
            ? // apps/web's raw patch: a diff that parses into no files is shown as its text.
              h.div.class("min-h-0 flex-1 overflow-auto p-2").children(
                h.div.class("space-y-2").children(
                  // A failed edit records the provider's message when it has no patch.
                  toolCall?.status === "failed"
                    ? null
                    : h.p
                        .class("text-2xs text-muted-foreground/75")
                        .children(m(msg("Unsupported diff format. Showing raw patch."))),
                  h.pre
                    .class(
                      "max-h-[72vh] overflow-auto rounded-md border border-border/70 bg-background/70 p-3 font-mono text-2xs leading-relaxed text-muted-foreground/90",
                      wrap ? "whitespace-pre-wrap wrap-break-word" : undefined,
                    )
                    .children(diff.raw),
                ),
              )
            : all.length === 0
              ? loading
                ? DiffPanelLoadingState(h, loadingLabel)
                : h.div
                    .class(
                      "flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground/70",
                    )
                    .children(
                      h.p.children(
                        diff !== null && !isToolCallScope(model.scope)
                          ? m(msg("No net changes in this selection."))
                          : m(msg("No patch available for this selection.")),
                      ),
                    )
              : visible.length === 0 && testCount > 0
                ? h.div
                    .class(
                      "flex h-full flex-wrap items-center justify-center gap-2 px-3 py-2 text-xs text-muted-foreground/70",
                    )
                    .children(
                      h.p.children(
                        m(
                          msg`${plural({ count: testCount }, { one: gtPart`${{ count: testCount }} test file hidden`, other: gtPart`${{ count: testCount }} test files hidden` })}`,
                        ),
                      ),
                      InlineButton(h, { onPress: DiffPanelMessage.ToggledHideTests() }).children(
                        m(msg("Show test files")),
                      ),
                    )
                : h.div
                    .class("flex min-h-0 flex-1 overflow-hidden")
                    .onMount(
                      // apps/web's useCodeViewScrollRestore: a list drawn again, as when its
                      // thread is shown again, goes back to the scope's place.
                      TrackDiffTop({
                        restore: jump?.top ?? anchors[model.scope] ?? null,
                        panelKey: panelViewKey(props),
                        scope: model.scope,
                      }).pipe(Mount.map((top) => DiffPanelMessage.ScrolledToTop({ top }))),
                    )
                    .children(
                      VirtualList.Root(h, {
                        key: "files",
                        props: {
                          keys: visible.map((file) => file.id),
                          itemSize: 32,
                          initialCount: 24,
                          overscan: 4,
                          dataset: model.scope,
                          ...(jump === null
                            ? {}
                            : {
                                scrollTo: {
                                  target: VirtualList.ScrollTarget.Key({ key: jump.key }),
                                  align: "start" as const,
                                  id: jump.id,
                                },
                              }),
                        },
                        view: (virtualList) =>
                          VirtualList.Viewport(h, virtualList)
                            .attr("data-diff-scroll", "")
                            .attr("aria-keyshortcuts", "Space Shift+Space")
                            .class("min-w-0 flex-1")
                            .children(
                              VirtualList.List(h, virtualList).children(
                                virtualList.items.map((index) => {
                                  const file = visible[index]!;
                                  return VirtualList.Item(h, virtualList, {
                                    index,
                                    key: file.id,
                                  }).children(fileSection(file));
                                }),
                              ),
                              loadingBoundary,
                            ),
                      }),
                      model.preferences.fileTreeOpen ? fileTree : null,
                    ),
      );

    const body =
      gitSource !== null && reached.gitRepositoryResolving
        ? DiffPanelLoadingState(h, loadingLabel)
        : gitSource !== null && reached.gitRepositoryError !== null
          ? h.div
              .class("flex flex-1 items-center justify-center px-5 text-center text-xs text-error")
              .children(reached.gitRepositoryError)
          : props.cwd.length === 0 ||
              (!reached.isGitRepo && !reached.hasRepositoryChanges && !isToolCallScope(model.scope))
            ? h.div
                .class(
                  "flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70",
                )
                .children(
                  m(
                    msg("Turn diffs are unavailable because this project is not a git repository."),
                  ),
                )
            : model.scope.startsWith("turn:") && turnEntries(props, model).length === 0
              ? h.div
                  .class(
                    "flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70",
                  )
                  .children(m(msg("No completed turns yet.")))
              : content;

    const headerMenu = model.headerMenu;
    const openWithEditors = model.editors.filter((id) => id !== "file-manager");
    const headerMenuItems = headerMenuItemsFor(model, h.reads.canCopyFiles, m);
    const openWithMenu = (parent: Menu.MenuParts) =>
      Menu.Root(h, {
        key: "open-with",
        props: {
          open: model.openWithOpen,
          items: openWithEditors.map((id) => ({ value: `editor:${id}`, label: editorLabel(id) })),
          parentItem: "open-with",
        },
        onEmit: Menu.events(h, {
          onOpen: () => DiffPanelMessage.OpenedOpenWithMenu(),
          onClose: () => DiffPanelMessage.DismissedOpenWithMenu(),
          onPick: (value) => DiffPanelMessage.PickedHeaderMenuItem({ value }),
        }),
        view: (submenu) =>
          h.div.class("contents").children(
            Menu.SubmenuTrigger(h, parent, submenu, {
              value: "open-with",
              onOpen: DiffPanelMessage.OpenedOpenWithMenu(),
            }).children(m(msg("Open with")), Menu.SubmenuChevron(h)),
            Menu.Popup(h, submenu)
              .attr("aria-label", m(msg("Open with")))
              .children(
                openWithEditors.map((id) =>
                  Menu.Item(h, submenu, { value: `editor:${id}` })
                    .key(id)
                    .children(editorLabel(id)),
                ),
              ),
          ),
      });
    const headerContextMenu =
      headerMenu === null || headerMenuItems.length === 0
        ? null
        : Menu.Root(h, {
            key: `header-menu:${headerMenu.path}`,
            props: {
              open: true,
              items: headerMenuItems,
              anchor: { x: headerMenu.x, y: headerMenu.y, width: 0, height: 0 },
              side: "bottom",
              align: "start",
            },
            onEmit: Menu.events(h, {
              onClose: () => DiffPanelMessage.DismissedHeaderMenu(),
              onPick: (value) =>
                value === "open-with"
                  ? undefined
                  : DiffPanelMessage.PickedHeaderMenuItem({ value }),
            }),
            view: (menu) =>
              Menu.Popup(h, menu, { width: "context" })
                .attr("aria-label", m(msg`${{ path: headerMenu.path }} actions`))
                .children(
                  headerMenuItems.map((item) =>
                    item.value === "open-with"
                      ? openWithMenu(menu)
                      : Menu.Item(h, menu, { value: item.value })
                          .key(item.value)
                          .children(
                            item.value === "open"
                              ? lucideIcon(h, Pencil, "size-4 opacity-80")
                              : item.value === "copy-file"
                                ? lucideIcon(h, Copy, "size-4 opacity-80")
                                : lucideIcon(h, FolderTree, "size-4 opacity-80"),
                            item.label,
                          ),
                  ),
                ),
          });

    return h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col bg-background @container")
      .children(header, body, headerContextMenu);
  },
});

/** The thread composer's draft key, which holds the comments; "" without a thread. */
const reviewKeyOf = (props: DiffPanelProps) =>
  props.threadId.length > 0 ? threadReviewCommentsKey(props.environmentId, props.threadId) : "";

// apps/web focuses a new draft's field. Pierre's gutter button takes focus as the press that
// opened the draft ends, so the field focuses itself on the next frame, after that press.
export const FocusCommentField = Mount.make("DiffCommentFocus", { args: {} }, (node: HTMLElement) =>
  Effect.gen(function* () {
    const view = node.ownerDocument.defaultView;
    if (view === null) return Component.noop;
    yield* Effect.acquireRelease(
      Effect.sync(() => view.requestAnimationFrame(() => node.focus({ preventScroll: true }))),
      (frame) => Effect.sync(() => view.cancelAnimationFrame(frame)),
    );
    return Component.noop;
  }),
);

type CommentEntry =
  | { readonly kind: "comment"; readonly comment: ReviewCommentContext }
  | { readonly kind: "draft"; readonly comment: ReviewCommentContext };

interface CommentAnnotation {
  readonly anchor: { readonly side: "additions" | "deletions"; readonly lineNumber: number };
  readonly entries: ReadonlyArray<CommentEntry>;
}

/** A queued comment on `path`'s diff in `scope`. */
const isFileDiffComment = (scope: string, path: string) => (comment: ReviewCommentContext) =>
  comment.sectionId === scope &&
  comment.filePath === path &&
  (comment.fenceLanguage ?? "diff") === "diff";

/** apps/web's appendAnnotationEntry: a file's comments in `scope`, grouped under their lines. */
const commentAnnotations = (
  comments: ReadonlyArray<ReviewCommentContext>,
  scope: string,
  path: string,
  draft: { readonly comment: ReviewCommentContext } | null,
): ReadonlyArray<CommentAnnotation> => {
  const entries: Array<CommentEntry> = [
    ...comments
      .filter(isFileDiffComment(scope, path))
      .map((comment) => ({ kind: "comment" as const, comment })),
    ...(draft === null ? [] : [{ kind: "draft" as const, comment: draft.comment }]),
  ];
  const groups = new Map<string, CommentAnnotation>();
  for (const entry of entries) {
    if (entry.comment.selection === undefined) continue;
    const anchor = reviewCommentAnchor(entry.comment.selection);
    const slot = diffAnnotationSlot(anchor);
    const group = groups.get(slot);
    groups.set(slot, { anchor, entries: [...(group?.entries ?? []), entry] });
  }
  return [...groups.values()];
};

/** apps/web's DiffCommentAnnotation group, projected into Pierre's slot under its line. */
const commentAnnotationView = (
  h: Html.H<DiffPanelMessage>,
  m: Messages,
  annotation: CommentAnnotation,
  draftText: string,
) => {
  const slot = diffAnnotationSlot(annotation.anchor);
  const hasDraft = annotation.entries.some((entry) => entry.kind === "draft");
  return h.div
    .key(slot)
    .attr("slot", slot)
    .class(hasDraft ? "block py-1" : "block divide-y divide-border/30 border-y border-border/30")
    .children(
      annotation.entries.map((entry) =>
        entry.kind === "draft"
          ? commentDraftView(h, m, entry.comment, draftText)
          : h.div
              .key(entry.comment.id)
              .attr(COMMENT_ANNOTATION_ATTRIBUTE, "")
              .class(
                "group/comment flex min-w-0 items-start gap-2.5 border-s-2 border-primary/55 bg-primary/[0.045] px-3 py-2.5 font-sans text-foreground selection:bg-primary selection:text-primary-foreground",
              )
              .children(
                lucideIcon(h, MessageCircle, "size-3.5 h-5 shrink-0 text-primary/70"),
                h.p
                  .attr("dir", markdownProseDirection(entry.comment.text))
                  .class("min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap text-sm leading-5")
                  .children(entry.comment.text),
                h.span
                  .class(
                    "-my-1 -mr-1 flex shrink-0 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 max-sm:opacity-100",
                  )
                  .children(
                    Button(h, {
                      variant: "ghost-muted",
                      size: "icon-xs",
                      onPress: DiffPanelMessage.PressedRemoveComment({ id: entry.comment.id }),
                    })
                      .attr("aria-label", m(msg("Delete comment")))
                      .children(lucideIcon(h, Trash2, "size-3")),
                  ),
              ),
      ),
    );
};

const commentDraftMessage = (press: Parameters<typeof commentEditorKey>[0]) => {
  const action = commentEditorKey(press);
  return action === "send"
    ? DiffPanelMessage.SubmittedComment()
    : action === "cancel"
      ? DiffPanelMessage.PressedCancelComment()
      : action === "held"
        ? DiffPanelMessage.HeldCommentKey()
        : undefined;
};

/** apps/web's DiffCommentAnnotation draft: ⌘/Ctrl+Enter comments, Escape cancels. */
const commentDraftView = (
  h: Html.H<DiffPanelMessage>,
  m: Messages,
  comment: ReviewCommentContext,
  text: string,
) =>
  h.div
    .key(comment.id)
    .attr(COMMENT_ANNOTATION_ATTRIBUTE, "")
    .class(
      "px-3 py-2 font-sans text-foreground caret-foreground selection:bg-primary selection:text-primary-foreground",
    )
    // Escape from its buttons too cancels the comment, rather than closing the panel's sheet.
    .on("keydown", (press) => (press.key === "Escape" ? commentDraftMessage(press) : undefined), {
      preventDefault: true,
    })
    .children(
      Textarea(h, { size: "sm" })
        .onMount(FocusCommentField({}))
        .attr(
          "aria-label",
          m(msg`Comment on lines ${{ rangeLabel: reviewCommentRangeText(comment.rangeLabel, m) }}`),
        )
        .attr("placeholder", m(msg("Add a comment…")))
        .attr("dir", markdownProseDirection(text))
        .attr("rows", "3")
        .value(text)
        .on("input", ({ value }) => DiffPanelMessage.UpdatedComment({ text: value }))
        .on("keydown", (press) => (press.composing ? undefined : commentDraftMessage(press)), {
          preventDefault: true,
        }),
      h.div.class("mt-1.5 flex flex-wrap items-center gap-1").children(
        h.span
          .class("mr-auto text-3xs text-muted-foreground/70")
          .children(m(msg`${{ shortcut: commentSendShortcut() }} to add to draft`)),
        Button(h, {
          variant: "ghost-muted",
          size: "xs",
          onPress: DiffPanelMessage.PressedCancelComment(),
        }).children(m(msg("Cancel"))),
        Button(h, {
          size: "xs",
          onPress: DiffPanelMessage.SubmittedComment(),
          disabled: text.trim().length === 0,
        }).children(m(msg({ context: "verb, submit button" })`Comment`)),
      ),
    );

/**
 * apps/web's collapseScopeKey: a Git scope's folds belong to its checkout, so the same file in
 * two repositories folds apart. The checkout carries no `:`, which separates scope from path.
 */
const foldScopeOf = (model: Pick<DiffPanelModel, "scope" | "gitRepositoryPath">) =>
  model.gitRepositoryPath === null || gitSourceOf(model.scope) === null
    ? model.scope
    : `${model.scope}@${encodeURIComponent(model.gitRepositoryPath)}`;

const fileIdOf = (model: Pick<DiffPanelModel, "scope" | "gitRepositoryPath">, path: string) =>
  `${foldScopeOf(model)}:${path}`;

function activeFiles(
  model: DiffPanelModel,
  diff: ShownDiff | null,
): ReadonlyArray<{ readonly id: string; readonly patch: PatchFile }> {
  return (diff?.files ?? []).map((patch) => ({ id: fileIdOf(model, patch.path), patch }));
}

export const DiffPanel = DiffPanelNoDeps.pipe(
  Component.provide([
    OpenFileInEditor.layer,
    OpenInPreferredEditor.layer,
    LiveVcsStatus.layer,
    SaveDiffLayout.layer,
    CopyPath.layer,
    CopyFile.layer,
  ]),
  Component.provide(
    Layer.mergeAll(
      RefreshDiff.layer,
      RetryFilePatch.layer,
      RetryRepositoryListing.layer,
      RefreshCommits.layer,
    ).pipe(Layer.provideMerge(DiffQueries.layer)),
  ),
);
