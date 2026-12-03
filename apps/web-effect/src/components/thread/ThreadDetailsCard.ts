import { Command, Component, Query, Subscription, UiSchema, type View } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { branchChangesStatusRevision } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  EDITORS,
  EditorId,
  EnvironmentId,
  GitStackedAction,
  NodeId,
  type ClientSettings,
  type ServerConfig as ServerConfigSchema,
  ProjectScript,
  ResolvedKeybindingsConfig,
  RunId,
  ThreadIssueLink,
  VcsStatusResult,
  ThreadId,
  WS_METHODS,
  type GitActionProgressEvent,
} from "@t3tools/contracts";
import { joinPath } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { projectScriptMenuLabel } from "@t3tools/shared/projectScriptsCopy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  ArrowRight,
  Bot,
  ChevronDown,
  CloudDownload,
  CloudUpload,
  CornerLeftUp,
  FileDiff,
  Folder,
  FolderGit2,
  GitBranchPlus,
  GitCommitHorizontal,
  GitFork,
  GitMerge,
  GripVertical,
  CircleDot,
  Github,
  MessagesSquare,
  MoreHorizontal,
  SlidersHorizontal,
  Square,
  SquareArrowOutUpRight,
  Unplug,
  Info,
  Laptop,
  Plus,
  type IconNode,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LivePreviewServers } from "../../queries/LivePreviewServers.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveThreadFacts } from "../../queries/LiveThreadFacts.ts";
import { LiveThreadRelations } from "../../queries/LiveThreadRelations.ts";
import { LiveVcsStatus } from "../../queries/LiveVcsStatus.ts";
import type { ClientError, RpcUnavailableError } from "../../services/Environments.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import {
  keybindingsOf,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../lib/keybindings.ts";
import { nextId } from "../../lib/clientIds.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { storedJson } from "../../lib/storage.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ProjectScriptItem } from "../../model.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as DiffQueries from "../panel/diffQueries.ts";
import * as T3Server from "../../services/T3Server.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import {
  ContextMenu,
  LucideIcon,
  Menu,
  PlainButton,
  Spinner,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { storedDiffSelection } from "../panel/diffSelection.ts";
import { PanelAsk } from "../panel/panelRequest.ts";
import { ScriptIcon } from "../settings/DataProjects.ts";
import { EditorIcon, MENU_EDITOR_ICON } from "../editorIcons.ts";
import {
  ThreadFacts,
  ThreadRelations,
  type LineageRow,
  type WorkflowMember,
  type WorkflowPhase,
} from "../../domain/thread/detailsData.ts";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  itemSettingsOf,
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
  setThreadDetailsItem,
  THREAD_DETAILS_BLOCKS,
  THREAD_DETAILS_ITEMS,
  type ThreadDetailsBlock,
  type ThreadDetailsBlockId,
  ThreadDetailsItemSettings,
  type ThreadDetailsVisibility,
} from "./details/items.ts";
import { BranchMenu } from "./details/BranchMenu.ts";
import { RepositoryRow } from "./details/RepositoryRow.ts";
import { ServersSection } from "./details/ServersSection.ts";
import { DetailsPullRequest, DetailsPullRequestProps } from "./detailsPullRequest.ts";
import { DetailsScriptEditor, ScriptSettings } from "./detailsScriptEditor.ts";
import {
  HOVER_REVEAL,
  icon,
  ICON_ACTION,
  LABEL,
  moreIcon,
  ROW,
  SECTION,
  SECTION_RULE,
  SPLIT,
  SPLIT_DIVIDER,
  SPLIT_PRIMARY,
  SPLIT_SECONDARY,
  TONE_MUTED,
} from "./detailsStyles.ts";
import { GetGitAccess, type GitAccess } from "./gitAccess.ts";
import {
  defaultBranchDialog,
  GIT_ACTION_SUCCESS_VISIBLE_MS,
  GitProgress,
  gitProgressContent,
  GitSuccess,
  gitSuccessContent,
} from "./gitActionViews.ts";
import {
  createdChangeRequestTitle,
  defaultBranchDialogCopy,
  featureBranchUnavailableReason,
  gitMenuItems,
  gitMenuNotice,
  isDefaultBranchAction,
  resolveChanges,
  resolveQuickAction,
  VcsChanges,
  type GitQuickActionIcon,
} from "./vcs.ts";

// Opened only from the git actions; each loads on first use.
const CommitDialog = Component.lazy("CommitDialog", () =>
  import("../panel/CommitDialog.ts").then((module) => module.CommitDialog),
);
const PublishRepositoryDialog = Component.lazy("PublishRepositoryDialog", () =>
  import("./PublishRepositoryDialog.ts").then((module) => module.PublishRepositoryDialog),
);

// apps/web ThreadDetailsPanel, OpenInPicker, ProjectScriptsControl, BranchToolbar,
// ThreadDetailsThreadPrRows, GitActionsControl and ThreadRelationshipsPanel, drawn as one card.

// apps/web's preferred editor key, shared with Settings and the file preview.
const lastEditor = storedJson("t3code:last-editor", EditorId);
const OpenMenu = Schema.NullOr(Schema.Literals(["editor", "scripts", "branch", "git", "lineage"]));
const GitMenuAction = Schema.Literals(["commit", "push", "create_pr"]);
const QuickAction = Schema.Literals([
  "commit",
  "push",
  "create_pr",
  "commit_push",
  "commit_push_pr",
  "pull",
  "init",
  "publish",
]);

/** One git run: a stacked action (commit, push, change request) or a pull. */
const GitRun = Schema.Struct({
  action: Schema.Union([GitStackedAction, Schema.Literal("pull")]),
  /** Empty lets the server write the message. */
  commitMessage: Schema.String,
  featureBranch: Schema.Boolean,
  /** The branch the user confirmed; the server refuses if the checkout moved off it. */
  expectedBranch: Schema.NullOr(Schema.String),
  filePaths: Schema.NullOr(Schema.Array(Schema.String)),
});
type GitRun = typeof GitRun.Type;

/** apps/web PendingDefaultBranchAction: a push or change request on the default branch, held for a yes. */
const PendingDefaultBranch = Schema.Struct({
  run: GitRun,
  branch: Schema.String,
  includesCommit: Schema.Boolean,
});

export const ThreadDetailsCardProps = Schema.Struct({
  /** False while its thread stays mounted but hidden: it takes no document keys. */
  onScreen: Schema.optional(Schema.Boolean),
  /**
   * Null for a new-thread draft: the card shows the folder's workspace and git rows, and leaves
   * out what only a thread has (pull requests, issues, lineage, servers, automations).
   */
  threadId: Schema.NullOr(ThreadId),
  environmentId: EnvironmentId,
  /** The folder the thread works in: its worktree, else the project's root. */
  cwd: Schema.String,
  environmentLabel: Schema.String,
  scripts: Schema.Array(ProjectScriptItem),
  /** The find bar is open above it, so the card steps down below the bar. */
  belowFind: Schema.Boolean,
  /** Opened as apps/web's popover, 8px under the header rather than beside the chat lane. */
  popover: Schema.optional(Schema.Boolean),
  /** The thread's branch as the app knows it, shown until git status answers. */
  branch: Schema.NullOr(Schema.String),
  /** The thread's own worktree, which names the run context as apps/web does. */
  worktreePath: Schema.NullOr(Schema.String),
});

export const ThreadDetailsCardMessage = UiSchema.TaggedEnum({
  /** Git status for the folder stored a new result. */
  ReceivedStatus: {},
  ReceivedScriptSettings: { settings: ScriptSettings },
  LoadedBranchChanges: { changes: Schema.NullOr(VcsChanges) },
  RequestedMenu: { menu: OpenMenu },
  PickedEditor: { editor: EditorId },
  PressedOpenInEditor: {},
  PressedRunScript: { id: Schema.String },
  PressedAddScript: {},
  ClosedScriptEditor: {},
  SwitchedBranch: { refName: Schema.String },
  CreatedBranch: { refName: Schema.String },
  PressedQuickAction: { action: QuickAction },
  PickedGitAction: { action: GitMenuAction },
  ClosedCommitDialog: {},
  RequestedCommit: {
    message: Schema.String,
    featureBranch: Schema.Boolean,
    filePaths: Schema.NullOr(Schema.Array(Schema.String)),
  },
  RequestedOpenChangedFile: { path: Schema.String },
  PressedPublishRepository: {},
  ClosedPublishDialog: {},
  PressedAbortDefaultBranch: {},
  PressedContinueDefaultBranch: { featureBranch: Schema.Boolean },
  /** A git run reported progress; its first report comes as it starts. */
  ProgressedGitAction: { progress: GitProgress },
  SucceededGitAction: { success: GitSuccess },
  FailedGitAction: { pull: Schema.Boolean, message: Schema.String },
  ExpiredGitSuccess: { id: Schema.Number },
  PressedChanges: {},
  ToggledPullRequests: {},
  ToggledLineageGroup: { group: Schema.String },
  PressedShowMoreLineage: { group: Schema.String },
  PressedLineageRow: { threadId: ThreadId },
  PressedSideChatRow: { threadId: ThreadId },
  CompletedAction: {},
  FailedAction: { message: Schema.String },
  RequestedComposerInsert: { text: Schema.String },
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
  OpenedItemsMenu: { x: Schema.Number, y: Schema.Number },
  ClosedItemsMenu: {},
  ToggledItem: { id: Schema.String, visible: Schema.Boolean },
  PressedResetItems: {},
  StartedBlockDrag: { id: Schema.String },
  EndedBlockDrag: {},
  EnteredBlockDrop: { id: Schema.String },
  LeftBlockDrop: { id: Schema.String },
  /** A block dropped on `target`, or moved one place by the keyboard on its grip. */
  MovedBlock: { id: Schema.String, target: Schema.String },
  ToggledWorkflow: { threadId: ThreadId },
  ToggledPhase: { key: Schema.String, open: Schema.Boolean },
  PressedMergeBack: {},
  PressedDisconnect: {},
  PressedStopSubagent: { threadId: ThreadId },
  PressedStopWorkflow: { threadId: ThreadId },
  CompletedLineageAction: { openThreadId: Schema.NullOr(ThreadId) },
  FailedLineageAction: { message: Schema.String },
  ToggledIssues: {},
  PressedIssue: { link: ThreadIssueLink, external: Schema.Boolean },
  RequestedShowPreview: { tabId: Schema.String },
});
type ThreadDetailsCardMessage = typeof ThreadDetailsCardMessage.Type;

export const ThreadDetailsCardEvents = UiSchema.TaggedEnum({
  RequestedOpenChanges: {},
  RequestedRunScript: { command: Schema.String },
  RequestedOpenThread: { threadId: ThreadId },
  /** A side chat opens in the right panel, as apps/web's details card opens it. */
  RequestedOpenSideChat: { threadId: ThreadId },
  FailedAction: { message: Schema.String },
  RequestedComposerInsert: { text: Schema.String },
  /** A server opened in a browser tab of this thread; the right panel should show that tab. */
  RequestedShowPreview: { tabId: Schema.String },
  /** A pull request or issue row: it opens in the right panel, or `url` in the browser. */
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
});

/** The branch diff is slow on a big branch, so it fills the Changes totals in after status. */
export class LoadBranchChanges extends Command.Service<LoadBranchChanges>()(
  "t3/thread/LoadBranchChanges",
  {
    args: { environmentId: EnvironmentId, cwd: Schema.String, threadId: Schema.NullOr(ThreadId) },
    success: ThreadDetailsCardMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<DiffQueries.GitDiffQuery | Query.Cache>();
      const settings = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ environmentId, cwd, threadId }) =>
        Effect.gen(function* () {
          // The Diff panel's base and whitespace setting, so both read one comparison.
          const selection =
            threadId === null ? Option.none() : yield* storedDiffSelection(threadId).get;
          const client = yield* Stream.runHead(settings.clientSettings);
          // The panel's own cache entry, so opening it after the card paints at once.
          return yield* DiffQueries.branchDiffTotals({
            environmentId,
            cwd,
            baseRef: Option.match(selection, {
              onNone: () => "",
              onSome: (value) => value.baseRef,
            }),
            ignoreWhitespace: Option.match(client, {
              onNone: () => true,
              onSome: (value) => value.diffIgnoreWhitespace,
            }),
          });
        }).pipe(
          Effect.provideContext(context),
          Effect.orElseSucceed(() => null),
          Effect.map((changes) => ThreadDetailsCardMessage.LoadedBranchChanges({ changes })),
        );
    }),
  );
}

class RefreshVcsStatus extends Command.Service<RefreshVcsStatus>()("t3/thread/RefreshVcsStatus", {
  args: { cwd: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ cwd }) => api.refreshVcsStatus(cwd).pipe(Effect.as(Component.noop));
    }),
  );
}

type ProgressFold = {
  readonly label: string | null;
  readonly phaseLabel: string | null;
  readonly hookName: string | null;
  readonly output: string | null;
  readonly phaseStartedAt: number;
  readonly hookStartedAt: number | null;
};

const progressOf = (fold: ProgressFold) =>
  ThreadDetailsCardMessage.ProgressedGitAction({
    progress: {
      label: fold.label,
      hookName: fold.hookName,
      output: fold.output,
      startedAt: fold.hookStartedAt ?? fold.phaseStartedAt,
      pull: false,
    },
  });

