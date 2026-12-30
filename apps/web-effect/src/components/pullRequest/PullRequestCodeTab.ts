import { withheldDiffFile } from "@t3tools/client-runtime/withheld-diff-file";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FORCED_COLORS_SELECTED } from "../../ui/internal.ts";
import * as Html from "effect/ui/html/Html";
import { DEFAULT_CLIENT_SETTINGS, DiffLayout } from "@t3tools/contracts/settings";
import {
  PullRequestCommit,
  PullRequestDetail,
  PullRequestOmittedFileStat,
  PullRequestReviewCommentDraft,
  PullRequestReviewThread,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { orderDiffFilesForReview } from "@t3tools/client-runtime/diff-file-order";
import { orderByTime } from "@t3tools/client-runtime/time-order";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part as gtPart, select } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  FlaskConicalOff,
  FolderTree,
  Pilcrow,
  Plus,
  Rows3,
  Settings2,
  TextWrap,
  TriangleAlert,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  DiffRevealRange,
  type DiffThreadAnnotation,
  RenderAnnotatedReviewDiff,
  estimateHeight,
  RenderSlottedReviewDiff,
  DiffsContainer,
  diffAnnotationSlot,
  patchReviewComment,
  type PullRequestContentsSource,
  type ReviewDiffEvent,
  type SlottedReviewDiffEvent,
} from "../../lib/pierreDiff.ts";
import { storedJson } from "../../lib/storage.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Input,
  LucideIcon,
  Menu,
  NativeSelect,
  PlainButton,
  Spinner,
  Toast,
  Toggle,
  Tooltip,
  VirtualList,
} from "../../ui/index.ts";
import { FileTypeIcon } from "../panel/panelIcons.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { ResizeHandle } from "../panel/resize.ts";
import {
  buildTreeRows,
  CHANGE_STATUS,
  ChangeTypeIcon,
  treeRowKey,
  type TreeRow,
} from "./codeTree.ts";
import { changeRequestTerm, DiffStat, MUTED } from "./presentation.ts";
import {
  PendingReviewComment,
  PullRequestDetailPanelMessage,
  PullRequestDetailPanelModel,
} from "./pullRequestDetailSchema.ts";
import { CodeTop, CodeTopLine, sameCodeTop, TrackCodeTop } from "./codeViewTop.ts";
import { AddToChatButton, ThreadCard } from "./PullRequestConversation.ts";
import { visibleBody } from "./pullRequestRemark.ts";
import { revealedDiffLine, revealedDiffPath, revealedDiffRange } from "./pullRequestReveal.ts";
import { ReviewThreadId } from "./pullRequestWrites.ts";
import {
  findReviewPosition,
  hideWhitespaceChanges,
  PullRequestCompletionScope,
  PullRequestFile,
  pullRequestRefKey,
  PullRequestRefArgs,
  splitPullRequestPatch,
  toPullRequestRef,
} from "./pullRequestRef.ts";
import { PullRequestMarkdownTextarea } from "./PullRequestMarkdownTextarea.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

export const PullRequestCodeTabProps = Schema.Struct({
  reference: PullRequestRefArgs,
  theme: Schema.Literals(["dark", "light"]),
  /**
   * The panel's conversation state, so the conversations under the lines reply, resolve and load
   * more as the Summary tab's do; what they send goes back to the panel.
   */
  conversation: Schema.optional(
    Schema.Struct({
      detail: PullRequestDetail,
      replyThreadId: PullRequestDetailPanelModel.fields.replyThreadId,
      replyDraft: Schema.String,
      pending: Schema.NullOr(Schema.String),
      replies: PullRequestDetailPanelModel.fields.replies,
      editingCommentId: PullRequestDetailPanelModel.fields.editingCommentId,
      editingCommentBody: Schema.String,
      reactionPickerFor: PullRequestDetailPanelModel.fields.reactionPickerFor,
      /** A composer sits beside the panel, which Add to chat writes into. */
      besideComposer: Schema.optional(Schema.Boolean),
    }),
  ),
  /** The host, for its word ("merge request" on GitLab). */
  provider: Schema.optional(SourceControlProviderKind),
  headSha: Schema.NullOr(Schema.String),
  commits: Schema.Array(PullRequestCommit),
  /** The commit the tab opens on, as the Timeline's commit rows pick it; null is all commits. */
  initialCommit: Schema.optional(Schema.NullOr(Schema.String)),
  /** apps/web's revealUrl: a link to a changed file, shown once its diff page loads. */
  revealUrl: Schema.optional(Schema.String),
  /** A changed file asked for by its path, as a remark's location opens it. */
  revealPath: Schema.optional(Schema.String),
  /** The line `revealPath` is opened at, as a review thread's location names it. */
  revealLine: Schema.optional(CodeTopLine),
  /** The host's file count for the whole pull request, when it reports one. */
  changedFiles: Schema.optional(Schema.Number),
  reviewThreads: Schema.Array(PullRequestReviewThread),
  pendingComments: Schema.Array(PendingReviewComment),
  canInlineComment: Schema.Boolean,
  canRangeComment: Schema.Boolean,
  /** What `@`, `#` and `!` complete in its comment boxes; null completes nothing. */
  completionScope: Schema.optional(Schema.NullOr(PullRequestCompletionScope)),
  canMarkViewed: Schema.Boolean,
  /** The viewer may resolve review conversations here. */
  canResolve: Schema.optional(Schema.Boolean),
  /** Threads that are being resolved or unresolved, by id. */
  resolvingThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  /** apps/web's refresh tokens: each new one reads the diff again, and the withheld files loaded. */
  refreshToken: Schema.optional(Schema.Number),
});
export type PullRequestCodeTabProps = typeof PullRequestCodeTabProps.Type;

const Side = Schema.Literals(["left", "right"]);

const LineDraft = Schema.Struct({
  path: Schema.String,
  side: Side,
  start: Schema.Number,
  end: Schema.Number,
  /** The line typed in the keyboard form; the gutter fills start and end directly. */
  lineText: Schema.String,
  body: Schema.String,
});
type LineDraft = typeof LineDraft.Type;

const DiffSettings = Schema.Struct({
  layout: DiffLayout,
  wordWrap: Schema.Boolean,
  ignoreWhitespace: Schema.Boolean,
  filesCollapsed: Schema.Boolean,
});
type DiffSettings = typeof DiffSettings.Type;

const Fold = Schema.Literals(["folded", "expanded"]);
export function newestCommitsFirst({
  commits,
  provider,
}: {
  readonly commits: ReadonlyArray<PullRequestCommit>;
  readonly provider?: SourceControlProviderKind | undefined;
}) {
  // GitHub lists a PR's commits oldest first in topological order; committer dates can disagree.
  if (provider === "github") return commits.toReversed();
  return orderByTime(commits, (commit) => commit.committedDate, true);
}

const OpenMenu = Schema.NullOr(Schema.Literals(["commits", "options"]));

export const PullRequestCodeTabModel = Schema.Struct({
  /** The commit the diff shows; null is the whole change. */
  commit: Schema.NullOr(Schema.String),
  visibleCommitCount: Schema.Number,
  menu: OpenMenu,
  loading: Schema.Boolean,
  loadingMore: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  files: Schema.Array(PullRequestFile),
  truncated: Schema.Boolean,
  nextCursor: Schema.NullOr(Schema.String),
  /** Files the diff withheld as too large, which show a notice until loaded one at a time. */
  withheldPaths: Schema.optional(Schema.Array(Schema.String)),
  /** The server reads a withheld file on its own (`path`); older ones cannot. */
  withheldReadable: Schema.optional(Schema.Boolean),
  /** A withheld file's own read, while it loads or when it failed or had no text diff. */
  withheldStatus: Schema.optional(
    Schema.Record(Schema.String, Schema.Literals(["loading", "error", "empty"])),
  ),
  settings: DiffSettings,
  wrapOverride: Schema.NullOr(Schema.Boolean),
  /** Seeded from the setting once, as apps/web: the toolbar's choice holds for this tab. */
  ignoreWhitespace: Schema.NullOr(Schema.Boolean),
  /** The expand/collapse-all choice; files without their own choice follow it, else the setting. */
  foldAll: Schema.NullOr(Fold),
  folds: Schema.Record(Schema.String, Fold),
  hideTestFiles: Schema.Boolean,
  /** apps/web's "Conversations not on the current diff", closed until opened. */
  orphansOpen: Schema.Boolean,
  fileTreeOpen: Schema.Boolean,
  fileTreeWidth: Schema.NullOr(Schema.Number),
  foldedFolders: Schema.Array(Schema.String),
  viewed: Schema.Array(Schema.String),
  activePath: Schema.NullOr(Schema.String),
  /** Counts file picks, so picking the same file again scrolls back to it. */
  scrollRequest: Schema.Number,
  /** Where a remounted tab scrolls back to, until it gets there or the user scrolls. */
  restoreTop: Schema.NullOr(CodeTop),
  /** The restored file, which loads later diff pages until it is in the list. */
  seekPath: Schema.NullOr(Schema.String),
  draft: Schema.NullOr(LineDraft),
  posting: Schema.Boolean,
  commentError: Schema.NullOr(Schema.String),
  /** The refresh token the diff was last read for. */
  appliedRefresh: Schema.optional(Schema.Number),
  /** A linked file not shown yet; diff pages load until it is in or none are left. */
  revealPending: Schema.optional(Schema.Boolean),
  /**
   * apps/web's selectedLines for a link to a line range: its file's diff selects the range and
   * opens it; `placed` once it is drawn and scrolled to.
   */
  linkedRange: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ path: Schema.String, range: DiffRevealRange, placed: Schema.Boolean }),
    ),
  ),
});
export type PullRequestCodeTabModel = typeof PullRequestCodeTabModel.Type;

export const PullRequestCodeTabMessage = UiSchema.TaggedEnum({
  ForwardedToPanel: { message: PullRequestDetailPanelMessage },
  /** `path`'s diff selected and drew the linked range. */
  RevealedLinkedRange: { path: Schema.String },
  SucceededLoadDiff: {
    commit: Schema.NullOr(Schema.String),
    patch: Schema.String,
    truncated: Schema.Boolean,
    nextCursor: Schema.NullOr(Schema.String),
    append: Schema.Boolean,
    omitted: Schema.optional(Schema.Array(PullRequestOmittedFileStat)),
    withheldReadable: Schema.optional(Schema.Boolean),
  },
  PressedLoadWithheld: { path: Schema.String },
  SucceededLoadWithheld: {
    commit: Schema.NullOr(Schema.String),
    path: Schema.String,
    patch: Schema.String,
  },
  FailedLoadWithheld: { commit: Schema.NullOr(Schema.String), path: Schema.String },
  ReceivedRefresh: { token: Schema.Number },
  FailedLoadDiff: { commit: Schema.NullOr(Schema.String), message: Schema.String },
  SucceededLoadViewed: { paths: Schema.Array(Schema.String) },
  ChangedDiffSettings: { settings: DiffSettings },
  RequestedMenu: { menu: OpenMenu },
  PickedCommit: { value: Schema.String },
  PressedShowMoreCommits: {},
  PickedDiffOption: { value: Schema.String, checked: Schema.Boolean },
  PressedLoadMore: {},
  PressedRetry: {},
  PickedLayout: { layout: DiffLayout },
  ToggledWrap: {},
  ToggledWhitespace: {},
  ToggledAllFiles: {},
  ToggledHideTests: {},
  ToggledOrphans: {},
  ToggledFileTree: {},
  ResizedFileTree: { width: Schema.Number },
  ToggledFolder: { path: Schema.String },
  ToggledAllFolders: { folded: Schema.Boolean },
  ScrolledFiles: { top: CodeTop },
  SelectedFile: { path: Schema.String },
  ToggledFile: { path: Schema.String },
  ToggledViewed: { path: Schema.String },
  PressedResolveThread: { threadId: Schema.String, resolved: Schema.Boolean },
  PressedFixThread: { threadId: Schema.String },
  SucceededMarkViewed: {},
  FailedMarkViewed: { path: Schema.String, message: Schema.String },
  PressedGutter: {
    path: Schema.String,
    side: Side,
    start: Schema.Number,
    end: Schema.Number,
    /** A finished line selection, which says why lines outside the diff take no comment. */
    selected: Schema.optionalKey(Schema.Boolean),
  },
  PressedCommentOnLine: { path: Schema.String },
  SelectedDraftSide: { side: Side },
  UpdatedDraftLine: { value: Schema.String },
  UpdatedDraftBody: { value: Schema.String },
  PressedCancelDraft: {},
  PressedAddToReview: {},
  PressedAddToAgent: {},
  SucceededBuildLineComment: {
    comment: Schema.NullOr(ReviewCommentContext),
    request: Schema.String,
  },
  PressedCommentNow: {},
  SucceededPostLineComment: {},
  FailedPostLineComment: { message: Schema.String },
});
export type PullRequestCodeTabMessage = typeof PullRequestCodeTabMessage.Type;

