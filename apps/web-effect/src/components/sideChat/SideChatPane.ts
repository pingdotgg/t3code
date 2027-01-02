import { storesPastedSecretsOf } from "../composer/pendingKeys.ts";
import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { type ServerConfig } from "@t3tools/contracts/server";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { textDirection } from "@t3tools/shared/textDirection";
import { readableReplies } from "../thread/ReadAloud.ts";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { replyDirectories } from "../../lib/markdown/fileLinkLookup.ts";
import { citingReply, FindChatFileLink } from "../thread/FindChatFileLink.ts";
import { SideThreadIntent } from "../thread/sideThreadOpen.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { resolveSideThreadOpenTarget } from "@t3tools/client-runtime/side-thread";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, type M } from "gt-i18n";
import { ArrowLeft, ArrowUpRight, Square, Trash2, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import {
  appKeybindingsOf,
  awayHome,
  resolveShortcutCommand,
  shortcutForCommand,
  shortcutLabelForCommand,
} from "../../lib/keybindings.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  QuestionAnswers,
  QuestionAttachments,
  extractModelOptions,
  isThreadActiveStatus,
  modelNamesOf,
  providerInstancesOf,
  type ShellState,
  type ProviderModelOption,
} from "../../model.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { LiveThreadSnapshot, liveThreadSnapshotArgs } from "../../queries/LiveThreadSnapshot.ts";
import { UnlistedThread, unlistedThreadStates } from "../app/appRouting.ts";
import * as Environments from "../../services/Environments.ts";
import * as T3Server from "../../services/T3Server.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, ConfirmDialog, LucideIcon, Toast } from "../../ui/index.ts";
import { Composer } from "../Composer.ts";
import { ComposerAsk, ComposerRequest } from "../composer/composerState.ts";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import { noneSelectedLabel } from "@t3tools/client-runtime/work-log/user-input";
import { FileDropOverlay } from "../composer/FileDropOverlay.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips, WithTooltip } from "../panel/chrome.ts";
import { OpenExternal } from "../pullRequest/listShared.ts";
import {
  commitLinkAsk,
  LinkResolution,
  LookupCommitLink,
  OpenUnavailableCommitLink,
  PendingCommitLink,
  ResolveChangeRequestLink,
} from "../panel/openChangeRequest.ts";
import { AttachmentTarget, PanelAsk } from "../panel/panelRequest.ts";
import { DeliverCitation, previewFilesOf } from "../preview/PreviewComposerInbox.ts";
import {
  chatShortcutContext,
  ShortcutValues,
  ThreadShortcutContext,
} from "../threadShortcutContext.ts";
import { CiteSelectionToolbar, HighlightFindMatches } from "../thread/mounts.ts";
import {
  closedFind,
  failedFindPatch,
  FindBar,
  findAnnouncementPatch,
  findBarState,
  FindSearchArgs,
  type FindServer,
  findServerOf,
  landedFindPatch,
  receivedFindPlan,
  findScopeOf,
  type FindScope,
  searchFindPlan,
  ServerFind,
  stepFindPlan,
  threadFindResults,
} from "../thread/threadFind.ts";
import { ServerFindMatch } from "../thread/messages.ts";
import { PoppedOutThreadAction, PoppedOutThreadState } from "../thread/PoppedOutThreadState.ts";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import { otherQueuedEditOpen, QueuedMessages } from "../thread/queuedMessages.ts";
import type { ThreadSnapshot } from "../../domain/thread/timeline.ts";
import { PanelStop, SubagentPane } from "../../domain/thread/subagentsOverview.ts";
import { AgentElapsed } from "../thread/AgentElapsed.ts";
import {
  driverBrand,
  subagentAvatar,
  subagentRelationshipStatus,
} from "../thread/SubagentHoverCard.ts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { ScrollRequest, ThreadTimeline } from "../thread/ThreadTimeline.ts";
import { withParentLink } from "../thread/parentLink.ts";
import { MarkdownMentionScope } from "../../lib/markdown/mentionScope.ts";
import { recallableComposerPrompt } from "../../lib/recallablePrompt.ts";
import { isShortcutBlockedByOpenLayer } from "../composer/promptEditor/typeToFocus.ts";

// apps/web's SideThreadPane for a side chat: a header that names, adds and deletes it, then the
// thread's own timeline and composer.

/** What the side chat's tab shows: its title, and a dot while it runs or needs the user. */
export const SideChatTabState = Schema.NullOr(
  Schema.Literals(["needs approval", "needs input", "running"]),
);
export type SideChatTabState = typeof SideChatTabState.Type;

export const SideChatPaneProps = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  /**
   * The machine whose keymap the app's shortcuts follow (App's home environment), as apps/web's
   * primaryServerKeybindingsAtom; this view's own when omitted.
   */
  homeEnvironmentId: Schema.optional(EnvironmentId),
  cwd: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  /**
   * Any thread shown inside another page, such as a workflow agent's transcript beside its run:
   * no side chat header, and the page around it names and closes it.
   */
  embedded: Schema.optional(Schema.Boolean),
  /** The panel offers a Subagents tab, which a subagent's header goes back to. */
  subagentsTab: Schema.optional(Schema.Boolean),
  /** The thread is open in its own window, so this pane says so instead of drawing it. */
  poppedOut: Schema.optional(Schema.Boolean),
  /** True while Settings or Usage is open over the thread; its prompt is inert. */
  overlaid: Schema.optional(Schema.Boolean),
});

/** What the pane last told its parent the tab shows, so it reports only a change. */
const TabReport = Schema.Struct({
  title: Schema.String,
  state: SideChatTabState,
  used: Schema.Boolean,
  readOnly: Schema.Boolean,
});
type TabReport = typeof TabReport.Type;

const SideChatPaneModel = Schema.Struct({
  reportedTab: Schema.NullOr(TabReport),
  /** The parent thread's title, for apps/web's "Context from" divider. */
  parentTitle: Schema.NullOr(Schema.String),
  actionError: Schema.NullOr(Schema.String),
  scrollRequest: ScrollRequest,
  tooltip: OpenTooltip,
  confirmingDelete: ConfirmDialog.State(Schema.Null),
  fileDragActive: Schema.Boolean,
  /** Whether this session may change threads; null until the host answers. */
  operateGranted: Schema.NullOr(Schema.Boolean),
  /** Whether this session may change the environment's settings, as remembering an approval does. */
  settingsWriteGranted: Schema.Boolean,
  /** What the side chat's composer publishes of apps/web's getShortcutContext. */
  shortcutContext: ShortcutValues,
  /** As ThreadView's queue: the message loaded into the composer, and whether all are listed. */
  editingQueuedRunId: Schema.NullOr(RunId),
  showAllQueued: Schema.Boolean,
  /**
   * An ask of the composer it has not reported handled: files dropped on the side chat (as
   * apps/web's chat drop) or a queued message loaded for editing.
   */
  composerRequest: Schema.NullOr(ComposerRequest),
  requestSeq: Schema.Number,
  /** A followed commit link waiting on its workspace lookup. */
  pendingCommitLink: Schema.optional(Schema.NullOr(PendingCommitLink)),
  /** The environment's thread list has named this side chat, so leaving it means a delete. */
  listed: Schema.Boolean,
  /** apps/web useEnvironmentThread: the thread's own load, while the list does not name it. */
  unlisted: Schema.optional(Schema.NullOr(UnlistedThread)),
  /**
   * apps/web SideThreadPane's own find, as the thread's (threadFind.ts FindModel): the loaded
   * turns at once, and the server for history not loaded.
   */
  findOpen: Schema.Boolean,
  findQuery: Schema.String,
  findIndex: Schema.Number,
  findNavigation: Schema.Number,
  findAnnouncement: Schema.String,
  findServer: ServerFind,
  findRevealEntryId: Schema.NullOr(Schema.String),
  /** The first timeline item on screen, where a new find search starts. */
  firstVisibleRowId: Schema.NullOr(Schema.String),
  /** The pane itself has focus, so it stays focusable when its chat comes back. */
  paneFocused: Schema.optional(Schema.Boolean),
  /** Focus is somewhere in the pane, so desktop captures land in this side chat's draft. */
  focusWithin: Schema.optional(Schema.Boolean),
  /** A subagent's standing, for apps/web SideThreadPane's subagent header. */
  subagentPane: Schema.optional(Schema.NullOr(SubagentPane)),
  stoppingSubagent: Schema.optional(Schema.Boolean),
  /** As ThreadView's: the composer's `/fork` while its reply is found. */
  forkRequest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        expected: Schema.String,
        rangeStart: Schema.Number,
        rangeEnd: Schema.Number,
        state: Schema.Literals(["pending", "loading", "paged"]),
        cursor: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});

