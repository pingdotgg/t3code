import * as UiSchema from "effect/ui/UiSchema";
import {
  EnvironmentMachineKind,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";
import { EnvironmentId, GuestShareId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentIdentificationMode,
  SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import { IssueState } from "@t3tools/contracts/issue";
import { ProjectIconOverride } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import { StoredDraft } from "../../domain/composer/composerSchemas.ts";
import { HiddenNavigationEntries } from "../../domain/settings/CoreSettingsDomain.ts";
import { OlderSettledCut } from "../../model.ts";
import { HostPressureEntry } from "./hostPressure.ts";
import { MessageOrder } from "./messageOrder.ts";
import { SidebarProject, SidebarThread } from "./sidebarLogic.ts";
import { MessageFind } from "./messageFind.ts";

export const NavigateTarget = Schema.Literals([
  "new",
  "pull-requests",
  "issues",
  "workflows",
  "usage",
  "wrapped",
]);

export const SidebarProps = Schema.Struct({
  projects: Schema.Array(SidebarProject),
  threads: Schema.Array(SidebarThread),
  archivedThreads: Schema.optional(Schema.Array(SidebarThread)),
  environmentLabel: Schema.optional(Schema.String),
  /** Each machine's kind by environment id, whose glyph the recent threads list shows. */
  environmentMachines: Schema.optional(Schema.Record(Schema.String, EnvironmentMachineKind)),
  selectedThread: Schema.NullOr(ScopedThreadRef),
  /**
   * apps/web's environment filter: every machine it lists and the ones whose projects and threads
   * App left out of `projects` and `threads`.
   */
  environmentFilter: Schema.optional(
    Schema.Struct({
      environments: Schema.Array(
        Schema.Struct({ environmentId: EnvironmentId, label: Schema.String }),
      ),
      excluded: Schema.Array(EnvironmentId),
    }),
  ),
  /** The primary environment, whose server searches thread messages; `null` until it is known. */
  primaryEnvironmentId: Schema.NullOr(EnvironmentId),
  /**
   * The machine whose info and message search the sidebar uses: the primary, or with none (the
   * hosted app) the first connected one.
   */
  homeEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  activeRouteTag: Schema.String,
  /** The unsent draft the route shows (`draft:<draftId>`), drawn as the active row. */
  activeDraftKey: Schema.optional(Schema.NullOr(Schema.String)),
  connectionStatus: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  /** Moves running threads into a collapsible Working shelf. */
  workingShelf: Schema.optional(Schema.Boolean),
  /** Groups active threads under collapsible project folders. */
  projectFolders: Schema.optional(Schema.Boolean),
  /** Asks before deleting threads; on unless set to false. */
  confirmThreadDelete: Schema.optional(Schema.Boolean),
  /** Asks before archiving threads; follows client settings when absent. */
  confirmThreadArchive: Schema.optional(Schema.Boolean),
  /** Asks before unpinning threads; follows client settings when absent. */
  confirmThreadUnpin: Schema.optional(Schema.Boolean),
  /**
   * Labs pop-out windows, on and available: thread menus offer them, and `poppedOut` names the
   * threads (`threadKey`) that are in their own window.
   */
  threadPopouts: Schema.optional(Schema.Struct({ poppedOut: Schema.Array(Schema.String) })),
  /** Turns off the sidebar's own thread shortcuts, such as while a dialog owns the keyboard. */
  shortcutsDisabled: Schema.optional(Schema.Boolean),
  /** The sidebar is collapsed: its undo notice is out of sight, so fields keep their own Mod+Z. */
  collapsed: Schema.optional(Schema.Boolean),
  /**
   * The primary shell's older settled threads (`omitOlderSettled`): the cut and how many there
   * are. Message search reaches below it.
   */
  olderSettled: Schema.optional(Schema.NullOr(OlderSettledCut)),
  /**
   * Every environment's cut, as apps/web's Settled shelf pages each environment in with
   * `getOlderSettledThreads` as the shelf grows.
   */
  /**
   * apps/web's hasWrappedYear over every enabled machine's threads, not only the listed ones:
   * whether Wrapped has a year to tell.
   */
  hasWrappedYear: Schema.optional(Schema.Boolean),
  olderSettledCuts: Schema.optional(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, cut: OlderSettledCut })),
  ),
  /**
   * apps/web's send-and-next: App asks for the row after `from` in this list's order, answered
   * once per `seq` with `AdvancedFromThread`. Snoozing asks with `wrap`, as apps/web's park.
   */
  /** App's ask to open the group dialog for `threads`, such as the palette's "New group…". */
  groupRequest: Schema.optional(
    Schema.NullOr(Schema.Struct({ seq: Schema.Number, threads: Schema.Array(ScopedThreadRef) })),
  ),
  /** App's ask to open `thread`'s menu at x/y, such as the thread header's parent link. */
  threadMenuRequest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        seq: Schema.Number,
        thread: ScopedThreadRef,
        x: Schema.Number,
        y: Schema.Number,
        /** Asked in this popped-out thread's window, which then draws the menu at x/y in it. */
        popout: Schema.optional(ScopedThreadRef),
      }),
    ),
  ),
  advanceRequest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        seq: Schema.Number,
        from: ScopedThreadRef,
        wrap: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
});
export type SidebarProps = typeof SidebarProps.Type;

export const UndoStep = Schema.Struct({
  action: Schema.Literals(["unsettle", "unsnooze", "pin", "reorderActive", "snooze", "unarchive"]),
  orderKey: Schema.optional(Schema.String),
  snoozedUntil: Schema.optional(Schema.String),
  restoreUnsettledAt: Schema.optional(Schema.NullOr(Schema.String)),
  reopen: Schema.optional(Schema.Boolean),
});
export type UndoStep = typeof UndoStep.Type;