/** client-runtime applyVcsActionProgressEvent, read into the row's progress and outcome. */
function foldProgress(
  fold: ProgressFold,
  event: GitActionProgressEvent,
  now: number,
): readonly [ProgressFold, ReadonlyArray<ThreadDetailsCardMessage>] {
  const next = (state: ProgressFold) => [state, [progressOf(state)]] as const;
  switch (event.kind) {
    case "action_started":
      return next({
        ...fold,
        phaseStartedAt: now,
        hookName: null,
        hookStartedAt: null,
        output: null,
      });
    case "phase_started":
      return next({
        ...fold,
        label: event.label,
        phaseLabel: event.label,
        phaseStartedAt: now,
        hookName: null,
        hookStartedAt: null,
        output: null,
      });
    case "hook_started":
      return next({ ...fold, hookName: event.hookName, hookStartedAt: now, output: null });
    case "hook_output":
      return next({ ...fold, output: event.text });
    case "hook_finished":
      return next({
        ...fold,
        label: fold.phaseLabel,
        hookName: null,
        hookStartedAt: null,
        output: null,
      });
    case "action_finished":
      return [
        fold,
        [
          ThreadDetailsCardMessage.SucceededGitAction({
            success: {
              _tag: "Action",
              title: event.result.toast.title,
              description: event.result.toast.description ?? null,
              createdChangeRequest: event.result.pr.status === "created",
            },
          }),
        ],
      ];
    case "action_failed":
      return [
        fold,
        [ThreadDetailsCardMessage.FailedGitAction({ pull: false, message: event.message })],
      ];
  }
}

/** apps/web useGitStackedAction and useVcsPullAction: runs one git action, reporting as it goes. */
export class RunGitAction extends Command.Service<RunGitAction>()("t3/thread/RunGitAction", {
  args: { cwd: Schema.String, threadId: Schema.NullOr(ThreadId), run: GitRun },
  success: ThreadDetailsCardMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      return ({ cwd, threadId, run }) => {
        const pull = run.action === "pull";
        return Stream.unwrap(
          Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis;
            const started = Stream.succeed(
              ThreadDetailsCardMessage.ProgressedGitAction({
                progress: { label: null, hookName: null, output: null, startedAt, pull },
              }),
            );
            const client = yield* rpc.client;
            const action = run.action;
            if (action === "pull") {
              return Stream.concat(
                started,
                Stream.fromEffect(
                  client[WS_METHODS.vcsPull]({ cwd }).pipe(
                    Effect.map((result) =>
                      ThreadDetailsCardMessage.SucceededGitAction({
                        success: {
                          _tag: "Pull",
                          pulled: result.status === "pulled",
                          refName: result.refName,
                          upstreamRef: result.upstreamRef,
                        },
                      }),
                    ),
                  ),
                ),
              );
            }
            const actionId = yield* nextId("git-action");
            let ended = false;
            const events = client[WS_METHODS.gitRunStackedAction]({
              actionId,
              cwd,
              action,
              ...(run.commitMessage.length > 0 ? { commitMessage: run.commitMessage } : {}),
              ...(run.featureBranch ? { featureBranch: true } : {}),
              ...(run.expectedBranch === null ? {} : { expectedBranch: run.expectedBranch }),
              ...(run.filePaths === null || run.filePaths.length === 0
                ? {}
                : { filePaths: run.filePaths }),
              ...(threadId === null ? {} : { threadId }),
            }).pipe(
              Stream.filter((event) => event.actionId === actionId),
              Stream.takeUntil(
                (event) => event.kind === "action_finished" || event.kind === "action_failed",
              ),
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (event.kind === "action_finished" || event.kind === "action_failed") {
                    ended = true;
                  }
                }),
              ),
              Stream.mapEffect((event) =>
                Effect.map(Clock.currentTimeMillis, (now) => [event, now] as const),
              ),
              Stream.mapAccum(
                (): ProgressFold => ({
                  label: null,
                  phaseLabel: null,
                  hookName: null,
                  output: null,
                  phaseStartedAt: startedAt,
                  hookStartedAt: null,
                }),
                (fold, [event, now]) => foldProgress(fold, event, now),
              ),
            );
            const missingEnd = Stream.suspend(() =>
              ended
                ? Stream.empty
                : Stream.succeed(
                    // An empty message shows apps/web's "An error occurred." fallback.
                    ThreadDetailsCardMessage.FailedGitAction({ pull: false, message: "" }),
                  ),
            );
            return Stream.concat(Stream.concat(started, events), missingEnd);
          }),
        ).pipe(
          Stream.catch((cause) =>
            Stream.succeed(
              ThreadDetailsCardMessage.FailedGitAction({ pull, message: failureReason(cause) }),
            ),
          ),
        );
      };
    }),
  );
}

/** Ends the inline success after apps/web's GIT_ACTION_SUCCESS_VISIBLE_MS. */
class ExpireGitSuccess extends Command.Service<ExpireGitSuccess>()("t3/thread/ExpireGitSuccess", {
  args: { id: Schema.Number },
  success: ThreadDetailsCardMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ id }) =>
      Effect.sleep(GIT_ACTION_SUCCESS_VISIBLE_MS).pipe(
        Effect.as(ThreadDetailsCardMessage.ExpiredGitSuccess({ id })),
      ),
    ),
  );
}

class RunVcsAction extends Command.Service<RunVcsAction>()("t3/thread/RunVcsAction", {
  args: {
    cwd: Schema.String,
    threadId: Schema.NullOr(ThreadId),
    action: Schema.Union([
      Schema.TaggedStruct("switch", { refName: Schema.String }),
      Schema.TaggedStruct("create", { refName: Schema.String }),
      Schema.TaggedStruct("init", {}),
      /** Opens `path` (a changed file), else the folder itself. */
      Schema.TaggedStruct("open", { editor: EditorId, path: Schema.NullOr(Schema.String) }),
    ]),
  },
  success: ThreadDetailsCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      const api = yield* ThreadApi.ThreadApi;
      return ({ cwd, threadId, action }) =>
        (action._tag === "init"
          ? api
              .runGitAction({ cwd, threadId, action: "init" })
              .pipe(Effect.mapError(ThreadApi.threadApiErrorText))
          : action._tag === "open"
            ? api
                .openInEditor({ cwd: action.path ?? cwd, editor: action.editor })
                .pipe(Effect.mapError((error) => `${error.message}: ${String(error.cause)}`))
            : (action._tag === "switch"
                ? server.switchVcsRef({ cwd, refName: action.refName })
                : server.createVcsRef({ cwd, refName: action.refName })
              ).pipe(Effect.mapError(T3Server.t3ServerErrorText))
        ).pipe(
          Effect.match({
            onSuccess: () => ThreadDetailsCardMessage.CompletedAction(),
            onFailure: (message) => ThreadDetailsCardMessage.FailedAction({ message }),
          }),
        );
    }),
  );
}

// Both read helpers most threads never need (scheduled tasks, usage limits), so each loads on
// its own chunk when its section first shows.
const AutomationsSection = Component.lazy("ThreadDetailsAutomations", () =>
  import("./details/AutomationsSection.ts").then((module) => module.AutomationsSection),
);
const UsageSection = Component.lazy("ThreadDetailsUsage", () =>
  import("./details/UsageSection.ts").then((module) => module.UsageSection),
);
const MachineLoadSection = Component.lazy("ThreadDetailsMachineLoad", () =>
  import("./details/MachineLoadSection.ts").then((module) => module.MachineLoadSection),
);

export class UpdateItemSettings extends Command.Service<UpdateItemSettings>()(
  "t3/thread/details/UpdateItemSettings",
  { args: { patch: Schema.Record(Schema.String, Schema.Unknown) }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ patch }) => core.updateClientSettings(patch).pipe(Effect.as(Component.noop));
    }),
  );
}

const LineageActionArgs = Schema.Union([
  Schema.TaggedStruct("mergeBack", { targetThreadId: ThreadId, runId: RunId }),
  Schema.TaggedStruct("stopSession", {}),
  Schema.TaggedStruct("stopSubagent", { threadId: ThreadId, subagentId: NodeId }),
  Schema.TaggedStruct("stopWorkflow", { threadId: ThreadId, subagentId: NodeId }),
]);

class RunLineageAction extends Command.Service<RunLineageAction>()(
  "t3/thread/details/RunLineageAction",
  {
    args: { threadId: ThreadId, action: LineageActionArgs },
    success: ThreadDetailsCardMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, action }) =>
        api
          .runLineageAction(
            action._tag === "mergeBack"
              ? { ...action, threadId }
              : action._tag === "stopSession"
                ? { _tag: "stopSession", threadId }
                : action,
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                ThreadDetailsCardMessage.CompletedLineageAction({
                  openThreadId: action._tag === "mergeBack" ? action.targetThreadId : null,
                }),
              onFailure: (error) =>
                ThreadDetailsCardMessage.FailedLineageAction({ message: error.message }),
            }),
          );
    }),
  );
}

/** apps/web editorLabelForPlatform: the file manager is named for the platform. */
function editorLabel(editor: EditorId, m: M) {
  if (editor !== "file-manager") {
    return (
      EDITORS.find((entry) => entry.id === editor)?.label ??
      m(msg({ context: "noun, a code editor app" })`Editor`)
    );
  }
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  if (isMacPlatform(platform)) return "Finder";
  if (/win/i.test(platform)) {
    return m(msg({ context: "the Windows file manager app" })`File Explorer`);
  }
  return m(msg({ context: "the Linux file manager app" })`Files`);
}

/** apps/web preferred editor: the last one picked while the server still offers it, else the first in EDITORS order. */
const preferredEditor = (editors: ReadonlyArray<EditorId>, picked: EditorId | null) =>
  picked !== null && editors.includes(picked)
    ? picked
    : (EDITORS.find((entry) => editors.includes(entry.id))?.id ?? null);

const ADD_SCRIPT = "\u0000add-script";
const LINEAGE_INITIAL_COUNT = 6;
const LINEAGE_PAGE_COUNT = 12;

type H = Html.H<ThreadDetailsCardMessage>;
type Model = typeof ThreadDetailsCardModel.Type;

const ThreadDetailsCardModel = Schema.Struct({
  branchChanges: Schema.NullOr(VcsChanges),
  /** The git status revision the branch diff was last loaded for. */
  branchChangesRevision: Schema.NullOr(Schema.String),
  scriptSettings: Schema.NullOr(ScriptSettings),
  menu: OpenMenu,
  /** The editor picked last; the server's config lists the ones it detected. */
  editor: Schema.NullOr(EditorId),
  pullRequestsExpanded: Schema.Boolean,
  /** Per lineage group: whether it is open (the previous agents start closed) and rows shown. */
  lineageOpen: Schema.Record(Schema.String, Schema.Boolean),
  lineageShown: Schema.Record(Schema.String, Schema.Number),
  scriptEditorOpen: Schema.Boolean,
  /** Where the right-click "Show in thread details" menu opened. */
  itemsMenu: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
  /** Workflow rows (by thread) and their phases (by `thread:index`) the user opened or closed. */
  workflowOpen: Schema.Record(Schema.String, Schema.Boolean),
  phaseOpen: Schema.Record(Schema.String, Schema.Boolean),
  /** The lineage action in flight: "merge", "detach" or the thread being stopped. */
  lineageBusy: Schema.NullOr(Schema.String),
  /** Commit opens the panel's commit dialog, as apps/web's git actions do. */
  commitOpen: Schema.Boolean,
  /** The message the commit dialog opens with: a failed commit's, offered again. */
  commitDraft: Schema.String,
  /** The message of the commit in flight, kept until it settles. */
  commitInFlight: Schema.NullOr(Schema.String),
  publishOpen: Schema.Boolean,
  pendingDefaultBranch: Schema.NullOr(PendingDefaultBranch),
  /** The git run in flight, as its last progress report left it. */
  gitProgress: Schema.NullOr(GitProgress),
  gitSuccess: Schema.NullOr(GitSuccess),
  /** Counts successes, so an older one's timer can't end a newer one. */
  gitSuccessId: Schema.Number,
  issuesExpanded: Schema.Boolean,
  /** The block being dragged by its grip, and the block it is over, for the drop line. */
  draggedBlock: Schema.NullOr(Schema.String),
  dropOver: Schema.NullOr(Schema.String),
});

const DEFAULT_ITEM_SETTINGS: ThreadDetailsItemSettings = {
  threadDetailsItems: {},
  threadDetailsOrder: [],
  threadDetailsUsageEnabled: false,
};

/** What the card's queries hold, beside the Model; until each answers, its empty value. */
interface Fetched {
  readonly status: VcsStatusResult | null;
  /** The status stream failed; `status` is still what it showed last. */
  readonly statusFailed: boolean;
  readonly editors: ReadonlyArray<EditorId>;
  /** The user's keymap; the defaults until the config answers. */
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly relations: ThreadRelations | null;
  readonly facts: ThreadFacts | null;
  /** apps/web's defaults until client settings answer. */
  readonly itemSettings: ThreadDetailsItemSettings;
}

/** The Model with what the queries hold, for the view and the helpers it calls. */
type Shown = Model & Fetched;

interface CardQueries {
  readonly vcs: AsyncResult.AsyncResult<VcsStatusResult, RpcUnavailableError>;
  readonly access: AsyncResult.AsyncResult<GitAccess, unknown>;
  readonly config: AsyncResult.AsyncResult<ServerConfigSchema, never>;
  readonly settings: AsyncResult.AsyncResult<ClientSettings, never>;
  readonly relations: AsyncResult.AsyncResult<ThreadRelations, ClientError>;
  readonly facts: AsyncResult.AsyncResult<ThreadFacts, ClientError>;
}

