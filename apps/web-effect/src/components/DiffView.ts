import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Renderer from "effect/ui/Renderer";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import { scopedProjectKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  chatShortcutContext,
  ShortcutValues,
  shortcutValuesKey,
  ThreadShortcutContext,
} from "./threadShortcutContext.ts";
import { canReturnFocusTo, workspaceAreaAttrs } from "./app/workspaceFocus.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { type ContextMenuItem } from "@t3tools/contracts/ipc";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import { EditorId } from "@t3tools/contracts/editor";
import { PreviewEvent, PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { resolveBrowserProfiles } from "@t3tools/contracts/browserProfile";
import { ThreadId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Arr from "effect/Array";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { getTerminalLabel } from "@t3tools/shared/terminalLabelsCopy";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { CopyReference, type PanelCopy } from "../lib/copyReference.ts";
import { keptDiffSelection, panelSurfaceCopy } from "./panel/panelCopy.ts";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import {
  appKeybindingsOf,
  awayHome,
  resolveHandledCommand,
  shortcutLabelForCommand,
} from "../lib/keybindings.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { LiveVcsStatus } from "../queries/LiveVcsStatus.ts";
import { isShortcutBlockedByOpenLayer } from "./composer/promptEditor/typeToFocus.ts";
import * as PreviewApi from "../services/PreviewApi.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { VoiceOwners } from "./composer/voiceOwners.ts";
import * as DesktopPreviewHost from "../services/desktop/DesktopPreviewHost.ts";
import * as Environments from "../services/Environments.ts";
import * as T3Rpc from "../services/T3Rpc.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import {
  ArrowLeft,
  Bot,
  CircleDot,
  GitPullRequestArrow,
  Link2,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
  SquareMenu,
} from "lucide";

import { Button, Empty, LucideIcon, Menu, Spinner, TabStrip, Tooltip } from "../ui/index.ts";
import { SideThreadIntent } from "./thread/sideThreadOpen.ts";
import { PoppedOutThreadAction } from "./thread/PoppedOutThreadState.ts";
import { TabStripScroller } from "../ui/TabStrip.ts";
import { FileBrowser } from "./files/FileBrowser.ts";
import { CopyText } from "./panel/clipboard.ts";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { fileBaseName } from "./files/fileActions.ts";
import { FilePreview } from "./files/FilePreview.ts";
import { type ThreadDiffContext, ThreadDiffContextQuery } from "./panel/diffQueries.ts";
import { devicePanelAvailable, LazyDevicePanel } from "./panel/deviceSlot.ts";
import { DeviceTabTarget, deviceTabId } from "./device/deviceTarget.ts";
import {
  ClearAgentDevices,
  CloseStoppedDevices,
  dismissedDevicesIn,
  pendingAgentDevicesAtom,
  PendingDeviceTab,
  stoppedDeviceTabsAtom,
  withDismissedDevices,
  withoutTabs,
} from "./device/agentOpenedDevices.ts";
import { DiffPanel, DiffRevealRequest, TimelineDiffFile } from "./panel/DiffPanel.ts";
import { filePositionKey, ForgetFileReveal } from "../lib/fileScroll.ts";
import { RightPanelStore } from "./app/appCommands.ts";
import { ChangeRightPanel, rightPanelNow, savedPanelIn } from "./panel/rightPanelStore.ts";
import { rightPanelMaximizedIn, withRightPanelMaximized } from "./app/appState.ts";
import { PanelSurface, pullRequestPath, pullRequestTab } from "./panel/panelSurface.ts";
import {
  ClearPanelRestores,
  ClosedView,
  closedViewKey,
  ClosedViewOwner,
  DeferClosedView,
  ownerKey,
  pendingPanelRestoresAtom,
  RememberClosedViews,
} from "./panel/closedViews.ts";
import {
  AttachmentTarget,
  LinkedThreadTarget,
  PanelAsk,
  PanelRequest,
} from "./panel/panelRequest.ts";
import {
  measuredPanelRoom,
  PanelRoom,
  PanelSizing,
  panelBounds,
  panelSizing,
  resizedPanel,
  sameStoredPanelWidth,
  shownPanelWidth,
  StoredPanelWidth,
  TrackPanelRoom,
} from "./panel/panelWidth.ts";
import { AppRoute } from "../routes.ts";
import { AttachmentPreview } from "./files/AttachmentPreview.ts";
import { LinkPullRequestDialog } from "./palette/LinkPullRequestDialog.ts";
import { DetailTab } from "./pullRequest/pullRequestRef.ts";
import { AskDraft, PullRequestHandoff } from "./pullRequest/pullRequestHandoff.ts";
import { RuntimeModeValue } from "../domain/composer/composerSchemas.ts";
import { ThreadRelations } from "../domain/thread/detailsData.ts";
import { EMPTY_SUBAGENTS_SUMMARY, SubagentsSummary } from "../domain/thread/subagentsOverview.ts";
import { closedTooltip, IconToggle, OpenTooltip, type Tips } from "./panel/chrome.ts";
import { FileTypeIcon } from "./panel/panelIcons.ts";
import { ResizeHandle } from "./panel/resize.ts";
import { otherTabWrites, storedJson } from "../lib/storage.ts";
import { focusPanelDefault, tabbablesIn } from "../lib/workspaceFocus.ts";
import { isHTMLElementOfAnyWindow } from "../lib/ownerWindow.ts";
import {
  FileDiff,
  Files,
  Globe2,
  MessagesSquare,
  Smartphone,
  SurfaceKind,
  SurfaceLauncher,
  surfaceActions,
  TerminalSquare,
  isSurfaceKind,
  launcherRowRef,
  launcherShortcut,
} from "./panel/SurfaceLauncher.ts";
import { CapturedFavicon } from "./preview/browserFavicons.ts";
import { PreviewStart } from "./preview/PreviewStart.ts";
import { PreviewSurface } from "./preview/PreviewSurface.ts";
import { previewTabTitle } from "./preview/previewUrl.ts";
import { discardUnusedSideChat, sideChatsSupported } from "./sideChat/sideChatApi.ts";
import { SideChatPane, SideChatTabState } from "./sideChat/SideChatPane.ts";

// The Subagents tab loads on first use.
const LazySubagentsPanel = Component.lazy("SubagentsPanel", () =>
  import("./panel/SubagentsPanel.ts").then((module) => module.SubagentsPanel),
);
// The linked items tab loads on first use.
const LinkedItemsPanel = Component.lazy("LinkedItemsPanel", () =>
  import("./panel/LinkedItemsPanel.ts").then((module) => module.LinkedItemsPanel),
);
// A linked environment's thread reads the linked-thread page's view, loaded on first use.
const LazyLinkedThreadView = Component.lazy("LinkedThreadView", () =>
  import("./LinkedThreadView.ts").then((module) => module.LinkedThreadView),
);
const LazyIssueDetailPanel = Component.lazy("IssueDetailPanel", () =>
  import("./issue/IssueDetailPanel.ts").then((module) => module.IssueDetailPanel),
);

/** A timeline file edit; kept as the original name so ThreadView's import stays valid. */
export const DiffFileEntry = TimelineDiffFile;
export type DiffFileEntry = TimelineDiffFile;

/** apps/web's issue surface: one tab per issue, which a second open brings to front. */
const IssueTarget = Schema.Struct({
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  host: Schema.String,
  scope: Schema.String,
  key: Schema.String,
  /** apps/web's surface url: the link it was opened from, kept for a failed load. */
  url: Schema.optional(Schema.String),
});
type IssueTarget = typeof IssueTarget.Type;
export const DiffViewProps = Schema.Struct({
  /**
   * False while its thread stays mounted but hidden: it takes no document keys, and its device and
   * browser streams stop until it shows again.
   */
  onScreen: Schema.optional(Schema.Boolean),
  /** True while Settings or Usage is open over the thread; a side chat's prompt is inert. */
  overlaid: Schema.optional(Schema.Boolean),
  /**
   * False while closed but kept mounted, as apps/web's collapsible panel: it shrinks to no width
   * (animated with panel animations), takes no input, and its streams stop as when off screen.
   */
  open: Schema.optional(Schema.Boolean),
  /** apps/web's Shared panel width: one width for every thread's panel, not one per thread. */
  sharedWidth: Schema.optional(Schema.Boolean),
  cwd: Schema.String,
  files: Schema.Array(DiffFileEntry),
  /** The file edits of rewound turns: a diff open on one goes back to the branch. */
  rewoundEdits: Schema.optional(Schema.Array(Schema.String)),
  theme: Schema.Literals(["dark", "light"]),
  /** Enables checkpoint turn diffs, review comments, browser previews and the device surface. */
  threadId: ThreadId,
  /** `threadId` is a new-thread draft's, which the server does not have until its first send. */
  draft: Schema.optional(Schema.Boolean),
  /** This environment's threads open in their own windows, whose side chat tabs say so. */
  poppedOutThreads: Schema.optional(Schema.Array(ThreadId)),
  /**
   * The panel is in its thread's pop-out window, which shows one conversation: tabs of other
   * threads stay saved for the main window, and a thread opened from here opens there.
   */
  inPopout: Schema.optional(Schema.Boolean),
  /** Completed turns with checkpoints, newest last, for the Turn scopes. */
  turnCount: Schema.optional(Schema.Number),
  /** Changes when the agent may have changed the workspace, so open files read again. */
  workspaceRevision: Schema.optional(Schema.NullOr(Schema.String)),
  editor: Schema.optional(EditorId),
  projectName: Schema.optional(Schema.String),
  /** Given, the panel draws apps/web's terminal drawer toggle beside its own controls. */
  terminalOpen: Schema.optional(Schema.Boolean),
  /**
   * Given, the sheet (980px and narrower) also draws apps/web's thread details toggle, pressed
   * while the chat's details popover is open. The popover is drawn outside the sheet, so the
   * sheet stops being modal for it to take presses, and Tab cycles through the sheet and the
   * popover instead, as through apps/web's popover nested in its modal sheet.
   */
  detailsOpen: Schema.optional(Schema.Boolean),
  /** The thread's environment; its side chats live there. */
  environmentId: EnvironmentId,
  /**
   * The machine whose keymap the app's shortcuts follow (App's home environment), as apps/web's
   * primaryServerKeybindingsAtom; this view's own when omitted.
   */
  homeEnvironmentId: Schema.optional(EnvironmentId),
  /**
   * Given, the thread offers side chats (it is neither one nor a subagent); `hasMessages` is
   * whether one can start yet.
   */
  sideChats: Schema.optional(
    Schema.Struct({
      hasMessages: Schema.Boolean,
      /** The parent composer's permission mode, which a side chat the "+" menu starts takes. */
      runtimeMode: Schema.optional(Schema.NullOr(RuntimeModeValue)),
    }),
  ),
  /** The thread's pending ask of the panel. */
  request: Schema.optional(Schema.NullOr(PanelRequest)),
  /** Whose panel this is, for the tabs it closes; the thread's unless a new-thread draft's. */
  closedViewOwner: Schema.optional(ClosedViewOwner),
  /** The project scripts' preview URLs, which the browser lists first. */
  previewUrls: Schema.optional(Schema.Array(Schema.String)),
  /** apps/web's history project key: the project group the browser tabs' history is kept by. */
  historyProjectKey: Schema.optional(Schema.String),
  /** The thread's or draft's project, which browser favicons are kept by. */
  projectId: Schema.optional(ProjectId),
  /** A composer sits beside the panel: a pull request's asks go into it, as apps/web's. */
  besideComposer: Schema.optional(Schema.Boolean),
  /** Given on a thread's panel, which offers its Subagents tab; a new-thread draft has none. */
  subagents: Schema.optional(Schema.Boolean),
});
export type DiffViewProps = typeof DiffViewProps.Type;

const Surface = PanelSurface;
type Surface = PanelSurface;

const sameOrigin = (left: string, right: string) => {
  const a = URL.parse(left);
  const b = URL.parse(right);
  return a !== null && b !== null && a.origin === b.origin;
};

/** apps/web's prepared connection host for `environmentId`, while it is connected. */
const environmentHostname = (environmentId: EnvironmentId) =>
  Stream.unwrap(
    Effect.map(
      Effect.serviceOption(Environments.Environments),
      Option.match({
        onNone: () => Stream.succeed<string | null>(null),
        onSome: (environments) =>
          environments.entries.pipe(
            Stream.map(
              (entries) =>
                entries.find((entry) => entry.environmentId === environmentId)?.phase ===
                "connected",
            ),
            Stream.changes,
            Stream.mapEffect((connected) =>
              connected
                ? environments
                    .rpc(environmentId)
                    .resolveUrl("/")
                    .pipe(
                      Effect.map((url) => URL.parse(url)?.hostname ?? null),
                      Effect.orElseSucceed(() => null),
                    )
                : Effect.succeed(null),
            ),
            Stream.changes,
          ),
      }),
    ),
  );
const isPreviewFile = (surface: Surface) =>
  surface.kind === "file" && surface.tabMode === "preview" && surface.attachment === undefined;

const keptFile = (surface: Surface): Surface => {
  if (!isPreviewFile(surface) || surface.kind !== "file") return surface;
  const { tabMode: _tabMode, ...kept } = surface;
  return kept;
};

/** apps/web's keepFile: a preview tab stays open when the next file is browsed to. */
const keepFileTab = (surfaces: ReadonlyArray<Surface>, id: string) =>
  surfaces.map((surface) => (surface.id === id ? keptFile(surface) : surface));

// apps/web keeps one explorer choice for every file tab, shown until the user hides it.
const storedExplorerOpen = storedJson("t3code.fileExplorerOpen", Schema.Boolean);

export const DiffViewModel = Schema.Struct({
  surfaces: Schema.Array(Surface),
  /** A chat diff link's file, handed to the Diff tab until it reports that it showed it. */
  diffReveal: Schema.NullOr(DiffRevealRequest),
  /** The app's Find on page for the preview in front, until that preview takes it. */
  previewFind: Schema.NullOr(Schema.Number),
  activeId: Schema.String,
  width: PanelSizing,
  explorerOpen: Schema.Boolean,
  /** What the thread's chat publishes of apps/web's getShortcutContext. */
  shortcutContext: ShortcutValues,
  addMenuOpen: Schema.Boolean,
  /** The window is 980px or narrower: an unmaximized panel is a modal sheet over the chat. */
  sheet: Schema.Boolean,
  /** The latest answer of the sheet media query, which `sheet` ignores while an element is
   * fullscreen: fullscreen grows the viewport, and changing layout then would end it. */
  sheetQuery: Schema.Boolean,
  fullscreen: Schema.Boolean,
  /** The server hosts browser tabs it streams here; web has no local browser runtime. */
  serverBrowser: Schema.Boolean,
  /** This thread's preview tabs on the server, by tab id. */
  sessions: Schema.Record(Schema.String, PreviewSessionSnapshot),
  /** Tabs this panel closed whose session stays until the server confirms; none comes back. */
  closingTabIds: Schema.Array(Schema.String),
  panelError: Schema.NullOr(Schema.String),
  /** The launcher row arrow keys or the pointer last picked out, or -1. */
  launcherHighlight: Schema.Number,
  browserProfiles: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  profileMenuOpen: Schema.Boolean,
  /** The latest Cmd+Shift+C a pull request or issue tab copies its own link for, and that tab. */
  copyRequest: Schema.NullOr(Schema.Struct({ seq: Schema.Number, surfaceId: Schema.String })),
  /** apps/web's revealUrl: the last link into a pull request tab, for that tab's panel to show. */
  pullRequestReveal: Schema.NullOr(
    Schema.Struct({ seq: Schema.Number, surfaceId: Schema.String, url: Schema.String }),
  ),
  browserSubmenuOpen: Schema.Boolean,
  tooltip: OpenTooltip,
  /** Whether the server can fork side chats. */
  sideChatsSupported: Schema.Boolean,
  sideChatStarting: Schema.Boolean,
  /** apps/web ChatView's subagent facts: whether the tab is offered, and its dot. */
  subagents: SubagentsSummary,
  /** What each side chat tab shows, as its pane last reported. */
  sideChatTabs: Schema.Record(
    Schema.String,
    Schema.Struct({
      title: Schema.String,
      state: SideChatTabState,
      used: Schema.Boolean,
      readOnly: Schema.optional(Schema.Boolean),
    }),
  ),
  /** Each device tab's "host · version", as its panel last reported, for the tab tooltip. */
  deviceDetails: Schema.Record(Schema.String, Schema.String),
  /** The favicon the desktop captured for each browser tab's page, by preview tab id. */
  tabFavicons: Schema.Record(Schema.String, CapturedFavicon),
  /** Favicon sources that failed to load, which the tab strip skips as apps/web's FaviconImage. */
  failedFavicons: Schema.Array(Schema.String),
  /** The host this device reaches the thread's environment at, once connected. */
  environmentHostname: Schema.NullOr(Schema.String),
  /** Closed tabs, most recent last, for `view.reopenClosed`. */
  /** The thread's pull request and issue links, for the Pull request and Linked items tabs. */
  relations: Schema.NullOr(ThreadRelations),
  linkDialogOpen: Schema.Boolean,
  /** The folder the Files tab reveals, from a folder link; empty reveals nothing. */
  filesReveal: Schema.String,
  /** What the panel showed when a commit link's lookup began; see `PanelAsk.MarkLinkOpen`. */
  linkMark: Schema.optional(
    Schema.NullOr(Schema.Struct({ token: Schema.String, shown: Schema.String })),
  ),
  /** Whether the folder is a git repository; apps/web offers Diff only there. True until known. */
  gitRepository: Schema.Boolean,
  /** The folder `gitRepository` answers for; another folder is a repository until known. */
  gitRepositoryCwd: Schema.String,
  /** The tab whose context menu is open. */
  tabMenu: Schema.NullOr(Schema.Struct({ id: Schema.String, x: Schema.Number, y: Schema.Number })),
  /** apps/web's Shift-click range, from the active tab to `endId`. */
  selection: Schema.NullOr(Schema.Struct({ anchorId: Schema.String, endId: Schema.String })),
  /** The tab a Shift-press extended the selection to; its click doesn't activate it. */
  shiftPressedId: Schema.NullOr(Schema.String),
  /** The device tab being renamed in place, and the name typed so far. */
  renaming: Schema.NullOr(Schema.Struct({ id: Schema.String, draft: Schema.String })),
  /** File tabs with edits not yet written, for apps/web's tab dirty dot. */
  pendingSaves: Schema.Array(Schema.String),
});
export type DiffViewModel = typeof DiffViewModel.Type;

export const DiffViewMessage = UiSchema.TaggedEnum({
  ChangedShortcutContext: { values: ShortcutValues },
  /** A Subagents tab row: its thread, where `intent` and the Main view setting say. */
  PressedSubagentRow: { threadId: ThreadId, intent: SideThreadIntent },
  ReceivedSubagentsSummary: { summary: SubagentsSummary },
  /** A side thread's header: its thread on the main screen, or back to the Subagents tab. */
  PressedOpenSideThreadInMain: { id: Schema.String },
  PressedPoppedOutThread: { threadId: ThreadId, action: PoppedOutThreadAction },
  PressedBackToSubagents: {},
  /** A remote task on a machine this client is connected to opens there. */
  PressedRemoteSubagentRow: { thread: ScopedThreadRef },
  PressedTab: { id: Schema.String },
  PressedCloseTab: { id: Schema.String },
  ReorderedTab: { id: Schema.String, toIndex: Schema.Number },
  RightClickedTab: { id: Schema.String, x: Schema.Number, y: Schema.Number },
  PickedTabMenuItem: { value: Schema.String },
  DismissedTabMenu: {},
  ShiftPressedTab: { id: Schema.String },
  DoubleClickedTab: { id: Schema.String },
  UpdatedTabRename: { value: Schema.String },
  CommittedTabRename: {},
  CancelledTabRename: {},
  OpenedDuplicatePreview: { sourceTabId: Schema.String, snapshot: PreviewSessionSnapshot },
  OpenedAddMenu: {},
  DismissedAddMenu: {},
  PickedAddSurface: { kind: SurfaceKind },
  HighlightedLauncherRow: { index: Schema.Number },
  LeftLauncherRow: { index: Schema.Number },
  MovedLauncherFocus: { kind: SurfaceKind },
  ChangedBrowserProfiles: {
    profiles: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  },
  OpenedProfileMenu: {},
  DismissedProfileMenu: {},
  PickedBrowserProfile: { profileId: Schema.String },
  OpenedBrowserSubmenu: {},
  DismissedBrowserSubmenu: {},
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  ToggledMaximize: {},
  ChangedSheetLayout: { sheet: Schema.Boolean },
  ChangedFullscreen: { fullscreen: Schema.Boolean },
  ResizedPanel: { width: Schema.Number },
  /** The stored width, read again as the panel shows, its key changes or another window saves. */
  ReadStoredWidth: { stored: StoredPanelWidth },
  MeasuredRoom: { room: PanelRoom },
  PressedClose: {},
  ReceivedPreviewToggle: { show: Schema.Boolean },
  ReceivedDiffToggle: { show: Schema.Boolean },
  ReceivedSubagentsToggle: { show: Schema.Boolean },
  /** The app offered the Subagents tab unasked, at a child's start. */
  OfferedSubagents: {},
  ReceivedPreviewFind: {},
  HandledPreviewFind: { seq: Schema.Number },
  PressedToggleTerminal: {},
  PressedToggleDetails: {},
  RequestedOpenFileFromPanel: {
    path: Schema.String,
    line: Schema.Number,
    preview: Schema.optional(Schema.Boolean),
  },
  RequestedOpenAttachment: { attachment: AttachmentTarget },
  ReceivedOpenChanges: {
    checkout: Schema.optional(
      Schema.Struct({
        repositoryPath: Schema.NullOr(Schema.String),
        scope: Schema.String,
      }),
    ),
  },
  RequestedMentionFromPanel: { path: Schema.String },
  RequestedToggleExplorerFilePreview: {},
  ChangedServerBrowser: { available: Schema.Boolean },
  ListedPreviews: { sessions: Schema.Array(PreviewSessionSnapshot) },
  ReceivedPreviewEvent: { event: PreviewEvent },
  OpenedPreviewStart: { surfaceId: Schema.String, snapshot: PreviewSessionSnapshot },
  RequestedShowPreviewTab: { tabId: Schema.String },
  RequestedFloatPreviewTab: { tabId: Schema.String },
  RequestedCloseDevicePanel: { id: Schema.String },
  ChangedDeviceDetail: { id: Schema.String, detail: Schema.NullOr(Schema.String) },
  /** A device tab opened a device, which gets its own tab (apps/web's openDevice). */
  OpenedDeviceTab: { target: DeviceTabTarget },
  /** Device tabs to open for this thread: the agent's (apps/web's automatic openDevice) or a float's. */
  ReceivedAgentDevices: { targets: Schema.Array(PendingDeviceTab) },
  /** A device tab stopped these devices (their tab ids), whose tabs close in every thread. */
  StoppedDevices: { ids: Schema.Array(Schema.String) },
  /** Stopping devices in this panel's environment closed these tabs. */
  ReceivedStoppedDevices: { ids: Schema.Array(Schema.String) },
  ChangedTabFavicon: { tabId: Schema.String, favicon: Schema.NullOr(CapturedFavicon) },
  FailedTabFavicon: { src: Schema.String },
  ChangedEnvironmentHostname: { hostname: Schema.NullOr(Schema.String) },
  FailedPreviewCommand: { message: Schema.String },
  FailedClosePreview: {
    tabId: Schema.String,
    message: Schema.String,
    /** The tab the close put in front of this one; null when it closed in the background. */
    fallbackId: Schema.NullOr(Schema.String),
  },
  SucceededClosePreview: { lastTab: Schema.Boolean, remember: Schema.NullOr(ClosedView) },
  /** Reopening put closed views back into this panel. */
  ReceivedPanelRestores: { views: Schema.Array(ClosedView) },
  ChangedSideChatsSupported: { supported: Schema.Boolean },
  SucceededStartSideChat: { threadId: ThreadId },
  FailedStartSideChat: { message: Schema.String },
  ChangedSideChatTab: {
    id: Schema.String,
    title: Schema.String,
    state: SideChatTabState,
    used: Schema.Boolean,
    readOnly: Schema.Boolean,
  },
  DeletedSideChat: { id: Schema.String },
  RequestedAddSideChatToChat: { threadId: ThreadId, title: Schema.String },
  PressedSideChatFileLink: { path: Schema.String, line: Schema.Number },
  CreatedSideChatFork: { threadId: ThreadId },
  /** `thread.copyReference` with a tab in front that has something of its own to copy. */
  PressedCopyReference: {},
  /** A held Cmd+Shift+C repeating, which the panel keeps from the sidebar without copying again. */
  HeldCopyReference: {},
  PressedShortcut: { command: Schema.String },
  RequestedOpenSideChat: { threadId: ThreadId },
  RequestedOpenLinkedThread: { target: LinkedThreadTarget },
  LoadedLinkedThreadTitle: { id: Schema.String, title: Schema.String },
  ConnectedLinkedThread: { id: Schema.String, stayed: Schema.Boolean },
  FinishedTabClose: { closePanel: Schema.Boolean, kept: Schema.Array(ClosedView) },
  ChangedFilePendingSave: { id: Schema.String, pending: Schema.Boolean },
  SettledFileReveal: { id: Schema.String, line: Schema.Number },
  ReceivedOpenPreviewTab: { tabId: Schema.String },
  PressedEscapeInTabs: {},
  ReceivedDiffReveal: { path: Schema.String, scope: Schema.String },
  MarkedLinkOpen: { token: Schema.String },
  ReceivedCommitLink: { sha: Schema.String, token: Schema.String },
  HandledDiffReveal: { seq: Schema.Number },
  ActedOnRequest: { seq: Schema.Number },
  /** The active tab had no control to focus yet; it is tried again after a paint. */
  /** The user opened the panel. */
  RequestedFocus: {},
  MissedSurfaceFocus: { id: Schema.String, attempt: Schema.Number },
  PaintedAfterMissedFocus: { id: Schema.String, attempt: Schema.Number },
  ReceivedRelations: { relations: ThreadRelations },
  RequestedRevealFolder: { path: Schema.String },
  ChangedGitRepository: { cwd: Schema.String, isRepository: Schema.Boolean },
  RequestedOpenPullRequest: {
    host: Schema.String,
    repository: Schema.String,
    number: Schema.Number,
    projectId: Schema.optional(ProjectId),
    detailTab: Schema.optional(DetailTab),
    revealUrl: Schema.optional(Schema.String),
  },
  ChangedPullRequestTab: { id: Schema.String, tab: DetailTab },
  RequestedOpenIssue: { issue: IssueTarget },
  PressedBackToLinkedItems: { id: Schema.String },
  RequestedLinkPullRequest: {},
  ClosedLinkDialog: {},
  RequestedLaunchThreadFromPullRequest: {
    project: ScopedProjectRef,
    prompt: Schema.String,
    draft: Schema.optional(AskDraft),
  },
  RequestedOpenThreadFromPullRequest: { thread: ScopedThreadRef },
  RequestedAddToComposerFromPullRequest: { handoff: PullRequestHandoff },
  RequestedCheckoutThreadFromPullRequest: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
});
export type DiffViewMessage = typeof DiffViewMessage.Type;

export const DiffViewEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** A side chat tab's thread is in its own window: bring it back here, or raise that window. */
  RequestedPoppedOutThread: { threadId: ThreadId, action: PoppedOutThreadAction },
  RequestedOpenTerminal: {},
  RequestedToggleTerminal: {},
  RequestedToggleDetails: {},
  /** Adds a file mention to the composer, like dropping a tree row on it. */
  RequestedComposerMention: { path: Schema.String },
  /** Floats a browser tab over the chat; the thread view hosts the mini player. */
  RequestedFloatPreview: { tabId: Schema.String },
  /** A preview session change brought this browser tab to the front, so it no longer floats. */
  ShowedPreviewTab: { tabId: Schema.String },
  /** Adds a side chat to the main thread's next message as a thread chip. */
  RequestedAddThreadToChat: { threadId: ThreadId, title: Schema.String },
  /** A side chat's file link, which opens over the thread as the thread's own links do. */
  RequestedFileLink: { path: Schema.String, line: Schema.Number },
  /** The panel acted on `request`. */
  HandledRequest: { seq: Schema.Number },
  /** The Pull request tab's thread actions, which the app routes as the pull request page's. */
  RequestedLaunchThread: {
    project: ScopedProjectRef,
    prompt: Schema.String,
    draft: Schema.optional(AskDraft),
  },
  RequestedOpenThread: { thread: ScopedThreadRef },
  /** apps/web openSideThread from the Subagents tab: the thread view places it. */
  RequestedOpenSideThread: { threadId: ThreadId, intent: SideThreadIntent },
  /** A pull request's ask, for the composer beside the panel. */
  RequestedAddToComposer: { handoff: PullRequestHandoff },
  RequestedCheckoutThread: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
});
export type DiffViewEvents = typeof DiffViewEvents.Type;

