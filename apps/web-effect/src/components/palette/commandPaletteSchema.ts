import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import * as UiSchema from "effect/ui/UiSchema";
import * as Schema from "effect/Schema";

import { CopyReferenceTarget } from "../../lib/copyReference.ts";
import { ThemeMode, ThemePaletteId } from "../../lib/theme.ts";
import { OlderSettledCut } from "../../model.ts";
import { MessageFind } from "../sidebar/messageFind.ts";
import { SidebarProject, SidebarThread } from "../sidebar/sidebarLogic.ts";
import { PaletteLinkedThreads } from "../sidebar/sidebarSchema.ts";
import { MoveThreadTarget, WorkspaceFolderTarget } from "../thread/threadWorkspace.ts";

// The command palette's props and events, apart from its lazily loaded body, so a thread pop-out
// can draw the palette with App's props.

export const CommandPaletteProps = Schema.Struct({
  open: Schema.Boolean,
  /** What the open thread's right-panel tab in front copies, when it has its own (App reads it). */
  panelCopy: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        title: Schema.String,
        description: Schema.String,
        keywords: Schema.Array(Schema.String),
      }),
    ),
  ),
  /** The open thread's browser tab in front, whose live page the copy row names. */
  panelPreview: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, tabId: Schema.String }),
    ),
  ),
  activeThread: Schema.optional(Schema.NullOr(ScopedThreadRef)),
  /** The page under the palette is a draft, for shortcuts conditioned on `draftThreadRoute`. */
  draftThreadRoute: Schema.optional(Schema.Boolean),
  /** The page origin's environment, the one agent sessions restart on. */
  primaryEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  projects: Schema.Array(SidebarProject),
  threads: Schema.Array(SidebarThread),
  archivedThreads: Schema.optional(Schema.Array(SidebarThread)),
  /** The `sidebarProjectSortOrder` client setting, which the project rows follow. */
  projectSortOrder: Schema.optional(SidebarProjectSortOrder),
  /** The Labs boring sidebar's setting; null until the Labs warning is accepted. */
  boringSidebar: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** apps/web's hiddenSettingsVisible: settings search lists the hidden Labs rows. */
  hiddenSettings: Schema.optional(Schema.Boolean),
  theme: Schema.Literals(["dark", "light"]),
  /** The applied palette and appearance setting, marked "Current" in their submenus. */
  palette: Schema.optional(ThemePaletteId),
  themeMode: Schema.optional(ThemeMode),
  /**
   * Where the palette opens: commands, straight into file or content search (Mod+P, Mod+Shift+F),
   * or apps/web's new-thread project picker (the sidebar's new-thread button).
   */
  mode: Schema.optional(
    Schema.Literals([
      "command",
      "files",
      "contents",
      "new-thread",
      "add-project",
      "workspace-folder",
      "change-theme",
      "move-thread",
    ]),
  ),
  /** The thread `mode: "move-thread"` moves, as apps/web's ThreadProjectPicker. */
  moveThread: Schema.optional(Schema.NullOr(MoveThreadTarget)),
  /** `mode: "add-project"` from a group draft: the added project's new thread keeps its group. */
  addProjectGroup: Schema.optional(ThreadGroup),
  /** The thread and kind of folder `mode: "workspace-folder"` picks. */
  workspaceFolder: Schema.optional(Schema.NullOr(WorkspaceFolderTarget)),
  /** Opens the palette searching for this text, e.g. an issue URL from its linked-threads button. */
  initialQuery: Schema.optional(Schema.String),
  /** The threads that link `initialQuery`; while the query is unchanged they replace thread results. */
  linkedThreads: Schema.optional(PaletteLinkedThreads),
  /** The primary shell's older-settled cut; thread search also ranks the threads below it. */
  olderSettled: Schema.optional(Schema.NullOr(OlderSettledCut)),
  /** Every machine's older-settled cut, which its message search also ranks below. */
  olderSettledCuts: Schema.optional(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, cut: OlderSettledCut })),
  ),
  /** Projects whose new threads open on another machine, which the project rows name. */
  providerFallbacks: Schema.optional(
    Schema.Array(Schema.Struct({ from: ScopedProjectRef, to: ScopedProjectRef })),
  ),
});
export type CommandPaletteProps = typeof CommandPaletteProps.Type;