export const SideChatPaneMessage = UiSchema.TaggedEnum({
  ReceivedSnapshot: {},
  ReceivedShells: {},
  FocusedPane: {},
  BlurredPane: {},
  ChangedFocusWithin: { within: Schema.Boolean },
  ReceivedUnlistedThread: { thread: UnlistedThread },
  ReceivedParentTitle: { title: Schema.NullOr(Schema.String) },
  /** An MCP app's approved message: sent as the user's, queued after the active turn. */
  RequestedSendAppMessage: { text: Schema.String },
  CitedSelection: { citation: AssistantCitation },
  PressedApprovalDecision: { requestId: RuntimeRequestId, decision: ProviderApprovalDecision },
  SubmittedQuestionAnswers: {
    requestId: RuntimeRequestId,
    answers: QuestionAnswers,
    attachments: QuestionAttachments,
  },
  DismissedQuestion: { requestId: RuntimeRequestId },
  SelectedModel: { provider: ProviderInstanceId, model: Schema.String },
  SelectedInteractionMode: { interactionMode: Schema.Literals(["default", "plan"]) },
  PressedLoadEarlier: {},
  PressedAddToChat: {},
  PressedDelete: {},
  ConfirmedDelete: {},
  CancelledDelete: {},
  SucceededDelete: {},
  FailedDelete: { message: Schema.String },
  ReceivedOperateAccess: { granted: Schema.Boolean },
  ReceivedSettingsWriteAccess: { granted: Schema.Boolean },
  ChangedShortcutContext: { values: ShortcutValues },
  PressedCancelQueued: { runId: RunId },
  /** apps/web QueuedRunsControl's Move up and Move down; `expand` shows the folded rest. */
  PressedMoveQueued: { runId: RunId, beforeRunId: Schema.NullOr(RunId), expand: Schema.Boolean },
  PressedSendQueuedNow: { runId: RunId },
  PressedEditQueued: { runId: RunId, text: Schema.String },
  PressedResumeQueue: {},
  ToggledShowAllQueued: {},
  PressedEditNewestQueued: {},
  PressedSendFirstQueued: {},
  SubmittedQueuedEdit: { id: Schema.String, text: Schema.String },
  CancelledQueuedEdit: {},
  PressedClose: {},
  ReceivedSubagentPane: { pane: Schema.NullOr(SubagentPane) },
  PressedBackToSubagents: {},
  PressedOpenInMainView: {},
  PressedPoppedOutThread: { action: PoppedOutThreadAction },
  PressedStopSubagent: {},
  SettledStopSubagent: { failed: Schema.NullOr(Schema.Literals(["workflow", "subagent"])) },
  FailedAction: { message: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  EnteredFileDrop: {},
  LeftFileDrop: {},
  DroppedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ComposerHandledRequest: { seq: Schema.Number },
  PressedAttachment: { attachment: AttachmentTarget },
  PressedRelatedThread: { threadId: ThreadId, intent: Schema.optional(SideThreadIntent) },
  PressedFileLink: {
    path: Schema.String,
    line: Schema.Number,
    directory: Schema.Boolean,
    /** A relative link as written and its row, looked up as the thread's own chat does. */
    lookup: Schema.optional(Schema.Struct({ path: Schema.String, rowId: Schema.String })),
  },
  /** A pull request, issue or commit link pressed in a message. */
  PressedChangeRequestLink: { url: Schema.String },
  ResolvedChangeRequestLink: { resolution: LinkResolution },
  LookedUpCommitLink: { token: Schema.String, found: Schema.NullOr(Schema.Boolean) },
  /** The find shortcut pressed inside the side chat, which finds in it instead of the thread. */
  PressedFindShortcut: {},
  UpdatedFindQuery: { value: Schema.String },
  PressedFindNext: {},
  PressedFindPrevious: {},
  PressedRetryFind: {},
  ReceivedFindResult: {
    query: Schema.String,
    total: Schema.Number,
    match: Schema.NullOr(ServerFindMatch),
    complete: Schema.Boolean,
  },
  FailedFindSearch: { query: Schema.String },
  /** Escape in the side chat or the bar's close button. */
  ClosedFind: {},
  ScrolledTimeline: { firstRowId: Schema.NullOr(Schema.String) },
  /** apps/web: a side chat forks as a regular thread, which opens on the main screen. */
  PressedForkFromRun: { runId: RunId, sourceThreadId: Schema.optional(ThreadId) },
  RequestedForkLatest: {
    expected: Schema.String,
    rangeStart: Schema.Number,
    rangeEnd: Schema.Number,
  },
  LoadedForkPage: { failed: Schema.Boolean },
  SucceededForkFromRun: { threadId: ThreadId },
});
type SideChatPaneMessage = typeof SideChatPaneMessage.Type;

export const SideChatPaneEvents = UiSchema.TaggedEnum({
  /** `used`: it has a message, so closing its tab keeps it. `readOnly`: it shows no composer. */
  ChangedTab: {
    title: Schema.String,
    state: SideChatTabState,
    used: Schema.Boolean,
    readOnly: Schema.Boolean,
  },
  RequestedClose: {},
  /** A subagent's header: back to the panel's Subagents tab, or the thread on the main screen. */
  RequestedBackToSubagents: {},
  RequestedOpenInMainView: {},
  /** The pane's thread is in its own window: bring it back here, or raise that window. */
  RequestedPoppedOutThread: { action: PoppedOutThreadAction },
  /** The pane deleted its side chat; the tab closes without another delete. */
  Deleted: {},
  RequestedAddToChat: { threadId: ThreadId, title: Schema.String },
  /** A sent file pressed in the side chat, which the right panel opens in its own tab. */
  RequestedOpenAttachment: { attachment: AttachmentTarget },
  /** A link pressed in the side chat, opened in its parent's panel as apps/web's rightPanelHostRef. */
  RequestedPanelAsk: { ask: PanelAsk },
  /** A file link pressed in the side chat; apps/web opens it over its parent (rightPanelHostRef). */
  RequestedFileLink: { path: Schema.String, line: Schema.Number },
  /** The side chat forked into a regular thread, which the main screen opens. */
  CreatedFork: { threadId: ThreadId },
  /**
   * A workflow run's embedded thread opened a subagent or side chat: in this thread's panel, which
   * only its own page shows, or on the main screen.
   */
  RequestedRelatedThread: { threadId: ThreadId, inPanel: Schema.Boolean },
});
export type SideChatPaneEvents = typeof SideChatPaneEvents.Type;

const noopOrFailed = <E extends { readonly _tag: string; readonly message: string }>(
  effect: Effect.Effect<void, E>,
) =>
  effect.pipe(
    Effect.match({
      onSuccess: () => Component.noop,
      onFailure: (error) =>
        SideChatPaneMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
    }),
  );

class Respond extends Command.Service<Respond>()("t3/sideChat/Respond", {
  args: {
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    response: Schema.Union([
      Schema.TaggedStruct("approval", { decision: ProviderApprovalDecision }),
      Schema.TaggedStruct("answers", {
        answers: QuestionAnswers,
        attachments: QuestionAttachments,
      }),
      Schema.TaggedStruct("dismiss", {}),
    ]),
  },
  success: Schema.Union([SideChatPaneMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId, requestId, response }) =>
        noopOrFailed(
          response._tag === "approval"
            ? server.respondApproval({ threadId, requestId, decision: response.decision })
            : response._tag === "answers"
              ? server.respondUserInput({
                  threadId,
                  requestId,
                  answers: response.answers,
                  attachmentsByQuestionId: response.attachments,
                })
              : server.dismissUserInput({ threadId, requestId }),
        );
    }),
  );
}

/** The composer's model and mode pickers, which change the side chat thread itself. */
class Configure extends Command.Service<Configure>()("t3/sideChat/Configure", {
  args: {
    threadId: ThreadId,
    change: Schema.Union([
      Schema.TaggedStruct("model", { provider: ProviderInstanceId, model: Schema.String }),
      Schema.TaggedStruct("interactionMode", {
        interactionMode: Schema.Literals(["default", "plan"]),
      }),
    ]),
  },
  success: Schema.Union([SideChatPaneMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId, change }) =>
        noopOrFailed(
          change._tag === "model"
            ? server.setModelSelection({ threadId, provider: change.provider, model: change.model })
            : server.setInteractionMode({ threadId, interactionMode: change.interactionMode }),
        );
    }),
  );
}

export class LoadEarlier extends Command.Service<LoadEarlier>()("t3/sideChat/LoadEarlier", {
  args: {
    threadId: ThreadId,
    /** Loads the turns around this message or item, for a find match, instead of the next page. */
    throughEntryId: Schema.optional(Schema.String),
    /** The `throughEntryId` target's run, whose deferred turn opens. */
    runId: Schema.optional(Schema.NullOr(RunId)),
  },
  success: Schema.Union([SideChatPaneMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, throughEntryId, runId }) =>
        noopOrFailed(
          api.loadEarlier(
            threadId,
            throughEntryId === undefined
              ? undefined
              : { throughEntryId, ...(runId == null ? {} : { runId }) },
          ),
        );
    }),
  );
}

/** ThreadView's SearchThreadFind, for the side chat's own thread. */
export class SearchSideChatFind extends Command.Service<SearchSideChatFind>()(
  "t3/sideChat/SearchFind",
  {
    args: FindSearchArgs,
    success: SideChatPaneMessage,
    stream: true,
    // A new search or step replaces the one still counting.
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (args) =>
        threadFindResults(api, args).pipe(
          Stream.map((result) => SideChatPaneMessage.ReceivedFindResult(result)),
          Stream.orElseSucceed(() => SideChatPaneMessage.FailedFindSearch({ query: args.query })),
        );
    }),
  );
}