export const PullRequestCodeTabEvents = UiSchema.TaggedEnum({
  /** A conversation card's own message, for the panel that holds its state. */
  ForwardedToPanel: { message: PullRequestDetailPanelMessage },
  PostedLineComment: {},
  AddedPendingComment: { comment: PendingReviewComment },
  RequestedResolveThread: { threadId: Schema.String, resolved: Schema.Boolean },
  RequestedFixThread: { threadId: Schema.String },
  /** apps/web's onAddToAgentSelection: the reader's request about the lines they selected. */
  RequestedAskAboutLines: { comment: ReviewCommentContext, request: Schema.String },
  /** The linked file is shown, or no diff page has it. */
  SettledReveal: {},
});
export type PullRequestCodeTabEvents = typeof PullRequestCodeTabEvents.Type;

// apps/web's keys, so the choice is shared with the other diff views as there.
const fileTreeOpenStore = storedJson("t3code.pullRequestFileTreeOpen", Schema.Boolean);
const fileTreeWidthStore = storedJson("t3code:diff-file-tree-width", Schema.NullOr(Schema.Number));
const hideTestFilesStore = storedJson("t3code.diffHideTestFiles", Schema.Boolean);

const COMMIT_PAGE_SIZE = 10;
const ALL_COMMITS = "all";
const FILE_TREE_DEFAULT_WIDTH = 320;
const FILE_TREE_MIN_WIDTH = 192;

const DEFAULT_SETTINGS: DiffSettings = {
  layout: DEFAULT_CLIENT_SETTINGS.diffLayout,
  wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
  ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  filesCollapsed: DEFAULT_CLIENT_SETTINGS.diffFilesCollapsed,
};

export class LoadPullRequestDiff extends Command.Service<LoadPullRequestDiff>()(
  "pullRequests/LoadPullRequestDiff",
  {
    args: {
      reference: PullRequestRefArgs,
      commit: Schema.NullOr(Schema.String),
      cursor: Schema.NullOr(Schema.String),
    },
    success: PullRequestCodeTabMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, commit, cursor }) =>
        api
          .pullRequestDiff({
            ...toPullRequestRef(reference),
            ...(commit === null ? {} : { commit }),
            ...(cursor === null ? {} : { cursor }),
          })
          .pipe(
            Effect.match({
              onSuccess: (result) =>
                PullRequestCodeTabMessage.SucceededLoadDiff({
                  commit,
                  patch: result.patch,
                  truncated: result.truncated,
                  nextCursor: result.nextCursor,
                  append: cursor !== null,
                  omitted: result.omittedFileStats ?? [],
                  withheldReadable: result.withheldFilesReadable === true,
                }),
              onFailure: (error) =>
                PullRequestCodeTabMessage.FailedLoadDiff({
                  commit,
                  message: SourceControlApi.describeSourceControlError(error),
                }),
            }),
          );
    }),
  );
}

/** apps/web's withheld file read: one file the paged diff left out as too large, on its own. */
export class LoadWithheldFile extends Command.Service<LoadWithheldFile>()(
  "pullRequests/LoadWithheldFile",
  {
    args: {
      reference: PullRequestRefArgs,
      commit: Schema.NullOr(Schema.String),
      path: Schema.String,
    },
    success: PullRequestCodeTabMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, commit, path }) =>
        api
          .pullRequestDiff({
            ...toPullRequestRef(reference),
            ...(commit === null ? {} : { commit }),
            path,
          })
          .pipe(
            Effect.match({
              onSuccess: (result) =>
                PullRequestCodeTabMessage.SucceededLoadWithheld({
                  commit,
                  path,
                  patch: result.patch,
                }),
              onFailure: () => PullRequestCodeTabMessage.FailedLoadWithheld({ commit, path }),
            }),
          );
    }),
  );
}

/** A file whose patch has no hunk: its diff was withheld, or it has no text change. */
const hasHunks = (file: PullRequestFile) => /^@@ /m.test(file.patch);

const DIFF_CHANGE_TYPE = {
  added: "new",
  deleted: "deleted",
  modified: "change",
  renamed: "rename-changed",
} as const;

/**
 * The loaded side of a withheld file for one entry of the list: a file turned into a symlink, or
 * back, is a deletion and a creation at one path, each its own entry.
 */
const withheldSide = (loaded: ReadonlyArray<PullRequestFile>, file: PullRequestFile) =>
  withheldDiffFile(
    loaded,
    DIFF_CHANGE_TYPE[file.changeType],
    (entry) => DIFF_CHANGE_TYPE[entry.changeType],
  );

/**
 * apps/web's withheld files: each one the page names gets a row, from the patch's own header
 * when it has one, else from its stats.
 */
function withWithheldFiles(
  files: ReadonlyArray<PullRequestFile>,
  omitted: ReadonlyArray<PullRequestOmittedFileStat>,
): ReadonlyArray<PullRequestFile> {
  const present = new Set(files.map((file) => file.path));
  const stats = new Map(omitted.map((stat) => [stat.path, stat]));
  return [
    // A withheld file's header carries no lines to count, so its stats come from the page.
    ...files.map((file) => {
      const stat = stats.get(file.path);
      return stat === undefined || hasHunks(file)
        ? file
        : { ...file, additions: stat.additions, deletions: stat.deletions };
    }),
    ...omitted.flatMap((stat) =>
      present.has(stat.path)
        ? []
        : [
            {
              path: stat.path,
              previousPath: null,
              changeType: "modified" as const,
              patch: "",
              additions: stat.additions,
              deletions: stat.deletions,
            },
          ],
    ),
  ];
}

class LoadFilesViewed extends Command.Service<LoadFilesViewed>()("pullRequests/LoadFilesViewed", {
  args: { reference: PullRequestRefArgs },
  success: PullRequestCodeTabMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) =>
        api.pullRequestFilesViewed(toPullRequestRef(reference)).pipe(
          Effect.map((result) =>
            PullRequestCodeTabMessage.SucceededLoadViewed({
              paths: result.files
                .filter((file) => file.state === "viewed")
                .map((file) => file.path),
            }),
          ),
          Effect.orElseSucceed(() => PullRequestCodeTabMessage.SucceededLoadViewed({ paths: [] })),
        );
    }),
  );
}

class SetFileViewed extends Command.Service<SetFileViewed>()("pullRequests/SetFileViewed", {
  args: { reference: PullRequestRefArgs, path: Schema.String, viewed: Schema.Boolean },
  success: PullRequestCodeTabMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, path, viewed }) =>
        api
          .setPullRequestFilesViewed({ ...toPullRequestRef(reference), files: [{ path, viewed }] })
          .pipe(
            Effect.match({
              onSuccess: () => PullRequestCodeTabMessage.SucceededMarkViewed(),
              onFailure: (error) =>
                PullRequestCodeTabMessage.FailedMarkViewed({
                  path,
                  message: SourceControlApi.describeSourceControlError(error),
                }),
            }),
          );
    }),
  );
}

/** apps/web finishSelection's comment: the selected lines as an excerpt for the agent. */
export class BuildCodeLineComment extends Command.Service<BuildCodeLineComment>()(
  "pullRequests/BuildCodeLineComment",
  {
    args: {
      number: Schema.Number,
      path: Schema.String,
      patch: Schema.String,
      side: Side,
      start: Schema.Number,
      end: Schema.Number,
      request: Schema.String,
    },
    success: PullRequestCodeTabMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ number, path, patch, side, start, end, request }) => {
      const lineSide = side === "left" ? "deletions" : "additions";
      return patchReviewComment({
        id: `pull-request-selection:${path}:${lineSide}:${start}:${lineSide}:${end}`,
        sectionId: `pull-request:${number}`,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- context title sent to the agent
        sectionTitle: `PR #${number} review`,
        filePath: path,
        patch,
        range: { start, side: lineSide, end, endSide: lineSide },
        text: request,
      }).pipe(
        Effect.map((comment) =>
          PullRequestCodeTabMessage.SucceededBuildLineComment({ comment, request }),
        ),
      );
    }),
  );
}

class PostLineComment extends Command.Service<PostLineComment>()("pullRequests/PostLineComment", {
  args: {
    reference: PullRequestRefArgs,
    headSha: Schema.NullOr(Schema.String),
    comment: PullRequestReviewCommentDraft,
  },
  success: PullRequestCodeTabMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, headSha, comment }) =>
        api
          .submitPullRequestReview({
            ...toPullRequestRef(reference),
            ...(headSha === null ? {} : { expectedHeadSha: headSha }),
            verdict: "comment",
            body: "",
            comments: [comment],
          })
          .pipe(
            Effect.match({
              onSuccess: () => PullRequestCodeTabMessage.SucceededPostLineComment(),
              onFailure: (error) =>
                PullRequestCodeTabMessage.FailedPostLineComment({
                  message: SourceControlApi.describeSourceControlError(error),
                }),
            }),
          );
    }),
  );
}

