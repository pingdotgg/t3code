import { Command, Component, Mount, Query, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { RenderExpandableReviewDiff, type PierreLineRange } from "../../lib/pierreDiff.ts";
import { BranchCommit, FilesRequestError, filesErrorText } from "../../services/FilesApi.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import {
  DEFAULT_CLIENT_SETTINGS,
  EDITORS,
  EditorId,
  EnvironmentId,
  FileManagerRevealKind,
  ThreadId,
} from "@t3tools/contracts";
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
  Pencil,
  Pilcrow,
  RefreshCw,
  RotateCw,
  Rows3,
  TextWrap,
} from "lucide";

import {
  Button,
  Empty,
  Input,
  LucideIcon,
  type LucideIconNode,
  Menu,
  PlainButton,
  Popover,
  Skeleton,
  Spinner,
  Switch,
  Textarea,
  Toggle,
  Tooltip,
  VirtualList,
} from "../../ui/index.ts";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { isElectron } from "../../lib/desktop.ts";
import { nativeFileMenuItems } from "../desktop/menus/fileMenu.ts";
import { nativeMenu, ShowNativeMenu } from "../desktop/menus/nativeMenu.ts";
import { FileTypeIcon } from "./panelIcons.ts";
import * as DiffQueries from "./diffQueries.ts";
import { PatchFile } from "./patch.ts";
import { ResizeHandle } from "./resize.ts";
import { storedJson } from "../../lib/storage.ts";
import { storedDiffSelection } from "./diffSelection.ts";
import {
  closedTooltip,
  IconButton,
  IconToggle,
  OpenTooltip,
  type Tips,
  WithTooltip,
} from "./chrome.ts";
import { CopyText } from "./clipboard.ts";
import { CheckpointTurn, checkpointTurns } from "./checkpointTurns.ts";
import { formatRelativeTimeLabel, formatShortTimestamp } from "../../lib/time.ts";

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
 * visible while test files are hidden. A new `requestId` reveals it again.
 */
export const DiffRevealRequest = Schema.Struct({
  path: Schema.String,
  scope: Schema.String,
  requestId: Schema.String,
});
export type DiffRevealRequest = typeof DiffRevealRequest.Type;

export const DiffPanelProps = Schema.Struct({
  cwd: Schema.String,
  threadId: ThreadId,
  /** Turns counted in the loaded timeline; the checkpointed turns read below supersede it. */
  turnCount: Schema.Number,
  /** The thread's environment, whose thread state lists every checkpointed turn. */
  environmentId: Schema.optional(EnvironmentId),
  timelineFiles: Schema.Array(TimelineDiffFile),
  theme: Schema.Literals(["dark", "light"]),
  revealRequest: Schema.optional(Schema.NullOr(DiffRevealRequest)),
});
export type DiffPanelProps = typeof DiffPanelProps.Type;

const DiffLayout = Schema.Literals(["unified", "split"]);

const DiffPreferences = Schema.Struct({
  diffStyle: DiffLayout,
  hideTestFiles: Schema.Boolean,
  fileTreeOpen: Schema.Boolean,
  treeWidth: Schema.Number,
});
type DiffPreferences = typeof DiffPreferences.Type;

// apps/web's defaults: files collapsed, no tree. Line wrapping and whitespace follow the client's
// settings, as apps/web's, with toggles that are not saved.
const PREFERENCES_KEY = "t3code.effect.diffPanel.preferences.v2";
const DEFAULT_PREFERENCES: DiffPreferences = {
  diffStyle: "unified",
  hideTestFiles: false,
  fileTreeOpen: false,
  treeWidth: 200,
};

const CommentDraft = Schema.Struct({
  fileId: Schema.String,
  path: Schema.String,
  start: Schema.Number,
  end: Schema.Number,
  text: Schema.String,
});

const FilePatchStatus = Schema.Literals(["loading", "loaded", "partial", "failed"]);