export class DeleteSideChat extends Command.Service<DeleteSideChat>()("t3/sideChat/Delete", {
  args: { threadId: ThreadId },
  success: SideChatPaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId }) =>
        server.deleteThread(threadId).pipe(
          Effect.match({
            onSuccess: () => SideChatPaneMessage.SucceededDelete(),
            onFailure: (error) =>
              SideChatPaneMessage.FailedDelete({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

/** apps/web SideThreadPane's Stop: the subagent, its whole workflow, or an app-owned child's turn. */
export class StopPaneSubagent extends Command.Service<StopPaneSubagent>()(
  "t3/sideChat/StopSubagent",
  {
    args: { stop: PanelStop },
    success: SideChatPaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ stop }) =>
        api
          .runLineageAction(
            stop.kind === "workflow" && stop.subagentId !== null
              ? { _tag: "stopWorkflow", threadId: stop.threadId, subagentId: stop.subagentId }
              : { _tag: "stopSubagent", threadId: stop.threadId, subagentId: stop.subagentId },
          )
          .pipe(
            Effect.match({
              onSuccess: () => SideChatPaneMessage.SettledStopSubagent({ failed: null }),
              onFailure: () =>
                SideChatPaneMessage.SettledStopSubagent({
                  failed: stop.kind === "workflow" ? "workflow" : "subagent",
                }),
            }),
          );
    }),
  );
}

/** ThreadView's queue actions, for the side chat's own queue. */
class UpdateQueuedRun extends Command.Service<UpdateQueuedRun>()("t3/sideChat/UpdateQueuedRun", {
  args: {
    threadId: ThreadId,
    /** Null for "resume", which acts on the whole queue. */
    runId: Schema.NullOr(RunId),
    action: Schema.Literals(["cancel", "start", "edit", "resume", "reorder"]),
    text: Schema.String,
    targetRunId: Schema.optional(RunId),
    /** For "reorder": the run it moves before, or null for the end. */
    beforeRunId: Schema.optional(Schema.NullOr(RunId)),
  },
  success: Schema.Union([SideChatPaneMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, runId, action, text, targetRunId, beforeRunId }) =>
        (runId === null || action === "resume"
          ? api.resumeQueue(threadId)
          : action === "cancel"
            ? api.cancelQueuedRun({ threadId, runId })
            : action === "reorder"
              ? api.reorderQueuedRun({ threadId, runId, beforeRunId: beforeRunId ?? null })
              : action === "start"
                ? api.startQueuedRun({ threadId, runId, targetRunId })
                : api.editQueuedRun({ threadId, runId, text })
        ).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              SideChatPaneMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

class ForkSideChat extends Command.Service<ForkSideChat>()("t3/sideChat/Fork", {
  args: { sourceThreadId: ThreadId, runId: RunId, title: Schema.optional(Schema.String) },
  success: SideChatPaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (args) =>
        api.forkFromRun(args).pipe(
          Effect.match({
            onSuccess: (threadId) => SideChatPaneMessage.SucceededForkFromRun({ threadId }),
            onFailure: (error) =>
              SideChatPaneMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

/** ThreadView's LoadForkPage: a page of history toward `/fork`'s reply. */
class LoadSideChatForkPage extends Command.Service<LoadSideChatForkPage>()(
  "t3/sideChat/LoadForkPage",
  {
    args: { threadId: ThreadId, gapSeamItemId: Schema.optional(Schema.String) },
    success: SideChatPaneMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, gapSeamItemId }) =>
        api.loadEarlier(threadId, gapSeamItemId === undefined ? {} : { gapSeamItemId }).pipe(
          Effect.match({
            onSuccess: () => SideChatPaneMessage.LoadedForkPage({ failed: false }),
            onFailure: () => SideChatPaneMessage.LoadedForkPage({ failed: true }),
          }),
        );
    }),
  );
}

/** apps/web ChatView's canForkInView: of the threads a pane shows, only a side chat forks. */
const forksInPane = (snapshot: ThreadSnapshot | null): snapshot is ThreadSnapshot =>
  snapshot?.meta.parentLink === "sideChat";

/** ThreadView's forkPropOf, for a side chat. */
const forkPropOf = (
  model: typeof SideChatPaneModel.Type,
  snapshot: ThreadSnapshot | null,
): { readonly fork?: boolean } =>
  !forksInPane(snapshot) ||
  model.editingQueuedRunId !== null ||
  snapshot.meta.pendingQuestions.length > 0 ||
  snapshot.rows.some((row) => row._tag === "ApprovalRequest" && row.status === "pending")
    ? {}
    : {
        fork:
          model.operateGranted !== false &&
          snapshot.meta.forkTarget !== undefined &&
          snapshot.meta.forkTarget !== null,
      };

/** The side chat's row in the environment's thread list, where its background work shows. */
const shellRowOf = (shells: AsyncResult.AsyncResult<ShellState, unknown>, threadId: ThreadId) =>
  Option.match(AsyncResult.value(shells), {
    onNone: () => undefined,
    onSome: (shell) =>
      shell.threads.find((thread) => thread.id === threadId) ??
      shell.unlistedThreads?.find((thread) => thread.id === threadId),
  });

const tabState = (snapshot: ThreadSnapshot, shellStatus: string | undefined): SideChatTabState => {
  if (snapshot.rows.some((row) => row._tag === "ApprovalRequest" && row.status === "pending")) {
    return "needs approval";
  }
  if (snapshot.meta.pendingQuestions.length > 0) {
    return "needs input";
  }
  // The list's row also counts work still running after the turn ended, as apps/web's tab does.
  return isThreadActiveStatus(snapshot.detail.status) ||
    (shellStatus !== undefined && isThreadActiveStatus(shellStatus))
    ? "running"
    : null;
};

// A fork's detail carries its source's messages; only rows are the side chat's own.
const hasMessages = (snapshot: ThreadSnapshot | null) =>
  snapshot?.rows.some((row) => row._tag === "UserMessage") === true;

const listedIn = (shells: AsyncResult.AsyncResult<ShellState, unknown>, threadId: ThreadId) =>
  Option.match(AsyncResult.value(shells), {
    onNone: () => false,
    // Side chats and subagents sit in the unlisted rows, out of the sidebar's list.
    onSome: (shell) =>
      shell.threads.some((thread) => thread.id === threadId) ||
      shell.unlistedThreads?.some((thread) => thread.id === threadId),
  });

const snapshotOf = (result: AsyncResult.AsyncResult<ThreadSnapshot, unknown>) =>
  Option.getOrNull(AsyncResult.value(result));

// One list per config value, so the composer's props keep their identity between renders.
const modelOptionsByConfig = new WeakMap<ServerConfig, ReadonlyArray<ProviderModelOption>>();
const NO_MODEL_OPTIONS: ReadonlyArray<ProviderModelOption> = [];
const modelOptionsOf = (result: AsyncResult.AsyncResult<ServerConfig, unknown>) =>
  Option.match(AsyncResult.value(result), {
    onNone: () => NO_MODEL_OPTIONS,
    onSome: (config) => {
      let options = modelOptionsByConfig.get(config);
      if (options === undefined) {
        options = extractModelOptions(config);
        modelOptionsByConfig.set(config, options);
      }
      return options;
    },
  });

const SideChatPaneBase = Html.component({
  name: "SideChatPane",
  props: SideChatPaneProps,
  model: SideChatPaneModel,
  message: SideChatPaneMessage,
  events: SideChatPaneEvents,
  reads: { i18n: I18n },
  queries: {
    client: { query: LiveClientSettings, args: () => ({}), restore: false },
    thread: {
      query: LiveThreadSnapshot,
      args: ({ props }) => liveThreadSnapshotArgs(props),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? SideChatPaneMessage.ReceivedSnapshot() : undefined,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    // The app's keymap, when another machine holds it than this view's (`config` otherwise).
    homeConfig: {
      query: LiveServerConfig,
      args: (input) => {
        const home = awayHome(input.props.environmentId, input.props.homeEnvironmentId);
        return home === null ? undefined : { environmentId: home };
      },
      restore: false,
    },
    // apps/web SideThreadPane decides a deleted side chat from the environment's thread list. The
    // query cache is app-wide, so this shares App's entry and stream.
    shells: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
      onChange: () => SideChatPaneMessage.ReceivedShells(),
    },
  },
  // Dropped files belong to the moment they were dropped; Back must not attach them again.
  restore: (model) => ({ ...model, composerRequest: null, fileDragActive: false }),
}).make({
  init: () => ({
    reportedTab: null,
    parentTitle: null,
    actionError: null,
    scrollRequest: { rowId: null, nonce: 0 },
    tooltip: null,
    confirmingDelete: null,
    fileDragActive: false,
    operateGranted: null,
    settingsWriteGranted: false,
    shortcutContext: {},
    editingQueuedRunId: null,
    showAllQueued: false,
    composerRequest: null,
    requestSeq: 0,
    listed: false,
    findOpen: false,
    findQuery: "",
    findIndex: 0,
    findNavigation: 0,
    findAnnouncement: "",
    findServer: null,
    findRevealEntryId: null,
    firstVisibleRowId: null,
  }),
  update: {
    ReceivedParentTitle: ($, { title }) => $.evolve({ parentTitle: title }),
    EnteredFileDrop: ($) => ($.model.fileDragActive ? $.model : $.evolve({ fileDragActive: true })),
    LeftFileDrop: ($) => ($.model.fileDragActive ? $.evolve({ fileDragActive: false }) : $.model),
    DroppedFiles: ($, { files }) =>
      askComposer($.evolve({ fileDragActive: false }), ComposerAsk.Attach({ files })),
    FocusedPane: ($) => ($.model.paneFocused === true ? $.model : $.evolve({ paneFocused: true })),
    BlurredPane: ($) => ($.model.paneFocused === true ? $.evolve({ paneFocused: false }) : $.model),
    ChangedFocusWithin: ($, { within }) =>
      ($.model.focusWithin === true) === within ? $.model : $.evolve({ focusWithin: within }),
    ReceivedShells: ($) => {
      const step =
        !$.model.listed && listedIn($.queries.shells, $.props.threadId)
          ? $.evolve({ listed: true })
          : $;
      const snapshot = snapshotOf($.queries.thread);
      return snapshot === null
        ? step
        : reportTab(step, snapshot, shellRowOf($.queries.shells, $.props.threadId)?.status);
    },
    ReceivedUnlistedThread: ($, { thread }) => {
      const previous = $.model.unlisted;
      // apps/web useThreadLoadFailure: a retry clears the error while it runs, so the failure
      // stays until one succeeds.
      const held =
        thread.status === "loading" &&
        previous?.status === "failed" &&
        previous.environmentId === thread.environmentId &&
        previous.threadId === thread.threadId;
      return held ? $.model : $.evolve({ unlisted: thread });
    },
    RequestedSendAppMessage: ($, { text }) => askComposer($, ComposerAsk.SendQueued({ text })),
    ComposerHandledRequest: ($, { seq }) =>
      $.model.composerRequest?.seq === seq ? $.evolve({ composerRequest: null }) : $.model,
    ReceivedSnapshot: ($) => {
      const snapshot = snapshotOf($.queries.thread);
      if (snapshot === null) return $.model;
      // The server's find match lands with its loaded turns; reveal it then.
      const landed = landedFindPatch($.model, snapshot);
      return resolveForkRequest(
        reportTab(
          landed === null ? $ : $.evolve(landed),
          snapshot,
          shellRowOf($.queries.shells, $.props.threadId)?.status,
        ),
        snapshot,
        $.props.threadId,
        messagesFor($.reads.i18n.locale),
      );
    },
    CitedSelection: ($, { citation }) =>
      $.run(DeliverCitation.make({ threadId: $.props.threadId, citation })),
    PressedApprovalDecision: ($, { requestId, decision }) =>
      $.evolve({ actionError: null }).run(
        Respond.make({
          threadId: $.props.threadId,
          requestId,
          response: { _tag: "approval", decision },
        }),
      ),
    SubmittedQuestionAnswers: ($, { requestId, answers, attachments }) =>
      $.evolve({ actionError: null }).run(
        Respond.make({
          threadId: $.props.threadId,
          requestId,
          response: { _tag: "answers", answers, attachments },
        }),
      ),
    DismissedQuestion: ($, { requestId }) =>
      $.evolve({ actionError: null }).run(
        Respond.make({ threadId: $.props.threadId, requestId, response: { _tag: "dismiss" } }),
      ),
    SelectedModel: ($, { provider, model }) =>
      $.evolve({ actionError: null }).run(
        Configure.make({ threadId: $.props.threadId, change: { _tag: "model", provider, model } }),
      ),
    SelectedInteractionMode: ($, { interactionMode }) =>
      $.evolve({ actionError: null }).run(
        Configure.make({
          threadId: $.props.threadId,
          change: { _tag: "interactionMode", interactionMode },
        }),
      ),
    PressedLoadEarlier: ($) => $.run(LoadEarlier.make({ threadId: $.props.threadId })),
    PressedForkFromRun: ($, { runId, sourceThreadId }) => {
      const snapshot = snapshotOf($.queries.thread);
      if (!forksInPane(snapshot)) return $.model;
      const title = snapshot.detail.title;
      return $.evolve({ actionError: null }).run(
        ForkSideChat.make({
          sourceThreadId: sourceThreadId ?? $.props.threadId,
          runId,
          ...(title ? { title: `${title} fork` } : {}),
        }),
      );
    },
    SucceededForkFromRun: ($, { threadId }) => $.emit(SideChatPaneEvents.CreatedFork({ threadId })),
    RequestedForkLatest: ($, { expected, rangeStart, rangeEnd }) =>
      resolveForkRequest(
        $.evolve({
          forkRequest: { expected, rangeStart, rangeEnd, state: "pending", cursor: null },
        }),
        snapshotOf($.queries.thread),
        $.props.threadId,
        messagesFor($.reads.i18n.locale),
      ),
    LoadedForkPage: ($, { failed }) => {
      const request = $.model.forkRequest;
      if (request?.state !== "loading") return $.model;
      return failed
        ? forkUnavailable($.evolve({ forkRequest: null }), messagesFor($.reads.i18n.locale))
        : resolveForkRequest(
            $.evolve({ forkRequest: { ...request, state: "paged" } }),
            snapshotOf($.queries.thread),
            $.props.threadId,
            messagesFor($.reads.i18n.locale),
          );
    },
    PressedAddToChat: ($) => {
      const snapshot = snapshotOf($.queries.thread);
      return snapshot !== null && hasMessages(snapshot)
        ? $.emit(
            SideChatPaneEvents.RequestedAddToChat({
              threadId: $.props.threadId,
              title: snapshot.detail.title,
            }),
          )
        : $;
    },
    PressedDelete: ($) => {
      // apps/web SideThreadPane: only a session that may change threads deletes a side chat.
      if ($.model.operateGranted === false) return $.model;
      const confirm = Option.match(AsyncResult.value($.queries.client), {
        onNone: () => true,
        onSome: (client) => client.confirmThreadDelete,
      });
      if (!confirm) {
        return $.evolve({ actionError: null }).run(
          DeleteSideChat.make({ threadId: $.props.threadId }),
        );
      }
      const m = messagesFor($.reads.i18n.locale);
      const title = snapshotOf($.queries.thread)?.detail.title ?? m(msg("Side chat"));
      return $.evolve({
        actionError: null,
        confirmingDelete: ConfirmDialog.opened(
          {
            title: m(msg`Delete side chat "${{ title }}"?`),
            description: m(msg("This permanently clears its conversation history.")),
            destructive: true,
          },
          null,
        ),
      });
    },
    ConfirmedDelete: ($) =>
      $.evolve({ confirmingDelete: ConfirmDialog.closed }).run(
        DeleteSideChat.make({ threadId: $.props.threadId }),
      ),
    CancelledDelete: ($) => $.evolve({ confirmingDelete: ConfirmDialog.closed }),
    SucceededDelete: ($) => $.emit(SideChatPaneEvents.Deleted()),
    FailedDelete: ($, { message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: `side-chat-delete:${$.props.threadId}`,
          variant: "error",
          title: m(msg("Could not delete the side chat")),
          description: message,
        }),
      );
    },
    ReceivedOperateAccess: ($, { granted }) => $.evolve({ operateGranted: granted }),
    ReceivedSettingsWriteAccess: ($, { granted }) => $.evolve({ settingsWriteGranted: granted }),
    ChangedShortcutContext: ($, { values }) => $.evolve({ shortcutContext: values }),
    PressedCancelQueued: ($, { runId }) =>
      $.run(
        UpdateQueuedRun.make({ threadId: $.props.threadId, runId, action: "cancel", text: "" }),
      ),
    PressedMoveQueued: ($, { runId, beforeRunId, expand }) =>
      $.evolve({ showAllQueued: (value) => value || expand }).run(
        UpdateQueuedRun.make({
          threadId: $.props.threadId,
          runId,
          action: "reorder",
          text: "",
          beforeRunId,
        }),
      ),
    PressedSendQueuedNow: ($, { runId }) =>
      startQueued(
        $,
        $.props.threadId,
        snapshotOf($.queries.thread)?.meta.queued.find((entry) => entry.runId === runId),
      ),
    PressedSendFirstQueued: ($) => {
      const first = snapshotOf($.queries.thread)?.meta.queued[0];
      // apps/web keeps the chord without sending a message that is being edited.
      return first?.runId === $.model.editingQueuedRunId
        ? $
        : startQueued($, $.props.threadId, first);
    },
    PressedResumeQueue: ($) =>
      $.run(
        UpdateQueuedRun.make({
          threadId: $.props.threadId,
          runId: null,
          action: "resume",
          text: "",
        }),
      ),
    ToggledShowAllQueued: ($) => $.evolve({ showAllQueued: (value) => !value }),
    PressedEditQueued: ($, { runId, text }) =>
      otherQueuedEditOpen($.model.editingQueuedRunId, runId)
        ? $.model
        : askComposer(
            $.evolve({ editingQueuedRunId: runId }),
            ComposerAsk.Replace({ id: runId, text }),
          ),
    PressedEditNewestQueued: ($) => {
      const newest = snapshotOf($.queries.thread)?.meta.queued.findLast((entry) => entry.editable);
      return newest === undefined || otherQueuedEditOpen($.model.editingQueuedRunId, newest.runId)
        ? $.model
        : askComposer(
            $.evolve({ editingQueuedRunId: newest.runId, showAllQueued: true }),
            ComposerAsk.Replace({ id: newest.runId, text: newest.text }),
          );
    },
    SubmittedQueuedEdit: ($, { id, text }) => {
      const runId = $.model.editingQueuedRunId;
      const trimmed = text.trim();
      const done = $.evolve({ editingQueuedRunId: null });
      if (runId === null || runId !== id || trimmed.length === 0) return done;
      return done.run(
        UpdateQueuedRun.make({ threadId: $.props.threadId, runId, action: "edit", text: trimmed }),
      );
    },
    CancelledQueuedEdit: ($) => $.evolve({ editingQueuedRunId: null }),
    PressedClose: ($) => $.emit(SideChatPaneEvents.RequestedClose()),
    ReceivedSubagentPane: ($, { pane }) => $.evolve({ subagentPane: pane }),
    PressedBackToSubagents: ($) => $.emit(SideChatPaneEvents.RequestedBackToSubagents()),
    PressedOpenInMainView: ($) => $.emit(SideChatPaneEvents.RequestedOpenInMainView()),
    PressedPoppedOutThread: ($, { action }) =>
      $.emit(SideChatPaneEvents.RequestedPoppedOutThread({ action })),
    PressedStopSubagent: ($) => {
      const stop = $.model.subagentPane?.stop ?? null;
      if (stop === null || $.model.stoppingSubagent === true || $.model.operateGranted === false) {
        return $;
      }
      return $.evolve({ stoppingSubagent: true }).run(StopPaneSubagent.make({ stop }));
    },
    SettledStopSubagent: ($, { failed }) => {
      const next = $.evolve({ stoppingSubagent: false });
      if (failed === null) return next;
      const m = messagesFor($.reads.i18n.locale);
      return next.send(
        Toast.Owner,
        Toast.add({
          id: `subagent-stop:${$.props.threadId}`,
          variant: "error",
          title:
            failed === "workflow"
              ? m(msg("Could not stop workflow"))
              : m(msg("Could not stop subagent")),
        }),
      );
    },
    // The parent's panel reads relative paths from its own folder; a side chat's can be another.
    PressedFileLink: ($, { path, line, directory, lookup }) => {
      const snapshot = snapshotOf($.queries.thread);
      const cwd = snapshot?.meta.worktreePath ?? $.props.cwd;
      if (lookup !== undefined && cwd.length > 0) {
        return $.run(
          FindChatFileLink.make({
            environmentId: $.props.environmentId,
            threadId: $.props.threadId,
            cwd,
            lookupPath: lookup.path,
            ...replyDirectories(snapshot?.detail.items ?? [], lookup.rowId, cwd),
            ...citingReply(
              snapshot,
              Option.getOrNull(AsyncResult.value($.queries.config))?.shellThreadFamilies,
              lookup.rowId,
            ),
          }).pipe(
            Command.map((found) =>
              SideChatPaneMessage.PressedFileLink({ path: found ?? path, line, directory }),
            ),
          ),
        );
      }
      const resolved =
        cwd.length > 0 && cwd !== $.props.cwd ? resolveWorkspaceFilePath(path, cwd) : path;
      // A workflow run's embedded side chat has no parent thread to open a dialog over.
      return $.emit(
        directory || $.props.embedded === true
          ? SideChatPaneEvents.RequestedPanelAsk({
              ask: PanelAsk.OpenFile({ path: resolved, line, ...(directory ? { directory } : {}) }),
            })
          : SideChatPaneEvents.RequestedFileLink({ path: resolved, line }),
      );
    },
    PressedAttachment: ($, { attachment }) =>
      $.emit(SideChatPaneEvents.RequestedOpenAttachment({ attachment })),
    PressedRelatedThread: ($, { threadId, intent }) =>
      $.emit(
        SideChatPaneEvents.RequestedRelatedThread({
          threadId,
          inPanel:
            resolveSideThreadOpenTarget({
              preference: Option.match(AsyncResult.value($.queries.client), {
                onNone: () => "panel" as const,
                onSome: (settings) => settings.sideThreadOpenTarget,
              }),
              intent: intent ?? "primary",
              panelAvailable: threadId !== $.props.threadId,
            }) === "panel",
        }),
      ),
    // A workflow run's embedded side chat has no parent panel to open into.
    PressedChangeRequestLink: ($, { url }) =>
      $.props.embedded === true
        ? $.run(OpenExternal.make({ url }))
        : $.run(
            ResolveChangeRequestLink.make({
              url,
              environmentId: $.props.environmentId,
              threadId: $.props.threadId,
              pullRequestsInApp: Option.match(AsyncResult.value($.queries.client), {
                onNone: () => true,
                onSome: (settings) => settings.pullRequestLinksOpenInApp,
              }),
              issuesSupported: Option.exists(
                AsyncResult.value($.queries.config),
                (config) => config.environment.capabilities.issues === true,
              ),
            }).pipe(
              Command.map((resolution) =>
                SideChatPaneMessage.ResolvedChangeRequestLink({ resolution }),
              ),
            ),
          ),
    ResolvedChangeRequestLink: ($, { resolution }) => {
      switch (resolution._tag) {
        case "Done":
          return $.model;
        case "Ask":
          return $.emit(SideChatPaneEvents.RequestedPanelAsk({ ask: resolution.ask }));
        case "Commit": {
          // The parent's panel notes what it shows; a panel action before the answer cancels.
          const seq = $.model.requestSeq + 1;
          const token = `${$.props.threadId}:${seq}`;
          return $.evolve({
            requestSeq: seq,
            pendingCommitLink: { ...resolution, token, panelOpen: true },
          })
            .emit(SideChatPaneEvents.RequestedPanelAsk({ ask: PanelAsk.MarkLinkOpen({ token }) }))
            .run(
              LookupCommitLink.make({ cwd: resolution.cwd, sha: resolution.sha }).pipe(
                Command.map((found) => SideChatPaneMessage.LookedUpCommitLink({ token, found })),
              ),
            );
        }
      }
    },
    LookedUpCommitLink: ($, { token, found }) => {
      const pending = $.model.pendingCommitLink ?? null;
      if (pending === null || pending.token !== token) return $.model;
      const cleared = $.evolve({ pendingCommitLink: null });
      if (found === null) return cleared;
      const ask = commitLinkAsk(pending, found);
      return ask === null
        ? cleared.run(
            OpenUnavailableCommitLink.make({ url: pending.url, locale: $.reads.i18n.locale }),
          )
        : cleared.emit(SideChatPaneEvents.RequestedPanelAsk({ ask }));
    },
    FailedAction: ($, { message }) => $.evolve({ actionError: message }),
    // apps/web openThreadFind: the field takes focus with its text selected; asked again while
    // open with a query, find searches again from the first turn on screen.
    PressedFindShortcut: ($) => {
      if (!findEnabled($.queries.config)) return $.model;
      const opened = $.evolve({ findOpen: true }).run(
        HtmlCommand.focus(SideChatFindInput, () => Component.noop),
        HtmlCommand.select(SideChatFindInput, () => Component.noop),
      );
      return $.model.findOpen && $.model.findQuery.trim().length > 0
        ? searchFind(opened, findContext($), $.model.findQuery)
        : opened;
    },
    UpdatedFindQuery: ($, { value }) => searchFind($, findContext($), value),
    PressedRetryFind: ($) => searchFind($, findContext($), $.model.findQuery),
    PressedFindNext: ($) => stepFind($, findContext($), 1),
    PressedFindPrevious: ($) => stepFind($, findContext($), -1),
    ReceivedFindResult: ($, result) => {
      const context = findContext($);
      const plan = receivedFindPlan($.model, context.snapshot, context.scope, result);
      if (plan === null) return $.model;
      // apps/web announces a settled count; "1/…" while counting is not read out.
      const evolved = $.evolve(plan.patch);
      const step = plan.settled ? announceFind(evolved, context) : evolved;
      return plan.loadThroughEntryId === null
        ? step
        : step.run(
            LoadEarlier.make({
              threadId: $.props.threadId,
              throughEntryId: plan.loadThroughEntryId,
              runId: plan.loadThroughRunId,
            }),
          );
    },
    FailedFindSearch: ($, { query }) => {
      const patch = failedFindPatch($.model, query);
      return patch === null ? $.model : announceFind($.evolve(patch), findContext($));
    },
    ClosedFind: ($) => $.evolve(closedFind),
    ScrolledTimeline: ($, { firstRowId }) =>
      firstRowId === $.model.firstVisibleRowId
        ? $.model
        : $.evolve({ firstVisibleRowId: firstRowId }),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  subscriptions: ({ props, queries }) => [
    // The divider names the parent, as ThreadView's does for any side chat.
    Option.match(Option.fromNullishOr(snapshotOf(queries.thread)?.meta.parentThreadId), {
      onNone: () => false,
      onSome: (parentId) =>
        Subscription.make("parent-title", parentId, (id) =>
          Stream.unwrap(
            Effect.map(ThreadApi.ThreadApi, (api) =>
              api
                .threadTitle(id)
                .pipe(Stream.map((title) => SideChatPaneMessage.ReceivedParentTitle({ title }))),
            ),
          ),
        ),
    }),
    // apps/web SideThreadPane: the shells can leave an idle subagent or an older thread out, so
    // its own load says whether it still exists.
    AsyncResult.isSuccess(queries.shells) &&
      !listedIn(queries.shells, props.threadId) &&
      Subscription.make("unlisted-thread", [props.environmentId, props.threadId], () =>
        unlistedThreadStates({
          environmentId: props.environmentId,
          threadId: props.threadId,
        }).pipe(Stream.map((thread) => SideChatPaneMessage.ReceivedUnlistedThread({ thread }))),
      ),
    props.embedded !== true &&
      Subscription.make("subagent-pane", props.threadId, (threadId) =>
        Stream.unwrap(
          Effect.map(ThreadApi.ThreadApi, (api) =>
            api
              .subagentPane(threadId)
              .pipe(Stream.map((pane) => SideChatPaneMessage.ReceivedSubagentPane({ pane }))),
          ),
        ),
      ),
    Subscription.make("shortcut-context", props.threadId, (threadId) =>
      Stream.unwrap(
        Effect.map(ThreadShortcutContext, (context) =>
          context
            .watch(threadId)
            .pipe(Stream.map((values) => SideChatPaneMessage.ChangedShortcutContext({ values }))),
        ),
      ),
    ),
    Subscription.make("operate-access", props.environmentId, (environmentId) =>
      Stream.fromEffect(
        Environments.sessionGrantsScopeOnceConnected(
          environmentId,
          AuthOrchestrationOperateScope,
        ).pipe(Effect.map((granted) => SideChatPaneMessage.ReceivedOperateAccess({ granted }))),
      ).pipe(Stream.catchCause(() => Stream.empty)),
    ),
    Subscription.make("settings-write-access", props.environmentId, (environmentId) =>
      Stream.fromEffect(
        Environments.sessionGrantsScopeOnceConnected(environmentId, AuthSettingsWriteScope).pipe(
          Effect.map((granted) => SideChatPaneMessage.ReceivedSettingsWriteAccess({ granted })),
        ),
      ).pipe(Stream.catchCause(() => Stream.empty)),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const props = h.props;
    const snapshot = snapshotOf(h.queries.thread);
    const streamFailed = AsyncResult.isFailure(h.queries.thread);
    const detail = snapshot?.detail ?? null;
    const rows = snapshot === null ? [] : withParentLink(snapshot, model.parentTitle, m);
    const tips: Tips<SideChatPaneMessage> = {
      openId: model.tooltip,
      onOpen: (id) => SideChatPaneMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => SideChatPaneMessage.RequestedCloseTooltip({ id }),
    };
    const canAddToChat = hasMessages(snapshot);
    const isRunning = detail !== null && isThreadActiveStatus(detail.status);
    const isWorking = snapshot?.rows.some((row) => row._tag === "Working") === true;
    const config = Option.getOrNull(AsyncResult.value(h.queries.config));
    const findScope = findScopeOf(config, snapshot?.meta.worktreePath ?? props.cwd);
    const find = findBarState(model, snapshot, findScope, m);
    const icon = (node: Parameters<typeof LucideIcon>[1]) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");

    const pane = model.subagentPane ?? null;
    const subagentRunning = pane !== null && isOrchestrationV2WorkActive(pane.status);
    // apps/web SideThreadPane: a tab opens for side chats and subagents only, so one the shell
    // does not name as a side chat is a subagent.
    const subagentHeader = h.div
      .class("flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 pr-1.5 pl-2")
      .children(
        props.subagentsTab === true &&
          IconButton(h, tips, {
            id: "back-to-subagents",
            label: m(msg("Back to subagents")),
            size: "icon-xs",
            onPress: SideChatPaneMessage.PressedBackToSubagents(),
            children: icon(ArrowLeft),
          }),
        pane !== null &&
          subagentAvatar(h, { id: "pane", status: pane.status }, driverBrand(pane.driver), true),
        h.h2
          .class("min-w-0 flex-1 truncate text-xs font-medium text-foreground")
          .attr("dir", textDirection(detail?.title ?? m(msg("Subagent"))))
          .children(detail?.title ?? m(msg("Subagent"))),
        pane !== null &&
          h.span
            .class("flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground")
            .children(
              h.span
                .class(
                  subagentRunning
                    ? "text-info"
                    : pane.status === "failed"
                      ? "text-destructive"
                      : "",
                )
                .children(subagentRelationshipStatus(pane.status, m)),
              deriveSubagentElapsedMs(pane.timing, 0) !== null &&
                h.span.attr("aria-hidden", "true").children("·"),
              deriveSubagentElapsedMs(pane.timing, 0) !== null &&
                AgentElapsed(h, {
                  key: "pane-elapsed",
                  props: { ...pane.timing, environmentId: h.props.environmentId, compact: true },
                }),
            ),
        pane?.stop != null &&
          model.operateGranted !== false &&
          IconButton(h, tips, {
            id: "stop-subagent",
            label:
              pane.stop.kind === "workflow"
                ? m(msg("Stop entire workflow"))
                : m(msg("Stop subagent")),
            size: "icon-xs",
            disabled: model.stoppingSubagent === true,
            onPress: SideChatPaneMessage.PressedStopSubagent(),
            children: LucideIcon(h, Square, { size: 12 }).attr(
              "class",
              "pointer-events-none size-3 fill-current text-destructive",
            ),
          }),
        snapshot !== null &&
          IconButton(h, tips, {
            id: "open-in-main-view",
            label: m(msg("Open in main view")),
            size: "icon-xs",
            onPress: SideChatPaneMessage.PressedOpenInMainView(),
            children: icon(ArrowUpRight),
          }),
        IconButton(h, tips, {
          id: "close",
          label: m(msg("Close")),
          size: "icon-xs",
          onPress: SideChatPaneMessage.PressedClose(),
          children: icon(X),
        }),
      );

    const sideChatHeader = h.div
      .class("flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-3")
      .children(
        h.h2
          .class("min-w-0 flex-1 truncate text-xs font-medium")
          .attr("dir", textDirection(detail?.title ?? m(msg("Side chat"))))
          .children(detail?.title ?? m(msg("Side chat"))),
        WithTooltip(h, tips, {
          id: "add-to-chat",
          side: "bottom",
          label: canAddToChat
            ? m(msg("Adds this side chat to the main thread's next message."))
            : m(msg("Available after the first message.")),
          trigger: (tooltip) =>
            Button(h, {
              variant: "ghost",
              size: "xs",
              onPress: SideChatPaneMessage.PressedAddToChat(),
              disabled: !canAddToChat,
              focusableWhenDisabled: true,
              element: tooltip.trigger(h.button),
            }).children(m(msg("Add to chat"))),
        }),
        IconButton(h, tips, {
          id: "delete",
          label: m(msg("Delete side chat")),
          size: "icon-xs",
          disabled:
            snapshot === null || model.operateGranted === false || h.isRunning(DeleteSideChat),
          onPress: SideChatPaneMessage.PressedDelete(),
          children: icon(Trash2),
        }),
        IconButton(h, tips, {
          id: "close",
          label: m(msg("Close side chat")),
          size: "icon-xs",
          onPress: SideChatPaneMessage.PressedClose(),
          children: icon(X),
        }),
      );
    const header = snapshot?.meta.parentLink === "sideChat" ? sideChatHeader : subagentHeader;

    const poppedOutState = () =>
      PoppedOutThreadState(h, m, {
        bringBack: SideChatPaneMessage.PressedPoppedOutThread({ action: "bringBack" }),
        show: SideChatPaneMessage.PressedPoppedOutThread({ action: "show" }),
      });
    // apps/web SideThreadPane: a pane with no chat to hold focus takes it, so typing goes nowhere
    // else. Focus recovery moves it here.
    const paneRoot = (focusable: boolean) =>
      h.div
        .attr("data-side-chat-pane", props.threadId)
        .attr("tabindex", focusable || model.paneFocused === true ? "-1" : undefined)
        .on("focus", () => SideChatPaneMessage.FocusedPane())
        .on("focusin", ({ within }) =>
          within ? undefined : SideChatPaneMessage.ChangedFocusWithin({ within: true }),
        )
        // Switching windows, as a desktop capture does, keeps the pane the one in front.
        .on("focusout", ({ within }) =>
          within || (typeof document !== "undefined" && !document.hasFocus())
            ? undefined
            : SideChatPaneMessage.ChangedFocusWithin({ within: false }),
        )
        // Switching windows blurs the pane too, but it keeps focus.
        .on("blur", () =>
          typeof document !== "undefined" && !document.hasFocus()
            ? undefined
            : SideChatPaneMessage.BlurredPane(),
        );
    if (props.poppedOut === true && props.embedded === true) {
      return paneRoot(snapshot === null)
        .class("flex h-full min-h-0 min-w-0 flex-1 flex-col outline-none")
        .children(poppedOutState());
    }

    if (snapshot === null && props.embedded === true) {
      return h.p
        .attr("role", "status")
        .class("p-3 text-xs text-muted-foreground")
        .children(
          !streamFailed ? m(msg("Loading the thread…")) : m(msg("This thread is no longer there.")),
        );
    }

    // apps/web resolveThreadRouteRenderState: a side chat the thread list named and no longer
    // does was deleted. One just forked may not be listed yet, so its own load decides.
    const inShells = listedIn(h.queries.shells, props.threadId);
    const unlisted =
      !inShells &&
      model.unlisted?.environmentId === props.environmentId &&
      model.unlisted.threadId === props.threadId
        ? model.unlisted
        : null;
    const missing = (model.listed && !inShells) || unlisted?.status === "missing";
    const loadFailed =
      snapshot === null && (unlisted?.status === "failed" || (streamFailed && inShells));
    if (snapshot === null || missing) {
      // A tab opens for side chats and subagents only, so an unloaded one is still one of them.
      const sideChat = snapshot?.meta.parentLink === "sideChat";
      return paneRoot(true)
        .class("flex h-full min-h-0 min-w-0 flex-1 flex-col outline-none")
        .children(
          header,
          (missing || loadFailed) &&
            h.p
              .class("p-3 text-xs text-muted-foreground")
              .children(
                missing
                  ? sideChat
                    ? m(msg("This side chat was deleted."))
                    : m(msg("This thread is no longer available."))
                  : m(msg("Could not load this thread")),
              ),
        );
    }

    if (props.poppedOut === true) {
      return paneRoot(false)
        .class("flex h-full min-h-0 min-w-0 flex-1 flex-col outline-none")
        .children(header, poppedOutState());
    }

    return (
      paneRoot(false)
        .class("relative flex h-full min-h-0 min-w-0 flex-1 flex-col outline-none")
        // apps/web: a side chat takes file drops anywhere, as the main chat does.
        .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
        .on("drop", ({ files }) => SideChatPaneMessage.DroppedFiles({ files: [...files] }))
        .on("dragenter", SideChatPaneMessage.EnteredFileDrop())
        .on("dragleave", SideChatPaneMessage.LeftFileDrop())
        // apps/web useChatShortcuts: find and its Escape inside a side chat are the side chat's.
        .on(
          "keydown",
          (press) => {
            if (press.composing) return undefined;
            if (model.findOpen && press.key === "Escape") return SideChatPaneMessage.ClosedFind();
            // apps/web's side chat is its own ChatView, with no terminal drawer or right panel.
            return resolveShortcutCommand(press, {
              keybindings: appKeybindingsOf(
                h.props.environmentId,
                h.props.homeEnvironmentId,
                h.queries,
              ),
              context: chatShortcutContext(model.shortcutContext, props.threadId, {
                turnRunning: isRunning,
                draftThreadRoute: false,
              }),
            }) === "chat.find" &&
              findEnabled(h.queries.config) &&
              !isShortcutBlockedByOpenLayer("chat.find")
              ? SideChatPaneMessage.PressedFindShortcut()
              : undefined;
          },
          { preventDefault: true },
        )
        .children(
          model.fileDragActive && FileDropOverlay(h, m),
          props.embedded === true ? null : header,
          model.findOpen &&
            FindBar(h, m, {
              query: model.findQuery,
              state: find,
              announcement: model.findAnnouncement,
              input: SideChatFindInput,
              className: [
                "absolute right-3 w-[min(var(--thread-details-panel-width),calc(100%-1.5rem))]",
                props.embedded === true ? "top-3" : "top-12",
              ].join(" "),
              on: {
                changed: (value) => SideChatPaneMessage.UpdatedFindQuery({ value }),
                next: SideChatPaneMessage.PressedFindNext(),
                previous: SideChatPaneMessage.PressedFindPrevious(),
                escape: SideChatPaneMessage.ClosedFind(),
                close: SideChatPaneMessage.ClosedFind(),
                retry: SideChatPaneMessage.PressedRetryFind(),
              },
            }),
          ConfirmDialog.Root(h, {
            m,
            state: model.confirmingDelete,
            onConfirm: SideChatPaneMessage.ConfirmedDelete(),
            onCancel: SideChatPaneMessage.CancelledDelete(),
          }),
          model.actionError !== null &&
            h.div
              .attr("role", "alert")
              .class("bg-error-surface px-3 py-1.5 text-[11px] text-error")
              .children(model.actionError),
          h.div
            .attr("data-thread-timeline", props.threadId)
            .class("min-h-0 flex-1 overflow-y-auto px-4 py-4")
            .children(
              CiteSelectionToolbar(h, {
                key: "cite-selection",
                props: {
                  environmentId: props.environmentId,
                  ...(props.homeEnvironmentId === undefined
                    ? {}
                    : { homeEnvironmentId: props.homeEnvironmentId }),
                  threadId: props.threadId,
                  readable: readableReplies(snapshot?.rows ?? []),
                  shortcutValues: {
                    ...model.shortcutContext,
                    turnRunning: isRunning,
                    draftThreadRoute: false,
                  },
                  sideChat: props.threadId,
                },
                onEmit: (event) =>
                  event._tag === "Cited"
                    ? SideChatPaneMessage.CitedSelection({ citation: event.citation })
                    : undefined,
              }),
              h.div
                .class("mx-auto flex min-h-full max-w-[46rem] flex-col gap-4")
                .onMount(
                  HighlightFindMatches({
                    active: find.active,
                    query: find.active ? model.findQuery : "",
                    activeRowId: find.match?.rowId ?? null,
                    activeOccurrence: find.match?.occurrence ?? 0,
                    navigation: String(model.findNavigation),
                  }),
                )
                .children(
                  // A side chat starts from its parent's context; apps/web shows no empty-state copy.
                  rows.length > 0 &&
                    // apps/web's side chat is a ChatView: its messages chip its provider's skills.
                    MarkdownMentionScope(h, {
                      key: "markdown-mentions",
                      props: {
                        environmentId: props.environmentId,
                        provider: snapshot.detail.provider,
                        cwd: snapshot.meta.worktreePath ?? props.cwd,
                      },
                      slots: {
                        content: ThreadTimeline(h, {
                          props: {
                            rows,
                            threadId: props.threadId,
                            theme: props.theme,
                            busy: isRunning || isWorking,
                            findQuery: model.findOpen ? model.findQuery : "",
                            readOnly: false,
                            ...(forksInPane(snapshot) ? {} : { noFork: true }),
                            canRememberApproval: model.settingsWriteGranted,
                            guestShareId: null,
                            hasEarlier: snapshot.meta.hasEarlier,
                            loadingEarlier: snapshot.meta.loadingEarlier,
                            earlierError: snapshot.meta.earlierError,
                            scrollRequest: model.scrollRequest,
                            modelNames: modelNamesOf(
                              Option.getOrNull(AsyncResult.value(h.queries.config)),
                            ),
                            providerInstances: providerInstancesOf(
                              Option.getOrNull(AsyncResult.value(h.queries.config)),
                            ),
                            ...(Option.getOrNull(AsyncResult.value(h.queries.config))?.environment
                              .platform.os === "windows"
                              ? { windowsHost: true }
                              : {}),
                            cwd: snapshot.meta.worktreePath ?? props.cwd,
                            ...(findScope.windowsDrivePaths === false
                              ? { windowsDrivePaths: false }
                              : {}),
                            environmentId: props.environmentId,
                            // apps/web: a side chat starts no side chats, so its pages offer Cite.
                            htmlRenderSelection: "cite",
                          },
                          onEmit: (event) => {
                            switch (event._tag) {
                              case "SelectedHtmlRenderText":
                                return event.action === "cite"
                                  ? SideChatPaneMessage.CitedSelection({
                                      citation: event.citation,
                                    })
                                  : undefined;
                              case "DecidedApproval":
                                return SideChatPaneMessage.PressedApprovalDecision({
                                  requestId: event.requestId,
                                  decision: event.decision,
                                });
                              case "RequestedLoadEarlier":
                                return SideChatPaneMessage.PressedLoadEarlier();
                              case "RequestedFork":
                                return SideChatPaneMessage.PressedForkFromRun({
                                  runId: event.runId,
                                });
                              case "RequestedSendAppMessage":
                                return SideChatPaneMessage.RequestedSendAppMessage({
                                  text: event.text,
                                });
                              case "RequestedOpenAttachment":
                                return SideChatPaneMessage.PressedAttachment({
                                  attachment: event.attachment,
                                });
                              case "RequestedOpenThread":
                                return props.embedded === true
                                  ? SideChatPaneMessage.PressedRelatedThread({
                                      threadId: event.threadId,
                                      ...(event.intent === undefined
                                        ? {}
                                        : { intent: event.intent }),
                                    })
                                  : undefined;
                              case "RequestedOpenFile":
                                return SideChatPaneMessage.PressedFileLink({
                                  path: event.path,
                                  line: event.line ?? 0,
                                  directory: event.isDirectory,
                                  ...(event.lookupPath === undefined || event.rowId === undefined
                                    ? {}
                                    : { lookup: { path: event.lookupPath, rowId: event.rowId } }),
                                });
                              case "RequestedOpenChangeRequest":
                                return SideChatPaneMessage.PressedChangeRequestLink({
                                  url: event.url,
                                });
                              case "Scrolled":
                                return SideChatPaneMessage.ScrolledTimeline({
                                  firstRowId: event.firstRowId,
                                });
                              default:
                                return undefined;
                            }
                          },
                        }),
                      },
                    }),
                  snapshot.meta.queued.length > 0 &&
                    QueuedMessages(h, m, {
                      meta: snapshot.meta,
                      canOperate: model.operateGranted !== false,
                      workspaceMissing: false,
                      showAll: model.showAllQueued,
                      editingRunId: model.editingQueuedRunId,
                      steerShortcut: shortcutForCommand("thread.steerQueuedMessage", {
                        keybindings: appKeybindingsOf(
                          h.props.environmentId,
                          h.props.homeEnvironmentId,
                          h.queries,
                        ),
                        context: { terminalFocus: false },
                      }),
                      editShortcut: shortcutLabelForCommand("thread.editQueuedMessage", {
                        keybindings: appKeybindingsOf(
                          h.props.environmentId,
                          h.props.homeEnvironmentId,
                          h.queries,
                        ),
                        context: { composerFocus: true },
                      }),
                      editBlockedReason: queuedRunEditBlockedReason(
                        {
                          openQuestionCount: snapshot.meta.pendingQuestions.length,
                          otherEditOpen: model.editingQueuedRunId !== null,
                        },
                        m,
                      ),
                      on: {
                        cancel: (runId) => SideChatPaneMessage.PressedCancelQueued({ runId }),
                        move: (runId, beforeRunId, expand) =>
                          SideChatPaneMessage.PressedMoveQueued({ runId, beforeRunId, expand }),
                        sendNow: (runId) => SideChatPaneMessage.PressedSendQueuedNow({ runId }),
                        edit: (runId, text) =>
                          SideChatPaneMessage.PressedEditQueued({ runId, text }),
                        resume: () => SideChatPaneMessage.PressedResumeQueue(),
                        toggleShowAll: () => SideChatPaneMessage.ToggledShowAllQueued(),
                        cancelEdit: () => SideChatPaneMessage.CancelledQueuedEdit(),
                      },
                    }),
                ),
            ),
          h.div.class("pb-[env(safe-area-inset-bottom)] sm:px-7").children(
            Composer(h, {
              key: props.threadId,
              props: {
                threadId: props.threadId,
                environmentId: props.environmentId,
                sideChat: true,
                ...(props.overlaid === true ? { overlaid: true } : {}),
                takesSnapShots: model.focusWithin === true,
                parentTakesFileDrops: true,
                // apps/web's canAttachPreviewFile, as the side chat's own ChatView reads it.
                previewFiles: previewFilesOf(
                  props.threadId,
                  model.operateGranted === true,
                  h.queries.config,
                  true,
                ),
                storesPastedSecrets: storesPastedSecretsOf(h.queries.config),
                ...(props.embedded === true
                  ? {}
                  : { sideChatDisabledReason: m(msg("Side chats cannot start side chats.")) }),
                cwd: snapshot.meta.worktreePath ?? props.cwd,
                theme: props.theme,
                isRunning,
                isSending: false,
                runtimeMode: snapshot.detail.runtimeMode,
                provider: snapshot.detail.provider,
                model: snapshot.detail.model,
                interactionMode: snapshot.detail.interactionMode,
                modelOptions: modelOptionsOf(h.queries.config),
                modelSelectionOptions: snapshot.detail.modelOptions ?? [],
                sendsDirectly: true,
                promptHistory: snapshot.detail.items.flatMap((item) => {
                  if (item._tag !== "UserMessage") return [];
                  const prompt = recallableComposerPrompt(item.text);
                  return prompt.length > 0 ? [prompt] : [];
                }),
                request: model.composerRequest,
                hasQueuedMessages: snapshot.meta.queued.length > 0,
                pendingQuestion: snapshot.meta.pendingQuestions[0] ?? null,
                answeringQuestion: h.isRunning(Respond),
                ...forkPropOf(model, snapshot),
              },
              onEmit: (event) => {
                switch (event._tag) {
                  case "SubmittedReplacement":
                    return SideChatPaneMessage.SubmittedQueuedEdit({
                      id: event.id,
                      text: event.text,
                    });
                  case "CancelledReplacement":
                    return SideChatPaneMessage.CancelledQueuedEdit();
                  case "HandledRequest":
                    return SideChatPaneMessage.ComposerHandledRequest({ seq: event.seq });
                  case "PressedCommand":
                    return event.command === "thread.editQueuedMessage"
                      ? SideChatPaneMessage.PressedEditNewestQueued()
                      : event.command === "thread.steerQueuedMessage"
                        ? SideChatPaneMessage.PressedSendFirstQueued()
                        : undefined;
                  case "SelectedModel":
                    return SideChatPaneMessage.SelectedModel({
                      provider: event.provider,
                      model: event.model,
                    });
                  case "SelectedInteractionMode":
                    return SideChatPaneMessage.SelectedInteractionMode({
                      interactionMode: event.interactionMode,
                    });
                  case "AnsweredQuestion":
                    return SideChatPaneMessage.SubmittedQuestionAnswers({
                      requestId: event.requestId,
                      answers: event.answers,
                      attachments: event.attachments,
                    });
                  case "DismissedQuestion":
                    return SideChatPaneMessage.DismissedQuestion({ requestId: event.requestId });
                  case "RequestedOpenFileLink":
                    return SideChatPaneMessage.PressedFileLink({
                      path: event.path,
                      line: event.line ?? 0,
                      directory: event.isDirectory,
                    });
                  case "RequestedFork":
                    return SideChatPaneMessage.RequestedForkLatest(event);
                  case "ConfirmedFork":
                    return SideChatPaneMessage.PressedForkFromRun(event);
                  default:
                    return undefined;
                }
              },
            }),
          ),
        )
    );
  },
});

type SideChatPaneStep<R, L> = Component.Step<
  typeof SideChatPaneModel.Type,
  SideChatPaneMessage,
  SideChatPaneEvents,
  R,
  L
>;

const SideChatFindInput = Html.ref("SideChatFindInput", "input");

/** apps/web: find is offered where the server searches threads. */
const findEnabled = (result: AsyncResult.AsyncResult<ServerConfig, unknown>) =>
  Option.getOrNull(AsyncResult.value(result))?.threadFind === true;

/** What the side chat's find reads besides its Model. */
interface FindContext {
  readonly snapshot: ThreadSnapshot | null;
  readonly threadId: ThreadId;
  /** apps/web ChatView's find options, for the thread's provider and folder. */
  readonly server: FindServer;
  readonly scope: FindScope;
  readonly m: M;
}

const findContext = ($: {
  readonly props: {
    readonly threadId: ThreadId;
    readonly theme: "dark" | "light";
    readonly cwd: string;
  };
  readonly queries: {
    readonly thread: AsyncResult.AsyncResult<ThreadSnapshot, unknown>;
    readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
  };
  readonly reads: { readonly i18n: { readonly locale: string } };
}): FindContext => ({
  snapshot: snapshotOf($.queries.thread),
  threadId: $.props.threadId,
  server: findServerOf(Option.getOrNull(AsyncResult.value($.queries.config)), {
    theme: $.props.theme,
    provider: snapshotOf($.queries.thread)?.detail.provider,
    cwd: snapshotOf($.queries.thread)?.meta.worktreePath ?? $.props.cwd,
    noneSelectedLabel: noneSelectedLabel(messagesFor($.reads.i18n.locale)),
  }),
  scope: findScopeOf(
    Option.getOrNull(AsyncResult.value($.queries.config)),
    snapshotOf($.queries.thread)?.meta.worktreePath ?? $.props.cwd,
  ),
  m: messagesFor($.reads.i18n.locale),
});

/** A new find query, from the first turn on screen (threadFind.ts searchFindPlan). */
function searchFind<R, L>(step: SideChatPaneStep<R, L>, context: FindContext, value: string) {
  const plan = searchFindPlan(
    step.model,
    context.snapshot,
    context.scope,
    value,
    step.model.firstVisibleRowId,
  );
  const searched = announceFind(step.evolve(plan.patch), context);
  return plan.search === null
    ? searched
    : searched.run(
        SearchSideChatFind.make({
          ...plan.search,
          threadId: context.threadId,
          ...context.server,
        }),
      );
}

function stepFind<R, L>(step: SideChatPaneStep<R, L>, context: FindContext, delta: number) {
  const plan = stepFindPlan(step.model, context.snapshot, context.scope, delta);
  if (plan === null) return step.model;
  return plan._tag === "Local"
    ? announceFind(step.evolve(plan.patch), context)
    : step.run(
        SearchSideChatFind.make({
          ...plan.search,
          threadId: context.threadId,
          ...context.server,
        }),
      );
}

/** Records the bar's label for its live region, once per search or step (apps/web). */
function announceFind<R, L>(step: SideChatPaneStep<R, L>, context: FindContext) {
  const patch = findAnnouncementPatch(step.model, context.snapshot, context.scope, context.m);
  return patch === null ? step : step.evolve(patch);
}

/** Tells the parent what the side chat's tab shows, when that changed. */
function reportTab<R, L>(
  step: SideChatPaneStep<R, L>,
  snapshot: ThreadSnapshot,
  shellStatus: string | undefined,
) {
  const tab: TabReport = {
    title: snapshot.detail.title,
    state: tabState(snapshot, shellStatus),
    used: hasMessages(snapshot),
    readOnly: snapshot.meta.providerSubagent !== null,
  };
  const previous = step.model.reportedTab;
  return previous !== null &&
    previous.title === tab.title &&
    previous.state === tab.state &&
    previous.used === tab.used &&
    previous.readOnly === tab.readOnly
    ? step
    : step.evolve({ reportedTab: tab }).emit(SideChatPaneEvents.ChangedTab(tab));
}

/** Hands the composer an ask. */
const forkUnavailable = <R, L>(step: SideChatPaneStep<R, L>, m: M) =>
  step.send(
    Toast.Owner,
    Toast.add({ id: "thread-fork-latest", variant: "info", title: m(FORK_UNAVAILABLE) }),
  );

/** ThreadView's resolveForkRequest: load history until the last completed reply is known. */
function resolveForkRequest<R, L>(
  step: SideChatPaneStep<R, L>,
  snapshot: ThreadSnapshot | null,
  threadId: ThreadId,
  m: M,
) {
  const request = step.model.forkRequest ?? null;
  if (request === null || request.state === "loading" || snapshot === null) return step;
  if (request.state === "paged" && snapshot.meta.loadingEarlier) return step;
  const target =
    forkPropOf(step.model, snapshot).fork === true ? (snapshot.meta.forkTarget ?? null) : null;
  if (target?._tag === "load" && target.cursor !== request.cursor) {
    return step
      .evolve({ forkRequest: { ...request, state: "loading", cursor: target.cursor } })
      .run(
        LoadSideChatForkPage.make({
          threadId,
          ...(target.gapSeamItemId === undefined ? {} : { gapSeamItemId: target.gapSeamItemId }),
        }),
      );
  }
  const done = step.evolve({ forkRequest: null });
  return target?._tag === "run"
    ? askComposer(
        done,
        ComposerAsk.ConsumeFork({
          expected: request.expected,
          rangeStart: request.rangeStart,
          rangeEnd: request.rangeEnd,
          sourceThreadId: target.sourceThreadId,
          runId: target.runId,
        }),
      )
    : forkUnavailable(done, m);
}

function askComposer<R, L>(step: SideChatPaneStep<R, L>, ask: ComposerAsk) {
  const seq = step.model.requestSeq + 1;
  return step.evolve({ requestSeq: seq, composerRequest: { seq, ask } });
}

/** Sends a queued message now: into the running turn, or as its own. */
function startQueued<R, L>(
  step: SideChatPaneStep<R, L>,
  threadId: ThreadId,
  queued: ThreadSnapshot["meta"]["queued"][number] | undefined,
) {
  return queued === undefined || queued.send === null
    ? step
    : step.run(
        UpdateQueuedRun.make({
          threadId,
          runId: queued.runId,
          action: "start",
          text: "",
          ...(queued.targetRunId === null ? {} : { targetRunId: queued.targetRunId }),
        }),
      );
}

export const SideChatPane = SideChatPaneBase.pipe(
  Component.provide(Respond.layer),
  Component.provide(LoadEarlier.layer),
  Component.provide(ForkSideChat.layer),
  Component.provide(LoadSideChatForkPage.layer),
  Component.provide(SearchSideChatFind.layer),
  Component.provide(Configure.layer),
  Component.provide(DeleteSideChat.layer),
  Component.provide(StopPaneSubagent.layer),
  Component.provide(UpdateQueuedRun.layer),
  Component.provide([
    FindChatFileLink.layer,
    ResolveChangeRequestLink.layer,
    LookupCommitLink.layer,
    OpenUnavailableCommitLink.layer,
  ]),
  Component.provide([
    LiveThreadSnapshot.layer,
    LiveServerConfig.layer,
    LiveClientSettings.layer,
    LiveShells.layer,
  ]),
);