// Ghostty is heavy; the terminal tab loads it on first use, as the thread's drawer does.
const LazyTerminalDrawer = Component.lazy("TerminalDrawer", () =>
  import("./TerminalDrawer.ts").then((module) => module.TerminalDrawer),
);

// The pull request detail is the pull request page's; the tab loads it on first use.
const LazyPullRequestDetailPanel = Component.lazy("PullRequestDetailPanel", () =>
  import("./pullRequest/PullRequestDetailPanel.ts").then((module) => module.PullRequestDetailPanel),
);

const DIFF_SURFACE: Surface = { id: "diff", kind: "diff", path: "", revealLine: 0 };
const FILES_SURFACE: Surface = { id: "files", kind: "files", path: "", revealLine: 0 };
const DEVICE_SURFACE: Surface = { id: "device", kind: "device", path: "", revealLine: 0 };
const TERMINAL_SURFACE: Surface = { id: "terminal", kind: "terminal", path: "", revealLine: 0 };
const LINKED_ITEMS_SURFACE: Surface = {
  id: "linked-items",
  kind: "linked-items",
  path: "",
  revealLine: 0,
};
const SUBAGENTS_SURFACE: Surface = { id: "subagents", kind: "subagents", path: "", revealLine: 0 };
/** The branch's own pull request; one opened from Linked items replaces it in this tab. */
const PULL_REQUEST_SURFACE: Surface = {
  id: "pull-request",
  kind: "pull-request",
  path: "",
  revealLine: 0,
};
/**
 * The pull request a Pull request tab shows: the one it names, else the branch's own. A named one
 * may carry the project that reads it, when that is not the thread's.
 */
const pullRequestOf = (
  surface: Surface,
  relations: ThreadRelations | null,
): {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly projectId?: ProjectId;
} | null => {
  if (relations === null) return null;
  if (surface.path.length > 0) {
    const [host = "", repository = "", number = "", projectId = ""] = surface.path.split("\n");
    return {
      host,
      repository,
      number: Number(number),
      ...(projectId.length > 0 ? { projectId: projectId as ProjectId } : {}),
    };
  }
  return relations.current;
};

const surfaceCopyTarget = (
  surface: Surface,
  model: Pick<DiffViewModel, "sessions" | "sideChatTabs">,
  props: DiffViewProps,
  m: M,
): PanelCopy => {
  // apps/web previewNavStatus: an idle tab has no page to copy.
  const status = surface.kind === "preview" ? model.sessions[surface.path]?.navStatus : undefined;
  return panelSurfaceCopy(
    surface,
    {
      previewUrl: status === undefined || status._tag === "Idle" ? null : status.url,
      sideChatTitle: model.sideChatTabs[surface.id]?.title ?? "",
      environmentId: props.environmentId,
      threadId: props.threadId,
      cwd: props.cwd,
      diffSelection:
        surface.kind === "diff" ? keptDiffSelection(props.environmentId, props.threadId) : null,
    },
    m,
  );
};

const issuePath = (issue: IssueTarget) =>
  [issue.projectId, issue.tracker, issue.host.toLowerCase(), issue.scope, issue.key].join("\n");
// The link rides after the issue's identity in the path, so the tab's id stays one per issue.
const issueSurface = (issue: IssueTarget): Surface => ({
  id: `issue:${issuePath(issue)}`,
  kind: "issue",
  path: issue.url ? `${issuePath(issue)}\n${issue.url}` : issuePath(issue),
  revealLine: 0,
});
const decodeIssueTarget = Schema.decodeUnknownOption(IssueTarget);
const issueOf = (surface: Surface) => {
  const [projectId, tracker, host, scope, key, url] = surface.path.split("\n");
  return Option.getOrNull(
    decodeIssueTarget({ projectId, tracker, host, scope, key, ...(url ? { url } : {}) }),
  );
};

/** apps/web's visible links: the branch's pull request first, then the rest. */
const linkedPullRequests = (relations: ThreadRelations | null) =>
  relations === null
    ? []
    : [...(relations.current ? [relations.current] : []), ...relations.others];
const BROWSER_NEW_ID = "browser:new";
/** A new-tab page; its path is the browser profile the tab opens in, empty for the default. */
const browserNewSurface = (profileId: string): Surface => ({
  id: BROWSER_NEW_ID,
  kind: "browser-new",
  path: profileId,
  revealLine: 0,
});
const TAB_DRAG_TYPE = "application/x-t3code-panel-tab";
// apps/web's keys and shape: each thread's panel keeps its own width, unless one is shared.
const widthKey = (props: DiffViewProps) =>
  props.sharedWidth === true
    ? "t3code:preview-panel-width"
    : `t3code:preview-panel-width:${scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId })}`;
const storedWidth = (props: DiffViewProps) => storedJson(widthKey(props), StoredPanelWidth);
const DEFAULT_WIDTH = 540;
// apps/web's preview panel: 360px to 70% of the window, leaving the chat column 360px.
const MIN_WIDTH = 360;
const MAX_WIDTH = 3840;
const MAX_WIDTH_FRACTION = 0.7;

const previewSurfaceId = (tabId: string) => `browser:${tabId}`;
const previewSurface = (tabId: string): Surface => ({
  id: previewSurfaceId(tabId),
  kind: "preview",
  path: tabId,
  revealLine: 0,
});

const surfaceTitle = (
  surface: Surface,
  sessions: DiffViewModel["sessions"],
  m: M,
  relations: ThreadRelations | null = null,
): string => {
  switch (surface.kind) {
    case "diff":
      return m(msg("Diff"));
    case "files":
      return m(msg("Files"));
    case "file":
      return fileBaseName(surface.path);
    case "device":
      return surface.title ?? surface.device?.name ?? m(msg("Device"));
    case "terminal":
      // apps/web names the tab after its terminal; a panel terminal starts with the first.
      return getTerminalLabel(DEFAULT_TERMINAL_ID, m);
    case "browser-new":
      return m(msg("Browser"));
    case "preview": {
      const session = sessions[surface.path];
      return (session ? previewTabTitle(session) : "") || m(msg("Browser"));
    }
    case "thread":
      return m(msg("Side chat"));
    case "linked-thread":
      return linkedThreadTitle(surface, m(msg`Thread on ${{ label: surface.label }}`));
    case "linked-items":
      return m(msg("Linked items"));
    case "subagents":
      return m(msg("Subagents"));
    case "pull-request": {
      const pullRequest = pullRequestOf(surface, relations);
      return pullRequest === null ? m(msg("Pull request")) : `#${pullRequest.number}`;
    }
    case "issue": {
      // A git host numbers its issues; a tracker with keys of its own, such as Linear, names them.
      const key = issueOf(surface)?.key ?? "";
      return /^\d+$/.test(key) ? `#${key}` : key;
    }
  }
};

const isConversationSurface = (surface: Surface) =>
  surface.kind === "thread" || surface.kind === "linked-thread";

const persistPanel = (
  props: DiffViewProps,
  model: Pick<DiffViewModel, "surfaces" | "activeId">,
) => {
  // A new-browser page has no server tab to come back to.
  const surfaces = model.surfaces.filter((surface) => surface.kind !== "browser-new");
  return ChangeRightPanel.make({
    change: {
      _tag: "SetTabs",
      key: panelKey(props),
      surfaces,
      activeId: model.activeId,
      keepConversations: props.inPopout === true,
    },
  });
};

/**
 * A checkout, reset or pull changes files without a workspace mutation, so open files also key on
 * Git's HEAD commit, or on its branch from a server that does not send the commit.
 */
export const filesRevisionOf = (
  workspaceRevision: string | null,
  checkout: { readonly headSha?: string | undefined; readonly refName: string | null } | null,
) => {
  const head = checkout?.headSha ?? checkout?.refName ?? null;
  return head === null ? workspaceRevision : `${workspaceRevision ?? ""}:${head}`;
};

/** The panel's key in apps/web's right-panel store. */
const panelKey = (props: DiffViewProps) =>
  scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId });

/** apps/web's setMaximized: the thread's panel stays maximized across reloads and both apps. */
const toggledMaximize = (store: Readonly<Record<string, unknown>>, props: DiffViewProps) =>
  RightPanelStore.set(
    withRightPanelMaximized(store, panelKey(props), !rightPanelMaximizedIn(store, panelKey(props))),
  );

/** The panel's owner, for the closed views it remembers. */
const ownerOf = (props: DiffViewProps): ClosedViewOwner =>
  props.closedViewOwner ?? {
    _tag: "Thread",
    environmentId: props.environmentId,
    threadId: props.threadId,
  };

const closedTab = (props: DiffViewProps, surface: Surface): ClosedView => {
  const owner = ownerOf(props);
  const view = { _tag: "PanelTab" as const, owner, surface };
  return { ...view, id: closedViewKey(view) };
};

const closedBrowser = (props: DiffViewProps, snapshot: PreviewSessionSnapshot): ClosedView => {
  const owner = ownerOf(props);
  const view = { _tag: "Browser" as const, owner, snapshot };
  return { ...view, id: closedViewKey(view) };
};

export class ClosePreview extends Command.Service<ClosePreview>()("t3/panel/ClosePreview", {
  args: {
    threadId: ThreadId,
    tabId: Schema.String,
    lastTab: Schema.Boolean,
    /** apps/web's closePreviewSession: the closed session, remembered once the close lands. */
    remember: Schema.NullOr(ClosedView),
    fallbackId: Schema.NullOr(Schema.String),
  },
  success: DiffViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ lastTab, remember, fallbackId, ...input }) =>
        preview.close(input).pipe(
          Effect.match({
            onSuccess: () => DiffViewMessage.SucceededClosePreview({ lastTab, remember }),
            onFailure: (error) =>
              DiffViewMessage.FailedClosePreview({
                tabId: input.tabId,
                message: PreviewApi.previewErrorText(error),
                fallbackId,
              }),
          }),
        );
    }),
  );
}

/** apps/web's Duplicate: a new tab on the same page, profile, viewport, zoom and appearance. */
class DuplicatePreview extends Command.Service<DuplicatePreview>()("t3/panel/DuplicatePreview", {
  args: { threadId: ThreadId, source: PreviewSessionSnapshot },
  success: DiffViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ threadId, source }) =>
        preview
          .open({
            threadId,
            ...(source.navStatus._tag === "Idle" ? {} : { url: source.navStatus.url }),
            ...(source.profileId === undefined ? {} : { profileId: source.profileId }),
            ...(source.viewport === undefined ? {} : { viewport: source.viewport }),
            ...(source.zoomFactor === undefined ? {} : { zoomFactor: source.zoomFactor }),
            ...(source.colorScheme === undefined ? {} : { colorScheme: source.colorScheme }),
          })
          .pipe(
            Effect.match({
              onSuccess: (snapshot) =>
                DiffViewMessage.OpenedDuplicatePreview({ sourceTabId: source.tabId, snapshot }),
              onFailure: (error) =>
                DiffViewMessage.FailedPreviewCommand({
                  message: PreviewApi.previewErrorText(error),
                }),
            }),
          );
    }),
  );
}

class StartSideChat extends Command.Service<StartSideChat>()("t3/panel/StartSideChat", {
  args: { threadId: ThreadId, runtimeMode: Schema.NullOr(RuntimeModeValue) },
  success: DiffViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      return ({ threadId, runtimeMode }) =>
        composer.forkSideChat(threadId, runtimeMode).pipe(
          Effect.match({
            onSuccess: (sideChatId) =>
              DiffViewMessage.SucceededStartSideChat({ threadId: sideChatId }),
            onFailure: (error) =>
              DiffViewMessage.FailedStartSideChat({
                message: ComposerApi.composerErrorText(error),
              }),
          }),
        );
    }),
  );
}