const NavigateTarget = Schema.Literals([
  "new",
  "pull-requests",
  "issues",
  "workflows",
  "usage",
  "wrapped",
]);

export const CommandPaletteEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  SelectedThread: {
    thread: ScopedThreadRef,
    /** A message match: open the thread's find on this text, from this message. */
    find: Schema.optional(MessageFind),
  },
  RequestedCreateThread: { project: ScopedProjectRef, group: Schema.optional(ThreadGroup) },
  RequestedCreateThreadOnBranch: { project: ScopedProjectRef, branch: Schema.String },
  RequestedOpenSettings: {},
  RequestedUseInAnotherApp: { environmentId: Schema.NullOr(EnvironmentId) },
  /** `targetId` is the setting's anchor on the page, for a searched setting. */
  RequestedOpenSettingsSection: {
    section: Schema.String,
    targetId: Schema.optional(Schema.String),
  },
  RequestedSelectTheme: { theme: Schema.Literals(["system", "dark", "light"]) },
  RequestedFindInThread: {},
  RequestedFindInPreview: {},
  RequestedSelectPalette: { palette: ThemePaletteId },
  RequestedSetBoringSidebar: { enabled: Schema.Boolean },
  RequestedForkThread: { thread: ScopedThreadRef },
  RequestedSnoozeThread: { thread: ScopedThreadRef },
  /** The thread was snoozed until a preset; App opens the next one when it was open. */
  SnoozedThread: { thread: ScopedThreadRef },
  RequestedUnsnoozeThread: { thread: ScopedThreadRef },
  RequestedSettleThread: { thread: ScopedThreadRef },
  RequestedUnsettleThread: { thread: ScopedThreadRef },
  RequestedTogglePinThread: { thread: ScopedThreadRef, pinned: Schema.Boolean },
  /** Asks first when the confirm-unpin setting is on, as apps/web's palette. */
  RequestedUnpinThread: { thread: ScopedThreadRef, title: Schema.String },
  RequestedArchiveThread: { thread: ScopedThreadRef },
  RequestedDeleteThread: { thread: ScopedThreadRef },
  RequestedMarkThreadUnread: { thread: ScopedThreadRef },
  RequestedNavigate: { target: NavigateTarget },
  /** Opens the thread's right panel on its linked pull requests and issues. */
  RequestedShowLinkedItems: { thread: ScopedThreadRef },
  /** apps/web's copyActiveReference from the palette: copies, then names what it copied. */
  RequestedCopyReference: { target: CopyReferenceTarget },
  /** The right panel's tab in front copies what it shows. */
  RequestedCopyPanelReference: {},
  /** Opens the thread's right panel on its Subagents tab. */
  RequestedShowSubagents: { thread: ScopedThreadRef },
  /** "Move to project…" on the open thread. */
  RequestedMoveThreadWorkspace: { thread: ScopedThreadRef },
  /** "Continue on another machine…" on the open thread. */
  RequestedThreadHandoff: { thread: ScopedThreadRef },
  /** "New group…" on the open thread: the sidebar's group dialog opens for it. */
  RequestedAddThreadToGroup: { thread: ScopedThreadRef },
  /** A file picked in file or content search; `line` is 1-based, or 0 for the top. */
  RequestedOpenFile: { cwd: Schema.String, path: Schema.String, line: Schema.Number },
  /** F6's "Focus Next/Previous Workspace Area", once the palette has closed. */
  RequestedFocusWorkspaceArea: { backward: Schema.Boolean },
});
export type CommandPaletteEvents = typeof CommandPaletteEvents.Type;
