import { linkedIssueSummaryTrackers } from "@t3tools/client-runtime/state/issues";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { storesPastedSecretsOf } from "./composer/pendingKeys.ts";
import { bidiTitle } from "../lib/bidi.ts";
import { recallableComposerPrompt } from "../lib/recallablePrompt.ts";
import { filePositionKey, ForgetFileReveal } from "../lib/fileScroll.ts";
import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  CheckpointId,
  CheckpointScopeId,
  GuestMessageId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW } from "@t3tools/contracts/settings";
import {
  EnvironmentMachineKind,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";
import { isProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { StoredLastInvokedScripts } from "./thread/lastInvokedScripts.ts";
import { readableReplies } from "./thread/ReadAloud.ts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import {
  formatAssistantCitationHref,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiAtom from "effect/ui/UiAtom";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import { shouldOfferResumeCompaction } from "@t3tools/client-runtime/state/context-window";
import { pendingHandoffTo } from "@t3tools/client-runtime/handoff";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, GuestShareId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { type ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { type ServerConfig } from "@t3tools/contracts/server";
import { type VcsStatusResult } from "@t3tools/contracts/git";
import type { ClientSettings, TimestampFormat } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { AskDraft } from "./pullRequest/pullRequestHandoff.ts";
import { AddHandoff, threadReviewCommentsKey } from "./composer/reviewComments.ts";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import {
  collectComposerContextReferences,
  restoreAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import {
  ArrowUpLeft,
  CircleAlert,
  ChevronDown,
  MessageSquare,
  PanelBottom,
  PanelRight,
  SquareMenu,
  User,
  X,
} from "lucide";
import { formatModelSlugName } from "@t3tools/shared/model";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import {
  formatProviderSubagentStatus,
  presentProviderStarting,
  queuedSkillRestart,
} from "@t3tools/client-runtime/state/thread-execution";
import type { M } from "gt-i18n";

import { noneSelectedLabel } from "@t3tools/client-runtime/work-log/user-input";
import { I18n } from "../i18n/I18n.ts";
import { asText, currentLocale, localeOf, messagesFor } from "../i18n/messages.ts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { AttachmentImage } from "./thread/AttachmentImage.ts";
import { FileTypeIcon } from "./panel/panelIcons.ts";
import {
  attachmentContextId,
  compatibleRuntimeModes,
  formatAssistantCitationForComposer,
} from "../domain/composer/composerLogic.ts";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import { CitedContextRecord, ThreadMention } from "../domain/composer/composerSchemas.ts";
import {
  type ComposerContextRecord,
  ResponseContextRecord,
} from "@t3tools/contracts/composerContext";
import { removeInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import * as ComposerApi from "../services/ComposerApi.ts";
import { messageContext } from "../services/ComposerApi.ts";

import {
  QuestionAnswers,
  QuestionAttachments,
  isThreadActiveStatus,
  modelNamesOf,
  providerInstancesOf,
  ProjectItem,
  ProjectScriptItem,
  ProviderModelOption,
  ThreadItem,
  UploadedAttachment,
  withKeptHiddenModel,
} from "../model.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as Environments from "../services/Environments.ts";
import { ProjectAvatar } from "./sidebar/sidebarVisuals.ts";
import * as FilesApi from "../services/FilesApi.ts";
import { replyDirectories } from "../lib/markdown/fileLinkLookup.ts";
import { citingReply, FindChatFileLink } from "./thread/FindChatFileLink.ts";
import * as PreviewApi from "../services/PreviewApi.ts";
import * as T3Rpc from "../services/T3Rpc.ts";
import * as T3Server from "../services/T3Server.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import * as SidebarApi from "../services/SidebarApi.ts";
import { Composer } from "./Composer.ts";
import { ComposerAsk, ComposerRequest } from "./composer/composerState.ts";
import { FORK_UNAVAILABLE } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  isResumeCompactionDismissed,
  resumeCompactionDismissal,
} from "./composer/noticeDismissals.ts";
import { CustomSnoozeDialog } from "./CustomSnoozeDialog.ts";
import { FileLinkDialog } from "./thread/FileLinkDialog.ts";
import { isMarkdownPath } from "./files/fileActions.ts";
import { keepDialogMarkdownView } from "./files/richPreview.ts";
import { FileDropOverlay } from "./composer/FileDropOverlay.ts";
const PreviewMiniPlayer = Component.lazy("PreviewMiniPlayer", () =>
  import("./preview/PreviewMiniPlayer.ts").then((module) => module.PreviewMiniPlayer),
);
const DeviceMiniPlayer = Component.lazy("DeviceMiniPlayer", () =>
  import("./preview/DeviceMiniPlayer.ts").then((module) => module.DeviceMiniPlayer),
);
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  CloseFloatingDevice,
  ExpandFloatingDevice,
  floatingDevicesAtom,
  savedPanelActiveId,
  savedPanelTabIds,
} from "./device/agentOpenedDevices.ts";
import { agentRevealedPreviews, revealAction } from "./preview/agentRevealedPreviews.ts";
import { DeviceTabTarget } from "./device/deviceTarget.ts";
import type { DiffFileEntry } from "./DiffView.ts";
import { PanelAsk, PanelRequest } from "./panel/panelRequest.ts";
import { pullRequestTab } from "./panel/panelSurface.ts";
import {
  mergeSubagentsKeys,
  proactiveOfferIn,
  subagentsKeyAlreadySeen,
  proactiveRunObservations,
  pullRequestsOffer,
  withProactiveOffer,
} from "./panel/proactivePanels.ts";
import { panelStoresNow, RightPanelStore, rightPanelStoreAtom } from "./app/appCommands.ts";
import { savedPanelIn } from "./panel/rightPanelStore.ts";
import {
  commitLinkAsk,
  LookupCommitLink,
  OpenUnavailableCommitLink,
  PendingCommitLink,
  ResolveChangeRequestLink,
} from "./panel/openChangeRequest.ts";
import { OpenExternal } from "./pullRequest/listShared.ts";
import { Icons } from "./Icons.ts";
import { ThreadAsk, ThreadRequest, ThreadViewMessage } from "./thread/messages.ts";
import { queuedSkillRestartToastId } from "./thread/queuedSkillRestart.ts";
import { PoppedOutThreadAction } from "./thread/PoppedOutThreadState.ts";
import {
  CiteSelectionToolbar,
  FocusOnEnter,
  DismissDetailsPopover,
  HighlightFindMatches,
  KeepReadingPosition,
  LockSelectionDuringTimelineDrag,
  RevealCitation,
  TIMELINE_SELECTION_DRAG_LOCK_CLASS,
  TrackChatCanvas,
} from "./thread/mounts.ts";
import { DeliverCitation, previewFilesOf } from "./preview/PreviewComposerInbox.ts";
import {
  chatShortcutContext,
  ShortcutValues,
  shortcutValuesKey,
  ThreadShortcutContext,
} from "./threadShortcutContext.ts";
import {
  citationFromHash,
  citationLocations,
  citationPath,
  OpenCitationSource,
  popoutCitationLocations,
  threadPath,
} from "../lib/markdown/citations.ts";
import { MarkdownMentionScope } from "../lib/markdown/mentionScope.ts";
import { MarkdownHostPaths, MarkdownServerOrigin } from "../lib/markdown/serverOrigin.ts";
import { PreviewMedia } from "../lib/wordsMarkdown.ts";
import { LiveEnvironmentOrigin } from "../queries/LiveEnvironmentOrigin.ts";
import {
  kitItems,
  RunThreadMenuOp,
  threadActionRequiresOperate,
  threadMenuEntries,
  threadMenuRows,
  type ThreadMenuAccess,
  type ThreadMenuOp,
} from "./thread/threadMenu.ts";
import type { SidebarMenuItem } from "./sidebar/sidebarMenus.ts";
import { StartNativeFileDrag } from "./desktop/drag/nativeFileDrag.ts";
import { ThreadDetailsCard } from "./thread/ThreadDetailsCard.ts";

// Off by default (Settings → Appearance → Composer context), so it loads on first use.
const ThreadContextStrip = Component.lazy("ThreadContextStrip", () =>
  import("./thread/ThreadContextStrip.ts").then((module) => module.ThreadContextStrip),
);
import { MissingWorkspaceWarning, workspaceMoveAccess } from "./thread/threadWorkspace.ts";
import {
  ScrollRequest,
  ThreadTimeline,
  type ThreadTimelineEvents,
} from "./thread/ThreadTimeline.ts";
import { pendingMergeBackDivider } from "./thread/TimelineRow.ts";
import { ThreadNow, ThreadSyncStatus } from "./thread/ThreadNow.ts";
import {
  closedFind,
  failedFindPatch,
  FindBar,
  findAnnouncementPatch,
  findBarState,
  FindSearchArgs,
  type FindServer,
  findServerOf,
  hasUnloadedHistory,
  landedFindPatch,
  receivedFindPlan,
  findScopeOf,
  type FindScope,
  rowOfEntry,
  type FindStartAt,
  searchFindPlan,
  ServerFind,
  stepFindPlan,
  threadFindResults,
} from "./thread/threadFind.ts";
import { MinimapStripRef, minimapTurnAt, renderMinimap } from "./thread/TimelineRows.ts";
import {
  queuedRunEditBlockedReason,
  withoutRemovedScreenshots,
} from "@t3tools/client-runtime/queued-run-edit";
import {
  modelMentionLabels,
  otherQueuedEditOpen,
  QueuedMessages,
} from "./thread/queuedMessages.ts";
import { markdownMentionsOf } from "../lib/markdown/mentions.ts";
import { CodexFeedbackSubmissions, withFeedbackRows } from "./composer/codexFeedback.ts";
import {
  DirectSendsInFlight,
  PendingQueuedSends,
  pendingQueuedKey,
  type PendingQueuedSend,
} from "./composer/pendingQueuedSends.ts";
import {
  ThreadRow,
  ThreadSnapshot,
  type ContextChip,
  type ThreadMeta,
  isFileAttachment,
  isImageAttachment,
} from "../domain/thread/timeline.ts";
import { withParentLink } from "./thread/parentLink.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { RuntimeModeValue } from "../domain/composer/composerSchemas.ts";
import {
  DraftModelPick,
  draftPickOf,
  SaveDraftPick,
  writeDraftPick,
} from "./composer/draftPicks.ts";
import { LiveEnvironmentTurnedOff } from "../queries/LiveEnvironmentTurnedOff.ts";
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { projectDefaultProviderSelection } from "../lib/projectDefaultModel.ts";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import { ChildThreadInput, LiveChildThreadInputs } from "../queries/LiveChildThreadInputs.ts";
import { LiveThreadSubagents } from "../queries/LiveThreadSubagents.ts";
import { resolveWorkflowOpening } from "../domain/thread/workflowOpening.ts";
import { LiveThreadSnapshot, liveThreadSnapshotArgs } from "../queries/LiveThreadSnapshot.ts";
import { LiveWorktreeSetup } from "../queries/LiveWorktreeSetup.ts";
import { LiveVcsStatus } from "../queries/LiveVcsStatus.ts";
import { WorkspaceRevision } from "../lib/WorkspaceRevision.ts";
import { accessOf, GetGitAccess } from "./thread/gitAccess.ts";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { AppRoute } from "../routes.ts";
import { withWorktreeSetupRow, type WorktreeSetupState } from "../domain/thread/worktreeSetup.ts";
import {
  Alert,
  badgeClass,
  Button,
  ConfirmDialog,
  Empty,
  Input,
  LucideIcon,
  Menu,
  PlainButton,
  Skeleton,
  Toast,
  Toggle,
  Tooltip,
} from "../ui/index.ts";
import {
  findStepFromShortcut,
  isUseSelectionForFindShortcut,
  keybindingsOf,
  resolveShortcutCommand,
  shortcutForCommand,
  shortcutLabelForCommand,
} from "../lib/keybindings.ts";
import {
  INTERACTIVE,
  openEscapeLayer,
  isShortcutBlockedByOpenLayer,
  openFloatingLayer,
  queryOnScreen,
} from "./composer/promptEditor/typeToFocus.ts";
import { writeTerminalInput } from "./terminal/terminalInput.ts";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import {
  focusedActiveElement,
  focusedSelection,
  isElementOfAnyWindow,
} from "../lib/ownerWindow.ts";
import { wslPastedImage } from "../lib/wslImagePaste.ts";
import { AppClock, appClockMs } from "../lib/appClock.ts";

export { ThreadViewMessage };

// The terminal pulls in Ghostty's renderer; it loads the first time a drawer opens.
const TerminalDrawer = Component.lazy("TerminalDrawer", () =>
  import("./TerminalDrawer.ts").then((module) => module.TerminalDrawer),
);

// The side panel pulls in Pierre, the file tree and the previews; it loads when it first opens.
const DiffView = Component.lazy("DiffView", () =>
  import("./DiffView.ts").then((module) => module.DiffView),
);

// Until the panel's chunk lands the chat has already given up its width, so a first open
// flashed an empty column: start the load once the pointer or focus reaches the toggles.
const PreloadPanelOnIntent = Mount.make("PreloadPanelOnIntent", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const preload = () => void DiffView.preload();
      node.addEventListener("pointerenter", preload, { once: true });
      node.addEventListener("focusin", preload, { once: true });
      return preload;
    }),
    (preload) =>
      Effect.sync(() => {
        node.removeEventListener("pointerenter", preload);
        node.removeEventListener("focusin", preload);
      }),
  ).pipe(Effect.as(Component.noop)),
);

// The dev replay provider, used while neither the thread nor its fallback names one.
const FALLBACK_PROVIDER = ProviderInstanceId.make("devReplay");

/**
 * apps/web's optimistic user message for a send still waiting on its uploads: its pictures and
 * text, right-aligned as the message will be, until the server has it.
 */
function HeldMessage(h: Html.H<ThreadViewMessage>, entry: PendingQueuedSend) {
  const text = replaceComposerContextReferences(
    entry.text,
    (occurrence) => occurrence.label,
  ).trim();
  const previews = entry.previews ?? [];
  return h.div
    .key(`held:${entry.id}`)
    .attr("data-held-send", entry.id)
    .class("flex flex-col items-end gap-1 pb-6")
    .children(
      previews.length > 0 &&
        h.div
          .class(
            previews.length === 1
              ? "w-80 max-w-[80%]"
              : "grid w-80 max-w-[80%] grid-cols-2 gap-px overflow-hidden rounded-2xl",
          )
          .children(
            previews.map(({ src, video }, index) => {
              const fit =
                previews.length === 1
                  ? "max-h-80 w-full rounded-2xl object-cover"
                  : "aspect-[4/3] w-full object-cover";
              // A video's first frame stands in for its thumbnail until the upload lands.
              return video
                ? h.video
                    .key(`preview:${index}`)
                    .attr("src", `${src}#t=0.001`)
                    .attr("muted", "")
                    .attr("playsinline", "")
                    .attr("preload", "metadata")
                    .attr("aria-hidden", "true")
                    .class(fit, "bg-black")
                : h.img.key(`preview:${index}`).attr("src", src).attr("alt", "").class(fit);
            }),
          ),
      text.length > 0 &&
        h.div
          .attr("data-user-message-bubble", "")
          .class(
            "relative min-w-0 max-w-[80%] whitespace-pre-wrap wrap-break-word rounded-2xl bg-message p-3 text-sm text-message-foreground",
          )
          .children(text),
    );
}

const threadKeyOf = (props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) => scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId });

/** Closes the thread's floating device, when it floats one. */
const closingFloatingDevice = (
  props: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  model: { readonly floatingDevice: DeviceTabTarget | null },
) =>
  model.floatingDevice === null
    ? []
    : [CloseFloatingDevice.make({ threadKey: threadKeyOf(props) })];