/**
 * Lands a tab close before the panel may unmount, which would cancel the close's Commands: the
 * storage write ahead of it, and deleting a side chat that never ran (the server keeps one that
 * did), detached so it outlives the panel.
 */
class FinishTabClose extends Command.Service<FinishTabClose>()("t3/panel/FinishTabClose", {
  args: {
    environmentId: EnvironmentId,
    discardSideChats: Schema.Array(Schema.Struct({ threadId: ThreadId, view: ClosedView })),
    closePanel: Schema.Boolean,
  },
  success: DiffViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<T3Rpc.T3Rpc>();
      const composer = yield* ComposerApi.ComposerApi;
      const voice = yield* VoiceOwners;
      return ({ environmentId, discardSideChats, closePanel }) =>
        Effect.gen(function* () {
          const kept: Array<ClosedView> = [];
          for (const { threadId, view } of discardSideChats) {
            // apps/web's draftHasUnsentWork: the server cannot see a draft or a dictation into
            // it, so that side chat's tab stays reopenable instead.
            const key = threadKey({ environmentId, threadId });
            if ((yield* composer.holdsUnsentWork(key)) || (yield* voice.busy(key))) {
              kept.push(view);
              continue;
            }
            yield* discardUnusedSideChat(threadId).pipe(
              Effect.ignore,
              Effect.provideContext(context),
              Effect.forkDetach,
            );
          }
          return DiffViewMessage.FinishedTabClose({ closePanel, kept });
        });
    }),
  );
}

/** The tabs of the Shift-click range; empty once the active tab is no longer its anchor. */
const selectedSurfaceIds = (
  model: Pick<DiffViewModel, "surfaces" | "activeId" | "selection">,
): ReadonlyArray<string> => {
  const selection = model.selection;
  if (selection === null || selection.anchorId !== model.activeId) return [];
  const ids = model.surfaces.map((surface) => surface.id);
  const anchor = ids.indexOf(selection.anchorId);
  const end = ids.indexOf(selection.endId);
  if (anchor < 0 || end < 0) return [];
  return ids.slice(Math.min(anchor, end), Math.max(anchor, end) + 1);
};

/**
 * apps/web's right-panel tab menu. Mute stays off: it needs a desktop-hosted tab's audio, and
 * web-effect's browser tabs are the server's streamed ones.
 */
const tabMenuItems = (
  model: Pick<DiffViewModel, "surfaces" | "activeId" | "selection" | "sessions">,
  id: string,
  m: M,
  browserAvailable: boolean,
): ReadonlyArray<ContextMenuItem> => {
  const surfaces = model.surfaces;
  const index = surfaces.findIndex((surface) => surface.id === id);
  const surface = surfaces[index];
  if (surface === undefined) return [];
  return [
    ...(surface.kind === "thread" || surface.kind === "linked-thread"
      ? [{ id: "open-in-main-view", label: m(msg("Open in main view")) }]
      : []),
    ...(isPreviewFile(surface) ? [{ id: "keep-open", label: m(msg("Keep open")) }] : []),
    ...(surface.kind === "device" ? [{ id: "rename", label: m(msg("Rename")) }] : []),
    ...(surface.kind === "file" && surface.attachment === undefined
      ? [{ id: "copy-path", label: m(msg("Copy path")) }]
      : []),
    ...(surface.kind === "preview"
      ? [
          {
            id: "duplicate",
            label: m(msg("Duplicate")),
            disabled: !browserAvailable || model.sessions[surface.path] === undefined,
          },
          { id: "toggle-mute", label: m(msg("Mute tab")), disabled: true },
        ]
      : []),
    selectedSurfaceIds(model).includes(surface.id)
      ? { id: "close-selected", label: m(msg("Close selected tabs")) }
      : { id: "close", label: m(msg("Close")) },
    { id: "close-others", label: m(msg("Close others")), disabled: surfaces.length <= 1 },
    {
      id: "close-to-right",
      label: m(msg("Close to the right")),
      disabled: index >= surfaces.length - 1,
    },
    { id: "close-all", label: m(msg("Close all")) },
  ];
};
// `rightPanel.toggle` and `view.reopenClosed` also work while the panel is closed, so App owns
// them; a `ReopenClosed` request brings the latter here.
const COPY_REFERENCE_SHORTCUT: ReadonlySet<string> = new Set(["thread.copyReference"]);
const PANEL_SHORTCUTS: ReadonlySet<string> = new Set([
  "rightPanel.new",
  "rightPanel.close",
  "rightPanel.toggleMaximized",
]);

/**
 * Adds a tab for every session the server shows and drops tabs whose session ended. A tab being
 * closed stays closed until the server confirms, as apps/web's closingTabIds.
 */
function reconcilePreviewTabs(
  surfaces: ReadonlyArray<Surface>,
  sessions: DiffViewModel["sessions"],
  closingTabIds: ReadonlyArray<string>,
): ReadonlyArray<Surface> {
  const kept = surfaces.filter(
    (surface) => surface.kind !== "preview" || sessions[surface.path] !== undefined,
  );
  const present = new Set(kept.map((surface) => surface.id));
  const added = Object.values(sessions)
    // apps/web leaves a server tab hidden until something reveals it.
    .filter(
      (session) =>
        session.reveal !== false &&
        !closingTabIds.includes(session.tabId) &&
        !present.has(previewSurfaceId(session.tabId)),
    )
    .map((session) => previewSurface(session.tabId));
  return added.length === 0 && kept.length === surfaces.length ? surfaces : [...kept, ...added];
}

/**
 * apps/web's closed-popup return: when the tab in front was a popup whose session ended, the tab
 * that opened it comes to the front, while it is still open.
 */
const openerAfterClose = (
  surfaces: ReadonlyArray<Surface>,
  activeId: string,
  previous: DiffViewModel["sessions"],
  sessions: DiffViewModel["sessions"],
) => {
  const closed = Object.values(previous).find(
    (session) => previewSurfaceId(session.tabId) === activeId && !sessions[session.tabId],
  );
  const opener = closed?.openerTabId;
  if (opener === undefined || !sessions[opener]) return activeId;
  const id = previewSurfaceId(opener);
  return surfaces.some((surface) => surface.id === id) ? id : activeId;
};

/**
 * A tab a preview session change brought to the front: saved, so the panel reopens on it, and
 * reported, so the thread docks a float of the same browser.
 */
const followedSessions = (
  $: Update,
  next: Pick<DiffViewModel, "sessions" | "surfaces" | "activeId" | "closingTabIds">,
) => {
  const step = $.evolve(next).run(...focusChanged($.model.activeId, next.activeId));
  if (next.activeId === $.model.activeId && next.surfaces === $.model.surfaces) return step;
  const saved = step.run(persistPanel($.props, next));
  const shown = next.surfaces.find((surface) => surface.id === next.activeId);
  return next.activeId !== $.model.activeId && shown?.kind === "preview"
    ? saved.emit(DiffViewEvents.ShowedPreviewTab({ tabId: shown.path }))
    : saved;
};

const activeAfter = (surfaces: ReadonlyArray<Surface>, activeId: string, fallbackIndex = 0) =>
  surfaces.some((surface) => surface.id === activeId)
    ? activeId
    : (surfaces[Math.min(fallbackIndex, surfaces.length - 1)]?.id ?? "");

type Update = Component.Update<
  DiffViewModel,
  DiffViewMessage,
  DiffViewEvents,
  DiffViewProps,
  {},
  DiffViewMessage,
  { readonly rightPanelStore: typeof RightPanelStore }
>;

/** apps/web's userAction: device tabs a user action removes are remembered as dismissed. */
const dismissingDevices = ($: Update, removed: ReadonlyArray<Surface>) => {
  const ids = removed.flatMap((surface) => (surface.kind === "device" ? [surface.id] : []));
  const store = $.reads.rightPanelStore;
  const next =
    ids.length === 0 ? store : withDismissedDevices(store, panelKey($.props), { add: ids });
  return next === store ? [] : [RightPanelStore.set(next)];
};

/**
 * apps/web's openDevice: the device's tab, in front; the picking tab becomes it, or gives way to
 * the device's open tab. A device the agent opened leaves alone a panel that has its tab or where
 * the user closed it.
 */
function openDeviceTab($: Update, target: DeviceTabTarget, automatic: boolean) {
  const id = deviceTabId(target);
  const store = $.reads.rightPanelStore;
  const key = panelKey($.props);
  const existing = $.model.surfaces.find((surface) => surface.id === id);
  if (automatic && (existing !== undefined || dismissedDevicesIn(store, key).includes(id))) {
    return $.evolve({});
  }
  const opened: Surface = existing ?? {
    id,
    kind: "device",
    path: "",
    revealLine: 0,
    device: target,
  };
  const replaced =
    existing === undefined
      ? $.model.surfaces.map((surface) => (surface.id === DEVICE_SURFACE.id ? opened : surface))
      : $.model.surfaces.filter((surface) => surface.id !== DEVICE_SURFACE.id);
  const surfaces = replaced.some((surface) => surface.id === id) ? replaced : [...replaced, opened];
  const removed = automatic
    ? []
    : $.model.surfaces.filter(
        (surface) =>
          surface.kind === "device" && !surfaces.some((entry) => entry.id === surface.id),
      );
  const dismissed = withDismissedDevices(store, key, {
    add: removed.map((surface) => surface.id),
    remove: id,
  });
  return $.evolve({ surfaces, activeId: id, addMenuOpen: false }).run(
    persistPanel($.props, { surfaces, activeId: id }),
    ...(dismissed === store ? [] : [RightPanelStore.set(dismissed)]),
    ...(automatic ? [] : focusChanged($.model.activeId, id)),
  );
}

/**
 * Closes tabs; a side chat that never ran is deleted with its tab, unless its pane already did
 * ("deleted") or the tab moves to the main screen ("moved", apps/web useOpenSurfaceInMainView).
 */
function closeSurfaces(
  $: Update,
  ids: ReadonlyArray<string>,
  how: "closed" | "deleted" | "moved" = "closed",
) {
  const deleted = how === "deleted";
  const closing = $.model.surfaces.filter((surface) => ids.includes(surface.id));
  if (closing.length === 0) return $.evolve({});
  const surfaces = $.model.surfaces.filter((surface) => !ids.includes(surface.id));
  const activeIndex = $.model.surfaces
    .slice(
      0,
      Math.max(
        0,
        $.model.surfaces.findIndex((surface) => surface.id === $.model.activeId),
      ),
    )
    .filter((surface) => !ids.includes(surface.id)).length;
  const activeId = ids.includes($.model.activeId)
    ? activeAfter(surfaces, "", activeIndex)
    : $.model.activeId;
  // A browser tab's server tab closes with it, and an unused side chat is deleted with its tab:
  // neither reopens.
  const discardSideChats = closing.flatMap((surface) =>
    surface.kind === "thread" && how === "closed" && $.model.sideChatTabs[surface.id]?.used !== true
      ? [surface.path]
      : [],
  );
  const reopenable = closing.filter(
    (surface) =>
      surface.kind !== "preview" &&
      surface.kind !== "browser-new" &&
      surface.kind !== "terminal" &&
      !deleted &&
      !(surface.kind === "thread" && discardSideChats.includes(surface.path)),
  );
  // apps/web remembers the active tab last, so reopening brings it back first.
  const inOrder = [
    ...reopenable.filter((surface) => surface.id !== $.model.activeId),
    ...reopenable.filter((surface) => surface.id === $.model.activeId),
  ];
  const closingTabIds = $.props.threadId
    ? [
        ...$.model.closingTabIds,
        ...closing.flatMap((surface) => (surface.kind === "preview" ? [surface.path] : [])),
      ]
    : $.model.closingTabIds;
  const persisted = $.evolve({ surfaces, activeId, closingTabIds }).run(
    persistPanel($.props, { surfaces, activeId }),
    ...dismissingDevices($, closing),
    ...(inOrder.length === 0
      ? []
      : [
          RememberClosedViews.make({
            views: inOrder.map((surface) => closedTab($.props, surface)),
          }),
        ]),
    ...focusChanged($.model.activeId, activeId),
  );
  // Closing a browser tab closes the server's tab, as in apps/web. The panel stays mounted
  // until that close lands, since unmounting would cancel it.
  const threadId = $.props.threadId;
  const previews = threadId ? closing.filter((surface) => surface.kind === "preview") : [];
  const withPreviews = persisted.run(
    ...previews.map((surface, index) =>
      ClosePreview.make({
        threadId,
        tabId: surface.path,
        lastTab: surfaces.length === 0 && index === previews.length - 1,
        fallbackId: surface.id === $.model.activeId ? activeId : null,
        remember: (() => {
          const snapshot = $.model.sessions[surface.path];
          return snapshot === undefined ? null : closedBrowser($.props, snapshot);
        })(),
      }),
    ),
  );
  // Closing the last tab closes the panel, as in apps/web, once FinishTabClose answers.
  const closePanel = surfaces.length === 0 && previews.length === 0;
  return discardSideChats.length === 0 && !closePanel
    ? withPreviews
    : withPreviews.run(
        FinishTabClose.make({
          environmentId: $.props.environmentId,
          discardSideChats: closing.flatMap((surface) =>
            surface.kind === "thread" && discardSideChats.includes(surface.path)
              ? [{ threadId: ThreadId.make(surface.path), view: closedTab($.props, surface) }]
              : [],
          ),
          closePanel,
        }),
      );
}

/** Puts a reopened view back into the panel, or defers it when the panel cannot show it now. */
function restoreClosedView($: Update, view: ClosedView) {
  if (view._tag === "Browser") {
    return $.run(DuplicatePreview.make({ threadId: $.props.threadId, source: view.snapshot }));
  }
  if (view._tag !== "PanelTab") return $.evolve({});
  const surface = view.surface;
  // apps/web's reopenClosedView opens a device tab again through openDevice.
  if (surface.kind === "device" && surface.device !== undefined) {
    return openDeviceTab($, surface.device, false);
  }
  const workspaceAvailable = $.props.cwd.length > 0;
  if (
    (!workspaceAvailable &&
      (surface.kind === "files" ||
        (surface.kind === "file" && surface.attachment === undefined))) ||
    (surface.kind === "preview" && surface.path.length > 0)
  ) {
    return $.run(DeferClosedView.make({ view }));
  }
  return openSurface($, surface);
}

const closeSurface = ($: Update, id: string, how?: "closed" | "deleted" | "moved") =>
  closeSurfaces($, [id], how);

/** Opens `surface` in front; `replace` also takes its fields over an open tab with its id. */
/** apps/web's keepFile: the preview tab stays open when the next file is browsed to. */
function keepFile($: Update, id: string) {
  const surface = $.model.surfaces.find((entry) => entry.id === id);
  if (surface === undefined || !isPreviewFile(surface)) return $.evolve({});
  const surfaces = keepFileTab($.model.surfaces, id);
  return $.evolve({ surfaces }).run(persistPanel($.props, { ...$.model, surfaces }));
}

function openSurface($: Update, surface: Surface, replace = false) {
  const surfaces = $.model.surfaces.some((entry) => entry.id === surface.id)
    ? replace
      ? $.model.surfaces.map((entry) => (entry.id === surface.id ? surface : entry))
      : $.model.surfaces
    : [...$.model.surfaces, surface];
  return $.evolve({ surfaces, activeId: surface.id, addMenuOpen: false }).run(
    persistPanel($.props, { surfaces, activeId: surface.id }),
    ...focusChanged($.model.activeId, surface.id),
  );
}

/** Adds `surface` without changing the tab in front. */
function addSurfaceBehind($: Update, surface: Surface) {
  if ($.model.surfaces.some((entry) => entry.id === surface.id)) return $.evolve({});
  const surfaces = [...$.model.surfaces, surface];
  return $.evolve({ surfaces }).run(persistPanel($.props, { ...$.model, surfaces }));
}

/** The tab in front is a side chat whose composer shows here, in this window. */
export function keepsSideChatInFront(
  model: Pick<DiffViewModel, "surfaces" | "activeId" | "sideChatTabs">,
  props: {
    readonly inPopout?: boolean | undefined;
    readonly poppedOutThreads?: ReadonlyArray<string> | undefined;
  },
): boolean {
  if (props.inPopout === true) return false;
  const active = model.surfaces.find((entry) => entry.id === model.activeId);
  return (
    active?.kind === "thread" &&
    props.poppedOutThreads?.includes(active.path) !== true &&
    model.sideChatTabs[active.id]?.readOnly !== true
  );
}

/** One tab per thread and the environment it is read through, so opening it again fronts it. */
const linkedThreadSurface = (target: LinkedThreadTarget): Surface => ({
  id: `linked-thread:${encodeURIComponent(target.viaEnvironmentId)}:${encodeURIComponent(target.environmentId)}:${encodeURIComponent(target.threadId)}`,
  kind: "linked-thread",
  path: target.threadId,
  revealLine: 0,
  viaEnvironmentId: target.viaEnvironmentId,
  environmentId: target.environmentId,
  label: target.label,
  title: target.title,
});

/** apps/web linkedThreadTitle: the thread's own title once known, else where the thread is. */
const linkedThreadTitle = (surface: { readonly title: string | null }, fallback: string) =>
  surface.title?.trim() || fallback;

/** apps/web's linked-thread page for a tab's thread, on the main screen. */
const linkedThreadRoute = (surface: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly path: ThreadId;
}) =>
  Router.push(
    AppRoute,
    AppRoute.LinkedThread({
      params: {
        viaEnvironmentId: surface.viaEnvironmentId,
        linkedEnvironmentId: surface.environmentId,
        linkedThreadId: surface.path,
      },
    }),
  ).pipe(Command.asNoop);

/**
 * apps/web useOpenSurfaceInMainView: the tab moves to the main screen, so the way back does not
 * show the thread beside itself. Null for a tab that is no thread.
 */
const openInMainView = ($: Update, surface: Surface) =>
  surface.kind === "linked-thread"
    ? closeSurface($, surface.id, "moved").evolve({ tabMenu: null }).run(linkedThreadRoute(surface))
    : surface.kind === "thread"
      ? closeSurface($, surface.id, "moved")
          .evolve({ tabMenu: null })
          .emit(
            DiffViewEvents.RequestedOpenThread({
              thread: { environmentId: $.props.environmentId, threadId: surface.path },
            }),
          )
      : null;

/** Replaces the linked-thread tab `id` with `surface`'s fields, saving the panel when it changed. */
function updateLinkedThreadSurface(
  $: Update,
  id: string,
  change: (surface: Extract<Surface, { kind: "linked-thread" }>) => Surface,
) {
  let changed = false;
  const surfaces = $.model.surfaces.map((surface) => {
    if (surface.id !== id || surface.kind !== "linked-thread") return surface;
    const next = change(surface);
    changed = changed || next !== surface;
    return next;
  });
  return changed
    ? $.evolve({ surfaces }).run(persistPanel($.props, { ...$.model, surfaces }))
    : $.evolve({});
}

const sideChatSurface = (threadId: ThreadId): Surface => ({
  id: `thread:${threadId}`,
  kind: "thread",
  path: threadId,
  revealLine: 0,
});

/** apps/web: a pop-out's panel takes no side chat tab; the main window opens the chat. */
const openSideChat = ($: Update, threadId: ThreadId) =>
  $.props.inPopout === true
    ? $.emit(
        DiffViewEvents.RequestedOpenThread({
          thread: { environmentId: $.props.environmentId, threadId },
        }),
      )
    : openSurface($, sideChatSurface(threadId));

const SurfacePanel = Html.ref("DiffView.surface", "div");
/** The empty panel's launcher, focused like a tab when the last one closes. */
const LAUNCHER_ID = "launcher";

/**
 * apps/web focuses a surface's default control when the user opens the panel or a surface.
 * Answers whether there was nothing left to wait for.
 */
export const FocusSurface = Command.make(
  "t3/panel/FocusSurface",
  { args: { id: Schema.String } },
  ({ id }) =>
    Effect.gen(function* () {
      const refs = yield* Renderer.Refs;
      const panel = yield* refs.lookup(SurfacePanel.at(id));
      // TestHost nodes are not DOM elements.
      return Option.match(panel, {
        onNone: () => false,
        onSome: (node) => typeof node.querySelectorAll !== "function" || focusPanelDefault(node),
      });
    }),
);

// A lazy surface draws its controls after its chunk loads; about two seconds of paints.
const FOCUS_ATTEMPTS = 60;