const MenuAnchor = {
  x: Schema.Number,
  y: Schema.Number,
  submenu: Schema.NullOr(Schema.String),
};

/** A `bulk` menu acts on the selection; `thread` is the row it was opened on. */
export const SidebarMenu = Schema.Union([
  Schema.Struct({
    target: Schema.Literals(["thread", "bulk"]),
    thread: ScopedThreadRef,
    ...MenuAnchor,
    /** Drawn in this popped-out thread's window, where it was asked, as apps/web's menus. */
    popout: Schema.optional(ScopedThreadRef),
    /** The thread header's parent link asked for it, where no title editor is drawn. */
    origin: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ target: Schema.Literal("project"), project: ScopedProjectRef, ...MenuAnchor }),
  /** An unsent draft's menu, by its `UnsentDraft` key. */
  Schema.Struct({ target: Schema.Literal("draft"), draft: Schema.String, ...MenuAnchor }),
  /** A thread group heading's menu, for the group's rows in `section`. */
  Schema.Struct({
    target: Schema.Literal("group"),
    groupId: Schema.String,
    section: Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]),
    ...MenuAnchor,
  }),
]);
export type SidebarMenu = typeof SidebarMenu.Type;

/** The client settings the sidebar follows, read from SettingsCoreApi.clientSettings. */
export const SidebarSettings = Schema.Struct({
  workingShelf: Schema.Boolean,
  projectFolders: Schema.Boolean,
  confirmThreadDelete: Schema.Boolean,
  confirmThreadArchive: Schema.Boolean,
  confirmThreadUnpin: Schema.Boolean,
  identificationMode: EnvironmentIdentificationMode,
  /** The `sidebarRowLayout` client setting, as stored: what thread cards show, and where. */
  rowLayout: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  projectSortOrder: SidebarProjectSortOrder,
  /** The `fontSizeInterface` client setting: rem-sized rows need a wider minimum at larger sizes. */
  interfaceFontSize: Schema.Number,
});
export type SidebarSettings = typeof SidebarSettings.Type;

export const SidebarEnvironment = Schema.Struct({
  scratchWorkspaceRoot: Schema.NullOr(Schema.String),
  canTurnIntoProject: Schema.Boolean,
  guestSharing: Schema.Boolean,
  autoSettleOptOut: Schema.Boolean,
  serverVersion: Schema.NullOr(Schema.String),
  providers: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      driver: Schema.String,
      /** The provider's models by slug, for their display names. */
      models: Schema.Array(Schema.Struct({ slug: Schema.String, name: Schema.String })),
    }),
  ),
});
export type SidebarEnvironment = typeof SidebarEnvironment.Type;

/** An unsent composer draft by its storage key: a `threadKey`, or `new:<projectKey>` for a thread not started yet. */
export const UnsentDraft = Schema.Struct({
  /** The composer draft's storage key: a `threadKey`, `new:<projectKey>` or `draft:<draftId>`. */
  key: Schema.String,
  preview: Schema.String,
  attachments: Schema.Number,
  /** A draft session's project (`projectKey`), when it has picked one. */
  projectKey: Schema.optional(Schema.String),
  /** The branch a draft session picked. */
  branch: Schema.optional(Schema.String),
  /** It holds pasted keys waiting to be secured, which keep it listed with no text. */
  pendingKeys: Schema.optional(Schema.Boolean),
});
export type UnsentDraft = typeof UnsentDraft.Type;

/** A discarded draft as apps/web's discard keeps it for undo: its content and its draft session. */
export const DiscardedDraft = Schema.Struct({
  row: UnsentDraft,
  draft: Schema.NullOr(StoredDraft),
  /** The draft session's stored JSON, as NewThreadView wrote it. */
  session: Schema.NullOr(Schema.String),
});
export type DiscardedDraft = typeof DiscardedDraft.Type;

