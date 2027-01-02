import * as UiSchema from "effect/ui/UiSchema";
import { DesktopAppActivationRequest } from "@t3tools/contracts/desktopAppActivation";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import { ThemeMode, ThemePaletteId } from "../../lib/theme.ts";
import { AppRoute, DraftId } from "../../routes.ts";
import { EnvironmentEntry } from "../../services/Environments.ts";
import { StarPromptChoice } from "../../services/GitHubStarPrompt.ts";
import { PermissionNoticeChoice } from "../../services/PermissionUpdateNotices.ts";
import { KeybindingIssuesToastChoice } from "./KeybindingIssuesToast.ts";
import { HostRequestToastChoice } from "../cloud/hostRequestToast.ts";
import { ProjectCloneChoice } from "../../services/ProjectCloneToasts.ts";
import { CopyReferenceTarget } from "../../lib/copyReference.ts";
import { PaletteLinkedThreads } from "../sidebar/sidebarSchema.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { AskDraft } from "../pullRequest/pullRequestHandoff.ts";
import { ThreadAsk } from "../thread/messages.ts";
import { WorkspaceFolderTarget } from "../thread/threadWorkspace.ts";
import { UnlistedThread } from "./appRouting.ts";
import { PromptLinkOpener } from "../promptLinks/hostedPromptLink.ts";
import { ClosedView } from "../panel/closedViews.ts";
import type { WorkflowsSearch as WorkflowsSearchType } from "../WorkflowsView.ts";
import { DeviceTabTarget } from "../device/deviceTarget.ts";
import { MessageFind } from "../sidebar/messageFind.ts";

// Mirrors WorkflowsView's search schema so App doesn't import that module eagerly.
const WorkflowsSearch: Schema.Codec<WorkflowsSearchType, (typeof WorkflowsSearchType)["Encoded"]> =
  Schema.Struct({
    env: Schema.optional(EnvironmentId),
    run: Schema.optional(Schema.String),
    pane: Schema.optional(Schema.String),
    tab: Schema.optional(Schema.String),
    definitions: Schema.optional(Schema.Literal("true")),
    file: Schema.optional(Schema.String),
    view: Schema.optional(Schema.Literal("queue")),
    detail: Schema.optional(Schema.Literal("run")),
  });

/** What App asks of the page or thread view it shows. */
export const PageAsk = UiSchema.TaggedEnum({
  /** A thread's view, by `scopedThreadKey`. */
  Thread: { threadKey: Schema.String, ask: ThreadAsk },
  /** Focus the pull request or issue list's search. */
  FindInList: { page: Schema.Literals(["PullRequests", "Issues"]) },
  /** Bring a setting a palette search picked into view. */
  JumpToSetting: { targetId: Schema.String },
});
export type PageAsk = typeof PageAsk.Type;

export const AppRequest = Schema.Struct({ seq: Schema.Number, ask: PageAsk });

/** A thread in its own desktop window, and the window's name once it opened. */
export const ThreadPopoutEntry = Schema.Struct({
  thread: ScopedThreadRef,
  name: Schema.NullOr(Schema.String),
});
export type ThreadPopoutEntry = typeof ThreadPopoutEntry.Type;
export type AppRequest = typeof AppRequest.Type;