const focusSurface = (id: string, attempt = 0) =>
  FocusSurface.make({ id }).pipe(
    Command.map((done) =>
      done || attempt >= FOCUS_ATTEMPTS
        ? Component.noop
        : DiffViewMessage.MissedSurfaceFocus({ id, attempt }),
    ),
  );

/** Focuses the tab that becomes active, or the launcher once none is, when it changes. */
const focusChanged = (previous: string, next: string) =>
  next === previous ? [] : [focusSurface(next === "" ? LAUNCHER_ID : next)];

/**
 * apps/web's ChatView `diffAvailable`: a Git repository, or a project tracking folders, or turns
 * that changed tracked repositories. Folded into `gitRepository` for the availability helpers.
 */
const withDiffContext = (
  model: DiffViewModel,
  context: AsyncResult.AsyncResult<ThreadDiffContext, unknown>,
): DiffViewModel => {
  if (model.gitRepository) return model;
  const facts = Option.getOrNull(AsyncResult.value(context));
  return facts !== null && (facts.tracksFolders || facts.hasRepositoryChanges)
    ? { ...model, gitRepository: true }
    : model;
};

/** Whether the panel's folder is a repository; a folder not yet asked about counts as one. */
const inRepository = (props: DiffViewProps, model: DiffViewModel) =>
  model.gitRepository || model.gitRepositoryCwd !== props.cwd;

/** Which surfaces the panel can open now, as its launcher and "+" menu offer them. */
const surfaceAvailability = (props: DiffViewProps, model: DiffViewModel) => {
  const threadId = props.threadId;
  return {
    browser: model.serverBrowser && threadId.length > 0,
    terminal: threadId.length > 0 && props.cwd.length > 0,
    files: props.cwd.length > 0,
    diff: props.cwd.length > 0 && inRepository(props, model),
    pullRequest: model.relations?.current != null,
    pullRequests:
      linkedPullRequests(model.relations).length > 0 || (model.relations?.issues.length ?? 0) > 0,
    // apps/web offers devices from any thread; the device hub answers what it has.
    device: devicePanelAvailable && threadId.length > 0,
  };
};

/** A thread's panel offers its Subagents tab; the new-thread draft's does not. */
const offersSubagents = (props: DiffViewProps) =>
  props.subagents === true && props.threadId.length > 0;
const hasSubagents = (model: Pick<DiffViewModel, "subagents">) => model.subagents.available;

const offersSideChats = (props: DiffViewProps, model: DiffViewModel) =>
  props.sideChats !== undefined && model.sideChatsSupported && props.threadId.length > 0;

/** The tabs the panel shows: browser tabs need the server browser. */
const shownSurfaces = (props: DiffViewProps, model: DiffViewModel) => {
  const browser = surfaceAvailability(props, model).browser;
  return model.surfaces.filter(
    (surface) => (surface.kind !== "preview" && surface.kind !== "browser-new") || browser,
  );
};

const LAUNCHER_ORDER = [
  "browser",
  "terminal",
  "files",
  "diff",
  "pullRequest",
  "pullRequests",
  "device",
] as const;

/** What the empty panel's launcher opens with a bare key; nothing while a tab shows. */
/** The surfaces the launcher and the "+" menu can open now. */
const addableKinds = (props: DiffViewProps, model: DiffViewModel): ReadonlyArray<SurfaceKind> => {
  const available = surfaceAvailability(props, model);
  const kinds: ReadonlyArray<SurfaceKind> = [
    ...LAUNCHER_ORDER.filter((kind) => available[kind]),
    ...(offersSubagents(props) && hasSubagents(model) ? (["subagents"] as const) : []),
  ];
  const sideChat =
    offersSideChats(props, model) &&
    !model.sideChatStarting &&
    props.sideChats?.hasMessages === true;
  return sideChat ? [...kinds, "sideChat"] : kinds;
};

/** What the empty panel's launcher opens with a bare key: nothing once a surface shows. */
const launcherKinds = (props: DiffViewProps, model: DiffViewModel): ReadonlyArray<SurfaceKind> =>
  shownSurfaces(props, model).length > 0 ? [] : addableKinds(props, model);

/** The panel's tabs and the one in front, which a commit link's lookup must find unchanged. */
const shownTabs = (
  model: Pick<DiffViewModel, "surfaces" | "activeId">,
  store: Readonly<Record<string, unknown>>,
  props: DiffViewProps,
) =>
  JSON.stringify([
    model.activeId,
    rightPanelMaximizedIn(store, panelKey(props)),
    model.surfaces.map((surface) => surface.id),
  ]);

/** The message that acts on the thread's pending ask. */
const requestMessage = (ask: PanelAsk): DiffViewMessage =>
  PanelAsk.match(ask, {
    OpenFile: ({ path, line, directory }) =>
      directory === true || path.endsWith("/")
        ? DiffViewMessage.RequestedRevealFolder({ path })
        : DiffViewMessage.RequestedOpenFileFromPanel({ path, line }),
    RevealDiff: ({ path, scope }) => DiffViewMessage.ReceivedDiffReveal({ path, scope }),
    MarkLinkOpen: ({ token }) => DiffViewMessage.MarkedLinkOpen({ token }),
    RevealCommit: ({ sha, token }) => DiffViewMessage.ReceivedCommitLink({ sha, token }),
    OpenAttachment: ({ attachment }) => DiffViewMessage.RequestedOpenAttachment({ attachment }),
    OpenSideChat: ({ threadId }) => DiffViewMessage.RequestedOpenSideChat({ threadId }),
    OpenLinkedThread: ({ target }) => DiffViewMessage.RequestedOpenLinkedThread({ target }),
    OpenChanges: ({ checkout }) =>
      DiffViewMessage.ReceivedOpenChanges(checkout === undefined ? {} : { checkout }),
    OpenSurface: ({ kind, proactive }) =>
      proactive === true && kind === "subagents"
        ? DiffViewMessage.OfferedSubagents()
        : DiffViewMessage.PickedAddSurface({ kind }),
    TogglePreview: ({ show }) => DiffViewMessage.ReceivedPreviewToggle({ show }),
    ToggleDiff: ({ show }) => DiffViewMessage.ReceivedDiffToggle({ show }),
    ToggleSubagents: ({ show }) => DiffViewMessage.ReceivedSubagentsToggle({ show }),
    FindInPreview: () => DiffViewMessage.ReceivedPreviewFind(),
    CopyReference: () => DiffViewMessage.PressedCopyReference(),
    Focus: () => DiffViewMessage.RequestedFocus(),
    ShowPreviewTab: ({ tabId }) => DiffViewMessage.RequestedShowPreviewTab({ tabId }),
    OpenPullRequest: ({ host, repository, number, projectId, detailTab, revealUrl }) =>
      DiffViewMessage.RequestedOpenPullRequest({
        host,
        repository,
        number,
        ...(projectId === undefined ? {} : { projectId }),
        ...(detailTab === undefined ? {} : { detailTab }),
        ...(revealUrl === undefined ? {} : { revealUrl }),
      }),
    OpenIssue: ({ projectId, tracker, host, scope, key, url }) =>
      DiffViewMessage.RequestedOpenIssue({
        issue: { projectId, tracker, host, scope, key, ...(url === undefined ? {} : { url }) },
      }),
    OpenPreviewTab: ({ tabId }) => DiffViewMessage.ReceivedOpenPreviewTab({ tabId }),
  });