export const DiffPanelModel = Schema.Struct({
  /** "branch", "unstaged", "tool-calls", "turn:<count>" or "commit:<sha>". */
  scope: Schema.String,
  scopeMenuOpen: Schema.Boolean,
  turnMenuOpen: Schema.Boolean,
  commitMenuOpen: Schema.Boolean,
  /** Every checkpointed turn, newest first, as apps/web's Turn submenu. */
  turns: Schema.Array(CheckpointTurn),
  timestampFormat: Schema.String,
  preferences: DiffPreferences,
  /** Files start collapsed, as apps/web's; `false` marks one the user expanded. */
  collapsed: Schema.Record(Schema.String, Schema.Boolean),
  collapsedFolders: Schema.Record(Schema.String, Schema.Boolean),
  copiedPath: Schema.NullOr(Schema.String),
  files: Schema.Array(PatchFile),
  truncated: Schema.Boolean,
  baseRef: Schema.NullOr(Schema.String),
  headRef: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  commentDraft: Schema.NullOr(CommentDraft),
  /** The file header's context menu, at the pointer. */
  headerMenu: Schema.NullOr(
    Schema.Struct({ path: Schema.String, x: Schema.Number, y: Schema.Number }),
  ),
  openWithOpen: Schema.Boolean,
  editors: Schema.Array(EditorId),
  revealKind: Schema.NullOr(FileManagerRevealKind),
  /** Comments sent to the composer, kept on their file as apps/web keeps its annotations. */
  comments: Schema.Array(Schema.Struct({ ...CommentDraft.fields, id: Schema.Number })),
  /** A git diff too big to send whole: each file's patch is read when it is needed. */
  lazy: Schema.Boolean,
  /** The file list carries the full stats, so totals count every change. */
  fileStats: Schema.Boolean,
  mergeBase: Schema.NullOr(Schema.String),
  /** The shown read's revision, which its lazy file patches are cached under. */
  revision: Schema.String,
  /** Bumped per loaded diff so a patch read for an earlier one is dropped. */
  patchGeneration: Schema.Number,
  /** Lazy patch reads by file path; a path that is absent has not been asked for. */
  filePatches: Schema.Record(Schema.String, FilePatchStatus),
  /** The loading boundary below the file list is near the viewport. */
  boundaryNear: Schema.Boolean,
  /** The client's word-wrap setting, and this panel's unsaved toggle of it. */
  wordWrap: Schema.Boolean,
  wrapOverride: Schema.NullOr(Schema.Boolean),
  whitespaceSetting: Schema.Boolean,
  whitespaceOverride: Schema.NullOr(Schema.Boolean),
  /** The folder the diff was read from; the thread's folder can arrive after the panel opens. */
  loadedCwd: Schema.String,
  /** The comparison base the user picked for Changes; empty uses the server's default. */
  baseOverride: Schema.String,
  basePickerOpen: Schema.Boolean,
  refQuery: Schema.String,
  refs: Schema.NullOr(Schema.Array(DiffQueries.BaseRefChoice)),
  commits: Schema.NullOr(Schema.Array(BranchCommit)),
  /** A repository name, or empty for all of a multi-repository thread's changes. */
  repository: Schema.String,
  /** Tracked changes are shown while the untracked files are still being read. */
  incomplete: Schema.Boolean,
  untrackedFailed: Schema.Boolean,
  repositoryMenuOpen: Schema.Boolean,
  /** The file each scope was last scrolled to, kept for this tab like apps/web's. */
  anchors: Schema.Record(Schema.String, Schema.String),
  /** The file the tree last jumped to; a new `id` scrolls the list to it again. */
  jump: Schema.NullOr(Schema.Struct({ key: Schema.String, id: Schema.Number })),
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
  PickedScope: { scope: Schema.String },
  PressedRefresh: {},
  SucceededLoadDiff: {
    files: Schema.Array(PatchFile),
    truncated: Schema.Boolean,
    patchesDeferred: Schema.Boolean,
    fileStats: Schema.Boolean,
    baseRef: Schema.NullOr(Schema.String),
    headRef: Schema.NullOr(Schema.String),
    mergeBase: Schema.NullOr(Schema.String),
    completionToken: Schema.NullOr(Schema.String),
    revision: Schema.String,
  },
  FailedLoadDiff: { message: Schema.String },
  SucceededLoadFilePatch: {
    generation: Schema.Number,
    path: Schema.String,
    diffStr: Schema.String,
    truncated: Schema.Boolean,
  },
  FailedLoadFilePatch: { generation: Schema.Number, path: Schema.String },
  PressedRetryFilePatch: { path: Schema.String },
  ChangedBoundaryNear: { near: Schema.Boolean },
  ChangedDiffSettings: {
    wordWrap: Schema.Boolean,
    ignoreWhitespace: Schema.Boolean,
    timestampFormat: Schema.String,
  },
  ObservedCwd: { cwd: Schema.String },
  SucceededLoadCommits: { commits: Schema.Array(BranchCommit) },
  SucceededLoadRefs: { refs: Schema.Array(DiffQueries.BaseRefChoice) },
  OpenedBasePicker: {},
  DismissedBasePicker: {},
  UpdatedRefQuery: { value: Schema.String },
  PickedBaseRef: { ref: Schema.String },
  OpenedRepositoryMenu: {},
  DismissedRepositoryMenu: {},
  PickedRepository: { repository: Schema.String },
  ScrolledFiles: { first: Schema.Number, last: Schema.Number, scrolling: Schema.Boolean },
  PickedLayout: { diffStyle: DiffLayout },
  ToggledWrap: {},
  ToggledWhitespace: {},
  ToggledHideTests: {},
  ToggledFileTree: {},
  ResizedFileTree: { width: Schema.Number },
  ToggledCollapseAll: {},
  ToggledFile: { id: Schema.String },
  ToggledFolder: { path: Schema.String },
  ToggledAllFolders: { folded: Schema.Boolean },
  PressedTreeFile: { id: Schema.String },
  PressedCopyPath: { path: Schema.String },
  PressedOpenFile: { path: Schema.String },
  PressedCommentGutter: {
    fileId: Schema.String,
    path: Schema.String,
    start: Schema.Number,
    end: Schema.Number,
  },
  UpdatedComment: { text: Schema.String },
  PressedCancelComment: {},
  SubmittedComment: {},
  PressedRemoveComment: { id: Schema.Number },
  OpenedHeaderMenu: { path: Schema.String, x: Schema.Number, y: Schema.Number },
  DismissedHeaderMenu: {},
  OpenedOpenWithMenu: {},
  DismissedOpenWithMenu: {},
  PickedHeaderMenuItem: { value: Schema.String },
  ChangedFileActions: {
    editors: Schema.Array(EditorId),
    revealKind: Schema.NullOr(FileManagerRevealKind),
  },
  FailedOpenInEditor: { message: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  RequestedRevealFile: { path: Schema.String, scope: Schema.String },
});
export type DiffPanelMessage = typeof DiffPanelMessage.Type;

export const DiffPanelEvents = UiSchema.TaggedEnum({
  RequestedOpenFile: { path: Schema.String },
  /** A review comment on diff lines, formatted for the composer. */
  SubmittedReviewComment: { text: Schema.String },
});
export type DiffPanelEvents = typeof DiffPanelEvents.Type;

// apps/web lists a diff's files by path, numbers in natural order.
const pathCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const orderFiles = (files: ReadonlyArray<PatchFile>) =>
  files.toSorted((left, right) => pathCollator.compare(left.path, right.path));

class LoadDiff extends Command.Service<LoadDiff>()("t3/panel/LoadDiff", {
  args: {
    cwd: Schema.String,
    threadId: ThreadId,
    scope: Schema.String,
    turnCount: Schema.Number,
    ignoreWhitespace: Schema.Boolean,
    baseRef: Schema.String,
    /** A new comparison reads tracked changes first; a refresh of a complete one doesn't. */
    trackedOnly: Schema.Boolean,
    /** Skips the cached read: the refresh button. */
    refresh: Schema.Boolean,
  },
  success: DiffPanelMessage,
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<DiffQueries.DiffQueries | Query.Cache>();
      const cached = <A, E>(
        peek: Effect.Effect<
          AsyncResult.AsyncResult<A, E>,
          never,
          DiffQueries.DiffQueries | Query.Cache
        >,
        get: Effect.Effect<A, E, DiffQueries.DiffQueries | Query.Cache>,
        refresh: boolean,
      ) => (refresh ? Stream.fromEffect(get) : DiffQueries.cachedThenFresh(peek, get));
      return ({
        cwd,
        threadId,
        scope,
        turnCount,
        ignoreWhitespace,
        baseRef,
        trackedOnly,
        refresh,
      }) => {
        const succeeded = (read: DiffQueries.DiffRead) =>
          DiffPanelMessage.SucceededLoadDiff({ ...read, files: [...orderFiles(read.files)] });
        // Tool-call items reach the client without their patches, so the thread's own edits
        // are its checkpoint diff from the start, as React's full-thread diff.
        const range = scope.startsWith("turn:")
          ? { from: Math.max(0, Number(scope.slice(5)) - 1), to: Number(scope.slice(5)) }
          : scope === "tool-calls"
            ? { from: 0, to: turnCount }
            : null;
        const source = gitSourceOf(scope);
        const reads: Stream.Stream<
          DiffPanelMessage,
          FilesRequestError,
          DiffQueries.DiffQueries | Query.Cache
        > =
          range !== null || source === null
            ? Stream.unwrap(
                Effect.gen(function* () {
                  const args = {
                    threadId,
                    fromTurnCount: range?.from ?? 0,
                    toTurnCount: range?.to ?? turnCount,
                    ignoreWhitespace,
                  };
                  if (refresh) yield* DiffQueries.TurnDiffQuery.invalidate(args);
                  return cached(
                    DiffQueries.TurnDiffQuery.peek(args),
                    DiffQueries.TurnDiffQuery.get(args),
                    refresh,
                  ).pipe(
                    Stream.map((files) =>
                      succeeded({
                        files,
                        truncated: false,
                        patchesDeferred: false,
                        fileStats: false,
                        baseRef: null,
                        headRef: null,
                        mergeBase: null,
                        completionToken: null,
                        revision: "",
                      }),
                    ),
                  );
                }),
              )
            : Stream.unwrap(
                Effect.gen(function* () {
                  const compared = {
                    cwd,
                    source,
                    ignoreWhitespace,
                    baseRef: scope === "branch" ? baseRef : "",
                    commitSha: source === "commit" ? scope.slice(7) : "",
                  };
                  const whole = { ...compared, trackedOnly: false };
                  // A whole read someone already made, such as the details card's, skips the
                  // tracked-first pass.
                  const wholeCached =
                    !refresh && AsyncResult.isSuccess(yield* DiffQueries.GitDiffQuery.peek(whole));
                  const first =
                    wholeCached || source === "commit" ? whole : { ...compared, trackedOnly };
                  if (refresh) yield* DiffQueries.GitDiffQuery.invalidate(first);
                  // Once a whole comparison shows, a newer tracked-only read stays hidden until
                  // its untracked files join it, as apps/web keeps its last complete preview.
                  let shownComplete = false;
                  const shown = (read: DiffQueries.DiffRead) => {
                    shownComplete ||= read.completionToken === null;
                    return succeeded(read);
                  };
                  return cached(
                    DiffQueries.GitDiffQuery.peek(first),
                    DiffQueries.GitDiffQuery.get(first),
                    refresh,
                  ).pipe(
                    Stream.flatMap((read) => {
                      if (read.completionToken === null) return Stream.succeed(shown(read));
                      const completion = {
                        ...compared,
                        completionToken: read.completionToken,
                        revision: read.revision,
                      };
                      const rest = cached(
                        DiffQueries.GitDiffCompletion.peek(completion),
                        DiffQueries.GitDiffCompletion.get(completion),
                        false,
                      ).pipe(Stream.map(shown));
                      return shownComplete
                        ? rest.pipe(Stream.catch(() => Stream.empty))
                        : Stream.concat(Stream.succeed(shown(read)), rest);
                    }),
                  );
                }),
              );
        return reads.pipe(
          Stream.catch((error) =>
            Stream.succeed(DiffPanelMessage.FailedLoadDiff({ message: filesErrorText(error) })),
          ),
          Stream.provideContext(context),
        );
      };
    }),
  );
}

class LoadFilePatch extends Command.Service<LoadFilePatch>()("t3/panel/LoadFilePatch", {
  args: {
    generation: Schema.Number,
    cwd: Schema.String,
    source: Schema.Literals(["working-tree", "branch-range", "commit"]),
    ignoreWhitespace: Schema.Boolean,
    baseRef: Schema.String,
    commitSha: Schema.String,
    mergeBase: Schema.String,
    path: Schema.String,
    previousPath: Schema.NullOr(Schema.String),
    reviewChangeType: Schema.String,
    revision: Schema.String,
  },
  success: DiffPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<DiffQueries.DiffQueries | Query.Cache>();
      return ({ generation, ...args }) =>
        DiffQueries.FilePatchQuery.get(args).pipe(
          Effect.match({
            onSuccess: ({ diffStr, truncated }) =>
              DiffPanelMessage.SucceededLoadFilePatch({
                generation,
                path: args.path,
                diffStr,
                truncated,
              }),
            onFailure: () => DiffPanelMessage.FailedLoadFilePatch({ generation, path: args.path }),
          }),
          Effect.provideContext(context),
        );
    }),
  );
}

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

class LoadCommits extends Command.Service<LoadCommits>()("t3/panel/LoadCommits", {
  args: { cwd: Schema.String, baseRef: Schema.String },
  success: Schema.Union([DiffPanelMessage, Component.Noop]),
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<DiffQueries.DiffQueries | Query.Cache>();
      return (args) =>
        DiffQueries.BranchCommitsQuery.get(args).pipe(
          Effect.match({
            onSuccess: (commits) =>
              DiffPanelMessage.SucceededLoadCommits({ commits: [...commits] }),
            // A folder that isn't a git repository has no commit list; the menu just omits it.
            onFailure: () => Component.noop,
          }),
          Effect.provideContext(context),
        );
    }),
  );
}

class LoadRefs extends Command.Service<LoadRefs>()("t3/panel/LoadRefs", {
  args: { cwd: Schema.String },
  success: Schema.Union([DiffPanelMessage, Component.Noop]),
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<DiffQueries.DiffQueries | Query.Cache>();
      return (args) =>
        DiffQueries.VcsRefsQuery.get(args).pipe(
          Effect.match({
            onSuccess: (refs) => DiffPanelMessage.SucceededLoadRefs({ refs: [...refs] }),
            onFailure: () => Component.noop,
          }),
          Effect.provideContext(context),
        );
    }),
  );
}