/** A thread whose messages matched the search, with the matching text. */
export const ThreadMessageMatch = Schema.Struct({
  thread: ScopedThreadRef,
  snippet: Schema.String,
  /** Who wrote the matching message, shown as "You:" or "Agent:". */
  source: Schema.optional(Schema.Literals(["user", "assistant"])),
  /** The message the snippet is from, where find opens; older servers omit it. */
  messageId: Schema.optional(Schema.String),
  /** How well, how often and when the thread's messages match, which rank it; older servers omit them. */
  quality: Schema.optional(Schema.Number),
  hits: Schema.optional(Schema.Number),
  messageCreatedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ThreadMessageMatch = typeof ThreadMessageMatch.Type;

/** The threads that link a palette query, e.g. an issue URL; they replace its thread results. */
export const PaletteLinkedThreads = Schema.Array(
  Schema.Struct({ thread: ScopedThreadRef, title: Schema.String, archived: Schema.Boolean }),
);

/** The sidebar's delete, archive or unpin question. */
export const SidebarConfirm = Schema.Struct({
  kind: Schema.Literals(["delete-threads", "archive-thread", "unpin-threads"]),
  threads: Schema.Array(ScopedThreadRef),
  title: Schema.String,
  /** Asked from a menu in this popped-out thread's window, which draws the dialog. */
  popout: Schema.optional(ScopedThreadRef),
});

/**
 * apps/web's ThreadGroupDialog: adding threads to a group (`add`), or renaming or ungrouping a
 * group's members. `name` is the field as typed.
 */
export const SidebarGroupDialog = Schema.Struct({
  kind: Schema.Literals(["add", "rename", "dissolve"]),
  threads: Schema.Array(ScopedThreadRef),
  group: Schema.NullOr(ThreadGroup),
  name: Schema.String,
  /** Edit group's icon, which a rename keeps; none without one. */
  icon: Schema.optional(ProjectIconOverride),
  /** Edit group's icon draft makes no valid icon yet, which holds back Save. */
  iconInvalid: Schema.optional(Schema.Boolean),
  /** Changes are saving; the dialog closes once every thread moved. */
  saving: Schema.optional(Schema.Boolean),
  /** Asked from a menu in this popped-out thread's window, which draws the dialog. */
  popout: Schema.optional(ScopedThreadRef),
});

/** apps/web's guest share dialog for one thread. */
export const SidebarGuestShare = Schema.Struct({
  thread: ScopedThreadRef,
  /** The link this dialog made, which Stop sharing ends. */
  shareId: Schema.NullOr(GuestShareId),
  url: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  /** False until the owner presses Create link: opening the dialog makes nothing. */
  creating: Schema.Boolean,
  /** Asked from a menu in this popped-out thread's window, which draws the dialog. */
  popout: Schema.optional(ScopedThreadRef),
});

export const SidebarModel = Schema.Struct({
  /** What the shown thread's chat publishes of apps/web's threadShortcutContext. */
  shortcutContext: Schema.Record(Schema.String, Schema.Boolean),
  search: Schema.String,
  /** The search result Enter opens, by `threadKey`; it follows its thread as rows arrive. */
  searchHighlight: Schema.NullOr(Schema.String),
  /** The arrow keys moved the highlight, which then shows a focus ring (not for the pointer). */
  searchKeyboardHighlight: Schema.Boolean,
  /** The order message results show in, held once the arrow keys move or every machine answered. */
  messageOrder: Schema.NullOr(MessageOrder),
  /**
   * Rows near the list's visible part, by `threadKey`: apps/web's row lease, which only they hold
   * for live reads such as their pull request's status.
   */
  leasedRows: Schema.Array(Schema.String),
  /** The search result a file drag is over, by `threadKey`. */
  searchFileDrop: Schema.NullOr(Schema.String),
  /**
   * The recent searches list in place of the threads, which they cover, so only a click or
   * ArrowDown opens them, as apps/web: focus alone, as when tabbing by or clearing the field, doesn't.
   */
  recentSearchesOpen: Schema.Boolean,
  /** The recent search Enter fills the field with, by its query. */
  recentHighlight: Schema.NullOr(Schema.String),
  /** The links this device hides from the footer, from its device preferences. */
  hiddenNavigationEntries: HiddenNavigationEntries,
  settledVisibleCount: Schema.Number,
  projectFilterOpen: Schema.Boolean,
  projectQuery: Schema.String,
  /** The project filter row the arrow keys moved to, by `projectKey`. */
  projectActive: Schema.NullOr(Schema.String),
  projectScope: Schema.Array(ScopedProjectRef),
  /** The project filter's environment list is open, as apps/web opens it while one is hidden. */
  environmentFilterExpanded: Schema.Boolean,
  addProjectPath: Schema.NullOr(Schema.String),
  /** The filter as apps/web's UI state keeps it, by group key; `projectScope` is its rows. */
  projectScopeKeys: Schema.Array(Schema.String),
  /** apps/web's projectExpandedById: each folder's open state, by its apps/web keys. */
  projectExpandedById: Schema.Record(Schema.String, Schema.Boolean),
  /** apps/web's manual project order, by its physical project keys. */
  projectOrder: Schema.Array(Schema.String),
  /** Open folders listing every row, past the first six ("Show more"). */
  foldersShowingAll: Schema.Array(ScopedProjectRef),
  menu: Schema.NullOr(SidebarMenu),
  /**
   * The open thread whose row was just clicked: focus went back to the thread, so the next key
   * being F2 still renames it, as apps/web.
   */
  reentryRename: Schema.NullOr(ScopedThreadRef),
  renaming: Schema.NullOr(
    Schema.Struct({
      target: Schema.Literal("thread"),
      thread: ScopedThreadRef,
      title: Schema.String,
      /** The section the rename began in, which holds the row until it ends (apps/web). */
      section: Schema.optional(
        Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]),
      ),
    }),
  ),
  selection: Schema.Array(ScopedThreadRef),
  selectionAnchor: Schema.NullOr(ScopedThreadRef),
  confirm: Schema.NullOr(SidebarConfirm),
  /** The threads the shared custom snooze dialog is open for. */
  customSnooze: Schema.NullOr(
    Schema.Struct({
      threads: Schema.Array(ScopedThreadRef),
      /** Asked from a menu in this popped-out thread's window, which draws the dialog. */
      popout: Schema.optional(ScopedThreadRef),
      /** A group heading's snooze: it skips members that left the group or were snoozed meanwhile. */
      groupId: Schema.optional(Schema.String),
    }),
  ),
  groupDialog: Schema.optional(Schema.NullOr(SidebarGroupDialog)),
  undo: Schema.NullOr(
    Schema.Struct({
      token: Schema.Number,
      action: Schema.Literals(["Settled", "Snoozed", "Unpinned", "Archived", "Discarded"]),
      /**
       * apps/web's claimed undo shortcut: until another key or a text edit, Mod+Z undoes this
       * notice even from a text field.
       */
      claimsShortcut: Schema.Boolean,
      count: Schema.Number,
      entries: Schema.Array(
        Schema.Struct({ thread: ScopedThreadRef, steps: Schema.Array(UndoStep) }),
      ),
      /** A "Discarded" notice's drafts. */
      drafts: Schema.optional(Schema.Array(DiscardedDraft)),
    }),
  ),
  dragging: Schema.NullOr(Schema.Struct({ thread: ScopedThreadRef, section: Schema.String })),
  /** A group heading being dragged, by group id, with its section. */
  draggingGroup: Schema.NullOr(Schema.Struct({ groupId: Schema.String, section: Schema.String })),
  /** Where the dragged row would land: the edge of a thread row (`threadKey`) or heading. */
  dropSlot: Schema.NullOr(
    Schema.Struct({ row: Schema.String, edge: Schema.Literals(["top", "bottom"]) }),
  ),
  jumpHints: Schema.Boolean,
  /** apps/web's recentThreadVisitsStore: this window's thread visits, most recent first. */
  recentVisits: Schema.Array(Schema.String),
  /** apps/web's Ctrl+Tab switcher while Ctrl is held, with the time it opened at. */
  recentSwitcher: Schema.NullOr(
    Schema.Struct({
      order: Schema.Array(Schema.String),
      highlight: Schema.Number,
      shown: Schema.Boolean,
      covered: Schema.Boolean,
      now: Schema.String,
    }),
  ),
  /** The last page outside the utility pages (projects, PRs, issues, workflows), for Back. */
  mainAppUrl: Schema.NullOr(Schema.String),
  /** The width while the edge is dragged; the saved width applies otherwise. */
  resizingWidth: Schema.NullOr(Schema.Number),
  /** The key (`code`) whose press undid a notice, whose repeats must not reach a field's undo. */
  undoHeldKey: Schema.NullOr(Schema.String),
  /** The edge is dragged past the collapse threshold: the sidebar shows as it would collapsed. */
  collapsePreview: Schema.Boolean,
  /**
   * The thread row with keyboard focus, where it sat and the shelf its thread was on, so focus
   * follows the row when it moves shelves.
   */
  focusedRow: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      parent: Schema.NullOr(Schema.String),
      index: Schema.Number,
      shelf: Schema.String,
    }),
  ),
  /** The header's wordmark and buttons at their natural width, which the sidebar never clips. */
  titleWidth: Schema.Number,
  error: Schema.NullOr(Schema.String),
  settings: SidebarSettings,
  environment: SidebarEnvironment,
  /** Environments whose guest links are on; "Share with guest" follows the thread's own. */
  guestSharingEnvironments: Schema.Array(Schema.String),
  /** Environments whose session lacks the operate scope; their threads' actions are disabled. */
  readOnlyEnvironments: Schema.Array(Schema.String),
  /** Environments that are down, by id; their running threads say so. */
  environmentConnections: Schema.Record(
    Schema.String,
    Schema.Literals(["connecting", "reconnecting", "offline"]),
  ),
  /** Every saved machine's name by environment id, which search matches when there are several. */
  environmentLabels: Schema.Record(Schema.String, Schema.String),
  /** Environments that move thread workspaces for this session ("Move to project…"). */
  workspaceMoveEnvironments: Schema.Array(Schema.String),
  /** Connected environments that report host pressure; the footer warning and thread rows read it. */
  hostPressures: Schema.Array(HostPressureEntry),
  /** Each thread's terminals with a running subprocess, by `threadKey`. */
  runningTerminals: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** Linked issues' live states, by `issueLinkKey`, for the rows' issue badges. */
  issueStates: Schema.Record(Schema.String, IssueState),
  drafts: Schema.Array(UnsentDraft),
  /** The row whose hover card shows. */
  previewThread: Schema.NullOr(ScopedThreadRef),
  /** A row's link badge is hovered; its own tooltip shows instead of the row's hover card. */
  badgeHovered: Schema.Boolean,
  /** The row the mouse last rested on, whose thread is prefetched. */
  intentThread: Schema.NullOr(ScopedThreadRef),
  /** The row whose snooze preset menu is open. */
  snoozeMenuThread: Schema.NullOr(ScopedThreadRef),
  /** Threads with files on their way into the composer draft. */
  attaching: Schema.Array(ScopedThreadRef),
  /**
   * Files dropped on another thread's row, waiting for the drop's own navigation to commit, as
   * apps/web's history-state wait: an unsaved-changes prompt may stop it, then let it through.
   */
  heldFileDrop: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      /** The thread, or the unsent draft's composer key (`draft:<draftId>`). */
      target: Schema.Union([ScopedThreadRef, Schema.String]),
      files: Schema.Array(Schema.instanceOf(File)),
    }),
  ),
  /** The unsent draft row a file drag is over, by its composer key. */
  draftFileDrop: Schema.optional(Schema.NullOr(Schema.String)),
  /** Numbers each drop's navigation, so only that navigation hands its files over. */
  fileDrops: Schema.optional(Schema.Number),
  /** A file drag is over the thread list, which adds dropped folders as projects. */
  folderDropActive: Schema.optional(Schema.Boolean),
  /** The project folder (`projectKey`) a dragged thread would move to if dropped now. */
  threadMoveOver: Schema.optional(Schema.NullOr(Schema.String)),
  /** The project folder (`projectKey`) being dragged to a new place in the manual order. */
  projectDrag: Schema.optional(Schema.NullOr(Schema.String)),
  guestShare: Schema.NullOr(SidebarGuestShare),
  /** Project icon files the server found, by `projectKey`; null when a project has none. */
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  olderSettled: Schema.Struct({
    threads: Schema.Array(SidebarThread),
    /** Each environment's pages below its cut, by environment id. */
    environments: Schema.Record(
      Schema.String,
      Schema.Struct({
        remaining: Schema.NullOr(Schema.Number),
        loading: Schema.Boolean,
        failed: Schema.Boolean,
      }),
    ),
    /** Bumped when the project filter starts the tail over: a page read for the old one drops. */
    generation: Schema.Number,
  }),
});
export type SidebarModel = typeof SidebarModel.Type;