export const ThreadViewProps = Schema.Struct({
  threadId: ThreadId,
  fallbackThread: Schema.optional(Schema.NullOr(ThreadItem)),
  projectTitle: Schema.String,
  /** apps/web's history project key: the project group the browser tabs' history is kept by. */
  historyProjectKey: Schema.optional(Schema.String),
  /** The project's icon override; without one the header shows its icon file or a monogram. */
  projectIcon: ProjectItem.fields.icon,
  /** The project's chosen icon file, relative to `cwd`. */
  projectFaviconPath: Schema.optional(Schema.NullOr(Schema.String)),
  /** The thread's environment; everything below talks to it. */
  environmentId: EnvironmentId,
  /**
   * The machine whose keymap the app's shortcuts follow (App's home environment), as apps/web's
   * primaryServerKeybindingsAtom; the thread's own when omitted. Script shortcuts stay the thread's.
   */
  homeEnvironmentId: Schema.optional(EnvironmentId),
  environmentLabel: Schema.optional(Schema.String),
  cwd: Schema.String,
  scripts: Schema.optional(Schema.Array(ProjectScriptItem)),
  modelOptions: Schema.Array(ProviderModelOption),
  diffPanelOpen: Schema.Boolean,
  /** The panel was opened before: it stays mounted, collapsed, while closed. */
  diffPanelMounted: Schema.optional(Schema.Boolean),
  terminalOpen: Schema.Boolean,
  /** The drawer was opened before: it stays mounted, hidden, while closed. */
  terminalMounted: Schema.optional(Schema.Boolean),
  theme: Schema.Literals(["dark", "light"]),
  /** App's pending ask; the view reports `HandledRequest` with its `seq` once it took it. */
  request: Schema.optional(Schema.NullOr(ThreadRequest)),
  /** False while App keeps this view bound but shows another thread. */
  onScreen: Schema.optional(Schema.Boolean),
  /** True while Settings or Usage is open over this thread. */
  overlaid: Schema.optional(Schema.Boolean),
  /** This environment's threads open in their own windows, for the right panel's side chats. */
  poppedOutThreads: Schema.optional(Schema.Array(ThreadId)),
  /** The view is the thread's pop-out window, whose panel shows no other conversation. */
  inPopout: Schema.optional(Schema.Boolean),
  /**
   * apps/web's composer context strip on a started thread, for a thread in a project. `machine`
   * names its machine when another one could run it (shouldShowEnvironmentIndicator).
   */
  contextStrip: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        machine: Schema.NullOr(
          Schema.Struct({ label: Schema.String, kind: Schema.optional(EnvironmentMachineKind) }),
        ),
        /** The machines a git project could be cloned onto, for "Add to another machine". */
        addToMachine: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              project: ProjectItem,
              source: Schema.Struct({ label: Schema.String, kind: EnvironmentMachineKind }),
              candidates: Schema.Array(
                Schema.Struct({
                  environmentId: EnvironmentId,
                  label: Schema.String,
                  machine: EnvironmentMachineKind,
                }),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});
export type ThreadViewProps = typeof ThreadViewProps.Type;

const TimelineAnchor = Schema.Struct({
  /** The message that started the turn. */
  rowId: Schema.String,
  /** Its turn was seen running, so an idle thread now means the turn ended. */
  sawRunning: Schema.Boolean,
});

export const ThreadViewModel = Schema.Struct({
  actionError: Schema.NullOr(Schema.String),
  /** A minute clock while the thread is idle, for the idle-compaction offer. */
  nowMs: Schema.NullOr(Schema.Number),
  isRenamingTitle: Schema.Boolean,
  titleDraft: Schema.String,
  editor: Schema.Literals(["cursor", "vscode", "zed"]),
  detailsCardOpen: Schema.Boolean,
  // apps/web's popover mode: the canvas is too narrow for the inline card, which then opens on demand.
  detailsPopoverOpen: Schema.Boolean,
  detailsFits: Schema.Boolean,
  detailsTall: Schema.Boolean,
  titleMenuOpen: Schema.Boolean,
  titleSubmenu: Schema.NullOr(Schema.String),
  /** The title menu's Custom… snooze dialog is open. */
  customSnoozeOpen: Schema.Boolean,
  confirmingDelete: ConfirmDialog.State(Schema.Null),
  confirmingArchive: ConfirmDialog.State(Schema.Null),
  /** apps/web's confirmAndUnpinThread, when the confirm-unpin setting is on. */
  confirmingUnpin: ConfirmDialog.State(Schema.Null),
  /** Whether this session may change threads; null until the host answers. */
  operateGranted: Schema.NullOr(Schema.Boolean),
  /** Whether this session may change the environment's settings, as remembering an approval does. */
  settingsWriteGranted: Schema.Boolean,
  /** A side chat asked from a selection is starting; another waits for it, as apps/web's. */
  sideChatStarting: Schema.Boolean,
  /** What the thread's composer and right panel publish of apps/web's getShortcutContext. */
  shortcutContext: ShortcutValues,
  /** apps/web's file dialog: the chat file link shown over the conversation. */
  fileDialog: Schema.NullOr(
    Schema.Struct({ path: Schema.String, line: Schema.Number, reveal: Schema.Number }),
  ),
  findOpen: Schema.Boolean,
  /**
   * What the find bar's live region last said: each search's or step's outcome, once. Streaming
   * leaves it, so a growing count is not read out again.
   */
  findAnnouncement: Schema.String,
  findQuery: Schema.String,
  /** Text Cmd+E picked while Find was closed, which Find opens on. */
  findSeed: Schema.NullOr(Schema.String),
  findIndex: Schema.Number,
  /** Bumped by each find search or step, so the same match can be revealed again. */
  findNavigation: Schema.Number,
  findServer: ServerFind,
  /**
   * The server find match whose turns are loading; it is revealed once they land in the snapshot.
   */
  findRevealEntryId: Schema.NullOr(Schema.String),
  /** The minimap strip under the pointer, whose turn previews beside it. */
  minimapHover: Schema.NullOr(Schema.String),
  /** The first timeline item on screen, where a new find search starts. */
  firstVisibleRowId: Schema.NullOr(Schema.String),
  /** An ask of the composer it has not reported handled: insert, load a queued message, focus. */
  composerRequest: Schema.NullOr(ComposerRequest),
  /** The last linked prompt given to the composer, for its "Replace draft" toast action. */
  linkedPrompt: Schema.NullOr(Schema.String),
  floatingPreviewTabId: Schema.NullOr(Schema.String),
  /** The thread whose browser floats, when its panel hosts it (a side chat); null for its own. */
  floatingPreviewThreadId: Schema.NullOr(ThreadId),
  /** A device the agent opened, floating over the chat in place of a browser. */
  floatingDevice: Schema.NullOr(DeviceTabTarget),
  /**
   * apps/web's userActionRevision for the proactive diff: the run seen starting and the panel
   * as it then was, so a panel the user changed during the run is left alone.
   */
  proactiveRun: Schema.NullOr(
    Schema.Struct({
      runId: RunId,
      panelOpen: Schema.Boolean,
      activeId: Schema.NullOr(Schema.String),
    }),
  ),
  /**
   * apps/web's observed userActionRevision for the subagents offer: the panel as it was when the
   * thread was first observed or a turn started, so an offer leaves a panel the user changed alone.
   */
  proactivePanelSeen: Schema.optional(
    Schema.Struct({
      panelOpen: Schema.Boolean,
      activeId: Schema.NullOr(Schema.String),
      tabIds: Schema.Array(Schema.String),
    }),
  ),
  /** apps/web hasActiveSubagents, and the pull requests or turn diff it holds back meanwhile. */
  proactiveSubagents: Schema.optional(
    Schema.Struct({
      active: Schema.Boolean,
      deferredRunId: Schema.NullOr(RunId),
      deferredPullRequests: Schema.NullOr(
        Schema.Struct({ key: Schema.String, links: Schema.Array(ThreadPullRequestLink) }),
      ),
    }),
  ),
  /** The project's own icon file for the header, from the shared favicon atoms. */
  faviconUrl: Schema.NullOr(Schema.String),
  /** The parent's title for a side chat's or subagent's "Context from" divider. */
  parentTitle: Schema.NullOr(Schema.String),
  /** A side chat fork's context thread title, for its "Context from" divider. */
  contextTitle: Schema.optional(Schema.NullOr(Schema.String)),
  /** The checkout and workspace revision git status was last read under, as apps/web keys it. */
  statusRead: Schema.NullOr(
    Schema.Struct({ cwd: Schema.String, revision: Schema.NullOr(Schema.String) }),
  ),
  /** An ask of the right panel it has not reported handled; the panel opens for it. */
  panelRequest: Schema.NullOr(PanelRequest),
  /** The last `seq` given to a composer or panel ask. */
  requestSeq: Schema.Number,
  /** Clicks on the open thread's sidebar row, each giving focus back to the thread. */
  reentries: Schema.Number,
  /** A followed commit link waiting on its workspace lookup. */
  pendingCommitLink: Schema.optional(Schema.NullOr(PendingCommitLink)),
  editingQueuedRunId: Schema.NullOr(RunId),
  /** A rewind waiting on the composer's room for its message's attachments. */
  pendingRewind: Schema.NullOr(
    Schema.Struct({
      checkpointId: CheckpointId,
      scopeId: CheckpointScopeId,
      restoreFiles: Schema.Boolean,
      text: Schema.String,
      messageId: Schema.String,
    }),
  ),
  /** The queue lists every message instead of the first few. */
  showAllQueued: Schema.Boolean,
  /** Files are dragged over the chat, which shows apps/web's "Drop files to attach". */
  fileDragActive: Schema.Boolean,
  atBottom: Schema.Boolean,
  /**
   * apps/web's follow release: "navigated" once the reader moves the timeline up, "away" once the
   * list then reports leaving the end, and following again when it reaches the end from there; a
   * stale at-end report right after the gesture can't re-arm it. "Scroll to end" shows only when
   * "away", not whenever content runs past the view.
   */
  followRelease: Schema.Literals(["following", "navigated", "away"]),
  /** A sent message held near the top while its reply comes in; see `anchorStep`. */
  anchor: Schema.NullOr(TimelineAnchor),
  /** The newest user message the snapshot had, once one arrived; a newer one starts a turn. */
  seenUserRow: Schema.NullOr(Schema.Struct({ rowId: Schema.NullOr(Schema.String) })),
  scrollRequest: ScrollRequest,
  /** Counts the composer's Home presses that ease the timeline to the conversation's start. */
  startRequest: Schema.Number,
  /**
   * The `scrollRequest` nonce the timeline has reported scrolling after. Once it has, a timeline
   * shown again opens where the reader was instead of replaying the request.
   */
  settledNonce: Schema.Number,
  /**
   * apps/web's citation request: the quote the location's hash names in this thread, while its
   * turns load ("loading"), once the timeline jumped to it ("revealed") and once it was highlighted
   * ("shown"). Each one is new.
   */
  /**
   * The composer's `/fork` while its reply is found: "loading" while a page of history toward it
   * loads, "paged" once one has. `cursor` names the last load, which must make progress.
   */
  forkRequest: Schema.NullOr(
    Schema.Struct({
      expected: Schema.String,
      rangeStart: Schema.Number,
      rangeEnd: Schema.Number,
      state: Schema.Literals(["pending", "loading", "paged"]),
      cursor: Schema.NullOr(Schema.String),
    }),
  ),
  citationReveal: Schema.NullOr(
    Schema.Struct({
      href: Schema.String,
      messageId: Schema.String,
      nonce: Schema.Number,
      state: Schema.Literals(["pending", "loading", "paged", "revealed", "shown"]),
      /** apps/web loadCitedHistory's budget: pages that opened no deferred turn fold. */
      attempts: Schema.Number,
      /** Deferred turn folds when the last page was asked for. */
      folds: Schema.Number,
    }),
  ),
  /** Whether this machine moves thread workspaces for this session, and its scratch folder. */
  workspaceAccess: Schema.NullOr(
    Schema.Struct({ canMove: Schema.Boolean, scratchRoot: Schema.NullOr(Schema.String) }),
  ),
  /** The last check of a missing workspace folder, by `workspaceCheckKey`. */
  workspaceCheck: Schema.NullOr(
    Schema.Struct({ key: Schema.String, state: Schema.Literals(["present", "missing", "failed"]) }),
  ),
  /** Bumped by Check again. */
  workspaceCheckNonce: Schema.Number,
  /** The terminal the drawer shows when it opens: the worktree setup script's, once asked for. */
  revealTerminalId: Schema.NullOr(Schema.String),
  /** The runtime error banner the user dismissed, by `runtimeErrorKey`. */
  dismissedRuntimeError: Schema.NullOr(Schema.String),
  /**
   * The branch-change notice already showed for this mismatch key, so it stays after the draft
   * empties (apps/web's revealedBranchMismatchKey).
   */
  revealedBranchMismatch: Schema.NullOr(Schema.String),
  /** apps/web's branch restore confirmation, asked when the checkout has uncommitted changes. */
  confirmingBranchRestore: ConfirmDialog.State(Schema.String),
  /**
   * apps/web's draft model pick: shown and sent in place of the thread's model until the thread
   * takes it. A pick of another provider instance waits for the next message.
   */
  heldModel: Schema.NullOr(DraftModelPick),
  /** The composer's `/clear` armed a fresh session, which nothing is handed off to. */
  freshSessionArmed: Schema.Boolean,
});
export type ThreadViewModel = typeof ThreadViewModel.Type;

export const ThreadViewEvents = UiSchema.TaggedEnum({
  /**
   * `ask` is what the closed panel opens for, which a thread pop-out hands to the main window;
   * `proactive` marks a panel the thread offers on its own rather than one the user opened.
   */
  RequestedToggleDiffPanel: {
    ask: Schema.optional(PanelAsk),
    proactive: Schema.optional(Schema.Boolean),
  },
  RequestedToggleTerminal: {},
  /** `terminalId`: the terminal the drawer opens on. */
  RequestedOpenTerminal: { terminalId: Schema.optional(Schema.String) },
  RequestedNewThreadInProject: {},
  /** The composer strip cloned the project onto another machine; a new thread opens there. */
  RequestedNewThreadInClone: { project: ScopedProjectRef },
  /** The header menu's "New thread on <branch>": a new thread in this project on that branch. */
  RequestedNewThreadOnBranch: { branch: Schema.String },
  RequestedDeleteThread: {},
  /** The header menu's Settle: App settles and, while it is open, moves to the next thread. */
  RequestedSettleThread: {},
  RequestedOpenProjectSettings: {},
  /** A settings page, scrolled to `targetId` when given: Custom snooze's "Edit snooze options". */
  RequestedOpenSettingsSection: {
    section: Schema.String,
    targetId: Schema.optional(Schema.String),
  },
  RequestedOpenThread: { threadId: ThreadId },
  /** apps/web's send-and-next: the composer sent, and the sidebar's next thread opens. */
  RequestedNextThread: {},
  /** The title menu snoozed this thread; the sidebar's next thread opens, as apps/web. */
  SnoozedThread: {},
  /** A response fork finished; it opens only while this thread is still the one on screen. */
  CreatedFork: { threadId: ThreadId },
  /** The view took App's `request`. */
  HandledRequest: { seq: Schema.Number },
  /** The right panel's pull request actions, routed as the pull request page's. */
  RequestedLaunchThread: {
    project: ScopedProjectRef,
    prompt: Schema.String,
    draft: Schema.optional(AskDraft),
  },
  RequestedOpenThreadRef: { thread: ScopedThreadRef },
  /** A side chat's thread is in its own window: bring it back here, or raise that window. */
  RequestedPoppedOutThread: { threadId: ThreadId, action: PoppedOutThreadAction },
  /** "Continue on another machine…" and a failed move's "Try again": App's handoff dialog. */
  RequestedThreadHandoff: {},
  /** apps/web ChatHeader: the parent thread's menu, at the right-click, from the sidebar's. */
  RequestedThreadMenu: { threadId: ThreadId, x: Schema.Number, y: Schema.Number },
  /** "Move to project…" and the missing-workspace recovery, for this thread. */
  RequestedMoveThreadWorkspace: {
    mode: Schema.Literals(["project", "scratch", "directory", "project-directory"]),
  },
  RequestedCheckoutThread: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
});
export type ThreadViewEvents = typeof ThreadViewEvents.Type;

export class SendMessage extends Command.Service<SendMessage>()("t3/SendMessage", {
  args: {
    threadId: ThreadId,
    text: Schema.String,
    provider: ProviderInstanceId,
    model: Schema.String,
    attachments: Schema.optional(Schema.Array(UploadedAttachment)),
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return (args) =>
        server.sendMessage(args).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

export class StopThread extends Command.Service<StopThread>()("t3/StopThread", {
  args: { threadId: ThreadId },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId }) =>
        server.stopThread(threadId).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

export class RenameThread extends Command.Service<RenameThread>()("t3/RenameThread", {
  args: { threadId: ThreadId, title: Schema.String },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return (args) =>
        server.renameThread(args).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedRename({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

export class SetThreadModel extends Command.Service<SetThreadModel>()("t3/SetThreadModel", {
  args: { threadId: ThreadId, provider: ProviderInstanceId, model: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return (args) =>
        server.setModelSelection(args).pipe(
          Effect.match({
            onSuccess: () =>
              ThreadViewMessage.AppliedComposerModel({
                provider: args.provider,
                model: args.model,
              }),
            onFailure: (error) =>
              ThreadViewMessage.FailedComposerModel({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

export class SetThreadRuntimeMode extends Command.Service<SetThreadRuntimeMode>()(
  "t3/SetThreadRuntimeMode",
  {
    args: {
      threadId: ThreadId,
      runtimeMode: Schema.Literals(["full-access", "auto", "approval-required"]),
    },
    success: Schema.Union([ThreadViewMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return (args) =>
        server.setRuntimeMode(args).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

export class RespondApproval extends Command.Service<RespondApproval>()("t3/RespondApproval", {
  args: {
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return (args) =>
        server.respondApproval(args).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

export class RespondUserInput extends Command.Service<RespondUserInput>()("t3/RespondUserInput", {
  args: {
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    answers: QuestionAnswers,
    attachmentsByQuestionId: QuestionAttachments,
    modelSelection: Schema.optionalKey(ModelSelection),
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return (args) =>
        server.respondUserInput(args).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

export class DismissUserInput extends Command.Service<DismissUserInput>()("t3/DismissUserInput", {
  args: {
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return (args) =>
        server.dismissUserInput(args).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

/** Asks the server to read the checkout's git status again; every reader of it gets the answer. */
export class RefreshCheckoutStatus extends Command.Service<RefreshCheckoutStatus>()(
  "t3/thread/RefreshCheckoutStatus",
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

class RunProjectScript extends Command.Service<RunProjectScript>()("t3/RunProjectScript", {
  args: { threadId: ThreadId, command: Schema.String },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId, command }) =>
        // A saved script longer than one write goes in pieces.
        writeTerminalInput(`${command}\r`, (data, framing) =>
          server.terminalWrite({ threadId, terminalId: "default", data, framing }),
        ).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

/**
 * apps/web onOpenRelatedThread's shell read: where a thread link of this environment opens. A
 * newer click replaces one still waiting for its thread's shell, and one that finds the page
 * changed meanwhile opens nothing.
 */
export class ResolveRelatedThread extends Command.Service<ResolveRelatedThread>()(
  "t3/thread/ResolveRelatedThread",
  {
    args: { threadId: ThreadId, shellOmitsChildren: Schema.Boolean },
    success: Schema.Union([ThreadViewMessage, Component.Noop]),
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const router = yield* Router.Router;
      return (args) =>
        Effect.gen(function* () {
          const startedOn = router.location();
          const open = yield* api.relatedThreadOpen(args);
          const now = router.location();
          return now.url !== startedOn.url || now.hash !== startedOn.hash
            ? Component.noop
            : ThreadViewMessage.ResolvedRelatedThread({ threadId: args.threadId, open });
        });
    }),
  );
}

/**
 * apps/web openFileInPreview: the file's asset URL, inside the workspace or out, opened as a
 * preview tab that the right panel then shows.
 */
class OpenFileInPreview extends Command.Service<OpenFileInPreview>()(
  "t3/thread/OpenFileInPreview",
  {
    args: { threadId: ThreadId, path: Schema.String, workspaceRoot: Schema.String },
    success: ThreadViewMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const preview = yield* PreviewApi.PreviewApi;
      return ({ threadId, path, workspaceRoot }) =>
        api
          .absoluteAssetUrl({
            _tag:
              mediaFileReference(path, workspaceRoot).relativePath === undefined
                ? "media-file"
                : "workspace-file",
            threadId,
            path,
          })
          .pipe(
            Effect.flatMap((url) => preview.open({ threadId, url })),
            Effect.match({
              onSuccess: (snapshot) =>
                ThreadViewMessage.RequestedShowPreview({ tabId: snapshot.tabId }),
              onFailure: (error) =>
                ThreadViewMessage.FailedAction({
                  message:
                    error._tag === "PreviewRequestError"
                      ? PreviewApi.previewErrorText(error)
                      : error.message,
                }),
            }),
          );
    }),
  );
}

/**
 * apps/web's paste-to-focus under WSLg: the screenshot an empty paste stood for goes to the
 * composer as a pasted file would. The desktop app answers null for any other empty paste.
 */
class TakeWslImagePaste extends Command.Service<TakeWslImagePaste>()(
  "t3/thread/TakeWslImagePaste",
  { args: {}, success: Schema.Union([ThreadViewMessage, Component.Noop]) },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => {
      const read = window.desktopBridge?.takeWslImagePaste;
      return read === undefined
        ? Effect.succeed(Component.noop)
        : Effect.promise(() => read().catch(() => null)).pipe(
            Effect.map((png) =>
              png === null
                ? Component.noop
                : ThreadViewMessage.DroppedFiles({ files: [wslPastedImage(png)] }),
            ),
          );
    }),
  );
}

class OpenPath extends Command.Service<OpenPath>()("t3/thread/OpenPath", {
  args: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    editor: Schema.Literals(["cursor", "vscode", "zed", "file-manager"]),
    projectRoot: Schema.String,
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return ({ path, line, editor, projectRoot }) =>
        files
          .openInEditor({
            path,
            editor,
            ...(line !== null ? { line } : {}),
            ...(projectRoot ? { projectRoot } : {}),
            ...(editor === "file-manager" ? { reveal: true } : {}),
          })
          .pipe(
            Effect.match({
              onSuccess: () => Component.noop,
              onFailure: (error) => ThreadViewMessage.FailedAction({ message: error.message }),
            }),
          );
    }),
  );
}

class ForkFromRun extends Command.Service<ForkFromRun>()("t3/ForkFromRun", {
  args: {
    sourceThreadId: ThreadId,
    runId: RunId,
    title: Schema.optional(Schema.String),
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (args) =>
        api.forkFromRun(args).pipe(
          Effect.match({
            onSuccess: (threadId) => ThreadViewMessage.SucceededForkFromRun({ threadId }),
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

/**
 * apps/web useSideChat's openDraft: forks a side chat, leaves `draft` unsent in its composer with
 * this composer's model, and opens it. This thread's own draft stays as it is.
 */
export class StartSideChatDraft extends Command.Service<StartSideChatDraft>()(
  "t3/StartSideChatDraft",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      runtimeMode: Schema.NullOr(RuntimeModeValue),
      draft: Schema.String,
      model: Schema.NullOr(DraftModelPick),
    },
    success: ThreadViewMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ environmentId, threadId, runtimeMode, draft, model }) =>
        api.forkSideChat(threadId, runtimeMode).pipe(
          Effect.tap((sideChatId) => {
            const key = threadKey({ environmentId, threadId: sideChatId });
            return api.saveDraft(key, { text: draft, attachments: [] }).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (model !== null) writeDraftPick(key, { model });
                }),
              ),
            );
          }),
          Effect.match({
            onSuccess: (sideChatId) => ThreadViewMessage.StartedSideChat({ threadId: sideChatId }),
            onFailure: (error) =>
              ThreadViewMessage.FailedStartSideChat({
                message: ComposerApi.composerErrorText(error),
              }),
          }),
        );
    }),
  );
}

class RetryWorkspacePreparation extends Command.Service<RetryWorkspacePreparation>()(
  "t3/RetryWorkspacePreparation",
  {
    args: { threadId: ThreadId, runId: RunId },
    success: Schema.Union([ThreadViewMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (args) =>
        api.retryWorkspacePreparation(args).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

/** The rewound message's attachments, which must fit in the composer before the rewind runs. */
class CountRewindAttachments extends Command.Service<CountRewindAttachments>()(
  "t3/CountRewindAttachments",
  { args: { threadId: ThreadId, messageId: Schema.String }, success: ThreadViewMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, messageId }) =>
        api.userMessage({ threadId, messageId }).pipe(
          Effect.map((source) =>
            ThreadViewMessage.CountedRewindAttachments({
              count: source?.attachments.length ?? 0,
            }),
          ),
          Effect.orElseSucceed(() => ThreadViewMessage.CountedRewindAttachments({ count: 0 })),
        );
    }),
  );
}

const isChatFileOrImage = (
  attachment: ChatAttachment,
): attachment is Extract<ChatAttachment, { readonly type: "image" | "file" }> =>
  attachment.type === "image" || attachment.type === "file";

/** apps/web's prepareRevertedMessageAttachments: a sent attachment read back as a file. */
const restoreAttachment = Effect.fn("ThreadView.restoreAttachment")(function* (
  api: ThreadApi.ThreadApi["Service"],
  client: HttpClient.HttpClient,
  attachment: ChatAttachment,
  context: ThreadApi.UserMessageSource["context"],
) {
  if (!isChatFileOrImage(attachment)) {
    return yield* Effect.fail(
      asText(msg("This message has an attachment that cannot be restored.")),
    );
  }
  const unreadable = asText(msg`Could not restore attachment: ${{ name: attachment.name }}`);
  const url = yield* api
    .assetUrl({
      _tag: "attachment",
      attachmentId: attachment.id,
      fileName: attachment.name,
      mimeType: attachment.mimeType,
    })
    .pipe(Effect.mapError(() => asText(msg("The environment is not connected."))));
  const bytes = yield* client.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail(unreadable) }),
  );
  // The sent text names the attachment by its records' context ids; the copy takes them over.
  const replaces = [
    ...new Set([
      attachmentContextId(attachment),
      ...(context?.records ?? []).flatMap((record) =>
        (record.kind === "image" || record.kind === "file") &&
        "attachmentId" in record &&
        record.attachmentId === attachment.id
          ? [record.contextId as string]
          : [],
      ),
    ]),
  ];
  // apps/web's rewind: a screenshot goes back hidden, with the annotation it belongs to.
  const annotation = (context?.records ?? []).find(
    (record) =>
      record.kind === "preview-annotation" &&
      "screenshotContextId" in record &&
      typeof record.screenshotContextId === "string" &&
      replaces.includes(record.screenshotContextId),
  );
  return {
    file: new File([bytes], attachment.name, { type: attachment.mimeType }),
    replaces,
    ...(annotation === undefined ? {} : { annotation: annotation.contextId }),
  };
});

const isCitedContextRecord = Schema.is(CitedContextRecord);
const isResponseRecord = Schema.is(ResponseContextRecord);

/** Records a queued edit loads into the draft, which then decides whether they stay. */
const isDraftOwnedRecord = (record: ComposerContextRecord) =>
  record.kind === "thread" ||
  record.kind === "response" ||
  ((record.kind === "terminal" ||
    record.kind === "review-comment" ||
    record.kind === "preview-annotation") &&
    isCitedContextRecord(record));

/**
 * apps/web's hydrateQueuedEditContext: the records the text cites become the draft's chips, and
 * its reply shows above the composer instead of in the text.
 */
const queuedEditContext = (
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
  environmentId: EnvironmentId,
) => {
  const cited = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  const referenced = records.filter((record) => cited.has(record.contextId));
  const replyTo = referenced.find(isResponseRecord);
  return {
    text:
      replyTo === undefined
        ? text
        : removeInlineContextReference(text, replyTo.contextId).prompt.trimStart(),
    annotations: referenced.filter(
      (record): record is CitedContextRecord =>
        record.kind !== "response" && isDraftOwnedRecord(record) && isCitedContextRecord(record),
    ),
    threadMentions: referenced.flatMap((record) =>
      record.kind === "thread" && "threadId" in record
        ? [
            {
              threadId: record.threadId,
              title: record.title,
              ...(record.environmentId === environmentId
                ? {}
                : { environmentId: record.environmentId }),
            },
          ]
        : [],
    ),
    ...(replyTo === undefined ? {} : { replyTo }),
  };
};

/**
 * apps/web's rewindToMessage: the message's attachments are read back first, so a failure leaves
 * the thread as it was; then the thread rewinds and the draft takes the text and the files.
 */
class RewindThread extends Command.Service<RewindThread>()("t3/RewindThread", {
  args: {
    threadId: ThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
    restoreFiles: Schema.Boolean,
    restoredText: Schema.String,
    /** The message rewound to, whose context goes back in the draft. */
    messageId: Schema.String,
    /** Whether its attachments go back too, once the draft has room for them. */
    restoreAttachments: Schema.Boolean,
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      // The asset URL is the environment's, which is not this page's server for a remote one.
      const client = (yield* T3Rpc.T3Rpc).signedHttp;
      return ({ restoredText, messageId, restoreAttachments, ...args }) =>
        Effect.gen(function* () {
          const source = yield* api
            .userMessage({ threadId: args.threadId, messageId })
            .pipe(Effect.orElseSucceed(() => null));
          const attachments = restoreAttachments ? (source?.attachments ?? []) : [];
          const restore = yield* Effect.forEach(attachments, (attachment) =>
            restoreAttachment(api, client, attachment, source?.context),
          );
          const context = (source?.context?.records ?? []).filter(
            (record): record is CitedContextRecord =>
              (record.kind === "terminal" ||
                record.kind === "review-comment" ||
                record.kind === "preview-annotation") &&
              isCitedContextRecord(record),
          );
          // apps/web: the reply the text still points at shows above the composer, not as a chip.
          const replyTo =
            (source?.context?.records ?? []).find(
              (record): record is ResponseContextRecord =>
                isResponseRecord(record) &&
                (source?.text ?? restoredText).includes(record.contextId),
            ) ?? null;
          const text =
            replyTo === null
              ? restoredText
              : removeInlineContextReference(restoredText, replyTo.contextId).prompt.trimStart();
          return yield* api.rewind(args).pipe(
            Effect.match({
              onSuccess: () =>
                ThreadViewMessage.SucceededRewind({ text, restore, context, replyTo }),
              onFailure: (error) =>
                ThreadViewMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) }),
            }),
          );
        }).pipe(
          Effect.catch((message) => Effect.succeed(ThreadViewMessage.FailedAction({ message }))),
        );
    }),
  );
}

/** apps/web's beginEdit: a queued message loads with its own attachments, already uploaded. */
class LoadQueuedEdit extends Command.Service<LoadQueuedEdit>()("t3/LoadQueuedEdit", {
  args: { threadId: ThreadId, runId: RunId, text: Schema.String, environmentId: EnvironmentId },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, runId, text, environmentId }) =>
        Effect.gen(function* () {
          const source = yield* api
            .userMessage({ threadId, runId })
            .pipe(Effect.orElseSucceed(() => null));
          const own = source?.attachments ?? [];
          // An attachment this client cannot hold would be lost by a save, so the edit stays text.
          if (source === null || !own.every(isChatFileOrImage)) {
            return ThreadViewMessage.LoadedQueuedEdit({
              runId,
              text,
              attachments: null,
              previews: {},
            });
          }
          const attachments = own.filter(isChatFileOrImage).map((attachment) => ({
            type: attachment.type,
            id: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          }));
          const previews = yield* Effect.forEach(
            attachments.filter((attachment) => attachment.type === "image"),
            (attachment) =>
              api
                .assetUrl({
                  _tag: "attachment",
                  attachmentId: attachment.id,
                  fileName: attachment.name,
                  mimeType: attachment.mimeType,
                })
                .pipe(
                  Effect.map((url) => [[attachment.id, url] as const]),
                  Effect.orElseSucceed(() => []),
                ),
            { concurrency: 4 },
          );
          const hydrated = queuedEditContext(text, source.context?.records ?? [], environmentId);
          return ThreadViewMessage.LoadedQueuedEdit({
            runId,
            attachments,
            previews: Object.fromEntries(previews.flat()),
            ...hydrated,
          });
        });
    }),
  );
}

/** apps/web's useComposerResume: continues the interrupted run, then releases a held queue. */
export class ResumeThread extends Command.Service<ResumeThread>()("t3/ResumeThread", {
  args: {
    threadId: ThreadId,
    runId: Schema.NullOr(RunId),
    queueHeld: Schema.Boolean,
    runtimeMode: RuntimeModeValue,
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (input) =>
        api.resumeThread(input).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

class UpdateQueuedRun extends Command.Service<UpdateQueuedRun>()("t3/UpdateQueuedRun", {
  args: {
    threadId: ThreadId,
    /** Null for "resume", which acts on the whole queue. */
    runId: Schema.NullOr(RunId),
    action: Schema.Literals(["cancel", "start", "edit", "resume", "reorder"]),
    text: Schema.String,
    /** For "start": the active turn to steer it into, else it starts its own turn. */
    targetRunId: Schema.optional(RunId),
    /** For "start" into a turn: its running attempt, which a refused skill may stop. */
    targetAttemptId: Schema.optional(RunAttemptId),
    /** For "start": the user agreed to stop `targetAttemptId` so the queued skill starts. */
    restart: Schema.optional(Schema.Boolean),
    /** For "reorder": the run it moves before, or null for the end. */
    beforeRunId: Schema.optional(Schema.NullOr(RunId)),
    /** For "edit": the message's kept and added attachments and its context, saved together. */
    edit: Schema.optional(
      Schema.Struct({
        environmentId: EnvironmentId,
        existing: Schema.Array(UploadedAttachment),
        attachments: Schema.Array(UploadedAttachment),
        threadMentions: Schema.Array(ThreadMention),
        annotations: Schema.Array(CitedContextRecord),
        replyTo: Schema.optional(ResponseContextRecord),
      }),
    ),
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({
        threadId,
        runId,
        action,
        text,
        targetRunId,
        targetAttemptId,
        restart,
        beforeRunId,
        edit,
      }) =>
        (runId === null || action === "resume"
          ? api.resumeQueue(threadId)
          : action === "cancel"
            ? api.cancelQueuedRun({ threadId, runId })
            : action === "reorder"
              ? api.reorderQueuedRun({ threadId, runId, beforeRunId: beforeRunId ?? null })
              : action === "start"
                ? api.startQueuedRun({
                    threadId,
                    runId,
                    targetRunId,
                    ...(restart === true ? { restartForSkillAttemptId: targetAttemptId } : {}),
                  })
                : edit === undefined
                  ? api.editQueuedRun({ threadId, runId, text })
                  : saveQueuedEdit(api, { threadId, runId, text, ...edit })
        ).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) => {
              // apps/web's useSendQueuedRun: a skill the provider can't steer in offers to stop
              // the turn's attempt instead.
              const skill =
                action === "start" &&
                restart !== true &&
                runId !== null &&
                targetRunId !== undefined &&
                targetAttemptId !== undefined
                  ? queuedSkillRestart(
                      error._tag === "ThreadApiRequestError" ? error.cause : error,
                      { id: targetRunId, activeAttemptId: targetAttemptId },
                      messagesFor(currentLocale()),
                    )
                  : null;
              return skill !== null &&
                runId !== null &&
                targetRunId !== undefined &&
                targetAttemptId !== undefined
                ? ThreadViewMessage.RefusedQueuedSkill({
                    runId,
                    targetRunId,
                    attemptId: targetAttemptId,
                    title: skill.title,
                    description: skill.message,
                  })
                : ThreadViewMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) });
            },
          }),
        );
    }),
  );
}

/**
 * apps/web's submitQueuedRunEdit: the edit replaces the message's attachments with the kept and the
 * new ones, keeps the records the draft does not own unless their attachment went, and adds the
 * draft's own.
 */
const saveQueuedEdit = Effect.fn("ThreadView.saveQueuedEdit")(function* (
  api: ThreadApi.ThreadApi["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly text: string;
    readonly environmentId: EnvironmentId;
    readonly existing: ReadonlyArray<UploadedAttachment>;
    readonly attachments: ReadonlyArray<UploadedAttachment>;
    readonly threadMentions: ReadonlyArray<ThreadMention>;
    readonly annotations: ReadonlyArray<CitedContextRecord>;
    readonly replyTo?: ResponseContextRecord | undefined;
  },
) {
  const source = yield* api.userMessage({ threadId: input.threadId, runId: input.runId });
  if (source === null) {
    return yield* api.editQueuedRun({
      threadId: input.threadId,
      runId: input.runId,
      text: input.text,
    });
  }
  const keptIds = new Set<string>(input.existing.map((attachment) => attachment.id));
  const referenced = new Set<string>(
    collectComposerContextReferences(input.text).map((reference) => reference.contextId),
  );
  // The draft loaded the records its chips stand for, so a chip removed while editing is dropped.
  // apps/web's isOwnedByEditDraft: a response is the draft's only as the reply its text cited.
  const sourceCited = new Set<string>(
    collectComposerContextReferences(source.text).map((reference) => reference.contextId),
  );
  const kept = (source.context?.records ?? []).filter((record) =>
    isDraftOwnedRecord(record) && (record.kind !== "response" || sourceCited.has(record.contextId))
      ? false
      : record.kind === "environment"
        ? referenced.has(record.contextId)
        : !("attachmentId" in record) || keptIds.has(record.attachmentId),
  );
  const added =
    messageContext(
      input.text,
      input.environmentId,
      input.threadMentions,
      input.attachments,
      input.annotations,
      input.replyTo,
    ).context?.records ?? [];
  const attachments: ReadonlyArray<ChatAttachment> = [
    ...source.attachments.filter((attachment) => keptIds.has(attachment.id)),
    ...input.attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({
      type,
      id,
      name,
      mimeType,
      sizeBytes,
    })),
  ];
  return yield* api.editQueuedRun({
    threadId: input.threadId,
    runId: input.runId,
    text: restoreAttachmentOnlyBootstrapPrompt(input.text, attachments.length > 0),
    edit: {
      messageId: source.messageId,
      attachments,
      context: {
        version: 1,
        records: withoutRemovedScreenshots([
          ...new Map(
            [...kept, ...added].map((record) => [record.contextId, record] as const),
          ).values(),
        ]),
      },
    },
  });
});

/** apps/web GuestPendingMessages and GuestShareIndicator: answer a guest's message, or end the link. */
class GuestShareAction extends Command.Service<GuestShareAction>()("t3/GuestShareAction", {
  args: {
    threadId: ThreadId,
    /** Null for "close", which ends the whole link. */
    guestMessageId: Schema.NullOr(GuestMessageId),
    decision: Schema.Literals(["send", "dismiss", "close"]),
    /** The link "close" ends. */
    shareId: Schema.NullOr(GuestShareId),
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, guestMessageId, decision, shareId }) => {
        if (decision === "close" || guestMessageId === null) {
          return shareId === null
            ? Effect.succeed(Component.noop)
            : api.closeGuestShare(threadId, shareId).pipe(
                Effect.match({
                  onSuccess: () => Component.noop,
                  onFailure: () => ThreadViewMessage.FailedStopGuestShare(),
                }),
              );
        }
        return api.resolveGuestMessage({ threadId, guestMessageId, decision }).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
      };
    }),
  );
}

export class SearchThreadFind extends Command.Service<SearchThreadFind>()(
  "t3/thread/SearchThreadFind",
  {
    args: FindSearchArgs,
    success: ThreadViewMessage,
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
          Stream.map((result) => ThreadViewMessage.ReceivedFindResult(result)),
          Stream.orElseSucceed(() => ThreadViewMessage.FailedFindSearch({ query: args.query })),
        );
    }),
  );
}

/** The failure's own words, as apps/web's toasts describe a refused command. */
const causeText = (error: { readonly cause?: unknown; readonly message: string }) =>
  error.cause instanceof Error ? error.cause.message : error.message;

/**
 * apps/web handleSwitchCheckoutToThread: checks out the thread's branch in the project folder,
 * points the thread at the branch the checkout landed on, then reads git status again.
 */
export class RestoreThreadBranch extends Command.Service<RestoreThreadBranch>()(
  "t3/thread/RestoreThreadBranch",
  {
    args: { threadId: ThreadId, cwd: Schema.String, branch: Schema.String },
    success: ThreadViewMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, cwd, branch }) =>
        api.switchRef({ cwd, refName: branch }).pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.succeed(
                ThreadViewMessage.FailedRestoreBranch({
                  stage: "checkout",
                  description: causeText(error),
                }),
              ),
            onSuccess: (landed) => {
              const next = landed ?? branch;
              const update =
                next === branch
                  ? Effect.succeed(ThreadViewMessage.SucceededRestoreBranch())
                  : api
                      .moveThreadCheckout({
                        threadId,
                        branch: next,
                        worktreePath: null,
                      })
                      .pipe(
                        Effect.match({
                          onSuccess: () => ThreadViewMessage.SucceededRestoreBranch(),
                          onFailure: (error) =>
                            ThreadViewMessage.FailedRestoreBranch({
                              stage: "update",
                              description: causeText(error),
                            }),
                        }),
                      );
              return update.pipe(Effect.tap(() => api.refreshVcsStatus(cwd)));
            },
          }),
        );
    }),
  );
}

/** A failed move's Dismiss clears it on the environment, closing its notice on every client. */
export class ClearFailedHandoff extends Command.Service<ClearFailedHandoff>()(
  "t3/thread/ClearFailedHandoff",
  { args: { threadId: ThreadId, handoffId: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      // apps/web: hidden here at once, so a refusal (an older client's server) says nothing.
      return ({ threadId, handoffId }) =>
        api.cancelThreadHandoff(threadId, undefined, handoffId).pipe(Effect.ignore);
    }),
  );
}

/** apps/web useThreadHandoffBannerItem's Keep it here and Make it a normal thread. */
/** apps/web subscribeMovedComposerDrafts: the unsent message goes where the thread continues. */
export class MoveDepartedDraft extends Command.Service<MoveDepartedDraft>()(
  "t3/MoveDepartedDraft",
  {
    args: { from: Schema.String, to: Schema.String },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ from, to }) => api.moveDraft(from, to).pipe(Effect.as(Component.noop));
    }),
  );
}

export class RunHandoffAction extends Command.Service<RunHandoffAction>()(
  "t3/thread/RunHandoffAction",
  {
    args: { threadId: ThreadId, action: Schema.Literals(["cancel", "adopt"]) },
    success: Schema.Union([ThreadViewMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, action }) =>
        (action === "cancel"
          ? api.cancelThreadHandoff(threadId)
          : api.adoptThreadHandoff(threadId)
        ).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedHandoffAction({ action, description: causeText(error) }),
          }),
        );
    }),
  );
}

/** apps/web dismissBranchMismatchForSession: branch-change notices closed this session. */
export const DismissedBranchMismatches = UiAtom.share(
  Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive),
  { name: "DismissedBranchMismatches", schema: Schema.Array(Schema.String) },
);

/** apps/web dismissedThreadHandoffsAtom: failed moves whose notice the user closed. */
export const DismissedThreadHandoffs = UiAtom.share(
  Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive),
  { name: "DismissedThreadHandoffs", schema: Schema.Array(Schema.String) },
);

export class LoadEarlier extends Command.Service<LoadEarlier>()("t3/thread/LoadEarlier", {
  args: {
    threadId: ThreadId,
    /** Loads the turns around this message or item instead of the next page. */
    throughEntryId: Schema.optional(Schema.String),
    /** Loads the turns a jump skipped before this row instead. */
    gapSeamItemId: Schema.optional(Schema.String),
    /** The `throughEntryId` target's run, whose deferred turn opens. */
    runId: Schema.optional(Schema.NullOr(RunId)),
    /** Loads every turn back to the thread's start, which the composer's Home key goes to. */
    throughStart: Schema.optional(Schema.Boolean),
  },
  success: Schema.Union([ThreadViewMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, throughEntryId, gapSeamItemId, runId, throughStart }) =>
        api
          .loadEarlier(threadId, {
            ...(throughEntryId === undefined ? {} : { throughEntryId }),
            ...(gapSeamItemId === undefined ? {} : { gapSeamItemId }),
            ...(runId == null ? {} : { runId }),
            ...(throughStart === true ? { throughStart } : {}),
          })
          .pipe(
            Effect.match({
              onSuccess: () =>
                throughStart === true ? ThreadViewMessage.LoadedThroughStart() : Component.noop,
              onFailure: (error) => ThreadViewMessage.FailedAction({ message: error.message }),
            }),
          );
    }),
  );
}

const MAX_CITATION_PAGES = 20;

/** A page of history toward `/fork`'s reply: the turns a jump skipped, else the next older page. */
export class LoadForkPage extends Command.Service<LoadForkPage>()("t3/thread/LoadForkPage", {
  args: { threadId: ThreadId, gapSeamItemId: Schema.optional(Schema.String) },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, gapSeamItemId }) =>
        api.loadEarlier(threadId, gapSeamItemId === undefined ? {} : { gapSeamItemId }).pipe(
          Effect.match({
            onSuccess: () => ThreadViewMessage.LoadedForkPage({ failed: false }),
            onFailure: () => ThreadViewMessage.LoadedForkPage({ failed: true }),
          }),
        );
    }),
  );
}

/** Loads history toward a cited response, then says so, for apps/web's loadCitedHistory loop. */
export class LoadCitedPage extends Command.Service<LoadCitedPage>()("t3/thread/LoadCitedPage", {
  args: { threadId: ThreadId, messageId: Schema.String, nonce: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, messageId, nonce }) =>
        api.loadEarlier(threadId, { throughEntryId: messageId }).pipe(
          Effect.match({
            onSuccess: () => ThreadViewMessage.LoadedCitedPage({ nonce, failed: false }),
            onFailure: () => ThreadViewMessage.LoadedCitedPage({ nonce, failed: true }),
          }),
        );
    }),
  );
}

class LoadFoldWork extends Command.Service<LoadFoldWork>()("t3/thread/LoadFoldWork", {
  args: { threadId: ThreadId, anchorIds: Schema.Array(TurnItemId) },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      // A failure marks the fold in the snapshot, where its row offers a retry.
      return ({ threadId, anchorIds }) =>
        api.loadWork({ threadId, anchorIds }).pipe(Effect.as(Component.noop));
    }),
  );
}

/** Reopens the thread's stream after it failed. */
export class RetryThreadStream extends Command.Service<RetryThreadStream>()(
  "t3/thread/RetryThreadStream",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      finding: Schema.optional(Schema.Boolean),
      revealedMessageId: Schema.optional(Schema.String),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) => LiveThreadSnapshot.invalidate(args).pipe(Effect.as(Component.noop))),
  );
}

/**
 * What zen's rows follow besides the setting: an open find and a cited message. Other settings
 * project the same rows for both, so their stream stays put.
 */
const snapshotView = (
  model: {
    readonly findOpen: boolean;
    readonly citationReveal: { readonly messageId: string } | null;
  },
  settings: AsyncResult.AsyncResult<ClientSettings, unknown>,
) =>
  Option.getOrUndefined(AsyncResult.value(settings))?.toolCallVisibility === "zen"
    ? { finding: model.findOpen, revealedMessageId: model.citationReveal?.messageId }
    : {};

/** The thread's snapshot: the latest, or the last one before its stream failed. */
const snapshotOf = (
  result: AsyncResult.AsyncResult<ThreadSnapshot, T3Server.T3ServerRequestError>,
): ThreadSnapshot | null => Option.getOrNull(AsyncResult.value(result));

/** Where a send goes: the thread's provider and model, before the snapshot arrives the fallback. */
const sendTarget = (snapshot: ThreadSnapshot | null) => ({
  provider: snapshot?.detail.provider ?? FALLBACK_PROVIDER,
  model: snapshot?.detail.model ?? "showcase",
});

/**
 * apps/web's threadHasStarted: the thread has run, holds items, or has a live session. Before its
 * snapshot arrives the shell row says, and with neither it counts as not started, as apps/web's does.
 */
const threadStarted = (snapshot: ThreadSnapshot | null, fallback: ThreadItem | null | undefined) =>
  snapshot !== null
    ? snapshot.rows.length > 0 || snapshot.meta.runtimeStatus !== null
    : fallback != null &&
      (fallback.latestRunRequestedAt != null || fallback.latestMessagePreview !== null);

/**
 * The held pick the composer shows and sends: the user's own, or a seeded one only while the
 * thread has not started (apps/web's draftModelSelectionApplies).
 */
const appliedHeldModel = (
  held: DraftModelPick | null,
  snapshot: ThreadSnapshot | null,
  fallback: ThreadItem | null | undefined,
) => (held?.seeded === true && threadStarted(snapshot, fallback) ? null : held);

/**
 * apps/web's resolveUnstartedThreadModelSelection: an unstarted thread's model is only a seed, such
 * as the Codex default of the thread `t3` makes at startup, which gives way to the project's
 * default while its agent is known not to be installed. Null keeps the thread's own.
 */
export const unstartedThreadModel = (
  snapshot: ThreadSnapshot | null,
  fallback: ThreadItem | null | undefined,
  config: AsyncResult.AsyncResult<ServerConfig, unknown>,
) => {
  const instanceId = snapshot?.detail.provider ?? fallback?.provider;
  const model = snapshot?.detail.model ?? fallback?.model;
  const projectId = fallback?.projectId;
  const server = Option.getOrNull(AsyncResult.value(config));
  if (
    instanceId === undefined ||
    model === undefined ||
    projectId === undefined ||
    server === null ||
    threadStarted(snapshot, fallback)
  ) {
    return null;
  }
  const selection = { instanceId, model };
  const resolved = resolveUnstartedThreadModelSelection(
    { modelSelection: selection, latestRun: null, itemCount: 0, runtime: null },
    server.providers,
    () =>
      projectDefaultProviderSelection(
        server.providers.filter((provider) => provider.installed),
        server.settings,
        projectId,
      ),
  );
  return resolved === selection
    ? null
    : { provider: resolved.instanceId, model: resolved.model, options: resolved.options ?? [] };
};

/** Where a send goes: the draft's held model, else the thread's. */
const heldOrThreadModel = (
  held: DraftModelPick | null,
  snapshot: ThreadSnapshot | null,
  unstarted: ReturnType<typeof unstartedThreadModel>,
) =>
  held !== null
    ? { provider: held.provider, model: held.model }
    : unstarted !== null
      ? { provider: unstarted.provider, model: unstarted.model }
      : sendTarget(snapshot);

/** The draft's key for the thread, as its composer keeps the draft under. */
const draftKeyOf = (props: Pick<ThreadViewProps, "environmentId" | "threadId">) =>
  threadKey({ environmentId: props.environmentId, threadId: props.threadId });

const scrollToEnd = ({ nonce }: ScrollRequest): ScrollRequest => ({
  rowId: null,
  nonce: nonce + 1,
});

/** The thread itself waits on an approval or an answer from the user. */
const threadAwaitsUser = (snapshot: ThreadSnapshot | null) =>
  snapshot?.rows.some((row) => row._tag === "ApprovalRequest") === true ||
  (snapshot?.meta.pendingQuestions.length ?? 0) > 0;

const EMPTY_CHILD_INPUTS: ReadonlyArray<ChildThreadInput> = [];

const subagentRequestsCache = new WeakMap<
  ReadonlyArray<ChildThreadInput>,
  Readonly<Record<string, "approval" | "user_input">>
>();

/** apps/web ChatView subagentRequests: each child waiting on the user, by its thread. */
function subagentRequestsOf(childInputs: ReadonlyArray<ChildThreadInput>) {
  const hit = subagentRequestsCache.get(childInputs);
  if (hit !== undefined) return hit;
  const requests: Record<string, "approval" | "user_input"> = {};
  for (const child of childInputs) {
    if (!child.sideChat) requests[child.threadId] = child.approval ? "approval" : "user_input";
  }
  subagentRequestsCache.set(childInputs, requests);
  return requests;
}

/**
 * What "Scroll to end" names as waiting past the view, as apps/web's: subagents or side chats
 * waiting on the user, unless this thread itself waits on them, then queued messages.
 */
