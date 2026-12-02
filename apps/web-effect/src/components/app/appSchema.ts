import { UiSchema } from "effect/ui";
import {
  DesktopAppActivationRequest,
  EnvironmentId,
  ProviderInstanceId,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { NotificationMode } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { ThemeMode, ThemePaletteId } from "../../lib/theme.ts";
import {
  ProjectItem,
  ProviderModelOption,
  ServerSummary,
  ShellState,
  OlderSettledCut,
  ThreadItem,
} from "../../model.ts";
import { AppRoute } from "../../routes.ts";
import { EnvironmentEntry } from "../../services/Environments.ts";
import { PaletteLinkedThreads } from "../sidebar/sidebarSchema.ts";
import { ThreadAsk } from "../thread/messages.ts";
import { WorkspaceFolderTarget } from "../thread/threadWorkspace.ts";
import { UnlistedThread } from "./appRouting.ts";
import { ThreadNotification } from "./ThreadNotifications.ts";
import type { WorkflowsSearch as WorkflowsSearchType } from "../WorkflowsView.ts";

// Mirrors WorkflowsView's search schema so App doesn't import that module eagerly.
const WorkflowsSearch: Schema.Codec<WorkflowsSearchType> = Schema.Struct({
  run: Schema.optional(Schema.String),
  pane: Schema.optional(Schema.String),
  tab: Schema.optional(Schema.String),
  definitions: Schema.optional(Schema.Literal("true")),
  file: Schema.optional(Schema.String),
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
export type AppRequest = typeof AppRequest.Type;

export const AppModel = Schema.Struct({
  route: AppRoute,
  /** The UI language whose catalog has loaded; App shares it through `I18n`. */
  locale: Schema.String,
  authState: Schema.Literals(["checking", "authenticated", "needs-pairing"]),
  authReason: Schema.String,
  connectionStatus: Schema.String,
  /** Every registered environment and its connection, primary first. */
  environments: Schema.Array(EnvironmentEntry),
  /** The environment the server's Settings pages read and write; `null` is all of them. */
  settingsEnvironmentId: Schema.NullOr(EnvironmentId),
  /** The environments the Usage page adds up; `null` is all of them. */
  usageEnvironmentIds: Schema.NullOr(Schema.Array(EnvironmentId)),
  /** The sidebar grouping settings: by repository unless the user chose otherwise. */
  projectGrouping: Schema.Struct({
    sidebarProjectGroupingMode: Schema.Literals(["repository", "repository_path", "separate"]),
    sidebarProjectGroupingOverrides: Schema.Record(
      Schema.String,
      Schema.Literals(["repository", "repository_path", "separate"]),
    ),
  }),
  /** Every environment's model options; the primary's are `modelOptions`. */
  environmentModels: Schema.Record(EnvironmentId, Schema.Array(ProviderModelOption)),
  projects: Schema.Array(ProjectItem),
  threads: Schema.Array(ThreadItem),
  archivedThreads: Schema.Array(ThreadItem),
  /** The primary shell's older settled threads, which the Settled shelf pages in. */
  olderSettled: Schema.NullOr(OlderSettledCut),
  lastActiveThread: Schema.NullOr(ScopedThreadRef),
  /** The ThreadView keys (`threadKey`) kept mounted off-screen, newest first. */
  keptThreadViews: Schema.Array(ScopedThreadRef),
  /** The latest thread event worth a toast; ThreadNotifications posts it. */
  notification: Schema.NullOr(ThreadNotification),
  modelOptions: Schema.Array(ProviderModelOption),
  serverSummary: Schema.NullOr(ServerSummary),
  theme: Schema.Literals(["dark", "light"]),
  palette: ThemePaletteId,
  /** The `inAppNotificationsEnabled` client setting, as apps/web's coordinator reads it. */
  inAppNotifications: Schema.Boolean,
  /** The `notificationMode` client setting: sounds and browser notifications. */
  notificationMode: NotificationMode,
  sidebarOpen: Schema.Boolean,
  /** The shell control whose tooltip shows, by id. */
  tooltip: Schema.NullOr(Schema.String),
  /** Whether each thread's right panel is open, keyed as apps/web's right-panel store keys it. */
  rightPanelOpenByThread: Schema.Record(Schema.String, Schema.Boolean),
  /** Whether each thread's terminal drawer is open, keyed as apps/web's terminal store keys it. */
  terminalOpenByThread: Schema.Record(Schema.String, Schema.Boolean),
  /** The open thread's own load while the shells do not list it. */
  unlistedThread: Schema.NullOr(UnlistedThread),
  commandPaletteOpen: Schema.Boolean,
  commandPaletteMode: Schema.Literals([
    "command",
    "files",
    "contents",
    "new-thread",
    "add-project",
    "workspace-folder",
  ]),
  /** The thread and folder kind the palette's "workspace-folder" mode picks for. */
  commandPaletteWorkspaceFolder: Schema.NullOr(WorkspaceFolderTarget),
  /** apps/web's ThreadWorkspaceDialog: Move to project… or Continue without project. */
  threadWorkspaceDialog: Schema.NullOr(
    Schema.Struct({ thread: ScopedThreadRef, mode: Schema.Literals(["project", "scratch"]) }),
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
  error: Schema.NullOr(Schema.String),
});
export type AppModel = typeof AppModel.Type;

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ChangedLocale: { locale: Schema.String },
  CheckedAuth: {
    authenticated: Schema.Boolean,
    reason: Schema.String,
  },
  PairedPairingScreen: {},
  /** Every environment's shell, merged; `primaryLive` once the primary's has arrived. */
  ReceivedShell: { shell: ShellState, primaryLive: Schema.Boolean },
  ChangedEnvironments: { environments: Schema.Array(EnvironmentEntry) },
  ChangedProjectGrouping: {
    mode: Schema.Literals(["repository", "repository_path", "separate"]),
    overrides: Schema.Record(
      Schema.String,
      Schema.Literals(["repository", "repository_path", "separate"]),
    ),
  },
  ReceivedEnvironmentModels: {
    environmentId: EnvironmentId,
    models: Schema.Array(ProviderModelOption),
  },
  ReceivedConfig: {
    models: Schema.Array(ProviderModelOption),
    summary: ServerSummary,
  },
  FailedStream: { message: Schema.String },
  ReceivedUnlistedThread: { thread: UnlistedThread },
  SelectedThread: { thread: ScopedThreadRef },
  /** A response fork of `source` finished; it opens only while `source` is still on screen. */
  CreatedFork: { source: ScopedThreadRef, thread: ScopedThreadRef },
  /** A sidebar or palette project row: a group's representative, or a lone project. */
  RequestedCreateThread: { project: ScopedProjectRef },
  RequestedLaunchThread: {
    project: ScopedProjectRef,
    provider: ProviderInstanceId,
    model: Schema.String,
    interactionMode: Schema.optional(Schema.Literals(["default", "plan"])),
    runtimeMode: Schema.optional(Schema.Literals(["full-access", "auto", "approval-required"])),
    prompt: Schema.String,
  },
  RequestedSettleThread: {
    thread: ScopedThreadRef,
    nextThread: Schema.optional(Schema.NullOr(ScopedThreadRef)),
  },
  RequestedUnsettleThread: { thread: ScopedThreadRef },
  RequestedArchiveThread: { thread: ScopedThreadRef },
  RequestedUnarchiveThread: { thread: ScopedThreadRef },
  RequestedSnoozeThread: { thread: ScopedThreadRef },
  RequestedUnsnoozeThread: { thread: ScopedThreadRef },
  RequestedMarkThreadUnread: { thread: ScopedThreadRef },
  RequestedDeleteThread: { thread: ScopedThreadRef },
  RequestedForkThread: { thread: ScopedThreadRef },
  RequestedTogglePinThread: { thread: ScopedThreadRef, pinned: Schema.Boolean },
  /** apps/web openThreadWorkspaceDialog: a folder pick opens the palette, the rest the dialog. */
  RequestedThreadWorkspace: {
    thread: ScopedThreadRef,
    mode: Schema.Literals(["project", "scratch", "directory", "project-directory"]),
  },
  ClosedThreadWorkspaceDialog: {},
  ChangedInAppNotifications: { enabled: Schema.Boolean },
  ChangedNotificationMode: { mode: NotificationMode },
  RequestedToggleTheme: {},
  SelectedTheme: { theme: ThemeMode },
  ResolvedTheme: { appearance: Schema.Literals(["dark", "light"]), palette: ThemePaletteId },
  SelectedPalette: { palette: ThemePaletteId },
  RequestedToggleSidebar: {},
  RequestedTooltip: { id: Schema.String },
  DismissedTooltip: { id: Schema.String },
  RequestedToggleDiffPanel: {},
  RequestedToggleTerminal: {},
  RequestedOpenTerminal: {},
  RequestedOpenCommandPalette: {},
  RequestedCloseCommandPalette: {},
  /** The sidebar's or the new-thread picker's "Add project": the palette's add-project flow. */
  RequestedAddProject: {},
  /** "New thread on branch": a draft in that project; `null` is the primary's default. */
  RequestedNewThreadOnBranch: { project: Schema.NullOr(ScopedProjectRef), branch: Schema.String },
  /** F6 (forward) or Shift+F6: apps/web's workspace focus cycle. */
  PressedWorkspaceFocusKey: { backward: Schema.Boolean },
  /** Opens the thread with its right panel showing; the palette's "Show linked items". */
  RequestedShowLinkedItems: { thread: ScopedThreadRef },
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
  /** A desktop application menu action App handles itself, such as "open-settings". */
  ReceivedMenuAction: { action: Schema.String },
  /** A web link the OS handed the desktop app. */
  ReceivedWebLink: { url: Schema.String },
  /** A `t3 <dir>` request: open the folder as a project in this computer's environment. */
  ReceivedAppActivation: { request: DesktopAppActivationRequest },
  RequestedOpenSettings: {},
  RequestedSettingsSection: { section: Schema.String, targetId: Schema.optional(Schema.String) },
  /** A device-approval toast's Approve or Deny, for the pending request's pairing link. */
  PressedConnectDeviceDecision: {
    decision: Schema.Literals(["approve", "deny"]),
    linkId: Schema.String,
  },
  RequestedNavigateWorkspace: {
    target: Schema.Literals(["new", "pull-requests", "issues", "workflows", "usage"]),
  },
  RequestedGoHome: {},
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