export const DiffViewNoDeps = Html.component({
  name: "DiffView",
  props: DiffViewProps,
  model: DiffViewModel,
  message: DiffViewMessage,
  events: DiffViewEvents,
  reads: { i18n: I18n, rightPanelStore: RightPanelStore },
  queries: {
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
    diffContext: {
      query: ThreadDiffContextQuery,
      // A draft's thread does not exist on the server until its first send.
      args: ({ props }) =>
        props.draft === true || props.threadId.length === 0
          ? undefined
          : { environmentId: props.environmentId, threadId: props.threadId },
      restore: false,
    },
    // Read for filesRevisionOf while a workspace file is open.
    checkout: {
      query: LiveVcsStatus,
      args: ({ props, model }) =>
        props.onScreen === false ||
        props.cwd.length === 0 ||
        !model.surfaces.some(
          (surface) => surface.kind === "file" && surface.attachment === undefined,
        )
          ? undefined
          : { environmentId: props.environmentId, cwd: props.cwd },
      restore: false,
    },
  },
  restore: false,
}).make({
  init: ($) => {
    // A thread's first open shows the launcher, as apps/web does; later opens restore its tabs.
    const stored = savedPanelIn(rightPanelNow(), panelKey($.props));
    // Earlier builds could save a tab twice, which stops the panel drawing.
    const deduped = Arr.dedupeWith(stored?.surfaces ?? [], (a, b) => a.id === b.id).filter(
      (surface) => $.props.inPopout !== true || !isConversationSurface(surface),
    );
    // One preview tab at most: the active one, else the first.
    const previewId =
      deduped.find((surface) => surface.id === stored?.activeId && isPreviewFile(surface))?.id ??
      deduped.find(isPreviewFile)?.id;
    const surfaces = deduped.map((surface) =>
      surface.id === previewId ? surface : keptFile(surface),
    );
    const activeId = activeAfter(surfaces, stored?.activeId ?? "");
    const step = $.set({
      surfaces,
      activeId,
      width: panelSizing(storedWidth($.props).readOr(null), DEFAULT_WIDTH),
      explorerOpen: storedExplorerOpen.readOr(true),
      shortcutContext: {},
      addMenuOpen: false,
      sheet: false,
      sheetQuery: false,
      fullscreen: false,
      serverBrowser: false,
      sessions: {},
      closingTabIds: [],
      panelError: null,
      launcherHighlight: -1,
      browserProfiles: [],
      profileMenuOpen: false,
      copyRequest: null,
      pullRequestReveal: null,
      browserSubmenuOpen: false,
      tooltip: null,
      sideChatsSupported: false,
      sideChatStarting: false,
      subagents: EMPTY_SUBAGENTS_SUMMARY,
      sideChatTabs: {},
      deviceDetails: {},
      tabFavicons: {},
      failedFavicons: [],
      environmentHostname: null,
      relations: null,
      linkDialogOpen: false,
      diffReveal: null,
      previewFind: null,
      filesReveal: "",
      pendingSaves: [],
      gitRepository: true,
      gitRepositoryCwd: "",
      tabMenu: null,
      selection: null,
      shiftPressedId: null,
      renaming: null,
    });
    // A restored panel leaves focus where it is; opening it asks for focus (PanelAsk.Focus).
    return step;
  },
  update: {
    ChangedShortcutContext: ($, { values }) => $.evolve({ shortcutContext: values }),
    PressedTab: ($, { id }) => {
      if ($.model.shiftPressedId === id) return $.evolve({ shiftPressedId: null });
      const next = { ...$.model, activeId: id };
      return $.evolve({ activeId: id, selection: null, shiftPressedId: null }).run(
        persistPanel($.props, next),
        ...focusChanged($.model.activeId, id),
      );
    },
    ShiftPressedTab: ($, { id }) =>
      id === $.model.activeId
        ? $.evolve({ selection: null })
        : $.evolve({
            selection: { anchorId: $.model.activeId, endId: id },
            shiftPressedId: id,
          }),
    DoubleClickedTab: ($, { id }) => {
      const surface = $.model.surfaces.find((entry) => entry.id === id);
      if (surface !== undefined && isPreviewFile(surface)) return keepFile($, id);
      return surface?.kind === "device"
        ? $.evolve({
            renaming: {
              id,
              draft: surfaceTitle(surface, $.model.sessions, messagesFor($.reads.i18n.locale)),
            },
          })
        : $;
    },
    UpdatedTabRename: ($, { value }) =>
      $.evolve({
        renaming: (renaming) => (renaming === null ? null : { ...renaming, draft: value }),
      }),
    CancelledTabRename: ($) => $.evolve({ renaming: null }),
    // apps/web falls back to the device's own name when the field is left empty.
    CommittedTabRename: ($) => {
      const renaming = $.model.renaming;
      if (renaming === null) return $;
      const title = renaming.draft.trim() || undefined;
      const surfaces = $.model.surfaces.map((surface) =>
        surface.id === renaming.id && surface.kind === "device" ? { ...surface, title } : surface,
      );
      return $.evolve({ surfaces, renaming: null }).run(
        persistPanel($.props, { ...$.model, surfaces }),
      );
    },
    OpenedDuplicatePreview: ($, { sourceTabId, snapshot }) => {
      const duplicate = previewSurface(snapshot.tabId);
      const rest = $.model.surfaces.filter((surface) => surface.id !== duplicate.id);
      const at = rest.findIndex((surface) => surface.id === previewSurfaceId(sourceTabId));
      const surfaces =
        at < 0
          ? [...rest, duplicate]
          : [...rest.slice(0, at + 1), duplicate, ...rest.slice(at + 1)];
      const sessions = { ...$.model.sessions, [snapshot.tabId]: snapshot };
      const activeId = duplicate.id;
      return $.evolve({ sessions, surfaces, activeId, selection: null }).run(
        persistPanel($.props, { ...$.model, surfaces, activeId }),
        ...focusChanged($.model.activeId, activeId),
      );
    },
    PressedCloseTab: ($, { id }) => closeSurface($, id),
    ReorderedTab: ($, { id, toIndex }) => {
      const moving = $.model.surfaces.find((surface) => surface.id === id);
      if (!moving) return $;
      const rest = $.model.surfaces.filter((surface) => surface.id !== id);
      const surfaces = [...rest.slice(0, toIndex), moving, ...rest.slice(toIndex)];
      return $.evolve({ surfaces }).run(persistPanel($.props, { ...$.model, surfaces }));
    },
    OpenedAddMenu: ($) => $.evolve({ addMenuOpen: true }),
    DismissedAddMenu: ($) => $.evolve({ addMenuOpen: false }),
    ToggledMaximize: ($) => $.run(toggledMaximize($.reads.rightPanelStore, $.props)),
    ChangedSheetLayout: ($, { sheet }) =>
      $.evolve({ sheetQuery: sheet, sheet: $.model.fullscreen ? $.model.sheet : sheet }),
    ChangedFullscreen: ($, { fullscreen }) =>
      $.evolve({ fullscreen, sheet: fullscreen ? $.model.sheet : $.model.sheetQuery }),
    HighlightedLauncherRow: ($, { index }) => $.evolve({ launcherHighlight: index }),
    LeftLauncherRow: ($, { index }) =>
      $.model.launcherHighlight === index ? $.evolve({ launcherHighlight: -1 }) : $,
    // An unavailable row takes focus without a highlight.
    MovedLauncherFocus: ($, { kind }) =>
      $.evolve({ launcherHighlight: -1 }).run(
        HtmlCommand.focus(launcherRowRef(kind), () => Component.noop),
      ),
    ChangedBrowserProfiles: ($, { profiles }) => $.evolve({ browserProfiles: profiles }),
    OpenedProfileMenu: ($) => $.evolve({ profileMenuOpen: true }),
    DismissedProfileMenu: ($) => $.evolve({ profileMenuOpen: false }),
    OpenedBrowserSubmenu: ($) => $.evolve({ browserSubmenuOpen: true }),
    DismissedBrowserSubmenu: ($) => $.evolve({ browserSubmenuOpen: false }),
    PickedBrowserProfile: ($, { profileId }) => {
      const surface = browserNewSurface(profileId);
      const surfaces = [
        ...$.model.surfaces.filter((entry) => entry.kind !== "browser-new"),
        surface,
      ];
      return $.evolve({
        surfaces,
        activeId: surface.id,
        addMenuOpen: false,
        profileMenuOpen: false,
        browserSubmenuOpen: false,
      }).run(
        persistPanel($.props, { ...$.model, surfaces, activeId: surface.id }),
        ...focusChanged($.model.activeId, surface.id),
      );
    },
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    PickedAddSurface: ($, { kind }) => {
      const surface: Surface | null =
        kind === "diff"
          ? DIFF_SURFACE
          : kind === "files"
            ? FILES_SURFACE
            : kind === "device"
              ? DEVICE_SURFACE
              : kind === "terminal"
                ? TERMINAL_SURFACE
                : kind === "browser"
                  ? browserNewSurface("")
                  : kind === "pullRequest"
                    ? PULL_REQUEST_SURFACE
                    : kind === "pullRequests"
                      ? LINKED_ITEMS_SURFACE
                      : kind === "subagents"
                        ? SUBAGENTS_SURFACE
                        : null;
      if (surface !== null) return openSurface($, surface);
      if (kind !== "sideChat" || !$.props.threadId || $.model.sideChatStarting) {
        return $.evolve({ addMenuOpen: false });
      }
      return $.evolve({ addMenuOpen: false, sideChatStarting: true, panelError: null }).run(
        StartSideChat.make({
          threadId: $.props.threadId,
          runtimeMode: $.props.sideChats?.runtimeMode ?? null,
        }),
      );
    },
    ChangedSideChatsSupported: ($, { supported }) => $.evolve({ sideChatsSupported: supported }),
    SucceededStartSideChat: ($, { threadId }) =>
      openSideChat($, threadId).evolve({ sideChatStarting: false }),
    FailedStartSideChat: ($, { message }) =>
      $.evolve({ sideChatStarting: false, panelError: message }),
    ChangedSideChatTab: ($, { id, title, state, used, readOnly }) =>
      $.evolve({ sideChatTabs: (tabs) => ({ ...tabs, [id]: { title, state, used, readOnly } }) }),
    // apps/web openProactive: activating would unmount a side chat's composer mid-keystroke.
    OfferedSubagents: ($) =>
      keepsSideChatInFront($.model, $.props)
        ? addSurfaceBehind($, SUBAGENTS_SURFACE)
        : openSurface($, SUBAGENTS_SURFACE),
    DeletedSideChat: ($, { id }) => closeSurface($, id, "deleted"),
    ReceivedRelations: ($, { relations }) => $.evolve({ relations }),
    PressedSubagentRow: ($, { threadId, intent }) =>
      $.emit(DiffViewEvents.RequestedOpenSideThread({ threadId, intent })),
    ReceivedSubagentsSummary: ($, { summary }) => $.evolve({ subagents: summary }),
    PressedPoppedOutThread: ($, event) => $.emit(DiffViewEvents.RequestedPoppedOutThread(event)),
    PressedOpenSideThreadInMain: ($, { id }) => {
      const surface = $.model.surfaces.find((entry) => entry.id === id);
      return (surface && openInMainView($, surface)) ?? $;
    },
    PressedBackToSubagents: ($) => openSurface($, SUBAGENTS_SURFACE),
    PressedRemoteSubagentRow: ($, { thread }) =>
      $.emit(DiffViewEvents.RequestedOpenThread({ thread })),
    ChangedGitRepository: ($, { cwd, isRepository }) =>
      $.evolve({ gitRepository: isRepository, gitRepositoryCwd: cwd }),
    ChangedTabFavicon: ($, { tabId, favicon }) => {
      const { [tabId]: _previous, ...others } = $.model.tabFavicons;
      return $.evolve({ tabFavicons: favicon === null ? others : { ...others, [tabId]: favicon } });
    },
    FailedTabFavicon: ($, { src }) =>
      $.model.failedFavicons.includes(src)
        ? $
        : $.evolve({ failedFavicons: [...$.model.failedFavicons, src] }),
    ChangedEnvironmentHostname: ($, { hostname }) => $.evolve({ environmentHostname: hostname }),
    RequestedRevealFolder: ($, { path }) =>
      openSurface($, FILES_SURFACE).evolve({ filesReveal: path.endsWith("/") ? path : `${path}/` }),
    // apps/web's openPullRequest: each pull request in a tab of its own, the list kept.
    RequestedOpenPullRequest: ($, link) => {
      const surface = {
        ...pullRequestTab(link, $.model.relations?.projectId ?? null),
        ...(link.detailTab === undefined ? {} : { detailTab: link.detailTab }),
      };
      const opened = openSurface($, surface);
      return link.revealUrl === undefined
        ? opened
        : opened.evolve({
            pullRequestReveal: {
              seq: ($.model.pullRequestReveal?.seq ?? 0) + 1,
              surfaceId: surface.id,
              url: link.revealUrl,
            },
          });
    },
    ChangedPullRequestTab: ($, { id, tab }) => {
      const surfaces = $.model.surfaces.map((surface) =>
        surface.id === id && surface.kind === "pull-request"
          ? { ...surface, detailTab: tab }
          : surface,
      );
      return $.evolve({ surfaces }).run(persistPanel($.props, { ...$.model, surfaces }));
    },
    RequestedOpenIssue: ($, { issue }) => {
      const next = issueSurface(issue);
      // apps/web: a reopen with a link keeps that link; one without leaves the tab's own.
      const surfaces = $.model.surfaces.some((surface) => surface.id === next.id)
        ? issue.url
          ? $.model.surfaces.map((surface) => (surface.id === next.id ? next : surface))
          : $.model.surfaces
        : [...$.model.surfaces, next];
      const activeId = next.id;
      return $.evolve({ surfaces, activeId, addMenuOpen: false }).run(
        persistPanel($.props, { ...$.model, surfaces, activeId }),
        ...focusChanged($.model.activeId, activeId),
      );
    },
    // apps/web's Back opens the thread's list of pull requests beside the pull request.
    PressedBackToLinkedItems: ($) => openSurface($, LINKED_ITEMS_SURFACE),
    RequestedLinkPullRequest: ($) => $.evolve({ linkDialogOpen: true }),
    ClosedLinkDialog: ($) => $.evolve({ linkDialogOpen: false }),
    RequestedLaunchThreadFromPullRequest: ($, event) =>
      $.emit(DiffViewEvents.RequestedLaunchThread(event)),
    RequestedOpenThreadFromPullRequest: ($, event) =>
      $.emit(DiffViewEvents.RequestedOpenThread(event)),
    RequestedAddToComposerFromPullRequest: ($, event) =>
      $.emit(DiffViewEvents.RequestedAddToComposer(event)),
    RequestedCheckoutThreadFromPullRequest: ($, event) =>
      $.emit(DiffViewEvents.RequestedCheckoutThread(event)),
    ReceivedDiffReveal: ($, { path, scope }) =>
      openSurface($, DIFF_SURFACE).evolve({
        diffReveal: { seq: ($.model.diffReveal?.seq ?? 0) + 1, path, scope },
      }),
    MarkedLinkOpen: ($, { token }) =>
      $.evolve({
        linkMark: { token, shown: shownTabs($.model, $.reads.rightPanelStore, $.props) },
      }),
    // apps/web: opening, closing or switching tabs while the lookup ran cancels the commit link.
    ReceivedCommitLink: ($, { sha, token }) => {
      const mark = $.model.linkMark ?? null;
      if (
        mark !== null &&
        mark.token === token &&
        mark.shown !== shownTabs($.model, $.reads.rightPanelStore, $.props)
      ) {
        return $.evolve({ linkMark: null });
      }
      return openSurface($, DIFF_SURFACE).evolve({
        linkMark: null,
        diffReveal: { seq: ($.model.diffReveal?.seq ?? 0) + 1, path: "", scope: `commit:${sha}` },
      });
    },
    HandledDiffReveal: ($, { seq }) =>
      $.model.diffReveal?.seq === seq ? $.evolve({ diffReveal: null }) : $,
    ActedOnRequest: ($, { seq }) => $.emit(DiffViewEvents.HandledRequest({ seq })),
    // The empty panel's launcher takes focus too, so it can be driven by keys.
    RequestedFocus: ($) =>
      $.run(focusSurface($.model.activeId === "" ? LAUNCHER_ID : $.model.activeId)),
    MissedSurfaceFocus: ($, { id, attempt }) =>
      id === $.model.activeId
        ? $.run(
            HtmlCommand.waitForPaint(() =>
              DiffViewMessage.PaintedAfterMissedFocus({ id, attempt: attempt + 1 }),
            ),
          )
        : $.model,
    PaintedAfterMissedFocus: ($, { id, attempt }) =>
      id === $.model.activeId ? $.run(focusSurface(id, attempt)) : $.model,
    FinishedTabClose: ($, { closePanel, kept }) => {
      const step = kept.length === 0 ? $ : $.run(RememberClosedViews.make({ views: kept }));
      return closePanel && $.model.surfaces.length === 0
        ? step.emit(DiffViewEvents.RequestedClose())
        : step;
    },
    RightClickedTab: ($, { id, x, y }) => {
      const items = tabMenuItems(
        $.model,
        id,
        messagesFor($.reads.i18n.locale),
        $.model.serverBrowser && $.props.threadId.length > 0,
      );
      if (items.length === 0) return $;
      return $.evolve({ tabMenu: { id, x, y } });
    },
    DismissedTabMenu: ($) => $.evolve({ tabMenu: null }),
    PickedTabMenuItem: ($, { value }) => {
      const menu = $.model.tabMenu;
      const surfaces = $.model.surfaces;
      const index = menu === null ? -1 : surfaces.findIndex((entry) => entry.id === menu.id);
      const surface = surfaces[index];
      if (surface === undefined) return $.evolve({ tabMenu: null });
      const step = $.evolve({ tabMenu: null });
      const closeAllBut = (keep: (entry: Surface, at: number) => boolean) =>
        closeSurfaces(
          $,
          surfaces.filter((entry, at) => !keep(entry, at)).map((entry) => entry.id),
        ).evolve({ tabMenu: null });
      switch (value) {
        case "open-in-main-view":
          return openInMainView($, surface) ?? step;
        case "keep-open":
          return keepFile($, surface.id).evolve({ tabMenu: null });
        case "copy-path":
          return surface.kind === "file" && surface.attachment === undefined
            ? step.run(
                CopyText.make({
                  text: formatFilePathForClipboard(
                    $.props.cwd
                      ? resolveWorkspaceFilePath(surface.path, $.props.cwd)
                      : surface.path,
                    $.props.cwd,
                  ),
                }),
              )
            : step;
        case "rename":
          return surface.kind === "device"
            ? step.evolve({
                renaming: {
                  id: surface.id,
                  draft: surfaceTitle(surface, $.model.sessions, messagesFor($.reads.i18n.locale)),
                },
              })
            : step;
        case "duplicate": {
          const session = $.model.sessions[surface.path];
          return surface.kind === "preview" && session !== undefined && $.props.threadId
            ? step.run(DuplicatePreview.make({ threadId: $.props.threadId, source: session }))
            : step;
        }
        case "close-selected": {
          const selected = selectedSurfaceIds($.model);
          return closeSurfaces($, selected).evolve({ tabMenu: null, selection: null });
        }
        case "close":
          return closeAllBut((entry) => entry.id !== surface.id);
        case "close-others":
          return closeAllBut((entry) => entry.id === surface.id);
        case "close-to-right":
          return closeAllBut((_, at) => at <= index);
        case "close-all":
          return closeAllBut(() => false);
        default:
          return step;
      }
    },
    RequestedOpenSideChat: ($, { threadId }) => openSideChat($, threadId),
    // apps/web openLinkedThread: a later open may know the title an earlier one did not.
    RequestedOpenLinkedThread: ($, { target }) => {
      if ($.props.inPopout === true) {
        return $.run(
          linkedThreadRoute({
            viaEnvironmentId: target.viaEnvironmentId,
            environmentId: target.environmentId,
            path: target.threadId,
          }),
        );
      }
      const existing = $.model.surfaces.find(
        (entry) => entry.id === linkedThreadSurface(target).id,
      );
      return openSurface(
        $,
        linkedThreadSurface(
          existing?.kind === "linked-thread"
            ? { ...target, title: target.title ?? existing.title }
            : target,
        ),
        true,
      );
    },
    // apps/web setLinkedThreadTitle: the tab, and a reopened one, show the thread's own title.
    LoadedLinkedThreadTitle: ($, { id, title }) =>
      updateLinkedThreadSurface($, id, (surface) =>
        surface.title === title ? surface : { ...surface, title },
      ),
    // apps/web useConnectLinkedEnvironment: the thread opens where every thread of a connected
    // environment does, so its tab is done. It opens there only for a user who stayed on this
    // page with the tab in front.
    ConnectedLinkedThread: ($, { id, stayed }) => {
      const surface = $.model.surfaces.find((entry) => entry.id === id);
      if (surface?.kind !== "linked-thread") return $;
      const closed = closeSurface($, id);
      return stayed && $.model.activeId === id
        ? closed.emit(
            DiffViewEvents.RequestedOpenThread({
              thread: { environmentId: surface.environmentId, threadId: surface.path },
            }),
          )
        : closed;
    },
    HeldCopyReference: ($) => $,
    PressedCopyReference: ($) => {
      const active = $.model.surfaces.find((surface) => surface.id === $.model.activeId);
      if (active?.kind === "pull-request" || active?.kind === "issue") {
        return $.evolve({
          copyRequest: { seq: ($.model.copyRequest?.seq ?? 0) + 1, surfaceId: active.id },
        });
      }
      const target =
        active === undefined
          ? null
          : surfaceCopyTarget(active, $.model, $.props, messagesFor($.reads.i18n.locale));
      return target === null || target === "wait" ? $ : $.run(CopyReference.make({ target }));
    },
    RequestedAddSideChatToChat: ($, { threadId, title }) =>
      $.emit(DiffViewEvents.RequestedAddThreadToChat({ threadId, title })),
    PressedSideChatFileLink: ($, link) => $.emit(DiffViewEvents.RequestedFileLink(link)),
    CreatedSideChatFork: ($, { threadId }) =>
      $.emit(
        DiffViewEvents.RequestedOpenThread({
          thread: { environmentId: $.props.environmentId, threadId },
        }),
      ),
    PressedShortcut: ($, { command }) => {
      switch (command) {
        case "rightPanel.new":
          return $.evolve({ addMenuOpen: true });
        case "rightPanel.toggleMaximized":
          return $.run(toggledMaximize($.reads.rightPanelStore, $.props));
        case "rightPanel.close": {
          // apps/web closes a Shift-click selection together.
          const selected = selectedSurfaceIds($.model);
          if (selected.length > 0) return closeSurfaces($, selected).evolve({ selection: null });
          return $.model.activeId === "" ? $ : closeSurface($, $.model.activeId);
        }
        default:
          return $;
      }
    },
    ResizedPanel: ($, { width }) => {
      const sizing = resizedPanel($.model.width, width);
      return $.evolve({ width: sizing }).run(storedWidth($.props).save(sizing.stored));
    },
    ReadStoredWidth: ($, { stored }) =>
      sameStoredPanelWidth(stored, $.model.width.stored)
        ? $.model
        : $.evolve({ width: { ...$.model.width, stored } }),
    MeasuredRoom: ($, { room }) => {
      const { sizing, saved } = measuredPanelRoom($.model.width, room, DEFAULT_WIDTH);
      const next = $.evolve({ width: sizing });
      return saved ? next.run(storedWidth($.props).save(sizing.stored)) : next;
    },
    PressedClose: ($) => $.emit(DiffViewEvents.RequestedClose()),
    ReceivedPreviewToggle: ($, { show }) => {
      const active = $.model.surfaces.find((surface) => surface.id === $.model.activeId);
      if (!show && active?.kind === "preview") return $.emit(DiffViewEvents.RequestedClose());
      // apps/web's panelBrowserTabId: the tab in front, else the newest one the panel shows; an
      // agent's background tab has no panel tab to pick.
      const preview =
        active?.kind === "preview"
          ? active
          : $.model.surfaces.findLast((surface) => surface.kind === "preview");
      return openSurface($, preview ?? browserNewSurface(""));
    },
    ReceivedDiffToggle: ($, { show }) => {
      const active = $.model.surfaces.find((surface) => surface.id === $.model.activeId);
      if (!show && active?.kind === "diff") return $.emit(DiffViewEvents.RequestedClose());
      // apps/web's onToggleDiff: a folder with no diff keeps the panel as it was.
      if (!surfaceAvailability($.props, $.model).diff) {
        return show ? $.emit(DiffViewEvents.RequestedClose()) : $;
      }
      return openSurface($, DIFF_SURFACE);
    },
    ReceivedSubagentsToggle: ($, { show }) => {
      const active = $.model.surfaces.find((surface) => surface.id === $.model.activeId);
      return !show && active?.kind === "subagents"
        ? $.emit(DiffViewEvents.RequestedClose())
        : openSurface($, SUBAGENTS_SURFACE);
    },
    ReceivedPreviewFind: ($) => {
      const active = $.model.surfaces.find((surface) => surface.id === $.model.activeId);
      return active?.kind === "preview"
        ? $.evolve({ previewFind: ($.model.previewFind ?? 0) + 1 })
        : $;
    },
    HandledPreviewFind: ($, { seq }) =>
      $.model.previewFind === seq ? $.evolve({ previewFind: null }) : $,
    PressedToggleTerminal: ($) => $.emit(DiffViewEvents.RequestedToggleTerminal()),
    PressedToggleDetails: ($) => $.emit(DiffViewEvents.RequestedToggleDetails()),
    RequestedOpenFileFromPanel: ($, { path, line, preview: browsing }) => {
      const id = `file:${path}`;
      // A file tab carries its own explorer, so it takes the place of the Files tab, as in apps/web.
      const others = $.model.surfaces.filter((surface) => surface.kind !== "files");
      const existing = others.find((surface) => surface.id === id);
      // apps/web's preview tab: a browsed-to file replaces the last one browsed to, unless kept.
      const preview = browsing === true && (existing === undefined || isPreviewFile(existing));
      const opened = (surface: Surface): Surface => {
        const moved = line > 0 ? { ...surface, revealLine: line } : surface;
        return preview ? moved : keptFile(moved);
      };
      const fresh: Surface = {
        id,
        kind: "file",
        path,
        revealLine: line,
        ...(preview ? { tabMode: "preview" as const } : {}),
      };
      const previewIndex = preview ? others.findIndex(isPreviewFile) : -1;
      const surfaces =
        existing !== undefined
          ? others.map((surface) => (surface.id === id ? opened(surface) : surface))
          : previewIndex < 0
            ? [...others, fresh]
            : others.map((surface, index) => (index === previewIndex ? fresh : surface));
      const next = { ...$.model, surfaces, activeId: id };
      return $.evolve({ surfaces, activeId: id }).run(
        persistPanel($.props, next),
        ...focusChanged($.model.activeId, id),
        ...(line > 0
          ? [
              ForgetFileReveal.make({
                key: filePositionKey($.props.environmentId, $.props.threadId, $.props.cwd, path),
              }),
            ]
          : []),
      );
    },
    // apps/web's openAttachment: like a file tab, it takes the Files tab's place.
    RequestedOpenAttachment: ($, { attachment }) => {
      const id = `attachment:${attachment.attachmentId}`;
      const kept = $.model.surfaces.filter((surface) => surface.kind !== "files");
      const surfaces = kept.some((surface) => surface.id === id)
        ? kept
        : [
            ...kept,
            { id, kind: "file" as const, path: attachment.name, revealLine: 0, attachment },
          ];
      return $.evolve({ surfaces, activeId: id, addMenuOpen: false }).run(
        persistPanel($.props, { surfaces, activeId: id }),
        ...focusChanged($.model.activeId, id),
      );
    },
    ReceivedOpenChanges: ($, { checkout }) =>
      checkout === undefined
        ? openSurface($, DIFF_SURFACE)
        : openSurface($, DIFF_SURFACE).evolve({
            diffReveal: {
              seq: ($.model.diffReveal?.seq ?? 0) + 1,
              path: "",
              scope: checkout.scope,
              gitRepository: checkout.repositoryPath,
            },
          }),
    ChangedFilePendingSave: ($, { id, pending }) =>
      // An edited preview tab stays open, as apps/web keeps a file once it has unsaved edits.
      (pending ? keepFile($, id) : $.evolve({})).evolve({
        pendingSaves: (ids) =>
          pending ? (ids.includes(id) ? ids : [...ids, id]) : ids.filter((entry) => entry !== id),
      }),
    // apps/web's settleFileReveal: only while the tab still asks for that line.
    SettledFileReveal: ($, { id, line }) => {
      if (!$.model.surfaces.some((entry) => entry.id === id && entry.revealLine === line)) return $;
      const surfaces = $.model.surfaces.map((entry) =>
        entry.id === id ? { ...entry, revealLine: 0 } : entry,
      );
      return $.evolve({ surfaces }).run(persistPanel($.props, { ...$.model, surfaces }));
    },
    ReceivedOpenPreviewTab: ($, { tabId }) => openSurface($, previewSurface(tabId)),
    PressedEscapeInTabs: ($) =>
      $.model.selection === null ? $ : $.evolve({ selection: null, shiftPressedId: null }),
    RequestedToggleExplorerFilePreview: ($) =>
      $.evolve({ explorerOpen: !$.model.explorerOpen }).run(
        storedExplorerOpen.save(!$.model.explorerOpen),
      ),
    RequestedMentionFromPanel: ($, { path }) =>
      $.emit(DiffViewEvents.RequestedComposerMention({ path })),
    ChangedServerBrowser: ($, { available }) => $.evolve({ serverBrowser: available }),
    ListedPreviews: ($, { sessions }) => {
      const byTab = Object.fromEntries(sessions.map((session) => [session.tabId, session]));
      const closingTabIds = $.model.closingTabIds.filter((tabId) => byTab[tabId] !== undefined);
      const surfaces = reconcilePreviewTabs($.model.surfaces, byTab, closingTabIds);
      const activeId = activeAfter(
        surfaces,
        openerAfterClose(surfaces, $.model.activeId, $.model.sessions, byTab),
      );
      return followedSessions($, { sessions: byTab, surfaces, activeId, closingTabIds });
    },
    ReceivedPreviewEvent: ($, { event }) => {
      if (event.threadId !== $.props.threadId) return $;
      if (event.type === "closed") {
        const { [event.tabId]: _closed, ...sessions } = $.model.sessions;
        const closingTabIds = $.model.closingTabIds.filter((tabId) => tabId !== event.tabId);
        const surfaces = reconcilePreviewTabs($.model.surfaces, sessions, closingTabIds);
        const activeId = activeAfter(
          surfaces,
          openerAfterClose(surfaces, $.model.activeId, $.model.sessions, sessions),
        );
        return followedSessions($, { sessions, surfaces, activeId, closingTabIds });
      }
      if (event.type === "failed") {
        const session = $.model.sessions[event.tabId];
        if (!session) return $;
        return $.evolve({
          sessions: (prev) => ({
            ...prev,
            [event.tabId]: {
              ...session,
              canGoBack: event.canGoBack ?? session.canGoBack,
              canGoForward: event.canGoForward ?? session.canGoForward,
              navStatus: {
                _tag: "LoadFailed",
                url: event.url,
                title: event.title,
                code: event.code,
                description: event.description,
              },
            },
          }),
        });
      }
      const sessions = { ...$.model.sessions, [event.tabId]: event.snapshot };
      const surfaces = reconcilePreviewTabs($.model.surfaces, sessions, $.model.closingTabIds);
      // A forced reveal (an agent asking to show the page) focuses its tab.
      const reveal = event.snapshot.revealRequest?.force === true;
      const activeId = reveal
        ? previewSurfaceId(event.tabId)
        : activeAfter(surfaces, $.model.activeId);
      return followedSessions($, {
        sessions,
        surfaces,
        activeId,
        closingTabIds: $.model.closingTabIds,
      });
    },
    OpenedPreviewStart: ($, { surfaceId, snapshot }) => {
      const id = previewSurfaceId(snapshot.tabId);
      const sessions = { ...$.model.sessions, [snapshot.tabId]: snapshot };
      // The session's snapshot can add the tab first; then the start tab just closes.
      const surfaces = $.model.surfaces.some((surface) => surface.id === id)
        ? $.model.surfaces.filter((surface) => surface.id !== surfaceId)
        : $.model.surfaces.some((surface) => surface.id === surfaceId)
          ? $.model.surfaces.map((surface) =>
              surface.id === surfaceId ? previewSurface(snapshot.tabId) : surface,
            )
          : [...$.model.surfaces, previewSurface(snapshot.tabId)];
      const next = { ...$.model, surfaces, activeId: id };
      return $.evolve({ sessions, surfaces, activeId: id }).run(
        persistPanel($.props, next),
        ...focusChanged($.model.activeId, id),
      );
    },
    RequestedShowPreviewTab: ($, { tabId }) => {
      const id = previewSurfaceId(tabId);
      const surfaces = $.model.surfaces.some((surface) => surface.id === id)
        ? $.model.surfaces
        : [...$.model.surfaces, previewSurface(tabId)];
      return $.evolve({ surfaces, activeId: id }).run(
        persistPanel($.props, { surfaces, activeId: id }),
        ...focusChanged($.model.activeId, id),
      );
    },
    RequestedFloatPreviewTab: ($, { tabId }) =>
      $.emit(DiffViewEvents.RequestedFloatPreview({ tabId })),
    OpenedDeviceTab: ($, { target }) => openDeviceTab($, target, false),
    ReceivedAgentDevices: ($, { targets }) =>
      $.combine(
        ($) => $.run(ClearAgentDevices.make({ threadKey: panelKey($.props) })),
        ...targets.map(
          ({ target, automatic }) =>
            ($: Update) =>
              openDeviceTab($, target, automatic),
        ),
      ),
    ChangedDeviceDetail: ($, { id, detail }) => {
      if (($.model.deviceDetails[id] ?? null) === detail) return $;
      const { [id]: _previous, ...rest } = $.model.deviceDetails;
      return $.evolve({ deviceDetails: detail === null ? rest : { ...rest, [id]: detail } });
    },
    StoppedDevices: ($, { ids }) =>
      $.run(CloseStoppedDevices.make({ environmentId: $.props.environmentId, ids })),
    ReceivedStoppedDevices: ($, { ids }) => {
      const next = withoutTabs($.model.surfaces, $.model.activeId, ids);
      if (next.surfaces.length === $.model.surfaces.length) return $;
      return $.evolve(next).run(
        persistPanel($.props, next),
        ...focusChanged($.model.activeId, next.activeId),
      );
    },
    RequestedCloseDevicePanel: ($, { id }) => {
      const surfaces = $.model.surfaces.filter((surface) => surface.id !== id);
      const activeId = activeAfter(surfaces, $.model.activeId);
      return $.evolve({ surfaces, activeId }).run(
        ...dismissingDevices(
          $,
          $.model.surfaces.filter((surface) => surface.id === id),
        ),
        ...focusChanged($.model.activeId, activeId),
      );
    },
    FailedPreviewCommand: ($, { message }) => $.evolve({ panelError: message }),
    // apps/web's cancelPreviewSessionClose: a tab whose close failed comes back.
    FailedClosePreview: ($, { tabId, message, fallbackId }) => {
      const closingTabIds = $.model.closingTabIds.filter((id) => id !== tabId);
      const surfaces = reconcilePreviewTabs($.model.surfaces, $.model.sessions, closingTabIds);
      const restored = previewSurfaceId(tabId);
      // Only undo the selection this close made; the user may have picked another tab since.
      const reselect =
        fallbackId !== null &&
        $.model.activeId === fallbackId &&
        surfaces.some((surface) => surface.id === restored);
      return $.evolve({
        panelError: message,
        closingTabIds,
        surfaces,
        ...(reselect ? { activeId: restored } : {}),
      });
    },
    SucceededClosePreview: ($, { lastTab, remember }) => {
      const step = remember === null ? $ : $.run(RememberClosedViews.make({ views: [remember] }));
      return lastTab && $.model.surfaces.length === 0
        ? step.emit(DiffViewEvents.RequestedClose())
        : step;
    },
    // apps/web's reopenClosedView: a tab comes back where it was; a browser tab opens its page
    // again in a new session. One the panel cannot show now waits behind the others.
    ReceivedPanelRestores: ($, { views }) => {
      const owner = ownerKey(ownerOf($.props));
      return $.combine(
        ($) => $.run(ClearPanelRestores.make({ ownerKey: owner })),
        ...views.map((view) => ($: Update) => restoreClosedView($, view)),
      );
    },
  },
  subscriptions: ({ props, model: stored, queries }) => {
    const threadId = props.threadId;
    const model = withDiffContext(stored, queries.diffContext);
    const launcher = launcherKinds(props, model);
    const restoresOwner = ownerKey(ownerOf(props));
    // apps/web's previewOpen: the open panel shows a preview the runtime can draw.
    const shown = shownSurfaces(props, model);
    const active = shown.find((surface) => surface.id === model.activeId) ?? shown[0] ?? null;
    const panelValues: ShortcutValues = {
      previewOpen:
        props.open !== false &&
        active?.kind === "preview" &&
        surfaceAvailability(props, model).browser,
    };
    return [
      // Closing the panel closes the DevTools its browser tabs opened.
      threadId.length > 0 &&
        Subscription.make("devtools-panel-open", props.open !== false, (open) =>
          open
            ? Stream.empty
            : Stream.fromEffect(
                Effect.flatMap(
                  Effect.serviceOption(DesktopPreviewHost.DesktopPreviewHost),
                  Option.match({
                    onNone: () => Effect.void,
                    onSome: (host) => host.closeThreadDevTools(threadId),
                  }),
                ),
              ).pipe(Stream.drain),
        ),
      // The devices the agent opened for this thread, now or before the panel mounted.
      threadId.length > 0 &&
        Subscription.make("agent-devices", panelKey(props), (key) =>
          Stream.unwrap(
            Effect.map(AtomRegistry.AtomRegistry, (registry) =>
              AtomRegistry.toStream(registry, pendingAgentDevicesAtom(key)),
            ),
          ).pipe(
            Stream.filter((targets) => targets.length > 0),
            Stream.map((targets) =>
              DiffViewMessage.ReceivedAgentDevices({ targets: [...targets] }),
            ),
          ),
        ),
      // Device tabs stopping a device closed in this environment, from now on.
      Subscription.make("stopped-devices", props.environmentId, (environmentId) =>
        Stream.unwrap(
          Effect.map(AtomRegistry.AtomRegistry, (registry) =>
            AtomRegistry.toStream(registry, stoppedDeviceTabsAtom(environmentId)),
          ),
        ).pipe(
          Stream.drop(1),
          Stream.map(({ ids }) => DiffViewMessage.ReceivedStoppedDevices({ ids: [...ids] })),
        ),
      ),
      // What reopening put back into this panel, now or before it mounted.
      Subscription.make("panel-restores", restoresOwner, (key) =>
        Stream.unwrap(
          Effect.map(AtomRegistry.AtomRegistry, (registry) =>
            AtomRegistry.toStream(registry, pendingPanelRestoresAtom(key)),
          ),
        ).pipe(
          Stream.filter((views) => views.length > 0),
          Stream.map((views) => DiffViewMessage.ReceivedPanelRestores({ views: [...views] })),
        ),
      ),
      threadId.length > 0 &&
        Subscription.make("shortcut-context", threadId, () =>
          Stream.unwrap(
            Effect.map(ThreadShortcutContext, (context) =>
              context
                .watch(threadId)
                .pipe(Stream.map((values) => DiffViewMessage.ChangedShortcutContext({ values }))),
            ),
          ),
        ),
      threadId.length > 0 &&
        Subscription.make("shortcut-publish", `${threadId}:${shortcutValuesKey(panelValues)}`, () =>
          Stream.unwrap(
            Effect.map(ThreadShortcutContext, (context) =>
              context.publish(threadId, "panel", panelValues),
            ),
          ),
        ),
      props.cwd.length > 0 &&
        Subscription.make(
          `git-repository-${props.cwd}`,
          Stream.unwrap(
            Effect.map(Effect.serviceOption(ThreadApi.ThreadApi), (api) =>
              Option.match(api, {
                onNone: () => Stream.empty,
                onSome: (service) =>
                  service.vcsStatus(props.cwd).pipe(
                    Stream.map((status) => status.isRepo),
                    Stream.changes,
                    Stream.map((isRepository) =>
                      DiffViewMessage.ChangedGitRepository({ cwd: props.cwd, isRepository }),
                    ),
                    Stream.catch(() => Stream.empty),
                  ),
              }),
            ),
          ),
        ),
      threadId.length > 0 &&
        props.draft !== true &&
        Subscription.make(
          `relations-${threadId}`,
          Stream.unwrap(
            Effect.map(Effect.serviceOption(ThreadApi.ThreadApi), (api) =>
              Option.match(api, {
                onNone: () => Stream.empty,
                onSome: (service) =>
                  service.threadRelations(threadId).pipe(
                    Stream.map((relations) => DiffViewMessage.ReceivedRelations({ relations })),
                    Stream.catch(() => Stream.empty),
                  ),
              }),
            ),
          ),
        ),
      // apps/web ChatView reads its subagents only for the thread on screen.
      offersSubagents(props) &&
        props.onScreen !== false &&
        Subscription.make(
          `subagents-summary-${threadId}`,
          Stream.unwrap(
            Effect.map(Effect.serviceOption(ThreadApi.ThreadApi), (api) =>
              Option.match(api, {
                onNone: () => Stream.empty,
                onSome: (service) =>
                  service.subagentsSummary(ThreadId.make(threadId)).pipe(
                    Stream.map((summary) => DiffViewMessage.ReceivedSubagentsSummary({ summary })),
                    Stream.catch(() => Stream.empty),
                  ),
              }),
            ),
          ),
        ),
      // apps/web: panels that share a width follow each other's drags, here and in other windows.
      props.onScreen !== false &&
        Subscription.make("stored-width", widthKey(props), (key) => {
          const read = () =>
            DiffViewMessage.ReadStoredWidth({
              stored: storedJson(key, StoredPanelWidth).readOr(null),
            });
          return Stream.concat(Stream.sync(read), otherTabWrites(key).pipe(Stream.map(read)));
        }),
      HtmlSubscription.onMediaQuery("(max-width: 980px)", (sheet) =>
        DiffViewMessage.ChangedSheetLayout({ sheet }),
      ),
      props.sideChats !== undefined &&
        Subscription.make(
          "side-chats-supported",
          sideChatsSupported.pipe(
            Stream.map((supported) => DiffViewMessage.ChangedSideChatsSupported({ supported })),
            Stream.catch(() => Stream.empty),
          ),
        ),
      // One capture-phase keydown Subscription, as a key runs one Stream. apps/web's "+" menu
      // opens a surface with the letter it shows, before the kit menu's typeahead takes letters.
      // Otherwise apps/web's thread.copyReference: the tab in front copies what it shows, before
      // the sidebar's listener, so a tab with nothing of its own leaves the thread to it.
      props.onScreen !== false &&
        (model.addMenuOpen || props.open !== false) &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (model.addMenuOpen) {
              const kind = launcherShortcut({ ...press, modal: false }, addableKinds(props, model));
              if (kind !== null) return DiffViewMessage.PickedAddSurface({ kind });
            }
            if (props.open === false || press.defaultPrevented || press.composing) return undefined;
            const command = resolveHandledCommand(press, COPY_REFERENCE_SHORTCUT, {
              keybindings: appKeybindingsOf(props.environmentId, props.homeEnvironmentId, queries),
              context: chatShortcutContext(model.shortcutContext, null, { rightPanelOpen: true }),
            });
            if (command === null) return undefined;
            const active = model.surfaces.find((surface) => surface.id === model.activeId);
            if (active === undefined) return undefined;
            // Its own key: the copy target only says whether the press is the panel's.
            if (surfaceCopyTarget(active, model, props, mSource) === null) return undefined;
            return press.repeat
              ? DiffViewMessage.HeldCopyReference()
              : DiffViewMessage.PressedCopyReference();
          },
          { capture: true, preventDefault: true },
        ),
      props.onScreen !== false &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            // The empty panel's launcher opens a surface with a bare key, as apps/web's.
            const launched = launcherShortcut(press, launcher);
            if (launched !== null) return DiffViewMessage.PickedAddSurface({ kind: launched });
            if (press.defaultPrevented || press.composing || press.repeat) return undefined;
            // apps/web's RightPanelTabs: the chat's context, with the panel open.
            const command = resolveHandledCommand(press, PANEL_SHORTCUTS, {
              keybindings: appKeybindingsOf(props.environmentId, props.homeEnvironmentId, queries),
              context: chatShortcutContext(model.shortcutContext, null, { rightPanelOpen: true }),
            });
            return command === null || isShortcutBlockedByOpenLayer(command)
              ? undefined
              : DiffViewMessage.PressedShortcut({ command });
          },
          { preventDefault: true },
        ),
      props.request != null &&
        Subscription.make(
          `request:${props.request.seq}`,
          Stream.make(
            requestMessage(props.request.ask),
            DiffViewMessage.ActedOnRequest({ seq: props.request.seq }),
          ),
        ),
      Subscription.make(
        "browser-profiles",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (settings) =>
            settings.clientSettings.pipe(
              Stream.map((client) =>
                resolveBrowserProfiles(client.browserProfiles).map(({ id, name }) => ({
                  id,
                  name,
                })),
              ),
              Stream.changesWith(
                (left, right) =>
                  left.length === right.length &&
                  left.every(
                    (profile, index) =>
                      profile.id === right[index]?.id && profile.name === right[index]?.name,
                  ),
              ),
              Stream.map((profiles) => DiffViewMessage.ChangedBrowserProfiles({ profiles })),
            ),
          ),
        ),
      ),
      // apps/web's prepared connection host, which keys favicons of pages served on the LAN.
      Subscription.make(
        `environment-hostname:${props.environmentId}`,
        environmentHostname(props.environmentId).pipe(
          Stream.map((hostname) => DiffViewMessage.ChangedEnvironmentHostname({ hostname })),
        ),
      ),
      // apps/web's tab strip shows the desktop's live favicon for each browser tab.
      ...(props.onScreen === false
        ? []
        : shown.flatMap((surface) =>
            surface.kind === "preview" && model.sessions[surface.path] !== undefined
              ? [
                  Subscription.make(`tab-favicon:${surface.path}`, threadId, () =>
                    Stream.unwrap(
                      Effect.map(
                        Effect.serviceOption(DesktopPreviewHost.DesktopPreviewHost),
                        Option.match({
                          onNone: () => Stream.empty,
                          onSome: (host) => host.tabFavicon(threadId, surface.path),
                        }),
                      ),
                    ).pipe(
                      Stream.map((favicon) =>
                        DiffViewMessage.ChangedTabFavicon({ tabId: surface.path, favicon }),
                      ),
                    ),
                  ),
                ]
              : [],
          )),
      Subscription.make(
        "server-browser",
        Stream.unwrap(
          Effect.map(PreviewApi.PreviewApi, (preview) =>
            preview.serverBrowser.pipe(
              Stream.map((available) => DiffViewMessage.ChangedServerBrowser({ available })),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
      ...(threadId.length > 0
        ? [
            Subscription.make(
              `previews-${threadId}`,
              Stream.unwrap(
                Effect.map(PreviewApi.PreviewApi, (preview) =>
                  Stream.concat(
                    Stream.fromEffect(preview.list(threadId)).pipe(
                      Stream.map((sessions) =>
                        DiffViewMessage.ListedPreviews({ sessions: [...sessions] }),
                      ),
                    ),
                    preview.events.pipe(
                      Stream.filter((event) => event.threadId === threadId),
                      Stream.map((event) => DiffViewMessage.ReceivedPreviewEvent({ event })),
                    ),
                  ).pipe(Stream.catch(() => Stream.empty)),
                ),
              ),
            ),
          ]
        : []),
    ];
  },
  view: (h, stored) => {
    const model = {
      ...withDiffContext(stored, h.queries.diffContext),
      // apps/web's store keeps it, so both apps and a reload show the panel as it was left.
      maximized: rightPanelMaximizedIn(h.reads.rightPanelStore, panelKey(h.props)),
    };
    const props = h.props;
    const keybindings = appKeybindingsOf(
      h.props.environmentId,
      h.props.homeEnvironmentId,
      h.queries,
    );
    const filesRevision = filesRevisionOf(
      props.workspaceRevision ?? null,
      Option.getOrNull(AsyncResult.value(h.queries.checkout)),
    );
    // apps/web's readThreadProjectRef: the thread shell's project (a draft's own), as the panel
    // was given it, else the thread's links once read.
    const faviconProjectId = props.projectId ?? model.relations?.projectId;
    const previewContext = {
      historyThreadKey: scopedThreadKey({
        environmentId: props.environmentId,
        threadId: props.threadId,
      }),
      ...(props.historyProjectKey === undefined
        ? {}
        : { historyProjectKey: props.historyProjectKey }),
      ...(faviconProjectId === undefined
        ? {}
        : {
            faviconProjectKey: scopedProjectKey({
              environmentId: props.environmentId,
              projectId: faviconProjectId,
            }),
          }),
      environmentHostname: model.environmentHostname,
      ...(props.previewUrls === undefined ? {} : { configuredUrls: props.previewUrls }),
    };
    const m = messagesFor(h.reads.i18n.locale);
    const threadId = props.threadId;
    const issuesSupported = Option.exists(
      AsyncResult.value(h.queries.config),
      (config) => config.environment.capabilities.issues === true,
    );
    const editor = props.editor ?? "vscode";
    const projectName = props.projectName ?? (props.cwd.split("/").at(-1) || m(msg("Project")));
    const availability = surfaceAvailability(props, model);
    const browserAvailable = availability.browser;
    const deviceAvailable = availability.device;
    const shown = shownSurfaces(props, model);
    const active = shown.find((surface) => surface.id === model.activeId) ?? shown[0] ?? null;

    const tips: Tips<DiffViewMessage> = {
      openId: model.tooltip,
      onOpen: (id) => DiffViewMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => DiffViewMessage.RequestedCloseTooltip({ id }),
    };
    const icon = (node: Parameters<typeof LucideIcon>[1]) =>
      LucideIcon(h, node, { size: 12 }).attr("class", "pointer-events-none size-3 shrink-0");
    // apps/web's PreviewFavicon: the desktop's capture for the shown page, else the public
    // provider's icon for its host, else the globe.
    const previewFavicon = (tabId: string) => {
      const session = model.sessions[tabId];
      const url = !session || session.navStatus._tag === "Idle" ? null : session.navStatus.url;
      const captured = model.tabFavicons[tabId];
      const capturedUrl =
        captured !== undefined && url !== null && sameOrigin(captured.pageUrl, url)
          ? captured.dataUrl
          : null;
      const src = [capturedUrl, faviconUrlForOrigin(url, 32)].find(
        (source): source is string => source !== null && !model.failedFavicons.includes(source),
      );
      return src === undefined
        ? icon(Globe2)
        : h.img
            .key(`favicon:${src}`)
            .attr("src", src)
            .attr("alt", "")
            .attr("aria-hidden", "true")
            .attr("draggable", "false")
            .class("pointer-events-none size-3 shrink-0 rounded-sm object-contain")
            .on("error", DiffViewMessage.FailedTabFavicon({ src }));
    };
    const surfaceIcon = (surface: Surface) => {
      switch (surface.kind) {
        case "diff":
          return icon(FileDiff);
        case "files":
          return icon(Files);
        case "file":
          return FileTypeIcon(h, surface.path, 12);
        case "terminal":
          return icon(TerminalSquare);
        case "device":
          return icon(Smartphone);
        case "linked-items":
          return icon(Link2);
        case "subagents":
          // apps/web's static dot: the tab can stay open for a whole run.
          return h.span
            .class("relative inline-flex shrink-0")
            .children(
              icon(Bot),
              model.subagents.tab !== null &&
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "absolute -top-0.5 -right-0.5 size-1.5 rounded-full",
                    model.subagents.tab === "running" ? "bg-muted-foreground" : "bg-info",
                  ),
            );
        case "pull-request":
          return icon(GitPullRequestArrow);
        case "issue":
          return icon(CircleDot);
        case "preview":
          return previewFavicon(surface.path);
        case "browser-new":
          return icon(Globe2);
        case "linked-thread":
          return icon(MessagesSquare);
        case "thread": {
          const state = model.sideChatTabs[surface.id]?.state ?? null;
          return h.span
            .class("relative inline-flex shrink-0")
            .children(
              icon(MessagesSquare),
              state !== null &&
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "absolute -top-0.5 -right-0.5 size-1.5 rounded-full",
                    state === "running" ? "bg-muted-foreground" : "bg-info",
                  ),
            );
        }
      }
    };
    // apps/web RightPanelTab: a side chat's or the Subagents tab's dot, said in its name.
    const tabState = (surface: Surface) => {
      if (surface.kind === "thread") return model.sideChatTabs[surface.id]?.state ?? null;
      if (surface.kind !== "subagents" || model.subagents.tab === null) return null;
      return model.subagents.tab === "approval"
        ? "needs approval"
        : model.subagents.tab === "user_input"
          ? "needs input"
          : "running";
    };
    const tabLabel = (surface: Surface) => {
      const state = tabState(surface);
      if (state === null) return undefined;
      const title = tabTitle(surface);
      const label =
        state === "needs approval"
          ? m(msg("needs approval"))
          : state === "needs input"
            ? m(msg("needs input"))
            : m(msg({ context: "side chat status" })`running`);
      return m(msg`${{ title }}, ${{ state: label }}`);
    };
    const tabTitle = (surface: Surface) =>
      surface.kind === "thread"
        ? (model.sideChatTabs[surface.id]?.title ?? m(msg("Side chat")))
        : surfaceTitle(surface, model.sessions, m, model.relations);

    const sideChatOffer =
      props.sideChats !== undefined && offersSideChats(props, model)
        ? {
            disabledReason: model.sideChatStarting
              ? m(msg("Side chats are not ready yet. Try again in a moment."))
              : props.sideChats.hasMessages
                ? null
                : m(msg("Side chats start after the first message.")),
          }
        : undefined;
    const actions = surfaceActions(
      m,
      availability,
      sideChatOffer,
      offersSubagents(props) ? { available: hasSubagents(model) } : undefined,
    );

    // The panel is open whenever this button shows, so the label resolves the binding as open.
    const addSurfaceShortcut = shortcutLabelForCommand("rightPanel.new", {
      keybindings,
      context: { rightPanelOpen: true, terminalFocus: false },
    });
    const addMenu = Menu.Root(h, {
      props: {
        open: model.addMenuOpen,
        items: actions.map((action) => ({
          value: action.kind,
          label: action.label,
          disabled: !action.available,
        })),
        side: "bottom",
        align: "start",
      },
      onEmit: Menu.events(h, {
        onOpen: () => DiffViewMessage.OpenedAddMenu(),
        onClose: () => DiffViewMessage.DismissedAddMenu(),
        onPick: (value) =>
          isSurfaceKind(value) ? DiffViewMessage.PickedAddSurface({ kind: value }) : undefined,
      }),
      view: (menu) =>
        h.div.class("contents").children(
          Tooltip.Trigger(h, {
            key: "add-surface-tip",
            label:
              addSurfaceShortcut === null
                ? m(msg("Add panel surface"))
                : m(msg`Add panel surface (${{ shortcut: addSurfaceShortcut }})`),
            side: "bottom",
            disabled: model.addMenuOpen,
            control: Button(h, {
              variant: "ghost-muted",
              size: "icon-xs",
              element: menu.trigger({ element: h.button }),
            })
              .attr("aria-label", m(msg("Add panel surface")))
              .class("shrink-0")
              .children(
                LucideIcon(h, Plus, { size: 14 }).attr("class", "pointer-events-none size-3.5"),
              ),
          }),
          Menu.Popup(h, menu).children(
            actions.map((action) => {
              const actionIcon = LucideIcon(h, action.icon, { size: 16 }).attr(
                "class",
                "pointer-events-none size-4 shrink-0 opacity-80",
              );
              // apps/web's Browser item opens a submenu of profiles on hover; a click opens the
              // default profile.
              if (action.kind === "browser" && action.available) {
                return Menu.Root(h, {
                  key: "browser-profiles-submenu",
                  props: {
                    open: model.browserSubmenuOpen,
                    items: model.browserProfiles.map((profile) => ({
                      value: profile.id,
                      label: profile.name,
                    })),
                    parentItem: "browser",
                  },
                  onEmit: Menu.events(h, {
                    onOpen: () => DiffViewMessage.OpenedBrowserSubmenu(),
                    onClose: () => DiffViewMessage.DismissedBrowserSubmenu(),
                    onPick: (profileId) => DiffViewMessage.PickedBrowserProfile({ profileId }),
                  }),
                  view: (submenu) =>
                    h.div.class("contents").children(
                      Menu.SubmenuTrigger(h, menu, submenu, { value: "browser" })
                        .attr("aria-keyshortcuts", action.shortcut)
                        .on("click", () => DiffViewMessage.PickedAddSurface({ kind: "browser" }))
                        .children(
                          actionIcon,
                          action.label,
                          Menu.Shortcut(h).children(action.shortcut),
                        ),
                      Menu.Popup(h, submenu, { maxWidth: "56" }).children(
                        model.browserProfiles.map((profile) =>
                          Menu.Item(h, submenu, { value: profile.id })
                            .key(profile.id)
                            .children(
                              h.span
                                .class("min-w-0 truncate")
                                .attr("dir", textDirection(profile.name))
                                .children(profile.name),
                            ),
                        ),
                      ),
                    ),
                });
              }
              return Menu.Item(h, menu, { value: action.kind })
                .key(action.kind)
                .attr("aria-keyshortcuts", action.shortcut)
                .attr("title", action.available ? undefined : action.reason)
                .children(actionIcon, action.label, Menu.Shortcut(h).children(action.shortcut));
            }),
          ),
        ),
    });

    // apps/web's PanelLayoutControls toggles, drawn at the panel's top right.
    const layoutToggle = (options: {
      readonly id: string;
      readonly label: string;
      readonly tooltip: string;
      readonly pressed: boolean;
      readonly onToggle: DiffViewMessage;
      readonly node: Parameters<typeof LucideIcon>[1];
    }) =>
      IconToggle(h, tips, {
        id: options.id,
        label: options.label,
        tooltip: options.tooltip,
        side: "bottom",
        pressed: options.pressed,
        onToggle: options.onToggle,
        children: LucideIcon(h, options.node, { size: 16 }).attr(
          "class",
          "pointer-events-none size-4",
        ),
      });
    const tabMenu = model.tabMenu;
    const tabMenuEntries =
      tabMenu === null ? [] : tabMenuItems(model, tabMenu.id, m, browserAvailable);
    const tabContextMenu =
      tabMenu === null || tabMenuEntries.length === 0
        ? null
        : Menu.Root(h, {
            key: `tab-menu:${tabMenu.id}:${tabMenu.x}:${tabMenu.y}`,
            props: {
              open: true,
              items: tabMenuEntries.map((item) => ({
                value: item.id,
                label: item.label,
                disabled: item.disabled === true,
              })),
              anchor: { x: tabMenu.x, y: tabMenu.y, width: 0, height: 0 },
              side: "bottom",
              align: "start",
            },
            onEmit: Menu.events(h, {
              onClose: () => DiffViewMessage.DismissedTabMenu(),
              onPick: (value) => DiffViewMessage.PickedTabMenuItem({ value }),
            }),
            view: (menu) =>
              Menu.Popup(h, menu, { width: "context" }).children(
                tabMenuEntries.map((item) =>
                  Menu.Item(h, menu, { value: item.id }).key(item.id).children(item.label),
                ),
              ),
          });
    const selectedIds = selectedSurfaceIds(model);
    const maximizeLabel = model.maximized ? m(msg("Restore panel size")) : m(msg("Maximize panel"));
    const asSheet = model.sheet && !model.maximized;
    const detailsShortcut = shortcutLabelForCommand("threadPanel.toggle", { keybindings });
    const tabBar = h.div
      .attr("data-right-panel-tabbar", "")
      .class("flex h-[52px] min-h-[52px] shrink-0 items-center gap-1 pr-[13px] pl-2")
      .children(
        h.div.class("min-w-0 flex-1").children(
          TabStripScroller(h, {
            resolve: m,
            children: [
              TabStrip(h, {
                label: m(msg("Workspace panel")),
                tabs: shown.map((surface) => ({
                  id: surface.id,
                  title: tabTitle(surface),
                  label: tabLabel(surface),
                  icon: surfaceIcon(surface),
                  closable: true,
                  hint:
                    surface.kind === "file" && surface.attachment === undefined
                      ? surface.path
                      : undefined,
                  tooltip:
                    surface.kind === "device" && model.deviceDetails[surface.id] !== undefined
                      ? h.span
                          .class("flex flex-col gap-0.5")
                          .children(
                            h.span
                              .attr("dir", textDirection(tabTitle(surface)))
                              .children(tabTitle(surface)),
                            h.span
                              .class("text-muted-foreground")
                              .children(model.deviceDetails[surface.id]),
                          )
                      : surface.kind === "thread" && model.sideChatTabs[surface.id] !== undefined
                        ? h.span
                            .attr("dir", textDirection(tabTitle(surface)))
                            .children(tabTitle(surface))
                        : undefined,
                  dirty: model.pendingSaves.includes(surface.id),
                  italic: isPreviewFile(surface),
                  dir:
                    surface.kind === "device" ||
                    (surface.kind === "thread" && model.sideChatTabs[surface.id] !== undefined)
                      ? textDirection(tabTitle(surface))
                      : undefined,
                  selected: selectedIds.includes(surface.id),
                })),
                activeId: active?.id ?? null,
                onSelect: (id) => DiffViewMessage.PressedTab({ id }),
                onClose: (id) => DiffViewMessage.PressedCloseTab({ id }),
                onReorder: (id, toIndex) => DiffViewMessage.ReorderedTab({ id, toIndex }),
                onContextMenu: (id, x, y) => DiffViewMessage.RightClickedTab({ id, x, y }),
                onShiftPress: (id) => DiffViewMessage.ShiftPressedTab({ id }),
                onDoubleClick: (id) => DiffViewMessage.DoubleClickedTab({ id }),
                rename:
                  model.renaming === null
                    ? null
                    : {
                        id: model.renaming.id,
                        value: model.renaming.draft,
                        label: m(msg("Device tab name")),
                        onInput: (value) => DiffViewMessage.UpdatedTabRename({ value }),
                        onCommit: () => DiffViewMessage.CommittedTabRename(),
                        onCancel: () => DiffViewMessage.CancelledTabRename(),
                      },
                dragType: TAB_DRAG_TYPE,
                variant: "panel",
                resolve: m,
                onClearSelection: () => DiffViewMessage.PressedEscapeInTabs(),
              }),
              addMenu,
              tabContextMenu,
            ],
          }),
        ),
        h.div
          // The chat's details popover stays open on a press of these, as on the chat header's.
          .attr("data-panel-layout-controls", "true")
          .class("flex shrink-0 items-center gap-1")
          .children(
            layoutToggle({
              id: "maximize",
              label: maximizeLabel,
              tooltip: maximizeLabel,
              pressed: model.maximized,
              onToggle: DiffViewMessage.ToggledMaximize(),
              node: model.maximized ? Minimize2 : Maximize2,
            }),
            // apps/web: the sheet's controls carry the thread details toggle the chat header can't.
            asSheet && props.detailsOpen !== undefined
              ? layoutToggle({
                  id: "details",
                  label: m(msg("Toggle thread details panel")),
                  tooltip:
                    detailsShortcut === null
                      ? m(msg("Toggle thread details"))
                      : m(msg`Toggle thread details (${{ shortcut: detailsShortcut }})`),
                  pressed: props.detailsOpen,
                  onToggle: DiffViewMessage.PressedToggleDetails(),
                  node: SquareMenu,
                })
              : null,
            props.terminalOpen === undefined
              ? null
              : layoutToggle({
                  id: "terminal",
                  label: m(msg("Toggle terminal drawer")),
                  tooltip: shortcutLabelForCommand("terminal.toggle", { keybindings })
                    ? m(
                        msg`Toggle terminal drawer (${{ shortcut: shortcutLabelForCommand("terminal.toggle", { keybindings }) ?? "" }})`,
                      )
                    : m(msg("Toggle terminal drawer")),
                  pressed: props.terminalOpen,
                  onToggle: DiffViewMessage.PressedToggleTerminal(),
                  node: PanelBottom,
                }),
            layoutToggle({
              id: "right-panel",
              label: m(msg("Toggle right panel")),
              tooltip: shortcutLabelForCommand("rightPanel.toggle", { keybindings })
                ? m(
                    msg`Toggle right panel (${{ shortcut: shortcutLabelForCommand("rightPanel.toggle", { keybindings }) ?? "" }})`,
                  )
                : m(msg("Toggle right panel")),
              pressed: true,
              onToggle: DiffViewMessage.PressedClose(),
              node: PanelRight,
            }),
          ),
      );

    const body = (surface: Surface) => {
      switch (surface.kind) {
        case "diff":
          if (!inRepository(props, model)) {
            return Empty(h, {
              size: "compact",
              title: m(msg("Diff")),
              description: m(msg("Diff is only available for server threads in Git repositories.")),
            });
          }
          return DiffPanel(h, {
            key: surface.id,
            props: {
              ...(props.onScreen === false || props.open === false || surface.id !== active?.id
                ? { onScreen: false }
                : {}),
              cwd: props.cwd,
              threadId,
              turnCount: props.turnCount ?? 0,
              environmentId: props.environmentId,
              timelineFiles: props.files,
              ...(props.rewoundEdits === undefined ? {} : { rewoundEdits: props.rewoundEdits }),
              theme: props.theme,
              revealRequest: model.diffReveal,
              workspaceRevision: props.workspaceRevision ?? null,
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "RequestedOpenFile":
                  return DiffViewMessage.RequestedOpenFileFromPanel({ path: event.path, line: 0 });
                case "HandledReveal":
                  return DiffViewMessage.HandledDiffReveal({ seq: event.seq });
              }
            },
          });
        case "files":
          return FileBrowser(h, {
            key: surface.id,
            props: {
              environmentId: props.environmentId,
              cwd: props.cwd,
              projectName,
              selectedPath: model.filesReveal,
              editor,
            },
            onEmit: (event) =>
              event._tag === "RequestedOpenFile"
                ? DiffViewMessage.RequestedOpenFileFromPanel({
                    path: event.path,
                    line: 0,
                    preview: event.preview,
                  })
                : event._tag === "RequestedMention"
                  ? DiffViewMessage.RequestedMentionFromPanel({ path: event.path })
                  : undefined,
          });
        case "file":
          if (surface.attachment !== undefined) {
            return AttachmentPreview(h, {
              key: surface.id,
              props: {
                attachment: surface.attachment,
                environmentId: props.environmentId,
                theme: props.theme,
                ...(threadId.length > 0 ? { attachTo: threadId } : {}),
              },
            });
          }
          // A tab restored on load opens before the thread's workspace is known; reading a file
          // with no workspace fails, so the tab waits for it.
          if (props.cwd.length === 0) return Spinner(h, { size: 14 });
          return FilePreview(h, {
            key: surface.id,
            props: {
              environmentId: props.environmentId,
              cwd: props.cwd,
              projectName,
              relativePath: surface.path,
              theme: props.theme,
              editor,
              revealLine: surface.revealLine,
              // Only the shown tab draws the explorer, so hidden tabs keep no tree.
              explorerOpen: model.explorerOpen && surface.id === active?.id,
              commentable: threadId.length > 0,
              threadId,
              ...(props.draft === true ? { draft: true } : {}),
              active: surface.id === active?.id,
              workspaceRevision: filesRevision,
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "RequestedToggleExplorer":
                  return DiffViewMessage.RequestedToggleExplorerFilePreview();
                case "RequestedOpenFile":
                  return DiffViewMessage.RequestedOpenFileFromPanel({
                    path: event.path,
                    line: 0,
                    ...(event.preview === undefined ? {} : { preview: event.preview }),
                  });
                case "RequestedMention":
                  return DiffViewMessage.RequestedMentionFromPanel({ path: event.path });
                case "RequestedRevealFolder":
                  return DiffViewMessage.RequestedRevealFolder({ path: event.path });
                case "ChangedPendingSave":
                  return DiffViewMessage.ChangedFilePendingSave({
                    id: surface.id,
                    pending: event.pending,
                  });
                case "SettledReveal":
                  return DiffViewMessage.SettledFileReveal({ id: surface.id, line: event.line });
              }
            },
          });
        case "terminal":
          return LazyTerminalDrawer(h, {
            key: surface.id,
            fallback: () => Spinner(h, { size: 14 }),
            props: {
              threadId,
              cwd: props.cwd || ".",
              theme: props.theme,
              placement: "panel",
              keybindings,
              environmentId: props.environmentId,
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "RequestedClose":
                  return DiffViewMessage.PressedCloseTab({ id: surface.id });
                case "RequestedOpenFile":
                  return DiffViewMessage.RequestedOpenFileFromPanel({
                    path: event.path,
                    line: event.line,
                  });
                case "RequestedOpenPreview":
                  return DiffViewMessage.ReceivedOpenPreviewTab({ tabId: event.tabId });
              }
            },
          });
        case "browser-new":
          return PreviewStart(h, {
            key: surface.id,
            props: {
              threadId,
              profileId: surface.path,
              ...previewContext,
            },
            onEmit: (event) =>
              DiffViewMessage.OpenedPreviewStart({
                surfaceId: surface.id,
                snapshot: event.snapshot,
              }),
          });
        case "preview": {
          const session = model.sessions[surface.path];
          // A hidden thread's browser streams nothing; it reconnects when shown.
          return session && props.onScreen !== false
            ? PreviewSurface(h, {
                key: surface.id,
                props: {
                  threadId,
                  snapshot: session,
                  keybindings,
                  ...previewContext,
                  findRequest: surface.id === model.activeId ? model.previewFind : null,
                  otherHeadlessTab: Object.values(model.sessions).some(
                    (other) =>
                      other.reveal !== false &&
                      !model.closingTabIds.includes(other.tabId) &&
                      (other.headless === true) !== (session.headless === true),
                  ),
                },
                onEmit: (event) =>
                  event._tag === "RequestedShowTab"
                    ? DiffViewMessage.RequestedShowPreviewTab({ tabId: event.tabId })
                    : event._tag === "RequestedFloat"
                      ? DiffViewMessage.RequestedFloatPreviewTab({ tabId: event.tabId })
                      : DiffViewMessage.HandledPreviewFind({ seq: event.seq }),
              })
            : Empty(h, {
                size: "compact",
                title: m(msg("Browser")),
                description: m(msg("Connecting...")),
              });
        }
        case "linked-thread":
          return LazyLinkedThreadView(h, {
            key: surface.id,
            props: {
              viaEnvironmentId: surface.viaEnvironmentId,
              linkedEnvironmentId: surface.environmentId,
              threadId: surface.path,
              label: surface.label,
              theme: props.theme,
              header: false,
              pane: { subagentsTab: offersSubagents(props) },
              visible:
                props.onScreen !== false && props.open !== false && surface.id === active?.id,
              active: surface.id === active?.id,
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "LoadedTitle":
                  return DiffViewMessage.LoadedLinkedThreadTitle({
                    id: surface.id,
                    title: event.title,
                  });
                case "Connected":
                  return DiffViewMessage.ConnectedLinkedThread({
                    id: surface.id,
                    stayed: event.stayed,
                  });
                case "RequestedBackToSubagents":
                  return DiffViewMessage.PressedBackToSubagents();
                case "RequestedOpenInMainView":
                  return DiffViewMessage.PressedOpenSideThreadInMain({ id: surface.id });
                case "RequestedClose":
                  return DiffViewMessage.PressedCloseTab({ id: surface.id });
              }
            },
            fallback: () =>
              h.div
                .class("flex flex-1 items-center justify-center")
                .children(Spinner(h, { size: 14 })),
          });
        case "thread":
          return SideChatPane(h, {
            key: surface.id,
            props: {
              threadId: surface.path,
              environmentId: props.environmentId,
              ...(props.homeEnvironmentId === undefined
                ? {}
                : { homeEnvironmentId: props.homeEnvironmentId }),
              cwd: props.cwd,
              theme: props.theme,
              subagentsTab: offersSubagents(props),
              poppedOut: props.poppedOutThreads?.includes(surface.path) === true,
              ...(props.overlaid === true ? { overlaid: true } : {}),
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "RequestedPoppedOutThread":
                  return DiffViewMessage.PressedPoppedOutThread({
                    threadId: surface.path,
                    action: event.action,
                  });
                case "ChangedTab":
                  return DiffViewMessage.ChangedSideChatTab({
                    id: surface.id,
                    title: event.title,
                    state: event.state,
                    used: event.used,
                    readOnly: event.readOnly,
                  });
                case "RequestedClose":
                  return DiffViewMessage.PressedCloseTab({ id: surface.id });
                case "RequestedBackToSubagents":
                  return DiffViewMessage.PressedBackToSubagents();
                case "RequestedOpenInMainView":
                  return DiffViewMessage.PressedOpenSideThreadInMain({ id: surface.id });
                case "Deleted":
                  return DiffViewMessage.DeletedSideChat({ id: surface.id });
                case "RequestedAddToChat":
                  return DiffViewMessage.RequestedAddSideChatToChat({
                    threadId: event.threadId,
                    title: event.title,
                  });
                case "RequestedOpenAttachment":
                  return DiffViewMessage.RequestedOpenAttachment({ attachment: event.attachment });
                case "RequestedPanelAsk":
                  return requestMessage(event.ask);
                case "RequestedFileLink":
                  return DiffViewMessage.PressedSideChatFileLink({
                    path: event.path,
                    line: event.line,
                  });
                case "CreatedFork":
                  return DiffViewMessage.CreatedSideChatFork({ threadId: event.threadId });
              }
            },
          });
        case "device":
          return deviceAvailable && props.onScreen !== false
            ? LazyDevicePanel(h, {
                key: surface.id,
                props: { threadId, theme: props.theme, target: surface.device ?? null },
                onEmit: (event) => {
                  switch (event._tag) {
                    case "ChangedDevice":
                      return DiffViewMessage.ChangedDeviceDetail({
                        id: surface.id,
                        detail: event.detail,
                      });
                    case "OpenedDevice":
                      return DiffViewMessage.OpenedDeviceTab({ target: event.target });
                    case "RequestedClose":
                      return DiffViewMessage.RequestedCloseDevicePanel({ id: surface.id });
                    case "StoppedDevices":
                      return DiffViewMessage.StoppedDevices({ ids: event.ids });
                  }
                },
                fallback: () =>
                  Empty(h, {
                    size: "compact",
                    title: m(msg("Device")),
                  }),
              })
            : Empty(h, {
                size: "compact",
                title: m(msg("Device")),
                ...(deviceAvailable
                  ? {}
                  : { description: m(msg("Devices are only available from a thread.")) }),
              });
        case "subagents":
          return LazySubagentsPanel(h, {
            key: `subagents:${threadId}`,
            props: {
              environmentId: props.environmentId,
              threadId,
              locale: h.reads.i18n.locale,
              openThreadIds: model.surfaces.flatMap((entry) =>
                entry.kind === "thread" ? [ThreadId.make(entry.path)] : [],
              ),
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "RequestedOpenThread":
                  return DiffViewMessage.PressedSubagentRow({
                    threadId: event.threadId,
                    intent: event.intent,
                  });
                case "RequestedOpenRemoteThread":
                  return DiffViewMessage.PressedRemoteSubagentRow({
                    thread: { environmentId: event.environmentId, threadId: event.threadId },
                  });
                case "RequestedOpenLinkedThread":
                  return DiffViewMessage.RequestedOpenLinkedThread({ target: event.target });
              }
            },
          });
        case "linked-items":
          return LinkedItemsPanel(h, {
            key: surface.id,
            props: {
              environmentId: props.environmentId,
              threadId,
              links: linkedPullRequests(model.relations),
              issues: model.relations?.issues ?? [],
              issuesInPanel: issuesSupported,
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "RequestedOpenPullRequest":
                  return DiffViewMessage.RequestedOpenPullRequest({
                    host: event.host,
                    repository: event.repository,
                    number: event.number,
                  });
                case "RequestedOpenIssue":
                  return DiffViewMessage.RequestedOpenIssue({ issue: event.issue });
                case "RequestedLinkPullRequest":
                  return DiffViewMessage.RequestedLinkPullRequest();
              }
            },
          });
        case "issue": {
          const issue = issueOf(surface);
          if (issue === null) {
            return Empty(h, { size: "compact", title: m(msg("Issues")) });
          }
          const { url, ...reference } = issue;
          return LazyIssueDetailPanel(h, {
            key: surface.id,
            props: {
              reference: { environmentId: props.environmentId, ...reference },
              ...(url === undefined ? {} : { url }),
              theme: props.theme,
              ...(model.copyRequest?.surfaceId === surface.id
                ? { copyRequest: model.copyRequest.seq }
                : {}),
            },
            onEmit: (event) =>
              event._tag === "RequestedOpenThread"
                ? DiffViewMessage.RequestedOpenThreadFromPullRequest({ thread: event.thread })
                : undefined,
            fallback: () =>
              h.div
                .class("flex flex-1 items-center justify-center")
                .children(Spinner(h, { size: 14 })),
          });
        }
        case "pull-request": {
          const pullRequest = pullRequestOf(surface, model.relations);
          const projectId = pullRequest?.projectId ?? model.relations?.projectId ?? null;
          if (pullRequest === null || projectId === null) {
            return Empty(h, {
              size: "compact",
              title: m(msg("Pull request")),
              description: m(msg("This thread's branch has no pull request yet.")),
            });
          }
          const reference = {
            environmentId: props.environmentId,
            projectId,
            host: pullRequest.host,
            repository: pullRequest.repository,
            number: pullRequest.number,
          };
          // Mounted with `h`: a component nested under an element of the keep-alive
          // helper `s` never renders.
          return h.div.class("flex min-h-0 min-w-0 flex-1 flex-col").children(
            linkedPullRequests(model.relations).length > 1 &&
              h.div.class("flex shrink-0 items-center px-2 pt-1").children(
                Button(h, {
                  variant: "ghost",
                  size: "xs",
                  onPress: DiffViewMessage.PressedBackToLinkedItems({ id: surface.id }),
                })
                  .attr("aria-label", m(msg("Back to this thread's pull requests")))
                  .children(
                    LucideIcon(h, ArrowLeft, { size: 14 }).attr("class", "size-3.5"),
                    m(msg("Linked items")),
                  ),
              ),
            LazyPullRequestDetailPanel(h, {
              key: `${surface.id}:${pullRequestPath(pullRequest)}`,
              props: {
                reference,
                theme: props.theme,
                ...(props.homeEnvironmentId === undefined
                  ? {}
                  : { homeEnvironmentId: props.homeEnvironmentId }),
                ...(threadId.length > 0 ? { shortcutScope: threadId } : {}),
                ...(props.onScreen === false ? { onScreen: false } : {}),
                ...(surface.kind === "pull-request" && surface.detailTab !== undefined
                  ? { initialTab: surface.detailTab }
                  : {}),
                ...(props.besideComposer === true ? { besideComposer: true } : {}),
                ...(model.copyRequest?.surfaceId === surface.id
                  ? { copyRequest: model.copyRequest.seq }
                  : {}),
                ...(model.pullRequestReveal?.surfaceId === surface.id
                  ? {
                      revealRequest: {
                        seq: model.pullRequestReveal.seq,
                        url: model.pullRequestReveal.url,
                      },
                    }
                  : {}),
              },
              onEmit: (event) => {
                switch (event._tag) {
                  case "RequestedLaunchThread":
                    return DiffViewMessage.RequestedLaunchThreadFromPullRequest(event);
                  case "RequestedAddToComposer":
                    return DiffViewMessage.RequestedAddToComposerFromPullRequest(event);
                  case "ChangedTab":
                    return DiffViewMessage.ChangedPullRequestTab({
                      id: surface.id,
                      tab: event.tab,
                    });
                  case "RequestedOpenThread":
                    return DiffViewMessage.RequestedOpenThreadFromPullRequest({
                      thread: event.thread,
                    });
                  case "RequestedCheckoutThread":
                    return DiffViewMessage.RequestedCheckoutThreadFromPullRequest({
                      project: event.project,
                      branch: event.branch,
                      worktreePath: event.worktreePath,
                      prompt: event.prompt,
                    });
                  case "RequestedSelectPullRequest":
                    return DiffViewMessage.RequestedOpenPullRequest({
                      host: pullRequest.host,
                      repository: pullRequest.repository,
                      number: event.number,
                      ...(pullRequest.projectId === undefined
                        ? {}
                        : { projectId: pullRequest.projectId }),
                    });
                  default:
                    return undefined;
                }
              },
              fallback: () =>
                h.div
                  .class("flex flex-1 items-center justify-center")
                  .children(Spinner(h, { size: 14 })),
            }),
          );
        }
      }
    };
    // Every open tab stays placed, hidden unless it is in front, so its state and nodes outlive
    // a switch, and a browser tab outlives the server browser dropping out for a moment.
    const content = model.surfaces.map((surface) => {
      const visible = surface.id === active?.id;
      return h.div
        .key(surface.id)
        .ref(SurfacePanel.at(surface.id))
        .attr("role", "tabpanel")
        .attr("aria-label", tabTitle(surface))
        .attr("hidden", visible ? undefined : "")
        .class("min-h-0 min-w-0 flex-1", visible ? "flex" : "")
        .children(body(surface));
    });

    // apps/web's RightPanelSheet: at 980px and narrower an unmaximized panel slides over the chat
    // from the right as a modal sheet, instead of squeezing the chat column: the page behind is
    // inert, focus stays in it, and Escape or a press outside closes it. Inline, the same
    // `dialog` stays open in the row as a plain element, so every open tab keeps its nodes.
    const open = props.open !== false;
    const shownWidth = shownPanelWidth(model.width);
    const modal = asSheet && props.detailsOpen !== true;
    const trapsWithDetails = asSheet && open && props.detailsOpen === true;
    const sheet = model.maximized
      ? ""
      : "max-w-[70vw] max-[980px]:fixed max-[980px]:inset-y-0 max-[980px]:right-0 max-[980px]:left-auto max-[980px]:z-50 max-[980px]:h-dvh max-[980px]:max-h-none max-[980px]:w-[min(42vw,28rem)]! max-[980px]:min-w-80 max-[980px]:max-w-[28rem] max-[980px]:shadow-lg/5 max-[760px]:w-[min(88vw,24rem)]! max-[760px]:min-w-0 backdrop:bg-transparent";
    const panel = h.dialog
      .key("panel")
      // Its width transition resizes the chat canvas (TrackChatCanvas).
      .attr("data-layout-panel", "")
      // apps/web PreviewPanelShell's workspace area: F6 stops here after the details card.
      .attrs(workspaceAreaAttrs("panel", 4))
      .attr("aria-label", m(msg("Workspace panel")))
      // Inline, the open `dialog` is the page's side panel, not a dialog.
      .attr("role", asSheet ? undefined : "complementary")
      .attr("closedby", modal ? "any" : undefined)
      .attr("data-maximized", model.maximized ? "" : undefined)
      .attr("data-sheet", asSheet && open ? "" : undefined)
      .attr("inert", open ? undefined : "")
      .attr("aria-hidden", open ? undefined : "true")
      .on("cancel", () => DiffViewMessage.PressedClose());
    const measured = panel.onMount(
      TrackPanelRoom({}).pipe(Mount.map((room) => DiffViewMessage.MeasuredRoom({ room }))),
    );
    const trapped = trapsWithDetails ? measured.onMount(TrapSheetFocus({})) : measured;
    // `contents`: the wrapper takes no box, so the panel stays a flex item of the thread row.
    return h.div
      .class("contents")
      .onMount(
        TrackFullscreen({}).pipe(
          Mount.map((fullscreen) => DiffViewMessage.ChangedFullscreen({ fullscreen })),
        ),
      )
      .children(
        (modal ? trapped.modal(open) : trapped.open(true))
          .class(
            "relative m-0 flex h-full max-h-none min-h-0 min-w-0 shrink-0 flex-col self-stretch overflow-visible border-0 border-l border-border bg-background p-0 text-foreground outline-none",
            sheet,
            // apps/web PreviewPanelShell: the width eases open and shut while panel animations are
            // on; a drag follows the pointer without it.
            "[[data-panel-animations=true]_&]:motion-safe:transition-[width] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out data-resizing:transition-none!",
            open
              ? "[[data-panel-animations=true]_&]:motion-safe:starting:w-0!"
              : "pointer-events-none overflow-hidden border-l-0 max-[980px]:hidden",
          )
          // Maximized, the panel takes the whole row and the chat column shrinks to nothing.
          .style({ width: !open ? "0px" : model.maximized ? "100%" : `${shownWidth}px` })
          .children(
            h.span.key("return-focus").attr("hidden", "").onMount(ReturnPanelFocus({ open })),
            h.span
              .key("terminal-focus")
              .attr("hidden", "")
              .onMount(KeepPanelTerminalFocus({ modal })),
            model.maximized
              ? null
              : ResizeHandle(h, {
                  edge: "left",
                  label: m(msg("Resize workspace panel")),
                  value: shownWidth,
                  min: MIN_WIDTH,
                  max: Math.min(MAX_WIDTH, panelBounds(model.width).maxWidth),
                  maxFraction: MAX_WIDTH_FRACTION,
                  onResize: (width) => DiffViewMessage.ResizedPanel({ width }),
                }),
            tabBar,
            model.panelError !== null
              ? h.div
                  .attr("role", "alert")
                  .class("bg-error-surface px-3 py-1.5 text-[11px] text-error")
                  .children(model.panelError)
              : null,
            model.linkDialogOpen && threadId.length > 0
              ? LinkPullRequestDialog(h, {
                  key: "link-pull-request",
                  props: {
                    thread: { environmentId: props.environmentId, threadId },
                    repositoryIdentity: null,
                  },
                  onEmit: () => DiffViewMessage.ClosedLinkDialog(),
                })
              : null,
            h.div.class("flex min-h-0 flex-1").children(
              content,
              shown.length === 0 &&
                SurfaceLauncher(h, {
                  label: m(msg("Open a surface")),
                  actions,
                  highlight: model.launcherHighlight,
                  onPick: (kind) => DiffViewMessage.PickedAddSurface({ kind }),
                  onHighlight: (index) => DiffViewMessage.HighlightedLauncherRow({ index }),
                  onMoveFocus: (kind) => DiffViewMessage.MovedLauncherFocus({ kind }),
                  onLeave: (index) => DiffViewMessage.LeftLauncherRow({ index }),
                  tips,
                  profileMenu:
                    model.browserProfiles.length > 1
                      ? {
                          profiles: model.browserProfiles,
                          open: model.profileMenuOpen,
                          label: m(msg("Open browser in a profile")),
                          onOpen: () => DiffViewMessage.OpenedProfileMenu(),
                          onClose: () => DiffViewMessage.DismissedProfileMenu(),
                          onPick: (profileId) =>
                            DiffViewMessage.PickedBrowserProfile({ profileId }),
                        }
                      : null,
                }).ref(SurfacePanel.at(LAUNCHER_ID)),
            ),
          ),
      );
  },
});