function scrollToEndSummaryOf(
  childInputs: ReadonlyArray<ChildThreadInput>,
  snapshot: ThreadSnapshot | null,
  m: M,
): string | null {
  const awaitingUser = threadAwaitsUser(snapshot);
  const queued = snapshot?.meta.queued.length ?? 0;
  const parts = [
    childInputs.length === 0 || awaitingUser
      ? null
      : childInputs.every((child) => child.sideChat)
        ? m(msg("Side chat waiting"))
        : m(msg("Subagent waiting")),
    queued === 0
      ? null
      : m(
          msg`${plural(
            { count: queued },
            { one: part`${{ count: queued }} queued`, other: part`${{ count: queued }} queued` },
          )}`,
        ),
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

/** The newest user message in the timeline, which the next send's message follows. */
const lastUserRowId = (rows: ReadonlyArray<ThreadRow>) =>
  rows.findLast((row) => row._tag === "UserMessage")?.id ?? null;

/**
 * apps/web's anchored turn: a turn that starts with the thread's first user message while the
 * reader follows the end scrolls that message near the top, whoever sent it. The turn doing tool
 * work lets go to follow the end, unless the reader moved away; the turn ending lets go where the
 * reader is.
 */
function anchorStep<R, L>(
  step: ThreadViewStep<R, L>,
  snapshot: ThreadSnapshot,
  /**
   * apps/web's openThreadsAtLastUserMessage: the thread opens on the reader's last message. Null
   * while the settings load: the opening waits for them, as apps/web reads them before it paints.
   */
  openAtLastUserMessage: boolean | null,
) {
  const rows = snapshot.rows;
  const running = isThreadActiveStatus(snapshot.detail.status);
  const newest = lastUserRowId(rows);
  const seen = step.model.seenUserRow;
  if (seen === null && openAtLastUserMessage === null) return step;
  if (seen === null || seen.rowId !== newest) {
    const observed = step.evolve({ seenUserRow: { rowId: newest } });
    // Only an opening nothing else has placed yet, such as a citation or a find.
    if (
      seen === null &&
      openAtLastUserMessage &&
      newest !== null &&
      step.model.scrollRequest.nonce === 0
    ) {
      return observed.evolve({
        scrollRequest: { rowId: newest, nonce: 1, align: "start" as const },
      });
    }
    // The first snapshot only says what was there; a message that lands later starts a turn.
    if (seen === null || newest === null || step.model.followRelease !== "following") {
      return observed;
    }
    // apps/web gives the end space only to the first user message among the loaded rows, and rows
    // not loaded may hold an earlier one: a follow-up stays at the end. Decided once, as it lands,
    // so loading that history later never pins it after all.
    if (snapshot.meta.hasEarlier || rows.find((row) => row._tag === "UserMessage")?.id !== newest) {
      return observed;
    }
    return observed.evolve({
      anchor: { rowId: newest, sawRunning: running },
      scrollRequest: ({ nonce }) => ({ rowId: newest, nonce: nonce + 1, align: "start" as const }),
    });
  }
  const anchor = step.model.anchor;
  if (anchor === null) return step;
  const index = rows.findIndex((row) => row.id === anchor.rowId);
  if (index < 0) return step.evolve({ anchor: null });
  const following = step.model.followRelease === "following";
  if (following && rows.slice(index + 1).some((row) => row._tag === "WorkGroup")) {
    return step.evolve({ anchor: null, scrollRequest: scrollToEnd });
  }
  if (anchor.sawRunning && !running) return step.evolve({ anchor: null });
  return running && !anchor.sawRunning
    ? step.evolve({ anchor: { ...anchor, sawRunning: true } })
    : step;
}

function onTimelineEvent(event: ThreadTimelineEvents): ThreadViewMessage | undefined {
  switch (event._tag) {
    case "RequestedFork":
      return ThreadViewMessage.PressedForkFromRun({ runId: event.runId });
    case "RequestedRewind":
      return ThreadViewMessage.RequestedRewind(event);
    case "RequestedReply":
      return ThreadViewMessage.RequestedComposerReply({
        citation: event.citation,
        itemId: event.itemId,
        subagents: event.subagents,
      });
    case "DecidedApproval":
      return ThreadViewMessage.PressedApprovalDecision({
        requestId: event.requestId,
        decision: event.decision,
      });
    // apps/web onOpenRelatedThread: a subagent row's `intent` says the thread is one.
    case "RequestedOpenThread":
      return event.intent === undefined
        ? ThreadViewMessage.PressedOpenThread({ threadId: event.threadId })
        : ThreadViewMessage.PressedOpenSideThread({
            threadId: event.threadId,
            intent: event.intent,
          });
    case "RequestedOpenRemoteThread":
      return ThreadViewMessage.ForwardedOpenThread({
        thread: { environmentId: event.environmentId, threadId: event.threadId },
      });
    case "RequestedOpenLinkedThread":
      return ThreadViewMessage.PressedOpenLinkedThread({
        target: event.target,
        intent: event.intent,
      });
    case "RequestedRetryWorkspacePreparation":
      return ThreadViewMessage.PressedRetryWorkspacePreparation({ runId: event.runId });
    case "RequestedOpenSetupTerminal":
      return ThreadViewMessage.RequestedOpenSetupTerminal({ terminalId: event.terminalId });
    case "RequestedStatusAction":
      return ThreadViewMessage.PickedThreadAction({ value: event.action });
    case "RequestedLoadEarlier":
      return ThreadViewMessage.PressedLoadEarlier();
    case "RequestedScrollToStart":
      return ThreadViewMessage.PressedScrollToStart({ loadHistory: event.loadHistory });
    case "RequestedLoadGap":
      return ThreadViewMessage.PressedLoadGap({ seamItemId: event.seamItemId });
    case "RequestedFoldWork":
      return ThreadViewMessage.OpenedDeferredFold({ anchorIds: event.anchorIds });
    case "NavigatedAway":
      return ThreadViewMessage.NavigatedTimelineAway();
    case "Scrolled":
      return ThreadViewMessage.ScrolledTimeline({
        firstRowId: event.firstRowId,
        atEnd: event.atEnd,
      });
    case "RequestedOpenFile":
      return ThreadViewMessage.RequestedOpenFileInPanel({
        path: event.path,
        line: event.line ?? 0,
        link: true,
        ...(event.isDirectory ? { directory: true } : {}),
        ...(event.lookupPath === undefined || event.rowId === undefined
          ? {}
          : { lookup: { path: event.lookupPath, rowId: event.rowId } }),
      });
    case "RequestedPreviewMedia":
      return ThreadViewMessage.RequestedPreviewMedia({
        path: event.path,
        kind: event.kind,
        lookup: { path: event.lookupPath, rowId: event.rowId },
      });
    case "RequestedToolCallDiff":
      return ThreadViewMessage.RequestedToolCallDiffInPanel({
        itemId: event.itemId,
        path: event.path,
      });
    case "RequestedOpenInEditor":
      return ThreadViewMessage.RequestedOpenPath({
        path: event.path,
        line: event.line,
        reveal: false,
      });
    case "RequestedRevealFile":
      return ThreadViewMessage.RequestedOpenPath({ path: event.path, line: null, reveal: true });
    case "RequestedRunInTerminal":
      return ThreadViewMessage.PressedRunScript({ command: event.command });
    case "RequestedUseArtifactTemplate":
      return ThreadViewMessage.PressedUseArtifactTemplate({ template: event.template });
    case "RequestedFileDrag":
      return ThreadViewMessage.StartedFileDrag({ path: event.path });
    case "RequestedOpenAttachment":
      return ThreadViewMessage.RequestedOpenAttachment({ attachment: event.attachment });
    case "RequestedOpenChangeRequest":
      return ThreadViewMessage.RequestedOpenChangeRequest({
        url: event.url,
        ask: null,
        external: false,
      });
    case "RequestedOpenInBrowser":
      return ThreadViewMessage.RequestedOpenInBrowser({ path: event.path });
    case "RequestedOpenInDiff":
      return ThreadViewMessage.RequestedOpenInDiff({ path: event.path, scope: event.scope });
    case "RequestedSendAppMessage":
      return ThreadViewMessage.RequestedSendAppMessage({ text: event.text });
    // apps/web keeps a full-screen app's row rendered in the list; nothing above it changes.
    case "ChangedAppFullscreen":
      return undefined;
    case "RequestedOpenAutomation":
      return ThreadViewMessage.PressedOpenAutomation({ taskId: event.taskId });
    case "SelectedHtmlRenderText":
      return event.action === "cite"
        ? ThreadViewMessage.CitedSelection({ citation: event.citation })
        : ThreadViewMessage.AskedSelectionInSideChat({ citation: event.citation });
  }
}

const ThreadAction = Schema.Literals([
  "pin",
  "unpin",
  "settle",
  "unsettle",
  "mark-unread",
  "archive",
]);

export class RunThreadAction extends Command.Service<RunThreadAction>()(
  "t3/thread/RunThreadAction",
  {
    args: { threadId: ThreadId, action: ThreadAction },
    success: Schema.Union([ThreadViewMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId, action }) =>
        (action === "pin" || action === "unpin"
          ? server.setPinnedThread({ threadId, pinned: action === "pin" })
          : action === "settle"
            ? server.settleThread(threadId)
            : action === "unsettle"
              ? server.unsettleThread(threadId)
              : action === "mark-unread"
                ? server.markThreadUnread(threadId)
                : server.archiveThread(threadId)
        ).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

const ThreadViewBase = Html.component({
  name: "ThreadView",
  props: ThreadViewProps,
  model: ThreadViewModel,
  message: ThreadViewMessage,
  events: ThreadViewEvents,
  reads: {
    now: AppClock,
    i18n: I18n,
    lastInvokedScripts: StoredLastInvokedScripts,
    dismissedBranchMismatches: DismissedBranchMismatches,
    dismissedThreadHandoffs: DismissedThreadHandoffs,
    pendingQueued: {
      provider: PendingQueuedSends,
      select: (_model, props) => pendingQueuedKey(props.environmentId, props.threadId),
    },
    directSends: {
      provider: DirectSendsInFlight,
      select: (_model, props) => pendingQueuedKey(props.environmentId, props.threadId),
    },
    feedbackSubmissions: {
      provider: CodexFeedbackSubmissions,
      select: (_model, props) => pendingQueuedKey(props.environmentId, props.threadId),
    },
  },
  queries: {
    settings: {
      query: LiveClientSettings,
      args: () => ({}),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? ThreadViewMessage.LoadedClientSettings() : undefined,
    },
    // apps/web ThreadHandoffFollower: a moved thread's copy follows it to where it continues,
    // unless the user switched that machine off. Only the thread on screen navigates.
    handoffDestination: {
      query: LiveEnvironmentTurnedOff,
      args: ({ props }) => {
        const handoff = props.fallbackThread?.handoff;
        return handoff?.state === "departed" && props.onScreen !== false
          ? { environmentId: handoff.environmentId }
          : undefined;
      },
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? ThreadViewMessage.ReceivedHandoffDestination({ turnedOff: result.value })
          : undefined,
    },
    // The snapshot is the whole timeline; Back reads it again from the open stream instead of
    // encoding megabytes into history on every switch.
    thread: {
      query: LiveThreadSnapshot,
      args: ({ props, model, queries }) =>
        liveThreadSnapshotArgs(props, snapshotView(model, queries.settings)),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? ThreadViewMessage.ReceivedSnapshot() : undefined,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.onScreen === false ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
    // The app's keymap, when another machine holds it than the thread's (`config` otherwise).
    homeConfig: {
      query: LiveServerConfig,
      args: ({ props }) => {
        const home = awayHomeOf(props);
        return props.onScreen === false || home === null ? undefined : { environmentId: home };
      },
      restore: false,
    },
    serverOrigin: {
      query: LiveEnvironmentOrigin,
      args: ({ props }) =>
        props.onScreen === false ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
    worktreeSetup: {
      query: LiveWorktreeSetup,
      args: ({ props }) =>
        props.onScreen === false
          ? undefined
          : { environmentId: props.environmentId, threadId: props.threadId },
      restore: false,
    },
    childInputs: {
      query: LiveChildThreadInputs,
      args: ({ props }) =>
        props.onScreen === false
          ? undefined
          : { environmentId: props.environmentId, threadId: props.threadId },
      restore: false,
    },
    // A workflow thread's opening reads the parent's coordinator row; other threads never
    // subscribe to their parent (apps/web's quiet parent projection).
    workflowParent: {
      query: LiveThreadSubagents,
      args: ({ props, queries }) => {
        if (props.onScreen === false) return undefined;
        const opening = snapshotOf(queries.thread)?.meta.workflowOpening ?? null;
        return opening === null
          ? undefined
          : { environmentId: props.environmentId, threadId: opening.parentThreadId };
      },
      restore: false,
    },
    // apps/web reads the project folder's git status for the branch-change notice; shared with
    // every other reader of that checkout.
    checkout: {
      query: LiveVcsStatus,
      args: ({ props, queries }) => {
        if (props.onScreen === false) return undefined;
        const local = localCheckoutOf(props, snapshotOf(queries.thread));
        return local === null ? undefined : { environmentId: props.environmentId, cwd: local.cwd };
      },
      restore: false,
    },
    // Read only for a branch-change notice, whose Restore branch needs write access.
    gitAccess: {
      query: GetGitAccess,
      args: ({ props, queries }) =>
        props.onScreen === false ||
        branchMismatchOf(props, snapshotOf(queries.thread), queries.checkout) === null
          ? undefined
          : { environmentId: props.environmentId },
      restore: false,
    },
  },
  // A pending ask belongs to the moment it was made; Back must not repeat it.
  restore: (model) => ({
    ...model,
    composerRequest: null,
    panelRequest: null,
    pendingCommitLink: null,
    confirmingDelete: null,
    fileDragActive: false,
    confirmingArchive: null,
    confirmingUnpin: null,
    confirmingBranchRestore: null,
    pendingRewind: null,
    forkRequest: null,
  }),
})
  .make({
    init: ($) => {
      const step = $.set({
        actionError: null,
        nowMs: null,
        isRenamingTitle: false,
        titleDraft: "",
        editor: "cursor",
        detailsCardOpen: true,
        detailsPopoverOpen: false,
        // apps/web's canvas starts unmeasured: the card stays shut until it is known to fit, so a
        // phone never draws it over the conversation.
        detailsFits: false,
        detailsTall: true,
        titleMenuOpen: false,
        titleSubmenu: null,
        customSnoozeOpen: false,
        confirmingDelete: null,
        confirmingArchive: null,
        confirmingUnpin: null,
        operateGranted: null,
        settingsWriteGranted: false,
        shortcutContext: {},
        fileDialog: null,
        findOpen: false,
        findAnnouncement: "",
        findQuery: "",
        findSeed: null,
        findIndex: 0,
        findNavigation: 0,
        findServer: null,
        minimapHover: null,
        findRevealEntryId: null,
        firstVisibleRowId: null,
        composerRequest: null,
        linkedPrompt: null,
        floatingPreviewTabId: null,
        floatingPreviewThreadId: null,
        floatingDevice: null,
        proactiveRun: null,
        faviconUrl: null,
        parentTitle: null,
        statusRead: null,
        panelRequest: null,
        requestSeq: 0,
        reentries: 0,
        pendingRewind: null,
        editingQueuedRunId: null,
        showAllQueued: false,
        fileDragActive: false,
        atBottom: true,
        followRelease: "following",
        anchor: null,
        seenUserRow: null,
        scrollRequest: { rowId: null, nonce: 0 },
        startRequest: 0,
        settledNonce: -1,
        forkRequest: null,
        citationReveal: null,
        workspaceAccess: null,
        revealTerminalId: null,
        dismissedRuntimeError: null,
        revealedBranchMismatch: null,
        confirmingBranchRestore: null,
        workspaceCheck: null,
        workspaceCheckNonce: 0,
        heldModel: draftPickOf(draftKeyOf($.props)).model ?? null,
        freshSessionArmed: false,
        sideChatStarting: false,
      });
      return step;
    },
    update: {
      // apps/web handleRestoreThreadBranch: uncommitted changes ask first.
      PressedRestoreBranch: ($) => {
        const mismatch = branchMismatchOf(
          $.props,
          snapshotOf($.queries.thread),
          $.queries.checkout,
        );
        if (mismatch === null || !accessOf($.queries.gitAccess).sourceControlWrite) return $;
        const status = Option.getOrNull(AsyncResult.value($.queries.checkout));
        if (status?.hasWorkingTreeChanges !== true) {
          return $.run(
            RestoreThreadBranch.make({
              threadId: $.props.threadId,
              cwd: $.props.cwd,
              branch: mismatch.threadBranch,
            }),
          );
        }
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          confirmingBranchRestore: ConfirmDialog.opened(
            {
              title: m(msg`Switch to ${{ branch: mismatch.threadBranch }}?`),
              description: m(
                msg(
                  "You have uncommitted changes. They'll carry over to the other branch, or block the switch if they conflict.",
                ),
              ),
              confirmLabel: m(msg("Switch branch")),
            },
            mismatch.threadBranch,
          ),
        });
      },
      ConfirmedRestoreBranch: ($) => {
        const branch = $.model.confirmingBranchRestore?.subject;
        const closed = $.evolve({
          confirmingBranchRestore: ConfirmDialog.closed($.model.confirmingBranchRestore),
        });
        return branch === undefined || !accessOf($.queries.gitAccess).sourceControlWrite
          ? closed
          : closed.run(
              RestoreThreadBranch.make({ threadId: $.props.threadId, cwd: $.props.cwd, branch }),
            );
      },
      CancelledRestoreBranch: ($) =>
        $.evolve({
          confirmingBranchRestore: ConfirmDialog.closed($.model.confirmingBranchRestore),
        }),
      SucceededRestoreBranch: ($) =>
        $.props.onScreen === false ? $ : askComposer($, ComposerAsk.Focus()),
      FailedRestoreBranch: ($, { stage, description }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "branch-restore",
            variant: "error",
            title:
              stage === "checkout"
                ? m(msg("Failed to switch checkout"))
                : m(msg("Checkout switched, but the thread could not be updated")),
            description,
          }),
        );
      },
      DismissedBranchMismatch: ($, { key }) =>
        $.reads.dismissedBranchMismatches.includes(key)
          ? $
          : $.run(DismissedBranchMismatches.set([...$.reads.dismissedBranchMismatches, key])),
      ReceivedHandoffDestination: ($, { turnedOff }) => {
        const handoff = $.props.fallbackThread?.handoff;
        if (turnedOff || handoff?.state !== "departed" || $.props.onScreen === false) return $;
        // App opens it in place where this client is connected to that machine.
        return $.run(
          MoveDepartedDraft.make({
            from: threadKey({ environmentId: $.props.environmentId, threadId: $.props.threadId }),
            to: threadKey({ environmentId: handoff.environmentId, threadId: handoff.threadId }),
          }),
          Router.replace(
            AppRoute,
            AppRoute.LinkedThread({
              params: {
                viaEnvironmentId: $.props.environmentId,
                linkedEnvironmentId: handoff.environmentId,
                linkedThreadId: handoff.threadId,
              },
            }),
          ).pipe(Command.asNoop),
        );
      },
      PressedHandoffAction: ($, { action }) => {
        if (action === "cancel" || action === "adopt") {
          return $.run(RunHandoffAction.make({ threadId: $.props.threadId, action }));
        }
        if (action === "retry") return $.emit(ThreadViewEvents.RequestedThreadHandoff());
        const handoff = $.props.fallbackThread?.handoff;
        // Without a connection to that machine, App reads the thread over this one's link.
        return action === "open" && handoff?.state === "departed"
          ? $.run(
              Router.push(
                AppRoute,
                AppRoute.LinkedThread({
                  params: {
                    viaEnvironmentId: $.props.environmentId,
                    linkedEnvironmentId: handoff.environmentId,
                    linkedThreadId: handoff.threadId,
                  },
                }),
              ).pipe(Command.asNoop),
            )
          : $;
      },
      FailedHandoffAction: ($, { action, description }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: `thread-handoff:${action}`,
            variant: "error",
            title:
              action === "cancel"
                ? m(msg("Could not cancel the move"))
                : m(msg("Could not make it a normal thread")),
            description,
          }),
        );
      },
      DismissedHandoff: ($, { handoffId }) =>
        $.reads.dismissedThreadHandoffs.includes(handoffId)
          ? $
          : $.run(
              DismissedThreadHandoffs.set([...$.reads.dismissedThreadHandoffs, handoffId]),
              ClearFailedHandoff.make({ threadId: $.props.threadId, handoffId }),
            ),
      ReceivedSnapshot: ($) => {
        const snapshot = snapshotOf($.queries.thread);
        if (snapshot === null) return $;
        const m = messagesFor($.reads.i18n.locale);
        return $.combine(
          ($) => resolveForkRequest($, snapshot, $.props, m),
          ($) => {
            const step = revealCitation($, snapshot, $.props, m);
            // The server's match lands with its loaded turns; reveal it then.
            const landed = landedFindPatch(step.model, snapshot);
            return anchorStep(
              landed === null ? step : step.evolve(landed),
              snapshot,
              openAtLastUserMessageOf($.queries.settings),
            );
          },
        );
      },
      LoadedClientSettings: ($) => {
        const snapshot = snapshotOf($.queries.thread);
        return snapshot === null || $.model.seenUserRow !== null
          ? $
          : anchorStep($, snapshot, openAtLastUserMessageOf($.queries.settings));
      },
      PressedRetryStream: ($) =>
        $.run(
          RetryThreadStream.make(
            liveThreadSnapshotArgs($.props, snapshotView($.model, $.queries.settings)),
          ),
        ),
      ForwardedLaunchThread: ($, event) => $.emit(ThreadViewEvents.RequestedLaunchThread(event)),
      ForwardedOpenThread: ($, { thread }) =>
        $.emit(ThreadViewEvents.RequestedOpenThreadRef({ thread })),
      ForwardedPoppedOutThread: ($, event) =>
        $.emit(ThreadViewEvents.RequestedPoppedOutThread(event)),
      ForwardedAddToComposer: ($, { handoff }) =>
        $.run(
          AddHandoff.make({
            key: threadReviewCommentsKey($.props.environmentId, $.props.threadId),
            handoff,
          }),
        ),
      ForwardedCheckoutThread: ($, { project, branch, worktreePath, prompt }) =>
        $.emit(ThreadViewEvents.RequestedCheckoutThread({ project, branch, worktreePath, prompt })),
      ReceivedRequest: ($, { seq, ask }) =>
        ThreadAsk.match(ask, {
          Find: () =>
            openSeededFind(
              $,
              threadFindEnabled($.queries.config),
              snapshotOf($.queries.thread),
              $.props.threadId,
              findScope($),
              messagesFor($.reads.i18n.locale),
              findServer($),
            ) ??
            restartFind(
              openFind($, threadFindEnabled($.queries.config)),
              $.model.findOpen,
              snapshotOf($.queries.thread),
              $.props.threadId,
              findScope($),
              messagesFor($.reads.i18n.locale),
              findServer($),
            ),
          // apps/web's openThreadFindOnQuery, for a message search match.
          FindText: ({ query, entryId, near }) =>
            threadFindEnabled($.queries.config)
              ? announceFind(
                  searchFind(
                    openFind($, true),
                    snapshotOf($.queries.thread),
                    findScope($),
                    $.props.threadId,
                    query,
                    findServer($),
                    entryId === undefined ? undefined : { entryId, near },
                  ),
                  snapshotOf($.queries.thread),
                  findScope($),
                  messagesFor($.reads.i18n.locale),
                )
              : $,
          Panel: ({ ask: panel }) => askPanel($, panel, $.props.diffPanelOpen),
          PlacePrompt: ({ text, hiddenCharacters }) =>
            askComposer(
              $.evolve({ linkedPrompt: text }),
              ComposerAsk.PlacePrompt({ text, hiddenCharacters }),
            ),
          // apps/web's Replace draft action places the prompt without asking or warning again.
          ReplaceDraftWithLinkedPrompt: () => {
            const text = $.model.linkedPrompt;
            return text === null
              ? $
              : askComposer(
                  $.evolve({ linkedPrompt: null }),
                  ComposerAsk.PlacePrompt({ text, hiddenCharacters: 0, replace: true }),
                );
          },
          LinkedPromptFailed: ({ message }) =>
            askComposer($, ComposerAsk.LinkedPromptFailed({ message })),
          // apps/web: a message being edited meanwhile keeps its place in the queue.
          RestartForQueuedSkill: ({ runId, targetRunId, attemptId, send }) => {
            const threadKey = threadKeyOf($.props);
            const closed = $.send(
              Toast.ScopedOwner,
              Toast.closeScoped(
                queuedSkillRestartToastId({ threadKey, runId, targetRunId, attemptId }),
              ),
            );
            return !send || $.model.editingQueuedRunId === runId
              ? closed
              : closed.run(
                  UpdateQueuedRun.make({
                    threadId: $.props.threadId,
                    runId,
                    action: "start",
                    text: "",
                    targetRunId,
                    targetAttemptId: attemptId,
                    restart: true,
                  }),
                );
          },
          RevealTerminal: ({ terminalId }) => revealTerminal($, terminalId),
          Reentered: () => $.evolve({ reentries: $.model.reentries + 1 }),
          // apps/web's runProjectScript from a shortcut, which the scripts row then leads with.
          RunProjectScript: ({ scriptId }) => {
            const script = ($.props.scripts ?? []).find((entry) => entry.id === scriptId);
            const projectId = $.props.fallbackThread?.projectId;
            if (script === undefined) return $;
            const step = $.evolve({ actionError: null })
              .emit(ThreadViewEvents.RequestedOpenTerminal({}))
              .run(RunProjectScript.make({ threadId: $.props.threadId, command: script.command }));
            return projectId === undefined || $.reads.lastInvokedScripts[projectId] === script.id
              ? step
              : step.run(
                  StoredLastInvokedScripts.set({
                    ...$.reads.lastInvokedScripts,
                    [projectId]: script.id,
                  }),
                );
          },
        }).emit(ThreadViewEvents.HandledRequest({ seq })),
      // Once shown, the quote is not revealed again when the timeline remounts.
      RevealedCitation: ($, { nonce }) =>
        $.model.citationReveal?.nonce === nonce && $.model.citationReveal.state === "revealed"
          ? $.evolve({ citationReveal: { ...$.model.citationReveal, state: "shown" } })
          : $,
      HandledPanelRequest: ($, { seq }) =>
        $.model.panelRequest?.seq === seq ? $.evolve({ panelRequest: null }) : $,
      HandledComposerRequest: ($, { seq }) =>
        $.model.composerRequest?.seq === seq ? $.evolve({ composerRequest: null }) : $,
      RequestedShowPreview: ($, { tabId }) =>
        askPanel($, PanelAsk.ShowPreviewTab({ tabId }), $.props.diffPanelOpen),
      RequestedOpenInBrowser: ($, { path }) =>
        $.run(
          OpenFileInPreview.make({ threadId: $.props.threadId, path, workspaceRoot: $.props.cwd }),
        ),
      RequestedSendAppMessage: ($, { text }) => askComposer($, ComposerAsk.SendQueued({ text })),
      // apps/web: the command goes on the composer's pick, with the end of the thread in view.
      RequestedThreadCommand: ($, { text, failureMessage }) =>
        askComposer(
          $.evolve({ actionError: null, scrollRequest: scrollToEnd, followRelease: "following" }),
          ComposerAsk.SendCommand({ text, failureMessage }),
        ),
      // apps/web's "Open automation" link: Settings → Scheduled tasks with the task's editor open.
      PressedOpenAutomation: ($, { taskId }) =>
        $.run(
          OpenCitationSource.make({
            path: `/settings/scheduled-tasks?taskId=${encodeURIComponent(taskId)}`,
          }),
        ),
      RequestedOpenPath: ($, { path, line, reveal }) =>
        $.run(
          OpenPath.make({
            path,
            line,
            editor: reveal ? "file-manager" : $.model.editor,
            projectRoot: $.props.cwd,
          }),
        ),
      StartedFileDrag: ($, { path }) =>
        $.run(
          StartNativeFileDrag.make({
            environmentId: $.props.environmentId,
            path,
            locale: $.reads.i18n.locale ?? "en",
          }).pipe(
            Command.map((message) =>
              message === null ? Component.noop : ThreadViewMessage.FailedFileDrag({ message }),
            ),
          ),
        ),
      FailedFileDrag: ($, { message }) =>
        $.evolve({
          actionError: `${messagesFor($.reads.i18n.locale)(msg("Unable to drag file"))}: ${message}`,
        }),
      PressedRunScript: ($, { command }) =>
        $.evolve({ actionError: null })
          .emit(ThreadViewEvents.RequestedOpenTerminal({}))
          .run(RunProjectScript.make({ threadId: $.props.threadId, command })),
      ToggledDetailsCard: ($) =>
        $.model.detailsFits && $.model.detailsTall
          ? $.evolve({ detailsCardOpen: (v) => !v })
          : $.evolve({ detailsPopoverOpen: (v) => !v }),
      ChangedCanvasFit: ($, { fits, tall }) =>
        $.model.detailsFits === fits && $.model.detailsTall === tall
          ? $.model
          : $.evolve({
              detailsFits: fits,
              detailsTall: tall,
              // As apps/web, the popover flag closes whenever the card's mode changes; an open
              // popover that turns out to fit beside a preview moves inline.
              detailsPopoverOpen:
                (fits && tall) === ($.model.detailsFits && $.model.detailsTall)
                  ? $.model.detailsPopoverOpen
                  : false,
              ...(fits && tall && $.model.detailsPopoverOpen ? { detailsCardOpen: true } : {}),
            }),
      DismissedDetailsPopover: ($) => $.evolve({ detailsPopoverOpen: false }),
      RequestedTitleMenu: ($, { open }) =>
        $.evolve({ titleMenuOpen: open, titleSubmenu: open ? $.model.titleSubmenu : null }),
      PressedParentMenuAt: ($, { threadId, x, y }) =>
        $.emit(ThreadViewEvents.RequestedThreadMenu({ threadId, x, y })),
      OpenedTitleSubmenu: ($, { menuItemId }) => $.evolve({ titleSubmenu: menuItemId }),
      PickedThreadAction: ($, { value }) => {
        const closed = $.evolve({ titleMenuOpen: false, titleSubmenu: null });
        const snapshot = snapshotOf($.queries.thread);
        const threadId = $.props.threadId;
        const op = (op: ThreadMenuOp) => closed.run(RunThreadMenuOp.make({ threadId, op }));
        const thread = $.props.fallbackThread;
        // apps/web useThreadActionMenu: a session that may not change threads is told so.
        if ($.model.operateGranted === false && threadActionRequiresOperate(value)) {
          const m = messagesFor($.reads.i18n.locale);
          return closed.send(
            Toast.Owner,
            Toast.add({
              id: "thread-action-unavailable",
              variant: "error",
              title: m(msg("Thread action unavailable")),
              description: m(msg("This connection cannot change threads.")),
            }),
          );
        }
        if (value.startsWith("snooze:")) {
          return value === "snooze:custom"
            ? closed.evolve({ customSnoozeOpen: true })
            : op({ _tag: "SnoozePreset", presetId: value.slice("snooze:".length) }).emit(
                ThreadViewEvents.SnoozedThread(),
              );
        }
        switch (value) {
          case "find":
            return (
              openSeededFind(
                closed,
                threadFindEnabled($.queries.config),
                snapshot,
                threadId,
                findScope($),
                messagesFor($.reads.i18n.locale),
                findServer($),
              ) ??
              restartFind(
                openFind(closed, threadFindEnabled($.queries.config)),
                $.model.findOpen,
                snapshot,
                threadId,
                findScope($),
                messagesFor($.reads.i18n.locale),
                findServer($),
              )
            );
          case "rename":
            return startRename(closed, snapshot?.detail.title ?? thread?.title ?? "");
          case "settle":
            return closed.emit(ThreadViewEvents.RequestedSettleThread());
          case "unpin": {
            if (!clientSetting($.queries.settings, "confirmThreadUnpin", false)) {
              return closed.run(RunThreadAction.make({ threadId, action: "unpin" }));
            }
            const title = snapshot?.detail.title ?? thread?.title ?? "";
            const m = messagesFor($.reads.i18n.locale);
            return closed.evolve({
              confirmingUnpin: ConfirmDialog.opened(
                {
                  title: m(msg`Unpin thread "${{ title }}"?`),
                  description: m(msg("This will move the thread out of your pinned section.")),
                  confirmLabel: m(msg({ context: "verb, unpin the thread" })`Unpin`),
                },
                null,
              ),
            });
          }
          case "pin":
          case "unsettle":
          case "mark-unread":
            return closed.run(RunThreadAction.make({ threadId, action: value }));
          case "archive": {
            if (!clientSetting($.queries.settings, "confirmThreadArchive", false)) {
              return closed.run(RunThreadAction.make({ threadId, action: "archive" }));
            }
            const title = snapshot?.detail.title ?? thread?.title ?? "";
            const m = messagesFor($.reads.i18n.locale);
            return closed.evolve({
              confirmingArchive: ConfirmDialog.opened(
                {
                  title: m(msg`Archive thread "${{ title }}"?`),
                  confirmLabel: m(msg("Archive")),
                },
                null,
              ),
            });
          }
          case "unsnooze":
            return op({ _tag: "Unsnooze" });
          case "regenerate-title":
            return op({ _tag: "RegenerateTitle" });
          case "auto-settle:enabled":
          case "auto-settle:disabled":
            return op({ _tag: "SetAutoSettle", enabled: value === "auto-settle:enabled" });
          case "copy-path": {
            const path = snapshot?.meta.worktreePath ?? thread?.worktreePath ?? $.props.cwd;
            return op({ _tag: "CopyText", text: path });
          }
          case "copy-branch":
            return thread?.branch ? op({ _tag: "CopyText", text: thread.branch }) : closed;
          case "copy-thread":
            return op({ _tag: "CopyThreadLink", environmentId: $.props.environmentId });
          case "copy-thread-id":
            return op({ _tag: "CopyText", text: threadId });
          case "project-settings":
            return closed.emit(ThreadViewEvents.RequestedOpenProjectSettings());
          case "move-workspace":
            return closed.emit(ThreadViewEvents.RequestedMoveThreadWorkspace({ mode: "project" }));
          case "continue-elsewhere":
            return closed.emit(ThreadViewEvents.RequestedThreadHandoff());
          case "new-thread-on-branch":
            return closed.emit(
              ThreadViewEvents.RequestedNewThreadOnBranch({ branch: thread?.branch ?? "" }),
            );
          case "delete": {
            if (!clientSetting($.queries.settings, "confirmThreadDelete", true)) {
              return closed.emit(ThreadViewEvents.RequestedDeleteThread());
            }
            const title = snapshot?.detail.title ?? thread?.title ?? "";
            const m = messagesFor($.reads.i18n.locale);
            return closed.evolve({
              confirmingDelete: ConfirmDialog.opened(
                {
                  title: m(msg`Delete thread "${{ title }}"?`),
                  description: m(
                    msg("This permanently clears conversation history for this thread."),
                  ),
                  confirmLabel: m(msg({ context: "verb, delete the thread" })`Delete`),
                  destructive: true,
                },
                null,
              ),
            });
          }
          default:
            return closed;
        }
      },
      ConfirmedDeleteThread: ($) =>
        $.evolve({ confirmingDelete: ConfirmDialog.closed }).emit(
          ThreadViewEvents.RequestedDeleteThread(),
        ),
      CancelledDeleteThread: ($) => $.evolve({ confirmingDelete: ConfirmDialog.closed }),
      ConfirmedArchiveThread: ($) =>
        $.evolve({ confirmingArchive: ConfirmDialog.closed }).run(
          RunThreadAction.make({ threadId: $.props.threadId, action: "archive" }),
        ),
      CancelledArchiveThread: ($) => $.evolve({ confirmingArchive: ConfirmDialog.closed }),
      ConfirmedUnpinThread: ($) =>
        $.evolve({ confirmingUnpin: ConfirmDialog.closed }).run(
          RunThreadAction.make({ threadId: $.props.threadId, action: "unpin" }),
        ),
      CancelledUnpinThread: ($) => $.evolve({ confirmingUnpin: ConfirmDialog.closed }),
      CancelledCustomSnooze: ($) => $.evolve({ customSnoozeOpen: false }),
      PickedCustomSnooze: ($, { snoozedUntil }) =>
        $.evolve({ customSnoozeOpen: false })
          .run(
            RunThreadMenuOp.make({
              threadId: $.props.threadId,
              op: { _tag: "SnoozeUntil", snoozedUntil },
            }),
          )
          .emit(ThreadViewEvents.SnoozedThread()),
      PressedSnoozeOptions: ($) =>
        $.evolve({ customSnoozeOpen: false }).emit(
          ThreadViewEvents.RequestedOpenSettingsSection({
            section: "threads",
            targetId: "snooze-options",
          }),
        ),
      PressedNewThreadInProject: ($) => $.emit(ThreadViewEvents.RequestedNewThreadInProject()),
      StartedCloneToMachine: ($, { project }) =>
        $.emit(ThreadViewEvents.RequestedNewThreadInClone({ project })),
      PressedOpenProjectSettings: ($) => $.emit(ThreadViewEvents.RequestedOpenProjectSettings()),
      // Escape anywhere in the thread: find closes and the composer takes focus, as apps/web.
      ToggledFind: ($) =>
        $.model.findOpen
          ? askComposer(closeFind($), ComposerAsk.Focus())
          : (openSeededFind(
              $,
              threadFindEnabled($.queries.config),
              snapshotOf($.queries.thread),
              $.props.threadId,
              findScope($),
              messagesFor($.reads.i18n.locale),
              findServer($),
            ) ?? openFind($, threadFindEnabled($.queries.config))),
      PressedCloseFind: ($) => closeFind($),
      SelectedFindText: ($, { value }) =>
        $.model.findOpen
          ? announceFind(
              searchFind(
                $,
                snapshotOf($.queries.thread),
                findScope($),
                $.props.threadId,
                value,
                findServer($),
              ),
              snapshotOf($.queries.thread),
              findScope($),
              messagesFor($.reads.i18n.locale),
            )
          : $.evolve({ findSeed: value }),
      UpdatedFindQuery: ($, { value }) =>
        announceFind(
          searchFind(
            $,
            snapshotOf($.queries.thread),
            findScope($),
            $.props.threadId,
            value,
            findServer($),
          ),
          snapshotOf($.queries.thread),
          findScope($),
          messagesFor($.reads.i18n.locale),
        ),
      PressedRetryFind: ($) =>
        announceFind(
          searchFind(
            $,
            snapshotOf($.queries.thread),
            findScope($),
            $.props.threadId,
            $.model.findQuery,
            findServer($),
          ),
          snapshotOf($.queries.thread),
          findScope($),
          messagesFor($.reads.i18n.locale),
        ),
      ReceivedFindResult: ($, result) => {
        const snapshot = snapshotOf($.queries.thread);
        const scope = findScope($);
        const plan = receivedFindPlan($.model, snapshot, scope, result);
        if (plan === null) return $;
        // apps/web announces a settled count; "1/…" while counting is not read out.
        const evolved = $.evolve(plan.patch);
        const step = plan.settled
          ? announceFind(evolved, snapshot, scope, messagesFor($.reads.i18n.locale))
          : evolved;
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
        return patch === null
          ? $
          : announceFind(
              $.evolve(patch),
              snapshotOf($.queries.thread),
              findScope($),
              messagesFor($.reads.i18n.locale),
            );
      },
      PressedFindNext: ($) =>
        stepFind(
          $,
          snapshotOf($.queries.thread),
          findScope($),
          $.props.threadId,
          1,
          messagesFor($.reads.i18n.locale),
          findServer($),
        ),
      PressedFindPrevious: ($) =>
        stepFind(
          $,
          snapshotOf($.queries.thread),
          findScope($),
          $.props.threadId,
          -1,
          messagesFor($.reads.i18n.locale),
          findServer($),
        ),
      ScrolledTimeline: ($, { firstRowId, atEnd }) => {
        const release = $.model.followRelease;
        const followRelease =
          release === "navigated" && !atEnd
            ? "away"
            : release === "away" && atEnd
              ? "following"
              : release;
        return firstRowId === $.model.firstVisibleRowId &&
          atEnd === $.model.atBottom &&
          $.model.settledNonce === $.model.scrollRequest.nonce &&
          followRelease === release
          ? $
          : $.evolve({
              firstVisibleRowId: firstRowId,
              atBottom: atEnd,
              settledNonce: $.model.scrollRequest.nonce,
              followRelease,
            });
      },
      NavigatedTimelineAway: ($) =>
        $.model.followRelease === "following" ? $.evolve({ followRelease: "navigated" }) : $,
      DismissedErrors: ($) => $.evolve({ actionError: null }),
      DismissedRuntimeError: ($, { key }) => $.evolve({ dismissedRuntimeError: key }),
      // apps/web's anchorNewTurn: whatever the reader was doing, the message they just sent is
      // held in view once it lands.
      SentComposerPrompt: ($) => {
        const step =
          $.model.followRelease === "following" ? $ : $.evolve({ followRelease: "following" });
        // apps/web: a notice the draft revealed stays once the draft is sent.
        const mismatch = branchMismatchOf(
          $.props,
          snapshotOf($.queries.thread),
          $.queries.checkout,
        );
        return mismatch === null || $.model.revealedBranchMismatch === mismatch.key
          ? step
          : step.evolve({ revealedBranchMismatch: mismatch.key });
      },
      RequestedNextThread: ($) => $.emit(ThreadViewEvents.RequestedNextThread()),
      SubmittedComposerPrompt: ($, { text, attachments }) =>
        $.evolve({
          actionError: null,
          scrollRequest: scrollToEnd,
          followRelease: "following",
        }).run(
          SendMessage.make({
            threadId: $.props.threadId,
            text,
            ...heldOrThreadModel(
              appliedHeldModel(
                $.model.heldModel,
                snapshotOf($.queries.thread),
                $.props.fallbackThread,
              ),
              snapshotOf($.queries.thread),
              unstartedThreadModel(
                snapshotOf($.queries.thread),
                $.props.fallbackThread,
                $.queries.config,
              ),
            ),
            ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
          }),
        ),
      RequestedStopComposer: ($) =>
        $.evolve({ actionError: null }).run(StopThread.make({ threadId: $.props.threadId })),
      PressedStopShortcut: ($) => askComposer($, ComposerAsk.Stop()),
      RequestedResumeComposer: ($) => {
        const snapshot = snapshotOf($.queries.thread);
        const meta = snapshot?.meta;
        if (
          meta === undefined ||
          !meta.canResume ||
          missingWorkspaceOf($.model, snapshot, $.props) !== null
        ) {
          return $;
        }
        return $.evolve({ actionError: null }).run(
          ResumeThread.make({
            threadId: $.props.threadId,
            runId: meta.resumableRunId,
            queueHeld: meta.queueHeld,
            runtimeMode: runtimeModeOf(snapshot?.detail.runtimeMode) ?? "full-access",
          }),
        );
      },
      // apps/web's onProviderModelSelect: the pick goes into the draft, and the thread takes it
      // now only on its own provider instance, since another one replaces the live session.
      SelectedComposerModel: ($, { provider, model, options }) => {
        const pick = { provider, model, ...(options === undefined ? {} : { options }) };
        const step = $.evolve({ actionError: null, heldModel: pick }).run(
          SaveDraftPick.make({ key: draftKeyOf($.props), model: pick }),
        );
        const snapshot = snapshotOf($.queries.thread);
        const threadProvider =
          unstartedThreadModel(snapshot, $.props.fallbackThread, $.queries.config)?.provider ??
          snapshot?.detail.provider ??
          $.props.fallbackThread?.provider;
        return provider === threadProvider
          ? step.run(SetThreadModel.make({ threadId: $.props.threadId, provider, model }))
          : step;
      },
      ChangedComposerFreshSession: ($, { armed }) => $.evolve({ freshSessionArmed: armed }),
      AppliedComposerModel: ($, { provider, model }) =>
        $.model.heldModel?.provider !== provider || $.model.heldModel.model !== model
          ? $
          : $.evolve({ heldModel: null }).run(
              SaveDraftPick.make({ key: draftKeyOf($.props), model: null }),
            ),
      FailedComposerModel: ($, { message }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "thread-model-pick",
            variant: "error",
            title: m(msg("Could not apply model selection")),
            description: m(
              msg`This model pick was not saved. ${{ detail: message ?? m(msg("Try again.")) }}`,
            ),
          }),
        );
      },
      // apps/web keeps the interaction mode in the draft; a send still starts in the default mode.
      SelectedComposerInteractionMode: ($, { interactionMode }) =>
        $.run(SaveDraftPick.make({ key: draftKeyOf($.props), interactionMode })),
      SelectedRuntimeMode: ($, { runtimeMode }) =>
        $.evolve({ actionError: null }).run(
          SetThreadRuntimeMode.make({ threadId: $.props.threadId, runtimeMode }),
        ),
      PressedApprovalDecision: ($, { requestId, decision }) =>
        $.evolve({ actionError: null }).run(
          RespondApproval.make({ threadId: $.props.threadId, requestId, decision }),
        ),
      SubmittedQuestionAnswers: ($, { requestId, answers, attachments }) => {
        const snapshot = snapshotOf($.queries.thread);
        const question = snapshot?.meta.pendingQuestions.find(
          (pending) => pending.requestId === requestId,
        );
        // apps/web's questionAnswerModel: an answer that starts a turn runs on the composer's
        // explicit pick when it names another provider instance than the thread's.
        const pick = $.model.heldModel;
        const saved = snapshot?.detail.provider;
        const modelSelection =
          question?.answersByMessage === true &&
          pick !== null &&
          pick.seeded !== true &&
          saved !== undefined &&
          pick.provider !== saved
            ? {
                instanceId: pick.provider,
                model: pick.model,
                ...(pick.options === undefined ? {} : { options: pick.options }),
              }
            : undefined;
        return $.evolve({ actionError: null }).run(
          RespondUserInput.make({
            threadId: $.props.threadId,
            requestId,
            answers,
            attachmentsByQuestionId: attachments,
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
        );
      },
      DismissedQuestion: ($, { requestId }) =>
        $.evolve({ actionError: null }).run(
          DismissUserInput.make({ threadId: $.props.threadId, requestId }),
        ),
      TickedClock: ($, { now }) => $.evolve({ nowMs: now }),
      PressedForkFromRun: ($, { runId, sourceThreadId }) => {
        const title = snapshotOf($.queries.thread)?.detail.title;
        return $.evolve({ actionError: null }).run(
          ForkFromRun.make({
            sourceThreadId: sourceThreadId ?? $.props.threadId,
            runId,
            ...(title ? { title: `${title} fork` } : {}),
          }),
        );
      },
      SucceededForkFromRun: ($, { threadId }) => $.emit(ThreadViewEvents.CreatedFork({ threadId })),
      PressedRetryWorkspacePreparation: ($, { runId }) =>
        $.evolve({ actionError: null }).run(
          RetryWorkspacePreparation.make({ threadId: $.props.threadId, runId }),
        ),
      RequestedOpenSetupTerminal: ($, { terminalId }) => revealTerminal($, terminalId),
      RequestedRewind: ($, rewind) =>
        $.evolve({ actionError: null, pendingRewind: rewind }).run(
          CountRewindAttachments.make({
            threadId: $.props.threadId,
            messageId: rewind.messageId,
          }),
        ),
      // apps/web checks the draft has room for the message's attachments before rewinding.
      CountedRewindAttachments: ($, { count }) => {
        const rewind = $.model.pendingRewind;
        if (rewind === null) return $;
        return count === 0
          ? $.evolve({ pendingRewind: null }).run(rewindCommand($.props.threadId, rewind, false))
          : askComposer($, ComposerAsk.CheckRoom({ count }));
      },
      CheckedRewindRoom: ($, { error }) => {
        const rewind = $.model.pendingRewind;
        if (rewind === null) return $;
        const step = $.evolve({ pendingRewind: null });
        return error !== null
          ? step.evolve({ actionError: error })
          : step.run(rewindCommand($.props.threadId, rewind, true));
      },
      PressedLoadEarlier: ($) => $.run(LoadEarlier.make({ threadId: $.props.threadId })),
      PressedScrollToStart: ($, { loadHistory }) =>
        loadHistory
          ? $.run(LoadEarlier.make({ threadId: $.props.threadId, throughStart: true }))
          : $.evolve({ startRequest: (count) => count + 1 }),
      LoadedThroughStart: ($) => $.evolve({ startRequest: (count) => count + 1 }),
      PressedLoadGap: ($, { seamItemId }) =>
        $.run(LoadEarlier.make({ threadId: $.props.threadId, gapSeamItemId: seamItemId })),
      OpenedDeferredFold: ($, { anchorIds }) =>
        $.run(LoadFoldWork.make({ threadId: $.props.threadId, anchorIds })),
      HoveredMinimapTurn: ($, { rowId }) =>
        rowId === $.model.minimapHover ? $ : $.evolve({ minimapHover: rowId }),
      SteppedMinimapTurn: ($, { rowId }) =>
        $.evolve({ minimapHover: rowId }).run(
          HtmlCommand.focus(MinimapStripRef.at(rowId), () => Component.noop),
        ),
      SelectedMinimapTurn: ($, { rowId }) =>
        $.evolve({ scrollRequest: ({ nonce }) => ({ rowId, nonce: nonce + 1 }) }),
      SucceededRewind: ($, { text, restore, context, replyTo }) =>
        text.length === 0 && restore.length === 0 && replyTo === null
          ? $
          : askComposer(
              $,
              ComposerAsk.Insert({
                text,
                ...(restore.length > 0 ? { restore } : {}),
                ...(context.length > 0 ? { context } : {}),
                ...(replyTo === null ? {} : { replyTo }),
              }),
            ),
      RequestedPreviewMedia: ($, { path, kind, lookup }) =>
        $.props.cwd.length === 0
          ? $.run(previewMedia($.props, path, kind))
          : $.run(
              FindChatFileLink.make({
                environmentId: $.props.environmentId,
                threadId: $.props.threadId,
                cwd: $.props.cwd,
                lookupPath: lookup.path,
                ...replyDirectories(
                  snapshotOf($.queries.thread)?.detail.items ?? [],
                  lookup.rowId,
                  $.props.cwd,
                ),
                ...citingReply(
                  snapshotOf($.queries.thread),
                  Option.getOrNull(AsyncResult.value($.queries.config))?.shellThreadFamilies,
                  lookup.rowId,
                ),
              }).pipe(
                Command.map((found) =>
                  ThreadViewMessage.FoundPreviewMedia({ path: found ?? path, kind }),
                ),
              ),
            ),
      FoundPreviewMedia: ($, { path, kind }) => $.run(previewMedia($.props, path, kind)),
      RequestedOpenFileInPanel: ($, { path: written, line, directory, lookup, link }) => {
        const path = panelPathOf(written, $.props.cwd);
        return lookup !== undefined && $.props.cwd.length > 0
          ? $.run(
              FindChatFileLink.make({
                environmentId: $.props.environmentId,
                threadId: $.props.threadId,
                cwd: $.props.cwd,
                lookupPath: lookup.path,
                ...replyDirectories(
                  snapshotOf($.queries.thread)?.detail.items ?? [],
                  lookup.rowId,
                  $.props.cwd,
                ),
                ...citingReply(
                  snapshotOf($.queries.thread),
                  Option.getOrNull(AsyncResult.value($.queries.config))?.shellThreadFamilies,
                  lookup.rowId,
                ),
              }).pipe(
                Command.map((found) =>
                  ThreadViewMessage.RequestedOpenFileInPanel({
                    path: found ?? path,
                    line,
                    ...(link === true ? { link } : {}),
                  }),
                ),
              ),
            )
          : link === true &&
              directory !== true &&
              opensFileLinksInDialog($.props, $.queries.settings, path)
            ? $.evolve({
                fileDialog: { path, line, reveal: ($.model.fileDialog?.reveal ?? 0) + 1 },
              }).run(
                ...(line > 0
                  ? [
                      ForgetFileReveal.make({
                        key: filePositionKey(
                          $.props.environmentId,
                          $.props.threadId,
                          $.props.cwd,
                          path,
                        ),
                      }),
                    ]
                  : []),
              )
            : askPanel(
                $,
                PanelAsk.OpenFile({ path, line, ...(directory === true ? { directory } : {}) }),
                $.props.diffPanelOpen,
              );
      },
      ClosedFileDialog: ($) => $.evolve({ fileDialog: null }),
      SettledFileDialogReveal: ($, { line }) => {
        const file = $.model.fileDialog;
        return file === null || file.line !== line
          ? $
          : $.evolve({ fileDialog: { ...file, line: 0 } });
      },
      PressedFileDialogOpenInPanel: ($) => {
        const file = $.model.fileDialog;
        if (file === null) return $;
        // The panel remembers its own Markdown view; it keeps the one being read.
        const keep = isMarkdownPath(file.path) ? [keepDialogMarkdownView()] : [];
        return askPanel(
          $.evolve({ fileDialog: null }).run(...keep),
          PanelAsk.OpenFile({ path: file.path, line: file.line }),
          $.props.diffPanelOpen,
        );
      },
      // Anything the dialog opens in the side panel would land behind it, so it gives way.
      RequestedFileDialogFolder: ($, { path }) =>
        askPanel(
          $.evolve({ fileDialog: null }),
          PanelAsk.OpenFile({ path, line: 1, directory: true }),
          $.props.diffPanelOpen,
        ),
      RequestedOpenInDiff: ($, { path, scope }) =>
        askPanel($, PanelAsk.RevealDiff({ path, scope }), $.props.diffPanelOpen),
      RequestedToolCallDiffInPanel: ($, { itemId, path }) =>
        askPanel(
          $,
          PanelAsk.RevealDiff({ path, scope: `tool-call:${itemId}` }),
          $.props.diffPanelOpen,
        ),
      RequestedOpenPreviewInPanel: ($, { tabId }) =>
        askPanel($, PanelAsk.OpenPreviewTab({ tabId }), $.props.diffPanelOpen),
      RequestedOpenAttachment: ($, { attachment }) =>
        askPanel($, PanelAsk.OpenAttachment({ attachment }), $.props.diffPanelOpen),
      CitedSelection: ($, { citation }) =>
        $.run(DeliverCitation.make({ threadId: $.props.threadId, citation })),
      AskedSelectionInSideChat: ($, { citation }) => {
        const snapshot = snapshotOf($.queries.thread);
        if (
          $.model.sideChatStarting ||
          !selectionStartsSideChats(
            snapshot?.meta ?? null,
            $.model,
            $.queries,
            messagesFor($.reads.i18n.locale),
          )
        ) {
          return $;
        }
        const detail = snapshot?.detail ?? null;
        const held = appliedHeldModel($.model.heldModel, snapshot, $.props.fallbackThread);
        return $.evolve({ sideChatStarting: true, actionError: null }).run(
          StartSideChatDraft.make({
            environmentId: $.props.environmentId,
            threadId: $.props.threadId,
            runtimeMode: runtimeModeOf(detail?.runtimeMode ?? $.props.fallbackThread?.runtimeMode),
            draft: formatAssistantCitationForComposer(citation),
            model:
              held ??
              (detail === null
                ? null
                : {
                    provider: detail.provider,
                    model: detail.model,
                    ...(detail.modelOptions === undefined ? {} : { options: detail.modelOptions }),
                  }),
          }),
        );
      },
      FailedStartSideChat: ($, { message }) =>
        $.evolve({ sideChatStarting: false, actionError: message }),
      RequestedForkLatest: ($, { expected, rangeStart, rangeEnd }) =>
        resolveForkRequest(
          $.evolve({
            forkRequest: { expected, rangeStart, rangeEnd, state: "pending", cursor: null },
          }),
          snapshotOf($.queries.thread),
          $.props,
          messagesFor($.reads.i18n.locale),
        ),
      LoadedForkPage: ($, { failed }) => {
        const request = $.model.forkRequest;
        if (request?.state !== "loading") return $;
        return failed
          ? forkUnavailable($.evolve({ forkRequest: null }), messagesFor($.reads.i18n.locale))
          : resolveForkRequest(
              $.evolve({ forkRequest: { ...request, state: "paged" } }),
              snapshotOf($.queries.thread),
              $.props,
              messagesFor($.reads.i18n.locale),
            );
      },
      LoadedCitedPage: ($, { nonce, failed }) =>
        $.model.citationReveal?.nonce !== nonce || $.model.citationReveal.state !== "loading"
          ? $
          : failed
            ? $.evolve({
                citationReveal: null,
                actionError: messagesFor($.reads.i18n.locale)(
                  msg("Could not open the cited response"),
                ),
              })
            : revealCitation(
                $.evolve({ citationReveal: { ...$.model.citationReveal, state: "paged" } }),
                snapshotOf($.queries.thread),
                $.props,
                messagesFor($.reads.i18n.locale),
              ),
      ReceivedCitationLocation: ($, { pathname, hash }) => {
        const citation = citationFromHash(hash);
        const ownPath = threadPath($.props.environmentId, $.props.threadId);
        if (citation === null || citation.environmentId !== $.props.environmentId) {
          return $.model.citationReveal === null ? $ : $.evolve({ citationReveal: null });
        }
        if (pathname !== ownPath) return $;
        // Only a side chat's redirect lands here with another thread's quote: open it in its tab.
        if (citation.threadId !== $.props.threadId) {
          return askSideChat($.evolve({ citationReveal: null }), citation.threadId, $.props);
        }
        return revealCitation(
          $.evolve({
            citationReveal: {
              href: formatAssistantCitationHref(citation),
              messageId: citation.messageId,
              nonce: ($.model.citationReveal?.nonce ?? 0) + 1,
              state: "pending",
              attempts: 0,
              folds: Number.POSITIVE_INFINITY,
            },
          }),
          snapshotOf($.queries.thread),
          $.props,
          messagesFor($.reads.i18n.locale),
        );
      },
      RequestedComposerInsert: ($, { text }) => askComposer($, ComposerAsk.Insert({ text })),
      PressedUseArtifactTemplate: ($, { template }) =>
        askComposer($, ComposerAsk.UseArtifactTemplate({ template })),
      RequestedComposerReply: ($, { citation, itemId, subagents }) =>
        askComposer($, ComposerAsk.ReplyTo({ citation, itemId, subagents })),
      EnteredFileDrop: ($) => ($.model.fileDragActive ? $ : $.evolve({ fileDragActive: true })),
      LeftFileDrop: ($) => ($.model.fileDragActive ? $.evolve({ fileDragActive: false }) : $),
      DroppedFiles: ($, { files }) =>
        askComposer($.evolve({ fileDragActive: false }), ComposerAsk.Attach({ files })),
      PastedOutsideComposer: ($, { text }) =>
        askComposer($, ComposerAsk.PasteAtEnd({ text, asText: false })),
      PastedEmptyOutsideComposer: ($) => $.run(TakeWslImagePaste.make({})),
      RequestedComposerThreadMention: ($, { threadId, title }) =>
        askComposer($, ComposerAsk.Insert({ text: "", thread: { threadId, title } })),
      PressedOpenChanges: ($, { repositoryPath, scope }) =>
        askPanel(
          $,
          PanelAsk.OpenChanges({ checkout: { repositoryPath, scope } }),
          $.props.diffPanelOpen,
        ),
      PressedLinkedItemsChip: ($) =>
        askPanel($, PanelAsk.OpenSurface({ kind: "pullRequests" }), $.props.diffPanelOpen),
      PressedOpenSubagentsPanel: ($) =>
        askPanel(
          $,
          PanelAsk.ToggleSubagents({ show: !$.props.diffPanelOpen }),
          $.props.diffPanelOpen,
        ),
      RequestedOpenChangeRequest: ($, { url, ask, external }) => {
        const pullRequestsInApp = Option.match(AsyncResult.value($.queries.settings), {
          onNone: () => true,
          onSome: (settings) => settings.pullRequestLinksOpenInApp,
        });
        const issuesSupported = Option.exists(
          AsyncResult.value($.queries.config),
          (config) => config.environment.capabilities.issues === true,
        );
        if (external) return $.run(OpenExternal.make({ url }));
        if (ask === null) {
          return $.run(
            ResolveChangeRequestLink.make({
              url,
              environmentId: $.props.environmentId,
              threadId: $.props.threadId,
              pullRequestsInApp,
              issuesSupported,
            }).pipe(
              Command.map((resolution) =>
                ThreadViewMessage.ResolvedChangeRequestLink({ resolution }),
              ),
            ),
          );
        }
        const inApp = ask._tag === "OpenIssue" ? issuesSupported : pullRequestsInApp;
        return inApp ? askPanel($, ask, $.props.diffPanelOpen) : $.run(OpenExternal.make({ url }));
      },
      ResolvedChangeRequestLink: ($, { resolution }) => {
        switch (resolution._tag) {
          case "Done":
            return $.model;
          case "Ask":
            return askPanel($, resolution.ask, $.props.diffPanelOpen);
          case "Commit": {
            // The panel stays as it is until the lookup answers; a panel action meanwhile cancels.
            const seq = $.model.requestSeq + 1;
            const token = `${$.props.threadId}:${seq}`;
            const panelOpen = $.props.diffPanelOpen;
            return $.evolve({
              requestSeq: seq,
              pendingCommitLink: { ...resolution, token, panelOpen },
              ...(panelOpen
                ? { panelRequest: { seq, ask: PanelAsk.MarkLinkOpen({ token }) } }
                : {}),
            }).run(
              LookupCommitLink.make({ cwd: resolution.cwd, sha: resolution.sha }).pipe(
                Command.map((found) => ThreadViewMessage.LookedUpCommitLink({ token, found })),
              ),
            );
          }
        }
      },
      LookedUpCommitLink: ($, { token, found }) => {
        const pending = $.model.pendingCommitLink ?? null;
        if (pending === null || pending.token !== token) return $.model;
        const cleared = $.evolve({ pendingCommitLink: null });
        // Opening or closing the panel while the lookup ran cancels the link, as apps/web's.
        if (found === null || pending.panelOpen !== $.props.diffPanelOpen) return cleared;
        const ask = commitLinkAsk(pending, found);
        return ask === null
          ? cleared.run(
              OpenUnavailableCommitLink.make({ url: pending.url, locale: $.reads.i18n.locale }),
            )
          : askPanel(cleared, ask, $.props.diffPanelOpen);
      },
      PressedSideChat: ($, { threadId }) => askSideChat($, threadId, $.props),
      StartedSideChat: ($, { threadId }) =>
        askSideChat(
          $.model.sideChatStarting ? $.evolve({ sideChatStarting: false }) : $,
          threadId,
          $.props,
        ),
      ReceivedFavicon: ($, { url }) => $.evolve({ faviconUrl: url }),
      ReceivedParentTitle: ($, { title }) => $.evolve({ parentTitle: title }),
      ReceivedContextTitle: ($, { title }) => $.evolve({ contextTitle: title }),
      // apps/web's revisioned git status: the agent may have changed the checkout since its read.
      ObservedProactiveRun: ($, { running, runId }) =>
        running
          ? $.evolve({
              proactiveRun: {
                runId,
                panelOpen: $.props.diffPanelOpen,
                activeId: savedPanelActiveId($.props),
              },
              ...($.model.proactiveRun?.runId === runId
                ? {}
                : { proactivePanelSeen: panelNow($.props) }),
            })
          : offerTurnDiff($.evolve({}), $.props, runId),
      OfferedProactivePullRequests: ($, { key, links }) =>
        offerPullRequests($.evolve({}), $.props, key, links),
      ObservedProactiveSubagents: ($, { key, activeKey }) =>
        offerSubagents($.evolve({}), $.props, key, activeKey),
      ChangedWorkspaceRevision: ($, { cwd, revision }) => {
        const read = $.model.statusRead;
        const moved = read !== null && read.cwd === cwd && read.revision !== revision;
        const next = $.evolve({ statusRead: { cwd, revision } });
        return moved && revision !== null ? next.run(RefreshCheckoutStatus.make({ cwd })) : next;
      },
      // apps/web onOpenRelatedThread: the thread's shell says whether it opens as a side thread.
      PressedOpenThread: ($, { threadId }) =>
        $.run(
          ResolveRelatedThread.make({
            threadId,
            shellOmitsChildren:
              Option.getOrNull(AsyncResult.value($.queries.config))?.shellThreadFamilies === true,
          }),
        ),
      // Waiting for a new thread's shell takes a moment; a thread no longer showing stays put.
      ResolvedRelatedThread: ($, { threadId, open }) => {
        if ($.props.onScreen === false) return $;
        if (open === "gone") {
          const m = messagesFor($.reads.i18n.locale);
          return $.send(
            Toast.Owner,
            Toast.add({
              id: "related-thread-gone",
              variant: "info",
              title: m(msg("This thread is no longer available")),
            }),
          );
        }
        return open === "side"
          ? openSideThread($, threadId, "primary")
          : $.emit(ThreadViewEvents.RequestedOpenThread({ threadId }));
      },
      PressedOpenSideThread: ($, { threadId, intent }) =>
        openSideThread($, threadId, intent ?? "primary"),
      PressedOpenLinkedThread: ($, { target, intent }) =>
        resolveSideThreadOpenTarget({
          preference: sideThreadPreference($.queries.settings),
          intent,
          panelAvailable: true,
        }) === "panel"
          ? askPanel($, PanelAsk.OpenLinkedThread({ target }), $.props.diffPanelOpen)
          : $.run(
              Router.push(
                AppRoute,
                AppRoute.LinkedThread({
                  params: {
                    viaEnvironmentId: target.viaEnvironmentId,
                    linkedEnvironmentId: target.environmentId,
                    linkedThreadId: target.threadId,
                  },
                }),
              ).pipe(Command.asNoop),
            ),
      PressedResolveGuestMessage: ($, { guestMessageId, decision }) =>
        $.run(
          GuestShareAction.make({
            threadId: $.props.threadId,
            guestMessageId,
            decision,
            shareId: null,
          }),
        ),
      PressedStopGuestShare: ($, { shareId }) =>
        $.run(
          GuestShareAction.make({
            threadId: $.props.threadId,
            guestMessageId: null,
            decision: "close",
            shareId,
          }),
        ),
      // apps/web StopSharingButton.
      FailedStopGuestShare: ($) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "stop-guest-share",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Could not stop sharing")),
          }),
        ),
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
      PressedSendQueuedNow: ($, { runId }) => {
        const snapshot = snapshotOf($.queries.thread);
        const queued = snapshot?.meta.queued.find((entry) => entry.runId === runId);
        if (queued === undefined || queued.send === null) return $;
        if (missingWorkspaceOf($.model, snapshot, $.props) !== null) return $;
        return $.run(
          UpdateQueuedRun.make({
            threadId: $.props.threadId,
            runId,
            action: "start",
            text: "",
            ...(queued.targetRunId === null ? {} : { targetRunId: queued.targetRunId }),
            ...(queued.targetAttemptId === null ? {} : { targetAttemptId: queued.targetAttemptId }),
          }),
        );
      },
      PressedSendFirstQueued: ($) => {
        const snapshot = snapshotOf($.queries.thread);
        const first = snapshot?.meta.queued[0];
        // apps/web keeps the chord without sending a message that is being edited.
        if (first === undefined || first.send === null) return $;
        if (first.runId === $.model.editingQueuedRunId) return $;
        if (missingWorkspaceOf($.model, snapshot, $.props) !== null) return $;
        return $.run(
          UpdateQueuedRun.make({
            threadId: $.props.threadId,
            runId: first.runId,
            action: "start",
            text: "",
            ...(first.targetRunId === null ? {} : { targetRunId: first.targetRunId }),
            ...(first.targetAttemptId === null ? {} : { targetAttemptId: first.targetAttemptId }),
          }),
        );
      },
      PressedEditNewestQueued: ($) => {
        const newest = snapshotOf($.queries.thread)?.meta.queued.findLast(
          (entry) => entry.editable,
        );
        return newest === undefined || otherQueuedEditOpen($.model.editingQueuedRunId, newest.runId)
          ? $
          : $.evolve({ editingQueuedRunId: newest.runId, showAllQueued: true }).run(
              LoadQueuedEdit.make({
                threadId: $.props.threadId,
                runId: newest.runId,
                text: newest.text,
                environmentId: $.props.environmentId,
              }),
            );
      },
      ToggledShowAllQueued: ($) => $.evolve({ showAllQueued: (value) => !value }),
      PressedEditQueued: ($, { runId, text }) =>
        otherQueuedEditOpen($.model.editingQueuedRunId, runId)
          ? $
          : $.evolve({ editingQueuedRunId: runId }).run(
              LoadQueuedEdit.make({
                threadId: $.props.threadId,
                runId,
                text,
                environmentId: $.props.environmentId,
              }),
            ),
      LoadedQueuedEdit: ($, { runId, attachments, previews, ...loaded }) =>
        $.model.editingQueuedRunId !== runId
          ? $
          : askComposer(
              $,
              ComposerAsk.Replace({
                id: runId,
                ...loaded,
                ...(attachments === null ? {} : { attachments, previews }),
              }),
            ),
      SubmittedQueuedEdit: (
        $,
        { id, text, existing, attachments, threadMentions, annotations, replyTo },
      ) => {
        const runId = $.model.editingQueuedRunId;
        const trimmed = text.trim();
        const done = $.evolve({ editingQueuedRunId: null });
        if (runId === null || runId !== id) return done;
        if (existing === null && trimmed.length === 0) return done;
        return done.run(
          UpdateQueuedRun.make({
            threadId: $.props.threadId,
            runId,
            action: "edit",
            text: trimmed,
            ...(existing === null
              ? {}
              : {
                  edit: {
                    environmentId: $.props.environmentId,
                    existing,
                    attachments,
                    threadMentions,
                    annotations,
                    ...(replyTo === undefined ? {} : { replyTo }),
                  },
                }),
          }),
        );
      },
      CancelledQueuedEdit: ($) => $.evolve({ editingQueuedRunId: null }),
      PressedResumeQueue: ($) =>
        missingWorkspaceOf($.model, snapshotOf($.queries.thread), $.props) !== null
          ? $
          : $.run(
              UpdateQueuedRun.make({
                threadId: $.props.threadId,
                runId: null,
                action: "resume",
                text: "",
              }),
            ),
      PressedMoveWorkspace: ($, { mode }) =>
        $.emit(ThreadViewEvents.RequestedMoveThreadWorkspace({ mode })),
      PressedCheckWorkspace: ($) => $.evolve({ workspaceCheckNonce: (nonce) => nonce + 1 }),
      CheckedWorkspace: ($, { key, state }) => $.evolve({ workspaceCheck: { key, state } }),
      ReceivedWorkspaceAccess: ($, { canMove, scratchRoot }) =>
        $.evolve({ workspaceAccess: { canMove, scratchRoot } }),
      PressedScrollToBottom: ($) =>
        $.evolve({ scrollRequest: scrollToEnd, followRelease: "following", anchor: null }),
      ChangedShortcutContext: ($, { values }) => $.evolve({ shortcutContext: values }),
      ReceivedSettingsWriteAccess: ($, { granted }) => $.evolve({ settingsWriteGranted: granted }),
      ReceivedOperateAccess: ($, { granted }) => {
        const step = $.evolve({ operateGranted: granted });
        // apps/web ChatHeader: losing the scope ends a rename.
        return granted ? step : step.evolve({ isRenamingTitle: false });
      },
      PressedStartRename: ($) => startRename($, snapshotOf($.queries.thread)?.detail.title ?? ""),
      UpdatedTitleDraft: ($, { value }) => $.evolve({ titleDraft: value }),
      // apps/web ChatHeader commitRename: an empty title is refused, an unchanged one is left.
      SubmittedRename: ($, { fromKey }) => {
        if (!$.model.isRenamingTitle) return $;
        const nextTitle = $.model.titleDraft.trim();
        const ended = $.evolve({ isRenamingTitle: false });
        const closed =
          fromKey === true
            ? ended.run(
                HtmlCommand.focus(TitleButton, () => Component.noop, { preventScroll: true }),
              )
            : ended;
        if (nextTitle.length === 0) {
          const m = messagesFor($.reads.i18n.locale);
          return closed.send(
            Toast.Owner,
            Toast.add({
              id: "thread-rename",
              variant: "warning",
              title: m(msg("Thread title cannot be empty")),
            }),
          );
        }
        const current =
          snapshotOf($.queries.thread)?.detail.title ?? $.props.fallbackThread?.title ?? null;
        if (nextTitle === current) return closed;
        return closed.run(RenameThread.make({ threadId: $.props.threadId, title: nextTitle }));
      },
      FailedRename: ($, { message }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "thread-rename",
            variant: "error",
            title: m(msg("Failed to rename thread")),
            description: message,
          }),
        );
      },
      // Focus goes to the pressed button, so the title button does not take it back.
      PressedHeaderButtonWhileRenaming: ($) => $.evolve({ isRenamingTitle: false }),
      CancelledRename: ($) =>
        $.evolve({ isRenamingTitle: false }).run(
          HtmlCommand.focus(TitleButton, () => Component.noop, { preventScroll: true }),
        ),
      PressedToggleDiffPanel: ($) =>
        $.props.diffPanelOpen
          ? $.emit(ThreadViewEvents.RequestedToggleDiffPanel({}))
          : askPanel($, PanelAsk.Focus(), false),
      // One player floats per thread, as apps/web's: a browser takes a device's place.
      RequestedFloatPreview: ($, { tabId }) =>
        $.evolve({ floatingPreviewTabId: tabId, floatingPreviewThreadId: null })
          .run(...closingFloatingDevice($.props, $.model))
          .emit(ThreadViewEvents.RequestedToggleDiffPanel({})),
      RevealedPreviewTab: ($, { tabId, force, known }) => {
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        const action = revealAction({
          autoShow:
            settings?.browserAutoShowFloatingPreview ?? DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW,
          force,
          inPanel: known && savedPanelTabIds($.props).includes(`browser:${tabId}`),
          panelOpen: $.props.diffPanelOpen,
        });
        // The panel shows the tab, so it does not float too.
        if (action === "show-panel") {
          return askPanel(
            $.model.floatingPreviewTabId === tabId ? $.evolve({ floatingPreviewTabId: null }) : $,
            PanelAsk.ShowPreviewTab({ tabId }),
            $.props.diffPanelOpen,
          );
        }
        return action === "float"
          ? $.evolve({ floatingPreviewTabId: tabId, floatingPreviewThreadId: null }).run(
              ...closingFloatingDevice($.props, $.model),
            )
          : $;
      },
      // apps/web revealServerTabs for a thread this one's panel hosts: that panel cannot hold
      // another thread's browser, so the tab floats over this chat.
      RevealedPanelThreadPreviewTab: ($, { threadId, tabId, force }) => {
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        const autoShow =
          settings?.browserAutoShowFloatingPreview ?? DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW;
        return autoShow || force
          ? $.evolve({ floatingPreviewTabId: tabId, floatingPreviewThreadId: threadId }).run(
              ...closingFloatingDevice($.props, $.model),
            )
          : $;
      },
      ChangedFloatingDevice: ($, { target }) =>
        target === null
          ? $.evolve({ floatingDevice: null })
          : $.evolve({ floatingDevice: target, floatingPreviewTabId: null }),
      ClosedFloatingDevice: ($) =>
        $.evolve({ floatingDevice: null }).run(...closingFloatingDevice($.props, $.model)),
      // apps/web's openInPanel: the float closes and the device opens as the user's own tab.
      ExpandedFloatingDevice: ($) => {
        const target = $.model.floatingDevice;
        if (target === null) return $;
        const step = $.evolve({ floatingDevice: null }).run(
          ExpandFloatingDevice.make({ threadKey: threadKeyOf($.props), target }),
        );
        return $.props.diffPanelOpen
          ? step
          : step.emit(ThreadViewEvents.RequestedToggleDiffPanel({}));
      },
      ClosedFloatingPreview: ($) =>
        $.evolve({ floatingPreviewTabId: null, floatingPreviewThreadId: null }),
      // A closed popup's opener, still open, floats in its place, as in apps/web, unless the
      // open panel already shows it.
      EndedFloatingPreview: ($, { openerTabId }) =>
        $.evolve({
          floatingPreviewTabId:
            openerTabId !== null &&
            $.model.floatingPreviewThreadId === null &&
            $.props.diffPanelOpen &&
            savedPanelActiveId($.props) === `browser:${openerTabId}`
              ? null
              : openerTabId,
        }),
      PanelShowedPreviewTab: ($, { tabId }) =>
        $.model.floatingPreviewTabId === tabId ? $.evolve({ floatingPreviewTabId: null }) : $,
      ExpandedFloatingPreview: ($) => {
        const step = $.evolve({ floatingPreviewTabId: null });
        return $.props.diffPanelOpen
          ? step
          : step.emit(ThreadViewEvents.RequestedToggleDiffPanel({}));
      },
      // apps/web's onToggleDiff: the Diff tab, or close the panel when it is in front.
      PressedToggleDiff: ($) =>
        askPanel($, PanelAsk.ToggleDiff({ show: !$.props.diffPanelOpen }), $.props.diffPanelOpen),
      PressedToggleTerminal: ($) =>
        $.evolve({ revealTerminalId: null }).emit(ThreadViewEvents.RequestedToggleTerminal()),
      FailedAction: ($, { message }) => $.evolve({ actionError: message }),
      // apps/web's stacked thread toast: shown in this thread, whose owner gives it the actions.
      RefusedQueuedSkill: ($, { runId, targetRunId, attemptId, title, description }) => {
        const threadKey = threadKeyOf($.props);
        return $.send(
          Toast.ScopedOwner,
          Toast.addScoped(threadKey, {
            id: queuedSkillRestartToastId({ threadKey, runId, targetRunId, attemptId }),
            variant: "info",
            title,
            description,
            timeout: 12_000,
          }),
        );
      },
    },
    subscriptions: ({ props, model, queries }) => {
      const snapshot = snapshotOf(queries.thread);
      const keybindings = appKeybindingsOf(props, queries);
      const onScreen = props.onScreen !== false;
      return [
        onScreen &&
          Subscription.make(`revealed-previews:${props.threadId}`, props.threadId, (threadId) =>
            agentRevealedPreviews(threadId).pipe(
              Stream.map((revealed) => ThreadViewMessage.RevealedPreviewTab(revealed)),
            ),
          ),
        // Threads this one's panel hosts, as side chats: their revealed tabs float over this chat.
        onScreen &&
          Subscription.make("panel-thread-previews", threadKeyOf(props), (key) =>
            Stream.unwrap(
              Effect.map(AtomRegistry.AtomRegistry, (registry) =>
                AtomRegistry.toStream(registry, rightPanelStoreAtom),
              ),
            ).pipe(
              Stream.map((store) =>
                (savedPanelIn(store, key)?.surfaces ?? []).flatMap((surface) =>
                  surface.kind === "thread" && surface.path !== props.threadId
                    ? [ThreadId.make(surface.path)]
                    : [],
                ),
              ),
              Stream.changesWith(
                (a, b) => a.length === b.length && a.every((id, index) => id === b[index]),
              ),
              Stream.switchMap((threadIds) =>
                Stream.mergeAll(
                  threadIds.map((threadId) =>
                    agentRevealedPreviews(threadId).pipe(
                      Stream.map((revealed) =>
                        ThreadViewMessage.RevealedPanelThreadPreviewTab({
                          threadId,
                          tabId: revealed.tabId,
                          force: revealed.force,
                        }),
                      ),
                    ),
                  ),
                  { concurrency: "unbounded" },
                ),
              ),
            ),
          ),
        onScreen &&
          Subscription.make("floating-device", threadKeyOf(props), (key) =>
            Stream.unwrap(
              Effect.map(AtomRegistry.AtomRegistry, (registry) =>
                AtomRegistry.toStream(registry, floatingDevicesAtom),
              ),
            ).pipe(
              Stream.map((floating) => floating[key] ?? null),
              Stream.changesWith((a, b) => a?.hostId === b?.hostId && a?.deviceId === b?.deviceId),
              Stream.map((target) => ThreadViewMessage.ChangedFloatingDevice({ target })),
            ),
          ),
        // apps/web keeps a thread's "never" answer for every thread on the provider.
        snapshot?.meta.resumeCompactionDismissed === true &&
          Subscription.make(
            "resume-compaction-dismissed",
            `${props.environmentId}:${snapshot.detail.provider}`,
            () =>
              Stream.fromEffect(
                resumeCompactionDismissal(props.environmentId, snapshot.detail.provider).set(true),
              ).pipe(Stream.drain),
          ),
        onScreen &&
          Subscription.make("workspace-access", props.environmentId, (environmentId) =>
            workspaceMoveAccess(environmentId).pipe(
              Stream.map((access) => ThreadViewMessage.ReceivedWorkspaceAccess(access)),
            ),
          ),
        onScreen && workspaceCheckSubscription(model, snapshot, props),
        onScreen &&
          Subscription.make("operate-access", props.environmentId, (environmentId) =>
            Stream.fromEffect(
              Environments.sessionGrantsScopeOnceConnected(
                environmentId,
                AuthOrchestrationOperateScope,
              ).pipe(Effect.map((granted) => ThreadViewMessage.ReceivedOperateAccess({ granted }))),
            ).pipe(Stream.catchCause(() => Stream.empty)),
          ),
        onScreen &&
          Subscription.make("settings-write-access", props.environmentId, (environmentId) =>
            Stream.fromEffect(
              Environments.sessionGrantsScopeOnceConnected(
                environmentId,
                AuthSettingsWriteScope,
              ).pipe(
                Effect.map((granted) => ThreadViewMessage.ReceivedSettingsWriteAccess({ granted })),
              ),
            ).pipe(Stream.catchCause(() => Stream.empty)),
          ),
        onScreen &&
          Subscription.make("shortcut-context", props.threadId, (threadId) =>
            Stream.unwrap(
              Effect.map(ThreadShortcutContext, (context) =>
                context
                  .watch(threadId)
                  .pipe(
                    Stream.map((values) => ThreadViewMessage.ChangedShortcutContext({ values })),
                  ),
              ),
            ),
          ),
        // apps/web's getShortcutContext: the chat's terminal drawer, right panel and turn, which the
        // composer's and panels' shortcuts read too.
        onScreen &&
          (() => {
            const threadId = props.threadId;
            const values = threadShortcutValues(props, snapshot);
            return Subscription.make(
              "shortcut-publish",
              `${threadId}:${shortcutValuesKey(values)}`,
              () =>
                Stream.unwrap(
                  Effect.map(ThreadShortcutContext, (context) =>
                    context.publish(threadId, "thread", values),
                  ),
                ),
            );
          })(),
        onScreen &&
          Subscription.make("citation-location", props.threadId, () =>
            (props.inPopout === true
              ? popoutCitationLocations(threadPath(props.environmentId, props.threadId))
              : citationLocations
            ).pipe(Stream.map((location) => ThreadViewMessage.ReceivedCitationLocation(location))),
          ),
        // apps/web useChatShortcuts: Mod+(Shift+)G steps an open Find wherever focus moved in the
        // chat, and macOS's Cmd+E puts text selected in this thread's timeline in Find.
        onScreen &&
          HtmlSubscription.onDocument(
            "keydown",
            (press) => {
              if ((!press.meta && !press.ctrl) || press.composing) return undefined;
              const step = model.findOpen ? findStepFromShortcut(press) : null;
              if (step === null && !isUseSelectionForFindShortcut(press)) return undefined;
              const active = focusedActiveElement();
              const inBar = active?.closest("[data-thread-find-bar]") != null;
              const context = chatShortcutContext(
                model.shortcutContext,
                null,
                threadShortcutValues(props, snapshot),
              );
              if (
                // The bar's own field steps its matches.
                (step !== null && inBar) ||
                active?.closest(
                  "[data-side-chat-pane], [data-terminal-owner], [data-preview-tab]",
                ) != null ||
                context.modelPickerOpen === true ||
                openFloatingLayer() !== null ||
                (!inBar &&
                  active?.closest('[role="search"], [role="searchbox"], input[type="search"]') !=
                    null) ||
                (press.editable && (step === null || context.composerFocus !== true))
              ) {
                return undefined;
              }
              if (step !== null) {
                return step === 1
                  ? ThreadViewMessage.PressedFindNext()
                  : ThreadViewMessage.PressedFindPrevious();
              }
              // A command bound to Cmd+E keeps the key, even one another listener runs.
              if (resolveShortcutCommand(press, { keybindings, context }) !== null)
                return undefined;
              const value = selectedTimelineText(props.threadId);
              return value === "" ? undefined : ThreadViewMessage.SelectedFindText({ value });
            },
            // Captured, as the thread's other keys have the bubbling listener.
            { preventDefault: true, capture: true },
          ),
        // Kept thread views stay bound while another is shown; only the one on screen takes the keys.
        onScreen &&
          HtmlSubscription.onDocument("keydown", (press) => {
            if (press.defaultPrevented || press.repeat || press.composing) return undefined;
            // apps/web useChatShortcuts: Escape closes find from anywhere in the thread, after
            // any open dialog or menu.
            if (model.findOpen && press.key === "Escape" && openFloatingLayer() === null) {
              return ThreadViewMessage.ToggledFind();
            }
            const command = resolveShortcutCommand(press, {
              keybindings,
              context: chatShortcutContext(
                model.shortcutContext,
                null,
                threadShortcutValues(props, snapshot),
              ),
            });
            if (command !== null && isShortcutBlockedByOpenLayer(command)) return undefined;
            switch (command) {
              case "threadPanel.toggle":
                return ThreadViewMessage.ToggledDetailsCard();
              // The main window's keys act on its own thread; a pop-out's on this one.
              case "terminal.toggle":
                return props.inPopout === true
                  ? ThreadViewMessage.PressedToggleTerminal()
                  : undefined;
              case "rightPanel.toggle":
                return props.inPopout === true
                  ? ThreadViewMessage.PressedToggleDiffPanel()
                  : undefined;
              case "diff.toggle":
                return props.inPopout === true ? ThreadViewMessage.PressedToggleDiff() : undefined;
              // apps/web: Escape stops a running turn; regenerating a title has no default key.
              case "thread.stop": {
                // apps/web: an Escape binding first closes an open dialog, menu, narrow panel or
                // full-screen app, and leaves Escape to dictation and the composer's open panels.
                if (
                  press.key === "Escape" &&
                  (openEscapeLayer() !== null ||
                    queryOnScreen("[data-mcp-app-fullscreen]") !== null ||
                    model.shortcutContext["composerTakesEscape"] === true)
                ) {
                  return undefined;
                }
                const detail = snapshot?.detail ?? null;
                if (detail === null || !isThreadActiveStatus(detail.status)) return undefined;
                // A subagent shows no composer, so no Stop to go through.
                return snapshot?.meta?.providerSubagent != null
                  ? ThreadViewMessage.RequestedStopComposer()
                  : ThreadViewMessage.PressedStopShortcut();
              }
              case "thread.regenerateTitle":
                return openFloatingLayer() !== null
                  ? undefined
                  : ThreadViewMessage.PickedThreadAction({ value: "regenerate-title" });
              default:
                return undefined;
            }
          }),
        onScreen &&
          snapshot?.meta.contextUsage?.driver === "claudeAgent" &&
          Subscription.make("idle-clock", props.threadId, () =>
            Stream.tick("1 minute").pipe(
              Stream.mapEffect(() => Clock.currentTimeMillis),
              Stream.map((now) => ThreadViewMessage.TickedClock({ now })),
            ),
          ),
        snapshot !== null &&
          Subscription.make(
            "workspace-revision",
            [
              snapshot.meta.worktreePath ?? props.fallbackThread?.worktreePath ?? props.cwd,
              snapshot.meta.workspaceRevision,
            ],
            ([cwd, revision]) =>
              cwd.length === 0
                ? Stream.empty
                : Stream.succeed(ThreadViewMessage.ChangedWorkspaceRevision({ cwd, revision })),
          ),
        props.cwd.length > 0 &&
          Subscription.make("favicon", [props.cwd, props.projectFaviconPath ?? ""], ([cwd, path]) =>
            Stream.unwrap(
              Effect.map(ThreadApi.ThreadApi, (api) =>
                api
                  .projectFavicon(cwd, path || null)
                  .pipe(Stream.map((url) => ThreadViewMessage.ReceivedFavicon({ url }))),
              ),
            ),
          ),
        // The breadcrumb names any parent; the "Context from" divider only a side chat's or subagent's.
        snapshot !== null &&
          snapshot.meta.parentThreadId !== null &&
          Subscription.make("parent-title", snapshot.meta.parentThreadId, (parentId) =>
            Stream.unwrap(
              Effect.map(ThreadApi.ThreadApi, (api) =>
                api
                  .threadTitle(parentId)
                  .pipe(Stream.map((title) => ThreadViewMessage.ReceivedParentTitle({ title }))),
              ),
            ),
          ),
        snapshot !== null &&
          snapshot.meta.parentLink === null &&
          snapshot.meta.contextThreadId != null &&
          Subscription.make("context-title", snapshot.meta.contextThreadId, (contextId) =>
            Stream.unwrap(
              Effect.map(ThreadApi.ThreadApi, (api) =>
                api
                  .threadTitle(contextId)
                  .pipe(Stream.map((title) => ThreadViewMessage.ReceivedContextTitle({ title }))),
              ),
            ),
          ),
        ...proactivePanelSubscriptions(props, queries.settings, onScreen),
        // App holds each ask until the view reports it took it, so a remount never repeats one.
        props.request != null &&
          Subscription.make(
            `request:${props.request.seq}`,
            Stream.succeed(ThreadViewMessage.ReceivedRequest(props.request)),
          ),
      ];
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      // Kept mounted under another thread: nothing it holds may act on the page.
      const hidden = h.props.onScreen === false;
      const scrollToEndSummary = scrollToEndSummaryOf(
        Option.getOrElse(AsyncResult.value(h.queries.childInputs), () => []),
        snapshotOf(h.queries.thread),
        m,
      );
      const snapshot = snapshotOf(h.queries.thread);
      const streamError = Option.getOrNull(AsyncResult.error(h.queries.thread));
      const timestampFormat = Option.getOrElse(
        Option.map(AsyncResult.value(h.queries.settings), (settings) => settings.timestampFormat),
        (): TimestampFormat => "locale",
      );
      const readAloudEnabled = Option.getOrElse(
        Option.map(
          AsyncResult.value(h.queries.settings),
          (settings) => settings.readAloud.provider !== "off",
        ),
        () => false,
      );
      const detail = snapshot?.detail ?? null;
      const heldModel = appliedHeldModel(model.heldModel, snapshot, h.props.fallbackThread);
      const unstartedModel = unstartedThreadModel(
        snapshot,
        h.props.fallbackThread,
        h.queries.config,
      );
      const composerTitle = detail?.title ?? h.props.fallbackThread?.title ?? "";
      const meta = snapshot?.meta ?? null;
      const isRunning = detail !== null && isThreadActiveStatus(detail.status);
      const derived = snapshot === null ? EMPTY_DERIVED : derivedOf(snapshot);

      const errorMessage =
        model.actionError ??
        (streamError === null ? null : T3Server.t3ServerErrorText(streamError)) ??
        meta?.rollbackFailure ??
        null;
      const busy = h.isRunning(RewindThread) || h.isRunning(ForkFromRun);
      const context = meta?.contextUsage ?? null;
      const { hasPendingApproval, isWorking } = derived;
      // As apps/web's resumeCompactionTokens: an idle Claude thread past its prompt cache life
      // compacts before the next send. The idle-compaction setting is not read here yet.
      const compactTokens =
        context !== null &&
        model.nowMs !== null &&
        !isRunning &&
        !hasPendingApproval &&
        !(meta?.queueHeld ?? false) &&
        meta?.resumeCompactionDismissed !== true &&
        shouldOfferResumeCompaction({
          provider: context.driver,
          usedTokens: context.usedTokens,
          updatedAt: context.updatedAt,
          ...(context.promptCacheTtlMs === null
            ? {}
            : { promptCacheTtlMs: context.promptCacheTtlMs }),
          now: new Date(model.nowMs).toISOString(),
        }) &&
        // apps/web's resumeCompactionPermanentlyDismissed: answered "never" on this provider.
        !isResumeCompactionDismissed(h.props.environmentId, detail?.provider ?? "claudeAgent")
          ? context.usedTokens
          : null;
      const find = findBarState(model, snapshot, findScope(h), m);
      const findActive = find.active;
      const findMatch = find.match;
      const citedRowId =
        (model.citationReveal?.state === "revealed" || model.citationReveal?.state === "shown") &&
        snapshot !== null
          ? rowOfEntry(snapshot.rows, model.citationReveal.messageId)
          : null;
      // apps/web's chat canvas: inline beside the lane while it fits, otherwise a popover.
      // The lane and a floating preview keep clear of where the inline card sits whenever it is
      // open and the canvas is wide enough, even while the preview leaves it too little height
      // and it shows as a popover (apps/web preferredDetailsCard).
      const detailsPreferred = model.detailsFits && model.detailsCardOpen;
      const inlineMode = model.detailsFits && model.detailsTall;
      const detailsInline = detailsPreferred && model.detailsTall;
      // The popover opens over the right panel too: from the sheet's own toggle at 980px and
      // narrower, as apps/web's popover nested in the sheet.
      const detailsPopover = !inlineMode && model.detailsPopoverOpen;
      const detailsOpen = detailsInline || detailsPopover;
      // The popover closes on a press outside it or Escape; inline, the toggle alone closes it.
      const inPopover = <R>(card: View.Child<ThreadViewMessage, R>) =>
        detailsPopover
          ? h.div
              .key("details-popover")
              .class("contents")
              .onMount(
                DismissDetailsPopover({}).pipe(
                  Mount.map(() => ThreadViewMessage.DismissedDetailsPopover()),
                ),
              )
              .children(card)
          : card;
      // The thread's own checkout: a worktree thread's git state is its worktree's, not the project's.
      const workspaceCwd =
        meta?.worktreePath ?? h.props.fallbackThread?.worktreePath ?? h.props.cwd;
      const missingWorkspace = missingWorkspaceOf(model, snapshot, h.props);
      // apps/web's BranchToolbar on a started thread, while Composer context is kept.
      const contextStrip =
        meta?.providerSubagent == null &&
        !hidden &&
        h.props.contextStrip != null &&
        Option.exists(
          AsyncResult.value(h.queries.settings),
          (settings) => settings.persistComposerContextStrip,
        ) &&
        ThreadContextStrip(h, {
          key: "context-strip",
          fallback: () => h.div.class("hidden"),
          props: {
            environmentId: h.props.environmentId,
            issueSummaryTrackers: Option.match(AsyncResult.value(h.queries.config), {
              onNone: () => [],
              onSome: (config) => linkedIssueSummaryTrackers(config.environment.capabilities),
            }),
            threadId: h.props.threadId,
            cwd: workspaceCwd,
            worktreePath: workspaceCwd === h.props.cwd ? null : workspaceCwd,
            ...(h.props.fallbackThread?.projectId === undefined
              ? {}
              : {
                  project: {
                    projectId: h.props.fallbackThread.projectId,
                    workspaceRoot: h.props.cwd,
                  },
                }),
            branch: h.props.fallbackThread?.branch ?? null,
            machine: h.props.contextStrip.machine,
            addToMachine: h.props.contextStrip.addToMachine ?? null,
            pullRequests: h.props.fallbackThread?.pullRequests ?? [],
            pullRequest: h.props.fallbackThread?.pullRequest ?? null,
            issues: h.props.fallbackThread?.issues ?? [],
          },
          onEmit: (event) => {
            switch (event._tag) {
              case "RequestedOpenLinkedItems":
                return ThreadViewMessage.PressedLinkedItemsChip();
              case "RequestedOpenPullRequest":
                return ThreadViewMessage.RequestedOpenChangeRequest({
                  url: event.url,
                  ask: null,
                  external: false,
                });
              case "FailedAction":
                return ThreadViewMessage.FailedAction({ message: event.message });
              case "RequestedNewThreadInClone":
                return ThreadViewMessage.StartedCloneToMachine({ project: event.project });
            }
          },
        });
      const worktreeSetup = Option.getOrNull(AsyncResult.value(h.queries.worktreeSetup));
      // apps/web MessagesTimeline: the empty state only once the timeline has nothing to show, so a
      // first send's starting row ends an otherwise empty thread.
      const timelineRows =
        snapshot === null
          ? []
          : withDispatchStartingRow(
              withFeedbackRows(
                withWorktreeSetupRows(
                  withWorkflowOpening(
                    withParentLink(snapshot, model.parentTitle, m, model.contextTitle ?? null),
                    snapshot.meta.workflowOpening,
                    h.props.threadId,
                    Option.getOrNull(AsyncResult.value(h.queries.workflowParent)),
                    m,
                  ),
                  worktreeSetup,
                ),
                h.reads.feedbackSubmissions,
                m,
              ),
              h.isRunning(SendMessage) || h.reads.directSends.length > 0
                ? dispatchStarting(
                    snapshot,
                    heldOrThreadModel(heldModel, snapshot, unstartedModel).provider,
                    h.queries.config,
                  )
                : null,
            );
      const hasRows = timelineRows.length > 0;
      // After the rows, inside the timeline's list while it has rows.
      // apps/web's held send shows as the message it will be; a queued one stays in the queue.
      const heldSends = h.reads.pendingQueued.filter((entry) => entry.held === true);
      const queuedSends = h.reads.pendingQueued.filter((entry) => entry.held !== true);
      // apps/web runIsLive: a live run's Stop is the composer's, not the work line's. A run still
      // connecting (preparing, starting or queued) counts.
      const runtimeStatus = meta?.runtimeStatus ?? null;
      const runIsLive =
        (isWorking && runtimeStatus !== "waiting") ||
        runtimeStatus === "preparing" ||
        runtimeStatus === "starting" ||
        runtimeStatus === "queued";
      const serverConfig = Option.getOrNull(AsyncResult.value(h.queries.config));
      const capabilities = serverConfig?.environment.capabilities;
      const startedProvider = meta?.startedProvider ?? null;
      // apps/web deriveLockedProvider: the session's driver, else the catalog's for its instance.
      const threadDriver =
        startedProvider === null
          ? null
          : ([
              startedProvider.sessionDriver,
              serverConfig?.providers.find(
                (provider) => provider.instanceId === startedProvider.instanceId,
              )?.driver ?? startedProvider.instanceId,
            ].find((driver) => driver != null && isProviderDriverKind(driver)) ?? null);
      const syncStatus = ThreadSyncStatus(h, {
        key: "thread-sync-status",
        props: { environmentId: h.props.environmentId, threadId: h.props.threadId },
      });
      // apps/web's pending handoff: the composer's model, on a provider that can't continue the
      // conversation in place, takes it over with the next message; `/clear` hands nothing off.
      const handoffProviders = serverConfig?.providers ?? [];
      const handoffSource = model.freshSessionArmed ? null : (meta?.pendingHandoffSource ?? null);
      const handoffTarget = {
        instanceId: heldModel?.provider ?? unstartedModel?.provider ?? detail?.provider,
        model: heldModel?.model ?? unstartedModel?.model ?? detail?.model,
      };
      const pendingHandoff =
        handoffSource === null ||
        handoffTarget.instanceId === undefined ||
        handoffTarget.model === undefined ||
        !handoffProviders.some(
          (provider) =>
            provider.instanceId === handoffTarget.instanceId &&
            provider.enabled &&
            provider.availability !== "unavailable",
        )
          ? null
          : pendingHandoffTo(
              handoffSource,
              { instanceId: handoffTarget.instanceId, model: handoffTarget.model },
              handoffProviders,
            );
      const footer = [
        // A send in flight is already taking the merged context along.
        meta?.mergeBackPending === true &&
          !h.isRunning(SendMessage) &&
          h.reads.directSends.length === 0 &&
          h.div.key("pending-merge-back").children(pendingMergeBackDivider(h, m)),
        ThreadNow(h, {
          key: "thread-now",
          props: {
            environmentId: h.props.environmentId,
            threadId: h.props.threadId,
            runIsLive,
            working: isWorking,
            canOperate: model.operateGranted !== false,
            driver: threadDriver,
            canForceStop: model.operateGranted !== false && capabilities?.threadForceStop === true,
            streamsOutput: capabilities?.commandOutputStreaming === true,
            appearance: h.props.theme,
            childInputs: Option.getOrElse(AsyncResult.value(h.queries.childInputs), () => []),
            awaitingUser: threadAwaitsUser(snapshot),
            ...(h.props.inPopout === true ? { inPopout: true } : {}),
          },
          onEmit: (event) =>
            event._tag === "FailedAction"
              ? ThreadViewMessage.FailedAction({ message: event.message })
              : event._tag === "RequestedCommand"
                ? ThreadViewMessage.RequestedThreadCommand({
                    text: event.text,
                    failureMessage: event.failureMessage,
                  })
                : event._tag === "RequestedOpenLinkedThread"
                  ? ThreadViewMessage.PressedOpenLinkedThread({
                      target: event.target,
                      intent: event.intent,
                    })
                  : event._tag === "RequestedOpenChangeRequest"
                    ? ThreadViewMessage.RequestedOpenChangeRequest(event)
                    : event.environmentId === h.props.environmentId
                      ? ThreadViewMessage.PressedOpenSideThread({ threadId: event.threadId })
                      : ThreadViewMessage.ForwardedOpenThread({
                          thread: { environmentId: event.environmentId, threadId: event.threadId },
                        }),
        }),
        ...heldSends.map((entry) => HeldMessage(h, entry)),
        meta !== null &&
          (meta.queued.length > 0 || queuedSends.length > 0) &&
          QueuedMessages(h, m, {
            meta,
            canOperate: model.operateGranted !== false,
            pending: queuedSends,
            models: modelMentionLabels(
              markdownMentionsOf(
                Option.getOrNull(AsyncResult.value(h.queries.config)),
                undefined,
                "",
              ).models,
            ),
            workspaceMissing: missingWorkspace !== null,
            showAll: model.showAllQueued,
            editingRunId: model.editingQueuedRunId,
            steerShortcut: shortcutForCommand("thread.steerQueuedMessage", {
              keybindings: appKeybindingsOf(h.props, h.queries),
              context: { terminalFocus: false },
            }),
            editShortcut: shortcutLabelForCommand("thread.editQueuedMessage", {
              keybindings: appKeybindingsOf(h.props, h.queries),
              context: { composerFocus: true },
            }),
            editBlockedReason: queuedRunEditBlockedReason(
              {
                openQuestionCount: meta.pendingQuestions.length,
                // The edited message's own row offers Cancel instead of Edit.
                otherEditOpen: model.editingQueuedRunId !== null,
              },
              m,
            ),
            on: {
              cancel: (runId) => ThreadViewMessage.PressedCancelQueued({ runId }),
              move: (runId, beforeRunId, expand) =>
                ThreadViewMessage.PressedMoveQueued({ runId, beforeRunId, expand }),
              sendNow: (runId) => ThreadViewMessage.PressedSendQueuedNow({ runId }),
              edit: (runId, text) => ThreadViewMessage.PressedEditQueued({ runId, text }),
              resume: () => ThreadViewMessage.PressedResumeQueue(),
              toggleShowAll: () => ThreadViewMessage.ToggledShowAllQueued(),
              cancelEdit: () => ThreadViewMessage.CancelledQueuedEdit(),
            },
          }),
        missingWorkspace !== null &&
          MissingWorkspaceWarning(h, m, {
            ...missingWorkspace,
            onChooseFolder: ThreadViewMessage.PressedMoveWorkspace({
              mode: missingWorkspace.changeProject ? "project-directory" : "directory",
            }),
            onContinueWithoutProject: ThreadViewMessage.PressedMoveWorkspace({ mode: "scratch" }),
            onCheck: ThreadViewMessage.PressedCheckWorkspace(),
          }),
        meta?.guestShare != null &&
          renderGuestPendingMessages(h, m, meta.guestShare, {
            threadId: h.props.threadId,
            canOperate: model.operateGranted === true,
          }),
      ];

      const root = h.div.class("flex min-h-0 min-w-0 flex-1 overflow-hidden").onMount(
        FocusOnEnter({
          onScreen: !hidden,
          reentries: model.reentries,
        }),
      );
      const content = root.children(
        h.section
          .attr("data-thread-view", "")
          .attr("data-chat-canvas", "")
          .attr("data-details-inline", detailsPreferred ? "" : undefined)
          // With TrackChatCanvas's data-canvas-fits and data-canvas-transition, the lane CSS
          // keeps clear of the card, or of a stand-in while it waits for a panel transition.
          .attr("data-details-open", model.detailsCardOpen ? "" : undefined)
          .class("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background")
          .onMount(
            TrackChatCanvas({}).pipe(Mount.map((fit) => ThreadViewMessage.ChangedCanvasFit(fit))),
          )
          .children(
            !hidden &&
              renderHeader(h, m, model, {
                projectTitle: h.props.projectTitle,
                projectIcon: h.props.projectIcon ?? null,
                projectFaviconUrl: model.faviconUrl,
                cwd: h.props.cwd,
                title: detail?.title ?? h.props.fallbackThread?.title ?? m(msg("New thread")),
                // Built only while open: each entry resolves snooze times and copy.
                menuItems: model.titleMenuOpen
                  ? threadMenuEntries(
                      h.props.fallbackThread ?? placeholderThread(detail?.title ?? ""),
                      new Date(model.nowMs ?? appClockMs(h.reads.now)),
                      m,
                      menuAccess(
                        model,
                        snapshot,
                        h.props,
                        h.queries.config,
                        appKeybindingsOf(h.props, h.queries),
                      ),
                    )
                  : [],
                parentThreadId: meta?.parentThreadId ?? null,
                parentTitle: model.parentTitle,
                linkOrigin: h.props.fallbackThread?.linkOrigin ?? null,
                detailsOpen,
                terminalOpen: h.props.terminalOpen,
                rightPanelOpen: h.props.diffPanelOpen,
                guestShare: meta?.guestShare ?? null,
                canOperate: model.operateGranted === true,
                nowMs: model.nowMs ?? appClockMs(h.reads.now),
                keybindings: appKeybindingsOf(h.props, h.queries),
              }),
            model.customSnoozeOpen &&
              CustomSnoozeDialog(h, {
                key: "custom-snooze",
                props: { openedAt: model.nowMs ?? appClockMs(h.reads.now) },
                onEmit: (event) => {
                  switch (event._tag) {
                    case "Snoozed":
                      return ThreadViewMessage.PickedCustomSnooze({
                        snoozedUntil: event.snoozedUntil,
                      });
                    case "Cancelled":
                      return ThreadViewMessage.CancelledCustomSnooze();
                    case "RequestedSnoozeOptions":
                      return ThreadViewMessage.PressedSnoozeOptions();
                  }
                },
              }),
            model.fileDialog !== null &&
              h.props.cwd.length > 0 &&
              FileLinkDialog(h, m, {
                file: model.fileDialog,
                environmentId: h.props.environmentId,
                threadId: h.props.threadId,
                cwd: h.props.cwd,
                projectName: h.props.projectTitle,
                theme: h.props.theme,
                editor: model.editor,
                keybindings: appKeybindingsOf(h.props, h.queries),
                onClose: () => ThreadViewMessage.ClosedFileDialog(),
                openInPanel: ThreadViewMessage.PressedFileDialogOpenInPanel(),
                onEvent: (event) => {
                  switch (event._tag) {
                    case "RequestedOpenFile":
                      return ThreadViewMessage.RequestedOpenFileInPanel({
                        path: event.path,
                        line: 0,
                        link: true,
                      });
                    case "RequestedRevealFolder":
                      return ThreadViewMessage.RequestedFileDialogFolder({
                        path: event.path || ".",
                      });
                    case "RequestedMention":
                      return ThreadViewMessage.RequestedComposerInsert({
                        text: serializeComposerFileLink(event.path),
                      });
                    // apps/web: the quote lands in the message box, so the dialog over it closes.
                    case "QuotedSelection":
                      return ThreadViewMessage.ClosedFileDialog();
                    case "SettledReveal":
                      return ThreadViewMessage.SettledFileDialogReveal({ line: event.line });
                  }
                  return undefined;
                },
              }),
            ConfirmDialog.Root(h, {
              m,
              state: model.confirmingDelete,
              onConfirm: ThreadViewMessage.ConfirmedDeleteThread(),
              onCancel: ThreadViewMessage.CancelledDeleteThread(),
            }),
            ConfirmDialog.Root(h, {
              m,
              key: "confirm-branch-restore",
              state: model.confirmingBranchRestore,
              onConfirm: ThreadViewMessage.ConfirmedRestoreBranch(),
              onCancel: ThreadViewMessage.CancelledRestoreBranch(),
            }),
            ConfirmDialog.Root(h, {
              m,
              key: "confirm-archive",
              state: model.confirmingArchive,
              onConfirm: ThreadViewMessage.ConfirmedArchiveThread(),
              onCancel: ThreadViewMessage.CancelledArchiveThread(),
            }),
            ConfirmDialog.Root(h, {
              m,
              key: "confirm-unpin",
              state: model.confirmingUnpin,
              onConfirm: ThreadViewMessage.ConfirmedUnpinThread(),
              onCancel: ThreadViewMessage.CancelledUnpinThread(),
            }),
            snapshot !== null &&
              renderMinimap(h, snapshot.rows, m, {
                hoverRowId: model.minimapHover,
                currentRowId: minimapTurnAt(snapshot.rows, model.firstVisibleRowId),
                models: () =>
                  markdownMentionsOf(
                    Option.getOrNull(AsyncResult.value(h.queries.config)),
                    undefined,
                    "",
                  ).models,
              }),

            // Mounted only while this thread is on screen so hidden kept threads don't retain
            // 14 details-card queries, observers, and tooltips in the background.
            !hidden &&
              detailsOpen &&
              snapshot !== null &&
              workspaceCwd.length > 0 &&
              inPopover(
                ThreadDetailsCard(h, {
                  key: workspaceCwd,
                  props: {
                    ...(hidden ? { onScreen: false } : {}),
                    threadId: h.props.threadId,
                    environmentId: h.props.environmentId,
                    cwd: workspaceCwd,
                    environmentLabel:
                      h.props.environmentLabel ?? m(msg({ context: "machine location" })`Local`),
                    scripts: h.props.scripts ?? [],
                    belowFind: model.findOpen,
                    ...(detailsPopover ? { popover: true } : {}),
                    branch: h.props.fallbackThread?.branch ?? null,
                    worktreePath: workspaceCwd === h.props.cwd ? null : workspaceCwd,
                    workspaceRevision: snapshot.meta.workspaceRevision,
                    ...(pendingHandoff !== null ? { handoffPending: true } : {}),
                  },
                  onEmit: (event) => {
                    switch (event._tag) {
                      case "RequestedOpenChanges":
                        return ThreadViewMessage.PressedOpenChanges({
                          repositoryPath: event.repositoryPath,
                          scope: event.scope,
                        });
                      case "RequestedRunScript":
                        return ThreadViewMessage.PressedRunScript({ command: event.command });
                      case "RequestedOpenThread":
                        return ThreadViewMessage.PressedOpenThread({ threadId: event.threadId });
                      case "RequestedOpenRemoteThread":
                        return ThreadViewMessage.ForwardedOpenThread({
                          thread: { environmentId: event.environmentId, threadId: event.threadId },
                        });
                      // apps/web opens a remote task read through the link in the panel.
                      case "RequestedOpenLinkedThread":
                        return ThreadViewMessage.PressedOpenLinkedThread({
                          target: event.target,
                          intent: "panel",
                        });
                      case "RequestedOpenSideChat":
                        return ThreadViewMessage.PressedSideChat({ threadId: event.threadId });
                      case "RequestedOpenSubagentsPanel":
                        return ThreadViewMessage.PressedOpenSubagentsPanel();
                      case "RequestedShowPreview":
                        return ThreadViewMessage.RequestedShowPreview({ tabId: event.tabId });
                      case "RequestedOpenChangeRequest":
                        return ThreadViewMessage.RequestedOpenChangeRequest(event);
                      case "FailedAction":
                        return ThreadViewMessage.FailedAction({ message: event.message });
                      case "RequestedComposerInsert":
                        return ThreadViewMessage.RequestedComposerInsert({ text: event.text });
                    }
                  },
                }),
              ),

            model.findOpen &&
              FindBar(h, m, {
                query: model.findQuery,
                state: { ...find, busy: find.searching || find.counting },
                announcement: model.findAnnouncement,
                input: FindInput,
                // Under the 52px header, where apps/web's canvas puts it at top-3.
                className:
                  "absolute top-[64px] right-3 w-[min(var(--thread-details-panel-width),calc(100%-1.5rem))]",
                on: {
                  changed: (value) => ThreadViewMessage.UpdatedFindQuery({ value }),
                  next: ThreadViewMessage.PressedFindNext(),
                  previous: ThreadViewMessage.PressedFindPrevious(),
                  escape: ThreadViewMessage.ToggledFind(),
                  close: ThreadViewMessage.PressedCloseFind(),
                  retry: ThreadViewMessage.PressedRetryFind(),
                },
              }),

            errorMessage !== null &&
              Alert(h, { variant: "error", size: "sm" })
                .class("mx-5 mb-2 flex items-center justify-between gap-2")
                .children(
                  h.span.class("min-w-0 break-words").children(errorMessage),
                  model.actionError !== null
                    ? Button(h, {
                        variant: "ghost-destructive",
                        size: "icon-micro",
                        onPress: ThreadViewMessage.DismissedErrors(),
                      })
                        .attr("aria-label", m(msg("Dismiss error")))
                        .children(Icons.x(h, 12))
                    : streamError !== null &&
                        Button(h, {
                          variant: "ghost-destructive",
                          size: "xs",
                          disabled: h.isRunning(RetryThreadStream),
                          onPress: ThreadViewMessage.PressedRetryStream(),
                        }).children(m(msg("Try again"))),
                ),

            // Keyed: the optional bars above come and go, and an unkeyed sibling after them would
            // be rebuilt, remounting the whole timeline and losing its scroll position.
            // apps/web's chat canvas: the conversation and the composer, which the floating preview
            // spans; the terminal drawer sits below it.
            h.div
              .key("canvas")
              // The group lets the composer's dictation pill clear Scroll to end.
              .class("group/thread-view relative flex min-h-0 flex-1 flex-col")
              // apps/web: the whole chat takes file drops, its composer included.
              .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
              .on("drop", ({ files }) =>
                meta?.providerSubagent != null
                  ? ThreadViewMessage.LeftFileDrop()
                  : ThreadViewMessage.DroppedFiles({ files: [...files] }),
              )
              .on("dragenter", ThreadViewMessage.EnteredFileDrop())
              .on("dragleave", ThreadViewMessage.LeftFileDrop())
              .children(
                model.fileDragActive && meta?.providerSubagent == null && FileDropOverlay(h, m),
                h.div
                  .key("timeline")
                  // apps/web workspaceAreaProps: F6 moves between conversation, composer and details.
                  .attr("data-workspace-area", "conversation")
                  .attr("data-workspace-order", "1")
                  .attr("tabindex", "-1")
                  .attr("role", "region")
                  .attr("aria-label", m(msg("Conversation")))
                  .class("relative flex min-h-0 flex-1 flex-col")
                  .on(
                    "paste",
                    (paste) => outsidePasteMessage(meta?.providerSubagent != null, paste),
                    { preventDefault: true },
                  )
                  .children(
                    runtimeErrorBanner(h, m, meta?.runtimeError ?? null, model, h.props.threadId),
                    h.div
                      .attr("data-thread-timeline", h.props.threadId)
                      .attr(Tooltip.scrollDismissArea, "")
                      .onMount(
                        KeepReadingPosition({
                          enabled:
                            model.followRelease !== "following" &&
                            model.anchor === null &&
                            !findActive &&
                            (model.citationReveal === null ||
                              model.citationReveal.state === "shown"),
                        }),
                      )
                      .class(
                        // apps/web's lane padding, less the scrollbar gutter both edges keep.
                        "scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overflow-y-auto ps-[calc(var(--chat-lane-pad)+var(--chat-lane-inset-start)-var(--chat-timeline-gutter,0px))] pe-[calc(var(--chat-lane-pad)+var(--chat-lane-inset-end)-var(--chat-timeline-gutter,0px))]",
                        // The timeline's last item pads its end, so following it keeps that in view.
                        hasRows ? "pt-6" : "py-6",
                      )
                      .children(
                        !hidden &&
                          CiteSelectionToolbar(h, {
                            key: "cite-selection",
                            props: {
                              environmentId: h.props.environmentId,
                              ...(h.props.homeEnvironmentId === undefined
                                ? {}
                                : { homeEnvironmentId: h.props.homeEnvironmentId }),
                              threadId: h.props.threadId,
                              readable: readableReplies(snapshot?.rows ?? []),
                              shortcutValues: {
                                ...model.shortcutContext,
                                ...threadShortcutValues(h.props, snapshot),
                              },
                              sideChat: null,
                              ...(selectionStartsSideChats(meta, model, h.queries, m)
                                ? { asksInSideChat: true, sideChatStarting: model.sideChatStarting }
                                : {}),
                            },
                            onEmit: (event) =>
                              event._tag === "Cited"
                                ? ThreadViewMessage.CitedSelection({ citation: event.citation })
                                : ThreadViewMessage.AskedSelectionInSideChat({
                                    citation: event.citation,
                                  }),
                          }),
                        model.citationReveal?.state === "revealed" &&
                          !hidden &&
                          h.span
                            // A mount runs once, so each reveal gets its own span for its href.
                            .key(`reveal-citation:${model.citationReveal.nonce}`)
                            .attr("hidden", "")
                            .onMount(
                              RevealCitation({ href: model.citationReveal.href }).pipe(
                                Mount.map(() =>
                                  ThreadViewMessage.RevealedCitation({
                                    nonce: model.citationReveal?.nonce ?? 0,
                                  }),
                                ),
                              ),
                            ),
                        h.div
                          .class("mx-auto flex min-h-full max-w-[46rem] flex-col gap-4")
                          .onMount(
                            HighlightFindMatches({
                              active: !hidden,
                              query: findActive ? model.findQuery : "",
                              activeRowId: findMatch?.rowId ?? null,
                              activeOccurrence: findMatch?.occurrence ?? 0,
                              navigation: String(model.findNavigation),
                            }),
                          )
                          .children(
                            snapshot === null
                              ? streamError === null &&
                                  h.div
                                    .attr("aria-label", m(msg("Loading the thread…")))
                                    .class("relative flex min-h-[45vh] flex-col justify-end gap-4")
                                    .children(
                                      h.div
                                        .key("sync-status")
                                        .class("pointer-events-none absolute inset-x-0 top-0")
                                        .children(syncStatus),
                                      Skeleton(h, { shape: "bubble" }).class("ml-auto h-10 w-2/5"),
                                      Skeleton(h).class("h-4 w-3/4"),
                                      Skeleton(h).class("h-4 w-1/2"),
                                    )
                              : timelineRows.length === 0
                                ? h.div
                                    .class("relative flex flex-1 items-center justify-center")
                                    .children(
                                      h.div
                                        .key("sync-status")
                                        .class("pointer-events-none absolute inset-x-0 top-0")
                                        .children(syncStatus),
                                      Empty(h, {
                                        size: "compact",
                                        icon: LucideIcon(h, MessageSquare, { size: 18 }),
                                        title: m(msg("No messages yet")),
                                        description: m(
                                          msg("Send a message to start the conversation."),
                                        ),
                                      }),
                                    )
                                : WorkspaceRevision(h, {
                                    key: "timeline-workspace",
                                    props: { revision: snapshot.meta.workspaceRevision },
                                    view: () =>
                                      MarkdownMentionScope(h, {
                                        key: "markdown-mentions",
                                        props: {
                                          environmentId: h.props.environmentId,
                                          provider:
                                            detail?.provider ?? h.props.fallbackThread?.provider,
                                          cwd: workspaceCwd,
                                          ...(h.props.onScreen === false
                                            ? { onScreen: false }
                                            : {}),
                                        },
                                        slots: {
                                          content: ThreadTimeline(h, {
                                            props: {
                                              ...(hidden ? { onScreen: false } : {}),
                                              ...(model.findOpen ? { followPaused: true } : {}),
                                              rows: timelineRows,
                                              threadId: h.props.threadId,
                                              theme: h.props.theme,
                                              // The preview panel opens files here, as apps/web's.
                                              canOpenInBrowser: true,
                                              ...(h.props.inPopout === true
                                                ? { inPopout: true }
                                                : {}),
                                              // apps/web: the diff panel shows the route thread.
                                              opensDiff: true,
                                              htmlRenderSelection: selectionStartsSideChats(
                                                meta,
                                                model,
                                                h.queries,
                                                m,
                                              )
                                                ? "cite-and-ask"
                                                : "cite",
                                              busy: busy || isWorking,
                                              findQuery: model.findOpen ? model.findQuery : "",
                                              readOnly: false,
                                              canRememberApproval: model.settingsWriteGranted,
                                              guestShareId: null,
                                              hasEarlier: snapshot.meta.hasEarlier,
                                              loadingEarlier: snapshot.meta.loadingEarlier,
                                              earlierError: snapshot.meta.earlierError,
                                              historyGaps: snapshot.meta.historyGaps,
                                              latestRun: snapshot.meta.latestRun ?? null,
                                              scrollRequest: model.scrollRequest,
                                              scrollToStart: model.startRequest,
                                              ...(model.seenUserRow === null &&
                                              openAtLastUserMessageOf(h.queries.settings) === null
                                                ? { holdOpening: true }
                                                : {}),
                                              anchorRowId: model.anchor?.rowId ?? null,
                                              // Read when the timeline mounts: shown again, it opens here.
                                              ...(model.settledNonce === model.scrollRequest.nonce
                                                ? {
                                                    resume: model.atBottom
                                                      ? null
                                                      : model.firstVisibleRowId,
                                                  }
                                                : {}),
                                              ...(citedRowId === null ||
                                              model.citationReveal === null
                                                ? {}
                                                : {
                                                    citation: {
                                                      rowId: citedRowId,
                                                      nonce: model.citationReveal.nonce,
                                                    },
                                                  }),
                                              timestampFormat,
                                              ...(!readAloudEnabled
                                                ? { readAloudEnabled: false }
                                                : {}),
                                              subagentRequests: subagentRequestsOf(
                                                Option.getOrElse(
                                                  AsyncResult.value(h.queries.childInputs),
                                                  () => EMPTY_CHILD_INPUTS,
                                                ),
                                              ),
                                              modelNames: modelNamesOf(
                                                Option.getOrNull(
                                                  AsyncResult.value(h.queries.config),
                                                ),
                                              ),
                                              providerInstances: providerInstancesOf(
                                                Option.getOrNull(
                                                  AsyncResult.value(h.queries.config),
                                                ),
                                              ),
                                              ...(Option.getOrNull(
                                                AsyncResult.value(h.queries.config),
                                              )?.environment.platform.os === "windows"
                                                ? { windowsHost: true }
                                                : {}),
                                              cwd: workspaceCwd,
                                              ...(findScope(h).windowsDrivePaths === false
                                                ? { windowsDrivePaths: false }
                                                : {}),
                                              environmentId: h.props.environmentId,
                                              scrollContainer: "[data-thread-timeline]",
                                            },
                                            slots: { footer, status: syncStatus },
                                            onEmit: onTimelineEvent,
                                          }),
                                        },
                                      }),
                                  }),
                            !hasRows && footer,
                          ),
                      ),
                    // While find holds the list, a reply growing past it offers the way back
                    // without letting go of the live end, as apps/web's.
                    (model.followRelease === "away" ||
                      (model.findOpen &&
                        model.followRelease === "following" &&
                        model.anchor === null)) &&
                      !model.atBottom &&
                      snapshot !== null &&
                      snapshot.rows.length > 0 &&
                      h.div
                        .class(
                          "pointer-events-none absolute start-(--chat-lane-inset-start) end-(--chat-lane-inset-end) bottom-1.5 z-30 flex select-none justify-center py-1.5",
                        )
                        .children(
                          Button(h, {
                            variant: "glass",
                            size: "xs",
                            onPress: ThreadViewMessage.PressedScrollToBottom(),
                          })
                            .attr("data-scroll-to-end", "true")
                            .class("pointer-events-auto")
                            .children(
                              LucideIcon(h, ChevronDown, { size: 14 }),
                              m(msg("Scroll to end")),
                              // What waits at the end, out of view while this shows.
                              scrollToEndSummary !== null &&
                                h.span
                                  .class("text-muted-foreground")
                                  .children(
                                    h.span.attr("aria-hidden", "true").children("· "),
                                    scrollToEndSummary,
                                  ),
                            ),
                        ),
                  ),

                h.div
                  .key("composer")
                  .onMount(LockSelectionDuringTimelineDrag({}))
                  .on(
                    "paste",
                    (paste) => outsidePasteMessage(meta?.providerSubagent != null, paste),
                    { preventDefault: true },
                  )
                  .attr("data-workspace-area", "composer")
                  .attr("data-workspace-order", "2")
                  .attr("tabindex", "-1")
                  .attr("role", meta?.providerSubagent != null ? "region" : undefined)
                  .attr(
                    "aria-label",
                    meta?.providerSubagent != null ? m(msg("Subagent")) : undefined,
                  )
                  .class(
                    // With the composer's own px-5, apps/web's 3rem lane padding plus the lane's shift;
                    // its bottom spacer clears the home indicator.
                    "ps-(--chat-lane-inset-start) pe-(--chat-lane-inset-end) pb-[env(safe-area-inset-bottom)] sm:ps-[calc(1.75rem+var(--chat-lane-inset-start))] sm:pe-[calc(1.75rem+var(--chat-lane-inset-end))]",
                    TIMELINE_SELECTION_DRAG_LOCK_CLASS,
                  )
                  .children(
                    meta?.providerSubagent != null
                      ? renderProviderSubagentBar(h, m, {
                          status: meta.providerSubagent.status,
                          nowMs: toServerClock(
                            h.props.environmentId,
                            model.nowMs ?? appClockMs(h.reads.now),
                          ),
                          model: detail?.model ?? h.props.fallbackThread?.model ?? "",
                          parentThreadId: meta.parentThreadId,
                        })
                      : Composer(h, {
                          key: h.props.threadId,
                          props: {
                            ...(hidden ? { onScreen: false } : {}),
                            ...(h.props.overlaid === true ? { overlaid: true } : {}),
                            parentTakesFileDrops: true,
                            ...(h.props.homeEnvironmentId === undefined
                              ? {}
                              : { homeEnvironmentId: h.props.homeEnvironmentId }),
                            // apps/web's canAttachPreviewFile; a subagent shows no composer.
                            previewFiles: previewFilesOf(
                              h.props.threadId,
                              model.operateGranted === true,
                              h.queries.config,
                              snapshot !== null,
                            ),
                            storesPastedSecrets: storesPastedSecretsOf(h.queries.config),
                            threadId: h.props.threadId,
                            environmentId: h.props.environmentId,
                            cwd: h.props.cwd,
                            theme: h.props.theme,
                            ...(composerTitle === "" ? {} : { threadTitle: composerTitle }),
                            extensionStatuses: (meta?.extensionStatuses ?? []).map(
                              (status) => status.text,
                            ),
                            isRunning,
                            isSending: h.isRunning(SendMessage),
                            runtimeMode: detail?.runtimeMode ?? h.props.fallbackThread?.runtimeMode,
                            provider:
                              heldModel?.provider ??
                              unstartedModel?.provider ??
                              detail?.provider ??
                              h.props.fallbackThread?.provider ??
                              FALLBACK_PROVIDER,
                            model:
                              heldModel?.model ??
                              unstartedModel?.model ??
                              detail?.model ??
                              h.props.fallbackThread?.model ??
                              "showcase",
                            interactionMode:
                              detail?.interactionMode ??
                              h.props.fallbackThread?.interactionMode ??
                              "default",
                            modelOptions:
                              detail !== null && threadStarted(snapshot, h.props.fallbackThread)
                                ? withKeptHiddenModel(
                                    h.props.modelOptions,
                                    Option.getOrNull(AsyncResult.value(h.queries.config)),
                                    { provider: detail.provider, model: detail.model },
                                  )
                                : h.props.modelOptions,
                            // apps/web: a queued message hands off when its own turn starts, so
                            // the running turn never locks its edit.
                            lockedProviderInstance:
                              model.editingQueuedRunId === null
                                ? (meta?.lockedProvider ?? null)
                                : null,
                            providerSwitchAwaitsWorktree:
                              meta?.providerSwitchAwaitsWorktree === true,
                            // A held pick has the traits picked with it; without them, another
                            // model starts without the thread's.
                            modelSelectionOptions:
                              heldModel?.options ??
                              (heldModel === null && unstartedModel !== null
                                ? unstartedModel.options
                                : undefined) ??
                              (heldModel === null ||
                              (heldModel.provider === detail?.provider &&
                                heldModel.model === detail.model)
                                ? (detail?.modelOptions ?? [])
                                : []),
                            sendsDirectly: true,
                            // A queued message can still be edited; sending, steering or resuming waits.
                            ...(missingWorkspace !== null && model.editingQueuedRunId === null
                              ? { sendDisabledReason: msg("Workspace folder missing") }
                              : worktreeSetup?.blocksSend === true
                                ? { sendDisabledReason: msg("Preparing worktree") }
                                : {}),
                            promptHistory: derived.promptHistory,
                            promptHistoryMentions: derived.promptHistoryMentions,
                            promptHistoryEarlier: derived.earlierPrompts,
                            request: model.composerRequest,
                            ...forkPropOf(model, snapshot, hasPendingApproval),
                            ...withSideChatDisabledReason(
                              sideChatDisabledReason(
                                meta,
                                h.queries.config,
                                worktreeSetup?.blocksSend === true,
                                m,
                              ),
                            ),
                            ...(compactTokens === null
                              ? {}
                              : { compactBeforeSendTokens: compactTokens }),
                            ...(hasPendingApproval
                              ? {
                                  placeholder: m(
                                    msg("Send a message to decline and redirect the agent"),
                                  ),
                                }
                              : {}),
                            projectId: h.props.fallbackThread?.projectId,
                            threadPullRequests: h.props.fallbackThread?.pullRequests,
                            hasQueuedMessages: (meta?.queued.length ?? 0) > 0,
                            // The shell reads `waiting` while background work holds the run open.
                            owesWork:
                              (meta?.queued.length ?? 0) > 0 ||
                              h.props.fallbackThread?.status === "waiting",
                            pendingQuestion: meta?.pendingQuestions[0] ?? null,
                            awaitsApproval:
                              snapshot?.rows.some((row) => row._tag === "ApprovalRequest") === true,
                            answeringQuestion:
                              h.isRunning(RespondUserInput) || h.isRunning(DismissUserInput),
                            rewinding: h.isRunning(RewindThread),
                            // apps/web passes canResume only while the workspace is there.
                            canResume:
                              meta?.canResume === true &&
                              missingWorkspace === null &&
                              !h.isRunning(ResumeThread),
                            runtimeModeDenials: runtimeModeDenialsOf(
                              h.queries.config,
                              unstartedModel?.provider ??
                                detail?.provider ??
                                h.props.fallbackThread?.provider,
                              m,
                            ),
                            checkoutBranch:
                              branchMismatchOf(h.props, snapshot, h.queries.checkout)
                                ?.currentBranch ?? null,
                            branchMismatch: branchMismatchBanner(
                              h.props,
                              snapshot,
                              h.queries.checkout,
                              {
                                dismissed: h.reads.dismissedBranchMismatches,
                                revealed: model.revealedBranchMismatch,
                                canWrite: accessOf(h.queries.gitAccess).sourceControlWrite,
                                restoring: h.isRunning(RestoreThreadBranch),
                              },
                            ),
                            handoff: handoffBanner(h.props.fallbackThread ?? null, {
                              dismissed: h.reads.dismissedThreadHandoffs,
                              linksOffered: offersLinkedEnvironments(
                                Option.getOrNull(AsyncResult.value(h.queries.config)),
                              ),
                              operate: model.operateGranted !== false,
                              busy: h.isRunning(RunHandoffAction),
                            }),
                          },
                          onEmit: (event) => {
                            switch (event._tag) {
                              case "SubmittedReplacement":
                                return ThreadViewMessage.SubmittedQueuedEdit(event);
                              case "CheckedRoom":
                                return ThreadViewMessage.CheckedRewindRoom({ error: event.error });
                              case "CancelledReplacement":
                                return ThreadViewMessage.CancelledQueuedEdit();
                              case "HandledRequest":
                                return ThreadViewMessage.HandledComposerRequest({ seq: event.seq });
                              case "PressedCommand":
                                return event.command === "thread.editQueuedMessage"
                                  ? ThreadViewMessage.PressedEditNewestQueued()
                                  : event.command === "thread.steerQueuedMessage"
                                    ? ThreadViewMessage.PressedSendFirstQueued()
                                    : undefined;
                              case "SentPrompt":
                                return ThreadViewMessage.SentComposerPrompt();
                              case "RequestedFork":
                                return ThreadViewMessage.RequestedForkLatest(event);
                              case "ConfirmedFork":
                                return ThreadViewMessage.PressedForkFromRun(event);
                              case "RequestedNextThread":
                                return ThreadViewMessage.RequestedNextThread();
                              case "FailedSendCommand":
                                return ThreadViewMessage.FailedAction({ message: event.message });
                              case "StartedSideChat":
                                return ThreadViewMessage.StartedSideChat({
                                  threadId: event.threadId,
                                });
                              case "SubmittedPrompt":
                                return ThreadViewMessage.SubmittedComposerPrompt({
                                  text: event.text,
                                  ...(event.attachments
                                    ? { attachments: [...event.attachments] }
                                    : {}),
                                });
                              case "RequestedStop":
                                return ThreadViewMessage.RequestedStopComposer();
                              case "RequestedResume":
                                return ThreadViewMessage.RequestedResumeComposer();
                              case "RequestedRestoreBranch":
                                return ThreadViewMessage.PressedRestoreBranch();
                              case "DismissedBranchMismatch":
                                return ThreadViewMessage.DismissedBranchMismatch({
                                  key: event.key,
                                });
                              case "RequestedHandoff":
                                return ThreadViewMessage.PressedHandoffAction({
                                  action: event.action,
                                });
                              case "DismissedHandoff":
                                return ThreadViewMessage.DismissedHandoff({
                                  handoffId: event.handoffId,
                                });
                              case "RequestedEarlierPrompts": {
                                // apps/web: recall fills the newest gap before paging further back.
                                const gap = meta?.historyGaps.at(-1);
                                return gap === undefined
                                  ? ThreadViewMessage.PressedLoadEarlier()
                                  : ThreadViewMessage.PressedLoadGap({
                                      seamItemId: gap.seamItemId,
                                    });
                              }
                              case "SelectedModel":
                                return ThreadViewMessage.SelectedComposerModel({
                                  provider: event.provider,
                                  model: event.model,
                                  ...(event.options === undefined
                                    ? {}
                                    : { options: event.options }),
                                });
                              case "ChangedFreshSession":
                                return ThreadViewMessage.ChangedComposerFreshSession({
                                  armed: event.armed,
                                });
                              case "SelectedInteractionMode":
                                return ThreadViewMessage.SelectedComposerInteractionMode({
                                  interactionMode: event.interactionMode,
                                });
                              case "RequestedOpenFile":
                                return ThreadViewMessage.RequestedOpenFileInPanel({
                                  path: event.path,
                                  line: 1,
                                });
                              case "RequestedOpenFileLink":
                                return ThreadViewMessage.RequestedOpenFileInPanel({
                                  path: event.path,
                                  line: event.line ?? 0,
                                  link: true,
                                  ...(event.isDirectory ? { directory: true } : {}),
                                });
                              case "RequestedOpenPath":
                                return ThreadViewMessage.RequestedOpenPath({
                                  path: event.path,
                                  line: event.line,
                                  reveal: event.reveal,
                                });
                              case "RequestedOpenChangeRequest":
                                return ThreadViewMessage.RequestedOpenChangeRequest({
                                  url: event.url,
                                  ask: null,
                                  external: false,
                                });
                              case "AnsweredQuestion":
                                return ThreadViewMessage.SubmittedQuestionAnswers({
                                  requestId: event.requestId,
                                  answers: event.answers,
                                  attachments: event.attachments,
                                });
                              case "DismissedQuestion":
                                return ThreadViewMessage.DismissedQuestion({
                                  requestId: event.requestId,
                                });
                            }
                          },
                        }),
                    contextStrip,
                  ),
                model.floatingPreviewTabId !== null &&
                  !hidden &&
                  PreviewMiniPlayer(h, {
                    key: `${model.floatingPreviewThreadId ?? ""}:${model.floatingPreviewTabId}`,
                    props: {
                      threadId: model.floatingPreviewThreadId ?? h.props.threadId,
                      expandable: model.floatingPreviewThreadId === null,
                      tabId: model.floatingPreviewTabId,
                      title: m(msg("Preview")),
                    },
                    onEmit: (event) => {
                      switch (event._tag) {
                        case "RequestedClose":
                          return ThreadViewMessage.ClosedFloatingPreview();
                        case "EndedSession":
                          return ThreadViewMessage.EndedFloatingPreview({
                            openerTabId: event.openerTabId,
                          });
                        case "RequestedExpand":
                          return ThreadViewMessage.ExpandedFloatingPreview();
                      }
                    },
                  }),
                model.floatingDevice !== null &&
                  !hidden &&
                  DeviceMiniPlayer(h, {
                    key: `${model.floatingDevice.hostId}\u0000${model.floatingDevice.deviceId}`,
                    props: { threadId: h.props.threadId, target: model.floatingDevice },
                    onEmit: (event) =>
                      event._tag === "RequestedClose"
                        ? ThreadViewMessage.ClosedFloatingDevice()
                        : ThreadViewMessage.ExpandedFloatingDevice(),
                  }),
              ),
            (h.props.terminalOpen || h.props.terminalMounted === true) &&
              TerminalDrawer(h, {
                key: `term:${h.props.threadId}`,
                props: {
                  threadId: h.props.threadId,
                  cwd: workspaceCwd || ".",
                  theme: h.props.theme,
                  keybindings: appKeybindingsOf(h.props, h.queries),
                  revealTerminalId: model.revealTerminalId,
                  environmentId: h.props.environmentId,
                  hidden: !h.props.terminalOpen,
                },
                onEmit: (event) => {
                  switch (event._tag) {
                    case "RequestedClose":
                      return ThreadViewMessage.PressedToggleTerminal();
                    case "RequestedOpenFile":
                      return ThreadViewMessage.RequestedOpenFileInPanel({
                        path: event.path,
                        line: event.line,
                      });
                    case "RequestedOpenPreview":
                      return ThreadViewMessage.RequestedOpenPreviewInPanel({ tabId: event.tabId });
                  }
                },
              }),
          ),

        (h.props.diffPanelOpen || h.props.diffPanelMounted === true) &&
          WorkspaceRevision(h, {
            key: "diff-workspace",
            props: { revision: snapshot?.meta.workspaceRevision ?? null },
            view: () =>
              DiffView(h, {
                // apps/web keys the panel by its thread: the workspace arriving later must not remount it.
                key: `diff:${h.props.threadId}`,
                props: {
                  ...(h.props.homeEnvironmentId === undefined
                    ? {}
                    : { homeEnvironmentId: h.props.homeEnvironmentId }),
                  ...(hidden || !h.props.diffPanelOpen ? { onScreen: false } : {}),
                  ...(h.props.overlaid === true ? { overlaid: true } : {}),
                  ...(h.props.diffPanelOpen ? {} : { open: false }),
                  ...(Option.exists(
                    AsyncResult.value(h.queries.settings),
                    (settings) => settings.sharedPanelWidth,
                  )
                    ? { sharedWidth: true }
                    : {}),
                  cwd: workspaceCwd,
                  files: derived.diffFiles,
                  ...(snapshot?.meta.rewoundEdits === undefined
                    ? {}
                    : { rewoundEdits: snapshot.meta.rewoundEdits }),
                  theme: h.props.theme,
                  threadId: h.props.threadId,
                  turnCount: derived.turnCount,
                  workspaceRevision: snapshot?.meta.workspaceRevision ?? null,
                  editor: model.editor,
                  projectName: h.props.projectTitle,
                  // apps/web's readThreadProjectRef: the thread shell's project, known at once.
                  ...(h.props.fallbackThread?.projectId === undefined
                    ? {}
                    : { projectId: h.props.fallbackThread.projectId }),
                  request: model.panelRequest,
                  terminalOpen: h.props.terminalOpen,
                  detailsOpen: detailsPopover,
                  environmentId: h.props.environmentId,
                  ...(h.props.poppedOutThreads === undefined
                    ? {}
                    : { poppedOutThreads: h.props.poppedOutThreads }),
                  ...(h.props.inPopout === true ? { inPopout: true } : {}),
                  previewUrls: (h.props.scripts ?? []).flatMap((script) =>
                    script.previewUrl === undefined ? [] : [script.previewUrl],
                  ),
                  ...(h.props.historyProjectKey === undefined
                    ? {}
                    : { historyProjectKey: h.props.historyProjectKey }),
                  besideComposer: true,
                  subagents: true,
                  ...(meta?.startsSideChats === true
                    ? {
                        sideChats: {
                          hasMessages: derived.hasPrompts,
                          // apps/web useSideChat: the new side chat takes the composer's mode.
                          runtimeMode: runtimeModeOf(
                            detail?.runtimeMode ?? h.props.fallbackThread?.runtimeMode,
                          ),
                        },
                      }
                    : {}),
                },
                onEmit: (event) => {
                  switch (event._tag) {
                    case "RequestedClose":
                      return ThreadViewMessage.PressedToggleDiffPanel();
                    case "RequestedOpenTerminal":
                      return h.props.terminalOpen
                        ? undefined
                        : ThreadViewMessage.PressedToggleTerminal();
                    case "RequestedToggleTerminal":
                      return ThreadViewMessage.PressedToggleTerminal();
                    case "RequestedToggleDetails":
                      return ThreadViewMessage.ToggledDetailsCard();
                    case "RequestedComposerMention":
                      return ThreadViewMessage.RequestedComposerInsert({
                        text: serializeComposerFileLink(event.path),
                      });
                    case "RequestedFloatPreview":
                      return ThreadViewMessage.RequestedFloatPreview({ tabId: event.tabId });
                    case "ShowedPreviewTab":
                      return ThreadViewMessage.PanelShowedPreviewTab({ tabId: event.tabId });
                    case "RequestedFileLink":
                      return ThreadViewMessage.RequestedOpenFileInPanel({
                        path: event.path,
                        line: event.line,
                        link: true,
                      });
                    case "RequestedAddThreadToChat":
                      return ThreadViewMessage.RequestedComposerThreadMention({
                        threadId: event.threadId,
                        title: event.title,
                      });
                    case "HandledRequest":
                      return ThreadViewMessage.HandledPanelRequest({ seq: event.seq });
                    case "RequestedLaunchThread":
                      return ThreadViewMessage.ForwardedLaunchThread(event);
                    case "RequestedOpenThread":
                      return ThreadViewMessage.ForwardedOpenThread(event);
                    case "RequestedPoppedOutThread":
                      return ThreadViewMessage.ForwardedPoppedOutThread(event);
                    case "RequestedAddToComposer":
                      return ThreadViewMessage.ForwardedAddToComposer(event);
                    case "RequestedCheckoutThread":
                      return ThreadViewMessage.ForwardedCheckoutThread(event);
                    case "RequestedOpenSideThread":
                      return ThreadViewMessage.PressedOpenSideThread({
                        threadId: event.threadId,
                        intent: event.intent,
                      });
                  }
                },
              }),
          }),
      );
      // apps/web's markdown outside the timeline (questions, plans, files, pull requests) chips
      // the environment's models; the timeline's own catalog adds the provider's skills.
      return MarkdownServerOrigin(h, {
        key: "markdown-server-origin",
        props: { origin: Option.getOrNull(AsyncResult.value(h.queries.serverOrigin)) },
        view: () =>
          MarkdownHostPaths(h, {
            key: "markdown-host-paths",
            props: hostPathsOf(Option.getOrNull(AsyncResult.value(h.queries.config))),
            view: () => content,
          }),
      });
    },
  })
  .pipe(
    Component.provide([
      LiveEnvironmentTurnedOff.layer,
      CloseFloatingDevice.layer,
      ExpandFloatingDevice.layer,
      SendMessage.layer,
      StopThread.layer,
      RunProjectScript.layer,
      OpenPath.layer,
      StartNativeFileDrag.layer,
      OpenFileInPreview.layer,
      TakeWslImagePaste.layer,
      ResolveRelatedThread.layer,
      RenameThread.layer,
      SetThreadModel.layer,
      SetThreadRuntimeMode.layer,
      RespondApproval.layer,
      RespondUserInput.layer,
      DismissUserInput.layer,
      FindChatFileLink.layer,
      PreviewMedia.layer,
      ForkFromRun.layer,
      MoveDepartedDraft.layer,
      RetryWorkspacePreparation.layer,
      StartSideChatDraft.layer,
      RewindThread.layer,
      CountRewindAttachments.layer,
      LoadQueuedEdit.layer,
      UpdateQueuedRun.layer,
      ResumeThread.layer,
      GuestShareAction.layer,
      LoadEarlier.layer,
      LoadForkPage.layer,
      LoadCitedPage.layer,
      RetryThreadStream.layer,
      SearchThreadFind.layer,
      RestoreThreadBranch.layer,
      RunHandoffAction.layer,
      ClearFailedHandoff.layer,
      LoadFoldWork.layer,
      RefreshCheckoutStatus.layer,
      RunThreadAction.layer,
      RunThreadMenuOp.layer,
      ResolveChangeRequestLink.layer,
      LookupCommitLink.layer,
      OpenUnavailableCommitLink.layer,
    ]),
  );