export const SidebarMessage = UiSchema.TaggedEnum({
  ChangedShortcutContext: { values: Schema.Record(Schema.String, Schema.Boolean) },
  /** A plain click on a row's pull request badge. */
  PressedPullRequestBadge: { thread: ScopedThreadRef, url: Schema.String },
  UpdatedSearch: { value: Schema.String },
  PressedClearSearch: {},
  /** `held`: a repeat or a modified Escape, which the field swallows without acting. */
  PressedSearchKey: { key: Schema.String, held: Schema.Boolean },
  /** A machine answered the message search. */
  AnsweredMessageSearch: {},
  /** The pointer moved over a search result, which takes the highlight. */
  HighlightedSearchResult: { thread: ScopedThreadRef },
  ChangedRowLeases: { rows: Schema.Array(Schema.String) },
  EnteredSearchResultFileDrop: { thread: ScopedThreadRef },
  LeftSearchResultFileDrop: { thread: ScopedThreadRef },
  /** The settle window passed, or the pointer touched the results, while a machine was still answering `query`. */
  SettledMessageOrder: { query: Schema.String },
  ClickedSearch: {},
  BlurredSearch: {},
  PickedRecentSearch: { query: Schema.String },
  HighlightedRecentSearch: { query: Schema.String },
  PressedClearSearchHistory: {},
  ToggledSnoozed: {},
  UpdatedGroupName: { value: Schema.String },
  /** Edit group's inline picker: its icon, or null while the draft is not a valid one. */
  ChangedGroupIcon: { icon: Schema.NullOr(ProjectIconOverride) },
  PressedRemoveGroupIcon: {},
  ReceivedGroupRequest: { threads: Schema.Array(ScopedThreadRef) },
  ReceivedThreadMenuRequest: {
    thread: ScopedThreadRef,
    x: Schema.Number,
    y: Schema.Number,
    popout: Schema.optional(ScopedThreadRef),
  },
  /** The time on Effect's clock, which the sidebar's readers decide from. */
  /** A group heading's ⋯ button or right click; the ⋯ button gives its own corner. */
  OpenedGroupMenu: {
    groupId: Schema.String,
    section: Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]),
    x: Schema.Number,
    y: Schema.Number,
  },
  /** The group dialog's submit; `group` joins that listed group instead of the typed name. */
  SubmittedGroupDialog: { group: Schema.optional(ThreadGroup) },
  ClosedGroupDialog: {},
  /** The group dialog's changes finished; `failed` are the threads that did not move. */
  SavedGroupDialog: {
    failed: Schema.Array(ScopedThreadRef),
    message: Schema.NullOr(Schema.String),
  },
  /** A thread group's heading chevron, in the section it lists in. */
  ToggledThreadGroup: {
    section: Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]),
    groupId: Schema.String,
  },
  ToggledSettled: {},
  ToggledWorking: {},
  PressedShowMoreSettled: {},
  ToggledProjectFilter: {},
  ToggledEnvironmentFilterList: {},
  ChangedEnvironmentFilter: { excluded: Schema.Array(EnvironmentId) },
  UpdatedProjectQuery: { value: Schema.String },
  SelectedProjectFilter: { project: Schema.NullOr(ScopedProjectRef) },
  /** The chip naming the project filter; a keyboard press keeps focus in the header. */
  PressedClearProjectScope: { keyboard: Schema.Boolean },
  ToggledProjectInFilter: { project: ScopedProjectRef },
  ClosedProjectFilter: {},
  /** A project-menu action (pin, unpin, project-settings) from a project filter row. */
  PressedProjectRowAction: {
    project: ScopedProjectRef,
    menuItemId: Schema.String,
    /** A held key's auto-repeat, which must not undo the pin it made, as apps/web. */
    held: Schema.optional(Schema.Boolean),
  },
  PressedProjectQueryKey: { key: Schema.String, shift: Schema.Boolean },
  PressedAddProject: {},
  UpdatedAddProjectPath: { value: Schema.String },
  SubmittedAddProject: {},
  CancelledAddProject: {},
  ToggledProjectFolder: { project: ScopedProjectRef },
  PressedFolderShowMore: { project: ScopedProjectRef },
  ClickedThread: {
    thread: ScopedThreadRef,
    meta: Schema.Boolean,
    ctrl: Schema.Boolean,
    shift: Schema.Boolean,
  },
  PressedThreadKey: { thread: ScopedThreadRef, key: Schema.String, shift: Schema.Boolean },
  /** An arrow, Home or End key on a focused row, by its `data-sidebar-row`. */
  PressedTreeKey: { row: Schema.String, key: Schema.String },
  FocusedThreadRow: { row: Schema.String },
  LeftThreadRow: { row: Schema.String },
  MovedFocusedThread: { shelf: Schema.String },
  DoubleClickedThread: { thread: ScopedThreadRef },
  /** Move on a host-pressure agent row: the "Continue on another machine" dialog. */
  PressedHostPressureMove: { thread: ScopedThreadRef },
  /** F2 after a click on the open thread's row, which gave focus back to the thread. */
  PressedReentryRename: {},
  DisarmedReentryRename: {},
  RestedOnThread: { thread: ScopedThreadRef },
  RightClickedThread: { thread: ScopedThreadRef, x: Schema.Number, y: Schema.Number },
  RightClickedProject: { project: ScopedProjectRef, x: Schema.Number, y: Schema.Number },
  RightClickedDraft: { key: Schema.String, x: Schema.Number, y: Schema.Number },
  /** The context-menu key (or Shift+F10) on a focused draft row. */
  PressedDraftMenuKey: { key: Schema.String },
  PressedMenuItem: { menuItemId: Schema.String },
  DismissedMenu: {},
  /** The desktop title bar's back and forward buttons. */
  PressedHistory: { direction: Schema.Literals(["back", "forward"]) },
  OpenedSubmenu: { menuItemId: Schema.String },
  PickedSubmenuItem: { menuItemId: Schema.String, menu: SidebarMenu },
  ClosedSubmenu: {},
  UpdatedRenameTitle: { value: Schema.String },
  PressedRenameKey: { key: Schema.String },
  BlurredRenameInput: {},
  PressedNewThread: { project: ScopedProjectRef },
  PressedTogglePinThread: { thread: ScopedThreadRef, pinned: Schema.Boolean },
  PressedSettleThread: { thread: ScopedThreadRef },
  PressedUnsettleThread: { thread: ScopedThreadRef },
  PressedArchiveThread: { thread: ScopedThreadRef },
  PressedUnarchiveThread: { thread: ScopedThreadRef },
  PressedSnoozeThread: { thread: ScopedThreadRef },
  PressedUnsnoozeThread: { thread: ScopedThreadRef },
  PressedDismissWoke: { thread: ScopedThreadRef },
  PressedDeleteThread: { thread: ScopedThreadRef },
  PressedUndo: {},
  /** Mod+Z undid the notice from the keyboard, before a focused field could take it. */
  PressedUndoKey: { code: Schema.String },
  /** The key that undid the notice repeated while held; it is swallowed, not undone again. */
  RepeatedUndoKey: {},
  /** Another key or a text edit: Mod+Z belongs to text fields again. */
  ReleasedUndoShortcut: {},
  ExpiredUndo: { token: Schema.Number },
  ConfirmedDialog: {},
  CancelledDialog: {},
  PickedCustomSnooze: { snoozedUntil: Schema.String },
  /** The custom snooze dialog's "Edit snooze options". */
  PressedSnoozeOptions: {},
  PressedShortcut: { command: Schema.String },
  ReceivedAdvanceRequest: {
    seq: Schema.Number,
    from: ScopedThreadRef,
    wrap: Schema.optional(Schema.Boolean),
  },
  PressedEscape: {},
  HeldJumpModifier: {},
  ReleasedJumpModifier: {},
  VisitedThread: { key: Schema.String },
  PressedRecentThreads: { backwards: Schema.Boolean, ctrl: Schema.Boolean },
  PressedRecentSwitcherKey: {
    key: Schema.String,
    ctrl: Schema.Boolean,
    shift: Schema.Boolean,
    command: Schema.NullOr(Schema.String),
  },
  ReleasedRecentSwitcherControl: {},
  ElapsedRecentSwitcherDelay: {},
  CancelledRecentSwitcher: {},
  ChoseRecentThread: { index: Schema.Number },
  StartedThreadDrag: { thread: ScopedThreadRef, section: Schema.String },
  EndedThreadDrag: {},
  StartedGroupDrag: { groupId: Schema.String, section: Schema.String },
  EndedGroupDrag: {},
  DraggedOverThread: { thread: ScopedThreadRef, y: Schema.Number, height: Schema.Number },
  DraggedOverGroupHeading: {
    groupId: Schema.String,
    section: Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]),
  },
  /** A drag left a row; `row` is the `threadKey` or heading id it left. */
  LeftDropRow: { row: Schema.String },
  DraggedOverProjectFolder: { project: ScopedProjectRef },
  LeftProjectFolder: { project: ScopedProjectRef },
  DroppedOnProjectFolder: { project: ScopedProjectRef, dragged: ScopedThreadRef },
  StartedProjectDrag: { project: ScopedProjectRef },
  EndedProjectDrag: {},
  DroppedProjectOnFolder: { project: ScopedProjectRef },
  DroppedOnThread: {
    thread: ScopedThreadRef,
    dragged: ScopedThreadRef,
    y: Schema.Number,
    height: Schema.Number,
  },
  DroppedOnSection: { section: Schema.String, dragged: ScopedThreadRef },
  DroppedOnGroupHeading: {
    groupId: Schema.String,
    section: Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]),
    dragged: ScopedThreadRef,
  },
  /** A group heading dragged onto a row (`onThread`) or another heading (`onGroup`). */
  DroppedGroup: {
    groupId: Schema.String,
    section: Schema.Literals(["pinned", "active", "working", "snoozed", "settled"]),
    onThread: Schema.optional(ScopedThreadRef),
    onGroup: Schema.optional(Schema.String),
  },
  ResizedSidebar: { width: Schema.Number },
  ReleasedSidebarResize: { width: Schema.Number },
  /** The edge was let go far past the minimum width, which closes the sidebar as in apps/web. */
  DraggedSidebarPastCollapse: {},
  ReleasedSidebarCollapse: {},
  /** The drag past the collapse point was interrupted, as by the window losing focus. */
  CancelledSidebarCollapse: {},
  DoubleClickedResizeRail: {},
  MeasuredSidebarTitle: { width: Schema.Number },
  PressedResizeKey: { key: Schema.String },
  FailedSidebarOperation: { message: Schema.String },
  DismissedError: {},
  PressedToggleTheme: {},
  PressedToggleSidebar: {},
  PressedOpenCommandPalette: {},
  PressedOpenSettings: {},
  PressedHome: {},
  PressedNavigate: { target: NavigateTarget },
  PressedBack: {},
  VisitedMainAppPage: { url: Schema.String },
  ChangedClientSettings: { settings: SidebarSettings },
  /** The rows the filter's keys name changed, as projects loaded. */
  ResolvedProjectScope: {},
  ChangedHiddenNavigationEntries: { entries: HiddenNavigationEntries },
  ChangedEnvironment: { environment: SidebarEnvironment },
  ChangedGuestSharingEnvironments: { environmentIds: Schema.Array(Schema.String) },
  ChangedReadOnlyEnvironments: { environmentIds: Schema.Array(Schema.String) },
  ChangedEnvironmentLabels: { labels: Schema.Record(Schema.String, Schema.String) },
  ChangedEnvironmentConnections: {
    connections: Schema.Record(
      Schema.String,
      Schema.Literals(["connecting", "reconnecting", "offline"]),
    ),
  },
  ChangedWorkspaceMoveEnvironments: { environmentIds: Schema.Array(Schema.String) },
  ChangedHostPressures: { entries: Schema.Array(HostPressureEntry) },
  FoundUnsentDrafts: { drafts: Schema.Array(UnsentDraft) },
  /** A thread was opened (or listed once open) while no search replaces the list. */
  ChangedSelectedThread: { thread: ScopedThreadRef },
  PressedDiscardDraft: { key: Schema.String },
  /** The draft is cleared and kept for undo. */
  DiscardedDraft: { discarded: DiscardedDraft },
  /** Undo put these drafts back; the others had new content. */
  /** `refused` drafts were written to since their discard, so Undo keeps offering them. */
  RestoredDrafts: { rows: Schema.Array(UnsentDraft), refused: Schema.Array(DiscardedDraft) },
  PressedOpenDraft: { key: Schema.String },
  /** A row's issue badge, or its badge for a stack or several pull requests: the linked items. */
  PressedLinkedItemsBadge: { thread: ScopedThreadRef },
  HoveredLinkBadge: { hovered: Schema.Boolean },
  /** A row's running-terminal badge: the thread opens with that terminal showing. */
  PressedTerminalBadge: { thread: ScopedThreadRef, terminalId: Schema.String },
  ChangedRunningTerminals: {
    terminals: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  },
  FoundIssueStates: { states: Schema.Record(Schema.String, IssueState) },
  RequestedOpenThreadPreview: { thread: ScopedThreadRef },
  RequestedCloseThreadPreview: {},
  PressedSnoozeMenu: { thread: ScopedThreadRef },
  ClosedSnoozeMenu: {},
  PickedSnoozePreset: { thread: ScopedThreadRef, presetId: Schema.String },
  DroppedFilesOnThread: { thread: ScopedThreadRef, files: Schema.Array(Schema.instanceOf(File)) },
  /** Files dropped on an unsent draft's row, by its composer key: its composer attaches them. */
  DroppedFilesOnDraft: { key: Schema.String, files: Schema.Array(Schema.instanceOf(File)) },
  EnteredDraftFileDrop: { key: Schema.String },
  LeftDraftFileDrop: { key: Schema.String },
  /** The drop's own navigation committed, perhaps after an unsaved-changes prompt let it through. */
  ArrivedForFileDrop: { id: Schema.String },
  /** Another navigation came first, so the held drop is cancelled. */
  LeftHeldFileDrop: { id: Schema.String },
  EnteredFolderDropZone: {},
  LeftFolderDropZone: {},
  DroppedOnThreadList: { files: Schema.Array(Schema.instanceOf(File)) },
  CompletedOpenDroppedFolders: {
    opened: Schema.Array(ScopedProjectRef),
    notice: Schema.NullOr(Schema.String),
  },
  SucceededAttachFiles: { thread: ScopedThreadRef },
  FailedAttachFiles: { thread: ScopedThreadRef, message: Schema.String },
  SucceededCreateGuestShare: {
    thread: ScopedThreadRef,
    shareId: GuestShareId,
    url: Schema.String,
    expiresAt: Schema.String,
  },
  FailedCreateGuestShare: { thread: ScopedThreadRef, message: Schema.String },
  PressedCreateGuestShare: {},
  PressedCopyGuestLink: {},
  PressedStopGuestShare: {},
  SucceededLoadOlderSettled: {
    environmentId: EnvironmentId,
    generation: Schema.Number,
    threads: Schema.Array(SidebarThread),
    remaining: Schema.Number,
  },
  FailedLoadOlderSettled: {
    environmentId: EnvironmentId,
    generation: Schema.Number,
    message: Schema.String,
  },
  FoundProjectFavicons: {
    favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  },
});
export type SidebarMessage = typeof SidebarMessage.Type;