/** Where the chat draws its thread details popover. */
const DETAILS_POPOVER = '[data-thread-details-panel="popover"]';

/** A part of a focus trap: what it holds, and its controls Tab reaches, in order. */
export interface FocusRegion<T> {
  readonly contains: (node: T) => boolean;
  readonly tabbables: ReadonlyArray<T>;
}

/**
 * Where Tab (or Shift+Tab, `backward`) moves focus that must stay in `regions`: past one
 * region's last control to the next region's first, around from the last to the first, and
 * into the trap from outside it. Null lets the browser move it, within a region.
 */
export function trappedFocusTarget<T>(
  regions: ReadonlyArray<FocusRegion<T>>,
  focused: T | null,
  backward: boolean,
): T | null {
  const reachable = regions.map((region) => region.tabbables).filter((list) => list.length > 0);
  const first = reachable[0]?.[0];
  const last = reachable.at(-1)?.at(-1);
  if (first === undefined || last === undefined) return null;
  const at = focused === null ? -1 : reachable.findIndex((list) => list.includes(focused));
  const current = reachable[at];
  if (focused === null || current === undefined) {
    const inside = focused !== null && regions.some((region) => region.contains(focused));
    return inside ? null : backward ? last : first;
  }
  const index = current.indexOf(focused);
  const step = backward ? -1 : 1;
  if (index !== (backward ? 0 : current.length - 1)) return null;
  const next = reachable[(at + step + reachable.length) % reachable.length];
  return (backward ? next?.at(-1) : next?.[0]) ?? null;
}