/**
 * ThreadView bound to the enclosing Env (used directly for primary-environment threads so every
 * ThreadView and its children hit effect/ui's sharedLayer cache instead of rebuilding layers).
 */
export const ThreadViewInEnv = ThreadViewBase.pipe(
  Component.provide([
    LiveThreadSnapshot.layer,
    LiveServerConfig.layer,
    LiveEnvironmentOrigin.layer,
    LiveClientSettings.layer,
    LiveWorktreeSetup.layer,
    LiveChildThreadInputs.layer,
    LiveThreadSubagents.layer,
    LiveVcsStatus.layer,
    GetGitAccess.layer,
  ]),
);

/**
 * Every Command and child below runs against the thread's environment. The queries name their
 * environment in their args, so their Layers are built where the root's services are.
 */
export const ThreadView = Component.provide(ThreadViewBase, {
  key: (props) => props.environmentId,
  layer: EnvironmentServices.environmentLayer,
}).pipe(
  Component.provide(
    Layer.mergeAll(
      LiveThreadSnapshot.layer,
      LiveServerConfig.layer,
      LiveEnvironmentOrigin.layer,
      LiveClientSettings.layer,
      LiveWorktreeSetup.layer,
      LiveChildThreadInputs.layer,
      LiveThreadSubagents.layer,
      LiveVcsStatus.layer,
      GetGitAccess.layer,
    ),
  ),
);