export const AppModel = Schema.Struct({
  route: AppRoute,
  /**
   * The route whose first frames have painted. apps/web's usePanelNavigationSuppression: panel
   * animations wait two frames after navigation, so a new route's panels draw in place.
   */
  paintedRoute: Schema.String,
  /** The UI language whose catalog has loaded; App shares it through `I18n`. */
  locale: Schema.String,
  /**
   * `hosted-static`: apps/web's state for a client with no primary environment (the hosted app,
   * or a desktop with its local environment off), which needs no session of its own.
   */
  authState: Schema.Literals(["checking", "authenticated", "needs-pairing", "hosted-static"]),
  authReason: Schema.String,
  /** Why the URL's pairing token failed, shown on the pairing form. */
  pairingError: Schema.NullOr(Schema.String),
  /** Every registered environment and its connection, primary first. */
  environments: Schema.Array(EnvironmentEntry),
  /** The connected environments whose session grants `orchestration:operate`. */
  operableEnvironmentIds: Schema.Array(EnvironmentId),
  /** apps/web's UseInAnotherAppDialogHost: the dialog is open, for this machine (`null`: primary). */
  useInAnotherApp: Schema.NullOr(Schema.Struct({ environmentId: Schema.NullOr(EnvironmentId) })),
  /** Whether the saved environments have loaded, so an empty list means none are saved. */
  environmentsReady: Schema.Boolean,
  /** apps/web's remembered answer on the hosted prompt-link landing. */
  promptLinkOpener: PromptLinkOpener,
  /** The user chose to continue with the current prompt link in this browser. */
  promptLinkContinued: Schema.Boolean,
  /** The environment the server's Settings pages read and write; `null` is all of them. */
  settingsEnvironmentId: Schema.NullOr(EnvironmentId),
  /** The environments the Usage page adds up; `null` is all of them. */
  usageEnvironmentIds: Schema.NullOr(Schema.Array(EnvironmentId)),
  lastActiveThread: Schema.NullOr(ScopedThreadRef),
  /** The thread the open draft starts as, as its page reports it; its toasts are scoped to it. */
  draftThread: Schema.NullOr(Schema.Struct({ draftId: Schema.String, thread: ScopedThreadRef })),
  /** The ThreadView keys (`threadKey`) kept mounted off-screen, newest first. */
  keptThreadViews: Schema.Array(ScopedThreadRef),
  /** apps/web's PRIMARY_STARTUP_TIMEOUT_MS passed: the index stops waiting for the primary. */
  primaryWaitElapsed: Schema.optional(Schema.Boolean),
  /** apps/web's thread pop-outs: these threads show in their own window, not in this one. */
  threadPopouts: Schema.Array(ThreadPopoutEntry),
  /** The thread whose draft a dictation records into, kept mounted until it lands. */
  voiceOwnerThread: Schema.NullOr(ScopedThreadRef),
  theme: Schema.Literals(["dark", "light"]),
  palette: ThemePaletteId,
  /** Whether the sidebar overlay is open on a narrow window; wider ones show the saved preference. */
  overlayOpen: Schema.Boolean,
  /** Whether the window is below md, where the sidebar overlays the page; null until known. */
  narrow: Schema.NullOr(Schema.Boolean),
  /** At 980px and narrower an unmaximized right panel is a sheet over the chat and its drawer. */
  panelSheet: Schema.optional(Schema.Boolean),
  /** Workflows collapsed the open sidebar, which opens again when the page is left. */
  workflowsCollapsedSidebar: Schema.Boolean,
  /** A drag of the sidebar's edge is past the collapse threshold, previewing the collapse. */
  sidebarCollapsePreview: Schema.Boolean,
  /** The sidebar's project filter, by apps/web's group keys; thread notifications follow it. */
  projectScopeKeys: Schema.Array(Schema.String),
  /** apps/web's sidebar environment filter: the machines whose projects and threads it hides. */
  excludedEnvironmentIds: Schema.Array(EnvironmentId),
  /** The open thread's own load while the shells do not list it. */
  unlistedThread: Schema.NullOr(UnlistedThread),
  commandPaletteOpen: Schema.Boolean,
  /** Set on the palette's first open: it loads then and stays mounted, keeping its state. */
  paletteOpened: Schema.Boolean,
  commandPaletteMode: Schema.Literals([
    "command",
    "files",
    "contents",
    "new-thread",
    "add-project",
    "workspace-folder",
    "change-theme",
    "move-thread",
  ]),
  /** The thread and folder kind the palette's "workspace-folder" mode picks for. */
  commandPaletteWorkspaceFolder: Schema.NullOr(WorkspaceFolderTarget),
  /** apps/web's ThreadProjectPicker: the thread the palette's "move-thread" mode moves. */
  commandPaletteMoveThread: Schema.NullOr(
    Schema.Struct({ thread: ScopedThreadRef, droppedOn: Schema.optional(ProjectId) }),
  ),
  /**
   * The popped-out thread whose window drew the palette's latest "move-thread" or
   * "workspace-folder" opening, as apps/web's DialogWindow; null for the main window.
   */
  commandPalettePopout: Schema.NullOr(ScopedThreadRef),
  /** The group of the draft whose project picker opened Add project; its new thread keeps it. */
  commandPaletteAddProjectGroup: Schema.NullOr(ThreadGroup),
  /** The link the Pull Requests or Issues page's right panel copies, once it has loaded. */
  pageCopy: Schema.NullOr(
    Schema.Struct({ page: Schema.Literals(["PullRequests", "Issues"]), url: Schema.String }),
  ),
  /** apps/web's ContinueWithoutProjectDialog: the thread it moves to an empty folder. */
  threadWorkspaceDialog: Schema.NullOr(ScopedThreadRef),
  /** It was asked in the thread's pop-out, whose window draws it while it lasts, as DialogWindow. */
  threadWorkspaceDialogInPopout: Schema.Boolean,
  /** apps/web's ThreadHandoffDialog: the thread "Continue on another machine" is open for. */
  threadHandoffDialog: Schema.NullOr(ScopedThreadRef),
  /** The handoff dialog was asked from its thread's pop-out, whose window draws it. */
  threadHandoffDialogInPopout: Schema.optional(Schema.Boolean),
  /** Asks the sidebar to open its group dialog for `threads`, once per `seq`. */
  groupRequest: Schema.optional(
    Schema.NullOr(Schema.Struct({ seq: Schema.Number, threads: Schema.Array(ScopedThreadRef) })),
  ),
  /** Asks the sidebar to open `thread`'s menu at x/y, once per `seq`. */
  threadMenuRequest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        seq: Schema.Number,
        thread: ScopedThreadRef,
        x: Schema.Number,
        y: Schema.Number,
        popout: Schema.optional(ScopedThreadRef),
      }),
    ),
  ),
  commandPaletteQuery: Schema.NullOr(
    Schema.Struct({
      query: Schema.String,
      linkedThreads: Schema.optional(PaletteLinkedThreads),
    }),
  ),
  /**
   * An ask of a page or a thread's view that it has not reported handled. The target acts once and
   * answers `HandledRequest`; one never shown is dropped when its page is left.
   */
  request: Schema.NullOr(AppRequest),
  /** The last `seq` given to an ask. */
  requestSeq: Schema.Number,
  /** apps/web's send-and-next: the sidebar's next row after `from`, asked once per `seq`. */
  advanceRequest: Schema.NullOr(
    Schema.Struct({
      seq: Schema.Number,
      from: ScopedThreadRef,
      wrap: Schema.optional(Schema.Boolean),
    }),
  ),
  error: Schema.NullOr(Schema.String),
  /** What the shown thread's chat publishes of apps/web's shortcut context (its preview). */
  routeShortcuts: Schema.Record(Schema.String, Schema.Boolean),
  /** Where focus sits, as keybinding `when` clauses read it. */
  focus: Schema.Struct({
    terminalFocus: Schema.Boolean,
    previewFocus: Schema.Boolean,
    keybindingCapture: Schema.Boolean,
  }),
});
export type AppModel = typeof AppModel.Type;

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ElapsedPrimaryStartupWait: {},
  ChangedDraftThread: { draftId: Schema.String, thread: Schema.NullOr(ScopedThreadRef) },
  /** A device the agent opened, which gets its thread's panel tab (apps/web's openDevice). */
  AgentOpenedDevice: { thread: ScopedThreadRef, target: DeviceTabTarget },
  PaintedRoute: { key: Schema.String },
  ChangedLocale: { locale: Schema.String },
  CheckedAuth: {
    authenticated: Schema.Boolean,
    reason: Schema.String,
    pairingError: Schema.optional(Schema.String),
  },
  PairedPairingScreen: {},
  /** The `shells` query has a new result for an environment. */
  ReceivedShells: {},
  ChangedEnvironments: { environments: Schema.Array(EnvironmentEntry) },
  ChangedOperableEnvironments: { environmentIds: Schema.Array(EnvironmentId) },
  RequestedUseInAnotherApp: { environmentId: Schema.NullOr(EnvironmentId) },
  ClosedUseInAnotherApp: {},
  /** The hosted prompt link page's remembered choice changed; null forgets it. */
  ChangedPromptLinkOpener: { opener: PromptLinkOpener },
  ContinuedPromptLinkHere: {},
  ReceivedUnlistedThread: { thread: UnlistedThread },
  /** The open thread is one the tag filter hides. */
  ObservedTagHiddenThread: { thread: ScopedThreadRef },
  /** A thread picked; `find` opens its find bar on that text, from that message. */
  SelectedThread: {
    thread: ScopedThreadRef,
    find: Schema.optional(MessageFind),
    /** Asked from a thread pop-out: the thread's own window, or else the main one, comes forward. */
    fromPopout: Schema.optional(Schema.Boolean),
    /** The open thread's sidebar row was clicked: the thread takes focus back as on entry. */
    reentered: Schema.optional(Schema.Boolean),
  },
  /** A response fork of `source` finished; it opens only while `source` is still on screen. */
  CreatedFork: { source: ScopedThreadRef, thread: ScopedThreadRef },
  /** A sidebar or palette project row: a group's representative, or a lone project. */
  /** `group`: a group heading's New thread in group, whose draft joins the group when sent. */
  RequestedCreateThread: { project: ScopedProjectRef, group: Schema.optional(ThreadGroup) },
  RequestedLaunchThread: {
    project: ScopedProjectRef,
    provider: ProviderInstanceId,
    model: Schema.String,
    interactionMode: Schema.optional(Schema.Literals(["default", "plan"])),
    runtimeMode: Schema.optional(Schema.Literals(["full-access", "auto", "approval-required"])),
    prompt: Schema.String,
  },
  /** apps/web's startAsk: a draft with the question and its context, the pull request beside it. */
  RequestedOpenAskDraft: { project: ScopedProjectRef, prompt: Schema.String, draft: AskDraft },
  /** A desktop web link opened in the browser tab of the thread on screen. */
  OpenedWebLinkInThread: { thread: ScopedThreadRef, tabId: Schema.String },
  /** A desktop web link opened in a new scratch draft, its right panel on the page. */
  OpenedWebLinkDraft: { draftId: DraftId, thread: ScopedThreadRef },
  OpenedAskDraft: {
    draftId: DraftId,
    thread: ScopedThreadRef,
    reviewComments: Schema.Array(ReviewCommentContext),
    /** The draft's right panel opens on the pull request's Guide. */
    keepGuide: Schema.Boolean,
  },
  RequestedSettleThread: {
    thread: ScopedThreadRef,
    nextThread: Schema.optional(Schema.NullOr(ScopedThreadRef)),
  },
  /** A send-and-next from `thread`'s composer: open the sidebar's next thread. */
  RequestedNextThread: { thread: ScopedThreadRef, wrap: Schema.optional(Schema.Boolean) },
  /** The sidebar's answer to `advanceRequest`. */
  AdvancedFromThread: {
    seq: Schema.Number,
    from: ScopedThreadRef,
    next: Schema.NullOr(ScopedThreadRef),
  },
  /** The sidebar snoozed the open thread: open `next`, or a new thread when null. */
  ParkedOpenThread: { from: ScopedThreadRef, next: Schema.NullOr(ScopedThreadRef) },
  RequestedUnsettleThread: { thread: ScopedThreadRef },
  RequestedArchiveThread: { thread: ScopedThreadRef },
  /** `reopen` when the archive left the thread, so undoing it opens the thread again. */
  RequestedUnarchiveThread: { thread: ScopedThreadRef, reopen: Schema.optional(Schema.Boolean) },
  /** An unarchive that reopens its thread, sent from the page `fromRoute` names. */
  UnarchivedThread: { thread: ScopedThreadRef, fromRoute: Schema.String },
  RequestedSnoozeThread: { thread: ScopedThreadRef },
  RequestedUnsnoozeThread: { thread: ScopedThreadRef },
  RequestedMarkThreadUnread: { thread: ScopedThreadRef },
  RequestedDeleteThread: { thread: ScopedThreadRef },
  RequestedDeleteThreads: { threads: Schema.Array(ScopedThreadRef) },
  RequestedForkThread: { thread: ScopedThreadRef },
  RequestedTogglePinThread: { thread: ScopedThreadRef, pinned: Schema.Boolean },
  /** The palette's unpin, which asks first when the confirm-unpin setting is on. */
  RequestedConfirmUnpinThread: { thread: ScopedThreadRef, title: Schema.String },
  /** apps/web openThreadWorkspaceDialog: a folder pick opens the palette, the rest the dialog. */
  RequestedThreadWorkspace: {
    thread: ScopedThreadRef,
    mode: Schema.Literals(["project", "scratch", "directory", "project-directory"]),
    /** Listed first in the picker, as a thread dropped on a project folder. */
    projectId: Schema.optional(ProjectId),
    /** Asked in the thread's pop-out, whose window then draws the picker. */
    fromPopout: Schema.optional(Schema.Boolean),
  },
  ClosedThreadWorkspaceDialog: {},
  /** apps/web openThreadHandoffDialog. */
  RequestedThreadHandoff: {
    thread: ScopedThreadRef,
    /** Asked in the thread's pop-out, whose window then draws the dialog. */
    fromPopout: Schema.optional(Schema.Boolean),
  },
  /** "Pop out into window", or with `open` false "Return to main window" and "Bring back here". */
  RequestedThreadPopout: { thread: ScopedThreadRef, open: Schema.Boolean },
  /** The main window's "Show window" for a popped-out thread. */
  PressedShowThreadPopout: { thread: ScopedThreadRef },
  OpenedThreadPopout: { thread: ScopedThreadRef, name: Schema.String },
  /** The user closed the thread's window, or it never opened. */
  ClosedThreadPopout: { thread: ScopedThreadRef },
  /**
   * A thread pop-out toggled its own right panel or terminal drawer, or with `open` opened it. The
   * main window's thread is not this one.
   */
  RequestedPopoutPanel: {
    thread: ScopedThreadRef,
    panel: Schema.Literals(["right", "terminal"]),
    open: Schema.optional(Schema.Boolean),
  },
  /** The palette's "New group…": the sidebar's group dialog opens for the thread. */
  RequestedAddThreadToGroup: { thread: ScopedThreadRef },
  /** apps/web ChatHeader's parent link: that thread's menu, from the sidebar's. */
  RequestedThreadMenu: {
    thread: ScopedThreadRef,
    x: Schema.Number,
    y: Schema.Number,
    /** Asked in this popped-out thread's window, which draws the menu. */
    fromPopout: Schema.optional(ScopedThreadRef),
  },
  ClosedThreadHandoffDialog: {},
  /** The dialog's Move: it closes, and the move outlasts it. */
  RequestedThreadHandoffMove: {
    thread: ScopedThreadRef,
    environmentId: EnvironmentId,
    label: Schema.String,
    projectId: Schema.optional(ProjectId),
  },
  RequestedToggleTheme: {},
  SelectedTheme: { theme: ThemeMode },
  ResolvedTheme: { appearance: Schema.Literals(["dark", "light"]), palette: ThemePaletteId },
  SelectedPalette: { palette: ThemePaletteId },
  RequestedSetBoringSidebar: { enabled: Schema.Boolean },
  RequestedToggleSidebar: {},
  /** A hidden thread view's idle time ran out; it unmounts. */
  ExpiredKeptThreadView: { thread: ScopedThreadRef },
  ChangedVoiceOwnerThread: { thread: Schema.NullOr(ScopedThreadRef) },
  PreviewedSidebarCollapse: { collapsing: Schema.Boolean },
  ChangedSidebarProjectScope: { keys: Schema.Array(Schema.String) },
  ChangedSidebarEnvironmentFilter: { excluded: Schema.Array(EnvironmentId) },
  RequestedToggleDiffPanel: {},
  RequestedToggleTerminal: {},
  RequestedOpenTerminal: {},
  RequestedOpenCommandPalette: {},
  RequestedCloseCommandPalette: {},
  /** The sidebar's or the new-thread picker's "Add project": the palette's add-project flow. */
  /** `group`: the group draft's group, which the added project's new thread keeps. */
  RequestedAddProject: { group: Schema.optional(ThreadGroup) },
  /** "New thread on branch": a draft in that project; `null` is the primary's default. */
  RequestedNewThreadOnBranch: { project: Schema.NullOr(ScopedProjectRef), branch: Schema.String },
  /** Drafts cleared from storage, as a removed project's; the open one goes home. */
  ClearedDrafts: { draftIds: Schema.Array(DraftId) },
  /** The thread header's project button: a draft in that project, as apps/web. */
  RequestedNewThreadInProject: {
    project: Schema.NullOr(ScopedProjectRef),
    /** A group draft's group, which the fresh draft keeps. */
    group: Schema.optional(ThreadGroup),
    /**
     * The user named the project but not its machine, so the draft may open on another checkout
     * whose machine has a provider that can start it.
     */
    anyMachine: Schema.optional(Schema.Boolean),
  },
  /** F6 (forward) or Shift+F6: apps/web's workspace focus cycle. */
  PressedWorkspaceFocusKey: { backward: Schema.Boolean },
  /** Opens the thread with its right panel showing; the palette's "Show linked items". */
  RequestedShowLinkedItems: { thread: ScopedThreadRef },
  /** The palette's copy row: copies, then names what it copied. */
  RequestedCopyReference: { target: CopyReferenceTarget },
  /** The palette's copy row for the open thread's right-panel tab in front. */
  RequestedCopyPanelReference: {},
  /** The Pull Requests or Issues page's right panel can copy `url`, or nothing (null). */
  ChangedPageCopy: {
    page: Schema.Literals(["PullRequests", "Issues"]),
    url: Schema.NullOr(Schema.String),
  },
  RequestedShowSubagents: { thread: ScopedThreadRef },
  /** A side chat's notification: its parent opens with the chat in front of the right panel. */
  RequestedOpenSideChat: { thread: ScopedThreadRef, parentThreadId: ThreadId },
  /** A sidebar row's running-terminal badge: the thread opens with that terminal showing. */
  RequestedRevealThreadTerminal: { thread: ScopedThreadRef, terminalId: Schema.String },
  /** A sidebar badge's pull request: the thread opens with it in the right panel. */
  RequestedOpenPullRequestInThread: { thread: ScopedThreadRef, url: Schema.String },
  RequestedFindInThread: {},
  RequestedOpenCommandPaletteWithQuery: {
    query: Schema.String,
    linkedThreads: Schema.optional(PaletteLinkedThreads),
  },
  RequestedCheckoutThread: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
  RequestedWorkflowsSearch: {
    search: WorkflowsSearch,
    history: Schema.Literals(["push", "replace"]),
  },
  RequestedWorkflowsEnvironment: { environmentId: EnvironmentId },
  /** A page another one links to, such as an issue a workflow run touched. */
  RequestedRoute: { route: AppRoute },
  RequestedUsageEnvironments: { environmentIds: Schema.NullOr(Schema.Array(EnvironmentId)) },
  RequestedSettingsEnvironment: { environmentId: Schema.NullOr(EnvironmentId) },
  RequestedOpenFile: { path: Schema.String, line: Schema.Number },
  PressedShortcut: { command: Schema.String },
  ChangedViewport: { narrow: Schema.Boolean },
  ChangedPanelSheet: { sheet: Schema.Boolean },
  /** The open thread's right panel opened while the phone sidebar was open over it. */
  OpenedRightPanel: {},
  ChangedRouteShortcuts: { values: Schema.Record(Schema.String, Schema.Boolean) },
  ChangedFocus: {
    focus: Schema.Struct({
      terminalFocus: Schema.Boolean,
      previewFocus: Schema.Boolean,
      keybindingCapture: Schema.Boolean,
    }),
  },
  /** A desktop application menu action App handles itself, such as "open-settings". */
  ReceivedMenuAction: { action: Schema.String },
  /** A web link the OS handed the desktop app. */
  ReceivedWebLink: { url: Schema.String },
  /** A `t3 <dir>` request: open the folder as a project in this computer's environment. */
  ReceivedAppActivation: { request: DesktopAppActivationRequest },
  RequestedOpenSettings: {},
  RequestedSettingsSection: {
    section: Schema.String,
    targetId: Schema.optional(Schema.String),
    /** The scope to open it in, when it isn't the current one. */
    environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  },
  /** The "Linked prompt ready" toast's Replace draft, for the thread the toast names. */
  PressedReplaceLinkedDraft: { threadKey: Schema.String },
  /** The queued-skill toast's Keep queued, or Stop turn and send (`send`). */
  PressedQueuedSkillRestart: { toastId: Schema.String, send: Schema.Boolean },
  /** apps/web's "Open link" on a commit-not-in-workspace toast. */
  PressedToastLink: { toastId: Schema.String },
  /** A failed Sharing & access save's Try again. */
  PressedAccessSettingRetry: { toastId: Schema.String },
  /** "Open draft" on a draft whose send stopped because the user left. */
  PressedOpenDraftToast: { draftId: DraftId },
  /** A device-approval toast's Approve or Deny, for the pending request's pairing link. */
  PressedConnectDeviceDecision: {
    decision: Schema.Literals(["approve", "deny"]),
    linkId: Schema.String,
  },
  /** A GitHub star prompt button, or the toast closing. */
  PressedGitHubStarPrompt: { choice: StarPromptChoice },
  /** A permission update notice's button, or its close button ("dismiss"). */
  PressedPermissionNotice: { environmentId: EnvironmentId, choice: PermissionNoticeChoice },
  /** The ignored-keybindings warning's Open keybindings.json or Show in Settings. */
  PressedKeybindingIssuesToast: { choice: KeybindingIssuesToastChoice },
  /** The T3 Connect join-request toast's Review, or its dismissal. */
  PressedHostRequestToast: { choice: HostRequestToastChoice },
  /** A project clone toast's button, or the toast closing ("closed"). */
  PressedProjectCloneToast: { project: ScopedProjectRef, choice: ProjectCloneChoice },
  RequestedNavigateWorkspace: {
    target: Schema.Literals(["new", "pull-requests", "issues", "workflows", "usage", "wrapped"]),
  },
  RequestedGoHome: {},
  /** The sidebar's T3 Code brand: home as a new history entry, as apps/web's link to `/`. */
  PressedBrandHome: {},
  /** A closed view was reopened, or nothing was: the app shows it where it lives. */
  ReopenedClosedView: { view: Schema.NullOr(ClosedView) },
  /** Setup is done: apps/web lands in the imported project's new thread, or else home. */
  FinishedWelcome: { project: Schema.NullOr(ScopedProjectRef) },
  /** Leaves Settings or Usage for the page that opened it. */
  RequestedCloseAppModal: {},
  /** The empty workspace's "Start without a project": a draft in the scratch project. */
  PressedStartWithoutProject: {},
  PressedEscapeOnPullRequests: {},
  /** The page or thread view acted on `request`. */
  HandledRequest: { seq: Schema.Number },
  SucceededCreateThread: { thread: ScopedThreadRef },
  FailedCommand: { message: Schema.String },
});
export type AppMessage = typeof AppMessage.Type;

export const AppProps = Schema.Struct({
  route: AppRoute,
});
