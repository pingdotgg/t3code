import * as Command from "effect/ui/Command";
import { editorDisplayName } from "@t3tools/client-runtime/contract-labels";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import { bidiTitle, withIsolatedName } from "../../lib/bidi.ts";
import { StoredLastInvokedScripts } from "./lastInvokedScripts.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { branchChangesStatusRevision } from "@t3tools/client-runtime/state/revisionedQuery";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import { EditorId } from "@t3tools/contracts/editor";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ClientSettings, ServerSettings } from "@t3tools/contracts/settings";
import { type ServerConfig as ServerConfigSchema } from "@t3tools/contracts/server";
import { ProjectScript } from "@t3tools/contracts/project";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { type IssueDetail, ThreadIssueLink } from "@t3tools/contracts/issue";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { VcsRef, VcsStatusResult } from "@t3tools/contracts/git";
import { changesBaseRefLabel } from "@t3tools/client-runtime/state/vcs";
import { buildRemoteOpenUrl } from "@t3tools/contracts/editor";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { projectScriptMenuLabel } from "@t3tools/shared/projectScriptsCopy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  ArrowRight,
  Bot,
  ChevronDown,
  CornerLeftUp,
  FileDiff,
  Folder,
  FolderGit2,
  GitBranchPlus,
  GitFork,
  GitMerge,
  GripVertical,
  CircleDot,
  MessageSquare,
  MessagesSquare,
  MoreHorizontal,
  SlidersHorizontal,
  Square,
  SquareArrowOutUpRight,
  Unplug,
  Laptop,
  PanelRight,
  Plus,
  type IconNode,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LivePreviewServers } from "../../queries/LivePreviewServers.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveThreadFacts } from "../../queries/LiveThreadFacts.ts";
import { LiveSubagentsSummary } from "../../queries/LiveSubagentsSummary.ts";
import type { SubagentsSummary } from "../../domain/thread/subagentsOverview.ts";
import { LiveThreadRelations } from "../../queries/LiveThreadRelations.ts";
import { LiveThreadTaskList } from "../../queries/LiveThreadTaskList.ts";
import { commitDialogStatus, LiveVcsStatus } from "../../queries/LiveVcsStatus.ts";
import { GetTaskFolder } from "../../queries/GetTaskFolder.ts";
import { ListProjectFolders } from "../../queries/ListProjectFolders.ts";
import { LiveProjectTracksFolders } from "../../queries/LiveProjectTracksFolders.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import type { ClientError, RpcUnavailableError } from "../../services/Environments.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import {
  keybindingsOf,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../lib/keybindings.ts";
import { storedJson } from "../../lib/storage.ts";
import {
  ThreadDetailsIssuesExpanded,
  ThreadDetailsPullRequestsExpanded,
  threadDetailsExpandedKey,
} from "./threadDetailsExpanded.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { GetIssue } from "../issue/issueQueries.ts";
import { diffCountsLabel, diffTotal } from "../../lib/diffStats.ts";
import { ProjectScriptItem } from "../../model.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as DiffQueries from "../panel/diffQueries.ts";
import * as T3Server from "../../services/T3Server.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import {
  ContextMenu,
  LucideIcon,
  Menu,
  PlainButton,
  Skeleton,
  Spinner,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { readDiffSelection } from "../panel/diffSelection.ts";
import { ChangeBreakdownGrid } from "../pullRequest/ChangeBreakdownGrid.ts";
import {
  ActorAvatar,
  HostMark,
  IssueStateGlyph,
  providerPresentation,
} from "../pullRequest/presentation.ts";
import { LinkedThreadTarget, PanelAsk } from "../panel/panelRequest.ts";
import { LiveLinkedThreadOpen, linkedThreadOpenOf } from "./sideThreadOpen.ts";
import { ScriptIcon } from "../scriptIcon.ts";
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
import { FitDetailsDensity, ThreadDetailsDensity } from "./details/detailsDensity.ts";
import { BranchMenu } from "./details/BranchMenu.ts";
import { SwitchThreadRefArgs, threadRefSwitcher } from "./details/switchThreadRef.ts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { AgentElapsed } from "./AgentElapsed.ts";
import { RepositoriesSection } from "./details/RepositoriesSection.ts";
import { ServersSection } from "./details/ServersSection.ts";
import { TasksSection } from "./details/TasksSection.ts";
import { DetailsPullRequest, DetailsPullRequestProps } from "./detailsPullRequest.ts";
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
import { accessOf, canCreateFeatureBranch, GetGitAccess, type GitAccess } from "./gitAccess.ts";
import {
  FailedCommits,
  failedCommitKey,
  forgetLandedCommit,
  reopenedCommit,
} from "./failedCommits.ts";
import { gitActionsControl, pendingDefaultBranchDialog } from "./gitActionViews.ts";
import {
  changedFileTarget,
  editorUnavailableToast,
  ExpireGitSuccess,
  featureBranchRefused,
  gitControlFields,
  gitFailureToast,
  threadToastScope,
  gitRunMessages,
  initialGitControl,
  OpenChangedFile,
  openFileMessages,
  planGitRun,
  preferredEditor,
  quickRun,
  RunGitAction,
  type GitRun,
} from "./gitRun.ts";
import { resolveChanges, VcsChanges } from "./vcs.ts";
import {
  GetRemoteCapableEditors,
  LiveRemoteOpen,
  OpenRemoteEditorUrl,
  type RemoteOpenState,
  storedRemoteOpenHintSeen,
} from "../files/remoteOpen.ts";

// Opened only from the git actions; each loads on first use.
const CommitDialog = Component.lazy("CommitDialog", () =>
  import("../panel/CommitDialog.ts").then((module) => module.CommitDialog),
);
const PublishRepositoryDialog = Component.lazy("PublishRepositoryDialog", () =>
  import("./PublishRepositoryDialog.ts").then((module) => module.PublishRepositoryDialog),
);
const DetailsScriptEditor = Component.lazy("DetailsScriptEditor", () =>
  import("./detailsScriptEditor.ts").then((module) => module.DetailsScriptEditor),
);

const ScriptSettings = ServerSettings.mapFields(
  Struct.pick([
    "defaultProjectScripts",
    "projectScriptOverrides",
    "projectSettingsFolded",
    "projectSettingsOverrides",
  ]),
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
  /** A new-thread draft's project, which has no thread relations to name it. */
  projectId: Schema.optional(ProjectId),
  /** A New worktree draft's base, as its branch picker names it ("From main (remote)"). */
  branchLabel: Schema.optional(Schema.String),
  /** A new-thread draft owns its branch: a picked ref is reported, not checked out here. */
  draftPicksBranch: Schema.optional(Schema.Boolean),
  /** A draft whose new worktree doesn't exist yet: `cwd` is the checkout, whose changes it won't get. */
  awaitsNewWorktree: Schema.optional(Schema.Boolean),
  /** apps/web's workspace mutation id: a move reads the Changes totals again. */
  workspaceRevision: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The next message hands the conversation to a provider that starts its own, so the context
   * window shown is still the previous provider's until its run starts: the meter leaves it out.
   */
  handoffPending: Schema.optional(Schema.Boolean),
});