type H = Html.H<ThreadViewMessage>;

interface SnapshotDerived {
  readonly diffFiles: ReadonlyArray<DiffFileEntry>;
  /** Prompts ArrowUp recalls: those after the newest gap, which recall loads before going past. */
  readonly promptHistory: ReadonlyArray<string>;
  /** The threads each recalled prompt linked, by index, so recall keeps its chips. */
  readonly promptHistoryMentions: ReadonlyArray<ReadonlyArray<ThreadMention>>;
  /** Names the older page recall loads next, so the composer sees when it arrives. */
  readonly earlierPrompts: string | null;
  readonly hasPrompts: boolean;
  readonly turnCount: number;
  readonly hasPendingApproval: boolean;
  /** A queued run alone does not block history edits; only one doing work does. */
  readonly isWorking: boolean;
}

// apps/web UserMessageContent: a workflow thread's script message draws as the workflow's opening
// block. Cached per rows array and parent rows, so the timeline's layout cache keeps hitting.
const workflowOpeningRows = new WeakMap<
  ReadonlyArray<ThreadRow>,
  {
    readonly parent: ReadonlyArray<OrchestrationV2Subagent> | null;
    readonly m: M;
    readonly rows: ReadonlyArray<ThreadRow>;
  }
>();
function withWorkflowOpening(
  rows: ReadonlyArray<ThreadRow>,
  base: ThreadSnapshot["meta"]["workflowOpening"],
  threadId: ThreadId,
  parentSubagents: ReadonlyArray<OrchestrationV2Subagent> | null,
  m: M,
): ReadonlyArray<ThreadRow> {
  if (base === null) return rows;
  const hit = workflowOpeningRows.get(rows);
  if (hit !== undefined && hit.parent === parentSubagents && hit.m === m) return hit.rows;
  const opening = resolveWorkflowOpening({ ...base, threadId, parentSubagents }, m);
  const next = rows.map((row) =>
    row._tag === "UserMessage" && row.messageId === base.messageId
      ? ThreadRow.UserMessage({ ...row, workflowOpening: opening })
      : row,
  );
  workflowOpeningRows.set(rows, { parent: parentSubagents, m, rows: next });
  return next;
}