const loadDiff = (
  props: DiffPanelProps,
  model: DiffPanelModel,
  overrides: Partial<{
    scope: string;
    ignoreWhitespace: boolean;
    baseRef: string;
    trackedOnly: boolean;
    refresh: boolean;
  }> = {},
) =>
  LoadDiff.make({
    cwd: props.cwd,
    threadId: props.threadId,
    scope: overrides.scope ?? model.scope,
    turnCount: latestTurnOf(props, model),
    ignoreWhitespace: overrides.ignoreWhitespace ?? ignoreWhitespaceOf(model),
    baseRef: overrides.baseRef ?? model.baseOverride,
    trackedOnly: overrides.trackedOnly ?? true,
    refresh: overrides.refresh ?? false,
  });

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

const editorLabel = (id: EditorId) => EDITORS.find((editor) => editor.id === id)?.label ?? id;

// apps/web's file context menu on a diff file's header.
const headerMenuItemsFor = (
  model: { readonly editors: ReadonlyArray<EditorId>; readonly revealKind: string | null },
  m: MFunctionType,
) => {
  const revealLabel =
    model.revealKind === "finder"
      ? m(msg("Reveal in Finder"))
      : model.revealKind === "file-explorer"
        ? m(msg("Reveal in File Explorer"))
        : m(msg("Reveal in Files"));
  return [
    ...(model.editors.includes("file-manager")
      ? [{ value: "open", label: m(msg("Open", { $context: "verb, opens a file" })) }]
      : []),
    ...(model.revealKind !== null ? [{ value: "reveal-in-folder", label: revealLabel }] : []),
    ...(model.editors.some((id) => id !== "file-manager")
      ? [{ value: "open-with", label: m(msg("Open with")) }]
      : []),
  ];
};

const revealKindForOs = (os: string): FileManagerRevealKind =>
  os === "darwin" ? "finder" : os === "windows" ? "file-explorer" : "files";

const INITIAL_PATCH_COUNT = 4;

/** Patches differ with whitespace ignored, so the diff and its read files are read again. */
const whitespaceReload = (model: DiffPanelModel) => ({
  loading: true,
  filePatches: {},
  patchGeneration: model.patchGeneration + 1,
  incomplete: false,
  untrackedFailed: false,
});

const ignoreWhitespaceOf = (
  model: Pick<DiffPanelModel, "whitespaceOverride" | "whitespaceSetting">,
) => model.whitespaceOverride ?? model.whitespaceSetting;

const hasPatch = (status: DiffPanelModel["filePatches"][string] | undefined) =>
  status === "loaded" || status === "partial";

/** The lazy diff's files in the order they show; hidden test files load once shown. */
const lazyPaths = (model: DiffPanelModel) =>
  model.files.flatMap((file) =>
    model.preferences.hideTestFiles && isTestChangedFile(file.path) ? [] : [file.path],
  );

/** How many files from the top have settled, as apps/web's lazy review patches count them. */
const settledPatchCount = (model: DiffPanelModel) => {
  const paths = lazyPaths(model);
  const pending = paths.findIndex((path) => {
    const status = model.filePatches[path];
    return status === undefined || status === "loading";
  });
  return { paths, settled: pending < 0 ? paths.length : pending };
};

/** Starts patch reads for the paths not read yet; a retry also reads failed ones again. */
const requestPatches = (
  props: DiffPanelProps,
  model: DiffPanelModel,
  paths: ReadonlyArray<string>,
  retry = false,
) => {
  const source = gitSourceOf(model.scope);
  const filePatches = { ...model.filePatches };
  const commands: Array<ReturnType<typeof LoadFilePatch.make>> = [];
  if (!model.lazy || source === null) return { filePatches, commands };
  const byPath = new Map(model.files.map((file) => [file.path, file]));
  for (const path of paths) {
    const status = filePatches[path];
    if (status !== undefined && !(retry && status === "failed")) continue;
    const file = byPath.get(path);
    if (!file) continue;
    filePatches[path] = "loading";
    commands.push(
      LoadFilePatch.make({
        generation: model.patchGeneration,
        cwd: props.cwd,
        source,
        ignoreWhitespace: ignoreWhitespaceOf(model),
        baseRef: source === "commit" ? model.baseOverride : (model.baseRef ?? model.baseOverride),
        commitSha: source === "commit" ? model.scope.slice(7) : "",
        mergeBase: model.mergeBase ?? "",
        path,
        previousPath: file.previousPath,
        reviewChangeType: file.reviewChangeType ?? "",
        revision: model.revision,
      }),
    );
  }
  return { filePatches, commands };
};

/** The next batch below the settled files, unless that batch is still loading. */
const requestNextPatches = (props: DiffPanelProps, model: DiffPanelModel) => {
  const { paths, settled } = settledPatchCount(model);
  if (settled >= paths.length || model.filePatches[paths[settled]!] === "loading") {
    return { filePatches: model.filePatches, commands: [] };
  }
  return requestPatches(props, model, paths.slice(settled, settled + INITIAL_PATCH_COUNT));
};

/** A settled patch read: while the boundary is near, the next batch follows. */
const settlePatch = (props: DiffPanelProps, next: DiffPanelModel) =>
  next.boundaryNear
    ? requestNextPatches(props, next)
    : { filePatches: next.filePatches, commands: [] };