/** Unknown until the host answers, which allows; a refused read denies, as apps/web's scope atoms. */
const accessOf = (result: AsyncResult.AsyncResult<GitAccess, unknown>): GitAccess =>
  AsyncResult.isFailure(result)
    ? { sourceControlWrite: false, orchestrationOperate: false }
    : (valueOf(result) ?? { sourceControlWrite: true, orchestrationOperate: true });

/** apps/web canCreateFeatureBranch: write access, and a thread that may follow the new branch. */
const canCreateFeatureBranch = (access: GitAccess, threadId: ThreadId | null) =>
  access.sourceControlWrite && (threadId === null || access.orchestrationOperate);

type CardStep = Component.Update<
  Model,
  ThreadDetailsCardMessage,
  typeof ThreadDetailsCardEvents.Type,
  typeof ThreadDetailsCardProps.Type
> & { readonly queries: CardQueries };

/**
 * apps/web runGitActionWithToast: a push or change request on the default branch waits for the
 * user's yes; anything else starts at once, replacing the last success.
 */
function requestGit($: CardStep, patch: Partial<Model>, run: GitRun, skipPrompt: boolean) {
  if (!accessOf($.queries.access).sourceControlWrite || $.model.gitProgress !== null) {
    return $.evolve({ ...patch, commitInFlight: null });
  }
  const status = valueOf($.queries.vcs);
  const branch = status?.refName ?? null;
  const action = run.action;
  if (
    !skipPrompt &&
    action !== "pull" &&
    isDefaultBranchAction(action) &&
    !run.featureBranch &&
    status?.isDefaultRef === true &&
    branch !== null
  ) {
    return $.evolve({
      ...patch,
      pendingDefaultBranch: {
        run,
        branch,
        includesCommit:
          (action === "commit_push" || action === "commit_push_pr") && status.hasWorkingTreeChanges,
      },
    });
  }
  return $.evolve({
    ...patch,
    gitProgress: {
      label: null,
      hookName: null,
      output: null,
      startedAt: null,
      pull: action === "pull",
    },
    gitSuccess: null,
  }).run(RunGitAction.make({ cwd: $.props.cwd, threadId: $.props.threadId, run }));
}

const quickRun = (action: GitRun["action"]): GitRun => ({
  action,
  commitMessage: "",
  featureBranch: false,
  expectedBranch: null,
  filePaths: null,
});

const gitFailureToast = (m: M, cwd: string, pull: boolean, message: string) =>
  Toast.add({
    id: `git-action-failed:${cwd}`,
    variant: "error",
    title: pull ? m(msg("Pull failed")) : m(msg("Action failed")),
    description: message.length > 0 ? message : m(msg("An error occurred.")),
    timeout: 0,
  });

const itemSettingsFrom = (settings: ClientSettings | null): ThreadDetailsItemSettings =>
  settings === null ? DEFAULT_ITEM_SETTINGS : itemSettingsOf(settings);

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
  Option.getOrNull(AsyncResult.value(result));

const shownOf = (model: Model, queries: CardQueries): Shown => ({
  ...model,
  status: valueOf(queries.vcs),
  statusFailed: AsyncResult.isFailure(queries.vcs),
  editors: valueOf(queries.config)?.availableEditors ?? [],
  keybindings: keybindingsOf(queries.config),
  relations: valueOf(queries.relations),
  facts: valueOf(queries.facts),
  itemSettings: itemSettingsFrom(valueOf(queries.settings)),
});

/** apps/web `primaryProjectScript`: the first script that runs neither on worktree creation nor on settle. */
const primaryScript = (scripts: ReadonlyArray<ProjectScript>) =>
  scripts.find((script) => !script.runOnWorktreeCreate && !script.runOnSettle) ??
  scripts.find((script) => !script.runOnSettle) ??
  null;

function projectScripts(model: Shown, props: typeof ThreadDetailsCardProps.Type) {
  const fallback = props.scripts.map((item): ProjectScript => ({
    ...item,
    icon: "play",
    runOnWorktreeCreate: false,
  }));
  const projectId = model.relations?.projectId;
  if (model.scriptSettings === null || projectId === undefined) return fallback;
  return resolveProjectScripts(model.scriptSettings, {
    id: projectId,
    scripts: fallback,
  });
}

// apps/web GitActionItemIcon.
const GIT_MENU_ICONS: Readonly<Record<string, IconNode>> = {
  commit: GitCommitHorizontal,
  push: CloudUpload,
  create_pr: Github,
};

const QUICK_ACTION_ICONS: Record<GitQuickActionIcon, IconNode> = {
  commit: GitCommitHorizontal,
  push: CloudUpload,
  pull: CloudDownload,
  source: Github,
  info: Info,
};

/**
 * The thread's workspace, version control and lineage, as apps/web's floating details card. It
 * follows git status for `cwd` and the thread's relations live, so the view keys it by folder.
 */