/**
 * apps/web nests the details popover in the modal sheet, so focus stays in the two. Here the chat
 * draws the popover outside the sheet's `dialog`, which then can't be modal; this keeps Tab in
 * the sheet and the popover instead.
 */
/** Whether an element of the page is fullscreen, as it changes. */
export const TrackFullscreen = Mount.makeStream(
  "TrackFullscreen",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<boolean>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const owner = node.ownerDocument;
          const report = () => Queue.offerUnsafe(queue, owner.fullscreenElement !== null);
          owner.addEventListener("fullscreenchange", report);
          return () => owner.removeEventListener("fullscreenchange", report);
        }),
        (release) => Effect.sync(release),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

/**
 * apps/web PreviewPanelShell's focus return: closing the panel while it holds focus puts focus
 * back on the control it entered the panel from, when that is still in view. Otherwise focus
 * recovery finds the panel toggle, as apps/web falls back to.
 */
const PANEL_TERMINAL_INPUT = '[data-terminal-owner="right-panel"] textarea';

/**
 * apps/web ChatRightPanel: narrowing the window turns the inline panel into a modal sheet, and
 * `showModal()` focuses its first control, Close Terminal. Focus that it takes from the panel's
 * terminal goes back there.
 */
export const KeepPanelTerminalFocus = Mount.make(
  "KeepPanelTerminalFocus",
  { args: { modal: Schema.Boolean } },
  (marker: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      if (typeof document === "undefined" || !("closest" in marker)) return Component.noop;
      const node = marker.closest<HTMLElement>("[data-layout-panel]");
      if (node === null) return Component.noop;
      let modal = initial.modal;
      // showModal() moves focus before the render that made the panel modal reaches this mount.
      const onFocusIn = (event: FocusEvent) => {
        const from = event.relatedTarget;
        if (
          !modal &&
          node.matches(":modal") &&
          isHTMLElementOfAnyWindow(from) &&
          node.contains(from) &&
          from.matches(PANEL_TERMINAL_INPUT)
        ) {
          from.focus({ preventScroll: true });
        }
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => node.addEventListener("focusin", onFocusIn)),
        () => Effect.sync(() => node.removeEventListener("focusin", onFocusIn)),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          modal = next.modal;
        }),
      );
      return Component.noop;
    }),
);