export const ThreadDetailsCardMessage = UiSchema.TaggedEnum({
  /** Git status for the folder stored a new result. */
  ReceivedStatus: {},
  ChangedWorkspaceRevision: { revision: Schema.NullOr(Schema.String) },
  ReceivedScriptSettings: { settings: ScriptSettings },
  LoadedBranchChanges: { changes: Schema.NullOr(VcsChanges) },
  RequestedMenu: { menu: OpenMenu },
  PickedEditor: { editor: EditorId },
  PressedOpenInEditor: {},
  /** A mouse or pen over the Open-in group, or keyboard focus in it, with Shift as it was. */
  HoveredOpenIn: { on: Schema.Boolean, shift: Schema.Boolean },
  FocusedOpenIn: { on: Schema.Boolean },
  ChangedShiftHeld: { held: Schema.Boolean },
  OpenedRemoteEditor: { editor: EditorId, opened: Schema.Boolean },
  PressedRunScript: { id: Schema.String },
  PressedAddScript: {},
  ClosedScriptEditor: {},
  SwitchedBranch: { ref: VcsRef },
  CreatedBranch: { refName: Schema.String },
  PressedQuickAction: { action: QuickAction },
  PickedGitAction: { action: GitMenuAction },
  ClosedCommitDialog: {},
  PressedRetryCommitFiles: {},
  RequestedCommit: {
    message: Schema.String,
    featureBranch: Schema.Boolean,
    filePaths: Schema.NullOr(Schema.Array(Schema.String)),
    excluded: Schema.Array(Schema.String),
  },
  RequestedOpenChangedFile: { path: Schema.String },
  PressedPublishRepository: {},
  ClosedPublishDialog: {},
  PressedAbortDefaultBranch: {},
  PressedContinueDefaultBranch: { featureBranch: Schema.Boolean },
  ...gitRunMessages,
  ...openFileMessages,
  PressedChanges: {},
  ToggledPullRequests: {},
  ToggledLineageGroup: { group: Schema.String },
  PressedShowMoreLineage: { group: Schema.String },
  PressedLineageRow: { threadId: ThreadId },
  /** apps/web RemoteSubagentRow: a remote task's thread opens there, or read through the link. */
  PressedRemoteLineageRow: {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    label: Schema.String,
    title: Schema.String,
  },
  PressedSideChatRow: { threadId: ThreadId },
  /** The checkout as re-read after a stopped push, and the branch that push made. */
  ReadCheckoutAfterCancel: { branch: Schema.String, refName: Schema.NullOr(Schema.String) },
  PressedOpenSubagentsPanel: {},
  CompletedAction: {},
  FailedAction: { message: Schema.String },
  RequestedComposerInsert: { text: Schema.String },
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
  OpenedItemsMenu: { x: Schema.Number, y: Schema.Number },
  ChangedDensity: { density: Schema.Literals(["full", "compact", "essential"]) },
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
  /** A remote task's thread on an environment this client is connected to: open it there. */
  RequestedOpenRemoteThread: { environmentId: EnvironmentId, threadId: ThreadId },
  /** A remote task's thread, read-only through this environment's link, in the right panel. */
  RequestedOpenLinkedThread: { target: LinkedThreadTarget },
  /** A side chat opens in the right panel, as apps/web's details card opens it. */
  RequestedOpenSideChat: { threadId: ThreadId },
  /** apps/web's Lineage "Open subagents in panel": the right panel's Subagents tab. */
  RequestedOpenSubagentsPanel: {},
  FailedAction: { message: Schema.String },
  RequestedComposerInsert: { text: Schema.String },
  /** The draft's branch, picked in this card's branch menu (apps/web's shared branch selector). */
  PickedDraftBranch: { branch: Schema.String },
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
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      threadId: Schema.NullOr(ThreadId),
      /** Past the cached read: the agent may have changed the workspace since. */
      fresh: Schema.optional(Schema.Boolean),
    },
    success: ThreadDetailsCardMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<DiffQueries.GitDiffQuery | Query.Cache>();
      const settings = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ environmentId, cwd, threadId, fresh }) =>
        Effect.gen(function* () {
          // The Diff panel's base and whitespace setting, so both read one comparison.
          const selection = Option.fromNullishOr(
            threadId === null ? null : readDiffSelection({ environmentId, threadId }),
          );
          const client = yield* Stream.runHead(settings.clientSettings);
          const input = {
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
          };
          if (fresh === true) yield* DiffQueries.invalidateBranchDiffTotals(input);
          // The panel's own cache entry, so opening it after the card paints at once.
          return yield* DiffQueries.branchDiffTotals(input);
        }).pipe(
          Effect.provideContext(context),
          Effect.orElseSucceed(() => null),
          Effect.map((changes) => ThreadDetailsCardMessage.LoadedBranchChanges({ changes })),
        );
    }),
  );
}

// apps/web writes the branch without waiting on or surfacing the result; a failure is logged.
export class FollowBranch extends Command.Service<FollowBranch>()("t3/thread/FollowBranch", {
  args: { threadId: ThreadId, branch: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId, branch }) =>
        server.setThreadBranch({ threadId, branch }).pipe(
          Effect.catch((error) => Effect.logWarning("Following the new branch failed", error)),
          Effect.as(Component.noop),
        );
    }),
  );
}

/** apps/web's branchFollower.canFollow: a thread the user may change, not already on `branch`. */
const canFollowBranch = (
  props: { readonly threadId: ThreadId | null; readonly branch: string | null },
  operate: boolean,
  branch: string,
) => props.threadId !== null && props.branch !== branch && operate;

// apps/web: a stopped push re-reads the checkout before the thread follows the branch it made.
export class ReadCheckoutAfterCancel extends Command.Service<ReadCheckoutAfterCancel>()(
  "t3/thread/ReadCheckoutAfterCancel",
  {
    args: { cwd: Schema.String, branch: Schema.String },
    success: ThreadDetailsCardMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ cwd, branch }) =>
        api
          .checkedOutBranch(cwd)
          .pipe(
            Effect.map((refName) =>
              ThreadDetailsCardMessage.ReadCheckoutAfterCancel({ branch, refName }),
            ),
          );
    }),
  );
}

export class RefreshVcsStatus extends Command.Service<RefreshVcsStatus>()(
  "t3/thread/RefreshVcsStatus",
  {
    args: { cwd: Schema.String },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ cwd }) => api.refreshVcsStatus(cwd).pipe(Effect.as(Component.noop));
    }),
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
                .openInEditor({ cwd: action.path ?? cwd, editor: action.editor, exactPath: true })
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

/**
 * apps/web BranchToolbarBranchSelector `selectBranch` for a thread: a ref checked out in another
 * worktree moves the thread into that worktree instead of switching this checkout.
 */