const scopeLabel = (
  scope: string,
  turnCount: number,
  commits: ReadonlyArray<BranchCommit> | null,
  m: MFunctionType,
) => {
  if (scope === "branch") return m(msg("Changes"));
  if (scope === "unstaged") return m(msg("Uncommitted"));
  if (scope === "tool-calls") return m(msg("Tool calls"));
  if (scope.startsWith("commit:")) {
    const sha = scope.slice(7);
    return (
      commits?.find((commit) => commit.sha === sha)?.subject ??
      m(msg("Commit {sha}", { sha: sha.slice(0, 7) }))
    );
  }
  const turn = Number(scope.slice(5));
  return turn === turnCount ? m(msg("Latest turn")) : m(msg("Turn {count}", { count: turn }));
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
  collapsedFolders: Readonly<Record<string, boolean>>,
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
      if (collapsedFolders[path] !== true) walk(current, path, depth + 1);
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

/** apps/web's formatCompactDiffCount: 156376 reads "156k". */
const compactCount = (value: number): string => {
  const scaled = (divisor: number, suffix: string) => {
    const n = value / divisor;
    return `${n < 10 ? n.toFixed(1).replace(/\.0$/, "") : Math.round(n)}${suffix}`;
  };
  if (value < 1000) return String(value);
  if (value < 999_500) return scaled(1000, "k");
  if (value < 999_500_000) return scaled(1_000_000, "m");
  return scaled(1_000_000_000, "b");
};

const lucideIcon = <M>(h: Html.H<M>, node: LucideIconNode, className: string) =>
  LucideIcon(h, node).attr("class", `pointer-events-none ${className}`);

const isCollapsed = (model: Pick<DiffPanelModel, "collapsed">, id: string) =>
  model.collapsed[id] !== false;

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

const storedPreferences = storedJson(PREFERENCES_KEY, DiffPreferences);
const persistPreferences = (preferences: DiffPreferences) => storedPreferences.save(preferences);

const threadKey = (props: DiffPanelProps) => props.threadId || props.cwd;

// apps/web keeps a thread's diff selection across sessions, and its folds and scroll per tab.
const storedSelection = (props: DiffPanelProps) => storedDiffSelection(threadKey(props));
const persistSelection = (props: DiffPanelProps, scope: string, baseRef: string) =>
  storedSelection(props).save({ scope, baseRef });

const DiffViewState = Schema.Struct({
  collapsed: Schema.Record(Schema.String, Schema.Boolean),
  anchors: Schema.Record(Schema.String, Schema.String),
});
type DiffViewState = typeof DiffViewState.Type;

// For the page's life only, as apps/web's session store keeps folds and scroll positions.
const viewStates = new Map<string, DiffViewState>();

const RememberDiffView = Command.make(
  "RememberDiffView",
  { args: { key: Schema.String, state: DiffViewState } },
  ({ key, state }) =>
    Effect.sync(() => {
      viewStates.set(key, state);
      return Component.noop;
    }),
);

const persistView = (props: DiffPanelProps, model: Pick<DiffPanelModel, "collapsed" | "anchors">) =>
  RememberDiffView.make({
    key: threadKey(props),
    state: { collapsed: model.collapsed, anchors: model.anchors },
  });

const restorableScope = (props: DiffPanelProps, scope: string) => {
  // The checkpointed turns arrive after the panel opens, so any saved turn is kept.
  if (scope.startsWith("turn:")) return Number(scope.slice(5)) >= 1;
  if (scope === "tool-calls") return props.timelineFiles.length > 0;
  return scope === "branch" || scope === "unstaged" || scope.startsWith("commit:");
};

/** The files the list shows: the picked repository's, without hidden test files. */
const shownFiles = (model: DiffPanelModel) => {
  const all = activeFiles(model);
  const inRepository =
    model.repository.length === 0
      ? all
      : all.filter((file) => file.patch.repository === model.repository);
  const visible = model.preferences.hideTestFiles
    ? inRepository.filter(
        (file) => file.patch.path === model.requestedPath || !isTestChangedFile(file.patch.path),
      )
    : inRepository;
  return { all, inRepository, visible };
};

/** Opens and scrolls to the requested file once the loaded diff holds it. */
const revealRequested = (props: DiffPanelProps, model: DiffPanelModel) => {
  const file = model.revealPending
    ? activeFiles(model).find((entry) => entry.patch.path === model.requestedPath)
    : undefined;
  if (file === undefined) return { model, commands: [] };
  const requests = requestPatches(props, model, [file.patch.path]);
  const collapsed = { ...model.collapsed, [file.id]: false };
  return {
    model: {
      ...model,
      collapsed,
      revealPending: false,
      filePatches: requests.filePatches,
      jump: { key: file.id, id: (model.jump?.id ?? 0) + 1 },
    },
    commands: [...requests.commands, persistView(props, { ...model, collapsed })],
  };
};

const anchorJump = (model: Pick<DiffPanelModel, "anchors" | "jump">, scope: string) => {
  const key = model.anchors[scope];
  return key === undefined ? null : { key, id: (model.jump?.id ?? 0) + 1 };
};

export const DiffPanelNoDeps = Html.component({
  name: "DiffPanel",
  props: DiffPanelProps,
  model: DiffPanelModel,
  message: DiffPanelMessage,
  events: DiffPanelEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) => {
    const selection = Option.getOrNull(storedSelection($.props).read());
    const scope =
      selection && restorableScope($.props, selection.scope) ? selection.scope : "branch";
    const view = viewStates.get(threadKey($.props));
    const anchors = view?.anchors ?? {};
    const step = $.set({
      scope,
      scopeMenuOpen: false,
      turnMenuOpen: false,
      commitMenuOpen: false,
      turns: [],
      timestampFormat: DEFAULT_CLIENT_SETTINGS.timestampFormat,
      preferences: storedPreferences.readOr(DEFAULT_PREFERENCES),
      collapsed: view?.collapsed ?? {},
      collapsedFolders: {},
      copiedPath: null,
      files: [],
      truncated: false,
      baseRef: null,
      headRef: null,
      loading: $.props.cwd.length > 0,
      error: null,
      commentDraft: null,
      headerMenu: null,
      openWithOpen: false,
      editors: [],
      revealKind: null,
      comments: [],
      lazy: false,
      fileStats: false,
      mergeBase: null,
      revision: "",
      patchGeneration: 0,
      filePatches: {},
      boundaryNear: false,
      wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
      wrapOverride: null,
      whitespaceSetting: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
      whitespaceOverride: null,
      loadedCwd: $.props.cwd,
      baseOverride: selection?.baseRef ?? "",
      basePickerOpen: false,
      refQuery: "",
      refs: null,
      commits: null,
      repository: "",
      incomplete: false,
      untrackedFailed: false,
      repositoryMenuOpen: false,
      anchors,
      jump: anchorJump({ anchors, jump: null }, scope),
      tooltip: null,
      requestedPath: null,
      revealPending: false,
    });
    return $.props.cwd.length > 0 ? step.run(loadDiff($.props, step.model)) : step;
  },
  update: {
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    OpenedScopeMenu: ($) =>
      $.evolve({ scopeMenuOpen: true }).run(
        ...($.model.commits === null && $.props.cwd.length > 0
          ? [LoadCommits.make({ cwd: $.props.cwd, baseRef: $.model.baseOverride })]
          : []),
      ),
    DismissedScopeMenu: ($) =>
      $.evolve({ scopeMenuOpen: false, turnMenuOpen: false, commitMenuOpen: false }),
    OpenedTurnMenu: ($) => $.evolve({ turnMenuOpen: true, commitMenuOpen: false }),
    DismissedTurnMenu: ($) => $.evolve({ turnMenuOpen: false }),
    OpenedCommitMenu: ($) =>
      $.evolve({ commitMenuOpen: true, turnMenuOpen: false }).run(
        // As apps/web's, the open list stays; the refreshed one shows the next time.
        ...($.props.cwd.length > 0
          ? [LoadCommits.make({ cwd: $.props.cwd, baseRef: $.model.baseOverride })]
          : []),
      ),
    DismissedCommitMenu: ($) => $.evolve({ commitMenuOpen: false }),
    ObservedTurns: ($, { turns }) => $.evolve({ turns }),
    RequestedRevealFile: ($, { path, scope }) => {
      const requested = { ...$.model, requestedPath: path, revealPending: true };
      if (scope === $.model.scope) {
        const { model, commands } = revealRequested($.props, requested);
        return $.evolve(model).run(...commands);
      }
      return $.evolve({
        ...requested,
        scope,
        scopeMenuOpen: false,
        turnMenuOpen: false,
        commitMenuOpen: false,
        files: [],
        error: null,
        loading: true,
        commentDraft: null,
        repository: "",
        lazy: false,
        filePatches: {},
        patchGeneration: $.model.patchGeneration + 1,
        incomplete: false,
        untrackedFailed: false,
      }).run(loadDiff($.props, $.model, { scope }));
    },
    PickedScope: ($, { scope }) =>
      $.evolve({
        requestedPath: null,
        revealPending: false,
        scope,
        scopeMenuOpen: false,
        turnMenuOpen: false,
        commitMenuOpen: false,
        files: [],
        error: null,
        loading: true,
        commentDraft: null,
        repository: "",
        lazy: false,
        filePatches: {},
        patchGeneration: $.model.patchGeneration + 1,
        incomplete: false,
        untrackedFailed: false,
        jump: anchorJump($.model, scope),
      }).run(
        loadDiff($.props, $.model, { scope }),
        persistSelection($.props, scope, $.model.baseOverride),
      ),
    PressedRefresh: ($) =>
      $.props.cwd.length > 0
        ? $.evolve({ loading: true, error: null, incomplete: false, untrackedFailed: false }).run(
            loadDiff($.props, $.model, {
              trackedOnly: $.model.incomplete || $.model.files.length === 0,
              refresh: true,
            }),
          )
        : $,
    SucceededLoadDiff: (
      $,
      { files, truncated, patchesDeferred, fileStats, completionToken, ...refs },
    ) => {
      const lazy =
        gitSourceOf($.model.scope) !== null && (truncated || patchesDeferred) && files.length > 0;
      // The untracked files joining a tracked-only read: patches read so far stay valid.
      const completing = $.model.incomplete && $.model.lazy === lazy;
      // A lazy diff's own patch text is cut off or absent, so every file reads its own patch.
      // Files read before a refresh keep their patch until the new read replaces it.
      const previousByPath = new Map($.model.files.map((file) => [file.path, file]));
      const kept = lazy
        ? files.map((file) => {
            const previous = previousByPath.get(file.path);
            return {
              ...file,
              diffStr: previous && hasPatch($.model.filePatches[file.path]) ? previous.diffStr : "",
            };
          })
        : files;
      const incomplete = completionToken !== null;
      const next: DiffPanelModel = {
        ...$.model,
        ...refs,
        files: kept,
        truncated,
        fileStats,
        lazy,
        incomplete,
        loading: incomplete,
        error: null,
        patchGeneration: completing ? $.model.patchGeneration : $.model.patchGeneration + 1,
        filePatches: completing
          ? Object.fromEntries(
              files.flatMap((file) => {
                const status = $.model.filePatches[file.path];
                return status === undefined ? [] : [[file.path, status] as const];
              }),
            )
          : {},
      };
      // Files read before, and files the user opened, are read again for this diff.
      const reread =
        lazy && !completing
          ? [
              ...Object.keys($.model.filePatches),
              ...files.flatMap((file) =>
                $.model.collapsed[`${$.model.scope}:${file.path}`] === false ? [file.path] : [],
              ),
            ]
          : [];
      const requests = requestPatches($.props, next, [
        ...new Set([...lazyPaths(next).slice(0, INITIAL_PATCH_COUNT), ...reread]),
      ]);
      // A refreshed file keeps showing its patch while it is read again.
      const filePatches = Object.fromEntries(
        Object.entries(requests.filePatches).map(([path, status]) => {
          const previous = $.model.filePatches[path];
          return [path, hasPatch(previous) ? previous! : status];
        }),
      );
      const revealed = revealRequested($.props, { ...next, filePatches });
      return $.evolve(revealed.model).run(...requests.commands, ...revealed.commands);
    },
    SucceededLoadFilePatch: ($, { generation, path, diffStr, truncated }) => {
      if (generation !== $.model.patchGeneration || !$.model.lazy) return $;
      const next: DiffPanelModel = {
        ...$.model,
        files: $.model.files.map((file) => (file.path === path ? { ...file, diffStr } : file)),
        filePatches: { ...$.model.filePatches, [path]: truncated ? "partial" : "loaded" },
      };
      const more = settlePatch($.props, next);
      return $.evolve({ files: next.files, filePatches: more.filePatches }).run(...more.commands);
    },
    FailedLoadFilePatch: ($, { generation, path }) => {
      if (generation !== $.model.patchGeneration || !$.model.lazy) return $;
      const next: DiffPanelModel = {
        ...$.model,
        filePatches: { ...$.model.filePatches, [path]: "failed" },
      };
      const more = settlePatch($.props, next);
      return $.evolve({ filePatches: more.filePatches }).run(...more.commands);
    },
    PressedRetryFilePatch: ($, { path }) => {
      const requests = requestPatches($.props, $.model, [path], true);
      return $.evolve({ filePatches: requests.filePatches }).run(...requests.commands);
    },
    ChangedBoundaryNear: ($, { near }) => {
      if (!near) return $.evolve({ boundaryNear: false });
      const requests = requestNextPatches($.props, $.model);
      return $.evolve({ boundaryNear: true, filePatches: requests.filePatches }).run(
        ...requests.commands,
      );
    },
    ChangedDiffSettings: ($, { wordWrap, ignoreWhitespace, timestampFormat }) => {
      const next = { ...$.model, whitespaceSetting: ignoreWhitespace };
      // The first settings can differ from the defaults the first read used.
      if (ignoreWhitespaceOf(next) === ignoreWhitespaceOf($.model) || $.props.cwd.length === 0) {
        return $.evolve({ wordWrap, whitespaceSetting: ignoreWhitespace, timestampFormat });
      }
      return $.evolve({
        wordWrap,
        whitespaceSetting: ignoreWhitespace,
        timestampFormat,
        ...whitespaceReload($.model),
      }).run(loadDiff($.props, next));
    },
    ObservedCwd: ($, { cwd }) =>
      cwd === $.model.loadedCwd
        ? $
        : $.evolve({
            loadedCwd: cwd,
            files: [],
            error: null,
            loading: cwd.length > 0,
            lazy: false,
            filePatches: {},
            patchGeneration: $.model.patchGeneration + 1,
            incomplete: false,
            untrackedFailed: false,
            refs: null,
            commits: null,
          }).run(...(cwd.length > 0 ? [loadDiff({ ...$.props, cwd }, $.model)] : [])),
    FailedLoadDiff: ($, { message }) =>
      // Tracked changes already shown stay; only the untracked files are missing.
      $.model.incomplete && $.model.files.length > 0
        ? $.evolve({ loading: false, untrackedFailed: true })
        : $.evolve({ loading: false, error: message }),
    SucceededLoadCommits: ($, { commits }) => $.evolve({ commits }),
    SucceededLoadRefs: ($, { refs }) => $.evolve({ refs }),
    OpenedBasePicker: ($) =>
      $.evolve({ basePickerOpen: true, refQuery: "" }).run(
        ...($.model.refs === null ? [LoadRefs.make({ cwd: $.props.cwd })] : []),
      ),
    DismissedBasePicker: ($) => $.evolve({ basePickerOpen: false }),
    UpdatedRefQuery: ($, { value }) => $.evolve({ refQuery: value }),
    PickedBaseRef: ($, { ref }) =>
      $.evolve({
        baseOverride: ref,
        basePickerOpen: false,
        scope: "branch",
        loading: true,
        files: [],
        commits: null,
        lazy: false,
        filePatches: {},
        patchGeneration: $.model.patchGeneration + 1,
        incomplete: false,
        untrackedFailed: false,
      }).run(
        loadDiff($.props, $.model, { scope: "branch", baseRef: ref }),
        persistSelection($.props, "branch", ref),
      ),
    OpenedRepositoryMenu: ($) => $.evolve({ repositoryMenuOpen: true }),
    DismissedRepositoryMenu: ($) => $.evolve({ repositoryMenuOpen: false }),
    PickedRepository: ($, { repository }) => $.evolve({ repository, repositoryMenuOpen: false }),
    ScrolledFiles: ($, { first, last, scrolling }) => {
      const { visible } = shownFiles($.model);
      // apps/web reads an opened file's pending patch once it comes within 600px of the view.
      const near = visible
        .slice(Math.max(0, first - 4), last + 8)
        .flatMap((file) => ($.model.collapsed[file.id] === false ? [file.patch.path] : []));
      const requests = requestPatches($.props, $.model, near);
      const anchor = visible[first]?.id;
      const anchors =
        scrolling || anchor === undefined || $.model.anchors[$.model.scope] === anchor
          ? $.model.anchors
          : { ...$.model.anchors, [$.model.scope]: anchor };
      const step = $.evolve({ filePatches: requests.filePatches, anchors }).run(
        ...requests.commands,
      );
      return anchors === $.model.anchors
        ? step
        : step.run(persistView($.props, { collapsed: $.model.collapsed, anchors }));
    },
    PickedLayout: ($, { diffStyle }) => {
      const preferences = { ...$.model.preferences, diffStyle };
      return $.evolve({ preferences }).run(persistPreferences(preferences));
    },
    ToggledWrap: ($) => $.evolve({ wrapOverride: !($.model.wrapOverride ?? $.model.wordWrap) }),
    ToggledWhitespace: ($) => {
      const next = { ...$.model, whitespaceOverride: !ignoreWhitespaceOf($.model) };
      return $.evolve({
        whitespaceOverride: next.whitespaceOverride,
        ...whitespaceReload($.model),
      }).run(loadDiff($.props, next));
    },
    ToggledHideTests: ($) => {
      const preferences = {
        ...$.model.preferences,
        hideTestFiles: !$.model.preferences.hideTestFiles,
      };
      return $.evolve({ preferences }).run(persistPreferences(preferences));
    },
    ToggledFileTree: ($) => {
      const preferences = {
        ...$.model.preferences,
        fileTreeOpen: !$.model.preferences.fileTreeOpen,
      };
      return $.evolve({ preferences }).run(persistPreferences(preferences));
    },
    ResizedFileTree: ($, { width }) => {
      const preferences = { ...$.model.preferences, treeWidth: width };
      return $.evolve({ preferences }).run(persistPreferences(preferences));
    },
    ToggledCollapseAll: ($) => {
      const ids = activeFiles($.model).map((file) => file.id);
      const allCollapsed = ids.every((id) => isCollapsed($.model, id));
      const collapsed = {
        ...$.model.collapsed,
        ...Object.fromEntries(ids.map((id) => [id, !allCollapsed])),
      };
      return $.evolve({ collapsed }).run(persistView($.props, { ...$.model, collapsed }));
    },
    ToggledFile: ($, { id }) => {
      const path = activeFiles($.model).find((file) => file.id === id)?.patch.path;
      // A file whose patch is still pending shows collapsed; pressing it opens it once read.
      const pending = $.model.lazy && path !== undefined && !hasPatch($.model.filePatches[path]);
      const collapsed = { ...$.model.collapsed, [id]: pending ? false : !isCollapsed($.model, id) };
      const requests = pending ? requestPatches($.props, $.model, [path]) : null;
      return $.evolve({
        collapsed,
        ...(requests ? { filePatches: requests.filePatches } : {}),
      }).run(...(requests?.commands ?? []), persistView($.props, { ...$.model, collapsed }));
    },
    ToggledAllFolders: ($, { folded }) =>
      $.evolve({
        collapsedFolders: folded
          ? Object.fromEntries(
              buildTreeRows(shownFiles($.model).visible, {}).flatMap((row) =>
                row.kind === "folder" ? [[row.path, true] as const] : [],
              ),
            )
          : {},
      }),
    ToggledFolder: ($, { path }) =>
      $.evolve({ collapsedFolders: (prev) => ({ ...prev, [path]: !prev[path] }) }),
    PressedTreeFile: ($, { id }) => {
      const path = activeFiles($.model).find((file) => file.id === id)?.patch.path;
      const requests = requestPatches($.props, $.model, path === undefined ? [] : [path]);
      const collapsed = { ...$.model.collapsed, [id]: false };
      return $.evolve({
        collapsed,
        filePatches: requests.filePatches,
        jump: { key: id, id: ($.model.jump?.id ?? 0) + 1 },
      }).run(...requests.commands, persistView($.props, { ...$.model, collapsed }));
    },
    PressedCopyPath: ($, { path }) =>
      $.evolve({ copiedPath: path }).run(CopyText.make({ text: path })),
    PressedOpenFile: ($, { path }) => $.emit(DiffPanelEvents.RequestedOpenFile({ path })),
    PressedCommentGutter: ($, { fileId, path, start, end }) =>
      $.evolve({ commentDraft: { fileId, path, start, end, text: "" } }),
    UpdatedComment: ($, { text }) =>
      $.evolve({
        commentDraft: (draft) => (draft === null ? null : { ...draft, text }),
      }),
    PressedCancelComment: ($) => $.evolve({ commentDraft: null }),
    OpenedHeaderMenu: ($, menu) =>
      $.evolve({ headerMenu: menu, openWithOpen: false }).run(
        ...nativeMenu(
          nativeFileMenuItems(
            headerMenuItemsFor($.model, messagesFor($.reads.i18n.locale)),
            $.model.editors,
          ),
          menu,
          (value) =>
            value === null
              ? DiffPanelMessage.DismissedHeaderMenu()
              : DiffPanelMessage.PickedHeaderMenuItem({ value }),
        ),
      ),
    DismissedHeaderMenu: ($) => $.evolve({ headerMenu: null, openWithOpen: false }),
    OpenedOpenWithMenu: ($) => $.evolve({ openWithOpen: true }),
    DismissedOpenWithMenu: ($) => $.evolve({ openWithOpen: false }),
    ChangedFileActions: ($, { editors, revealKind }) => $.evolve({ editors, revealKind }),
    PickedHeaderMenuItem: ($, { value }) => {
      const menu = $.model.headerMenu;
      if (menu === null) return $;
      const step = $.evolve({ headerMenu: null, openWithOpen: false });
      const editor =
        value === "open" || value === "reveal-in-folder"
          ? ("file-manager" as const)
          : $.model.editors.find((id) => `editor:${id}` === value);
      if (editor === undefined) return step;
      return step.run(
        OpenFileInEditor.make({
          cwd: $.props.cwd,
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
    PressedRemoveComment: ($, { id }) =>
      $.evolve({ comments: $.model.comments.filter((comment) => comment.id !== id) }),
    SubmittedComment: ($) => {
      const draft = $.model.commentDraft;
      if (draft === null || draft.text.trim().length === 0) return $;
      const lines = draft.start === draft.end ? `L${draft.start}` : `L${draft.start}-L${draft.end}`;
      const id = ($.model.comments.at(-1)?.id ?? 0) + 1;
      return $.evolve({
        commentDraft: null,
        comments: [...$.model.comments, { ...draft, text: draft.text.trim(), id }],
      }).emit(
        DiffPanelEvents.SubmittedReviewComment({
          text: `${draft.path}:${lines}\n${draft.text.trim()}`,
        }),
      );
    },
  },
  subscriptions: ({ props }) => [
    Subscription.make("cwd", props.cwd, (cwd) =>
      Stream.make(DiffPanelMessage.ObservedCwd({ cwd })),
    ),
    ...(props.revealRequest
      ? [
          Subscription.make(
            `reveal-${props.revealRequest.requestId}`,
            Stream.make(
              DiffPanelMessage.RequestedRevealFile({
                path: props.revealRequest.path,
                scope: props.revealRequest.scope,
              }),
            ),
          ),
        ]
      : []),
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
            })),
            Stream.changesWith(
              (a, b) =>
                a.wordWrap === b.wordWrap &&
                a.ignoreWhitespace === b.ignoreWhitespace &&
                a.timestampFormat === b.timestampFormat,
            ),
            Stream.map((settings) => DiffPanelMessage.ChangedDiffSettings(settings)),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const props = h.props;
    const wrap = model.wrapOverride ?? model.wordWrap;
    const m = messagesFor(h.reads.i18n.locale);
    const { all, inRepository, visible } = shownFiles(model);
    const repositories = [
      ...new Set(all.flatMap((file) => (file.patch.repository ? [file.patch.repository] : []))),
    ];
    const testCount = inRepository.filter((file) => isTestChangedFile(file.patch.path)).length;
    const additions = visible.reduce((sum, file) => sum + file.patch.additions, 0);
    const deletions = visible.reduce((sum, file) => sum + file.patch.deletions, 0);
    const allCollapsed = visible.length > 0 && visible.every((file) => isCollapsed(model, file.id));
    const latestTurn = latestTurnOf(props, model);
    const label = scopeLabel(model.scope, latestTurn, model.commits, m);
    const gitSource = gitSourceOf(model.scope);
    const turns = turnEntries(props, model);
    const commits = model.commits ?? [];
    const timestampFormat = model.timestampFormat as TimestampFormat;
    const latestValue = latestTurn > 0 ? `turn:${latestTurn}` : null;
    const topItems = [
      { value: "branch", label: m(msg("Changes")) },
      { value: "unstaged", label: m(msg("Uncommitted")) },
      ...(latestValue === null ? [] : [{ value: latestValue, label: m(msg("Latest turn")) }]),
      // apps/web reaches one tool call's diff from the timeline; here the thread's edits list.
      ...(props.timelineFiles.length > 0
        ? [{ value: "tool-calls", label: m(msg("Tool calls")) }]
        : []),
    ];
    const scopeItems = [
      ...topItems.map((item) => ({ ...item, checked: item.value === model.scope })),
      ...(turns.length > 0 ? [{ value: "submenu:turns", label: m(msg("Turn")) }] : []),
      { value: "submenu:commits", label: m(msg("Commits")) },
    ];
    const turnItems = turns.map((turn) => ({
      value: `turn:${turn.count}`,
      label: m(msg("Turn {count}", { count: turn.count })),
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
      value.startsWith("submenu:") ? undefined : DiffPanelMessage.PickedScope({ scope: value });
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
            .attr("aria-label", m(msg("Diff scope: {scope}", { scope: label })))
            .attr("data-workspace-focus-default", "")
            .class("max-w-full")
            .children(
              h.span.class("truncate").children(label),
              lucideIcon(h, ChevronDown, "size-3.5 shrink-0 opacity-70"),
            ),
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
              turns.length > 0
                ? Menu.Root(h, {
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
                          m(msg("Turn", { $context: "agent turn" })),
                          Menu.SubmenuChevron(h),
                        ),
                        Menu.Popup(h, submenu)
                          .class("max-h-80")
                          .children(
                            submenu.radioGroup(h.div).children(
                              turns.map((turn) =>
                                Menu.RadioItem(h, submenu, { value: `turn:${turn.count}` })
                                  .key(String(turn.count))
                                  .children(
                                    h.span
                                      .class("flex w-full items-center gap-2")
                                      .children(
                                        h.span.children(
                                          m(msg("Turn {count}", { count: turn.count })),
                                        ),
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
                  })
                : null,
              Menu.Root(h, {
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
                    Menu.Popup(h, submenu)
                      .class("max-h-80 max-w-96")
                      .children(
                        commits.length === 0
                          ? h.div
                              .class("px-2 py-1.5 text-muted-foreground text-xs")
                              .children(
                                model.commits === null
                                  ? m(msg("Loading commits..."))
                                  : m(msg("No commits on this branch.")),
                              )
                          : submenu.radioGroup(h.div).children(
                              commits.map((commit) =>
                                Menu.RadioItem(h, submenu, { value: `commit:${commit.sha}` })
                                  .key(commit.sha)
                                  .attr("title", commit.subject)
                                  .children(
                                    h.span.class("flex w-full min-w-0 items-center gap-3").children(
                                      h.span
                                        .class("min-w-0 flex-1 truncate")
                                        .children(commit.subject),
                                      h.span
                                        .class(
                                          "shrink-0 text-xs tabular-nums text-muted-foreground",
                                        )
                                        .children(
                                          formatRelativeTimeLabel(commit.committedAt, undefined, m),
                                        ),
                                      // apps/web's short SHA column; the subject names the item.
                                      h.span
                                        .attr("aria-hidden", "true")
                                        .class(
                                          "shrink-0 font-mono text-xs text-muted-foreground underline underline-offset-4",
                                        )
                                        .children(commit.sha.slice(0, 7)),
                                    ),
                                  ),
                              ),
                            ),
                      ),
                  ),
              }),
            ),
        ),
    });

    const refQuery = model.refQuery.trim().toLocaleLowerCase();
    // apps/web leaves the compared head out of its own targets.
    const refs = (model.refs ?? []).filter(
      (choice) =>
        choice.local !== model.headRef &&
        (refQuery.length === 0 ||
          [choice.label, choice.local ?? "", choice.remote ?? ""].some((name) =>
            name.toLocaleLowerCase().includes(refQuery),
          )),
    );
    /** The ref a choice compares against: the remote one when it is the picked target. */
    const choiceRef = (choice: DiffQueries.BaseRefChoice) =>
      choice.remote !== null && choice.remote === model.baseOverride
        ? choice.remote
        : (choice.local ?? choice.remote ?? choice.id);
    const automatic = m(msg("Automatic", { $context: "compare against the default base ref" }));
    const baseLabel = model.baseOverride || model.baseRef || automatic;
    const headLabel = model.headRef ?? "HEAD";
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
              h.span.class("block min-w-0 truncate").children(text),
            ),
          choice !== null && choice.local !== null && choice.remote !== null
            ? h.div.class("flex justify-end").children(
                Switch(h, {
                  checked: ref === choice.remote,
                  label: m(msg("Use remote version of {ref}", { ref: choice.label })),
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
      model.scope === "branch" && gitSource !== null
        ? h.div
            .attr(
              "aria-label",
              m(msg("Comparing {head} against {base}", { head: headLabel, base: baseLabel })),
            )
            .class(
              "flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground",
            )
            .children(
              // Too narrow for both refs, the target stays readable and the head drops.
              WithTooltip(h, tips, {
                id: "refs",
                label: `${headLabel} → ${baseLabel}`,
                trigger: (tooltip) =>
                  tooltip
                    .trigger(h.button)
                    .attr("type", "button")
                    .attr("tabindex", "-1")
                    .class(
                      "flex min-w-[min(3rem,calc(100%-2.75rem))] cursor-default items-center gap-2 overflow-hidden outline-none @max-[20rem]/diff-refs:hidden",
                    )
                    .children(
                      h.span.class("min-w-0 max-w-48 truncate").children(headLabel),
                      lucideIcon(h, ArrowRight, "size-3.5 shrink-0 opacity-70"),
                    ),
              }),
              WithTooltip(h, tips, {
                id: "refs-narrow",
                label: `${headLabel} → ${baseLabel}`,
                trigger: (tooltip) =>
                  tooltip
                    .trigger(h.button)
                    .attr("type", "button")
                    .attr("tabindex", "-1")
                    .attr("aria-hidden", "true")
                    .class("hidden cursor-default outline-none @max-[20rem]/diff-refs:inline")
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
                        m(msg("Change comparison target. Currently {base}", { base: baseLabel })),
                      )
                      .class("min-w-9 max-w-48 shrink-0")
                      .children(
                        h.span.class("min-w-0 truncate").children(baseLabel),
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
                            .attr("aria-label", m(msg("Search refs")))
                            .attr("placeholder", m(msg("Search refs..."))),
                        ),
                        // apps/web's column heads: the branch, then whether to use its remote copy.
                        h.div
                          .class(
                            "grid shrink-0 grid-cols-[minmax(0,1fr)_2rem] items-center border-b border-border/70 ps-8 pe-2 pt-2 pb-1.5 font-medium text-[0.625rem] text-muted-foreground uppercase tracking-wide",
                          )
                          .children(
                            h.span.children(m(msg("Branch", { $context: "git branch" }))),
                            h.span
                              .class("text-right")
                              .children(m(msg("Remote", { $context: "git remote" }))),
                          ),
                        h.div
                          .class("max-h-64 overflow-y-auto p-1")
                          .children(
                            automatic.toLowerCase().includes(model.refQuery.trim().toLowerCase())
                              ? refItem("", automatic)
                              : null,
                            model.refs === null
                              ? h.div
                                  .class(
                                    "flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground",
                                  )
                                  .children(Spinner(h, { size: 11 }), m(msg("Loading refs…")))
                              : refs.length === 0
                                ? h.div
                                    .class("px-2 py-1.5 text-xs text-muted-foreground")
                                    .children(m(msg("No matching refs.")))
                                : refs
                                    .slice(0, 200)
                                    .map((choice) =>
                                      refItem(choiceRef(choice), choice.label, choice),
                                    ),
                          ),
                      ],
                    }),
                  ),
              }),
            )
        : null;

    const repositoryLabel = model.repository || m(msg("All repositories"));
    const repositoryItems = [
      { value: "", label: m(msg("All repositories")) },
      ...repositories.map((name) => ({ value: name, label: name })),
    ].map((item) => ({ ...item, checked: item.value === model.repository }));
    // apps/web's repository dropdown: a radio menu on a ghost trigger, like the scope menu.
    const repositoryMenu =
      repositories.length > 1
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
                  element: menu.trigger({ element: h.button }),
                })
                  .attr("aria-label", m(msg("Repository: {name}", { name: repositoryLabel })))
                  .class("min-w-14 max-w-48 shrink")
                  .children(
                    h.span.class("truncate").children(repositoryLabel),
                    lucideIcon(h, ChevronDown, "size-3.5 shrink-0 opacity-70"),
                  ),
                Menu.Popup(h, menu)
                  .class("max-h-80 max-w-72")
                  .children(
                    menu.radioGroup(h.div).children(
                      repositoryItems.map((item) =>
                        Menu.RadioItem(h, menu, { value: item.value })
                          .key(item.value || "all")
                          .children(h.span.class("min-w-0 truncate").children(item.label)),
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
    const layoutItem = (diffStyle: "unified" | "split", label: string, icon: LucideIconNode) =>
      Toggle(h, {
        pressed: model.preferences.diffStyle === diffStyle,
        onPressedChange: () => DiffPanelMessage.PickedLayout({ diffStyle }),
        variant: "segmented",
        size: "xs",
      })
        .attr("aria-label", label)
        .class("px-2.5")
        .children(lucideIcon(h, icon, "size-3.5"));

    // apps/web's DiffPanel header as the right panel draws it (inline mode).
    // One tooltip group for the toolbar, as apps/web's shared tooltip.
    const header = Tooltip.Provider(h, {
      key: "header-tips",
      props: {},
      view: () =>
        h.div
          .class(
            "@container/diff-header mb-3 flex h-7 min-h-7 shrink-0 items-center justify-between gap-2 border-b border-b-transparent bg-background px-2",
          )
          .children(
            h.div
              .class("@container/diff-refs flex min-w-0 flex-1 items-center gap-3")
              .children(scopeMenu, repositoryMenu, basePicker),
            h.div.class("flex shrink-0 items-center gap-1").children(
              visible.length > 0
                ? h.span
                    .attr("role", "group")
                    .attr(
                      "aria-label",
                      m(
                        msg("{additions} additions, {deletions} deletions", {
                          additions,
                          deletions,
                        }),
                      ),
                    )
                    .class(
                      "mr-1 inline-flex items-center gap-1 align-middle text-[11px] tabular-nums",
                    )
                    .children(
                      h.span
                        .attr("aria-hidden", "true")
                        .class("font-mono text-diff-addition-foreground")
                        .children(`+${compactCount(additions)}`),
                      h.span
                        .attr("aria-hidden", "true")
                        .class("font-mono text-diff-deletion-foreground")
                        .children(`-${compactCount(deletions)}`),
                    )
                : null,
              model.loading
                ? IconButton(h, tips, {
                    id: "refresh",
                    label: m(msg("Refreshing diff")),
                    tooltip: m(msg("Refreshing diff…")),
                    onPress: DiffPanelMessage.PressedRefresh(),
                    children: Spinner(h, { size: 14 }),
                  })
                : iconButton({
                    id: "refresh",
                    label: m(msg("Refresh diff")),
                    onPress: DiffPanelMessage.PressedRefresh(),
                    icon: RefreshCw,
                  }),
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
                .class("flex w-fit shrink-0 items-center gap-0.5 rounded-lg bg-input/40 p-0.5")
                .children(
                  layoutItem("unified", m(msg("Stacked diff view")), Rows3),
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
                label: ignoreWhitespaceOf(model)
                  ? m(msg("Show whitespace changes"))
                  : m(msg("Hide whitespace changes")),
                pressed: ignoreWhitespaceOf(model),
                onToggle: DiffPanelMessage.ToggledWhitespace(),
                icon: Pilcrow,
              }),
              testCount > 0
                ? toggle({
                    id: "tests",
                    label: m(msg("Hide test files")),
                    title: model.preferences.hideTestFiles
                      ? m(
                          msg(
                            "{count, plural, one {Show {count} hidden test file} other {Show {count} hidden test files}}",
                            { count: testCount },
                          ),
                        )
                      : m(msg("Hide test files")),
                    pressed: model.preferences.hideTestFiles,
                    onToggle: DiffPanelMessage.ToggledHideTests(),
                    icon: FlaskConicalOff,
                  })
                : null,
              all.length > 0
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

    const emptyState = (text: string) =>
      h.div
        .class(
          "flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70",
        )
        .children(text);

    const fileSection = (file: { readonly id: string; readonly patch: PatchFile }) => {
      const path = file.patch.path;
      const patchStatus = model.lazy ? model.filePatches[path] : undefined;
      // A lazy file without its patch yet shows collapsed, as apps/web's pending placeholder.
      const pending = model.lazy && !hasPatch(patchStatus);
      const collapsed = pending || isCollapsed(model, file.id);
      const draft = model.commentDraft?.fileId === file.id ? model.commentDraft : null;
      const kept = model.comments.filter((comment) => comment.path === path);
      // Repository files carry the repository name as a path prefix the server doesn't know.
      const contentsPath =
        file.patch.repository && path.startsWith(`${file.patch.repository}/`)
          ? path.slice(file.patch.repository.length + 1)
          : path;
      const openable = file.patch.changeType !== "deleted" && !file.patch.repository;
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
              openable
                ? DiffPanelMessage.OpenedHeaderMenu({ path: contentsPath, x, y })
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
                  collapsed
                    ? m(msg("Expand {path}", { path }))
                    : m(msg("Collapse {path}", { path })),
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
                    label: m(msg("Copy file path")),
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
                  msg("{additions} additions, {deletions} deletions", {
                    additions: file.patch.additions,
                    deletions: file.patch.deletions,
                  }),
                ),
              )
              .class(
                "inline-grid shrink-0 grid-cols-[4ch_4ch] gap-2 text-right align-middle tabular-nums",
              )
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class("font-mono text-diff-addition-foreground")
                  .children(`+${compactCount(file.patch.additions)}`),
                h.span
                  .attr("aria-hidden", "true")
                  .class("font-mono text-diff-deletion-foreground")
                  .children(`-${compactCount(file.patch.deletions)}`),
              ),
          ),
        collapsed
          ? null
          : h.div.children(
              draft
                ? h.form
                    .class("flex flex-col gap-2 border-b border-border bg-surface-raised p-2")
                    .on("submit", () => DiffPanelMessage.SubmittedComment())
                    .children(
                      h.span.class("font-mono text-[10px] text-muted-foreground").children(
                        draft.start === draft.end
                          ? m(msg("Comment on line {line}", { line: draft.start }))
                          : m(
                              msg("Comment on lines {start}-{end}", {
                                start: draft.start,
                                end: draft.end,
                              }),
                            ),
                      ),
                      Textarea(h, { size: "sm" })
                        .attr("aria-label", m(msg("Review comment")))
                        .attr("placeholder", m(msg("Leave a comment for the agent")))
                        .attr("rows", "3")
                        .value(draft.text)
                        .on("input", ({ value }) =>
                          DiffPanelMessage.UpdatedComment({ text: value }),
                        )
                        .on(
                          "keydown",
                          ({ key, meta, ctrl }) =>
                            key === "Enter" && (meta || ctrl)
                              ? DiffPanelMessage.SubmittedComment()
                              : key === "Escape"
                                ? DiffPanelMessage.PressedCancelComment()
                                : undefined,
                          { preventDefault: true },
                        ),
                      h.div.class("flex items-center justify-end gap-1.5").children(
                        h.span
                          .class("me-auto text-[10px] text-muted-foreground")
                          .children(m(msg("⌘/Ctrl Enter to send"))),
                        Button(h, {
                          variant: "ghost",
                          size: "xs",
                          onPress: DiffPanelMessage.PressedCancelComment(),
                        }).children(m(msg("Cancel"))),
                        Button(h, {
                          size: "xs",
                          onPress: DiffPanelMessage.SubmittedComment(),
                          disabled: draft.text.trim().length === 0,
                        }).children(m(msg("Add comment"))),
                      ),
                    )
                : null,
              kept.length === 0
                ? null
                : h.ul
                    .attr("aria-label", m(msg("Comments on {path}", { path })))
                    .class("flex flex-col border-b border-border")
                    .children(
                      kept.map((comment) =>
                        h.li
                          .key(String(comment.id))
                          .class(
                            "group/comment flex items-start gap-2 border-l-2 border-primary bg-surface-raised px-2 py-1.5 text-xs",
                          )
                          .children(
                            h.span
                              .class("shrink-0 font-mono text-[10px] text-muted-foreground")
                              .children(
                                comment.start === comment.end
                                  ? `L${comment.start}`
                                  : `L${comment.start}-L${comment.end}`,
                              ),
                            h.span
                              .class("min-w-0 flex-1 whitespace-pre-wrap break-words")
                              .children(comment.text),
                            Button(h, {
                              variant: "ghost",
                              size: "xs",
                              onPress: DiffPanelMessage.PressedRemoveComment({ id: comment.id }),
                            })
                              .class(
                                "opacity-0 group-hover/comment:opacity-100 focus-visible:opacity-100",
                              )
                              .children(m(msg("Dismiss"))),
                          ),
                      ),
                    ),
              h.div
                .key(
                  `${file.id}:${model.preferences.diffStyle}:${wrap}:${props.theme}:${file.patch.diffStr.length}`,
                )
                .class("t3-pierre-diff bg-background")
                .children(
                  // Plain-text stand-in until the highlighted diff renders; capped to keep the DOM small.
                  h.pre.class("sr-only").children(file.patch.diffStr.slice(0, 4000)),
                  h.div.onMount(
                    RenderExpandableReviewDiff({
                      fileName: path,
                      diffStr: file.patch.diffStr,
                      theme: props.theme,
                      diffStyle: model.preferences.diffStyle,
                      wrap: wrap,
                      commentable: props.threadId.length > 0,
                      emptyLabel: m(msg("No patch available for this file.")),
                      expand:
                        gitSource !== null && file.patch.reviewChangeType
                          ? {
                              cwd: props.cwd,
                              source: gitSource,
                              changeType: file.patch.reviewChangeType,
                              baseRef: model.baseRef,
                              headRef: model.headRef,
                              oldPath: file.patch.previousPath ?? contentsPath,
                              newPath: contentsPath,
                            }
                          : null,
                    }).pipe(
                      Mount.map((range: PierreLineRange) =>
                        DiffPanelMessage.PressedCommentGutter({
                          fileId: file.id,
                          path,
                          start: range.start,
                          end: range.end,
                        }),
                      ),
                    ),
                  ),
                ),
            ),
      );
    };

    // apps/web's DiffFileLoadingBoundary: header skeletons that read the next files when near.
    const remaining = model.lazy ? settledPatchCount(model) : null;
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
                  .children(
                    h.div
                      .class("flex h-8 items-center gap-2 px-2 pr-3")
                      .children(
                        h.div
                          .class("flex size-5 shrink-0 items-center justify-center")
                          .children(Skeleton(h).class("size-2.5")),
                        Skeleton(h).class("size-5 shrink-0"),
                        Skeleton(h).class("h-3 w-1/2 max-w-64 rounded-full"),
                        h.div
                          .class("ml-auto flex shrink-0 items-center gap-2")
                          .children(
                            Skeleton(h).class("h-3 w-5 rounded-full"),
                            Skeleton(h).class("h-3 w-5 rounded-full"),
                          ),
                      ),
                  ),
              ),
            )
        : null;

    const tree = buildTreeRows(visible, model.collapsedFolders);
    // apps/web's Pierre file tree: 24px rows, 18px a level, the file icon in the chevron's slot.
    const treeRow = (row: TreeRow) => {
      const indent = { paddingLeft: `${8 + row.depth * 18}px` };
      const rowClass =
        "flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
      if (row.kind === "folder") {
        const folded = model.collapsedFolders[row.path] === true;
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
      return PlainButton(h, { onPress: DiffPanelMessage.PressedTreeFile({ id: row.file!.id }) })
        .attr("role", "treeitem")
        .attr("title", row.path)
        .class(rowClass, "text-foreground")
        .style(indent)
        .children(
          FileTypeIcon(h, row.path, 16),
          // Pierre truncates a long name in the middle, keeping its extension, in its status color.
          middleTruncatedName(h, row.label, badgeColor),
          h.span.class("shrink-0 text-xs font-medium", badgeColor).children(badge),
        );
    };
    const folderPaths = buildTreeRows(visible, {}).flatMap((row) =>
      row.kind === "folder" ? [row.path] : [],
    );
    const anyFolded = folderPaths.some((path) => model.collapsedFolders[path] === true);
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
    const fileTree = h.aside
      .attr("aria-label", m(msg("{section} files", { section: label })))
      .class("relative flex min-h-0 shrink-0 flex-col border-l border-border")
      .style({ width: `${model.preferences.treeWidth}px` })
      .children(
        ResizeHandle(h, {
          edge: "left",
          label: m(msg("Resize Changes files")),
          value: model.preferences.treeWidth,
          min: 140,
          max: 480,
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

    const body =
      model.error !== null
        ? h.button
            .attr("type", "button")
            .class("p-4 text-left text-xs leading-relaxed text-destructive")
            .on("click", () => DiffPanelMessage.PressedRefresh())
            .children(m(msg("{error} Click to retry.", { error: model.error })))
        : props.cwd.length === 0
          ? Empty(h, {
              size: "compact",
              title: m(msg("Diff unavailable")),
              description: m(msg("Diff is only available for server threads in Git repositories.")),
            })
          : model.loading && all.length === 0
            ? h.div
                .attr("role", "status")
                .class(
                  "flex flex-1 items-center justify-center gap-2 px-5 text-center text-xs text-muted-foreground",
                )
                .children(
                  Spinner(h, { size: 12 }),
                  model.scope === "unstaged"
                    ? m(msg("Loading uncommitted changes..."))
                    : model.scope.startsWith("turn:") || model.scope === "tool-calls"
                      ? m(msg("Loading checkpoint diff..."))
                      : model.scope.startsWith("commit:")
                        ? m(msg("Loading commit..."))
                        : m(msg("Loading changes...")),
                )
            : all.length === 0
              ? emptyState(
                  model.scope === "tool-calls"
                    ? m(msg("No file edits in this thread yet."))
                    : m(msg("No net changes in this selection.")),
                )
              : h.div.class("flex min-h-0 flex-1").children(
                  h.div.class("flex min-h-0 min-w-0 flex-1 flex-col").children(
                    model.incomplete || model.untrackedFailed
                      ? h.p
                          .class(
                            "shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground",
                          )
                          .children(
                            model.untrackedFailed
                              ? m(
                                  msg(
                                    "Showing tracked changes. Untracked changes could not be loaded. Refresh to retry.",
                                  ),
                                )
                              : m(msg("Showing tracked changes. Checking untracked files...")),
                          )
                      : null,
                    // A lazy diff reads every file's patch itself, so nothing is left out.
                    model.truncated && !model.lazy && !model.incomplete
                      ? h.div
                          .class(
                            "shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground",
                          )
                          .children(
                            gitSource !== null && model.fileStats
                              ? m(
                                  msg(
                                    "This preview exceeds the size limit. Changes shown are incomplete. Totals include all changes.",
                                  ),
                                )
                              : m(
                                  msg(
                                    "This preview exceeds the size limit. Changes shown are incomplete.",
                                  ),
                                ),
                          )
                      : null,
                    visible.length === 0
                      ? emptyState(m(msg("Only test files changed.")))
                      : VirtualList.Root(h, {
                          key: "files",
                          props: {
                            keys: visible.map((file) => file.id),
                            itemSize: 32,
                            initialCount: 24,
                            overscan: 4,
                            dataset: model.scope,
                            ...(model.jump === null
                              ? {}
                              : {
                                  scrollTo: {
                                    target: VirtualList.ScrollTarget.Key({ key: model.jump.key }),
                                    align: "start" as const,
                                    id: model.jump.id,
                                  },
                                }),
                          },
                          onEmit: ({ first, last, scrolling }) =>
                            DiffPanelMessage.ScrolledFiles({ first, last, scrolling }),
                          view: (virtualList) =>
                            VirtualList.Viewport(h, virtualList)
                              .attr("data-diff-scroll", "")
                              .class("flex-1")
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
                  ),
                  model.preferences.fileTreeOpen ? fileTree : null,
                );

    const headerMenu = model.headerMenu;
    const openWithEditors = model.editors.filter((id) => id !== "file-manager");
    const headerMenuItems = headerMenuItemsFor(model, m);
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
      headerMenu === null || headerMenuItems.length === 0 || isElectron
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
                .attr("aria-label", m(msg("{path} actions", { path: headerMenu.path })))
                .children(
                  headerMenuItems.map((item) =>
                    item.value === "open-with"
                      ? openWithMenu(menu)
                      : Menu.Item(h, menu, { value: item.value })
                          .key(item.value)
                          .children(
                            item.value === "open"
                              ? lucideIcon(h, Pencil, "size-4 opacity-80")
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

function activeFiles(
  model: DiffPanelModel,
): ReadonlyArray<{ readonly id: string; readonly patch: PatchFile }> {
  return model.files.map((patch) => ({ id: `${model.scope}:${patch.path}`, patch }));
}

export const DiffPanel = DiffPanelNoDeps.pipe(
  Component.provide([OpenFileInEditor.layer, ShowNativeMenu.layer]),
  Component.provide(
    Layer.mergeAll(LoadDiff.layer, LoadFilePatch.layer, LoadCommits.layer, LoadRefs.layer).pipe(
      Layer.provide(DiffQueries.layer),
    ),
  ),
);