export const ReturnPanelFocus = Mount.make(
  "ReturnPanelFocus",
  { args: { open: Schema.Boolean } },
  (marker: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      if (typeof document === "undefined" || !("closest" in marker)) return Component.noop;
      const node = marker.closest<HTMLElement>("[data-layout-panel]");
      if (node === null) return Component.noop;
      const owner = node.ownerDocument;
      let open = initial.open;
      let origin: HTMLElement | null = null;
      // Menus the panel opens are portalled outside it, so only a workspace area's control counts.
      const onFocusIn = (event: FocusEvent) => {
        const from = event.relatedTarget;
        if (
          isHTMLElementOfAnyWindow(from) &&
          !node.contains(from) &&
          from.closest("[data-workspace-area]") !== null
        )
          origin = from;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => node.addEventListener("focusin", onFocusIn)),
        () => Effect.sync(() => node.removeEventListener("focusin", onFocusIn)),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          const closed = open && !next.open;
          open = next.open;
          if (!closed) return;
          const from = origin;
          origin = null;
          const active = owner.activeElement;
          if (from === null || !(active === owner.body || node.contains(active))) return;
          if (from.isConnected && canReturnFocusTo(from)) from.focus({ preventScroll: true });
        }),
      );
      return Component.noop;
    }),
);

export const TrapSheetFocus = Mount.make("TrapSheetFocus", { args: {} }, (node: HTMLElement) =>
  Effect.gen(function* () {
    if (typeof document === "undefined" || !("ownerDocument" in node)) return Component.noop;
    const owner = node.ownerDocument;
    const regionOf = (root: HTMLElement): FocusRegion<Element> => ({
      contains: (element) => root.contains(element),
      tabbables: tabbablesIn(root),
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented || event.altKey || event.ctrlKey) return;
      if (event.metaKey) return;
      const popovers = Array.from(owner.querySelectorAll<HTMLElement>(DETAILS_POPOVER));
      const target = trappedFocusTarget(
        [node, ...popovers].map(regionOf),
        owner.activeElement,
        event.shiftKey,
      );
      if (!(target instanceof HTMLElement)) return;
      event.preventDefault();
      target.focus();
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => owner.addEventListener("keydown", onKeyDown, true)),
      () => Effect.sync(() => owner.removeEventListener("keydown", onKeyDown, true)),
    );
    return yield* Effect.never;
  }),
);

export const DiffView = DiffViewNoDeps.pipe(
  Component.provide(LiveServerConfig.layer),
  Component.provide(ThreadDiffContextQuery.layer),
  Component.provide(LiveVcsStatus.layer),
  Component.provide(ClosePreview.layer),
  Component.provide(DuplicatePreview.layer),
  Component.provide(RememberClosedViews.layer),
  Component.provide(ChangeRightPanel.layer),
  Component.provide(DeferClosedView.layer),
  Component.provide(ClearPanelRestores.layer),
  Component.provide(ClearAgentDevices.layer),
  Component.provide(CloseStoppedDevices.layer),
  Component.provide(StartSideChat.layer),
  Component.provide(FinishTabClose.layer),
  Component.provide(CopyReference.layer),
);