/** apps/web writes the stacked/split choice to the client settings, so every diff follows it. */
class SaveDiffLayout extends Command.Service<SaveDiffLayout>()("pullRequests/SaveDiffLayout", {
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

/** Turns a draft into the host's review comment, or says why its lines are not in the diff. */
export function toReviewComment(
  file: Pick<PullRequestFile, "path" | "previousPath" | "patch">,
  draft: Pick<LineDraft, "side" | "start" | "end" | "lineText" | "body">,
  canRange: boolean,
  m: Messages,
): { readonly comment: PullRequestReviewCommentDraft; readonly label: string } | string {
  const end = draft.lineText.length > 0 ? Number.parseInt(draft.lineText, 10) : draft.end;
  if (!Number.isFinite(end) || end < 1) return m(msg("Enter the line to comment on."));
  const start = draft.lineText.length > 0 ? end : Math.min(draft.start, end);
  const position = findReviewPosition(file.patch, draft.side, end);
  if (position === null)
    return m(msg("That line is not part of this diff. Pick a changed or nearby line."));
  const startPosition =
    canRange && start < end ? findReviewPosition(file.patch, draft.side, start) : null;
  const name = file.path.split("/").at(-1) ?? file.path;
  const lines = start < end && startPosition ? `${start}-${end}` : String(end);
  return {
    label:
      draft.side === "left"
        ? m(msg`${{ file: name }}, old line ${{ line: lines }}`)
        : m(msg`${{ file: name }}, line ${{ line: lines }}`),
    comment: {
      path: file.path,
      ...(file.previousPath ? { oldPath: file.previousPath } : {}),
      position,
      ...(startPosition ? { startPosition } : {}),
      body: draft.body,
    },
  };
}

type View = Pick<
  PullRequestCodeTabModel,
  "foldAll" | "folds" | "settings" | "hideTestFiles" | "files"
>;

const isFolded = (model: View, path: string) =>
  (model.folds[path] ??
    model.foldAll ??
    (model.settings.filesCollapsed ? "folded" : "expanded")) === "folded";

const CodePlace = Schema.Struct({
  foldAll: Schema.NullOr(Fold),
  folds: Schema.Record(Schema.String, Fold),
  foldedFolders: Schema.Array(Schema.String),
  top: Schema.NullOr(CodeTop),
});
type CodePlace = typeof CodePlace.Type;

// For the page's life only, as apps/web's: switching threads unmounts the panel, and the Code tab
// comes back with its folds, folders and scroll as they were left.
const codePlaces = new Map<string, CodePlace>();

/** The place the tab last saved under `key`, for tests that drive a real page. */
export const savedCodePlace = (key: string) => codePlaces.get(key);

export const codePlaceKey = (reference: PullRequestRefArgs, commit: string | null) =>
  JSON.stringify([pullRequestRefKey(reference), commit]);

const savedPlace = (reference: PullRequestRefArgs, commit: string | null) => {
  const place = codePlaces.get(codePlaceKey(reference, commit));
  return {
    foldAll: place?.foldAll ?? null,
    folds: place?.folds ?? {},
    foldedFolders: place?.foldedFolders ?? [],
    restoreTop: place?.top ?? null,
    seekPath: place?.top?.path ?? null,
  };
};

export const RememberCodePlace = Command.make(
  "RememberPullRequestCodePlace",
  { args: { key: Schema.String, place: CodePlace } },
  ({ key, place }) =>
    Effect.sync(() => {
      codePlaces.set(key, place);
      return Component.noop;
    }),
);

/** Saves the tab's place once `next` applies; the top is kept until a scroll reports one. */
const rememberPlace = (
  props: { readonly reference: PullRequestRefArgs },
  model: PullRequestCodeTabModel,
  next: Partial<Omit<CodePlace, "top">> & { readonly top?: CodeTop | null },
) => {
  const key = codePlaceKey(props.reference, model.commit);
  return RememberCodePlace.make({
    key,
    place: {
      foldAll: next.foldAll === undefined ? model.foldAll : next.foldAll,
      folds: next.folds ?? model.folds,
      foldedFolders: next.foldedFolders ?? model.foldedFolders,
      top: next.top === undefined ? (codePlaces.get(key)?.top ?? null) : next.top,
    },
  });
};

/** apps/web's isLineInFileDiff, read from the patch's hunk headers. */
export function lineInPatch(patch: string, side: "left" | "right", line: number): boolean {
  for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)) {
    const start = Number(side === "left" ? match[1] : match[3]);
    const count = Number((side === "left" ? match[2] : match[4]) ?? "1");
    if (line >= start && line < start + count) return true;
  }
  return false;
}

const shownFiles = (model: View) =>
  model.hideTestFiles ? model.files.filter((file) => !isTestChangedFile(file.path)) : model.files;

/** apps/web's review order, by path: sources, then tests, then generated files, tree-shaped. */
const reviewOrder = (files: ReadonlyArray<PullRequestFile>) =>
  orderDiffFilesForReview(files, (file) => file.path);

const loadDiff = (
  props: PullRequestCodeTabProps,
  commit: string | null,
  cursor: string | null = null,
) => LoadPullRequestDiff.make({ reference: props.reference, commit, cursor });

const icon = <M>(h: Html.H<M>, node: Parameters<typeof LucideIcon>[1]) =>
  LucideIcon(h, node).attr("class", "pointer-events-none size-3.5");