const runtimeErrorKey = (
  threadId: ThreadId,
  error: { readonly message: string; readonly source: string | null },
) => `${threadId}\u0000${error.source ?? ""}\u0000${error.message}`;

/** apps/web getThreadErrorBannerMessage: a JSON error body shows its nested message. */
function runtimeErrorText(error: string): string {
  try {
    const payload: unknown = JSON.parse(error);
    if (typeof payload !== "object" || payload === null || !("error" in payload)) return error;
    const nested = payload.error;
    if (typeof nested !== "object" || nested === null || !("message" in nested)) return error;
    return typeof nested.message === "string" && nested.message.trim().length > 0
      ? nested.message
      : error;
  } catch {
    return error;
  }
}

/** apps/web ThreadErrorBanner: the latest runtime error, pinned over the timeline's top. */
function runtimeErrorBanner(
  h: H,
  m: M,
  error: NonNullable<ThreadMeta["runtimeError"]> | null,
  model: { readonly dismissedRuntimeError: string | null },
  threadId: ThreadId,
) {
  if (error === null) return null;
  const key = runtimeErrorKey(threadId, error);
  if (model.dismissedRuntimeError === key) return null;
  return (
    h.div
      .key("runtime-error")
      // apps/web's chat-banner-lane: centred on the chat lane, which ends before the details card.
      .class(
        "pointer-events-none absolute start-(--chat-lane-inset-start) end-(--chat-lane-inset-end) top-0 z-30 flex justify-center px-4",
      )
      .children(
        Alert(h, { variant: error.usageLimit ? "warning" : "error" })
          .class(
            "pointer-events-auto mt-3 flex w-fit max-w-[min(48rem,calc(100%-2rem))] items-start gap-2 shadow-lg backdrop-blur",
          )
          .children(
            LucideIcon(h, CircleAlert, { size: 16 }).attr("class", "mt-0.5 size-4 shrink-0"),
            h.span
              .class("min-w-0 flex-1 break-words text-sm")
              .attr("title", error.message)
              .children(runtimeErrorText(error.message)),
            Button(h, {
              variant: "ghost",
              size: "icon-xs",
              onPress: ThreadViewMessage.DismissedRuntimeError({ key }),
            })
              .attr("aria-label", m(msg("Dismiss error")))
              .children(LucideIcon(h, X)),
          ),
      )
  );
}