export const SidebarEvents = UiSchema.TaggedEnum({
  /** The answer to `advanceRequest`: the next row to open, or null at the end of the list. */
  AdvancedFromThread: {
    seq: Schema.Number,
    from: ScopedThreadRef,
    next: Schema.NullOr(ScopedThreadRef),
  },
  /** The open thread was snoozed here; `next` opens instead, or a new thread when null. */
  ParkedOpenThread: { from: ScopedThreadRef, next: Schema.NullOr(ScopedThreadRef) },
  /** apps/web's badge click: the thread opens with its pull request in the right panel. */
  RequestedOpenPullRequest: { thread: ScopedThreadRef, url: Schema.String },
  /** A row picked; a row listed for a message match opens find on it, as apps/web. */
  SelectedThread: {
    thread: ScopedThreadRef,
    find: Schema.optional(MessageFind),
    /** A click on the open thread's row: the route stays, so its focus is restored as on entry. */
    reentered: Schema.optional(Schema.Boolean),
  },
  /** `group`: a group heading's New thread in group; the draft joins the group when sent. */
  RequestedCreateThread: { project: ScopedProjectRef, group: Schema.optional(ThreadGroup) },
  /** `nextThread` is the row to open when the settled thread was the open one. */
  RequestedSettleThread: {
    thread: ScopedThreadRef,
    nextThread: Schema.optional(Schema.NullOr(ScopedThreadRef)),
  },
  RequestedUnsettleThread: { thread: ScopedThreadRef },
  RequestedArchiveThread: { thread: ScopedThreadRef },
  RequestedUnarchiveThread: { thread: ScopedThreadRef, reopen: Schema.optional(Schema.Boolean) },
  RequestedSnoozeThread: { thread: ScopedThreadRef },
  RequestedUnsnoozeThread: { thread: ScopedThreadRef },
  RequestedDeleteThread: { thread: ScopedThreadRef },
  RequestedDeleteThreads: { threads: Schema.Array(ScopedThreadRef) },
  RequestedTogglePinThread: { thread: ScopedThreadRef, pinned: Schema.Boolean },
  RequestedMarkThreadUnread: { thread: ScopedThreadRef },
  RequestedForkThread: { thread: ScopedThreadRef },
  RequestedCreateThreadOnBranch: { project: ScopedProjectRef, branch: Schema.String },
  RequestedOpenProjectSettings: { project: ScopedProjectRef },
  /** "Move to project…": App's dialog for the thread, with `projectId` chosen after a folder drop. */
  RequestedMoveThreadWorkspace: { thread: ScopedThreadRef, projectId: Schema.optional(ProjectId) },
  /** "Continue on another machine…": App's handoff dialog for the thread. */
  RequestedThreadHandoff: { thread: ScopedThreadRef },
  /** "Pop out into window", or with `open` false "Return to main window". */
  RequestedThreadPopout: { thread: ScopedThreadRef, open: Schema.Boolean },
  RequestedToggleTheme: {},
  RequestedToggleSidebar: {},
  /** Dragging the edge past the minimum width closes the sidebar. */
  RequestedCollapseSidebar: {},
  /** A drag of the edge started or stopped previewing the collapse; App marks its root, as apps/web. */
  PreviewedCollapse: { collapsing: Schema.Boolean },
  RequestedOpenCommandPalette: {},
  /** Opens the command palette's add-project flow (`mode: "add-project"`). */
  RequestedAddProject: {},
  RequestedOpenSettings: {},
  /** Settings → Threads at the snooze presets. */
  RequestedSnoozeSettings: {},
  RequestedGoHome: {},
  RequestedNavigate: { target: NavigateTarget },
  RequestedHistory: { direction: Schema.Literals(["back", "forward"]) },
  RequestedShowLinkedItems: { thread: ScopedThreadRef },
  RequestedRevealTerminal: { thread: ScopedThreadRef, terminalId: Schema.String },
  /** The project filter changed, by apps/web's group keys; thread notifications follow it. */
  ChangedProjectScope: { keys: Schema.Array(Schema.String) },
  /** The machines the environment filter hides changed; App leaves their rows out. */
  ChangedEnvironmentFilter: { excluded: Schema.Array(EnvironmentId) },
});
export type SidebarEvents = typeof SidebarEvents.Type;