export const PullRequestCodeTab = Html.component({
  name: "PullRequestCodeTab",
  props: PullRequestCodeTabProps,
  model: PullRequestCodeTabModel,
  message: PullRequestCodeTabMessage,
  events: PullRequestCodeTabEvents,
  reads: { now: AppClock, i18n: I18n },
})
  .make({
    init: ($) => {
      const commit = $.props.initialCommit ?? null;
      const step = $.set({
        commit,
        visibleCommitCount: COMMIT_PAGE_SIZE,
        menu: null,
        loading: true,
        loadingMore: false,
        error: null,
        files: [],
        truncated: false,
        nextCursor: null,
        settings: DEFAULT_SETTINGS,
        wrapOverride: null,
        ignoreWhitespace: null,
        ...savedPlace($.props.reference, commit),
        hideTestFiles: hideTestFilesStore.readOr(false),
        orphansOpen: false,
        fileTreeOpen: fileTreeOpenStore.readOr(false),
        fileTreeWidth: fileTreeWidthStore.readOr(null),
        viewed: [],
        activePath: null,
        scrollRequest: 0,
        draft: null,
        posting: false,
        commentError: null,
        appliedRefresh: $.props.refreshToken ?? 0,
        revealPending: $.props.revealUrl !== undefined || $.props.revealPath !== undefined,
      }).run(loadDiff($.props, commit));
      return $.props.canMarkViewed
        ? step.run(LoadFilesViewed.make({ reference: $.props.reference }))
        : step;
    },
    update: {
      SucceededLoadDiff: (
        $,
        { commit, patch, truncated, nextCursor, append, omitted = [], withheldReadable },
      ) => {
        if (commit !== $.model.commit) return $;
        const withheld = omitted.map((stat) => stat.path);
        // apps/web refreshes a withheld file the reader loaded: it keeps showing until it is read again.
        const loaded = new Map<string, Array<PullRequestFile>>();
        if (!append) {
          for (const file of $.model.files) {
            if (!withheld.includes(file.path) || !hasHunks(file)) continue;
            loaded.set(file.path, [...(loaded.get(file.path) ?? []), file]);
          }
        }
        const parsed = withWithheldFiles(splitPullRequestPatch(patch), omitted).map(
          (file) => withheldSide(loaded.get(file.path) ?? [], file) ?? file,
        );
        const files = reviewOrder(append ? [...$.model.files, ...parsed] : parsed);
        const { seekPath } = $.model;
        // apps/web loads pages until the restored file is in, even once the user has scrolled.
        const seeking =
          seekPath !== null && nextCursor !== null && !files.some((file) => file.path === seekPath);
        const step = $.evolve({
          loading: false,
          loadingMore: seeking,
          error: null,
          files,
          truncated,
          nextCursor,
          withheldPaths: append ? [...($.model.withheldPaths ?? []), ...withheld] : withheld,
          // The first page says whether the server reads withheld files one at a time.
          withheldReadable: append
            ? ($.model.withheldReadable ?? false)
            : (withheldReadable ?? false),
          ...(append
            ? {}
            : {
                withheldStatus: Object.fromEntries(
                  [...loaded.keys()].map((path) => [path, "loading" as const]),
                ),
              }),
          seekPath: seeking ? seekPath : null,
          // Gone from every page: the tab stays at the top, as apps/web clamps.
          restoreTop: (restoreTop) =>
            restoreTop !== null && !seeking && !files.some((file) => file.path === restoreTop.path)
              ? null
              : restoreTop,
        });
        const reloads = [...loaded.keys()].map((path) =>
          LoadWithheldFile.make({ reference: $.props.reference, commit, path }),
        );
        if ($.model.revealPending === true && !seeking) {
          const { revealPath } = $.props;
          const path =
            revealPath === undefined
              ? revealedDiffPath(
                  $.props.revealUrl,
                  files.map((file) => file.path),
                )
              : files.some((file) => file.path === revealPath)
                ? revealPath
                : null;
          if (path === null && nextCursor !== null) {
            return step
              .evolve({ loadingMore: true })
              .run(loadDiff($.props, commit, nextCursor), ...reloads);
          }
          const settled = step
            .evolve({ revealPending: false })
            .emit(PullRequestCodeTabEvents.SettledReveal())
            .run(...reloads);
          if (path === null) return settled;
          const patch = files.find((file) => file.path === path)?.patch ?? "";
          const line =
            revealPath === undefined
              ? revealedDiffLine($.props.revealUrl, patch)
              : ($.props.revealLine ?? null);
          const range =
            revealPath === undefined ? revealedDiffRange($.props.revealUrl, patch) : null;
          return settled.evolve({
            linkedRange: range === null ? null : { path, range, placed: false },
            activePath: path,
            scrollRequest: (count) => count + 1,
            // TrackCodeTop puts a revealed line right under the file's sticky header.
            restoreTop: line === null ? null : { path, offset: 0, line },
            seekPath: null,
            folds: (folds) => ({ ...folds, [path]: "expanded" as const }),
          });
        }
        return seeking
          ? step.run(loadDiff($.props, commit, nextCursor), ...reloads)
          : step.run(...reloads);
      },
      // The range's unchanged lines may only now be drawn, after the tab gave up on its line.
      RevealedLinkedRange: ($, { path }) => {
        const linked = $.model.linkedRange;
        if (linked == null || linked.path !== path || linked.placed) return $;
        return $.evolve({
          linkedRange: { ...linked, placed: true },
          restoreTop: {
            path,
            offset: 0,
            line: { lineNumber: linked.range.start, side: linked.range.side },
          },
        });
      },
      ReceivedRefresh: ($, { token }) =>
        token === ($.model.appliedRefresh ?? 0)
          ? $
          : $.evolve({ appliedRefresh: token }).run(loadDiff($.props, $.model.commit)),
      PressedLoadWithheld: ($, { path }) =>
        $.model.withheldStatus?.[path] === "loading"
          ? $
          : $.evolve({ withheldStatus: { ...$.model.withheldStatus, [path]: "loading" } }).run(
              LoadWithheldFile.make({ reference: $.props.reference, commit: $.model.commit, path }),
            ),
      SucceededLoadWithheld: ($, { commit, path, patch }) => {
        if (commit !== $.model.commit) return $;
        const loaded = splitPullRequestPatch(patch).filter(
          (file) => file.path === path && hasHunks(file),
        );
        const { [path]: _done, ...others } = $.model.withheldStatus ?? {};
        if (loaded.length === 0) {
          return $.evolve({
            withheldStatus: { ...others, [path]: "empty" },
            // A refreshed file that no longer has a text diff shows the notice again.
            files: $.model.files.map((file) =>
              file.path === path && hasHunks(file) ? { ...file, patch: "" } : file,
            ),
          });
        }
        const files = $.model.files.map((file) =>
          file.path === path ? (withheldSide(loaded, file) ?? file) : file,
        );
        // An entry the answer has no text for shows as empty beside the ones it has.
        const unmatched = files.some((file) => file.path === path && !hasHunks(file));
        return $.evolve({
          withheldStatus: unmatched ? { ...others, [path]: "empty" } : others,
          files,
        });
      },
      FailedLoadWithheld: ($, { commit, path }) =>
        commit !== $.model.commit
          ? $
          : $.evolve({ withheldStatus: { ...$.model.withheldStatus, [path]: "error" } }),
      FailedLoadDiff: ($, { commit, message }) =>
        commit !== $.model.commit
          ? $
          : $.evolve({ loading: false, loadingMore: false, error: message }),
      SucceededLoadViewed: ($, { paths }) => $.evolve({ viewed: paths }),
      ChangedDiffSettings: ($, { settings }) => $.evolve({ settings }),
      RequestedMenu: ($, { menu }) => $.evolve({ menu }),
      PickedCommit: ($, { value }) => {
        const commit = value === ALL_COMMITS ? null : value;
        if (commit === $.model.commit) return $.evolve({ menu: null });
        return $.evolve({
          commit,
          menu: null,
          loading: true,
          error: null,
          files: [],
          nextCursor: null,
          draft: null,
          activePath: null,
          ...savedPlace($.props.reference, commit),
        }).run(loadDiff($.props, commit));
      },
      PressedShowMoreCommits: ($) =>
        $.evolve({ visibleCommitCount: (count) => count + COMMIT_PAGE_SIZE }),
      PickedDiffOption: ($, { value, checked }) => {
        switch (value) {
          case "whitespace":
            // Hiding whitespace only filters the hunks shown; a draft's lines are the same lines.
            return $.evolve({ ignoreWhitespace: checked });
          case "wrap":
            return $.evolve({ wrapOverride: checked });
          case "stacked":
          case "split":
            return $.evolve({
              menu: null,
              settings: (settings) => ({ ...settings, layout: value }),
            }).run(SaveDiffLayout.make({ layout: value }));
          default:
            return $;
        }
      },
      PressedLoadMore: ($) =>
        $.model.nextCursor === null
          ? $
          : $.evolve({ loadingMore: true }).run(
              loadDiff($.props, $.model.commit, $.model.nextCursor),
            ),
      PressedRetry: ($) =>
        $.evolve({ loading: true, error: null }).run(loadDiff($.props, $.model.commit)),
      PickedLayout: ($, { layout }) =>
        $.evolve({ settings: (settings) => ({ ...settings, layout }) }).run(
          SaveDiffLayout.make({ layout }),
        ),
      ToggledWrap: ($) =>
        $.evolve({ wrapOverride: !($.model.wrapOverride ?? $.model.settings.wordWrap) }),
      ToggledWhitespace: ($) =>
        $.evolve({
          ignoreWhitespace: !($.model.ignoreWhitespace ?? $.model.settings.ignoreWhitespace),
        }),
      ToggledAllFiles: ($) => {
        const allFolded = shownFiles($.model).every((file) => isFolded($.model, file.path));
        const next = {
          foldAll: allFolded ? ("expanded" as const) : ("folded" as const),
          folds: {},
        };
        // Folding every file positions the list itself, as apps/web discards the saved place.
        return $.evolve({ ...next, restoreTop: null, seekPath: null }).run(
          rememberPlace($.props, $.model, { ...next, top: null }),
        );
      },
      ToggledOrphans: ($) => $.evolve({ orphansOpen: (open) => !open }),
      ToggledHideTests: ($) => {
        const hideTestFiles = !$.model.hideTestFiles;
        return $.evolve({ hideTestFiles }).run(hideTestFilesStore.save(hideTestFiles));
      },
      ToggledFileTree: ($) => {
        const fileTreeOpen = !$.model.fileTreeOpen;
        return $.evolve({ fileTreeOpen }).run(fileTreeOpenStore.save(fileTreeOpen));
      },
      ResizedFileTree: ($, { width }) =>
        $.evolve({ fileTreeWidth: width }).run(fileTreeWidthStore.save(width)),
      ToggledAllFolders: ($, { folded }) => {
        const foldedFolders = folded
          ? buildTreeRows(shownFiles($.model), new Set()).flatMap((row) =>
              row.kind === "folder" ? [row.path] : [],
            )
          : [];
        return $.evolve({ foldedFolders }).run(rememberPlace($.props, $.model, { foldedFolders }));
      },
      ToggledFolder: ($, { path }) => {
        const foldedFolders = $.model.foldedFolders.includes(path)
          ? $.model.foldedFolders.filter((p) => p !== path)
          : [...$.model.foldedFolders, path];
        return $.evolve({ foldedFolders }).run(rememberPlace($.props, $.model, { foldedFolders }));
      },
      // TrackCodeTop reports once the restore is done or the user took over.
      ScrolledFiles: ($, { top }) => {
        const step = $.model.restoreTop === null ? $ : $.evolve({ restoreTop: null });
        const saved = codePlaces.get(codePlaceKey($.props.reference, $.model.commit))?.top ?? null;
        return sameCodeTop(saved, top) ? step : step.run(rememberPlace($.props, $.model, { top }));
      },
      SelectedFile: ($, { path }) => {
        const folds = { ...$.model.folds, [path]: "expanded" as const };
        return $.evolve({
          activePath: path,
          scrollRequest: (count) => count + 1,
          // A file reveal positions the list itself, as apps/web discards the saved place.
          restoreTop: null,
          seekPath: null,
          folds,
        }).run(rememberPlace($.props, $.model, { folds, top: null }));
      },
      ToggledFile: ($, { path }) => {
        const folds = {
          ...$.model.folds,
          [path]: isFolded($.model, path) ? ("expanded" as const) : ("folded" as const),
        };
        return $.evolve({ folds }).run(rememberPlace($.props, $.model, { folds }));
      },
      ToggledViewed: ($, { path }) => {
        const viewed = !$.model.viewed.includes(path);
        // apps/web folds a file as it is marked viewed.
        const folds = viewed ? { ...$.model.folds, [path]: "folded" as const } : $.model.folds;
        return $.evolve({
          viewed: (list) => (viewed ? [...list, path] : list.filter((p) => p !== path)),
          folds,
        }).run(
          SetFileViewed.make({ reference: $.props.reference, path, viewed }),
          rememberPlace($.props, $.model, { folds }),
        );
      },
      SucceededMarkViewed: ($) => $,
      ForwardedToPanel: ($, { message }) =>
        $.emit(PullRequestCodeTabEvents.ForwardedToPanel({ message })),
      PressedResolveThread: ($, input) =>
        $.emit(PullRequestCodeTabEvents.RequestedResolveThread(input)),
      PressedFixThread: ($, { threadId }) =>
        $.emit(PullRequestCodeTabEvents.RequestedFixThread({ threadId })),
      FailedMarkViewed: ($, { path, message }) =>
        $.evolve({
          viewed: (list) =>
            $.model.viewed.includes(path) ? list.filter((p) => p !== path) : [...list, path],
          error: message,
        }),
      PressedGutter: ($, { path, side, start, end, selected }) => {
        if ($.model.commit !== null) return $;
        const file = $.model.files.find((candidate) => candidate.path === path);
        // apps/web's resolveDiffReviewAnchor: an expanded line is outside every hunk.
        if (file !== undefined && findReviewPosition(file.patch, side, end) === null) {
          return selected === true
            ? $.send(
                Toast.Owner,
                Toast.add({
                  id: "pull-request-unanchored-selection",
                  variant: "info",
                  title: messagesFor($.reads.i18n.locale)(
                    msg("Comments must be anchored to a line within the diff."),
                  ),
                }),
              )
            : $;
        }
        return $.evolve({
          draft: { path, side, start, end, lineText: "", body: $.model.draft?.body ?? "" },
          commentError: null,
        });
      },
      PressedCommentOnLine: ($, { path }) =>
        $.evolve({
          draft: { path, side: "right", start: 0, end: 0, lineText: "", body: "" },
          commentError: null,
        }),
      SelectedDraftSide: ($, { side }) =>
        $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, side }) }),
      UpdatedDraftLine: ($, { value }) =>
        $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, lineText: value }) }),
      UpdatedDraftBody: ($, { value }) =>
        $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, body: value }) }),
      PressedCancelDraft: ($) => $.evolve({ draft: null, commentError: null }),
      PressedAddToReview: ($) => {
        const draft = $.model.draft;
        const file = draft ? $.model.files.find((f) => f.path === draft.path) : undefined;
        if (!draft || !file || draft.body.trim().length === 0) return $;
        const made = toReviewComment(
          file,
          draft,
          $.props.canRangeComment,
          messagesFor($.reads.i18n.locale),
        );
        if (typeof made === "string") return $.evolve({ commentError: made });
        return $.evolve({ draft: null, commentError: null }).emit(
          PullRequestCodeTabEvents.AddedPendingComment({
            comment: {
              id: `${made.label}:${$.props.pendingComments.length}:${draft.body.length}`,
              label: made.label,
              draft: made.comment,
            },
          }),
        );
      },
      PressedAddToAgent: ($) => {
        const draft = $.model.draft;
        const file = draft ? $.model.files.find((f) => f.path === draft.path) : undefined;
        const request = draft?.body.trim() ?? "";
        if (!draft || !file || request.length === 0) return $;
        const end = draft.lineText.length > 0 ? Number.parseInt(draft.lineText, 10) : draft.end;
        if (!Number.isFinite(end) || end < 1) {
          return $.evolve({
            commentError: messagesFor($.reads.i18n.locale)(msg("Enter the line to comment on.")),
          });
        }
        const start = draft.lineText.length > 0 ? end : Math.min(draft.start, end);
        return $.evolve({ commentError: null }).run(
          BuildCodeLineComment.make({
            number: $.props.reference.number,
            path: file.path,
            patch: file.patch,
            side: draft.side,
            start,
            end,
            request,
          }),
        );
      },
      SucceededBuildLineComment: ($, { comment, request }) =>
        comment === null
          ? $.evolve({
              commentError: messagesFor($.reads.i18n.locale)(
                msg("That line is not part of this diff. Pick a changed or nearby line."),
              ),
            })
          : $.evolve({ draft: null }).emit(
              PullRequestCodeTabEvents.RequestedAskAboutLines({ comment, request }),
            ),
      PressedCommentNow: ($) => {
        const draft = $.model.draft;
        const file = draft ? $.model.files.find((f) => f.path === draft.path) : undefined;
        if (!draft || !file || draft.body.trim().length === 0) return $;
        const made = toReviewComment(
          file,
          draft,
          $.props.canRangeComment,
          messagesFor($.reads.i18n.locale),
        );
        if (typeof made === "string") return $.evolve({ commentError: made });
        return $.evolve({ posting: true, commentError: null }).run(
          PostLineComment.make({
            reference: $.props.reference,
            headSha: $.props.headSha,
            comment: made.comment,
          }),
        );
      },
      SucceededPostLineComment: ($) =>
        $.evolve({ posting: false, draft: null }).emit(
          PullRequestCodeTabEvents.PostedLineComment(),
        ),
      FailedPostLineComment: ($, { message }) =>
        $.evolve({ posting: false, commentError: message }),
    },
    subscriptions: ({ props }) => [
      Subscription.make("refresh", props.refreshToken ?? 0, (token) =>
        Stream.succeed(PullRequestCodeTabMessage.ReceivedRefresh({ token })),
      ),
      Subscription.make(
        "diffSettings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
            api.clientSettings.pipe(
              Stream.map((settings): DiffSettings => ({
                layout: settings.diffLayout,
                wordWrap: settings.wordWrap,
                ignoreWhitespace: settings.diffIgnoreWhitespace,
                filesCollapsed: settings.diffFilesCollapsed,
              })),
              Stream.changesWith(
                (a, b) =>
                  a.layout === b.layout &&
                  a.wordWrap === b.wordWrap &&
                  a.ignoreWhitespace === b.ignoreWhitespace &&
                  a.filesCollapsed === b.filesCollapsed,
              ),
              Stream.map((settings) => PullRequestCodeTabMessage.ChangedDiffSettings({ settings })),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const term = changeRequestTerm(h.props.provider);
      const wrap = model.wrapOverride ?? model.settings.wordWrap;
      const ignoreWhitespace = model.ignoreWhitespace ?? model.settings.ignoreWhitespace;
      const layout = model.settings.layout;
      const files = shownFiles(model);
      const testFileCount =
        model.files.length - shownFiles({ ...model, hideTestFiles: true }).length;
      const hiddenTestFileCount = model.hideTestFiles ? testFileCount : 0;
      const viewed = new Set(model.viewed);
      const allFolded = files.length > 0 && files.every((file) => isFolded(model, file.path));
      const commits = newestCommitsFirst(h.props);
      const selectedCommit = commits.find((entry) => entry.oid === model.commit);
      const scopeLabel = selectedCommit?.messageHeadline ?? m(msg("All commits"));
      const reportedFileCount = selectedCommit ? selectedCommit.changedFiles : h.props.changedFiles;
      const scopeFileCount = model.hideTestFiles ? 0 : (reportedFileCount ?? 0);
      const fileCount = Math.max(scopeFileCount, files.length);
      const fileCountSuffix =
        model.nextCursor !== null && (scopeFileCount === 0 || scopeFileCount < fileCount)
          ? "+"
          : "";

      const tip = (
        key: string,
        label: string,
        render: (trigger: Tooltip.TriggerPart) => View.Content<PullRequestCodeTabMessage>,
      ) => Tooltip.Trigger(h, { key, label, render });
      const toggle = (options: {
        readonly key: string;
        readonly label: string;
        readonly pressed: boolean;
        readonly onToggle: PullRequestCodeTabMessage;
        readonly icon: Parameters<typeof LucideIcon>[1];
      }) =>
        // src/ui's Toggle takes no `element`, so it can't carry a Tooltip trigger as Button does.
        Toggle(h, {
          variant: "ghost",
          size: "sm",
          pressed: options.pressed,
          onPressedChange: () => options.onToggle,
        })
          .key(options.key)
          .attr("aria-label", options.label)
          .children(icon(h, options.icon));

      const commitPicker =
        commits.length === 0
          ? null
          : Menu.Root(h, {
              key: "commit-scope",
              props: {
                open: model.menu === "commits",
                items: [
                  {
                    value: ALL_COMMITS,
                    label: m(msg("All commits")),
                    checked: model.commit === null,
                  },
                  ...commits.slice(0, model.visibleCommitCount).map((entry) => ({
                    value: entry.oid,
                    label: entry.messageHeadline,
                    checked: entry.oid === model.commit,
                  })),
                  ...(commits.length > model.visibleCommitCount
                    ? [{ value: "__more__", label: "" }]
                    : []),
                ],
                side: "bottom",
                align: "start",
              },
              onEmit: Menu.events(h, {
                onOpen: () => PullRequestCodeTabMessage.RequestedMenu({ menu: "commits" }),
                onClose: () => PullRequestCodeTabMessage.RequestedMenu({ menu: null }),
                onPick: (value) =>
                  value === "__more__"
                    ? PullRequestCodeTabMessage.PressedShowMoreCommits()
                    : PullRequestCodeTabMessage.PickedCommit({ value }),
              }),
              view: (menu) =>
                h.div.class("contents").children(
                  Button(h, {
                    size: "xs",
                    variant: "secondary",
                    flex: "first",
                    element: menu.trigger({ element: h.button }),
                  })
                    .class("min-w-0 max-w-64")
                    .attr("aria-label", m(msg`Diff scope: ${{ scope: scopeLabel }}`))
                    .children(
                      h.span
                        .class("truncate", selectedCommit ? "hidden @xl:inline" : "")
                        .attr("dir", textDirection(scopeLabel))
                        .children(scopeLabel),
                      selectedCommit
                        ? h.span
                            .class("truncate font-mono @xl:hidden")
                            .children(selectedCommit.oid.slice(0, 7))
                        : null,
                      LucideIcon(h, ChevronDown).attr("class", "size-3.5 shrink-0 opacity-70"),
                    ),
                  Menu.Popup(h, menu, { maxWidth: "28rem" }).children(
                    menu.radioGroup(h.div).children(
                      Menu.RadioItem(h, menu, { value: ALL_COMMITS, closeOnClick: true })
                        .key(ALL_COMMITS)
                        .children(h.span.children(m(msg("All commits")))),
                      commits.slice(0, model.visibleCommitCount).map((entry) =>
                        Menu.RadioItem(h, menu, { value: entry.oid, closeOnClick: true })
                          .key(entry.oid)
                          .children(
                            h.span
                              .class("flex min-w-0 flex-1 items-center gap-2")
                              .children(
                                h.span
                                  .class("min-w-0 truncate")
                                  .attr("dir", textDirection(entry.messageHeadline))
                                  .attr("title", entry.messageHeadline)
                                  .children(entry.messageHeadline),
                                h.span
                                  .class("ml-auto shrink-0 font-mono text-xs text-muted-foreground")
                                  .children(entry.oid.slice(0, 7)),
                              ),
                          ),
                      ),
                    ),
                    commits.length > model.visibleCommitCount
                      ? Menu.Item(h, menu, { value: "__more__", closeOnClick: false })
                          .key("__more__")
                          .children(
                            h.span
                              .class("text-muted-foreground")
                              .children(
                                m(
                                  msg`${plural({ count: commits.length - model.visibleCommitCount }, { one: gtPart`Show more (${{ count: commits.length - model.visibleCommitCount }} left)`, other: gtPart`Show more (${{ count: commits.length - model.visibleCommitCount }} left)` })}`,
                                ),
                              ),
                          )
                      : null,
                  ),
                ),
            });

      const metaSegments = [
        h.span
          .key("files")
          .class("flex shrink-0 items-center gap-1.5")
          .children(
            h.span
              .class("tabular-nums")
              .children(
                fileCountSuffix === ""
                  ? m(
                      msg`${plural({ count: fileCount }, { one: gtPart`${{ count: fileCount }} file`, other: gtPart`${{ count: fileCount }} files` })}`,
                    )
                  : m(msg`${{ count: fileCount }}+ files`),
              ),
            hiddenTestFileCount > 0 && (files.length > 0 || model.nextCursor !== null)
              ? h.span.class("hidden items-center gap-1.5 @2xl:flex").children(
                  h.span
                    .attr("aria-hidden", "true")
                    .class("text-muted-foreground/50")
                    .children("·"),
                  Button(h, {
                    size: "xs",
                    variant: "link",
                    onPress: PullRequestCodeTabMessage.ToggledHideTests(),
                  }).children(
                    m(
                      msg`${plural({ count: hiddenTestFileCount }, { one: gtPart`${{ count: hiddenTestFileCount }} test file hidden`, other: gtPart`${{ count: hiddenTestFileCount }} test files hidden` })}`,
                    ),
                  ),
                )
              : null,
          ),
        h.props.canMarkViewed && files.length > 0
          ? h.span
              .key("viewed")
              .class("flex min-w-0 items-center gap-1 tabular-nums")
              .children(
                h.span
                  .class("shrink-0")
                  .children(
                    `${files.filter((file) => viewed.has(file.path)).length} / ${files.length}`,
                  ),
                h.span
                  .class("truncate")
                  .children(m(msg({ context: "files marked as viewed" })`viewed`)),
              )
          : null,
      ].filter((segment) => segment !== null);

      const optionsMenu = Menu.Root(h, {
        key: "diff-options",
        props: {
          open: model.menu === "options",
          items: [
            {
              value: "whitespace",
              label: m(msg("Hide whitespace changes")),
              checked: ignoreWhitespace,
            },
            { value: "wrap", label: m(msg("Wrap lines")), checked: wrap },
            {
              value: "stacked",
              label: m(msg({ context: "diff layout" })`Stacked`),
              checked: layout === "stacked",
            },
            {
              value: "split",
              label: m(msg({ context: "diff layout" })`Split`),
              checked: layout === "split",
            },
          ],
          side: "bottom",
          align: "end",
        },
        onEmit: Menu.events(h, {
          onOpen: () => PullRequestCodeTabMessage.RequestedMenu({ menu: "options" }),
          onClose: () => PullRequestCodeTabMessage.RequestedMenu({ menu: null }),
          onPick: (value, checked) =>
            PullRequestCodeTabMessage.PickedDiffOption({ value, checked: checked ?? true }),
        }),
        view: (menu) =>
          h.div.class("contents @lg:hidden").children(
            tip("diff-options-tip", m(msg("Diff options")), () =>
              Button(h, {
                size: "icon-sm",
                variant: "ghost",
                element: menu.trigger({ element: h.button }),
              })
                .attr("aria-label", m(msg("Diff options")))
                .children(icon(h, Settings2)),
            ),
            Menu.Popup(h, menu).children(
              Menu.CheckboxItem(h, menu, { value: "whitespace" })
                .key("whitespace")
                .children(h.span.children(m(msg("Hide whitespace changes")))),
              Menu.CheckboxItem(h, menu, { value: "wrap" })
                .key("wrap")
                .children(h.span.children(m(msg("Wrap lines")))),
              Menu.Separator(h, menu).key("sep"),
              menu.radioGroup(h.div).children(
                Menu.RadioItem(h, menu, { value: "stacked", closeOnClick: true })
                  .key("stacked")
                  .children(m(msg({ context: "diff layout" })`Stacked`)),
                Menu.RadioItem(h, menu, { value: "split", closeOnClick: true })
                  .key("split")
                  .children(m(msg({ context: "diff layout" })`Split`)),
              ),
            ),
          ),
      });

      const layoutItem = (value: DiffLayout, label: string, node: Parameters<typeof icon>[1]) =>
        Toggle(h, {
          pressed: layout === value,
          onPressedChange: () => PullRequestCodeTabMessage.PickedLayout({ layout: value }),
          variant: "segmented",
          size: "xs-wide",
        })
          .attr("aria-label", label)
          .children(icon(h, node));

      const toolbar = h.div
        .class(
          "@container flex h-10 min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background px-4 text-xs text-muted-foreground",
        )
        .children(
          h.div
            .class("flex min-w-0 flex-1 items-center gap-3 overflow-x-clip")
            .children(
              commitPicker,
              h.span
                .class("flex min-w-0 items-center gap-1.5")
                .children(
                  metaSegments.flatMap((segment, index) =>
                    index === 0
                      ? [segment]
                      : [
                          h.span
                            .key(`sep-${index}`)
                            .attr("aria-hidden", "true")
                            .class("shrink-0 text-muted-foreground/50")
                            .children("·"),
                          segment,
                        ],
                  ),
                ),
            ),
          h.div.class("flex shrink-0 items-center gap-1").children(
            optionsMenu,
            h.div.class("hidden items-center gap-1 @lg:flex").children(
              toggle({
                key: "whitespace",
                label: ignoreWhitespace
                  ? m(msg("Show whitespace changes"))
                  : m(msg("Hide whitespace changes")),
                pressed: ignoreWhitespace,
                onToggle: PullRequestCodeTabMessage.ToggledWhitespace(),
                icon: Pilcrow,
              }),
              h.div
                .attr("role", "group")
                .attr("aria-label", m(msg("Diff layout")))
                .class("flex w-fit shrink-0 items-center gap-0.5 rounded-lg bg-input/40 p-0.5")
                .children(
                  layoutItem("stacked", m(msg("Stacked diff view")), Rows3),
                  layoutItem("split", m(msg("Split diff view")), Columns2),
                ),
              toggle({
                key: "wrap",
                label: wrap
                  ? m(msg("Disable diff line wrapping"))
                  : m(msg("Enable diff line wrapping")),
                pressed: wrap,
                onToggle: PullRequestCodeTabMessage.ToggledWrap(),
                icon: TextWrap,
              }),
            ),
            files.length > 0
              ? tip(
                  "fold-all",
                  allFolded ? m(msg("Expand all files")) : m(msg("Collapse all files")),
                  (trigger) =>
                    Button(h, {
                      element: trigger(h.button),
                      size: "icon-sm",
                      variant: "ghost",
                      onPress: PullRequestCodeTabMessage.ToggledAllFiles(),
                    })
                      .attr(
                        "aria-label",
                        allFolded ? m(msg("Expand all files")) : m(msg("Collapse all files")),
                      )
                      .children(icon(h, allFolded ? ChevronsUpDown : ChevronsDownUp)),
                )
              : null,
            testFileCount > 0
              ? toggle({
                  key: "hide-tests",
                  label: m(msg("Hide test files")),
                  pressed: model.hideTestFiles,
                  onToggle: PullRequestCodeTabMessage.ToggledHideTests(),
                  icon: FlaskConicalOff,
                })
              : null,
            files.length > 0
              ? toggle({
                  key: "file-tree",
                  label: model.fileTreeOpen ? m(msg("Hide file tree")) : m(msg("Show file tree")),
                  pressed: model.fileTreeOpen,
                  onToggle: PullRequestCodeTabMessage.ToggledFileTree(),
                  icon: FolderTree,
                })
              : null,
          ),
        );

      const withToolbar = <R>(body: View.Content<PullRequestCodeTabMessage, R>) =>
        h.div.class("flex h-full min-h-0 flex-1 flex-col").children(toolbar, body);

      if (model.loading) {
        return withToolbar(
          h.div
            .attr("role", "status")
            .class(`flex flex-1 items-center justify-center gap-2 py-16 text-xs ${MUTED}`)
            .children(
              Spinner(h, { size: 12 }),
              m(
                msg`Loading ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} diff...`,
              ),
            ),
        );
      }
      if (model.error !== null && model.files.length === 0) {
        return withToolbar(
          h.div.class("flex flex-col items-start gap-2 px-4 py-5 text-sm").children(
            h.p.class("text-destructive").children(model.error),
            Button(h, {
              variant: "outline",
              size: "xs",
              onPress: PullRequestCodeTabMessage.PressedRetry(),
            }).children(m(msg("Retry"))),
          ),
        );
      }
      if (files.length === 0 && model.nextCursor === null) {
        return withToolbar(
          hiddenTestFileCount > 0
            ? h.div
                .class("flex flex-wrap items-center gap-2 px-4 py-5 text-sm text-muted-foreground")
                .children(
                  h.p.children(
                    m(
                      msg`${plural({ count: hiddenTestFileCount }, { one: gtPart`${{ count: hiddenTestFileCount }} test file hidden`, other: gtPart`${{ count: hiddenTestFileCount }} test files hidden` })}`,
                    ),
                  ),
                  Button(h, {
                    size: "xs",
                    variant: "link",
                    onPress: PullRequestCodeTabMessage.ToggledHideTests(),
                  }).children(m(msg("Show test files"))),
                )
            : h.p
                .class("px-4 py-5 text-sm text-muted-foreground")
                .children(
                  model.commit === null
                    ? m(
                        msg`This ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} has no file changes.`,
                      )
                    : m(msg("This commit has no file changes.")),
                ),
        );
      }

      // As apps/web: a conversation on a line the loaded diff shows is drawn at that line; the
      // rest are listed above the files.
      const patchOf = new Map(files.map((file) => [file.path, file.patch]));
      const placed = new Map<string, Array<PullRequestReviewThread>>();
      const unplaced = new Map<string, Array<PullRequestReviewThread>>();
      for (const thread of h.props.reviewThreads) {
        const patch = patchOf.get(thread.path);
        const target =
          patch !== undefined &&
          thread.line !== null &&
          lineInPatch(patch, thread.side, thread.line)
            ? placed
            : unplaced;
        const list = target.get(thread.path);
        if (list === undefined) target.set(thread.path, [thread]);
        else list.push(thread);
      }
      const annotationsOf = (path: string): ReadonlyArray<DiffThreadAnnotation> => {
        const bySlot = new Map<string, DiffThreadAnnotation>();
        for (const thread of placed.get(path) ?? []) {
          const side = thread.side === "left" ? ("deletions" as const) : ("additions" as const);
          const lineNumber = thread.line ?? 0;
          const slot = `${side}:${lineNumber}`;
          // apps/web: the card adds each page Load more comments read, and counts every comment.
          const page = h.props.conversation?.replies[thread.id];
          const shown = new Set(thread.comments.map((comment) => comment.id));
          const comments = [
            ...thread.comments,
            ...(page?.comments ?? []).filter((comment) => !shown.has(comment.id)),
          ];
          const commentCount = thread.commentCount ?? comments.length;
          const cursor = page === undefined ? (thread.nextCommentsCursor ?? null) : page.nextCursor;
          const card = {
            id: thread.id,
            resolved: thread.isResolved,
            states: [
              `${
                thread.isResolved
                  ? m(msg({ context: "review thread state" })`Resolved`)
                  : m(msg({ context: "review thread state" })`Open`)
              } · ${m(
                msg`${plural(
                  { count: commentCount },
                  {
                    one: gtPart`${{ count: commentCount }} comment`,
                    other: gtPart`${{ count: commentCount }} comments`,
                  },
                )}`,
              )}`,
              ...(thread.isOutdated ? [m(msg({ context: "review thread state" })`Outdated`)] : []),
            ],
            comments: comments.map((comment) => ({
              author: comment.author?.login ?? "ghost",
              body: comment.body,
            })),
            ...(cursor === null
              ? {}
              : {
                  more: {
                    cursor,
                    loading: page?.loading === true,
                    label:
                      page?.loading === true ? m(msg("Loading...")) : m(msg("Load more comments")),
                  },
                }),
            actions: [
              ...(thread.isResolved
                ? []
                : [{ action: "fix" as const, label: m(msg("Fix in a thread")) }]),
              ...(h.props.conversation?.besideComposer === true &&
              thread.comments.some((comment) => visibleBody(comment.body) !== null)
                ? [{ action: "chat" as const, label: m(msg("Add to chat")) }]
                : []),
              ...(h.props.canResolve === true && thread.canResolve !== false
                ? [
                    thread.isResolved
                      ? { action: "unresolve" as const, label: m(msg("Unresolve")) }
                      : { action: "resolve" as const, label: m(msg("Resolve")) },
                  ]
                : []),
            ],
          };
          const current = bySlot.get(slot);
          bySlot.set(
            slot,
            current === undefined
              ? { side, lineNumber, threads: [card] }
              : { ...current, threads: [...current.threads, card] },
          );
        }
        return [...bySlot.values()];
      };
      const commentable = h.props.canInlineComment && model.commit === null;
      // apps/web's canSelectLines: lines can be asked about even where they can't take a comment.
      // apps/web: lines take no comment while a loaded withheld file is read again.
      const selectable =
        model.commit === null &&
        !Object.values(model.withheldStatus ?? {}).some((status) => status === "loading");
      const linkedRange = model.linkedRange ?? null;
      const revealOf = (file: PullRequestFile) =>
        linkedRange?.path === file.path ? { reveal: linkedRange.range } : {};
      const contentsOf = (file: PullRequestFile): PullRequestContentsSource => ({
        ...toPullRequestRef(h.props.reference),
        commit: model.commit,
        previousPath: file.previousPath ?? null,
      });
      const conversation = h.props.conversation;
      // apps/web's component-managed annotations: each line's conversations are ordinary cards,
      // projected into the slot Pierre leaves under the line.
      const diffOf = (file: PullRequestFile) =>
        ignoreWhitespace ? hideWhitespaceChanges(file.patch) : file.patch;
      const SlottedDiff = (
        file: PullRequestFile,
        state: NonNullable<PullRequestCodeTabProps["conversation"]>,
      ) => {
        const threads = placed.get(file.path) ?? [];
        const slotOf = (thread: PullRequestReviewThread) => ({
          side: thread.side === "left" ? ("deletions" as const) : ("additions" as const),
          lineNumber: thread.line ?? 0,
        });
        const slots = [
          ...new Map(
            threads.map((thread) => {
              const slot = slotOf(thread);
              return [diffAnnotationSlot(slot), slot] as const;
            }),
          ).values(),
        ];
        const diffStr = diffOf(file);
        return DiffsContainer(h)
          .key(`diff:${file.path}:${h.props.theme}:${layout}:${wrap}:${ignoreWhitespace}`)
          .class("block")
          .style({ minHeight: `${estimateHeight(diffStr)}px` })
          .onMount(
            RenderSlottedReviewDiff({
              fileName: file.path,
              diffStr,
              theme: h.props.theme,
              diffStyle: layout === "split" ? "split" : "unified",
              wrap,
              commentable: selectable,
              contents: contentsOf(file),
              slots,
              ...revealOf(file),
            }).pipe(
              Mount.map((event: SlottedReviewDiffEvent) =>
                event._tag === "Revealed"
                  ? PullRequestCodeTabMessage.RevealedLinkedRange({ path: file.path })
                  : PullRequestCodeTabMessage.PressedGutter({
                      path: file.path,
                      side: event.range.side === "deletions" ? "left" : "right",
                      start: event.range.start,
                      end: event.range.end,
                      selected: event._tag === "Selected",
                    }),
              ),
            ),
          )
          .children(
            slots.map((slot) =>
              h.div
                .key(diffAnnotationSlot(slot))
                .attr("slot", diffAnnotationSlot(slot))
                .class("flex flex-col gap-2 px-3 py-2 font-sans")
                .children(
                  threads
                    .filter((thread) => {
                      const own = slotOf(thread);
                      return own.side === slot.side && own.lineNumber === slot.lineNumber;
                    })
                    .map((thread) =>
                      h.div
                        .key(thread.id)
                        .class("flex flex-col gap-1")
                        .children(
                          ThreadCard(
                            h,
                            {
                              ...state,
                              completionScope: h.props.completionScope ?? null,
                              nowMs: appClockMs(h.reads.now),
                            },
                            state.detail,
                            thread,
                            h.props.theme,
                            m,
                            (message) => PullRequestCodeTabMessage.ForwardedToPanel({ message }),
                          ),
                          thread.isResolved
                            ? null
                            : Button(h, {
                                variant: "ghost-muted",
                                size: "micro",
                                onPress: PullRequestCodeTabMessage.PressedFixThread({
                                  threadId: thread.id,
                                }),
                              })
                                .class("self-start")
                                .children(m(msg("Fix in a thread"))),
                        ),
                    ),
                ),
            ),
          );
      };

      const draftForm = (draft: LineDraft) =>
        h.div.class("flex flex-col gap-2 border-y border-border bg-card px-4 py-3").children(
          h.div.class(`flex flex-wrap items-center gap-2 text-[11px] ${MUTED}`).children(
            draft.end > 0
              ? h.span
                  .class("font-mono")
                  .children(
                    draft.side === "left"
                      ? m(
                          msg`Commenting on old line ${{ line: draft.start < draft.end ? `${draft.start}-${draft.end}` : draft.end }}`,
                        )
                      : m(
                          msg`Commenting on line ${{ line: draft.start < draft.end ? `${draft.start}-${draft.end}` : draft.end }}`,
                        ),
                  )
              : [
                  NativeSelect(h, {
                    label: m(msg("Diff side")),
                    size: "sm",
                    value: draft.side,
                    options: [
                      { value: "right", label: m(msg("New line")) },
                      { value: "left", label: m(msg("Old line")) },
                    ],
                    width: "w-auto",
                    onChange: (side) => PullRequestCodeTabMessage.SelectedDraftSide({ side }),
                  }).key("side"),
                  Input(h, {
                    size: "sm",
                    width: "w-24",
                    value: draft.lineText,
                    onUpdate: (value) => PullRequestCodeTabMessage.UpdatedDraftLine({ value }),
                  })
                    .key("line")
                    .attr("type", "number")
                    .attr("min", "1")
                    .attr("placeholder", m(msg("Line")))
                    .attr("aria-label", m(msg("Line number"))),
                ],
          ),
          PullRequestMarkdownTextarea(h, {
            key: "line-draft",
            props: {
              id: `pr-code-line-draft-${h.props.reference.repository}-${h.props.reference.number}`,
              value: draft.body,
              scope: h.props.canInlineComment ? (h.props.completionScope ?? null) : null,
              label: m(
                msg`Comment on lines ${{ rangeLabel: draft.end > 0 ? `${draft.path}:${draft.end}` : draft.path }}`,
              ),
              placeholder: m(msg("Add a comment…")),
              rows: 3,
              size: "sm",
            },
            onEmit: (event) =>
              event._tag === "ChangedValue"
                ? PullRequestCodeTabMessage.UpdatedDraftBody({ value: event.value })
                : !model.posting && draft.body.trim().length > 0
                  ? h.props.canInlineComment
                    ? PullRequestCodeTabMessage.PressedAddToReview()
                    : PullRequestCodeTabMessage.PressedAddToAgent()
                  : undefined,
          }),
          model.commentError !== null
            ? h.p.class("text-[11px] text-destructive").children(model.commentError)
            : null,
          h.div.class("flex justify-end gap-2").children(
            Button(h, {
              variant: "outline",
              size: "xs",
              onPress: PullRequestCodeTabMessage.PressedCancelDraft(),
            }).children(m(msg("Cancel"))),
            // apps/web's secondary action: the selected lines can go to the agent instead.
            Button(h, {
              ...(h.props.canInlineComment ? { variant: "outline" as const } : {}),
              size: "xs",
              disabled: model.posting || draft.body.trim().length === 0,
              onPress: PullRequestCodeTabMessage.PressedAddToAgent(),
            }).children(m(msg("Add to agent"))),
            h.props.canInlineComment
              ? [
                  Button(h, {
                    variant: "outline",
                    size: "xs",
                    disabled: model.posting || draft.body.trim().length === 0,
                    onPress: PullRequestCodeTabMessage.PressedCommentNow(),
                  }).children(
                    model.posting
                      ? m(msg("Posting..."))
                      : m(msg({ context: "verb, submit button" })`Comment`),
                  ),
                  Button(h, {
                    size: "xs",
                    disabled: model.posting || draft.body.trim().length === 0,
                    onPress: PullRequestCodeTabMessage.PressedAddToReview(),
                  }).children(m(msg("Add to review"))),
                ]
              : null,
          ),
        );

      const threadCards = (threads: ReadonlyArray<PullRequestReviewThread>) =>
        h.div.class("flex flex-col gap-2 border-t border-border/60 p-3").children(
          threads.map((thread) =>
            h.div
              .key(thread.id)
              .class("rounded-md border border-border bg-card p-2.5 text-xs")
              .children(
                h.div.class(`mb-1.5 flex items-center gap-2 text-[10px] ${MUTED}`).children(
                  h.span
                    .class("font-mono")
                    .children(
                      thread.line === null ? m(msg("File")) : m(msg`Line ${{ line: thread.line }}`),
                    ),
                  thread.isResolved
                    ? Badge(h, { variant: "success", size: "sm" }).children(
                        m(msg({ context: "review thread state" })`Resolved`),
                      )
                    : null,
                  thread.isOutdated
                    ? Badge(h, { variant: "outline", size: "sm" }).children(
                        m(msg({ context: "review thread state" })`Outdated`),
                      )
                    : null,
                  // apps/web's review annotation actions.
                  h.span.class("ms-auto flex items-center gap-1").children(
                    thread.isResolved
                      ? null
                      : Button(h, {
                          variant: "ghost-muted",
                          size: "micro",
                          onPress: PullRequestCodeTabMessage.PressedFixThread({
                            threadId: thread.id,
                          }),
                        }).children(m(msg("Fix in a thread"))),
                    AddToChatButton(
                      h,
                      { besideComposer: h.props.conversation?.besideComposer },
                      { kind: "thread", thread },
                      m,
                      (message) => PullRequestCodeTabMessage.ForwardedToPanel({ message }),
                      "label",
                    ),
                    h.props.canResolve === true && thread.canResolve !== false
                      ? Button(h, {
                          variant: "ghost-muted",
                          size: "micro",
                          disabled: h.props.resolvingThreadId === thread.id,
                          onPress: PullRequestCodeTabMessage.PressedResolveThread({
                            threadId: thread.id,
                            resolved: !thread.isResolved,
                          }),
                        }).children(thread.isResolved ? m(msg("Unresolve")) : m(msg("Resolve")))
                      : null,
                  ),
                ),
                thread.comments.map((comment) =>
                  h.p
                    .key(comment.id)
                    .class("whitespace-pre-wrap text-foreground")
                    .children(
                      h.span.class("mr-1.5 font-medium").children(comment.author?.login ?? "ghost"),
                      comment.body,
                    ),
                ),
              ),
          ),
        );

      // apps/web's Pierre file header: the row toggles the file, the stat and the viewed box sit right.
      // apps/web WithheldFileNotice: a diff too large for the page, loaded on its own on request.
      const withheldNotice = (path: string) => {
        const status = model.withheldStatus?.[path] ?? null;
        return h.div
          .class("flex items-center gap-2 bg-warning/8 px-3 py-2 text-xs text-warning-foreground")
          .children(
            LucideIcon(h, TriangleAlert).attr("class", "size-3.5 shrink-0 text-warning"),
            h.span.children(
              status === "error"
                ? m(msg("Couldn't load this diff."))
                : status === "empty"
                  ? m(msg("No text diff for this file."))
                  : m(msg("Diff too large to display.")),
            ),
            model.withheldReadable === true &&
              status !== "empty" &&
              Button(h, {
                size: "micro",
                variant: "warning-outline",
                disabled: status === "loading",
                onPress: PullRequestCodeTabMessage.PressedLoadWithheld({ path }),
              }).children(
                status === "loading"
                  ? m(msg("Loading..."))
                  : status === "error"
                    ? m(msg("Retry"))
                    : m(msg("Load diff")),
              ),
          );
      };

      const fileSection = (file: PullRequestFile) => {
        const folded = isFolded(model, file.path);
        const withheld = !hasHunks(file) && (model.withheldPaths ?? []).includes(file.path);
        const isViewed = viewed.has(file.path);
        const draft = model.draft?.path === file.path ? model.draft : null;
        const shownPath = file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
        const diffStr = diffOf(file);
        return h.section.attr("aria-label", file.path).children(
          h.div
            .attr("data-diffs-header", "")
            .class(
              "group/header sticky top-0 z-10 flex h-8 cursor-pointer items-center justify-between gap-2 bg-background pr-3 pl-2 text-xs text-foreground",
              model.activePath === file.path ? "bg-accent/40" : "",
            )
            .on("click", () => PullRequestCodeTabMessage.ToggledFile({ path: file.path }))
            .children(
              h.div.class("flex min-w-0 items-center gap-2").children(
                Button(h, {
                  size: "icon-micro",
                  variant: "ghost-muted",
                  onPress: PullRequestCodeTabMessage.ToggledFile({ path: file.path }),
                })
                  .attr("aria-expanded", folded ? "false" : "true")
                  .attr("aria-label", folded ? m(msg("Expand diff")) : m(msg("Collapse diff")))
                  .class("mr-1")
                  .children(
                    LucideIcon(h, folded ? ChevronRight : ChevronDown).attr("class", "size-4"),
                  ),
                ChangeTypeIcon(h, file.changeType),
                h.span
                  .attr("title", shownPath)
                  // Pierre's title: a long path loses its start, keeping the file name readable.
                  .class("min-w-0 truncate text-left [direction:rtl]")
                  .children(h.bdi.children(shownPath)),
                commentable
                  ? Button(h, {
                      variant: "ghost-muted",
                      size: "icon-micro",
                      onPress: PullRequestCodeTabMessage.PressedCommentOnLine({ path: file.path }),
                    })
                      .class("opacity-0 group-hover/header:opacity-100 focus-visible:opacity-100")
                      .attr("aria-label", m(msg`Comment on a line of ${{ path: file.path }}`))
                      .children(LucideIcon(h, Plus).attr("class", "size-3"))
                  : null,
              ),
              h.span.class("flex shrink-0 items-center gap-3").children(
                DiffStat(h, m, file, "font-mono text-2xs"),
                h.props.canMarkViewed
                  ? h.label
                      .attr("data-viewed-toggle", "")
                      .class(
                        "flex h-8 w-18 shrink-0 cursor-pointer select-none items-center gap-1.5 text-2xs text-muted-foreground",
                      )
                      // The row toggles the file; the box only marks it.
                      .on("click", () => undefined)
                      .children(
                        Checkbox(h, {
                          key: `viewed:${file.path}`,
                          checked: isViewed,
                          label: m(msg({ context: "file marked as viewed" })`Viewed`),
                          onCheckedChange: () =>
                            PullRequestCodeTabMessage.ToggledViewed({ path: file.path }),
                        }),
                        h.span
                          .class("@max-xs:hidden")
                          .children(m(msg({ context: "file marked as viewed" })`Viewed`)),
                      )
                  : null,
              ),
            ),
          folded
            ? null
            : withheld
              ? withheldNotice(file.path)
              : h.div.class("t3-pierre-diff").children(
                  // Plain-text stand-in until the highlighted diff renders; capped to keep the DOM small.
                  h.pre.class("sr-only").children(file.patch.slice(0, 4000)),
                  conversation === undefined
                    ? h.div
                        .key(
                          `diff:${file.path}:${h.props.theme}:${layout}:${wrap}:${ignoreWhitespace}`,
                        )
                        // From the first layout: the list measures a file before its mount runs,
                        // and a header-only file would pull the window back up after a jump.
                        .style({ minHeight: `${estimateHeight(diffStr)}px` })
                        .onMount(
                          RenderAnnotatedReviewDiff({
                            fileName: file.path,
                            diffStr,
                            theme: h.props.theme,
                            diffStyle: layout === "split" ? "split" : "unified",
                            wrap,
                            commentable: selectable,
                            contents: contentsOf(file),
                            annotations: annotationsOf(file.path),
                            ...revealOf(file),
                          }).pipe(
                            Mount.map((event: ReviewDiffEvent) =>
                              event._tag === "Revealed"
                                ? PullRequestCodeTabMessage.RevealedLinkedRange({ path: file.path })
                                : event._tag === "LoadMoreComments"
                                  ? PullRequestCodeTabMessage.ForwardedToPanel({
                                      message: PullRequestDetailPanelMessage.PressedLoadMoreReplies(
                                        {
                                          threadId: ReviewThreadId.make(event.threadId),
                                          cursor: event.cursor,
                                        },
                                      ),
                                    })
                                  : event._tag !== "ThreadAction"
                                    ? PullRequestCodeTabMessage.PressedGutter({
                                        path: file.path,
                                        side: event.range.side === "deletions" ? "left" : "right",
                                        start: event.range.start,
                                        end: event.range.end,
                                        selected: event._tag === "Selected",
                                      })
                                    : event.action === "fix"
                                      ? PullRequestCodeTabMessage.PressedFixThread({
                                          threadId: event.threadId,
                                        })
                                      : event.action === "chat"
                                        ? PullRequestCodeTabMessage.ForwardedToPanel({
                                            message: PullRequestDetailPanelMessage.PressedAddToChat(
                                              {
                                                kind: "thread",
                                                id: event.threadId,
                                              },
                                            ),
                                          })
                                        : PullRequestCodeTabMessage.PressedResolveThread({
                                            threadId: event.threadId,
                                            resolved: event.action === "resolve",
                                          }),
                            ),
                          ),
                        )
                    : SlottedDiff(file, conversation),
                ),
          draft !== null ? draftForm(draft) : null,
        );
      };

      const loadMore =
        model.nextCursor === null
          ? null
          : Button(h, {
              size: "xs",
              variant: "outline",
              disabled: model.loadingMore,
              onPress:
                model.error !== null
                  ? PullRequestCodeTabMessage.PressedRetry()
                  : PullRequestCodeTabMessage.PressedLoadMore(),
            })
              .class("w-full")
              .children(
                model.error !== null
                  ? m(msg("Retry"))
                  : model.loadingMore
                    ? m(msg("Loading more files..."))
                    : m(msg("Load more files")),
              );

      const tree = buildTreeRows(files, new Set(model.foldedFolders));
      const folderPaths = buildTreeRows(files, new Set()).flatMap((row) =>
        row.kind === "folder" ? [row.path] : [],
      );
      const anyFolderFolded = folderPaths.some((path) => model.foldedFolders.includes(path));
      const treeRow = (row: TreeRow) => {
        const indent = { paddingLeft: `${8 + row.depth * 18}px` };
        const rowClass =
          "flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
        if (row.kind === "folder") {
          const folded = model.foldedFolders.includes(row.path);
          return PlainButton(h, {
            onPress: PullRequestCodeTabMessage.ToggledFolder({ path: row.path }),
          })
            .attr("role", "treeitem")
            .attr("aria-expanded", folded ? "false" : "true")
            .attr("title", row.path)
            .class(rowClass, "text-foreground")
            .style(indent)
            .children(
              LucideIcon(h, folded ? ChevronRight : ChevronDown).attr(
                "class",
                "size-4 shrink-0 text-muted-foreground",
              ),
              h.span.class("min-w-0 flex-1 truncate").children(row.label.split("/").join(" / ")),
              // apps/web's tree marks a folder that holds changes.
              h.span.attr("aria-hidden", "true").class("size-1.5 shrink-0 rounded-full bg-info"),
            );
        }
        const [badge, badgeColor] = CHANGE_STATUS[row.file.changeType];
        return PlainButton(h, {
          onPress: PullRequestCodeTabMessage.SelectedFile({ path: row.path }),
        })
          .attr("role", "treeitem")
          .attr("aria-current", model.activePath === row.path ? "true" : undefined)
          .attr("title", row.path)
          .class(
            rowClass,
            badgeColor,
            model.activePath === row.path ? `bg-accent ${FORCED_COLORS_SELECTED}` : "",
          )
          .style(indent)
          .children(
            FileTypeIcon(h, row.path, 16),
            h.span.class("min-w-0 flex-1 truncate").children(row.label),
            h.span.class("shrink-0 text-xs font-medium").children(badge),
          );
      };
      const fileTree = h.aside
        .attr(
          "aria-label",
          m(
            msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} #${{ number: h.props.reference.number }} files`,
          ),
        )
        .class("relative flex min-h-0 shrink-0 flex-col border-l border-border/60")
        // apps/web's FileExplorerPane: 320px, or 40% of the tab when that is less, until dragged.
        .style({
          width:
            model.fileTreeWidth === null
              ? `min(${FILE_TREE_DEFAULT_WIDTH}px, 40%)`
              : `${model.fileTreeWidth}px`,
        })
        .children(
          ResizeHandle(h, {
            edge: "left",
            label: m(msg("Resize PR Code files")),
            value: model.fileTreeWidth ?? FILE_TREE_DEFAULT_WIDTH,
            min: FILE_TREE_MIN_WIDTH,
            max: 640,
            maxFraction: 0.4,
            onResize: (width) => PullRequestCodeTabMessage.ResizedFileTree({ width }),
          }),
          h.div
            .class(
              "flex h-7 min-h-7 shrink-0 items-center gap-1 px-2 text-xs text-muted-foreground",
            )
            .children(
              h.span.class("font-medium text-foreground").children(m(msg("Files"))),
              h.span.class("ml-auto tabular-nums").children(String(files.length)),
              folderPaths.length > 0
                ? tip(
                    "fold-folders",
                    anyFolderFolded ? m(msg("Expand all folders")) : m(msg("Collapse all folders")),
                    (trigger) =>
                      Button(h, {
                        element: trigger(h.button),
                        variant: "ghost",
                        size: "icon-xs",
                        onPress: PullRequestCodeTabMessage.ToggledAllFolders({
                          folded: !anyFolderFolded,
                        }),
                      })
                        .attr(
                          "aria-label",
                          anyFolderFolded
                            ? m(msg("Expand all folders"))
                            : m(msg("Collapse all folders")),
                        )
                        .children(icon(h, anyFolderFolded ? ChevronsUpDown : ChevronsDownUp)),
                  )
                : null,
            ),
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
                .class("flex-1 px-4 pt-3")
                .children(
                  VirtualList.List(h, virtualList)
                    .attr("role", "none")
                    .children(
                      virtualList.items.map((index) => {
                        const row = tree[index]!;
                        return VirtualList.Item(h, virtualList, { index, key: treeRowKey(row) })
                          .attr("role", "none")
                          .children(treeRow(row));
                      }),
                    ),
                ),
          }),
          loadMore === null
            ? null
            : h.div.class("shrink-0 border-t border-border/60 p-2").children(loadMore),
        );

      const orphanCount = [...unplaced.values()].reduce((total, list) => total + list.length, 0);
      const orphans =
        orphanCount === 0
          ? null
          : h.div.class("shrink-0 border-b border-border/60").children(
              h.h2.children(
                PlainButton(h, { onPress: PullRequestCodeTabMessage.ToggledOrphans() })
                  .attr("aria-expanded", model.orphansOpen ? "true" : "false")
                  .class(
                    "flex w-full cursor-pointer items-center gap-1.5 px-4 py-2 text-left text-xs text-muted-foreground",
                  )
                  .children(
                    h.span.children(
                      model.nextCursor === null
                        ? m(msg("Conversations not on the current diff"))
                        : m(msg("Conversations not on the diff loaded so far")),
                    ),
                    h.span
                      .class("transition-transform", model.orphansOpen ? "rotate-90" : "")
                      .children(LucideIcon(h, ChevronRight).attr("class", "size-3.5")),
                    h.span
                      .attr("aria-hidden", "true")
                      .class("tabular-nums")
                      .children(String(orphanCount)),
                    h.span
                      .class("sr-only")
                      .children(
                        m(
                          msg`${plural({ count: orphanCount }, { one: gtPart`${{ count: orphanCount }} conversation`, other: gtPart`${{ count: orphanCount }} conversations` })}`,
                        ),
                      ),
                  ),
              ),
              model.orphansOpen
                ? h.div
                    .class("max-h-64 space-y-1 overflow-auto px-1 pb-1")
                    .children(
                      [...unplaced].map(([path, threads]) =>
                        h.div
                          .key(path)
                          .children(
                            h.p
                              .attr("dir", "ltr")
                              .class("truncate px-3 text-xs text-muted-foreground")
                              .attr("title", path)
                              .children(path),
                            threadCards(threads),
                          ),
                      ),
                    )
                : null,
            );
      const scrollKey =
        model.restoreTop?.path ??
        (model.activePath !== null && model.scrollRequest > 0 ? model.activePath : null);
      return withToolbar(
        h.div.class("flex min-h-0 flex-1 overflow-hidden").children(
          h.div
            .class("relative flex min-h-0 min-w-0 flex-1 flex-col")
            // Space pages through the diffs instead of typing into the chat.
            .attr("aria-keyshortcuts", "Space Shift+Space")
            .onMount(
              TrackCodeTop({ restore: model.restoreTop }).pipe(
                Mount.map((top) => PullRequestCodeTabMessage.ScrolledFiles({ top })),
              ),
            )
            .children(
              orphans,
              model.error !== null
                ? Alert(h, { variant: "error", size: "sm" }).class("m-3").children(model.error)
                : null,
              VirtualList.Root(h, {
                key: `diffs:${model.commit ?? ALL_COMMITS}`,
                props: {
                  keys: files.map((file) => file.path),
                  itemSize: 32,
                  initialCount: 12,
                  overscan: 4,
                  // A revealed line's file is the picked one, so its request stays the same
                  // once TrackCodeTop has placed the line.
                  ...(scrollKey === null
                    ? {}
                    : {
                        scrollTo: {
                          target: VirtualList.ScrollTarget.Key({ key: scrollKey }),
                          align: "start" as const,
                          id: model.scrollRequest,
                        },
                      }),
                },
                view: (virtualList) =>
                  VirtualList.Viewport(h, virtualList)
                    .attr("data-diff-scroll", "")
                    .attr("tabindex", "-1")
                    .class("@container min-h-0 flex-1 outline-none [scrollbar-gutter:stable]")
                    .children(
                      VirtualList.List(h, virtualList).children(
                        virtualList.items.map((index) => {
                          const file = files[index]!;
                          return VirtualList.Item(h, virtualList, {
                            index,
                            key: file.path,
                          }).children(fileSection(file));
                        }),
                      ),
                      model.fileTreeOpen || loadMore === null
                        ? null
                        : h.div.class("p-3").children(loadMore),
                    ),
              }),
            ),
          model.fileTreeOpen ? fileTree : null,
        ),
      );
    },
  })
  .pipe(
    Component.provide(LoadPullRequestDiff.layer),
    Component.provide(LoadFilesViewed.layer),
    Component.provide(LoadWithheldFile.layer),
    Component.provide(SetFileViewed.layer),
    Component.provide(PostLineComment.layer),
    Component.provide(BuildCodeLineComment.layer),
    Component.provide(SaveDiffLayout.layer),
  );