const setupRows = new WeakMap<
  ReadonlyArray<ThreadRow>,
  { readonly setup: WorktreeSetupState; readonly rows: ReadonlyArray<ThreadRow> }
>();

/** The rows with the worktree setup placed in them, kept by identity while neither changes. */
function withWorktreeSetupRows(
  rows: ReadonlyArray<ThreadRow>,
  setup: WorktreeSetupState | null,
): ReadonlyArray<ThreadRow> {
  if (setup === null) return rows;
  const hit = setupRows.get(rows);
  if (hit !== undefined && hit.setup === setup) return hit.rows;
  const next = withWorktreeSetupRow(rows, setup);
  setupRows.set(rows, { setup, rows: next });
  return next;
}

const EMPTY_DERIVED: SnapshotDerived = {
  diffFiles: [],
  promptHistory: [],
  promptHistoryMentions: [],
  earlierPrompts: null,
  hasPrompts: false,
  turnCount: 0,
  hasPendingApproval: false,
  isWorking: false,
};

/**
 * apps/web ChatView's sideChatDisabledReason: why `/side` cannot start a side chat here, shown
 * in its menu row and as a toast when sent anyway.
 */
function sideChatDisabledReason(
  meta: ThreadMeta | null,
  config: AsyncResult.AsyncResult<ServerConfig, unknown>,
  worktreePending: boolean,
  m: M,
): string | null {
  if (meta?.parentLink === "sideChat") return m(msg("Side chats cannot start side chats."));
  // A delegated task is a remote thread's subagent.
  if (meta !== null && !meta.startsSideChats) {
    return m(msg("Subagent threads cannot start side chats."));
  }
  return Option.match(AsyncResult.value(config), {
    onNone: () => m(msg("Side chats are not ready yet. Try again in a moment.")),
    onSome: (value) =>
      value.environment.capabilities.sideChats !== true
        ? m(msg("Update this environment's T3 Code server to use side chats."))
        : worktreePending
          ? m(msg("Available once the thread's worktree is set up."))
          : null,
  });
}

/**
 * apps/web ChatView's gate on "Ask in side chat": this session operates a thread that starts side
 * chats, and nothing keeps `/side` from starting one now.
 */
function selectionStartsSideChats(
  meta: ThreadMeta | null,
  model: Pick<ThreadViewModel, "operateGranted">,
  queries: {
    readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
    readonly worktreeSetup: AsyncResult.AsyncResult<
      { readonly blocksSend: boolean } | null,
      unknown
    >;
  },
  m: M,
) {
  const worktreeSetup = Option.getOrNull(AsyncResult.value(queries.worktreeSetup));
  return (
    meta?.startsSideChats === true &&
    model.operateGranted !== false &&
    sideChatDisabledReason(meta, queries.config, worktreeSetup?.blocksSend === true, m) === null
  );
}

const withSideChatDisabledReason = (reason: string | null) =>
  reason === null ? {} : { sideChatDisabledReason: reason };

const isRuntimeModeValue = Schema.is(RuntimeModeValue);
const runtimeModeOf = (mode: string | undefined) =>
  mode !== undefined && isRuntimeModeValue(mode) ? mode : null;

/**
 * apps/web recallComposerMessage: a recalled prompt keeps the thread chips its text still names.
 */
function threadMentionsOf(
  text: string,
  context: ReadonlyArray<ContextChip>,
): ReadonlyArray<ThreadMention> {
  const threads = context.filter((chip) => chip.kind === "thread" && chip.threadId !== null);
  if (threads.length === 0) return [];
  const referenced = new Set<string>(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
  );
  return threads.flatMap((chip) =>
    chip.threadId !== null && referenced.has(chip.id)
      ? [{ threadId: chip.threadId, title: chip.detail }]
      : [],
  );
}

// Once per snapshot, not per render: the view re-runs on every keystroke and find step, and
// fresh arrays would re-render the Composer and DiffView each time.
const derivedCache = new WeakMap<ThreadSnapshot, SnapshotDerived>();
function derivedOf(snapshot: ThreadSnapshot): SnapshotDerived {
  const cached = derivedCache.get(snapshot);
  if (cached) return cached;
  const diffFiles: Array<DiffFileEntry> = [];
  const promptHistory: Array<string> = [];
  const promptHistoryMentions: Array<ReadonlyArray<ThreadMention>> = [];
  const userRows = new Map(
    snapshot.rows.flatMap((row) => (row._tag === "UserMessage" ? [[row.id, row]] : [])),
  );
  let hasPrompts = false;
  let turnCount = 0;
  const gap = snapshot.meta.historyGaps.at(-1);
  const gapIndex =
    gap === undefined
      ? -1
      : gap.rowId === null
        ? snapshot.rows.length
        : snapshot.rows.findIndex((row) => row.id === gap.rowId);
  const recallable =
    gap === undefined ? null : new Set(snapshot.rows.slice(gapIndex).map((row) => row.id));
  for (const item of snapshot.detail.items) {
    if (item._tag === "UserMessage") {
      hasPrompts = true;
      const row = userRows.get(item.id);
      // apps/web: automations and other agents send user-role messages; recall only typed ones.
      if ((recallable === null || recallable.has(item.id)) && (row?.attribution ?? null) === null) {
        const context = row?.context ?? [];
        const prompt = recallableComposerPrompt(
          item.text,
          new Set(
            context.flatMap((chip) =>
              chip.kind === "thread" && chip.threadId !== null ? [chip.id] : [],
            ),
          ),
        );
        if (prompt.length > 0 && promptHistory.at(-1) === prompt) {
          promptHistoryMentions[promptHistoryMentions.length - 1] = threadMentionsOf(
            prompt,
            context,
          );
        } else if (prompt.length > 0) {
          promptHistory.push(prompt);
          promptHistoryMentions.push(threadMentionsOf(prompt, context));
        }
      }
    } else if (item._tag === "Checkpoint") turnCount += 1;
    else if (item._tag === "FileChange")
      diffFiles.push({
        id: item.id,
        fileName: item.fileName,
        additions: item.additions,
        deletions: item.deletions,
        diffStr: item.diffStr,
        oldStr: item.oldStr,
        newStr: item.newStr,
        status: item.status,
      });
  }
  const derived = {
    diffFiles,
    promptHistory,
    promptHistoryMentions,
    // A failed load stops recall there; the timeline offers its retry.
    earlierPrompts:
      snapshot.meta.earlierError !== null
        ? null
        : gap !== undefined
          ? `gap:${gap.seamItemId}`
          : snapshot.meta.hasEarlier
            ? `page:${snapshot.detail.items[0]?.id ?? ""}`
            : null,
    hasPrompts,
    turnCount,
    hasPendingApproval: snapshot.rows.some(
      (row) => row._tag === "ApprovalRequest" && row.status === "pending",
    ),
    isWorking: snapshot.rows.some((row) => row._tag === "Working"),
  };
  derivedCache.set(snapshot, derived);
  return derived;
}

/** Whether turns the client has not loaded remain: above the oldest, or in a gap a jump left. */
type ThreadViewStep<R, L> = Component.Step<
  ThreadViewModel,
  ThreadViewMessage,
  ThreadViewEvents,
  R,
  L
>;

/**
 * apps/web's citation procedure: jump to the quoted row, loading the turns around it first when
 * they are far back. A side chat's quote opens on its parent, where the side chat is a tab.
 */
/** Hands the right panel an ask, opening the panel for it. */
/** apps/web's openFileLinkFromChat: a file, not a folder, opens in the dialog unless set otherwise. */
/**
 * apps/web's panelPath: a file in the thread's folder opens by its path in that folder, as the
 * explorer opens it, so both reach the same tab; any other path stays as written.
 */
const panelPathOf = (path: string, cwd: string) => {
  const relative = cwd.length > 0 ? workspaceRelativeFilePath(path, cwd) : null;
  return relative === null || relative === "." ? path : projectPanelPath(relative);
};

const opensFileLinksInDialog = (
  props: Pick<ThreadViewProps, "cwd">,
  settings: AsyncResult.AsyncResult<{ readonly fileLinkOpenTarget: "dialog" | "panel" }, unknown>,
  path: string,
) =>
  props.cwd.length > 0 &&
  path !== "." &&
  !/[\\/]$/.test(path) &&
  Option.match(AsyncResult.value(settings), {
    onNone: () => true,
    onSome: (loaded) => loaded.fileLinkOpenTarget === "dialog",
  });

/** "Open subagents and side chats in", the side panel until the settings load. */
const sideThreadPreference = (
  settings: AsyncResult.AsyncResult<{ readonly sideThreadOpenTarget: "panel" | "main" }, unknown>,
) =>
  Option.match(AsyncResult.value(settings), {
    onNone: () => "panel" as const,
    onSome: (loaded) => loaded.sideThreadOpenTarget,
  });

/**
 * apps/web openSideThread: one of this thread's subagents or side chats, in the right panel or in
 * this thread's place as the setting and `intent` say; its own parent only in its place.
 */
function openSideThread<R, L>(
  step: ThreadViewStep<R, L> & {
    readonly props: ThreadViewProps;
    readonly queries: {
      readonly thread: Parameters<typeof snapshotOf>[0];
      readonly settings: Parameters<typeof sideThreadPreference>[0];
    };
  },
  threadId: ThreadId,
  intent: SideThreadOpenIntent,
) {
  return threadId !== snapshotOf(step.queries.thread)?.meta.parentThreadId &&
    resolveSideThreadOpenTarget({
      preference: sideThreadPreference(step.queries.settings),
      intent,
      panelAvailable: threadId !== step.props.threadId,
    }) === "panel"
    ? askSideChat(step, threadId, step.props)
    : step.emit(ThreadViewEvents.RequestedOpenThread({ threadId }));
}

/** apps/web: a pop-out's panel takes no side chat tab, so the main window opens the chat. */
function askSideChat<R, L>(
  step: ThreadViewStep<R, L>,
  threadId: ThreadId,
  props: Pick<ThreadViewProps, "diffPanelOpen" | "inPopout">,
) {
  return props.inPopout === true
    ? step.emit(ThreadViewEvents.RequestedOpenThread({ threadId }))
    : askPanel(step, PanelAsk.OpenSideChat({ threadId }), props.diffPanelOpen);
}

function askPanel<R, L>(
  step: ThreadViewStep<R, L>,
  ask: PanelAsk,
  panelOpen: boolean,
  proactive?: true,
) {
  const seq = step.model.requestSeq + 1;
  const asked = step.evolve({ requestSeq: seq, panelRequest: { seq, ask } });
  return panelOpen
    ? asked
    : asked.emit(
        ThreadViewEvents.RequestedToggleDiffPanel({ ask, ...(proactive ? { proactive } : {}) }),
      );
}

const NO_PROACTIVE_SUBAGENTS = { active: false, deferredRunId: null, deferredPullRequests: null };

/**
 * apps/web useProactivePanels on a completed turn: its diff opens unless the user changed the
 * panel during the turn or is reviewing, and unless the thread has pull requests. While subagents
 * run it waits for them, as apps/web keeps the turn eligible.
 */
function offerTurnDiff<R, L>(step: ThreadViewStep<R, L>, props: ThreadViewProps, runId: RunId) {
  const key = threadKeyOf(props);
  const store = panelStoresNow().rightPanel;
  const subagents = step.model.proactiveSubagents ?? NO_PROACTIVE_SUBAGENTS;
  const observed = step.model.proactiveRun;
  const settled = step.evolve({ proactiveRun: null });
  if (
    proactiveOfferIn(store, key, "proactiveDiffTurnId") === runId ||
    pullRequestsOffer(props.fallbackThread?.pullRequests ?? []) !== null
  ) {
    return settled;
  }
  if (subagents.active) {
    return step.evolve({ proactiveSubagents: { ...subagents, deferredRunId: runId } });
  }
  const activeId = savedPanelActiveId(props);
  const userChanged =
    observed?.runId === runId &&
    (observed.panelOpen !== props.diffPanelOpen || observed.activeId !== activeId);
  const reviewing =
    props.diffPanelOpen &&
    activeId !== null &&
    (activeId === "diff" || activeId === "linked-items" || activeId.startsWith("pull-request"));
  // The offer is recorded even when refused, so a revisit does not retry this turn.
  const recorded = settled.run(
    RightPanelStore.set(withProactiveOffer(store, key, "proactiveDiffTurnId", runId)),
  );
  return userChanged || reviewing
    ? recorded
    : askPanel(recorded, PanelAsk.OpenChanges({}), props.diffPanelOpen, true);
}

/** apps/web useProactivePanels: the thread's visible pull requests, once per set; after subagents. */
function offerPullRequests<R, L>(
  step: ThreadViewStep<R, L>,
  props: ThreadViewProps,
  offerKey: string,
  links: ReadonlyArray<ThreadPullRequestLink>,
) {
  const key = threadKeyOf(props);
  const store = panelStoresNow().rightPanel;
  if (proactiveOfferIn(store, key, "proactivePullRequestsKey") === offerKey) return step;
  const subagents = step.model.proactiveSubagents ?? NO_PROACTIVE_SUBAGENTS;
  if (subagents.active) {
    return step.evolve({
      proactiveSubagents: { ...subagents, deferredPullRequests: { key: offerKey, links } },
    });
  }
  const [only] = links;
  const tabId =
    links.length === 1 && only !== undefined
      ? pullRequestTab(only, props.fallbackThread?.projectId ?? null).id
      : "linked-items";
  // A closed tab stays closed on a revisit: the offer is recorded even when refused.
  const recorded = step.run(
    RightPanelStore.set(withProactiveOffer(store, key, "proactivePullRequestsKey", offerKey)),
  );
  // An existing tab stays where the user left it.
  if (savedPanelTabIds(props).includes(tabId)) return recorded;
  return askPanel(
    recorded,
    links.length === 1 && only !== undefined
      ? PanelAsk.OpenPullRequest({
          host: only.host,
          repository: only.repository,
          number: only.number,
        })
      : PanelAsk.OpenSurface({ kind: "pullRequests" }),
    props.diffPanelOpen,
    true,
  );
}

/** The thread's right panel now, as the proactive offers compare it. */
const panelNow = (props: ThreadViewProps) => ({
  panelOpen: props.diffPanelOpen,
  activeId: savedPanelActiveId(props),
  tabIds: savedPanelTabIds(props),
});

/**
 * apps/web useProactivePanels' subagents offer: a child not offered before opens the Subagents
 * tab, ahead of settled pull requests while one runs (a follow-up to an offered child is
 * no new one). Once none runs, a pull request or turn diff it held back is offered.
 */
function offerSubagents<R, L>(
  step: ThreadViewStep<R, L>,
  props: ThreadViewProps,
  subagentsKey: string | null,
  activeKey: string | null,
) {
  const active = activeKey !== null;
  const previous = step.model.proactiveSubagents ?? NO_PROACTIVE_SUBAGENTS;
  const observed = step.evolve({
    ...(step.model.proactivePanelSeen === undefined ? { proactivePanelSeen: panelNow(props) } : {}),
    proactiveSubagents: active
      ? { ...previous, active }
      : { active, deferredRunId: null, deferredPullRequests: null },
  });
  const key = threadKeyOf(props);
  const store = panelStoresNow().rightPanel;
  const seen = proactiveOfferIn(store, key, "proactiveSubagentsKey");
  const alreadySeen = subagentsKey === null || subagentsKeyAlreadySeen(seen, subagentsKey);
  const offered =
    subagentsKey === null ||
    (!alreadySeen &&
      !active &&
      pullRequestsOffer(props.fallbackThread?.pullRequests ?? []) !== null)
      ? observed
      : // The union is kept even when refused, so a child dropping out does not reopen the tab.
        observed.run(
          RightPanelStore.set(
            withProactiveOffer(
              store,
              key,
              "proactiveSubagentsKey",
              mergeSubagentsKeys(seen, subagentsKey),
            ),
          ),
        );
  const panel = panelNow(props);
  const panelSeen = step.model.proactivePanelSeen ?? panel;
  const userChanged =
    panelSeen.panelOpen !== panel.panelOpen ||
    panelSeen.activeId !== panel.activeId ||
    panelSeen.tabIds.join("\n") !== panel.tabIds.join("\n");
  // apps/web resolveProactiveSubagentsOfferRevision: a new child at work reopens a closed panel
  // mid-turn, whatever the user did with it before.
  const newActiveWhileClosed =
    !panel.panelOpen &&
    seen !== null &&
    activeKey !== null &&
    !subagentsKeyAlreadySeen(seen, activeKey);
  const shown = panel.panelOpen && panel.tabIds.includes("subagents");
  const next =
    alreadySeen || offered === observed || shown || (userChanged && !newActiveWhileClosed)
      ? offered
      : askPanel(
          offered,
          PanelAsk.OpenSurface({ kind: "subagents", proactive: true }),
          props.diffPanelOpen,
          true,
        );
  if (active) return next;
  if (previous.deferredPullRequests !== null) {
    return offerPullRequests(
      next,
      props,
      previous.deferredPullRequests.key,
      previous.deferredPullRequests.links,
    );
  }
  return previous.deferredRunId === null
    ? next
    : offerTurnDiff(next, props, previous.deferredRunId);
}

/** Shows `terminalId` in the terminal drawer, opening it and moving a panel that covers it. */
function revealTerminal<R, L>(step: ThreadViewStep<R, L>, terminalId: string) {
  return step
    .evolve({ revealTerminalId: terminalId })
    .emit(ThreadViewEvents.RequestedOpenTerminal({ terminalId }));
}

/**
 * Opens the find bar with its field focused and its text selected; an open bar takes focus again.
 * As apps/web, only servers that search threads offer find.
 */
function openFind<R, L>(step: ThreadViewStep<R, L>, enabled: boolean) {
  return enabled
    ? step.evolve({ findOpen: true }).run(
        HtmlCommand.focus(FindInput, () => Component.noop),
        HtmlCommand.select(FindInput, () => Component.noop),
      )
    : step;
}

/** Text selected within this thread's timeline, as one line, for Find; empty for anything else. */
function selectedTimelineText(threadId: ThreadId): string {
  const selection = focusedSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  const node = selection.getRangeAt(0).commonAncestorContainer;
  const element = isElementOfAnyWindow(node) ? node : node.parentElement;
  const timeline = element?.closest("[data-thread-timeline]");
  if (timeline?.getAttribute("data-thread-timeline") !== threadId) return "";
  return normalizeThreadSearchQuery(selection.toString().replace(/[\r\n]+/g, " "));
}

/** apps/web openThreadFind: Find opens on the text Cmd+E picked while it was closed. */
function openSeededFind<R, L>(
  step: ThreadViewStep<R, L>,
  enabled: boolean,
  snapshot: ThreadSnapshot | null,
  threadId: ThreadId,
  scope: FindScope,
  m: M,
  server: FindServer,
) {
  const seed = step.model.findSeed;
  if (seed === null || step.model.findOpen || !enabled) return null;
  return announceFind(
    searchFind(
      openFind(step.evolve({ findSeed: null }), true),
      snapshot,
      scope,
      threadId,
      seed,
      server,
    ),
    snapshot,
    scope,
    m,
  );
}

/**
 * apps/web openThreadFind: asking for find while it is open with a query searches again from the
 * first turn on screen, so the reader can pick up from where they scrolled to.
 */
function restartFind<R, L>(
  step: ThreadViewStep<R, L>,
  wasOpen: boolean,
  snapshot: ThreadSnapshot | null,
  threadId: ThreadId,
  scope: FindScope,
  m: M,
  server: FindServer,
) {
  if (!wasOpen || !step.model.findOpen || step.model.findQuery.trim().length === 0) return step;
  return announceFind(
    searchFind(step, snapshot, scope, threadId, step.model.findQuery, server),
    snapshot,
    scope,
    m,
  );
}

function closeFind<R, L>(step: ThreadViewStep<R, L>) {
  // A reply that outgrew the list while find held it resumes at the live end, as apps/web's.
  const resumes =
    step.model.findOpen && step.model.followRelease === "following" && !step.model.atBottom;
  return step.evolve(
    resumes ? { ...closedFind, scrollRequest: scrollToEnd(step.model.scrollRequest) } : closedFind,
  );
}

/** apps/web ChatView's threadFindEnabled: the server advertises `threadFind`. */
/**
 * apps/web ChatComposer's runtimeModeCeilingDenial, for each permission mode the policy refuses
 * (the composer reads the one it shows); the fallback is the broadest mode its provider supports
 * that the policy allows.
 */
function runtimeModeDenialsOf(
  config: AsyncResult.AsyncResult<ServerConfig, unknown>,
  provider: ProviderInstanceId | undefined,
  m: M,
) {
  return Option.match(AsyncResult.value(config), {
    onNone: () => ({}),
    onSome: (value) => {
      const policy = value.managedPolicy;
      const modes = compatibleRuntimeModes(
        value.providers.find((candidate) => candidate.instanceId === provider)
          ?.supportedRuntimeModes,
      );
      return Object.fromEntries(
        RuntimeModeValue.literals.flatMap((runtimeMode) => {
          const title = managedRuntimeModeDenial(policy, runtimeMode, m);
          return title === undefined
            ? []
            : [
                [
                  runtimeMode,
                  { title, fallback: clampManagedRuntimeMode(policy, runtimeMode, modes) ?? null },
                ],
              ];
        }),
      );
    },
  });
}

/**
 * apps/web resolveLocalCheckoutBranchMismatch's inputs: a thread with a branch that works in the
 * project folder itself (local mode), not a worktree or one being prepared.
 */
function localCheckoutOf(props: ThreadViewProps, snapshot: ThreadSnapshot | null) {
  const branch = snapshot?.detail.branch ?? props.fallbackThread?.branch ?? null;
  const worktreePath =
    snapshot === null ? (props.fallbackThread?.worktreePath ?? null) : snapshot.meta.worktreePath;
  return branch && worktreePath === null && snapshot?.meta.worktreePending !== true && props.cwd
    ? { cwd: props.cwd, branch }
    : null;
}

/** apps/web's openMarkdownMedia: the file in the lightbox, which can add it to this thread. */
const previewMedia = (
  props: Pick<ThreadViewProps, "threadId" | "environmentId">,
  path: string,
  kind: "image" | "video",
) =>
  PreviewMedia.make({
    threadId: props.threadId,
    environmentId: props.environmentId,
    attachTo: props.threadId,
    path,
    kind,
  });

/** What chat markdown needs to know about the host's paths, from its config. */
const hostPathsOf = (
  config: {
    readonly homeDirectory?: string;
    readonly environment: { readonly capabilities: { readonly windowsDrivePaths?: boolean } };
  } | null,
) => ({
  windowsDrivePaths: config?.environment.capabilities.windowsDrivePaths ?? null,
  homeDirectory: config?.homeDirectory ?? null,
});

/** apps/web resolveLocalCheckoutBranchMismatch and branchMismatchKey. */
function branchMismatchOf(
  props: ThreadViewProps,
  snapshot: ThreadSnapshot | null,
  checkout: AsyncResult.AsyncResult<VcsStatusResult, unknown>,
) {
  const local = localCheckoutOf(props, snapshot);
  const current = Option.getOrNull(AsyncResult.value(checkout))?.refName ?? null;
  if (local === null || !current || current === local.branch) return null;
  return {
    key: `${props.threadId}:${local.branch}:${current}`,
    threadBranch: local.branch,
    currentBranch: current,
  };
}

/** The composer's branch-change notice, unless dismissed this session. */
function branchMismatchBanner(
  props: ThreadViewProps,
  snapshot: ThreadSnapshot | null,
  checkout: AsyncResult.AsyncResult<VcsStatusResult, unknown>,
  state: {
    readonly dismissed: ReadonlyArray<string>;
    readonly revealed: string | null;
    readonly canWrite: boolean;
    readonly restoring: boolean;
  },
) {
  const mismatch = branchMismatchOf(props, snapshot, checkout);
  return mismatch === null || state.dismissed.includes(mismatch.key)
    ? null
    : {
        ...mismatch,
        restoreDisabled: !state.canWrite || state.restoring,
        restoring: state.restoring,
        revealed: state.revealed === mismatch.key,
      };
}

/** apps/web useThreadHandoffBannerItem's state: a thread awaiting adoption, else its move. */
function handoffBanner(
  thread: ThreadItem | null,
  access: {
    readonly dismissed: ReadonlyArray<string>;
    readonly linksOffered: boolean;
    readonly operate: boolean;
    readonly busy: boolean;
  },
) {
  if (thread === null) return null;
  const handoff = thread.handoff ?? null;
  const canMove = access.linksOffered && access.operate;
  if (handoff === null) {
    return thread.awaitsAdoption === true
      ? {
          state: "adopt" as const,
          handoffId: "",
          machine: "",
          origin: thread.linkOrigin ?? "",
          error: null,
          canMove,
          canAdopt: access.operate,
          busy: access.busy,
        }
      : null;
  }
  if (handoff.state === "failed" && access.dismissed.includes(handoff.handoffId)) return null;
  return {
    state: handoff.state,
    handoffId: handoff.handoffId,
    machine: handoff.label,
    origin: thread.linkOrigin ?? "",
    error: handoff.state === "failed" ? handoff.lastError : null,
    canMove,
    canAdopt: access.operate,
    busy: access.busy,
  };
}

/** apps/web ChatView's find options, for the thread's provider and folder. */
function findServer($: {
  readonly props: Pick<ThreadViewProps, "theme" | "cwd" | "fallbackThread">;
  readonly queries: {
    readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
    readonly thread: Parameters<typeof snapshotOf>[0];
  };
  readonly reads: { readonly i18n: { readonly locale: string } };
}): FindServer {
  const snapshot = snapshotOf($.queries.thread);
  return findServerOf(Option.getOrNull(AsyncResult.value($.queries.config)), {
    theme: $.props.theme,
    provider: snapshot?.detail.provider ?? $.props.fallbackThread?.provider,
    cwd: snapshot?.meta.worktreePath ?? $.props.cwd,
    noneSelectedLabel: noneSelectedLabel(messagesFor($.reads.i18n.locale)),
  });
}

/** What the thread's find reads its text against: its folder and its host's drive paths. */
function findScope($: {
  readonly props: Pick<ThreadViewProps, "cwd" | "fallbackThread">;
  readonly queries: {
    readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
    readonly thread: Parameters<typeof snapshotOf>[0];
  };
}): FindScope {
  return findScopeOf(
    Option.getOrNull(AsyncResult.value($.queries.config)),
    snapshotOf($.queries.thread)?.meta.worktreePath ??
      $.props.fallbackThread?.worktreePath ??
      $.props.cwd,
  );
}

function threadFindEnabled(config: AsyncResult.AsyncResult<ServerConfig, unknown>): boolean {
  return Option.match(AsyncResult.value(config), {
    onNone: () => false,
    onSome: (value) => value.threadFind === true,
  });
}

/** A new find query, from the first turn on screen or a start message (threadFind.ts). */
function searchFind<R, L>(
  $: ThreadViewStep<R, L>,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  threadId: ThreadId,
  value: string,
  server: FindServer,
  start?: FindStartAt,
) {
  const plan = searchFindPlan($.model, snapshot, scope, value, $.model.firstVisibleRowId, start);
  const step = $.evolve(plan.patch);
  return plan.search === null
    ? step
    : step.run(SearchThreadFind.make({ ...plan.search, threadId, ...server }));
}