export const SidebarOperation = UiSchema.TaggedEnum({
  RenameThread: { thread: ScopedThreadRef, title: Schema.String },
  SnoozeUntil: { thread: ScopedThreadRef, snoozedUntil: Schema.String },
  PinAt: { thread: ScopedThreadRef, orderKey: Schema.optional(Schema.String) },
  ReorderPinned: { thread: ScopedThreadRef, orderKey: Schema.String },
  ReorderActive: { thread: ScopedThreadRef, orderKey: Schema.String },
  RestoreUnsettled: { thread: ScopedThreadRef, restoreUnsettledAt: Schema.NullOr(Schema.String) },
  SetAutoSettle: { thread: ScopedThreadRef, enabled: Schema.Boolean },
  /** apps/web's Create group: the threads join a new group with a fresh id and `name`. */
  JoinNewThreadGroup: {
    threads: Schema.Array(
      Schema.Struct({ thread: ScopedThreadRef, expectedGroup: Schema.NullOr(ThreadGroup) }),
    ),
    name: Schema.String,
  },
  /** Joins `group`, or leaves its group with null; refused once it left `expectedGroup`. */
  SetThreadGroup: {
    thread: ScopedThreadRef,
    group: Schema.NullOr(ThreadGroup),
    expectedGroup: Schema.NullOr(ThreadGroup),
  },
  RegenerateTitle: { thread: ScopedThreadRef },
  /** Marks the thread seen as of its wake, which dismisses its Woke status. */
  VisitThread: { thread: ScopedThreadRef, visitedAt: Schema.String },
  CopyText: { text: Schema.String },
  CopyThreadLink: { thread: ScopedThreadRef },
  /** apps/web's thread chip: a hosted link that pastes back into a composer as the thread. */
  CopyThreadChip: { thread: ScopedThreadRef, title: Schema.String },
  AddProject: {
    workspaceRoot: Schema.String,
    title: Schema.String,
    environmentId: Schema.optional(EnvironmentId),
  },
  CreateNewProject: { name: Schema.String, environmentId: Schema.optional(EnvironmentId) },
  CloneProject: {
    title: Schema.String,
    destinationPath: Schema.String,
    remoteUrl: Schema.optional(Schema.String),
    provider: Schema.optional(Schema.Literal("github")),
    repository: Schema.optional(Schema.String),
    environmentId: Schema.optional(EnvironmentId),
  },
  // A project row's pin applies to every project grouped under it (`members`, itself included),
  // as apps/web writes it.
  PinProject: {
    project: ScopedProjectRef,
    members: Schema.Array(ScopedProjectRef),
    pinned: Schema.Boolean,
  },
  TurnIntoProject: { thread: ScopedThreadRef },
  CloseGuestShare: { thread: ScopedThreadRef, shareId: GuestShareId },
  DiscardDraft: { key: Schema.String },
});
export type SidebarOperation = typeof SidebarOperation.Type;

export const SETTLED_INITIAL_COUNT = 10;

export const EMPTY_OLDER_SETTLED = { threads: [], environments: {}, generation: 0 };
export const SETTLED_PAGE_COUNT = 25;
export const SIDEBAR_DEFAULT_WIDTH = 256;
/** apps/web's THREAD_SIDEBAR_MIN_WIDTH; a wider title raises it. */
export const SIDEBAR_MIN_WIDTH = 13 * 16;
/**
 * The widest a saved sidebar width usually is; the row layout editor's preview falls back to
 * twice this before it has measured its room. The sidebar itself is capped by the viewport.
 */
export const SIDEBAR_MAX_WIDTH = 30 * 16;
/** apps/web's THREAD_MAIN_CONTENT_MIN_WIDTH: the main column never narrows past it. */
export const MAIN_COLUMN_MIN_WIDTH = 40 * 16;