export const ThreadDetailsCard = Html.component({
  name: "ThreadDetailsCard",
  props: ThreadDetailsCardProps,
  model: ThreadDetailsCardModel,
  message: ThreadDetailsCardMessage,
  events: ThreadDetailsCardEvents,
  reads: { i18n: I18n },
  queries: {
    vcs: {
      query: LiveVcsStatus,
      args: ({ props }) => ({ environmentId: props.environmentId, cwd: props.cwd }),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? ThreadDetailsCardMessage.ReceivedStatus() : undefined,
    },
    access: {
      query: GetGitAccess,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    settings: { query: LiveClientSettings, args: () => ({}), restore: false },
    relations: {
      query: LiveThreadRelations,
      args: ({ props }) =>
        props.threadId === null
          ? undefined
          : { environmentId: props.environmentId, threadId: props.threadId },
      restore: false,
    },
    facts: {
      query: LiveThreadFacts,
      args: ({ props }) =>
        props.threadId === null
          ? undefined
          : { environmentId: props.environmentId, threadId: props.threadId },
      restore: false,
    },
  },
})
  .make({
    init: ($) =>
      $.set({
        branchChanges: null,
        branchChangesRevision: null,
        scriptSettings: null,
        menu: null,
        editor: Option.getOrNull(lastEditor.read()),
        pullRequestsExpanded: false,
        lineageOpen: {},
        lineageShown: {},
        scriptEditorOpen: false,
        itemsMenu: null,
        workflowOpen: {},
        phaseOpen: {},
        lineageBusy: null,
        issuesExpanded: false,
        draggedBlock: null,
        dropOver: null,
        commitOpen: false,
        commitDraft: "",
        commitInFlight: null,
        publishOpen: false,
        pendingDefaultBranch: null,
        gitProgress: null,
        gitSuccess: null,
        gitSuccessId: 0,
      }),
    update: {
      ReceivedStatus: ($) => {
        const status = valueOf($.queries.vcs);
        if (status === null || !status.isRepo) return $;
        const revision = branchChangesStatusRevision(status) ?? null;
        return revision === $.model.branchChangesRevision
          ? $
          : $.evolve({ branchChangesRevision: revision }).run(
              LoadBranchChanges.make({
                environmentId: $.props.environmentId,
                cwd: $.props.cwd,
                threadId: $.props.threadId,
              }),
            );
      },
      ReceivedScriptSettings: ($, { settings }) => $.evolve({ scriptSettings: settings }),
      LoadedBranchChanges: ($, { changes }) =>
        changes === null ? $ : $.evolve({ branchChanges: changes }),
      // As apps/web: opening the git menu asks for fresh status, since terminal edits publish none.
      RequestedMenu: ($, { menu }) =>
        menu === "git"
          ? $.evolve({ menu }).run(RefreshVcsStatus.make({ cwd: $.props.cwd }))
          : $.evolve({ menu }),
      // As apps/web's panel picker: choosing makes it the preferred editor; the row opens it.
      PickedEditor: ($, { editor }) =>
        $.evolve({ editor, menu: null }).run(lastEditor.save(editor)),
      PressedOpenInEditor: ($) => {
        const editor = preferredEditor(
          valueOf($.queries.config)?.availableEditors ?? [],
          $.model.editor,
        );
        return editor === null
          ? $.evolve({ menu: "editor" })
          : $.evolve({ editor }).run(
              lastEditor.save(editor),
              RunVcsAction.make({
                cwd: $.props.cwd,
                threadId: $.props.threadId,
                action: { _tag: "open", editor, path: null },
              }),
            );
      },
      PressedRunScript: ($, { id }) => {
        const script = projectScripts(shownOf($.model, $.queries), $.props).find(
          (entry) => entry.id === id,
        );
        const step = $.evolve({ menu: null });
        return script === undefined
          ? step
          : step.emit(ThreadDetailsCardEvents.RequestedRunScript({ command: script.command }));
      },
      PressedAddScript: ($) => $.evolve({ menu: null, scriptEditorOpen: true }),
      ClosedScriptEditor: ($) => $.evolve({ scriptEditorOpen: false }),
      SwitchedBranch: ($, { refName }) =>
        $.run(
          RunVcsAction.make({
            cwd: $.props.cwd,
            threadId: $.props.threadId,
            action: { _tag: "switch", refName },
          }),
        ),
      CreatedBranch: ($, { refName }) =>
        $.run(
          RunVcsAction.make({
            cwd: $.props.cwd,
            threadId: $.props.threadId,
            action: { _tag: "create", refName },
          }),
        ),
      // apps/web runQuickAction: Commit runs at once with a generated message.
      PressedQuickAction: ($, { action }) =>
        action === "publish"
          ? $.evolve({ publishOpen: true })
          : action === "init"
            ? $.run(
                RunVcsAction.make({
                  cwd: $.props.cwd,
                  threadId: $.props.threadId,
                  action: { _tag: "init" },
                }),
              )
            : requestGit($, {}, quickRun(action), false),
      PickedGitAction: ($, { action }) =>
        action === "commit"
          ? $.evolve({ menu: null, commitOpen: true })
          : requestGit($, { menu: null }, quickRun(action), false),
      ClosedCommitDialog: ($) => $.evolve({ commitOpen: false, commitDraft: "" }),
      RequestedCommit: ($, { message, featureBranch, filePaths }) =>
        requestGit(
          $,
          { commitOpen: false, commitDraft: "", commitInFlight: message },
          {
            action: "commit",
            commitMessage: message,
            featureBranch,
            expectedBranch: null,
            filePaths,
          },
          featureBranch,
        ),
      RequestedOpenChangedFile: ($, { path }) => {
        const root = valueOf($.queries.vcs)?.workingTree.rootPath ?? null;
        const editor = preferredEditor(
          valueOf($.queries.config)?.availableEditors ?? [],
          $.model.editor,
        );
        if (root === null || editor === null) {
          const m = messagesFor($.reads.i18n.locale);
          return $.send(
            Toast.Owner,
            Toast.add({
              id: "git-open-file",
              variant: "error",
              title: m(msg("Editor opening is unavailable.")),
            }),
          );
        }
        return $.run(
          RunVcsAction.make({
            cwd: $.props.cwd,
            threadId: $.props.threadId,
            action: {
              _tag: "open",
              editor,
              path: joinPath(root, path, isWindowsAbsolutePath(root) ? "\\" : "/"),
            },
          }),
        );
      },
      PressedPublishRepository: ($) => $.evolve({ menu: null, publishOpen: true }),
      ClosedPublishDialog: ($) => $.evolve({ publishOpen: false }),
      PressedAbortDefaultBranch: ($) => $.evolve({ pendingDefaultBranch: null }),
      PressedContinueDefaultBranch: ($, { featureBranch }) => {
        const pending = $.model.pendingDefaultBranch;
        if (pending === null) return $;
        const access = accessOf($.queries.access);
        const status = valueOf($.queries.vcs);
        const action = pending.run.action;
        if (
          featureBranch &&
          (!canCreateFeatureBranch(access, $.props.threadId) ||
            (action !== "pull" &&
              isDefaultBranchAction(action) &&
              featureBranchUnavailableReason(
                {
                  action,
                  branch: pending.branch,
                  hasWorkingTreeChanges: status?.hasWorkingTreeChanges ?? true,
                },
                messagesFor($.reads.i18n.locale),
              ) !== null))
        ) {
          return $;
        }
        return requestGit(
          $,
          { pendingDefaultBranch: null },
          { ...pending.run, featureBranch, expectedBranch: pending.branch },
          true,
        );
      },
      ProgressedGitAction: ($, { progress }) => $.evolve({ gitProgress: progress }),
      SucceededGitAction: ($, { success }) => {
        const id = $.model.gitSuccessId + 1;
        return $.evolve({
          gitProgress: null,
          gitSuccess: success,
          gitSuccessId: id,
          commitInFlight: null,
        }).run(ExpireGitSuccess.make({ id }), RefreshVcsStatus.make({ cwd: $.props.cwd }));
      },
      // As apps/web: a failed commit's typed message waits in the dialog unless a new one started.
      FailedGitAction: ($, { pull, message }) =>
        $.evolve({
          gitProgress: null,
          commitInFlight: null,
          commitDraft: $.model.commitDraft || ($.model.commitInFlight ?? ""),
        }).send(
          Toast.Owner,
          gitFailureToast(messagesFor($.reads.i18n.locale), $.props.cwd, pull, message),
        ),
      ExpiredGitSuccess: ($, { id }) =>
        id === $.model.gitSuccessId ? $.evolve({ gitSuccess: null }) : $,
      PressedChanges: ($) => $.emit(ThreadDetailsCardEvents.RequestedOpenChanges()),
      ToggledPullRequests: ($) => $.evolve({ pullRequestsExpanded: !$.model.pullRequestsExpanded }),
      ToggledLineageGroup: ($, { group }) =>
        $.evolve({
          lineageOpen: (open) => ({ ...open, [group]: !(open[group] ?? group !== "previous") }),
        }),
      PressedShowMoreLineage: ($, { group }) =>
        $.evolve({
          lineageShown: (shown) => ({
            ...shown,
            [group]: (shown[group] ?? LINEAGE_INITIAL_COUNT) + LINEAGE_PAGE_COUNT,
          }),
        }),
      PressedLineageRow: ($, { threadId }) =>
        $.emit(ThreadDetailsCardEvents.RequestedOpenThread({ threadId })),
      PressedSideChatRow: ($, { threadId }) =>
        $.emit(ThreadDetailsCardEvents.RequestedOpenSideChat({ threadId })),
      CompletedAction: ($) => $,
      FailedAction: ($, { message }) => $.emit(ThreadDetailsCardEvents.FailedAction({ message })),
      RequestedOpenChangeRequest: ($, event) =>
        $.emit(ThreadDetailsCardEvents.RequestedOpenChangeRequest(event)),
      RequestedComposerInsert: ($, { text }) =>
        $.emit(ThreadDetailsCardEvents.RequestedComposerInsert({ text })),
      OpenedItemsMenu: ($, { x, y }) => $.evolve({ itemsMenu: { x, y }, menu: null }),
      ClosedItemsMenu: ($) => $.evolve({ itemsMenu: null }),
      ToggledItem: ($, { id, visible }) =>
        $.run(
          UpdateItemSettings.make({
            patch: setThreadDetailsItem(itemSettingsFrom(valueOf($.queries.settings)), id, visible),
          }),
        ),
      PressedResetItems: ($) =>
        $.evolve({ itemsMenu: null }).run(
          UpdateItemSettings.make({ patch: RESET_THREAD_DETAILS_ITEMS }),
        ),
      StartedBlockDrag: ($, { id }) => $.evolve({ draggedBlock: id, dropOver: null }),
      EndedBlockDrag: ($) => $.evolve({ draggedBlock: null, dropOver: null }),
      EnteredBlockDrop: ($, { id }) => $.evolve({ dropOver: id }),
      LeftBlockDrop: ($, { id }) => ($.model.dropOver === id ? $.evolve({ dropOver: null }) : $),
      MovedBlock: ($, { id, target }) => {
        const cleared = $.evolve({ draggedBlock: null, dropOver: null });
        const order = resolveThreadDetailsOrder(itemSettingsFrom(valueOf($.queries.settings)));
        const from = order.find((block) => block === id);
        const to = order.find((block) => block === target);
        return from === undefined || to === undefined || from === to
          ? cleared
          : cleared.run(
              UpdateItemSettings.make({ patch: moveThreadDetailsBlock(order, from, to) }),
            );
      },
      ToggledWorkflow: ($, { threadId }) =>
        $.evolve({ workflowOpen: (open) => ({ ...open, [threadId]: !(open[threadId] ?? false) }) }),
      ToggledPhase: ($, { key, open }) =>
        $.evolve({ phaseOpen: (phases) => ({ ...phases, [key]: open }) }),
      PressedMergeBack: ($) => {
        const ownThreadId = $.props.threadId;
        if (ownThreadId === null) return $;
        const merge = valueOf($.queries.facts)?.mergeBack;
        if (merge == null || merge.runId === null || $.model.lineageBusy !== null) return $;
        return $.evolve({ lineageBusy: "merge" }).run(
          RunLineageAction.make({
            threadId: ownThreadId,
            action: { _tag: "mergeBack", targetThreadId: merge.targetThreadId, runId: merge.runId },
          }),
        );
      },
      PressedDisconnect: ($) =>
        $.model.lineageBusy !== null || $.props.threadId === null
          ? $
          : $.evolve({ lineageBusy: "detach" }).run(
              RunLineageAction.make({
                threadId: $.props.threadId,
                action: { _tag: "stopSession" },
              }),
            ),
      PressedStopSubagent: ($, { threadId }) => {
        const ownThreadId = $.props.threadId;
        if (ownThreadId === null) return $;
        const stop = valueOf($.queries.relations)?.lineage.find(
          (row) => row.threadId === threadId,
        )?.stop;
        if (stop == null || $.model.lineageBusy !== null) return $;
        return $.evolve({ lineageBusy: threadId }).run(
          RunLineageAction.make({
            threadId: ownThreadId,
            action: { _tag: "stopSubagent", ...stop },
          }),
        );
      },
      PressedStopWorkflow: ($, { threadId }) => {
        const ownThreadId = $.props.threadId;
        if (ownThreadId === null) return $;
        const row = valueOf($.queries.relations)?.lineage.find(
          (entry) => entry.threadId === threadId,
        );
        const stop = row?.workflow?.stop;
        if (stop == null || $.model.lineageBusy !== null) return $;
        return $.evolve({ lineageBusy: threadId }).run(
          RunLineageAction.make({
            threadId: ownThreadId,
            action: { _tag: "stopWorkflow", ...stop },
          }),
        );
      },
      CompletedLineageAction: ($, { openThreadId }) => {
        const step = $.evolve({ lineageBusy: null });
        return openThreadId === null
          ? step
          : step.emit(ThreadDetailsCardEvents.RequestedOpenThread({ threadId: openThreadId }));
      },
      FailedLineageAction: ($, { message }) =>
        $.evolve({ lineageBusy: null }).emit(ThreadDetailsCardEvents.FailedAction({ message })),
      ToggledIssues: ($) => $.evolve({ issuesExpanded: !$.model.issuesExpanded }),
      PressedIssue: ($, { link, external }) =>
        $.emit(
          ThreadDetailsCardEvents.RequestedOpenChangeRequest({
            url: link.url,
            ask: PanelAsk.OpenIssue({
              projectId: link.projectId,
              tracker: link.tracker,
              host: link.host,
              scope: link.scope,
              key: link.key,
            }),
            external,
          }),
        ),
      RequestedShowPreview: ($, { tabId }) =>
        $.emit(ThreadDetailsCardEvents.RequestedShowPreview({ tabId })),
    },
    subscriptions: ({ props, queries }) => [
      // apps/web OpenInPickerShortcut: the shortcut presses this card's primary Open-in button.
      props.onScreen !== false &&
        HtmlSubscription.onDocument("keydown", (press) => {
          if (press.defaultPrevented || press.repeat || press.composing) return undefined;
          const command = resolveShortcutCommand(press, {
            keybindings: keybindingsOf(queries.config),
          });
          return command === "editor.openFavorite"
            ? ThreadDetailsCardMessage.PressedOpenInEditor()
            : undefined;
        }),
      Subscription.make(
        "scriptSettings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.serverState.pipe(
              Stream.map((state) =>
                ThreadDetailsCardMessage.ReceivedScriptSettings({
                  settings: {
                    defaultProjectScripts: state.settings.defaultProjectScripts,
                    projectScriptOverrides: state.settings.projectScriptOverrides,
                    projectSettingsFolded: state.settings.projectSettingsFolded,
                    projectSettingsOverrides: state.settings.projectSettingsOverrides,
                  },
                }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
    ],
    view: (h, card) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const model = shownOf(card, h.queries);
      const status = model.status;
      const isRepo = status?.isRepo ?? true;
      const scripts = projectScripts(model, props);
      const relations = model.relations;
      const facts = model.facts;
      const visible = resolveThreadDetailsVisibility(model.itemSettings);
      // apps/web ThreadDetailsPanel: section flags follow the rows that render.
      const repositories =
        visible.gitActions && facts !== null
          ? facts.repositories.filter((repository) => repository.cwd !== props.cwd)
          : [];
      const order = resolveThreadDetailsOrder(model.itemSettings);
      const itemsDefault =
        isDefaultThreadDetailsVisibility(visible) && isDefaultThreadDetailsOrder(order);
      const usageSection = (key: "usage" | "context") =>
        facts !== null &&
        UsageSection(h, {
          key,
          props: {
            environmentId: props.environmentId,
            providerInstanceId: facts.providerInstanceId,
            model: facts.model,
            context: facts.context,
            showUsage: key === "usage" && visible.usage,
            showContext: key === "context" && visible.context,
          },
          fallback: () => h.div.class("hidden"),
        });
      const blocks = {
        environment: [
          visible.environment &&
            environmentRow(h, m, props.environmentLabel, props.worktreePath, isRepo),
        ],
        openIn: [visible.openIn && editorRow(h, m, model)],
        scripts: [visible.scripts && scriptsRow(h, m, model, scripts)],
        branch: [
          isRepo &&
            visible.branch &&
            BranchMenu(h, {
              key: "branch",
              props: branchRow(model, props.cwd, props.branch),
              onEmit: (event) =>
                event._tag === "Switched"
                  ? ThreadDetailsCardMessage.SwitchedBranch({ refName: event.refName })
                  : ThreadDetailsCardMessage.CreatedBranch({ refName: event.refName }),
            }),
          visible.branch &&
            props.threadId !== null &&
            pullRequestRows(h, m, model, props.threadId, props.environmentId, !isRepo),
          visible.branch &&
            relations !== null &&
            issueRows(h, m, relations.issues, model.issuesExpanded),
        ],
        git: [
          visible.gitActions &&
            (!isRepo
              ? PlainButton(h, {
                  onPress: ThreadDetailsCardMessage.PressedQuickAction({ action: "init" }),
                })
                  .class(ROW)
                  .children(
                    LucideIcon(h, GitBranchPlus, { size: 14 }).attr("class", "size-3.5 shrink-0"),
                    h.span.class("ml-0.5", LABEL).children(m(msg("Initialize Git"))),
                  )
              : status !== null && gitRow(h, m, model, status, accessOf(h.queries.access))),
          isRepo &&
            visible.changes &&
            status !== null &&
            changesRow(h, m, resolveChanges(status, model.branchChanges)),
        ],
        repositories: repositories.map((repository) =>
          RepositoryRow(h, {
            key: `repo:${repository.key}`,
            props: {
              name: repository.name,
              cwd: repository.cwd,
              environmentId: props.environmentId,
            },
          }),
        ),
        servers: [
          visible.servers &&
            props.threadId !== null &&
            ServersSection(h, {
              key: "servers",
              props: { threadId: props.threadId, environmentId: props.environmentId },
              onEmit: (event) =>
                event._tag === "RequestedShowPreview"
                  ? ThreadDetailsCardMessage.RequestedShowPreview({ tabId: event.tabId })
                  : ThreadDetailsCardMessage.FailedAction({ message: event.message }),
            }),
        ],
        automations: [
          visible.automations &&
            props.threadId !== null &&
            AutomationsSection(h, {
              key: "automations",
              props: { threadId: props.threadId },
              onEmit: (event) => ThreadDetailsCardMessage.FailedAction({ message: event.message }),
              fallback: () => h.div.class("hidden"),
            }),
        ],
        relationships: [
          visible.lineage &&
            relations !== null &&
            lineageSection(h, m, model, relations, facts, visible),
          visible.sideChats && relations !== null && sideChatsSection(h, m, model, relations),
        ],
        tasks: [],
        usage: [visible.usage && usageSection("usage")],
        context: [visible.context && facts?.context != null && usageSection("context")],
        machineLoad: [
          visible.machineLoad &&
            MachineLoadSection(h, {
              key: "machine-load",
              props: { environmentId: props.environmentId },
              fallback: () => h.div.class("hidden"),
            }),
        ],
      } satisfies Record<ThreadDetailsBlockId, ReadonlyArray<unknown>>;
      const units = blockUnits(order, (id) => rendersSomething(blocks[id]));
      const shownIds = units.flatMap((unit) => unit.blocks.map((block) => block.id));
      return h.aside
        .attr("aria-label", m(msg("Thread details")))
        .attr("data-workspace-area", "details")
        .attr("data-workspace-order", "3")
        .attr("tabindex", "-1")
        .attr("data-thread-details-panel", "inline")
        .class(
          "absolute right-3 z-20 w-(--thread-details-panel-width)",
          props.belowFind ? "top-[112px]" : props.popover === true ? "top-[60px]" : "top-[64px]",
        )
        .children(
          h.div
            .attr("data-thread-details-card", "true")
            .class(
              "dropdown-glass isolate flex max-h-[calc(100dvh-6.5rem)] min-w-0 flex-col overflow-y-auto overflow-x-hidden rounded-2xl",
            )
            .on("contextmenu", ({ x, y }) => ThreadDetailsCardMessage.OpenedItemsMenu({ x, y }), {
              preventDefault: true,
            })
            .children(
              // Built here, not in a helper, so each block keeps its own requirements.
              units.map((unit) => {
                const shell = unitShell(h, m, unit);
                const rows = unit.blocks.map((block) => {
                  const parts = blockShell(
                    h,
                    m,
                    model,
                    block,
                    shownIds,
                    unit.group === null ? "section" : "row",
                  );
                  return parts.root.children(
                    parts.content.children(...blocks[block.id]),
                    ...parts.chrome,
                  );
                });
                return shell.root.children(
                  shell.section === null
                    ? rows
                    : shell.section.children(h.div.class("flex flex-col").children(rows)),
                );
              }),
              // Only when nothing above shows, so an emptied card can be refilled.
              !hasVisibleItem(visible) &&
                h.div.class("p-2").children(
                  itemsMenu(h, m, model.itemsMenu, visible, itemsDefault, {
                    label: m(msg("Choose what to show")),
                  }),
                ),
            ),
          hasVisibleItem(visible) &&
            model.itemsMenu !== null &&
            itemsMenu(h, m, model.itemsMenu, visible, itemsDefault),
          model.commitOpen &&
            model.status !== null &&
            CommitDialog(h, {
              key: "commit",
              props: {
                folderName:
                  props.cwd.split(/[\\/]/).findLast((part) => part.length > 0) ?? props.cwd,
                branch: model.status.refName,
                isDefaultBranch: model.status.isDefaultRef,
                files: model.status.workingTree.files,
                initialMessage: model.commitDraft,
                canCommit: accessOf(h.queries.access).sourceControlWrite,
                canCreateBranch: canCreateFeatureBranch(accessOf(h.queries.access), props.threadId),
                canOpenFiles:
                  accessOf(h.queries.access).orchestrationOperate &&
                  model.status.workingTree.rootPath !== undefined,
              },
              onEmit: (event) =>
                event._tag === "RequestedCommit"
                  ? ThreadDetailsCardMessage.RequestedCommit({
                      message: event.message,
                      featureBranch: event.featureBranch,
                      filePaths: event.filePaths,
                    })
                  : event._tag === "RequestedOpenFile"
                    ? ThreadDetailsCardMessage.RequestedOpenChangedFile({ path: event.path })
                    : ThreadDetailsCardMessage.ClosedCommitDialog(),
            }),
          model.publishOpen &&
            PublishRepositoryDialog(h, {
              key: "publish",
              props: {
                environmentId: props.environmentId,
                cwd: props.cwd,
                offered: valueOf(h.queries.config)?.settings.offeredSourceControlProviders ?? null,
                canPublish: accessOf(h.queries.access).sourceControlWrite,
              },
              onEmit: () => ThreadDetailsCardMessage.ClosedPublishDialog(),
            }),
          model.pendingDefaultBranch !== null &&
            pendingDefaultBranchDialog(
              h,
              m,
              model.pendingDefaultBranch,
              model.status,
              accessOf(h.queries.access),
              props.threadId,
            ),
          model.scriptEditorOpen &&
            relations !== null &&
            DetailsScriptEditor(h, {
              key: "script-editor",
              props: { projectId: relations.projectId, projectScripts: props.scripts },
              onEmit: () => ThreadDetailsCardMessage.ClosedScriptEditor(),
            }),
        );
    },
  })
  .pipe(
    Component.provide(LoadBranchChanges.layer.pipe(Layer.provide(DiffQueries.GitDiffQuery.layer))),
    Component.provide(RunVcsAction.layer),
    Component.provide(RunGitAction.layer),
    Component.provide(ExpireGitSuccess.layer),
    Component.provide(GetGitAccess.layer),
    Component.provide(RefreshVcsStatus.layer),
    Component.provide(UpdateItemSettings.layer),
    Component.provide(RunLineageAction.layer),
    // Built under the thread's environment Layer: each query's args name that same environment,
    // so the router reaches it whether it is the primary or another.
    Component.provide(
      Layer.mergeAll(
        LiveVcsStatus.layer,
        LiveServerConfig.layer,
        LiveClientSettings.layer,
        LiveThreadRelations.layer,
        LiveThreadFacts.layer,
        LivePreviewServers.layer,
      ),
    ),
  );

const hasVisibleItem = (visible: ThreadDetailsVisibility) =>
  THREAD_DETAILS_ITEMS.some((item) => visible[item.id]);

const BLOCK_DRAG_TYPE = "application/x-t3-thread-details-block";
const GROUP_TITLES = { workspace: msg("Workspace"), versionControl: msg("Version Control") };

const rendersSomething = (children: ReadonlyArray<unknown>) =>
  children.some((child) => child !== null && child !== undefined && child !== false);

// A unit hides when no section renders inside it (a nested component can draw nothing), and a
// rule follows only a unit that shows. The sections' own top rules give way to these.
const UNIT =
  "border-border/65 not-has-[section]:hidden [&_section]:border-t-0 [&_section+section]:border-t [[data-thread-details-unit]:has(section)~&]:border-t";
const GRIP =
  "absolute z-10 flex h-8 w-2.5 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground/70 opacity-0 outline-none hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/block:opacity-100 active:cursor-grabbing pointer-coarse:hidden";

interface BlockUnit {
  readonly key: string;
  readonly group: ThreadDetailsBlock["group"];
  readonly blocks: ReadonlyArray<ThreadDetailsBlock>;
}

/**
 * apps/web ThreadDetailsBlocks: the card's blocks that render, in the saved order, as units.
 * Neighbors of one group share a section, as the card laid them out before blocks could move.
 */
function blockUnits(
  order: ReadonlyArray<ThreadDetailsBlockId>,
  renders: (id: ThreadDetailsBlockId) => boolean,
): ReadonlyArray<BlockUnit> {
  const runs: Array<Array<ThreadDetailsBlock>> = [];
  for (const block of THREAD_DETAILS_BLOCKS.filter((block) => renders(block.id)).toSorted(
    (a, b) => order.indexOf(a.id) - order.indexOf(b.id),
  )) {
    const last = runs.at(-1);
    if (last !== undefined && block.group !== null && last[0]?.group === block.group) {
      last.push(block);
    } else runs.push([block]);
  }
  return runs.map((run, index) => {
    const group = run[0]?.group ?? null;
    return {
      // Stable while blocks move within a run, so the section keeps its children's state.
      key:
        group === null
          ? (run[0]?.id ?? "")
          : `${group}-${runs.slice(0, index).filter((other) => other[0]?.group === group).length}`,
      group,
      blocks: run,
    };
  });
}

const unitShell = (h: H, m: M, unit: BlockUnit) => ({
  root: h.div.key(`unit:${unit.key}`).attr("data-thread-details-unit", "").class(UNIT),
  section:
    unit.group === null
      ? null
      : h.section.attr("aria-label", m(GROUP_TITLES[unit.group])).class(SECTION),
});

/** A block's wrapper: the drop target, with its drop line and the grip that moves it. */
function blockShell(
  h: H,
  m: M,
  model: Shown,
  block: ThreadDetailsBlock,
  ids: ReadonlyArray<ThreadDetailsBlockId>,
  inset: "section" | "row",
) {
  const index = ids.indexOf(block.id);
  const dragging = model.draggedBlock === block.id;
  const draggedIndex = ids.findIndex((id) => id === model.draggedBlock);
  const name = m(block.label);
  return {
    root: h.div
      .key(`block:${block.id}`)
      .attr("data-thread-details-block-id", block.id)
      .class("group/block relative", dragging && "opacity-40")
      .dropTarget({ accepts: [BLOCK_DRAG_TYPE], dropEffect: "move" })
      .on("dragenter", () => ThreadDetailsCardMessage.EnteredBlockDrop({ id: block.id }))
      .on("dragleave", () => ThreadDetailsCardMessage.LeftBlockDrop({ id: block.id }))
      .on("drop", ({ data }) => {
        const from = data[BLOCK_DRAG_TYPE];
        return from === undefined
          ? ThreadDetailsCardMessage.EndedBlockDrag()
          : ThreadDetailsCardMessage.MovedBlock({ id: from, target: block.id });
      }),
    content: h.div.attr("data-thread-details-block", ""),
    chrome: [
      model.dropOver === block.id &&
        !dragging &&
        h.div
          .attr("data-thread-details-drop-line", "")
          .attr("aria-hidden", "true")
          // A block moved down lands after its target, and one moved up lands before it.
          .class(
            "pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-primary",
            draggedIndex !== -1 && draggedIndex < index ? "-bottom-px" : "-top-px",
          ),
      h.button
        .attr("type", "button")
        .attr("aria-label", m(msg`Move ${{ name }}`))
        .class(
          GRIP,
          inset === "section" ? "start-0 top-2" : "-start-2 top-0",
          dragging && "opacity-100",
        )
        .draggable({ [BLOCK_DRAG_TYPE]: block.id }, { effectAllowed: "move" })
        .on("dragstart", () => ThreadDetailsCardMessage.StartedBlockDrag({ id: block.id }))
        .on("dragend", () => ThreadDetailsCardMessage.EndedBlockDrag())
        .on(
          "keydown",
          ({ key }) => {
            const target =
              key === "ArrowUp" ? ids[index - 1] : key === "ArrowDown" ? ids[index + 1] : undefined;
            return target === undefined
              ? undefined
              : ThreadDetailsCardMessage.MovedBlock({ id: block.id, target });
          },
          { preventDefault: true },
        )
        .children(LucideIcon(h, GripVertical, { size: 12 }).attr("class", "size-3")),
    ],
  };
}

/** apps/web ThreadDetailsItemsMenu: what the card shows, shared with Settings → Appearance. */
function itemsMenu(
  h: H,
  m: M,
  at: { readonly x: number; readonly y: number } | null,
  visible: ThreadDetailsVisibility,
  /** Visibility and block order are both the default, so Reset has nothing to do. */
  isDefault: boolean,
  /** The empty card's "Choose what to show" row opens it from itself instead of a pointer. */
  trigger?: { readonly label: string },
) {
  const RESET = "\u0000reset";
  return Menu.Root(h, {
    key: "details-items",
    props: {
      open: at !== null,
      items: [
        ...THREAD_DETAILS_ITEMS.map((item) => ({
          value: item.id,
          label: m(item.label),
          checked: visible[item.id],
        })),
        {
          value: RESET,
          label: m(msg("Reset to default")),
          disabled: isDefault,
        },
      ],
      ...(at === null || trigger !== undefined
        ? {}
        : { anchor: { x: at.x, y: at.y, width: 0, height: 0 } }),
      sideOffset: 0,
      side: "bottom",
      align: "start",
    },
    onEmit: Menu.events(h, {
      onOpen: () => ThreadDetailsCardMessage.OpenedItemsMenu({ x: 0, y: 0 }),
      onClose: () => ThreadDetailsCardMessage.ClosedItemsMenu(),
      onPick: (value, checked) =>
        value === RESET
          ? ThreadDetailsCardMessage.PressedResetItems()
          : ThreadDetailsCardMessage.ToggledItem({
              id: value,
              visible: checked ?? !visible[value as keyof ThreadDetailsVisibility],
            }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        trigger !== undefined &&
          menu
            .trigger({ element: h.button })
            .class(ROW)
            .children(
              icon(h, SlidersHorizontal),
              h.span.class("ml-0.5", LABEL).children(trigger.label),
            ),
        ContextMenu.Popup(h, menu)
          .attr("aria-label", m(msg("Show in thread details")))
          .children(
            h.div
              .class("px-2 py-1.5 text-xs font-medium text-muted-foreground")
              .children(m(msg("Show in thread details"))),
            THREAD_DETAILS_ITEMS.map((item) =>
              Menu.CheckboxItem(h, menu, { value: item.id })
                .key(item.id)
                .attr("aria-label", m(item.label))
                .children(h.span.class("min-w-0 truncate").children(m(item.label))),
            ),
            Menu.Separator(h, menu),
            Menu.Item(h, menu, { value: RESET }).children(m(msg("Reset to default"))),
          ),
      ),
  });
}

/** apps/web ThreadDetailsIssueRows (compact): the first linked issue, the rest behind "Show N more". */
function issueRows(h: H, m: M, issues: ReadonlyArray<ThreadIssueLink>, expanded: boolean) {
  const [first, ...rest] = issues;
  if (first === undefined) return null;
  const row = (link: ThreadIssueLink) =>
    h.div
      .key(`issue:${link.url}`)
      .class("pb-1.5")
      .children(
        PlainButton(h)
          .on("click", ({ meta, ctrl, shift, alt }) =>
            ThreadDetailsCardMessage.PressedIssue({ link, external: meta || ctrl || shift || alt }),
          )
          .attr("aria-label", m(msg`Issue ${{ key: link.displayKey }}: ${{ title: link.title }}`))
          .attr("title", link.title)
          .class(ROW, "h-auto min-h-8 items-start pt-1.5 pb-0")
          .children(
            icon(h, CircleDot, "mt-px"),
            h.span
              .class("min-w-0 flex-1 line-clamp-2 whitespace-normal leading-4.5")
              .children(link.title),
          ),
        h.div
          .class("flex h-5 min-w-0 items-center gap-1.5 ps-9 pe-2.5 text-xs text-muted-foreground")
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class("shrink-0 tabular-nums")
              .children(link.displayKey),
            h.span.class("truncate").children(link.scope),
          ),
      );
  if (rest.length === 0) return row(first);
  return h.div.class("contents").children(
    row(first),
    expanded &&
      h.div
        .attr("data-thread-details-issue-list", "")
        .class("flex flex-col")
        .children(rest.map(row)),
    PlainButton(h, { onPress: ThreadDetailsCardMessage.ToggledIssues() })
      .attr("aria-expanded", expanded ? "true" : "false")
      .class(ROW, TONE_MUTED, "w-full active:scale-100")
      .children(
        moreIcon(h, expanded),
        expanded
          ? m(msg("Show less"))
          : m(
              msg`${plural({ count: rest.length }, { one: gtPart`Show ${{ count: rest.length }} more`, other: gtPart`Show ${{ count: rest.length }} more` })}`,
            ),
      ),
  );
}

/** One primary action with a chevron menu beside it, as apps/web's details split controls. */
function split(
  h: H,
  options: {
    readonly key: Exclude<typeof OpenMenu.Type, null>;
    readonly open: boolean;
    readonly label: string;
    readonly chevronLabel: string;
    readonly primary: View.Content<ThreadDetailsCardMessage>;
    readonly items: ReadonlyArray<{
      readonly value: string;
      readonly label: string;
      readonly disabled?: boolean | undefined;
    }>;
    readonly itemIcon?: ((value: string) => IconNode | undefined) | undefined;
    readonly onPick: (value: string) => ThreadDetailsCardMessage | undefined;
  },
) {
  return Menu.Root(h, {
    key: options.key,
    props: {
      open: options.open,
      items: options.items.map((item) => ({ ...item })),
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => ThreadDetailsCardMessage.RequestedMenu({ menu: options.key }),
      onClose: () => ThreadDetailsCardMessage.RequestedMenu({ menu: null }),
      onPick: options.onPick,
    }),
    view: (menu) =>
      h.div
        .attr("role", "group")
        .attr("aria-label", options.label)
        .class(SPLIT)
        .children(
          options.primary,
          h.span.attr("aria-hidden", "true").class(SPLIT_DIVIDER),
          Tooltip.Trigger(h, {
            key: "split-chevron",
            label: options.chevronLabel,
            control: menu
              .trigger({ element: h.button })
              .attr("aria-label", options.chevronLabel)
              .class(SPLIT_SECONDARY)
              .children(icon(h, ChevronDown)),
          }),
          Menu.Popup(h, menu)
            .attr("aria-label", options.chevronLabel)
            .class("w-[262px]")
            .children(
              options.items.map((item) => {
                const node = options.itemIcon?.(item.value);
                return Menu.Item(h, menu, { value: item.value })
                  .key(item.value)
                  .children(node === undefined ? null : icon(h, node), item.label);
              }),
            ),
        ),
  });
}

function environmentRow(
  h: H,
  m: M,
  environmentLabel: string,
  worktreePath: string | null,
  isRepo: boolean,
) {
  // apps/web's resolveLockedWorkspaceLabel and its worktree-mode icon.
  const mode =
    (worktreePath === null ? undefined : worktreePath.split(/[\\/]/).findLast(Boolean)) ??
    m(msg("Local checkout"));
  return h.span
    .attr(
      "aria-label",
      m(msg`Run context: ${{ context: [environmentLabel, mode].filter(Boolean).join(", ") }}`),
    )
    .class(
      "inline-flex h-8 w-full min-w-0 items-center justify-start gap-2.5 rounded-lg border border-transparent px-2.5 text-left text-[13px] font-medium text-foreground/80 dark:text-muted-foreground",
    )
    .children(
      LucideIcon(h, Laptop, { size: 18 }).attr(
        "class",
        "-mx-px size-4.5 shrink-0 text-muted-foreground",
      ),
      h.span.class("min-w-0 flex-1 truncate", LABEL).children(environmentLabel),
      icon(h, worktreePath !== null && isRepo ? FolderGit2 : Folder),
    );
}

/** apps/web OpenInPicker in the panel: the detected editors, the file manager, and the ⌘O hint. */
function editorRow(h: H, m: M, model: Shown) {
  const preferred = preferredEditor(model.editors, model.editor);
  const label =
    preferred === null
      ? m(msg("Open in editor"))
      : m(msg`Open in ${{ editor: editorLabel(preferred, m) }}`);
  const shortcut = shortcutLabelForCommand("editor.openFavorite", {
    keybindings: model.keybindings,
  });
  const choose = m(msg("Choose editor"));
  const empty = model.editors.length === 0;
  return Menu.Root(h, {
    key: "editor",
    props: {
      open: model.menu === "editor",
      align: "end",
      items: empty
        ? [{ value: "", label: m(msg("No installed editors found")), disabled: true }]
        : model.editors.map((editor) => ({ value: editor, label: editorLabel(editor, m) })),
    },
    onEmit: Menu.events(h, {
      onOpen: () => ThreadDetailsCardMessage.RequestedMenu({ menu: "editor" }),
      onClose: () => ThreadDetailsCardMessage.RequestedMenu({ menu: null }),
      onPick: (value) => {
        const editor = model.editors.find((entry) => entry === value);
        return editor === undefined ? undefined : ThreadDetailsCardMessage.PickedEditor({ editor });
      },
    }),
    view: (menu) =>
      h.div
        .attr("role", "group")
        .attr("aria-label", m(msg("Open in editor")))
        .class(SPLIT)
        .children(
          Tooltip.Trigger(h, {
            key: "open-in",
            label: shortcut === null ? label : `${label} (${shortcut})`,
            render: (trigger) =>
              PlainButton(h, {
                element: trigger(h.button),
                onPress: ThreadDetailsCardMessage.PressedOpenInEditor(),
              })
                .attr("aria-label", label)
                .class(SPLIT_PRIMARY)
                .children(
                  preferred === null
                    ? LucideIcon(h, SquareArrowOutUpRight, { size: 16 }).attr(
                        "class",
                        "size-4 shrink-0 text-muted-foreground",
                      )
                    : EditorIcon(h, preferred, "size-4"),
                  h.span.class("min-w-0 truncate", LABEL).children(label),
                ),
          }),
          h.span.attr("aria-hidden", "true").class(SPLIT_DIVIDER),
          Tooltip.Trigger(h, {
            key: "editor-chevron",
            label: choose,
            control: menu
              .trigger({ element: h.button })
              .attr("aria-label", choose)
              .class(SPLIT_SECONDARY)
              .children(icon(h, ChevronDown)),
          }),
          Menu.Popup(h, menu)
            .attr("aria-label", choose)
            .class("w-[262px]")
            .children(
              empty
                ? Menu.Item(h, menu, { value: "" }).children(m(msg("No installed editors found")))
                : model.editors.map((editor) =>
                    Menu.Item(h, menu, { value: editor })
                      .key(editor)
                      .children(
                        EditorIcon(h, editor, MENU_EDITOR_ICON),
                        h.span.class("min-w-0 flex-1 truncate").children(editorLabel(editor, m)),
                        editor === preferred &&
                          shortcut !== null &&
                          Menu.Shortcut(h).children(shortcut),
                      ),
                  ),
            ),
        ),
  });
}

/** apps/web ProjectScriptsControl in the panel: run the primary script, the rest in its menu. */
function scriptsRow(h: H, m: M, model: Shown, scripts: ReadonlyArray<ProjectScript>) {
  const primary = primaryScript(scripts);
  if (primary === null && scripts.length === 0) {
    const label = m(msg("Add project script"));
    return Tooltip.Trigger(h, {
      key: "add-script",
      label,
      render: (trigger) =>
        PlainButton(h, {
          element: trigger(h.button),
          onPress: ThreadDetailsCardMessage.PressedAddScript(),
        })
          .attr("aria-label", label)
          .class(ROW)
          .children(
            LucideIcon(h, Plus, { size: 14 }).attr("class", "size-3.5 shrink-0"),
            h.span.class("ml-0.5", LABEL).children(label),
          ),
    });
  }
  const runLabel = primary === null ? "" : m(msg`Run ${{ name: primary.name }}`);
  return Menu.Root(h, {
    key: "scripts",
    props: {
      open: model.menu === "scripts",
      align: "end",
      items: [
        ...scripts.map((script) => ({ value: script.id, label: script.name })),
        { value: ADD_SCRIPT, label: m(msg("Add project script")) },
      ],
    },
    onEmit: Menu.events(h, {
      onOpen: () => ThreadDetailsCardMessage.RequestedMenu({ menu: "scripts" }),
      onClose: () => ThreadDetailsCardMessage.RequestedMenu({ menu: null }),
      onPick: (value) =>
        value === ADD_SCRIPT
          ? ThreadDetailsCardMessage.PressedAddScript()
          : ThreadDetailsCardMessage.PressedRunScript({ id: value }),
    }),
    view: (menu) =>
      h.div
        .attr("role", "group")
        .attr(
          "aria-label",
          primary === null ? m(msg("Project actions")) : m(msg("Project scripts")),
        )
        .class(SPLIT)
        .children(
          primary === null
            ? PlainButton(h, {
                onPress: ThreadDetailsCardMessage.RequestedMenu({ menu: "scripts" }),
              })
                .attr("aria-label", m(msg("Project actions")))
                .class(SPLIT_PRIMARY)
                .children(
                  icon(h, Plus),
                  h.span
                    .class("min-w-0 truncate", LABEL)
                    .children(m(msg({ context: "project actions menu" })`Actions`)),
                )
            : Tooltip.Trigger(h, {
                key: "run-script",
                label: runLabel,
                render: (trigger) =>
                  PlainButton(h, {
                    element: trigger(h.button),
                    onPress: ThreadDetailsCardMessage.PressedRunScript({ id: primary.id }),
                  })
                    .attr("aria-label", runLabel)
                    .class(SPLIT_PRIMARY)
                    .children(
                      h.span
                        .class("inline-flex size-4 shrink-0 text-muted-foreground")
                        .children(ScriptIcon(h, primary.icon, 16)),
                      h.span.class("ml-0 truncate", LABEL).children(primary.name),
                    ),
              }),
          h.span.attr("aria-hidden", "true").class(SPLIT_DIVIDER),
          Tooltip.Trigger(h, {
            key: "script-chevron",
            label: m(msg("Script actions")),
            control: menu
              .trigger({ element: h.button })
              .attr("aria-label", m(msg("Script actions")))
              .class(SPLIT_SECONDARY)
              .children(icon(h, ChevronDown)),
          }),
          Menu.Popup(h, menu)
            .attr("aria-label", m(msg("Script actions")))
            .class("w-[262px]")
            .children(
              scripts.map((script) =>
                Menu.Item(h, menu, { value: script.id })
                  .key(script.id)
                  .children(
                    ScriptIcon(h, script.icon, 16),
                    h.span
                      .class("min-w-0 flex-1 truncate")
                      .children(projectScriptMenuLabel(script, m)),
                  ),
              ),
              Menu.Item(h, menu, { value: ADD_SCRIPT }).children(
                LucideIcon(h, Plus, { size: 16 }).attr("class", "size-4"),
                m(msg("Add project script")),
              ),
            ),
        ),
  });
}

function branchRow(model: Shown, cwd: string, knownBranch: string | null) {
  const status = model.status;
  // Before status answers, the thread's own branch; "Detached HEAD" only once git says there is
  // none.
  const branch = status === null ? knownBranch : status.refName;
  const trigger =
    status === null
      ? knownBranch !== null
        ? ("name" as const)
        : model.statusFailed
          ? ("blank" as const)
          : ("loading" as const)
      : status.refName === null
        ? ("detached" as const)
        : ("name" as const);
  return { cwd, branch, trigger };
}

/** apps/web ThreadDetailsThreadPrRows: the current pull request, then the rest behind "Show N more". */
function pullRequestRows(
  h: H,
  m: M,
  model: Shown,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  inThisThread: boolean,
) {
  const relations = model.relations;
  const branchPr = model.status?.pr ?? null;
  const current = relations?.current ?? null;
  const projectId = relations?.projectId ?? null;
  const row = (
    key: string,
    input: Omit<
      typeof DetailsPullRequestProps.Type,
      "threadId" | "environmentId" | "projectId" | "inThisThread"
    >,
  ) =>
    DetailsPullRequest(h, {
      key,
      props: { threadId, environmentId, projectId, inThisThread, ...input },
      onEmit: (event) => {
        switch (event._tag) {
          case "FailedAction":
            return ThreadDetailsCardMessage.FailedAction({ message: event.message });
          case "RequestedComposerInsert":
            return ThreadDetailsCardMessage.RequestedComposerInsert({ text: event.text });
          case "RequestedOpenChangeRequest":
            return ThreadDetailsCardMessage.RequestedOpenChangeRequest(event);
        }
      },
    });
  const linkRow = (link: NonNullable<typeof current>) =>
    row(`pr:${link.host}/${link.repository}#${link.number}`, {
      number: link.number,
      url: link.url,
      host: link.host,
      repository: link.repository,
      title: link.snapshot?.title ?? null,
      state: link.snapshot?.state ?? null,
      isDraft: link.snapshot?.isDraft ?? false,
      watching: link.watch !== undefined,
    });
  if (current === null) {
    return branchPr === null
      ? null
      : row(`pr:branch#${branchPr.number}`, {
          number: branchPr.number,
          url: branchPr.url,
          host: null,
          repository: null,
          title: branchPr.title,
          state: branchPr.state,
          isDraft: branchPr.isDraft === true,
          watching: false,
        });
  }
  const others = relations?.others ?? [];
  if (others.length === 0) return linkRow(current);
  const expanded = model.pullRequestsExpanded;
  return h.div.class("contents").children(
    linkRow(current),
    expanded &&
      h.div
        .attr("data-thread-details-pr-list", "")
        .class("flex flex-col")
        .children(others.map(linkRow)),
    PlainButton(h, { onPress: ThreadDetailsCardMessage.ToggledPullRequests() })
      .attr("aria-expanded", expanded ? "true" : "false")
      .class(ROW, TONE_MUTED, "w-full active:scale-100")
      .children(
        moreIcon(h, expanded),
        expanded
          ? m(msg("Show less"))
          : m(
              msg`${plural({ count: others.length }, { one: gtPart`Show ${{ count: others.length }} more`, other: gtPart`Show ${{ count: others.length }} more` })}`,
            ),
      ),
  );
}

const PUBLISH_ITEM = "\u0000publish";

/** apps/web GitActionsControl's quick action and its menu, with its progress and success rows. */
function gitRow(h: H, m: M, model: Shown, status: VcsStatusResult, access: GitAccess) {
  const quick = resolveQuickAction(status, m);
  const items = gitMenuItems(status, m);
  const running = model.gitProgress !== null;
  const canPublish = access.sourceControlWrite && status.isRepo && !status.hasPrimaryRemote;
  const notice = gitMenuNotice(status, m);
  const statusError = model.statusFailed ? m(msg("Git status is unavailable.")) : null;
  const hasMenuContent =
    canPublish ||
    notice !== null ||
    statusError !== null ||
    (access.sourceControlWrite && items.some((item) => !item.disabled));
  const disabledReason = !access.sourceControlWrite
    ? m(msg("This connection cannot change source control."))
    : quick.action === null
      ? (quick.hint ?? m(msg("This action is currently unavailable.")))
      : null;
  const quickAction = quick.action;
  const primaryContent = [
    icon(h, QUICK_ACTION_ICONS[quick.icon]),
    h.span.class("ml-0 truncate", LABEL).children(quick.label),
  ];
  const multiline = "h-auto min-h-8 py-1.5";
  const primary =
    model.gitProgress !== null
      ? h.div
          .attr("aria-disabled", "true")
          .class(SPLIT_PRIMARY, multiline, "cursor-default")
          .children(gitProgressContent(h, m, model.gitProgress))
      : model.gitSuccess !== null
        ? h.div
            .class(SPLIT_PRIMARY, multiline, "cursor-default")
            .children(
              gitSuccessContent(h, m, model.gitSuccess, createdChangeRequestTitle(status, m)),
            )
        : disabledReason !== null || quickAction === null
          ? Tooltip.Trigger(h, {
              key: "git-hint",
              label: disabledReason ?? m(msg("This action is currently unavailable.")),
              render: (trigger) =>
                trigger(h.button)
                  .attr("type", "button")
                  .attr("aria-disabled", "true")
                  .class(SPLIT_PRIMARY)
                  .children(...primaryContent),
            })
          : Tooltip.Trigger(h, {
              key: "git-run",
              label: quick.label,
              render: (trigger) =>
                PlainButton(h, {
                  element: trigger(h.button),
                  onPress: ThreadDetailsCardMessage.PressedQuickAction({ action: quickAction }),
                })
                  .class(SPLIT_PRIMARY)
                  .children(...primaryContent),
            });
  const label = m(msg("Git actions"));
  if (running) {
    return h.div
      .attr("role", "group")
      .attr("aria-label", label)
      .class(SPLIT, "bg-black/[0.035] dark:bg-white/[0.055]")
      .children(primary);
  }
  const chevronLabel = m(msg("Git action options"));
  const menuItems = [
    ...items.map((item) => ({
      value: item.value,
      label: item.label,
      disabled: !access.sourceControlWrite || item.disabled,
    })),
    ...(canPublish ? [{ value: PUBLISH_ITEM, label: m(msg("Publish repository...")) }] : []),
  ];
  return Menu.Root(h, {
    key: "git",
    props: { open: model.menu === "git", items: menuItems, align: "end" },
    onEmit: Menu.events(h, {
      onOpen: () => ThreadDetailsCardMessage.RequestedMenu({ menu: "git" }),
      onClose: () => ThreadDetailsCardMessage.RequestedMenu({ menu: null }),
      onPick: (value) =>
        value === PUBLISH_ITEM
          ? ThreadDetailsCardMessage.PressedPublishRepository()
          : value === "commit" || value === "push" || value === "create_pr"
            ? ThreadDetailsCardMessage.PickedGitAction({ action: value })
            : undefined,
    }),
    view: (menu) =>
      h.div
        .attr("role", "group")
        .attr("aria-label", label)
        .class(SPLIT)
        .children(
          primary,
          h.span.attr("aria-hidden", "true").class(SPLIT_DIVIDER),
          Tooltip.Trigger(h, {
            key: "split-chevron",
            label: chevronLabel,
            render: (trigger) =>
              trigger(menu.trigger({ element: h.button }))
                .attr("aria-label", chevronLabel)
                .attr("disabled", hasMenuContent ? undefined : "")
                .class(SPLIT_SECONDARY)
                .children(icon(h, ChevronDown)),
          }),
          Menu.Popup(h, menu)
            .attr("aria-label", chevronLabel)
            .class("w-[262px]")
            .children(
              items.map((item) => {
                const node = GIT_MENU_ICONS[item.value];
                return (
                  Menu.Item(h, menu, { value: item.value })
                    .key(item.value)
                    // apps/web explains a disabled item in a hover popover.
                    .attr("title", item.reason ?? undefined)
                    .children(node === undefined ? null : icon(h, node), item.label)
                );
              }),
              canPublish &&
                Menu.Item(h, menu, { value: PUBLISH_ITEM })
                  .key(PUBLISH_ITEM)
                  .children(icon(h, CloudUpload), m(msg("Publish repository..."))),
              notice !== null && h.p.class("px-2 py-1.5 text-xs text-warning").children(notice),
              statusError !== null &&
                h.p.class("px-2 py-1.5 text-xs text-destructive").children(statusError),
            ),
        ),
  });
}

/** apps/web's default-branch confirmation, for the action it holds. */
function pendingDefaultBranchDialog(
  h: H,
  m: M,
  pending: typeof PendingDefaultBranch.Type,
  status: VcsStatusResult | null,
  access: GitAccess,
  threadId: ThreadId | null,
) {
  const action = pending.run.action;
  if (action === "pull" || !isDefaultBranchAction(action)) return null;
  return defaultBranchDialog(h, m, {
    copy: defaultBranchDialogCopy(
      { action, branch: pending.branch, includesCommit: pending.includesCommit, status },
      m,
    ),
    featureBranchReason: featureBranchUnavailableReason(
      {
        action,
        branch: pending.branch,
        hasWorkingTreeChanges: status?.hasWorkingTreeChanges ?? true,
      },
      m,
    ),
    canContinue: access.sourceControlWrite,
    canBranch: canCreateFeatureBranch(access, threadId),
    onAbort: ThreadDetailsCardMessage.PressedAbortDefaultBranch(),
    onContinue: ThreadDetailsCardMessage.PressedContinueDefaultBranch({ featureBranch: false }),
    onBranch: ThreadDetailsCardMessage.PressedContinueDefaultBranch({ featureBranch: true }),
  });
}

function changesRow(h: H, m: M, changes: VcsChanges) {
  const base =
    changes.baseRef === null ? m(msg("Uncommitted")) : m(msg`vs ${{ ref: changes.baseRef }}`);
  return PlainButton(h, { onPress: ThreadDetailsCardMessage.PressedChanges() })
    .class(ROW)
    .children(
      icon(h, FileDiff),
      h.span.class("flex min-w-0 flex-1 items-baseline gap-1.5").children(
        h.span.class("shrink-0").children(m(msg("Changes"))),
        // A tooltip component nested in the row's button renders nothing, so the base names itself.
        h.span
          .attr("title", base)
          .class("min-w-0 truncate font-normal text-muted-foreground")
          .children(base),
        h.span
          .class("ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums")
          .children(
            h.span
              .class(changes.insertions ? "text-diff-addition-foreground" : "text-muted-foreground")
              .children(`+${formatDiffCount(changes.insertions)}`),
            h.span
              .class(changes.deletions ? "text-diff-deletion-foreground" : "text-muted-foreground")
              .children(`-${formatDiffCount(changes.deletions)}`),
          ),
      ),
    );
}

/** apps/web threadRelationshipStatusLabel. */
function statusLabel(status: string | null, m: M) {
  switch (status) {
    case "preparing":
    case "starting":
      return m(msg({ context: "agent status" })`Starting`);
    case "running":
    case "in_progress":
      return m(msg({ context: "agent status" })`Running`);
    case "pending":
    case "queued":
      return m(msg({ context: "agent status" })`Queued`);
    case "waiting":
    case "blocked":
      return m(msg({ context: "agent status" })`Waiting`);
    case "completed":
      return m(msg({ context: "agent status" })`Done`);
    case "failed":
    case "error":
      return m(msg({ context: "agent status" })`Failed`);
    case "cancelled":
    case "interrupted":
      return m(msg({ context: "agent status" })`Stopped`);
    case "rolled_back":
      return m(msg({ context: "agent status" })`Reverted`);
    case "idle":
      return m(msg({ context: "agent status" })`Idle`);
    default:
      return m(msg({ context: "agent status" })`Unknown`);
  }
}

const statusDot = (status: string | null) =>
  status === "running" || status === "in_progress" || status === "pending" || status === "waiting"
    ? "bg-info"
    : status === "failed" || status === "error"
      ? "bg-destructive"
      : status === "completed"
        ? "bg-success"
        : "bg-muted-foreground/45";

/** apps/web ThreadLineageWorkflowRow `phaseStatusLabel`. */
function phaseStatus(phase: WorkflowPhase, m: M) {
  if (phase.state === "running") return m(msg({ context: "workflow phase status" })`running`);
  if (phase.members.some((member) => member.status === "failed")) {
    return m(msg({ context: "workflow phase status" })`failed`);
  }
  if (
    phase.members.some((member) => member.status === "cancelled" || member.status === "interrupted")
  ) {
    return m(msg({ context: "workflow phase status" })`stopped`);
  }
  return phase.state === "done"
    ? m(msg({ context: "workflow phase status" })`done`)
    : m(msg({ context: "workflow phase status" })`not started`);
}

const statusGlyph = (h: H, glyph: IconNode, status: string | null) =>
  h.span
    .class("relative inline-flex size-4 shrink-0 items-center justify-center")
    .children(
      icon(h, glyph),
      h.span
        .attr("aria-hidden", "true")
        .class(
          "absolute -right-1 -bottom-1 size-2 rounded-full border-2 border-card",
          statusDot(status),
        ),
    );

const stopButton = (
  h: H,
  label: string,
  tooltip: string,
  onPress: ThreadDetailsCardMessage,
  busy: boolean,
  disabled: boolean,
) =>
  PlainButton(h, { onPress })
    .attr("aria-label", label)
    .attr("title", tooltip)
    .attr("disabled", disabled ? "" : undefined)
    .class(ICON_ACTION, "text-destructive")
    .children(
      busy
        ? Spinner(h, { size: 12 })
        : LucideIcon(h, Square, { size: 12 }).attr("class", "size-3 fill-current"),
    );

function workflowMemberRow(h: H, m: M, member: WorkflowMember) {
  const threadId = member.childThreadId;
  return h.li.key(member.id).children(
    PlainButton(h, {
      onPress:
        threadId === null
          ? ThreadDetailsCardMessage.CompletedAction()
          : ThreadDetailsCardMessage.PressedSideChatRow({ threadId }),
    })
      .attr("aria-label", m(msg`Open ${{ title: member.title }} chat`))
      .attr("disabled", threadId === null ? "" : undefined)
      .class(ROW)
      .children(
        statusGlyph(h, Bot, member.status),
        h.span.class("min-w-0 flex-1 truncate").children(member.title),
        h.span.class("sr-only").children(member.status),
      ),
  );
}

function lineageRow(h: H, m: M, row: LineageRow, model: Shown) {
  const failed = row.status === "failed" || row.status === "error";
  const sideChat = row.group === "sideChats";
  const glyph = sideChat
    ? MessagesSquare
    : row.kind === "parent"
      ? CornerLeftUp
      : row.kind === "subagent"
        ? Bot
        : GitFork;
  const title = row.title ?? row.threadId;
  const merge = model.facts?.mergeBack ?? null;
  const isMergeTarget = merge !== null && merge.targetThreadId === row.threadId;
  const workflow = row.workflow;
  const busy = model.lineageBusy;
  const label = statusLabel(row.status, m);
  // apps/web useSideThreadTrigger: a child agent or side chat opens beside the thread; a modified
  // or middle click opens it in its place.
  const opensBeside = sideChat || row.kind === "subagent";
  const link = h.button
    .attr("type", "button")
    .on("click", ({ meta, ctrl, shift }) =>
      opensBeside && !(meta || ctrl || shift)
        ? ThreadDetailsCardMessage.PressedSideChatRow({ threadId: row.threadId })
        : ThreadDetailsCardMessage.PressedLineageRow({ threadId: row.threadId }),
    )
    .on("mouseup", ({ button }) =>
      button === 1
        ? ThreadDetailsCardMessage.PressedLineageRow({ threadId: row.threadId })
        : undefined,
    )
    .class(isMergeTarget || workflow !== null ? SPLIT_PRIMARY : ROW)
    .attr("title", title)
    .attr("aria-label", isMergeTarget ? `${title} ${label}` : undefined)
    .children(
      statusGlyph(h, glyph, row.status),
      h.span
        .class("min-w-0 flex-1")
        .children(
          h.span
            .class("block truncate text-left text-sm font-medium leading-4 text-foreground/85")
            .children(title),
        ),
      row.kind !== "subagent" &&
        LucideIcon(h, ArrowRight, { size: 12 }).attr(
          "class",
          "size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100",
        ),
      !isMergeTarget &&
        h.span
          .class(
            workflow !== null
              ? "sr-only"
              : `shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${row.stop !== null ? "group-hover:opacity-0 group-focus-within:opacity-0" : ""}`,
          )
          .children(label),
    );
  if (workflow !== null) {
    const open = model.workflowOpen[row.threadId] ?? false;
    return h.li
      .key(row.threadId)
      .class("group")
      .attr("data-workflow-expanded", open ? "" : undefined)
      .children(
        h.div.class("relative", SPLIT).children(
          link,
          workflow.stop !== null &&
            h.div
              .class("absolute right-9 top-1/2 -translate-y-1/2", HOVER_REVEAL)
              .children(
                stopButton(
                  h,
                  m(msg`Stop workflow ${{ label: workflow.label }}`),
                  m(msg("Stop entire workflow")),
                  ThreadDetailsCardMessage.PressedStopWorkflow({ threadId: row.threadId }),
                  busy === row.threadId,
                  busy !== null,
                ),
              ),
          h.span.attr("aria-hidden", "true").class(SPLIT_DIVIDER),
          PlainButton(h, {
            onPress: ThreadDetailsCardMessage.ToggledWorkflow({ threadId: row.threadId }),
          })
            .attr("aria-expanded", open ? "true" : "false")
            .attr(
              "aria-label",
              open
                ? m(msg`Collapse ${{ label: workflow.label }}`)
                : m(msg`Expand ${{ label: workflow.label }}`),
            )
            .class(SPLIT_SECONDARY)
            .children(icon(h, ChevronDown, `transition-transform ${open ? "rotate-180" : ""}`)),
        ),
        open &&
          h.ul.class("m-0 list-none p-0 ps-6.5").children(
            workflow.phases.map((phase) => {
              const key = `${row.threadId}:${phase.index}`;
              const phaseOpen = model.phaseOpen[key] ?? phase.state === "running";
              const status = phaseStatus(phase, m);
              const phaseFailed = phase.members.some((member) => member.status === "failed");
              return h.li.key(key).children(
                PlainButton(h, {
                  onPress: ThreadDetailsCardMessage.ToggledPhase({ key, open: !phaseOpen }),
                })
                  .attr("aria-expanded", phaseOpen ? "true" : "false")
                  .attr(
                    "aria-label",
                    phaseOpen
                      ? m(msg`Collapse ${{ title: phase.title }} phase, ${{ status }}`)
                      : m(msg`Expand ${{ title: phase.title }} phase, ${{ status }}`),
                  )
                  .class(ROW, phase.state === "running" ? "" : TONE_MUTED)
                  .children(
                    icon(h, ChevronDown, `transition-transform ${phaseOpen ? "" : "-rotate-90"}`),
                    h.span.class("min-w-0 flex-1 truncate", LABEL).children(phase.title),
                    phaseFailed &&
                      h.span
                        .class("shrink-0 text-2xs font-normal text-destructive")
                        .children(m(msg({ context: "workflow phase status" })`Failed`)),
                    h.span
                      .class("shrink-0 text-2xs font-normal tabular-nums text-muted-foreground")
                      .children(
                        m(
                          msg`${plural({ count: phase.members.length }, { one: gtPart`${{ settled: phase.settledCount }}/${{ count: phase.members.length }} agent`, other: gtPart`${{ settled: phase.settledCount }}/${{ count: phase.members.length }} agents` })}`,
                        ),
                      ),
                  ),
                phaseOpen &&
                  h.ul
                    .class("m-0 list-none p-0")
                    .children(phase.members.map((member) => workflowMemberRow(h, m, member))),
              );
            }),
            workflow.unphased.map((member) => workflowMemberRow(h, m, member)),
            workflow.phases.length === 0 &&
              workflow.unphased.length === 0 &&
              h.li
                .class("px-2.5 py-1.5 text-2xs text-muted-foreground/70")
                .children(m(msg("No agents yet"))),
          ),
      );
  }
  const parentTitle = isMergeTarget ? row.title : null;
  return h.li
    .key(row.threadId)
    .class("group relative flex h-8 items-center rounded-lg")
    .children(
      isMergeTarget && merge !== null
        ? h.div.class(SPLIT).children(
            link,
            h.span.attr("aria-hidden", "true").class(SPLIT_DIVIDER),
            PlainButton(h, { onPress: ThreadDetailsCardMessage.PressedMergeBack() })
              .attr(
                "aria-label",
                parentTitle
                  ? m(msg`Merge back to ${{ parentTitle }}`)
                  : m(msg("Merge back to source conversation")),
              )
              .attr(
                "title",
                merge.runId === null
                  ? m(msg("Complete a run in this fork before merging it back"))
                  : parentTitle
                    ? m(msg`Merge this conversation back into ${{ parentTitle }}`)
                    : m(msg("Merge this conversation back into its source")),
              )
              .attr("aria-disabled", merge.runId === null || busy !== null ? "true" : undefined)
              .class(SPLIT_SECONDARY)
              .children(
                busy === "merge"
                  ? Spinner(h, { size: 12 })
                  : LucideIcon(h, GitMerge, { size: 12 }).attr("class", "size-3"),
              ),
            h.span
              .class("shrink-0 ps-1 pe-2.5 text-2xs font-medium text-muted-foreground")
              .children(label),
          )
        : link,
      row.stop !== null &&
        h.div
          .class("absolute right-1 top-1/2 -translate-y-1/2", HOVER_REVEAL)
          .children(
            stopButton(
              h,
              m(msg`Stop subagent ${{ threadTitle: title }}`),
              m(msg("Stop subagent")),
              ThreadDetailsCardMessage.PressedStopSubagent({ threadId: row.threadId }),
              busy === row.threadId,
              busy !== null,
            ),
          ),
    );
}

/** apps/web ThreadRelationshipsPanel's side chats: their own section after the lineage. */
/** apps/web ThreadRelationshipsPanel's heading menu: disconnect the thread's agent session. */
function disconnectMenu(h: H, m: M, model: Shown) {
  const DETACH = "detach";
  const label = m(msg("More thread actions"));
  return Menu.Root(h, {
    key: "lineage-actions",
    props: {
      open: model.menu === "lineage",
      items: [{ value: DETACH, label: m(msg("Disconnect agent session")) }],
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => ThreadDetailsCardMessage.RequestedMenu({ menu: "lineage" }),
      onClose: () => ThreadDetailsCardMessage.RequestedMenu({ menu: null }),
      onPick: () => ThreadDetailsCardMessage.PressedDisconnect(),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        menu
          .trigger({ element: h.button })
          .attr("aria-label", label)
          .attr("title", label)
          .attr("disabled", model.lineageBusy !== null ? "" : undefined)
          .class(ICON_ACTION)
          .children(LucideIcon(h, MoreHorizontal, { size: 14 }).attr("class", "size-3.5")),
        Menu.Popup(h, menu, { minWidth: "60" })
          .attr("aria-label", label)
          .children(
            Menu.Item(h, menu, { value: DETACH }).children(
              LucideIcon(h, Unplug, { size: 14 }).attr("class", "size-3.5"),
              m(msg("Disconnect agent session")),
            ),
          ),
      ),
  });
}

function sideChatsSection(h: H, m: M, model: Shown, relations: ThreadRelations) {
  const rows = relations.lineage.filter((row) => row.group === "sideChats");
  if (rows.length === 0) return null;
  const running = rows.filter((row) => row.status === "running").length;
  const shown = model.lineageShown.sideChats ?? LINEAGE_INITIAL_COUNT;
  const hidden = rows.length - Math.min(shown, rows.length);
  return h.section
    .attr("data-thread-side-chats-panel", "")
    .attr("aria-labelledby", "thread-details-side-chats-heading")
    .class(SECTION, SECTION_RULE)
    .children(
      h.div.class("mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5").children(
        h.h3
          .attr("id", "thread-details-side-chats-heading")
          .class("min-w-0 truncate text-2xs font-medium text-muted-foreground select-none")
          .children(
            running > 0
              ? m(msg`Side chats · ${{ runningSideChats: running }} running`)
              : m(msg("Side chats")),
          ),
      ),
      h.ul
        .attr("aria-label", m(msg("Related threads")))
        .class("m-0 max-h-[13.5rem] list-none overflow-y-auto p-0")
        .children(rows.slice(0, shown).map((row) => lineageRow(h, m, row, model))),
      hidden > 0 &&
        PlainButton(h, {
          onPress: ThreadDetailsCardMessage.PressedShowMoreLineage({ group: "sideChats" }),
        })
          .class(
            "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]",
          )
          .children(
            LucideIcon(h, Plus, { size: 16 }).attr("class", "size-4 shrink-0"),
            m(
              msg`${plural({ count: Math.min(hidden, LINEAGE_PAGE_COUNT) }, { one: gtPart`Show ${{ count: Math.min(hidden, LINEAGE_PAGE_COUNT) }} more`, other: gtPart`Show ${{ count: Math.min(hidden, LINEAGE_PAGE_COUNT) }} more` })}`,
            ),
          ),
    );
}

/** apps/web ThreadRelationshipsPanel's lineage section. */
function lineageSection(
  h: H,
  m: M,
  model: Shown,
  relations: ThreadRelations,
  facts: ThreadFacts | null,
  visible: ThreadDetailsVisibility,
) {
  const groups = [
    { id: "related", label: null as string | null },
    { id: "active", label: null },
    { id: "previous", label: m(msg("Previous agents")) },
  ].map((group) => ({
    ...group,
    rows: relations.lineage.filter((row) => row.group === group.id),
  }));
  const canDetach = facts?.canDetach === true;
  const hasSideChats = relations.lineage.some((row) => row.group === "sideChats");
  if (
    groups.every((group) => group.rows.length === 0) &&
    relations.runningCount === 0 &&
    // Disconnect lives in this heading, so a thread with only side chats still shows it.
    !(canDetach && hasSideChats && visible.sideChats)
  ) {
    return null;
  }
  // A lone "Previous agents" row names itself; the heading returns for status or actions.
  const showHeading =
    relations.runningCount > 0 ||
    canDetach ||
    groups[0]!.rows.length > 0 ||
    groups[1]!.rows.length > 0;
  return h.section
    .attr("data-thread-relationships-panel", "")
    .attr(
      "aria-label",
      showHeading
        ? undefined
        : m(msg({ context: "thread details section: parent and child agents" })`Lineage`),
    )
    .attr("aria-labelledby", showHeading ? "thread-details-lineage-heading" : undefined)
    .class(SECTION, SECTION_RULE)
    .children(
      showHeading &&
        h.div.class("mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5").children(
          h.h3
            .attr("id", "thread-details-lineage-heading")
            .class("min-w-0 truncate text-2xs font-medium text-muted-foreground select-none")
            .children(
              relations.runningCount > 0
                ? m(msg`Lineage · ${{ runningCount: relations.runningCount }} running`)
                : m(msg({ context: "thread details section: parent and child agents" })`Lineage`),
            ),
          canDetach && disconnectMenu(h, m, model),
        ),
      groups.map((group) => {
        if (group.rows.length === 0) return null;
        const open = model.lineageOpen[group.id] ?? group.id !== "previous";
        const shown = model.lineageShown[group.id] ?? LINEAGE_INITIAL_COUNT;
        const hidden = group.rows.length - Math.min(shown, group.rows.length);
        const failedCount = group.rows.filter(
          (row) => row.status === "failed" || row.status === "error",
        ).length;
        return h.div.key(group.id).children(
          group.label !== null &&
            PlainButton(h, {
              onPress: ThreadDetailsCardMessage.ToggledLineageGroup({ group: group.id }),
            })
              .attr("aria-expanded", open ? "true" : "false")
              .class(ROW)
              .children(
                icon(h, Bot),
                h.span.class("min-w-0 flex-1 truncate", LABEL).children(group.label),
                failedCount > 0 &&
                  h.span
                    .class("shrink-0 text-2xs font-normal text-destructive")
                    .children(m(msg`${{ count: failedCount }} failed`)),
                !open &&
                  h.span
                    .class("shrink-0 text-xs font-normal tabular-nums text-muted-foreground")
                    .children(String(group.rows.length)),
                icon(h, ChevronDown, `transition-transform ${open ? "" : "-rotate-90"}`),
              ),
          open &&
            h.div.class("contents").children(
              h.ul
                .attr("tabindex", "-1")
                .attr("aria-label", m(msg("Related threads")))
                .class(
                  "m-0 max-h-[13.5rem] list-none overflow-y-auto p-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                )
                .children(group.rows.slice(0, shown).map((row) => lineageRow(h, m, row, model))),
              hidden > 0 &&
                PlainButton(h, {
                  onPress: ThreadDetailsCardMessage.PressedShowMoreLineage({ group: group.id }),
                })
                  .class(
                    "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]",
                  )
                  .children(
                    LucideIcon(h, Plus, { size: 16 }).attr("class", "size-4 shrink-0"),
                    m(
                      msg`${plural({ count: Math.min(hidden, LINEAGE_PAGE_COUNT) }, { one: gtPart`Show ${{ count: Math.min(hidden, LINEAGE_PAGE_COUNT) }} more`, other: gtPart`Show ${{ count: Math.min(hidden, LINEAGE_PAGE_COUNT) }} more` })}`,
                    ),
                  ),
            ),
        );
      }),
    );
}