/** Next or previous match: locally, or through the server while it holds the selection. */
function stepFind<R, L>(
  $: ThreadViewStep<R, L>,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  threadId: ThreadId,
  delta: number,
  m: M,
  server: FindServer,
) {
  const plan = stepFindPlan($.model, snapshot, scope, delta);
  if (plan === null) return $;
  return plan._tag === "Local"
    ? announceFind($.evolve(plan.patch), snapshot, scope, m)
    : $.run(SearchThreadFind.make({ ...plan.search, threadId, ...server }));
}

function announceFind<R, L>(
  step: ThreadViewStep<R, L>,
  snapshot: ThreadSnapshot | null,
  scope: FindScope,
  m: M,
) {
  const patch = findAnnouncementPatch(step.model, snapshot, scope, m);
  return patch === null ? step : step.evolve(patch);
}

/** Turns the title into a field holding `title`, focused with its text selected. */
function startRename<R, L>(step: ThreadViewStep<R, L>, title: string) {
  // apps/web: a session that may not change threads cannot rename one.
  if (step.model.operateGranted === false) return step;
  return step.evolve({ isRenamingTitle: true, titleDraft: title }).run(
    HtmlCommand.focus(TitleInput, () => Component.noop),
    HtmlCommand.select(TitleInput, () => Component.noop),
  );
}

/**
 * apps/web's paste-to-focus: a paste that lands on the conversation or the composer's empty space
 * (a click there blurs the prompt) has no field to go into, so the composer takes it. Chromium
 * aims it at a nearby button the click left the selection in, which only a focused one keeps.
 */
const pasteGoesToComposer = () => {
  const active = typeof document === "undefined" ? null : focusedActiveElement();
  return (
    active === null ||
    (active.closest(PASTE_TARGETS) === null &&
      active.closest(INTERACTIVE) === null &&
      active.closest('[data-v2-item-type="secret_request"]') === null &&
      openFloatingLayer() === null)
  );
};

/** A paste outside the prompt, which the composer takes when nothing else does. */
const outsidePasteMessage = (
  subagent: boolean,
  { text, files }: { readonly text: string; readonly files: ReadonlyArray<File> },
) =>
  subagent || !pasteGoesToComposer()
    ? undefined
    : text.length > 0
      ? ThreadViewMessage.PastedOutsideComposer({ text })
      : // A pasted screenshot or file has no field to land in either.
        files.length > 0
        ? ThreadViewMessage.DroppedFiles({ files: [...files] })
        : window.desktopBridge?.takeWslImagePaste !== undefined
          ? ThreadViewMessage.PastedEmptyOutsideComposer()
          : undefined;

const PASTE_TARGETS = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
  "[data-terminal-owner]",
].join(",");

/**
 * The composer's `fork` prop: omitted while a question, approval or queued edit owns its draft,
 * as apps/web's canRunThreadCommand; otherwise whether `/fork` has a reply to start from.
 */
const forkPropOf = (
  model: ThreadViewModel,
  snapshot: ThreadSnapshot | null,
  hasPendingApproval: boolean,
): { readonly fork?: boolean } =>
  snapshot === null ||
  hasPendingApproval ||
  model.editingQueuedRunId !== null ||
  snapshot.meta.pendingQuestions.length > 0
    ? {}
    : {
        fork:
          model.operateGranted !== false &&
          snapshot.meta.forkTarget !== undefined &&
          snapshot.meta.forkTarget !== null,
      };

/** Hands the composer an ask. */
function rewindCommand(
  threadId: ThreadId,
  rewind: NonNullable<ThreadViewModel["pendingRewind"]>,
  withAttachments: boolean,
) {
  return RewindThread.make({
    threadId,
    checkpointId: rewind.checkpointId,
    scopeId: rewind.scopeId,
    restoreFiles: rewind.restoreFiles,
    restoredText: rewind.text,
    messageId: rewind.messageId,
    restoreAttachments: withAttachments,
  });
}

function askComposer<R, L>(step: ThreadViewStep<R, L>, ask: ComposerAsk) {
  const seq = step.model.requestSeq + 1;
  return step.evolve({ requestSeq: seq, composerRequest: { seq, ask } });
}

/** apps/web ChatView's forkEnabled, less what the composer's `fork` prop already rules out. */
const canForkNow = (model: ThreadViewModel, snapshot: ThreadSnapshot) =>
  model.operateGranted !== false &&
  model.editingQueuedRunId === null &&
  snapshot.meta.pendingQuestions.length === 0 &&
  !snapshot.rows.some((row) => row._tag === "ApprovalRequest" && row.status === "pending");

const forkUnavailable = <R, L>(step: ThreadViewStep<R, L>, m: M) =>
  step.send(
    Toast.Owner,
    Toast.add({ id: "thread-fork-latest", variant: "info", title: m(FORK_UNAVAILABLE) }),
  );

/**
 * apps/web's forkLatest (client-runtime resolveLatestForkTarget): load history until the last
 * completed reply is known, then have the composer take `/fork` out of the draft it still holds.
 */
function resolveForkRequest<R, L>(
  step: ThreadViewStep<R, L>,
  snapshot: ThreadSnapshot | null,
  props: Pick<ThreadViewProps, "threadId">,
  m: M,
) {
  const request = step.model.forkRequest;
  if (request === null || request.state === "loading" || snapshot === null) return step;
  if (request.state === "paged" && snapshot.meta.loadingEarlier) return step;
  const target = canForkNow(step.model, snapshot) ? (snapshot.meta.forkTarget ?? null) : null;
  if (target?._tag === "load" && target.cursor !== request.cursor) {
    return step
      .evolve({ forkRequest: { ...request, state: "loading", cursor: target.cursor } })
      .run(
        LoadForkPage.make({
          threadId: props.threadId,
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

function revealCitation<R, L>(
  step: ThreadViewStep<R, L>,
  snapshot: ThreadSnapshot | null,
  props: Pick<ThreadViewProps, "threadId" | "poppedOutThreads">,
  m: M,
) {
  const { threadId } = props;
  const request = step.model.citationReveal;
  if (request === null || request.state === "revealed" || request.state === "shown") return step;
  if (snapshot === null) return step;
  const { parentLink, parentThreadId } = snapshot.meta;
  const citation = parseAssistantCitationHref(request.href);
  // A parent in its own window shows no side chat tab, so the quote stays on this route.
  if (
    citation !== null &&
    parentLink === "sideChat" &&
    parentThreadId !== null &&
    props.poppedOutThreads?.includes(parentThreadId) !== true
  ) {
    return step
      .evolve({ citationReveal: null })
      .run(
        OpenCitationSource.make({ path: citationPath(citation, parentThreadId), replace: true }),
      );
  }
  const rowId = rowOfEntry(snapshot.rows, request.messageId);
  if (rowId !== null) {
    return step.evolve({
      citationReveal: { ...request, state: "revealed" },
      scrollRequest: { rowId, nonce: step.model.scrollRequest.nonce + 1, align: "center" },
      // The jump moves the reader as their own scroll does, so landing short of the end shows Scroll to end.
      followRelease:
        step.model.followRelease === "following" ? "navigated" : step.model.followRelease,
    });
  }
  if (request.state === "loading") return step;
  if (request.state === "paged" && snapshot.meta.loadingEarlier) return step;
  // apps/web loadCitedHistory: a page that opened deferred turn folds made progress, so only the
  // rest use up the budget.
  const folds = snapshot.meta.deferredTurnFolds;
  const attempts = request.attempts + (folds >= request.folds ? 1 : 0);
  const unloaded = hasUnloadedHistory(snapshot);
  if (unloaded && attempts < MAX_CITATION_PAGES) {
    return step
      .evolve({ citationReveal: { ...request, state: "loading", attempts, folds } })
      .run(LoadCitedPage.make({ threadId, messageId: request.messageId, nonce: request.nonce }));
  }
  // With nothing older to load, it can still be newer than the copy shown while the thread syncs.
  if (!unloaded && snapshot.meta.catchingUp) return step;
  return step.evolve({
    citationReveal: null,
    actionError: m(msg("Could not open the cited response")),
  });
}

/** apps/web GuestShareIndicator: who the thread is shared with, and the way to end it. */
function renderGuestShareIndicator(
  h: H,
  m: M,
  share: NonNullable<ThreadMeta["guestShare"]>,
  nowMs: number,
  canOperate: boolean,
) {
  // The share stays on the thread after it expires, until the owner clears it.
  const status =
    Date.parse(share.expiresAt) <= nowMs
      ? m(msg("Guest link expired"))
      : share.guestName !== null
        ? m(msg`${{ guestName: share.guestName }} is a guest`)
        : m(msg("Guest link active"));
  return h.div
    .key("guest-share")
    .class("flex shrink-0 items-center gap-1 text-xs text-muted-foreground")
    .children(
      LucideIcon(h, User, { size: 14 }).attr("aria-hidden", "true").attr("class", "size-3.5"),
      h.span.children(status),
      Button(h, {
        variant: "ghost-muted",
        size: "xs",
        disabled: !canOperate,
        onPress: ThreadViewMessage.PressedStopGuestShare({ shareId: share.id }),
      }).children(m(msg("Stop sharing"))),
    );
}

/**
 * apps/web GuestPendingMessages: a guest's messages wait at the end of the timeline until the
 * owner sends or dismisses each one. Sent ones then show as normal messages with the guest's name.
 */
function renderGuestPendingMessages(
  h: H,
  m: M,
  share: NonNullable<ThreadMeta["guestShare"]>,
  owner: { readonly threadId: ThreadId; readonly canOperate: boolean },
) {
  const pending = share.messages.filter((message) => message.status === "pending");
  if (pending.length === 0) return null;
  const guestName = share.guestName ?? m(msg("Guest"));
  // apps/web: the guest's images open as one gallery, as the thread's own media.
  const gallery = pending.flatMap((message) =>
    (message.attachments ?? []).filter(isImageAttachment).map((image) => ({
      attachmentId: image.id,
      name: image.name,
      sizeBytes: image.sizeBytes,
    })),
  );
  const attachments = (message: (typeof pending)[number]) => {
    const images = (message.attachments ?? []).filter(isImageAttachment);
    const files = (message.attachments ?? []).filter(isFileAttachment);
    if (images.length === 0 && files.length === 0) return null;
    return h.div.class("flex flex-col items-end gap-2").children(
      images.length > 0 &&
        h.div.class("grid w-[210px] grid-cols-2 gap-2").children(
          images.map((image) =>
            h.div
              .key(image.id)
              .class(
                "aspect-[4/3] overflow-hidden rounded-lg border border-border/80 bg-background/70",
              )
              .children(
                AttachmentImage(h, {
                  key: image.id,
                  props: {
                    attachmentId: image.id,
                    name: image.name,
                    sizeBytes: image.sizeBytes,
                    guestShareId: null,
                    fit: "cover",
                    gallery,
                    attachTo: owner.threadId,
                  },
                }),
              ),
          ),
        ),
      files.map((file) =>
        PlainButton(h, {
          onPress: ThreadViewMessage.RequestedOpenAttachment({
            attachment: {
              attachmentId: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
            },
          }),
        })
          .key(`file:${file.id}`)
          .attr("aria-label", m(msg`Preview ${{ name: file.name }}`))
          .class("flex min-w-0 cursor-pointer items-center gap-2 py-1 text-sm hover:underline")
          .children(
            FileTypeIcon(h, file.name, 16),
            h.span.class("min-w-0 truncate").children(file.name),
            h.span
              .class("shrink-0 text-xs text-muted-foreground")
              .children(formatAttachmentSize(file.sizeBytes, m, localeOf(m))),
          ),
      ),
    );
  };
  return h.ol
    .key("guest-pending")
    .attr(
      "aria-label",
      m(
        msg`${plural({ count: pending.length }, { one: part`${{ count: pending.length }} guest message waiting`, other: part`${{ count: pending.length }} guest messages waiting` })}`,
      ),
    )
    .attr("aria-live", "polite")
    .class("flex flex-col gap-4 pb-4")
    .children(
      pending.map((message) =>
        h.li
          .key(message.id)
          .class("flex flex-col items-end gap-1")
          .children(
            // Keeps the absolute sr-only label inside the timeline, so it cannot extend the chat column.
            h.p
              .class("relative me-1 text-2xs text-guest-foreground")
              .children(
                guestName,
                h.span
                  .class("sr-only")
                  .children(
                    " ",
                    m(msg({ context: "marks the sender of a message as a guest" })`(guest)`),
                  ),
              ),
            h.div
              .class(
                "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl border border-dashed border-guest/50 bg-transparent p-3 text-foreground",
              )
              .children(
                attachments(message),
                message.text &&
                  h.p
                    .class("text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]")
                    .children(message.text),
              ),
            owner.canOperate &&
              h.div.class("flex items-center gap-1 pe-1").children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "xs",
                  onPress: ThreadViewMessage.PressedResolveGuestMessage({
                    guestMessageId: message.id,
                    decision: "dismiss",
                  }),
                })
                  .attr("aria-label", m(msg`Dismiss message from ${{ guestName }}`))
                  .children(m(msg("Dismiss"))),
                Button(h, {
                  size: "xs",
                  onPress: ThreadViewMessage.PressedResolveGuestMessage({
                    guestMessageId: message.id,
                    decision: "send",
                  }),
                })
                  .attr("aria-label", m(msg`Send message from ${{ guestName }}`))
                  .children(m(msg("Send"))),
              ),
          ),
      ),
    );
}

const THREAD_ACTIONS_MENU = "thread-actions";
/** The header's thread title; cancelling a rename returns focus to it, as apps/web. */
const TitleButton = Html.ref("ThreadTitleButton", "button");
const TitleInput = Html.ref("ThreadTitleInput", "input");
const FindInput = Html.ref("ThreadFindInput", "input");

/**
 * The title inside its menu button. As apps/web, a plain double-click on it renames; one with a
 * modifier key, or on the chevron beside it, does not.
 */
function titleHeading(h: H, model: ThreadViewModel, title: string) {
  return h.h2
    .class("min-w-0 truncate")
    .on("dblclick", ({ shift, ctrl, alt, meta }) =>
      shift || ctrl || alt || meta || model.operateGranted === false
        ? undefined
        : ThreadViewMessage.PressedStartRename(),
    )
    .children(title);
}

/**
 * apps/web ChatHeader: pressing a breadcrumb button while renaming drops the edit instead of saving
 * it; any other blur saves it. The press lands before the title field's blur, which then finds
 * nothing to save.
 */
function cancelRename(model: ThreadViewModel) {
  return model.isRenamingTitle ? ThreadViewMessage.PressedHeaderButtonWhileRenaming() : undefined;
}

/** As apps/web ChatHeader: a project / thread breadcrumb and the three panel toggles. */
function renderHeader(
  h: H,
  m: M,
  model: ThreadViewModel,
  options: {
    readonly projectTitle: string;
    readonly projectIcon: ProjectItem["icon"];
    readonly projectFaviconUrl: string | null;
    readonly cwd: string;
    readonly title: string;
    readonly menuItems: ReadonlyArray<SidebarMenuItem>;
    readonly parentThreadId: ThreadId | null;
    readonly parentTitle: string | null;
    /** The linked environment whose agent started the thread (apps/web's linkOrigin label). */
    readonly linkOrigin: string | null;
    readonly detailsOpen: boolean;
    readonly terminalOpen: boolean;
    readonly rightPanelOpen: boolean;
    readonly guestShare: ThreadMeta["guestShare"];
    readonly canOperate: boolean;
    readonly nowMs: number;
    readonly keybindings: ResolvedKeybindingsConfig;
  },
) {
  // apps/web's PanelLayoutControls: each toggle's tooltip below it, with its shortcut.
  const toggle = (
    pressed: boolean,
    label: string,
    tooltip: string,
    message: ThreadViewMessage,
    node: Parameters<typeof LucideIcon>[1],
  ) =>
    Tooltip.Trigger(h, {
      key: label,
      label: tooltip,
      side: "bottom",
      render: (trigger) =>
        Toggle(h, {
          pressed,
          variant: "ghost",
          size: "sm",
          onPressedChange: () => message,
          element: trigger(h.button),
        })
          .attr("aria-label", label)
          .children(LucideIcon(h, node, { size: 16 }).attr("class", "size-4 shrink-0 opacity-80")),
    });
  const withShortcut = (
    command: "threadPanel.toggle" | "terminal.toggle" | "rightPanel.toggle",
    plain: string,
    shortcut: (shortcut: string) => string,
  ) => {
    const label = shortcutLabelForCommand(command, { keybindings: options.keybindings });
    return label === null ? plain : shortcut(label);
  };
  return h.header
    .attr("data-chat-header", "true")
    .class(
      "workspace-titlebar relative flex h-[52px] min-h-[52px] shrink-0 items-center gap-3 bg-background ps-5 pe-[13px]",
    )
    .children(
      h.nav
        .attr("aria-label", m(msg("Thread breadcrumb")))
        .class("min-w-0 flex-1 overflow-clip")
        // apps/web ChatHeader: a right-click anywhere on the breadcrumb opens the thread's menu.
        .on(
          "contextmenu",
          () =>
            model.isRenamingTitle
              ? undefined
              : ThreadViewMessage.RequestedTitleMenu({ open: true }),
          { preventDefault: true },
        )
        .children(
          h.ol.class("m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm sm:gap-3").children(
            h.li
              .class("flex min-w-0 shrink items-center font-medium text-muted-foreground")
              .on("pointerdown", () => cancelRename(model))
              .children(
                PlainButton(h, { onPress: ThreadViewMessage.PressedNewThreadInProject() })
                  .attr("aria-label", m(msg`New thread in ${{ project: options.projectTitle }}`))
                  .attr("title", m(msg`New thread in ${{ project: options.projectTitle }}`))
                  .class(
                    "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  )
                  .children(
                    ProjectAvatar(
                      h,
                      {
                        title: options.projectTitle,
                        icon: options.projectIcon ?? null,
                        faviconUrl: options.projectFaviconUrl,
                      },
                      14,
                    ),
                    h.span.class("min-w-0 truncate").children(options.projectTitle),
                  ),
              ),
            h.li
              .attr("aria-hidden", "true")
              .class("flex shrink-0 items-center text-muted-foreground/60")
              .children(h.span.class("block py-1.5").children("/")),
            options.parentThreadId !== null &&
              h.li
                .class("flex min-w-0 shrink items-center font-medium text-muted-foreground")
                .on("pointerdown", () => cancelRename(model))
                .children(
                  PlainButton(h, {
                    onPress: ThreadViewMessage.PressedOpenThread({
                      threadId: options.parentThreadId,
                    }),
                  })
                    .attr(
                      "aria-label",
                      options.parentTitle
                        ? m(msg`Open parent thread: ${{ title: options.parentTitle }}`)
                        : m(msg("Open parent thread")),
                    )
                    .attr("title", options.parentTitle ?? undefined)
                    // Handled here, so the breadcrumb's own right-click, the thread's menu, waits.
                    .on(
                      "contextmenu",
                      ({ x, y }) =>
                        options.parentThreadId === null
                          ? undefined
                          : ThreadViewMessage.PressedParentMenuAt({
                              threadId: options.parentThreadId,
                              x,
                              y,
                            }),
                      { preventDefault: true },
                    )
                    .class(
                      "inline-flex min-w-0 max-w-[16rem] cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground",
                    )
                    .children(
                      h.span
                        .attr("aria-hidden", "true")
                        .class("truncate")
                        .children(options.parentTitle ?? "..."),
                    ),
                ),
            options.parentThreadId !== null &&
              h.li
                .attr("aria-hidden", "true")
                .class("flex shrink-0 items-center text-muted-foreground/60")
                .children(h.span.class("block py-1.5").children("/")),
            h.li
              .attr("aria-current", "page")
              .class("flex min-w-10 flex-1 items-center font-medium text-foreground")
              .children(
                model.isRenamingTitle
                  ? Input(h, {
                      value: model.titleDraft,
                      size: "sm",
                      onUpdate: (value) => ThreadViewMessage.UpdatedTitleDraft({ value }),
                    })
                      .attr("aria-label", m(msg("Thread title")))
                      .ref(TitleInput)
                      .on(
                        "keydown",
                        ({ key }) => {
                          if (key === "Enter") {
                            return ThreadViewMessage.SubmittedRename({ fromKey: true });
                          }
                          if (key === "Escape") return ThreadViewMessage.CancelledRename();
                          return undefined;
                        },
                        { preventDefault: true },
                      )
                      .on("blur", () => ThreadViewMessage.SubmittedRename({}))
                  : Menu.Root(h, {
                      key: THREAD_ACTIONS_MENU,
                      props: {
                        open: model.titleMenuOpen,
                        items: kitItems(options.menuItems),
                        // apps/web: the menu's left edge under the title button's.
                        align: "start",
                      },
                      onEmit: Menu.events(h, {
                        onOpen: () => ThreadViewMessage.RequestedTitleMenu({ open: true }),
                        onClose: () => ThreadViewMessage.RequestedTitleMenu({ open: false }),
                        onPick: (value) =>
                          options.menuItems.some((item) => item.id === value && item.children)
                            ? undefined
                            : ThreadViewMessage.PickedThreadAction({ value }),
                      }),
                      view: (menu) =>
                        h.div.class("contents").children(
                          menu
                            .trigger({ element: h.button })
                            .ref(TitleButton)
                            .attr(
                              "aria-label",
                              m(msg`Thread actions for ${{ title: options.title }}`),
                            )
                            .attr("title", bidiTitle(options.title))
                            .class(
                              "group/thread-title inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            )
                            .children(
                              titleHeading(h, model, options.title),
                              LucideIcon(h, ChevronDown, { size: 14 }).attr(
                                "class",
                                "size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/thread-title:opacity-100 group-focus-visible/thread-title:opacity-100",
                              ),
                            ),
                          // apps/web's thread menu is its context menu: as wide as its rows.
                          Menu.Popup(h, menu, { width: "context" })
                            .attr(
                              "aria-label",
                              m(msg`Thread actions for ${{ title: options.title }}`),
                            )
                            .children(
                              threadMenuRows(h, menu, options.menuItems, model.titleSubmenu),
                            ),
                        ),
                    }),
                !model.isRenamingTitle &&
                  options.linkOrigin !== null &&
                  options.linkOrigin.length > 0 &&
                  Tooltip.Trigger(h, {
                    key: "link-origin",
                    label: m(
                      msg`Started by an agent on ${{ origin: options.linkOrigin }} through a linked environment.`,
                    ),
                    side: "bottom",
                    render: (trigger) =>
                      trigger(h.button.attr("type", "button"))
                        .attr("data-slot", "badge")
                        .class(badgeClass({ variant: "info", size: "sm" }), "ms-2 shrink-0")
                        .children(m(msg`From ${{ origin: options.linkOrigin }}`)),
                  }),
              ),
          ),
        ),
      options.guestShare !== null &&
        h.div
          .class("contents")
          .children(
            renderGuestShareIndicator(h, m, options.guestShare, options.nowMs, options.canOperate),
          ),
      Tooltip.Provider(h, {
        key: "panel-layout-tips",
        props: {},
        view: () =>
          h.div
            .attr("data-panel-layout-controls", "true")
            .class("flex h-full shrink-0 items-center gap-1")
            .onMount(PreloadPanelOnIntent({}))
            .children(
              toggle(
                options.detailsOpen,
                m(msg("Toggle thread details panel")),
                withShortcut("threadPanel.toggle", m(msg("Toggle thread details")), (shortcut) =>
                  m(msg`Toggle thread details (${{ shortcut }})`),
                ),
                ThreadViewMessage.ToggledDetailsCard(),
                SquareMenu,
              ),
              // With the right panel open, the panel draws these two, as apps/web does.
              !options.rightPanelOpen &&
                toggle(
                  options.terminalOpen,
                  m(msg("Toggle terminal drawer")),
                  withShortcut("terminal.toggle", m(msg("Toggle terminal drawer")), (shortcut) =>
                    m(msg`Toggle terminal drawer (${{ shortcut }})`),
                  ),
                  ThreadViewMessage.PressedToggleTerminal(),
                  PanelBottom,
                ),
              !options.rightPanelOpen &&
                toggle(
                  options.rightPanelOpen,
                  m(msg("Toggle right panel")),
                  withShortcut("rightPanel.toggle", m(msg("Toggle right panel")), (shortcut) =>
                    m(msg`Toggle right panel (${{ shortcut }})`),
                  ),
                  ThreadViewMessage.PressedToggleDiffPanel(),
                  PanelRight,
                ),
            ),
      }),
    );
}

/**
 * apps/web ChatView providerStartingRun before the server has the run: a send whose provider
 * still has to start names that provider instance, not the thinking brain.
 */
export const dispatchStarting = (
  snapshot: ThreadSnapshot,
  provider: ProviderInstanceId,
  config: AsyncResult.AsyncResult<ServerConfig, unknown>,
): { readonly label: string; readonly driver: string } | null => {
  const startup = snapshot.meta.providerStartups?.[provider];
  const entry = Option.getOrNull(AsyncResult.value(config))?.providers.find(
    (candidate) => candidate.instanceId === provider,
  );
  if (startup === null || entry === undefined) return null;
  const label = presentProviderStarting({
    instanceId: provider,
    driver: entry.driver,
    displayName: entry.displayName,
    phase: startup?.phase,
  }).providerStartingLabelMsg;
  return label === undefined ? null : { label: asText(label), driver: entry.driver };
};

/** The dispatch's starting row ends the timeline until the thread's run takes over. */
export const withDispatchStartingRow = (
  rows: ReadonlyArray<ThreadRow>,
  starting: { readonly label: string; readonly driver: string } | null,
): ReadonlyArray<ThreadRow> =>
  starting === null || rows.some((row) => row._tag === "Working" || row._tag === "Thinking")
    ? rows
    : [...rows, ThreadRow.Thinking({ id: "thinking:dispatch", starting })];

/** The thread view's part of apps/web's getShortcutContext. */
const threadShortcutValues = (
  props: ThreadViewProps,
  snapshot: ThreadSnapshot | null,
): ShortcutValues => ({
  terminalOpen: props.terminalOpen,
  rightPanelOpen: props.diffPanelOpen,
  turnRunning: snapshot !== null && isThreadActiveStatus(snapshot.detail.status),
  draftThreadRoute: false,
});

/** The home machine, when it is not the thread's own. */
const awayHomeOf = (props: Pick<ThreadViewProps, "environmentId" | "homeEnvironmentId">) =>
  props.homeEnvironmentId === undefined || props.homeEnvironmentId === props.environmentId
    ? null
    : props.homeEnvironmentId;

/** apps/web's primaryServerKeybindingsAtom: the keymap the app's shortcuts follow. */
const appKeybindingsOf = (
  props: Pick<ThreadViewProps, "environmentId" | "homeEnvironmentId">,
  queries: {
    readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
    readonly homeConfig: AsyncResult.AsyncResult<ServerConfig, unknown>;
  },
) => keybindingsOf(awayHomeOf(props) === null ? queries.config : queries.homeConfig);

/** What the title menu offers: the server's support and this session's scope, as apps/web reads them. */
function menuAccess(
  model: ThreadViewModel,
  snapshot: ThreadSnapshot | null,
  props: ThreadViewProps,
  config: AsyncResult.AsyncResult<ServerConfig, unknown>,
  keybindings: ResolvedKeybindingsConfig,
): ThreadMenuAccess {
  const loaded = Option.getOrNull(AsyncResult.value(config));
  return {
    canFind: loaded?.threadFind === true,
    configLoaded: loaded !== null,
    supportsAutoSettleOptOut: loaded?.environment.capabilities.threadAutoSettleOptOut === true,
    canOperate: model.operateGranted !== false,
    canMoveWorkspace: canMoveWorkspace(model, snapshot, props),
    canContinueElsewhere:
      offersLinkedEnvironments(loaded) &&
      model.operateGranted !== false &&
      (snapshot?.meta.handoffActive ?? props.fallbackThread?.handoffActive) !== true,
    shortcutLabel: (command) => shortcutLabelForCommand(command, { keybindings }),
  };
}

/** apps/web's openThreadsAtLastUserMessage, or null until the settings load. */
const openAtLastUserMessageOf = (settings: AsyncResult.AsyncResult<ClientSettings, unknown>) =>
  Option.match(AsyncResult.value(settings), {
    onNone: () => null,
    onSome: (value) => value.openThreadsAtLastUserMessage,
  });

/** A client setting once loaded, else its default. */
function clientSetting<
  K extends
    | "confirmThreadArchive"
    | "confirmThreadDelete"
    | "confirmThreadUnpin"
    | "openThreadsAtLastUserMessage",
>(settings: AsyncResult.AsyncResult<ClientSettings, unknown>, key: K, fallback: boolean): boolean {
  return Option.match(AsyncResult.value(settings), {
    onNone: () => fallback,
    onSome: (value) => value[key],
  });
}

/** A thread the app's list has not delivered yet: enough for the title menu's rows. */
/** apps/web's move menu rule: the machine allows it; no subagent or side chat, and not moving. */
function canMoveWorkspace(
  model: ThreadViewModel,
  snapshot: ThreadSnapshot | null,
  props: ThreadViewProps,
) {
  const meta = snapshot?.meta;
  return (
    model.workspaceAccess?.canMove === true &&
    (meta === undefined
      ? props.fallbackThread?.handoffActive !== true
      : meta.parentLink === null && !meta.handoffActive)
  );
}

/** The folder check one failure needs; a new failure or Check again asks again. */
function workspaceCheckKey(
  model: ThreadViewModel,
  snapshot: ThreadSnapshot | null,
  props: ThreadViewProps,
) {
  const meta = snapshot?.meta;
  const missing = meta?.missingWorkspace ?? null;
  const path = meta?.worktreePath ?? props.fallbackThread?.worktreePath ?? props.cwd;
  return missing === null || missing.path !== path
    ? null
    : JSON.stringify([path, missing.failureKey, model.workspaceCheckNonce]);
}

function workspaceCheckSubscription(
  model: ThreadViewModel,
  snapshot: ThreadSnapshot | null,
  props: ThreadViewProps,
) {
  const key = workspaceCheckKey(model, snapshot, props);
  const path = snapshot?.meta.missingWorkspace?.path;
  return (
    key !== null &&
    path !== undefined &&
    Subscription.make("workspace-check", key, (checkKey) =>
      Stream.fromEffect(
        Effect.flatMap(SidebarApi.SidebarApi, (api) => api.isDirectory(path)).pipe(
          Effect.match({
            onSuccess: (present) =>
              ThreadViewMessage.CheckedWorkspace({
                key: checkKey,
                state: present ? "present" : "missing",
              }),
            onFailure: () => ThreadViewMessage.CheckedWorkspace({ key: checkKey, state: "failed" }),
          }),
        ),
      ),
    )
  );
}

/**
 * apps/web ChatView's missingWorkspace: the latest failure says this thread's folder is gone and
 * the check has not found it. A failed check (no filesystem read) does not block sending.
 */
function missingWorkspaceOf(
  model: ThreadViewModel,
  snapshot: ThreadSnapshot | null,
  props: ThreadViewProps,
) {
  const meta = snapshot?.meta;
  const key = workspaceCheckKey(model, snapshot, props);
  if (meta === undefined || meta.missingWorkspace === null || key === null) return null;
  const check = model.workspaceCheck?.key === key ? model.workspaceCheck.state : null;
  if (check === "present" || check === "failed") return null;
  const worktreePath = meta.worktreePath ?? props.fallbackThread?.worktreePath ?? null;
  return {
    path: meta.missingWorkspace.path,
    checking: check === null,
    changeProject:
      !worktreePath &&
      !isScratchProject({ workspaceRoot: props.cwd }, model.workspaceAccess?.scratchRoot),
    canMove: canMoveWorkspace(model, snapshot, props) && !meta.archived,
  };
}

function placeholderThread(
  title: string,
): Omit<ThreadItem, "id" | "environmentId" | "projectId" | "provider"> {
  return {
    title,
    status: "idle",
    model: "",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    updatedAt: "",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
  };
}

/** apps/web ProviderSubagentBar: what stands where the composer would for a provider's subagent. */
function renderProviderSubagentBar(
  h: H,
  m: M,
  options: {
    readonly status: NonNullable<ThreadMeta["providerSubagent"]>["status"];
    readonly nowMs: number;
    readonly model: string;
    readonly parentThreadId: ThreadId | null;
  },
) {
  const status = options.status;
  const modelLabel = formatModelSlugName(options.model);
  const statusLabel = formatProviderSubagentStatus(status, options.nowMs, m);
  return h.div
    .attr("data-testid", "provider-subagent-bar")
    .class(
      "mb-3 flex min-h-12 items-center gap-3 rounded-2xl border border-border bg-card py-2 ps-5 pe-2 text-sm",
    )
    .children(
      h.span
        .attr("role", "status")
        .class("sr-only")
        .children(m(msg`${{ model: modelLabel }} subagent: ${{ status: statusLabel }}`)),
      h.div
        .attr("aria-hidden", "true")
        .class("flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5")
        .children(
          h.span.class("min-w-0 truncate font-medium text-foreground").children(modelLabel),
          h.span.class("min-w-0 truncate text-muted-foreground tabular-nums").children(statusLabel),
        ),
      h.span
        .class("shrink-0 text-muted-foreground max-sm:sr-only")
        .children(m(msg("Runs on its own"))),
      options.parentThreadId !== null &&
        Button(h, {
          variant: "ghost",
          size: "sm",
          onPress: ThreadViewMessage.PressedOpenThread({ threadId: options.parentThreadId }),
        }).children(LucideIcon(h, ArrowUpLeft, { size: 14 }), m(msg("Open parent"))),
    );
}

/**
 * apps/web useProactivePanels, while the thread is on screen with "Open … panels proactively" on:
 * its runs, for a completed turn's diff, and its visible pull requests.
 */
function proactivePanelSubscriptions(
  props: ThreadViewProps,
  settings: AsyncResult.AsyncResult<ClientSettings, unknown>,
  onScreen: boolean,
) {
  const enabled = Option.match(AsyncResult.value(settings), {
    onNone: () => false,
    onSome: (value) => value.proactivePanelsEnabled,
  });
  if (!enabled || !onScreen) return [];
  const key = threadKeyOf(props);
  const offer = pullRequestsOffer(props.fallbackThread?.pullRequests ?? []);
  return [
    Subscription.make(`proactive-runs:${key}`, key, () =>
      proactiveRunObservations(props.environmentId, props.threadId).pipe(
        Stream.map((observation) =>
          ThreadViewMessage.ObservedProactiveRun({
            running: observation._tag === "Running",
            runId: observation.runId,
          }),
        ),
      ),
    ),
    Subscription.make(`proactive-subagents:${key}`, key, () =>
      Stream.unwrap(
        Effect.map(Effect.serviceOption(ThreadApi.ThreadApi), (api) =>
          Option.match(api, {
            onNone: () => Stream.empty,
            onSome: (service) =>
              service.subagentsSummary(props.threadId).pipe(
                Stream.map((summary) =>
                  ThreadViewMessage.ObservedProactiveSubagents({
                    key: summary.key,
                    activeKey: summary.activeKey,
                  }),
                ),
                Stream.catch(() => Stream.empty),
              ),
          }),
        ),
      ),
    ),
    offer !== null &&
      Subscription.make(`proactive-pull-requests:${key}`, offer.key, () =>
        Stream.succeed(
          ThreadViewMessage.OfferedProactivePullRequests({ key: offer.key, links: offer.links }),
        ),
      ),
  ];
}