export class SwitchThreadRef extends Command.Service<SwitchThreadRef>()(
  "t3/thread/SwitchThreadRef",
  {
    args: SwitchThreadRefArgs.fields,
    success: ThreadDetailsCardMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      threadRefSwitcher,
      (switchRef) => (args) =>
        switchRef(args).pipe(
          Effect.match({
            onSuccess: () => ThreadDetailsCardMessage.CompletedAction(),
            onFailure: (message) => ThreadDetailsCardMessage.FailedAction({ message }),
          }),
        ),
    ),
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

/** apps/web OpenInPicker: Shift over the picker shows Cursor under its own name. */
const followsShift = (
  model: Pick<Model, "openInHovered" | "openInFocused" | "menu">,
  editors: ReadonlyArray<EditorId>,
) =>
  (model.openInHovered || model.openInFocused || model.menu === "editor") &&
  editors.includes("cursor");

/** apps/web editorLabelForPlatform: the file manager is named for the platform. */
function editorLabel(editor: EditorId, m: M, shiftHeld = false) {
  if (editor !== "file-manager") return editorDisplayName(editor, m, shiftHeld);
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  if (isMacPlatform(platform)) return "Finder";
  if (/win/i.test(platform)) {
    return m(msg({ context: "the Windows file manager app" })`File Explorer`);
  }
  return m(msg({ context: "the Linux file manager app" })`Files`);
}

const ADD_SCRIPT = "\u0000add-script";
const LINEAGE_INITIAL_COUNT = 6;
const LINEAGE_PAGE_COUNT = 12;

type H = Html.H<ThreadDetailsCardMessage>;
type Model = typeof ThreadDetailsCardModel.Type;

const ThreadDetailsCardModel = Schema.Struct({
  branchChanges: Schema.NullOr(VcsChanges),
  /** The git status revision the branch diff was last loaded for. */
  branchChangesRevision: Schema.NullOr(Schema.String),
  /** The workspace revision the branch diff was last loaded under. */
  branchChangesWorkspace: Schema.NullOr(Schema.String),
  scriptSettings: Schema.NullOr(ScriptSettings),
  menu: OpenMenu,
  /** The editor picked last; the server's config lists the ones it detected. */
  editor: Schema.NullOr(EditorId),
  /** apps/web's one-time "Opens over SSH" hint was seen: a remote link opened once. */
  remoteHintSeen: Schema.Boolean,
  openInHovered: Schema.Boolean,
  openInFocused: Schema.Boolean,
  /** Shift, followed only while the Open-in group is hovered, focused or open. */
  shiftHeld: Schema.Boolean,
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
  ...gitControlFields,
  /** apps/web's card density: what fits above a floating preview or in a short window. */
  density: ThreadDetailsDensity,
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
  /** The open commit dialog's status, with the working tree's files. */
  readonly commitStatus: ReturnType<typeof commitDialogStatus>;
  readonly editors: ReadonlyArray<EditorId>;
  /** apps/web's remote open state: how an editor here reaches the thread's machine. */
  readonly remote: typeof LiveRemoteOpen.success.Type;
  /** The user's keymap; the defaults until the config answers. */
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly relations: ThreadRelations | null;
  readonly facts: ThreadFacts | null;
  /** The Subagents tab's own answer, which leaves out archived children; read only while
   * Lineage lists a finished subagent. */
  readonly subagentsAvailable: boolean;
  /** How a remote task's thread opens from here: on its machine, or read through the link. */
  readonly remoteOpenMode: (environmentId: EnvironmentId) => "direct" | "linked";
  /** The thread's machine, whose host stamps its agents' times. */
  readonly threadEnvironmentId: EnvironmentId;
  /** apps/web's defaults until client settings answer. */
  readonly itemSettings: ThreadDetailsItemSettings;
  /** The thread's whole pull request and issue lists show; kept per thread. */
  readonly pullRequestsExpanded: boolean;
  readonly issuesExpanded: boolean;
}

/** The Model with what the queries hold, for the view and the helpers it calls. */
type Shown = Model & Fetched;

interface CardQueries {
  readonly vcs: AsyncResult.AsyncResult<VcsStatusResult, RpcUnavailableError>;
  readonly commitFiles: ReadonlyArray<{
    readonly result: AsyncResult.AsyncResult<VcsStatusResult, RpcUnavailableError>;
  }>;
  readonly access: AsyncResult.AsyncResult<GitAccess, unknown>;
  readonly config: AsyncResult.AsyncResult<ServerConfigSchema, never>;
  readonly settings: AsyncResult.AsyncResult<ClientSettings, never>;
  readonly relations: AsyncResult.AsyncResult<ThreadRelations, ClientError>;
  readonly facts: AsyncResult.AsyncResult<ThreadFacts, ClientError>;
  readonly subagents: AsyncResult.AsyncResult<SubagentsSummary, ClientError>;
  readonly remoteOpen: AsyncResult.AsyncResult<typeof LiveRemoteOpen.success.Type, never>;
  readonly remoteEditors: AsyncResult.AsyncResult<ReadonlyArray<EditorId>, never>;
  readonly linkedOpens: Component.KeyedResults<typeof LiveLinkedThreadOpen>;
}

type CardStep = Component.Update<
  Model,
  ThreadDetailsCardMessage,
  typeof ThreadDetailsCardEvents.Type,
  typeof ThreadDetailsCardProps.Type
> & { readonly queries: CardQueries };

/** apps/web runGitActionWithToast, replacing the last success when a run starts. */
function requestGit($: CardStep, patch: Partial<Model>, run: GitRun, skipPrompt: boolean) {
  const plan = planGitRun({
    status: valueOf($.queries.vcs),
    access: accessOf($.queries.access),
    running: $.model.gitProgress !== null,
    run,
    skipPrompt,
  });
  switch (plan._tag) {
    case "Skip":
      return $.evolve({ ...patch, commitInFlight: null });
    case "Confirm":
      return $.evolve({ ...patch, pendingDefaultBranch: plan.pending });
    case "Start":
      return $.evolve({ ...patch, gitProgress: plan.progress, gitSuccess: null }).run(
        RunGitAction.make({ cwd: $.props.cwd, threadId: $.props.threadId, run }),
      );
  }
}

const itemSettingsFrom = (settings: ClientSettings | null): ThreadDetailsItemSettings =>
  settings === null ? DEFAULT_ITEM_SETTINGS : itemSettingsOf(settings);

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
  Option.getOrNull(AsyncResult.value(result));

/** apps/web's useRemoteOpenState: editors run on the server until the environment resolves. */
const remoteOf = (queries: Pick<CardQueries, "remoteOpen">) =>
  valueOf(queries.remoteOpen) ?? {
    state: { mode: "local-exec" } satisfies RemoteOpenState,
    label: null,
  };

/** Remote editors run on this device, so they are its own, not the server's. */
const editorsOf = (queries: Pick<CardQueries, "remoteOpen" | "remoteEditors" | "config">) =>
  remoteOf(queries).state.mode === "local-exec"
    ? (valueOf(queries.config)?.availableEditors ?? [])
    : (valueOf(queries.remoteEditors) ?? []);

const shownOf = (
  model: Model,
  queries: CardQueries,
  expanded: Pick<Fetched, "pullRequestsExpanded" | "issuesExpanded">,
  viaEnvironmentId: EnvironmentId,
): Shown => ({
  ...model,
  ...expanded,
  status: valueOf(queries.vcs),
  statusFailed: AsyncResult.isFailure(queries.vcs),
  commitStatus: commitDialogStatus(queries.commitFiles, valueOf(queries.vcs)),
  editors: editorsOf(queries),
  remote: remoteOf(queries),
  keybindings: keybindingsOf(queries.config),
  relations: valueOf(queries.relations),
  facts: valueOf(queries.facts),
  subagentsAvailable: valueOf(queries.subagents)?.available === true,
  remoteOpenMode: (environmentId) =>
    linkedThreadOpenOf(queries.linkedOpens, viaEnvironmentId, environmentId).mode,
  threadEnvironmentId: viaEnvironmentId,
  itemSettings: itemSettingsFrom(valueOf(queries.settings)),
});

/**
 * apps/web ProjectScriptsControl's primary script: the one the project ran last, else
 * `primaryProjectScript`, the first that runs neither on worktree creation nor on settle.
 */
const primaryScript = (scripts: ReadonlyArray<ProjectScript>, preferredId?: string) =>
  (preferredId === undefined ? undefined : scripts.find((script) => script.id === preferredId)) ??
  scripts.find((script) => !script.runOnWorktreeCreate && !script.runOnSettle) ??
  scripts.find((script) => !script.runOnSettle) ??
  null;

function projectScripts(model: Shown, props: typeof ThreadDetailsCardProps.Type) {
  const fallback = props.scripts.map((item): ProjectScript => ({
    ...item,
    icon: "play",
    runOnWorktreeCreate: false,
  }));
  const projectId = model.relations?.projectId ?? props.projectId;
  if (model.scriptSettings === null || projectId === undefined) return fallback;
  return resolveProjectScripts(model.scriptSettings, {
    id: projectId,
    scripts: fallback,
  });
}

const threadRefOfProps = (props: {
  readonly threadId: ThreadId | null;
  readonly environmentId: EnvironmentId;
}): ScopedThreadRef | null =>
  props.threadId === null ? null : { environmentId: props.environmentId, threadId: props.threadId };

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
  reads: {
    i18n: I18n,
    lastInvokedScripts: StoredLastInvokedScripts,
    pullRequestsExpanded: {
      provider: ThreadDetailsPullRequestsExpanded,
      select: (_model, props) => threadDetailsExpandedKey(threadRefOfProps(props), "pullRequests"),
    },
    issuesExpanded: {
      provider: ThreadDetailsIssuesExpanded,
      select: (_model, props) => threadDetailsExpandedKey(threadRefOfProps(props), "issues"),
    },
    failedCommit: {
      provider: FailedCommits,
      select: (_model, props) => failedCommitKey(props.environmentId, props.cwd),
    },
  },
  queries: {
    vcs: {
      query: LiveVcsStatus,
      args: ({ props }) => ({ environmentId: props.environmentId, cwd: props.cwd }),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? ThreadDetailsCardMessage.ReceivedStatus() : undefined,
    },
    // As apps/web: only the open commit dialog reads the file list.
    commitFiles: {
      queryMany: LiveVcsStatus,
      args: ({ props, model }) =>
        model.commitOpen
          ? [
              {
                environmentId: props.environmentId,
                cwd: props.cwd,
                withFiles: true,
                attempt: model.commitFilesAttempt,
              },
            ]
          : [],
      restore: false,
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
    remoteOpen: {
      query: LiveRemoteOpen,
      args: ({ props, queries }) => ({
        environmentId: props.environmentId,
        remoteOpenTargets: valueOf(queries.config)?.remoteOpenTargets ?? [],
      }),
      restore: false,
    },
    remoteEditors: { query: GetRemoteCapableEditors, args: () => ({}), restore: false },
    settings: { query: LiveClientSettings, args: () => ({}), restore: false },
    // Where each remote task's thread opens: on its machine, or through this one's link.
    linkedOpens: {
      queryMany: LiveLinkedThreadOpen,
      args: ({ props, queries }) =>
        [
          ...new Set(
            (valueOf(queries.relations)?.lineage ?? []).flatMap((row) =>
              row.remote === null ? [] : [row.remote.environmentId],
            ),
          ),
        ].map((environmentId) => ({ viaEnvironmentId: props.environmentId, environmentId })),
      restore: false,
    },
    // apps/web's thread-details issue rows read each issue for its comment count.
    issueDetails: {
      queryMany: GetIssue,
      args: ({ props, queries }) =>
        valueOf(queries.config)?.environment.capabilities.issues === true
          ? (valueOf(queries.relations)?.issues ?? []).map((link) => ({
              reference: { ...issueRefOf(link), environmentId: props.environmentId },
            }))
          : [],
      restore: false,
    },
    relations: {
      query: LiveThreadRelations,
      args: ({ props }) =>
        props.threadId === null
          ? undefined
          : { environmentId: props.environmentId, threadId: props.threadId },
      restore: false,
    },
    // Previous rows include archived children, which the Subagents tab leaves out.
    subagents: {
      query: LiveSubagentsSummary,
      args: ({ props, queries }) =>
        props.threadId !== null &&
        (valueOf(queries.relations)?.lineage ?? []).some(
          (row) => row.kind === "subagent" && row.group === "previous",
        )
          ? { environmentId: props.environmentId, threadId: props.threadId }
          : undefined,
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
    // A worktree thread reaches tracked repositories only through its own task folder.
    taskFolder: {
      query: GetTaskFolder,
      args: ({ props }) =>
        props.threadId === null || props.worktreePath === null
          ? undefined
          : { environmentId: props.environmentId, worktreePath: props.worktreePath },
      restore: false,
    },
    tracksFolders: {
      query: LiveProjectTracksFolders,
      args: ({ props, queries }) => {
        const projectId = valueOf(queries.relations)?.projectId ?? props.projectId;
        return projectId === undefined
          ? undefined
          : { environmentId: props.environmentId, projectId };
      },
      restore: false,
    },
    // Off by default, so most cards never follow the thread's plans.
    taskList: {
      query: LiveThreadTaskList,
      args: ({ props, queries }) =>
        props.threadId === null ||
        !resolveThreadDetailsVisibility(itemSettingsFrom(valueOf(queries.settings))).tasks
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
        branchChangesWorkspace: $.props.workspaceRevision ?? null,
        scriptSettings: null,
        menu: null,
        editor: Option.getOrNull(lastEditor.read()),
        remoteHintSeen: storedRemoteOpenHintSeen.readOr(false),
        openInHovered: false,
        openInFocused: false,
        shiftHeld: false,
        lineageOpen: {},
        lineageShown: {},
        scriptEditorOpen: false,
        itemsMenu: null,
        workflowOpen: {},
        phaseOpen: {},
        lineageBusy: null,
        density: "full",
        draggedBlock: null,
        dropOver: null,
        ...initialGitControl,
      }),
    update: {
      ReceivedStatus: ($) => {
        const status = valueOf($.queries.vcs);
        if (status === null || !status.isRepo || $.props.awaitsNewWorktree === true) return $;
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
      // apps/web reads the branch changes preview under the workspace mutation id too.
      ChangedWorkspaceRevision: ($, { revision }) => {
        if (revision === $.model.branchChangesWorkspace) return $;
        const next = $.evolve({ branchChangesWorkspace: revision });
        return $.model.branchChangesRevision === null
          ? next
          : next.run(
              LoadBranchChanges.make({
                environmentId: $.props.environmentId,
                cwd: $.props.cwd,
                threadId: $.props.threadId,
                fresh: true,
              }),
            );
      },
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
        const { state } = remoteOf($.queries);
        if (state.mode === "remote-unavailable") return $;
        const editor = preferredEditor(editorsOf($.queries), $.model.editor);
        if (editor !== null && state.mode === "remote-links") {
          const url = buildRemoteOpenUrl({
            editor,
            ...state.host,
            absolutePath: $.props.cwd,
            isFile: false,
          });
          return url === undefined
            ? $
            : $.run(
                OpenRemoteEditorUrl.make({ url }).pipe(
                  Command.map((opened) =>
                    ThreadDetailsCardMessage.OpenedRemoteEditor({ editor, opened }),
                  ),
                ),
              );
        }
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
      HoveredOpenIn: ($, { on, shift }) =>
        $.evolve(on ? { openInHovered: true, shiftHeld: shift } : { openInHovered: false }),
      FocusedOpenIn: ($, { on }) => $.evolve({ openInFocused: on }),
      ChangedShiftHeld: ($, { held }) =>
        held === $.model.shiftHeld ? $ : $.evolve({ shiftHeld: held }),
      // apps/web records the hint and the editor only once the shell accepted the link.
      OpenedRemoteEditor: ($, { editor, opened }) =>
        opened
          ? $.evolve({ editor, remoteHintSeen: true }).run(
              lastEditor.save(editor),
              storedRemoteOpenHintSeen.save(true),
            )
          : $,
      PressedRunScript: ($, { id }) => {
        const script = projectScripts(
          shownOf($.model, $.queries, $.reads, $.props.environmentId),
          $.props,
        ).find((entry) => entry.id === id);
        if (script === undefined) return $.evolve({ menu: null });
        const projectId = valueOf($.queries.relations)?.projectId ?? $.props.projectId;
        const step = $.evolve({ menu: null });
        return (
          projectId === undefined || $.reads.lastInvokedScripts[projectId] === script.id
            ? step
            : step.run(
                StoredLastInvokedScripts.set({
                  ...$.reads.lastInvokedScripts,
                  [projectId]: script.id,
                }),
              )
        ).emit(ThreadDetailsCardEvents.RequestedRunScript({ command: script.command }));
      },
      PressedAddScript: ($) => $.evolve({ menu: null, scriptEditorOpen: true }),
      ClosedScriptEditor: ($) => $.evolve({ scriptEditorOpen: false }),
      SwitchedBranch: ($, { ref }) =>
        $.props.draftPicksBranch === true
          ? $.emit(ThreadDetailsCardEvents.PickedDraftBranch({ branch: ref.name }))
          : $.props.threadId === null
            ? $.run(
                RunVcsAction.make({
                  cwd: $.props.cwd,
                  threadId: null,
                  action: { _tag: "switch", refName: ref.name },
                }),
              )
            : $.run(
                SwitchThreadRef.make({
                  threadId: $.props.threadId,
                  cwd: $.props.cwd,
                  worktreePath: $.props.worktreePath,
                  projectCheckoutRoot:
                    $.props.worktreePath === null
                      ? (valueOf($.queries.vcs)?.workingTree.rootPath ?? null)
                      : null,
                  ref,
                  turnRunning: valueOf($.queries.facts)?.canInterrupt ?? false,
                  locale: $.reads.i18n.locale ?? "en",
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
      // apps/web's closeCommitDialog: a cancelled dialog forgets the failed commit.
      ClosedCommitDialog: ($) => {
        const step = $.evolve({ commitOpen: false });
        return $.reads.failedCommit === null
          ? step
          : step.run(FailedCommits.set(failedCommitKey($.props.environmentId, $.props.cwd), null));
      },
      PressedRetryCommitFiles: ($) =>
        $.evolve({ commitFilesAttempt: $.model.commitFilesAttempt + 1 }),
      RequestedCommit: ($, { message, featureBranch, filePaths, excluded }) => {
        const step = requestGit(
          $,
          { commitOpen: false, commitInFlight: message },
          {
            action: "commit",
            commitMessage: message,
            featureBranch,
            expectedBranch: null,
            filePaths,
          },
          featureBranch,
        );
        const kept = message.length > 0 || excluded.length > 0 ? { message, excluded } : null;
        return kept === null && $.reads.failedCommit === null
          ? step
          : step.run(FailedCommits.set(failedCommitKey($.props.environmentId, $.props.cwd), kept));
      },
      RequestedOpenChangedFile: ($, { path }) => {
        const target = changedFileTarget({
          root: valueOf($.queries.vcs)?.workingTree.rootPath ?? null,
          path,
          editors: valueOf($.queries.config)?.availableEditors ?? [],
          picked: $.model.editor,
        });
        return target === null
          ? $.send(Toast.Owner, editorUnavailableToast(messagesFor($.reads.i18n.locale)))
          : $.run(OpenChangedFile.make(target));
      },
      OpenedChangedFile: ($) => $,
      FailedOpenChangedFile: ($, { message }) =>
        $.emit(ThreadDetailsCardEvents.FailedAction({ message })),
      PressedPublishRepository: ($) => $.evolve({ menu: null, publishOpen: true }),
      ClosedPublishDialog: ($) => $.evolve({ publishOpen: false }),
      PressedAbortDefaultBranch: ($) => $.evolve({ pendingDefaultBranch: null }),
      PressedContinueDefaultBranch: ($, { featureBranch }) => {
        const pending = $.model.pendingDefaultBranch;
        if (pending === null) return $;
        if (
          featureBranch &&
          featureBranchRefused(
            pending,
            valueOf($.queries.vcs),
            accessOf($.queries.access),
            $.props.threadId,
            messagesFor($.reads.i18n.locale),
          )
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
        const threadId = $.props.threadId;
        const follow =
          success._tag === "Action" &&
          success.createdBranch !== null &&
          threadId !== null &&
          success.createdBranch !== $.props.branch &&
          accessOf($.queries.access).orchestrationOperate
            ? [FollowBranch.make({ threadId, branch: success.createdBranch })]
            : [];
        return $.evolve({
          gitProgress: null,
          gitSuccess: success,
          gitSuccessId: id,
          commitInFlight: null,
        }).run(
          ExpireGitSuccess.make({ id }),
          RefreshVcsStatus.make({ cwd: $.props.cwd }),
          ...follow,
          ...forgetLandedCommit(
            $.model.commitInFlight,
            $.reads.failedCommit,
            failedCommitKey($.props.environmentId, $.props.cwd),
          ),
        );
      },
      // As apps/web: a failed commit's message and left-out files wait in the dialog.
      FailedGitAction: ($, { pull, message }) => {
        const step = $.evolve({
          gitProgress: null,
          commitInFlight: null,
        });
        const toast = gitFailureToast(messagesFor($.reads.i18n.locale), $.props.cwd, pull, message);
        const scope = threadToastScope($.props.environmentId, $.props.threadId);
        return scope === null
          ? step.send(Toast.Owner, Toast.add(toast))
          : step.send(Toast.ScopedOwner, Toast.addScoped(scope, toast));
      },
      ExpiredGitSuccess: ($, { id }) =>
        id === $.model.gitSuccessId ? $.evolve({ gitSuccess: null }) : $,
      // apps/web: a stopped push keeps what it did, and the thread follows a branch it made.
      PressedCancelGitAction: ($) => {
        const progress = $.model.gitProgress;
        if (progress === null || !progress.cancellable) return $;
        const branch = progress.createdBranch;
        return $.evolve({ gitProgress: null, commitInFlight: null }).run(
          Command.interrupt(RunGitAction),
          RefreshVcsStatus.make({ cwd: $.props.cwd }),
          ...(branch !== null &&
          canFollowBranch($.props, accessOf($.queries.access).orchestrationOperate, branch)
            ? [ReadCheckoutAfterCancel.make({ cwd: $.props.cwd, branch })]
            : []),
        );
      },
      // Only while that branch is still checked out and the thread could still follow it.
      ReadCheckoutAfterCancel: ($, { branch, refName }) =>
        refName === branch &&
        canFollowBranch($.props, accessOf($.queries.access).orchestrationOperate, branch) &&
        $.props.threadId !== null
          ? $.run(FollowBranch.make({ threadId: $.props.threadId, branch }))
          : $,
      PressedChanges: ($) => $.emit(ThreadDetailsCardEvents.RequestedOpenChanges()),
      ToggledPullRequests: ($) =>
        $.run(
          ThreadDetailsPullRequestsExpanded.set(
            threadDetailsExpandedKey(threadRefOfProps($.props), "pullRequests"),
            !$.reads.pullRequestsExpanded,
          ),
        ),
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
      PressedOpenSubagentsPanel: ($) =>
        $.emit(ThreadDetailsCardEvents.RequestedOpenSubagentsPanel()),
      PressedLineageRow: ($, { threadId }) =>
        $.emit(ThreadDetailsCardEvents.RequestedOpenThread({ threadId })),
      PressedRemoteLineageRow: ($, { environmentId, threadId, label, title }) => {
        const open = linkedThreadOpenOf(
          $.queries.linkedOpens,
          $.props.environmentId,
          environmentId,
        );
        return $.emit(
          open.mode === "direct"
            ? ThreadDetailsCardEvents.RequestedOpenRemoteThread({ environmentId, threadId })
            : ThreadDetailsCardEvents.RequestedOpenLinkedThread({
                target: {
                  viaEnvironmentId: $.props.environmentId,
                  environmentId,
                  threadId,
                  label: open.label ?? label,
                  title,
                },
              }),
        );
      },
      PressedSideChatRow: ($, { threadId }) =>
        $.emit(ThreadDetailsCardEvents.RequestedOpenSideChat({ threadId })),
      CompletedAction: ($) => $,
      FailedAction: ($, { message }) => $.emit(ThreadDetailsCardEvents.FailedAction({ message })),
      RequestedOpenChangeRequest: ($, event) =>
        $.emit(ThreadDetailsCardEvents.RequestedOpenChangeRequest(event)),
      RequestedComposerInsert: ($, { text }) =>
        $.emit(ThreadDetailsCardEvents.RequestedComposerInsert({ text })),
      OpenedItemsMenu: ($, { x, y }) => $.evolve({ itemsMenu: { x, y }, menu: null }),
      ChangedDensity: ($, { density }) =>
        $.model.density === density ? $.model : $.evolve({ density }),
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
      ToggledIssues: ($) =>
        $.run(
          ThreadDetailsIssuesExpanded.set(
            threadDetailsExpandedKey(threadRefOfProps($.props), "issues"),
            !$.reads.issuesExpanded,
          ),
        ),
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
              url: link.url,
            }),
            external,
          }),
        ),
      RequestedShowPreview: ($, { tabId }) =>
        $.emit(ThreadDetailsCardEvents.RequestedShowPreview({ tabId })),
    },
    subscriptions: ({ props, model, queries }) => [
      ...(followsShift(model, editorsOf(queries))
        ? [
            HtmlSubscription.onDocument(
              "keydown",
              (press) =>
                press.shift === model.shiftHeld
                  ? undefined
                  : ThreadDetailsCardMessage.ChangedShiftHeld({ held: press.shift }),
              { capture: true },
            ),
            HtmlSubscription.onDocument("keyup", (press) =>
              press.shift === model.shiftHeld
                ? undefined
                : ThreadDetailsCardMessage.ChangedShiftHeld({ held: press.shift }),
            ),
            HtmlSubscription.onWindow("blur", () =>
              ThreadDetailsCardMessage.ChangedShiftHeld({ held: false }),
            ),
          ]
        : []),
      Subscription.make("workspace-revision", [props.workspaceRevision ?? null], ([revision]) =>
        Stream.succeed(ThreadDetailsCardMessage.ChangedWorkspaceRevision({ revision })),
      ),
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
      const model = shownOf(card, h.queries, h.reads, h.props.environmentId);
      const status = model.status;
      const taskFolder = valueOf(h.queries.taskFolder);
      // apps/web: a task folder's plain project directory can sit inside someone else's repository.
      const isRepo = (status?.isRepo ?? true) && taskFolder?.projectIsWorktree !== false;
      const scripts = projectScripts(model, props);
      const relations = model.relations;
      const facts = model.facts;
      const taskList = valueOf(h.queries.taskList);
      const visible = resolveThreadDetailsVisibility(model.itemSettings);
      const order = resolveThreadDetailsOrder(model.itemSettings);
      const itemsDefault =
        isDefaultThreadDetailsVisibility(visible) && isDefaultThreadDetailsOrder(order);
      const context = props.handoffPending === true ? null : (facts?.context ?? null);
      const usageSection = (key: "usage" | "context") =>
        facts !== null &&
        UsageSection(h, {
          key,
          props: {
            environmentId: props.environmentId,
            providerInstanceId: facts.providerInstanceId,
            model: facts.model,
            context,
            showUsage: key === "usage" && visible.usage,
            showContext: key === "context" && visible.context,
          },
          fallback: () => h.div.class("hidden"),
        });
      // apps/web ThreadDetailsPanel: compact drops the git action row and the thread's servers,
      // automations and lineage; essential also drops repositories.
      const density = model.density;
      const full = density === "full";
      const blocks = {
        // apps/web shows the workspace row for a folder that offers worktrees, or when the
        // machine row is hidden; otherwise the machine row's icon carries the workspace mode.
        environment: [
          visible.environment &&
            environmentRow(
              h,
              m,
              props.environmentLabel,
              props.worktreePath,
              isRepo,
              !visible.workspace && isRepo,
            ),
        ],
        workspace: [
          visible.workspace &&
            (isRepo || !visible.environment) &&
            workspaceRow(h, m, props.worktreePath, isRepo),
        ],
        openIn: [visible.openIn && editorRow(h, m, model)],
        scripts: [
          visible.scripts &&
            scriptsRow(
              h,
              m,
              model,
              scripts,
              h.reads.lastInvokedScripts[model.relations?.projectId ?? props.projectId ?? ""],
            ),
        ],
        branch: [
          isRepo &&
            visible.branch &&
            BranchMenu(h, {
              key: "branch",
              props: {
                ...branchRow(model, props.cwd, props.branch),
                ...(props.branchLabel === undefined ? {} : { label: props.branchLabel }),
              },
              onEmit: (event) =>
                event._tag === "Switched"
                  ? ThreadDetailsCardMessage.SwitchedBranch({ ref: event.ref })
                  : ThreadDetailsCardMessage.CreatedBranch({ refName: event.refName }),
            }),
          visible.branch &&
            props.threadId !== null &&
            pullRequestRows(h, m, model, props.threadId, props.environmentId, !isRepo),
          visible.branch &&
            relations !== null &&
            issueRows(h, m, relations.issues, model.issuesExpanded, (link) =>
              Option.getOrNull(
                Option.flatMap(
                  h.queries.issueDetails.get({
                    reference: { ...issueRefOf(link), environmentId: props.environmentId },
                  }),
                  (entry) => AsyncResult.value(entry.result),
                ),
              ),
            ),
        ],
        git: [
          visible.gitActions &&
            // A plain folder that tracks repositories, or holds a task folder's, is not asked to become one.
            (!isRepo
              ? taskFolder === null &&
                valueOf(h.queries.tracksFolders) === false &&
                PlainButton(h, {
                  onPress: ThreadDetailsCardMessage.PressedQuickAction({ action: "init" }),
                })
                  .class(ROW)
                  .children(
                    LucideIcon(h, GitBranchPlus, { size: 14 }).attr("class", "size-3.5 shrink-0"),
                    h.span.class("ml-0.5", LABEL).children(m(msg("Initialize Git"))),
                  )
              : status !== null &&
                (full || model.gitProgress !== null || model.gitSuccess !== null) &&
                gitActionsControl(h, m, {
                  key: "git",
                  status,
                  access: accessOf(h.queries.access),
                  progress: model.gitProgress,
                  success: model.gitSuccess,
                  statusFailed: model.statusFailed,
                  open: model.menu === "git",
                  onOpen: () => ThreadDetailsCardMessage.RequestedMenu({ menu: "git" }),
                  onClose: () => ThreadDetailsCardMessage.RequestedMenu({ menu: null }),
                  onQuick: (action) => ThreadDetailsCardMessage.PressedQuickAction({ action }),
                  onPick: (action) => ThreadDetailsCardMessage.PickedGitAction({ action }),
                  onPublish: () => ThreadDetailsCardMessage.PressedPublishRepository(),
                  onCancel: () => ThreadDetailsCardMessage.PressedCancelGitAction(),
                })),
          isRepo &&
            visible.changes &&
            props.awaitsNewWorktree !== true &&
            (status !== null
              ? changesRow(h, m, resolveChanges(status, model.branchChanges), status)
              : !model.statusFailed && changesRow(h, m, null, null)),
        ],
        repositories: [
          density !== "essential" &&
            visible.repositories &&
            (props.threadId === null || facts !== null) &&
            RepositoriesSection(h, {
              key: "repositories",
              props: {
                environmentId: props.environmentId,
                threadId: props.threadId,
                projectId: relations?.projectId ?? null,
                threadCwd: props.cwd,
                worktreePath: props.worktreePath,
                taskFolder,
                changed: facts?.repositories ?? [],
                explainsEmpty: !isRepo,
                showActions: visible.gitActions,
                editor: model.editor,
              },
              onEmit: (event) => ThreadDetailsCardMessage.FailedAction({ message: event.message }),
            }),
        ],
        servers: [
          full &&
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
          full &&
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
          full &&
            visible.lineage &&
            relations !== null &&
            lineageSection(h, m, model, relations, facts, visible),
          full &&
            visible.sideChats &&
            relations !== null &&
            sideChatsSection(h, m, model, relations),
        ],
        tasks: [
          visible.tasks &&
            taskList !== null &&
            TasksSection(h, { key: "tasks", props: { steps: taskList.steps } }),
        ],
        usage: [visible.usage && usageSection("usage")],
        context: [visible.context && context !== null && usageSection("context")],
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
        .attr("data-thread-details-panel", props.popover === true ? "popover" : "inline")
        .attr("data-density", density)
        .class(
          "absolute right-3 w-(--thread-details-panel-width)",
          // A popover draws over the right panel's z-50 sheet, as apps/web's popup tier does.
          props.popover === true ? "z-[60]" : "z-20",
          props.belowFind ? "top-[112px]" : props.popover === true ? "top-[60px]" : "top-[64px]",
        )
        .children(
          h.div
            .attr("data-thread-details-card", "true")
            .class(
              "dropdown-glass isolate flex max-h-[calc(100dvh-6.5rem)] min-w-0 flex-col overflow-y-auto overflow-x-hidden rounded-2xl",
            )
            .onMount(
              FitDetailsDensity({ density }).pipe(
                Mount.map((next) => ThreadDetailsCardMessage.ChangedDensity({ density: next })),
              ),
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
            CommitDialog(h, {
              key: "commit",
              props: {
                folderName:
                  props.cwd.split(/[\\/]/).findLast((part) => part.length > 0) ?? props.cwd,
                branch: model.commitStatus.status?.refName ?? null,
                isDefaultBranch: model.commitStatus.status?.isDefaultRef ?? false,
                files: model.commitStatus.files,
                filesError: model.commitStatus.error,
                ...reopenedCommit(model.commitInFlight, h.reads.failedCommit),
                canCommit: accessOf(h.queries.access).sourceControlWrite,
                canCreateBranch: canCreateFeatureBranch(accessOf(h.queries.access), props.threadId),
                canOpenFiles:
                  accessOf(h.queries.access).orchestrationOperate &&
                  model.commitStatus.status?.workingTree.rootPath !== undefined,
              },
              onEmit: (event) =>
                event._tag === "RequestedCommit"
                  ? ThreadDetailsCardMessage.RequestedCommit({
                      message: event.message,
                      featureBranch: event.featureBranch,
                      filePaths: event.filePaths,
                      excluded: event.excluded,
                    })
                  : event._tag === "RequestedOpenFile"
                    ? ThreadDetailsCardMessage.RequestedOpenChangedFile({ path: event.path })
                    : event._tag === "RequestedRetryFiles"
                      ? ThreadDetailsCardMessage.PressedRetryCommitFiles()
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
              {
                abort: ThreadDetailsCardMessage.PressedAbortDefaultBranch(),
                continue: ThreadDetailsCardMessage.PressedContinueDefaultBranch({
                  featureBranch: false,
                }),
                branch: ThreadDetailsCardMessage.PressedContinueDefaultBranch({
                  featureBranch: true,
                }),
              },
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
    Component.provide([
      LoadBranchChanges.layer.pipe(Layer.provide(DiffQueries.GitDiffQuery.layer)),
      RunVcsAction.layer,
      OpenRemoteEditorUrl.layer,
      RunGitAction.layer,
      OpenChangedFile.layer,
      ExpireGitSuccess.layer,
      GetGitAccess.layer,
      SwitchThreadRef.layer,
      RefreshVcsStatus.layer,
      FollowBranch.layer,
      ReadCheckoutAfterCancel.layer,
      UpdateItemSettings.layer,
      RunLineageAction.layer,
      LiveVcsStatus.layer,
      LiveServerConfig.layer,
      LiveRemoteOpen.layer,
      GetRemoteCapableEditors.layer,
      LiveClientSettings.layer,
      LiveThreadRelations.layer,
      GetIssue.layer,
      LiveLinkedThreadOpen.layer,
      LiveThreadFacts.layer,
      LiveSubagentsSummary.layer,
      LiveThreadTaskList.layer,
      LivePreviewServers.layer,
      GetTaskFolder.layer,
      ListProjectFolders.layer,
      LiveShells.layer,
      LiveProjectTracksFolders.layer,
    ]),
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
  "border-border/65 not-has-[section]:hidden [&_section]:border-t-0 [&_section+section]:border-t";
const UNIT_RULE = "[[data-thread-details-unit]:has(section)~&]:border-t";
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
  root: h.div.key(`unit:${unit.key}`).attr("data-thread-details-unit", "").class(UNIT, UNIT_RULE),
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
          // A section's grip centers on its first row, which is 24px tall in compact sections.
          inset === "section"
            ? "start-0 top-2 group-has-[[data-thread-details-compact-rows]]/block:h-6"
            : "-start-2 top-0",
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

const issueRefOf = (link: ThreadIssueLink) => ({
  projectId: link.projectId,
  tracker: link.tracker,
  host: link.host ?? "",
  scope: link.scope,
  key: link.key,
});

/** apps/web's issue row comment count, once the issue has any. */
function issueComments(h: H, m: M, count: number) {
  if (count === 0) return null;
  const formatted = count.toLocaleString(localeOf(m));
  return h.span
    .attr("role", "img")
    .attr(
      "aria-label",
      m(
        msg`${plural({ count }, { one: gtPart`${{ formatted }} comment`, other: gtPart`${{ formatted }} comments` })}`,
      ),
    )
    .class("inline-flex shrink-0 items-center gap-0.5 tabular-nums")
    .children(
      LucideIcon(h, MessageSquare, { size: 12 }).attr("class", "size-3"),
      h.span.attr("aria-hidden", "true").children(formatted),
    );
}

/** apps/web LinkedIssueRow's assignees: up to three faces, named together for a screen reader. */
function issueAssignees(h: H, m: M, assignees: IssueDetail["assignees"]) {
  if (assignees.length === 0) return null;
  const names = new Intl.ListFormat(localeOf(m)).format(
    assignees.map((assignee) => assignee.name || assignee.login),
  );
  const label = m(msg`Assignees: ${{ names }}`);
  return h.span
    .attr("role", "img")
    .attr("aria-label", label)
    .attr("title", label)
    .class("flex shrink-0 items-center gap-1")
    .children(
      h.span
        .class("flex items-center -space-x-1")
        .children(
          assignees
            .slice(0, 3)
            .map((assignee) =>
              ActorAvatar(h, assignee).key(assignee.login).class("ring-1 ring-background"),
            ),
        ),
      assignees.length > 3 &&
        h.span.attr("aria-hidden", "true").children(`+${assignees.length - 3}`),
    );
}

/** apps/web ThreadDetailsIssueRows (compact): the first linked issue, the rest behind "Show N more". */
function issueRows(
  h: H,
  m: M,
  issues: ReadonlyArray<ThreadIssueLink>,
  expanded: boolean,
  detailOf: (link: ThreadIssueLink) => IssueDetail | null,
) {
  const [first, ...rest] = issues;
  if (first === undefined) return null;
  const row = (link: ThreadIssueLink) => {
    const detail = detailOf(link);
    const title = detail?.title ?? link.title;
    return h.div
      .key(`issue:${link.url}`)
      .class("pb-1.5")
      .children(
        PlainButton(h)
          .on("click", ({ meta, ctrl, shift, alt }) =>
            ThreadDetailsCardMessage.PressedIssue({ link, external: meta || ctrl || shift || alt }),
          )
          .attr("aria-label", m(msg`Issue ${{ key: link.displayKey }}: ${{ title }}`))
          .attr("title", title)
          .class(ROW, "h-auto min-h-8 items-start pt-1.5 pb-0")
          .children(
            // apps/web's state glyph once the issue is read, the plain issue mark until then.
            detail === null
              ? icon(h, CircleDot, "mt-px")
              : IssueStateGlyph(h, detail.state).class("mt-px"),
            h.span
              .attr("dir", textDirection(title))
              .class("min-w-0 flex-1 line-clamp-2 whitespace-normal text-start leading-4.5")
              .children(title),
          ),
        h.div
          .class("flex h-5 min-w-0 items-center gap-1.5 ps-9 pe-2.5 text-xs text-muted-foreground")
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class("shrink-0 tabular-nums")
              .children(link.displayKey),
            h.span
              .attr("role", "img")
              .attr("aria-label", providerPresentation(link.tracker).name)
              .class("inline-flex shrink-0")
              .children(HostMark(h, link.tracker, "size-3 shrink-0")),
            issueAssignees(h, m, detail?.assignees ?? []),
            issueComments(h, m, detail?.commentCount ?? 0),
          ),
      );
  };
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

// apps/web's resolveLockedWorkspaceLabel.
const workspaceModeLabel = (m: M, worktreePath: string | null) =>
  (worktreePath === null ? undefined : worktreePath.split(/[\\/]/).findLast(Boolean)) ??
  m(msg("Local checkout"));

const RUN_CONTEXT_ROW =
  "inline-flex h-8 w-full min-w-0 items-center justify-start gap-2.5 rounded-lg border border-transparent px-2.5 text-left text-[13px] font-medium text-foreground/80 dark:text-muted-foreground";

/** apps/web's machine row; `badge` marks its icon with the workspace mode when no workspace row shows. */
function environmentRow(
  h: H,
  m: M,
  environmentLabel: string,
  worktreePath: string | null,
  isRepo: boolean,
  badge: boolean,
) {
  const mode = workspaceModeLabel(m, worktreePath);
  return h.span
    .attr(
      "aria-label",
      badge
        ? m(msg`Run context: ${{ context: [environmentLabel, mode].filter(Boolean).join(", ") }}`)
        : environmentLabel,
    )
    .class(RUN_CONTEXT_ROW)
    .children(
      h.span.class("relative inline-flex shrink-0").children(
        LucideIcon(h, Laptop, { size: 18 }).attr(
          "class",
          "-mx-px size-4.5 shrink-0 text-muted-foreground",
        ),
        badge &&
          LucideIcon(h, worktreePath !== null && isRepo ? FolderGit2 : Folder, {
            size: 10,
            strokeWidth: 2.5,
          }).attr(
            "class",
            "absolute -end-1 -bottom-1 size-2.5 rounded-xs bg-popover text-muted-foreground",
          ),
      ),
      h.span.class("min-w-0 flex-1 truncate", LABEL).children(environmentLabel),
    );
}

/** apps/web's workspace row: the local checkout, or the worktree the thread runs in. */
function workspaceRow(h: H, m: M, worktreePath: string | null, isRepo: boolean) {
  const mode = workspaceModeLabel(m, worktreePath);
  return h.span
    .attr("aria-label", mode)
    .class(RUN_CONTEXT_ROW)
    .children(
      LucideIcon(h, worktreePath !== null && isRepo ? FolderGit2 : Folder, { size: 18 }).attr(
        "class",
        "-mx-px size-4.5 shrink-0 text-muted-foreground",
      ),
      h.span
        .attr("dir", worktreePath === null ? undefined : "ltr")
        .class("min-w-0 flex-1 truncate", LABEL)
        .children(mode),
    );
}

/** apps/web OpenInPicker in the panel: the detected editors, the file manager, and the ⌘O hint. */
function editorRow(h: H, m: M, model: Shown) {
  const preferred = preferredEditor(model.editors, model.editor);
  const shift = model.shiftHeld && followsShift(model, model.editors);
  const label =
    preferred === null
      ? m(msg("Open in editor"))
      : m(msg`Open in ${{ editor: editorLabel(preferred, m, shift) }}`);
  const shortcut = shortcutLabelForCommand("editor.openFavorite", {
    keybindings: model.keybindings,
  });
  const choose = m(msg("Choose editor"));
  const empty = model.editors.length === 0;
  const { state, label: machine } = model.remote;
  // apps/web's reasons an editor here cannot reach the thread's machine.
  const unavailable =
    state.mode === "remote-unavailable"
      ? machine !== null
        ? m(msg`No SSH route to ${{ environment: machine }}`)
        : m(msg("No SSH route to this machine"))
      : state.mode === "remote-links" && empty
        ? machine !== null
          ? m(msg`Open from a computer to edit on ${{ environment: machine }}`)
          : m(msg("Open from a computer to edit on this machine"))
        : null;
  const hint =
    state.mode === "remote-links" && !model.remoteHintSeen
      ? machine !== null
        ? m(msg`Opens over SSH. Needs your key on ${{ environment: machine }}`)
        : m(msg("Opens over SSH. Needs your key on this machine"))
      : null;
  const disabledItem = (text: string) => ({ value: "", label: text, disabled: true });
  return Menu.Root(h, {
    key: "editor",
    props: {
      open: model.menu === "editor",
      align: "end",
      items:
        unavailable !== null
          ? [disabledItem(unavailable)]
          : [
              ...(empty
                ? [disabledItem(m(msg("No installed editors found")))]
                : model.editors.map((editor) => ({
                    value: editor,
                    label: editorLabel(editor, m, shift),
                  }))),
              ...(hint === null ? [] : [{ value: "hint", label: hint, disabled: true }]),
            ],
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
        .on("pointerenter", ({ pointerType, shift: held }) =>
          pointerType === "touch"
            ? undefined
            : ThreadDetailsCardMessage.HoveredOpenIn({ on: true, shift: held }),
        )
        .on("pointerleave", () =>
          ThreadDetailsCardMessage.HoveredOpenIn({ on: false, shift: false }),
        )
        .on("focusin", () => ThreadDetailsCardMessage.FocusedOpenIn({ on: true }))
        .on("focusout", ({ within }) =>
          within ? undefined : ThreadDetailsCardMessage.FocusedOpenIn({ on: false }),
        )
        .children(
          Tooltip.Trigger(h, {
            key: "open-in",
            label: shortcut === null ? label : `${label} (${shortcut})`,
            render: (trigger) =>
              PlainButton(h, {
                element: trigger(h.button),
                onPress: ThreadDetailsCardMessage.PressedOpenInEditor(),
                props: {
                  disabled: preferred === null || state.mode === "remote-unavailable",
                  focusableWhenDisabled: true,
                },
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
              unavailable !== null
                ? Menu.Item(h, menu, { value: "" }).children(unavailable)
                : empty
                  ? Menu.Item(h, menu, { value: "" }).children(m(msg("No installed editors found")))
                  : model.editors.map((editor) =>
                      Menu.Item(h, menu, { value: editor })
                        .key(editor)
                        .children(
                          EditorIcon(h, editor, MENU_EDITOR_ICON),
                          h.span
                            .class("min-w-0 flex-1 truncate")
                            .children(editorLabel(editor, m, shift)),
                          editor === preferred &&
                            shortcut !== null &&
                            Menu.Shortcut(h).children(shortcut),
                        ),
                    ),
              unavailable === null && hint !== null
                ? Menu.Item(h, menu, { value: "hint" }).children(hint)
                : null,
            ),
        ),
  });
}

/** apps/web ProjectScriptsControl in the panel: run the primary script, the rest in its menu. */
function scriptsRow(
  h: H,
  m: M,
  model: Shown,
  scripts: ReadonlyArray<ProjectScript>,
  preferredId: string | undefined,
) {
  const primary = primaryScript(scripts, preferredId);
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
                label: h.span.children(...withIsolatedName(h, runLabel, primary.name)),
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
                      h.span
                        .class("ml-0 min-w-0 truncate", LABEL)
                        .children(
                          h.bdi.attr("dir", textDirection(primary.name)).children(primary.name),
                        ),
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
                      .children(
                        ...withIsolatedName(h, projectScriptMenuLabel(script, m), script.name),
                      ),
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
  const statusPr = model.status?.pr ?? null;
  const statusPrKey =
    statusPr === null ? null : sourceControlClients.parseChangeRequestUrl(statusPr.url)?.link;
  const branchPr =
    statusPrKey != null &&
    relations?.linkedElsewhere?.includes(threadPullRequestKeyOf(statusPrKey)) === true
      ? null
      : statusPr;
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
  // Open, the toggle stays where it was pressed, above the rows it revealed, so it folds them
  // without a scroll past the list.
  return h.div.class("contents").children(
    linkRow(current),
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
    expanded &&
      h.div
        .attr("data-thread-details-pr-list", "")
        .class("flex flex-col")
        .children(others.map(linkRow)),
  );
}

/** Null while git status loads: placeholders stand in for the totals rather than +0 -0. */
function changesRow(h: H, m: M, changes: VcsChanges | null, status: VcsStatusResult | null) {
  const baseRef = changes?.baseRef ?? null;
  // apps/web: a lone origin's own name is dropped so the branch stays visible; the tooltip keeps
  // the full ref.
  const base =
    changes === null
      ? null
      : baseRef === null
        ? m(msg("Uncommitted"))
        : m(msg`vs ${{ ref: changesBaseRefLabel(baseRef, status) }}`);
  const baseTitle = baseRef === null ? base : m(msg`vs ${{ ref: baseRef }}`);
  const row = (trigger?: Tooltip.TriggerPart) =>
    PlainButton(h, {
      onPress: ThreadDetailsCardMessage.PressedChanges(),
      element: trigger?.(h.button),
    })
      .class(ROW)
      .children(
        icon(h, FileDiff),
        h.span.class("flex min-w-0 flex-1 items-baseline gap-1.5").children(
          h.span.class("shrink-0").children(m(msg("Changes"))),
          // A tooltip component nested in the row's button renders nothing, so the base names itself.
          base !== null &&
            h.span
              .attr("title", baseTitle ?? undefined)
              .class("min-w-0 truncate font-normal text-muted-foreground")
              .children(base),
          changes === null
            ? h.span
                .class("ml-auto flex shrink-0 items-center gap-2 self-center ps-2")
                .children(
                  Skeleton(h, { shape: "pill" }).class("h-3 w-5"),
                  Skeleton(h, { shape: "pill" }).class("h-3 w-5"),
                  h.span.class("sr-only").children(m(msg("Loading totals"))),
                )
            : h.span
                .attr("role", "group")
                .attr(
                  "aria-label",
                  diffCountsLabel(m, {
                    additions: changes.insertions,
                    deletions: changes.deletions,
                  }),
                )
                .class("ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums")
                .children(
                  h.span
                    .attr("aria-hidden", "true")
                    .class(
                      changes.insertions
                        ? "text-diff-addition-foreground"
                        : "text-muted-foreground",
                    )
                    .children(`+${diffTotal(changes.insertions, localeOf(m))}`),
                  h.span
                    .attr("aria-hidden", "true")
                    .class(
                      changes.deletions ? "text-diff-deletion-foreground" : "text-muted-foreground",
                    )
                    .children(`-${diffTotal(changes.deletions, localeOf(m))}`),
                ),
        ),
      );
  const breakdown = changes?.breakdown ?? null;
  if (
    changes === null ||
    breakdown === null ||
    (changes.insertions === 0 && changes.deletions === 0)
  )
    return row();
  return Tooltip.Trigger(h, {
    key: "changes",
    label: ChangeBreakdownGrid(h, m, breakdown, {
      additions: changes.insertions,
      deletions: changes.deletions,
    }),
    side: "bottom",
    render: row,
  });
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

function workflowMemberRow(h: H, m: M, member: WorkflowMember, environmentId: EnvironmentId) {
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
        h.span
          .class("min-w-0 flex-1 truncate text-left")
          .attr("dir", textDirection(member.title))
          .children(member.title),
        h.span.class("sr-only").children(member.status),
        member.timing.startedAt !== null &&
          h.span.class("shrink-0 text-2xs font-normal tabular-nums text-muted-foreground").children(
            AgentElapsed(h, {
              key: `elapsed:member:${member.id}`,
              props: { ...member.timing, environmentId },
            }),
          ),
      ),
  );
}

/**
 * apps/web RemoteSubagentRow: a task delegated to a linked environment, "on" it with its compact
 * timer; it opens its thread there, or read-only through this environment's link.
 */
function remoteLineageRow(
  h: H,
  m: M,
  row: LineageRow,
  remote: { readonly environmentId: EnvironmentId; readonly label: string },
  model: Shown,
) {
  const failed = row.status === "failed";
  const title = row.title ?? m(msg("Subagent"));
  const hint =
    model.remoteOpenMode(remote.environmentId) === "linked"
      ? m(msg`Read the thread on ${{ label: remote.label }}`)
      : m(msg`Open on ${{ label: remote.label }}`);
  const elapsed =
    row.agent !== null && !failed && deriveSubagentElapsedMs(row.agent, 0) !== null
      ? row.agent
      : null;
  return h.li
    .key(`remote:${remote.environmentId}:${row.threadId}`)
    .class("group relative flex h-8 items-center rounded-lg")
    .children(
      PlainButton(h, {
        onPress: ThreadDetailsCardMessage.PressedRemoteLineageRow({
          environmentId: remote.environmentId,
          threadId: row.threadId,
          label: remote.label,
          title,
        }),
      })
        .class(ROW)
        .attr("title", `${bidiTitle(title)}\n${hint}`)
        .children(
          statusGlyph(h, Bot, row.status),
          h.span
            .class("min-w-0 flex-1")
            .children(
              h.span
                .class("block truncate text-left text-sm font-medium leading-4 text-foreground/85")
                .attr("dir", textDirection(title))
                .children(title),
            ),
          h.span
            .class(
              `flex max-w-1/2 shrink-0 gap-1 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"}`,
            )
            .children(
              h.span.class("truncate").children(m(msg`on ${{ label: remote.label }}`)),
              h.span.class("shrink-0 tabular-nums").children(
                "· ",
                elapsed !== null
                  ? AgentElapsed(h, {
                      key: `elapsed:remote:${remote.environmentId}:${row.threadId}`,
                      props: {
                        ...elapsed,
                        environmentId: model.threadEnvironmentId,
                        compact: true,
                      },
                    })
                  : statusLabel(row.status, m),
              ),
            ),
        ),
    );
}

function lineageRow(h: H, m: M, row: LineageRow, model: Shown) {
  if (row.remote !== null) return remoteLineageRow(h, m, row, row.remote, model);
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
  const stops = workflow !== null ? workflow.stop !== null : row.stop !== null;
  // apps/web shows a subagent's compact elapsed time in place of its status.
  const elapsed =
    row.agent !== null &&
    !failed &&
    (deriveSubagentElapsedMs(row.agent, 0) !== null || workflow?.stop != null)
      ? row.agent
      : null;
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
    .attr("title", bidiTitle(title))
    .attr("aria-label", isMergeTarget ? `${title} ${label}` : undefined)
    .children(
      statusGlyph(h, glyph, row.status),
      h.span
        .class("min-w-0 flex-1")
        .children(
          h.span
            .class("block truncate text-left text-sm font-medium leading-4 text-foreground/85")
            .attr("dir", textDirection(title))
            .children(title),
        ),
      row.kind !== "subagent" &&
        LucideIcon(h, ArrowRight, { size: 12 }).attr(
          "class",
          "size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100",
        ),
      elapsed !== null
        ? h.span
            .class(
              `shrink-0 text-2xs font-normal tabular-nums text-muted-foreground ${workflow?.stop != null ? "min-w-6 text-end" : ""} ${stops ? "group-hover:opacity-0 group-focus-within:opacity-0" : ""}`,
            )
            .children(
              AgentElapsed(h, {
                key: `elapsed:lineage:${row.threadId}`,
                props: { ...elapsed, environmentId: model.threadEnvironmentId, compact: true },
              }),
            )
        : !isMergeTarget &&
            h.span
              .class(
                workflow !== null
                  ? "sr-only"
                  : `shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${stops ? "group-hover:opacity-0 group-focus-within:opacity-0" : ""}`,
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
                    h.span
                      .attr("dir", "auto")
                      .class("min-w-0 flex-1 truncate", LABEL)
                      .children(phase.title),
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
                    deriveSubagentElapsedMs(phase.timing, 0) !== null &&
                      h.span.class("shrink-0 text-2xs font-normal tabular-nums").children(
                        AgentElapsed(h, {
                          key: `elapsed:phase:${key}`,
                          props: { ...phase.timing, environmentId: model.threadEnvironmentId },
                        }),
                      ),
                  ),
                phaseOpen &&
                  h.ul
                    .class("m-0 list-none p-0")
                    .children(
                      phase.members.map((member) =>
                        workflowMemberRow(h, m, member, model.threadEnvironmentId),
                      ),
                    ),
              );
            }),
            workflow.unphased.map((member) =>
              workflowMemberRow(h, m, member, model.threadEnvironmentId),
            ),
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
  const hasSubagents =
    model.subagentsAvailable ||
    relations.lineage.some((row) => row.kind === "subagent" && row.group === "active");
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
    hasSubagents ||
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
          (hasSubagents || canDetach) &&
            h.div.class("flex items-center gap-0.5").children(
              hasSubagents &&
                PlainButton(h, { onPress: ThreadDetailsCardMessage.PressedOpenSubagentsPanel() })
                  .attr("aria-label", m(msg("Open subagents in panel")))
                  .attr("title", m(msg("Open subagents in panel")))
                  .class(ICON_ACTION)
                  .children(LucideIcon(h, PanelRight, { size: 14 }).attr("class", "size-3.5")),
              canDetach && disconnectMenu(h, m, model),
            ),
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
