import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { isolateRightToLeft } from "../../lib/bidi.ts";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  foldSearchQuery,
  isMessagePhraseMatch,
  isMessageWordMatch,
  isNamePhraseMatch,
  PALETTE_MESSAGE_LIMIT,
  rankSearchGroups,
  projectSearchPathTerm,
  scoreSearchTerms,
  scoreThreadSearch,
  type SearchMatchHint,
} from "@t3tools/shared/paletteSearch";
import type { MatchRange } from "../palette/filePickerMatches.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { THEME_PALETTE_OPTIONS, type ThemeMode, type ThemePaletteId } from "../../lib/theme.ts";
import {
  type KeybindingCommand,
  shortcutContextForCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
} from "../../lib/keybindings.ts";
import { projectGroupMembers } from "../../lib/projectGroups.ts";
import {
  isThreadActiveStatus,
  type ProjectItem,
  projectRefOf,
  sameProjectRef,
  sameThreadRef,
} from "../../model.ts";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isMoveThreadTarget,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";

import {
  type AddProjectRemoteSource,
  addProjectRemoteSourceLabel,
  addProjectRemoteSourcePathHint,
  buildAddProjectRemoteSourceReadiness,
  getAddProjectInitialQuery,
  getCloneDestinationBrowsePath,
  getCloneDestinationPath,
  getCloneDirectoryLeafName,
  getCloneDirectoryPath,
  getNewProjectPathPreview,
  getNewProjectPublishTarget,
  getNewProjectRepository,
  type NewProjectPublishTarget,
  normalizePastedCloneUrl,
  type OfferedSourceControlProviders,
  sortAddProjectProviderSources,
} from "@t3tools/client-runtime/operations/projects";
import { sourceControlProviderName } from "@t3tools/client-runtime/source-control-clients";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  hasTrailingPathSeparator,
  isExplicitRelativeProjectPath,
  isWindowsPlatform,
} from "@t3tools/client-runtime/state/projects";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FilesystemBrowseEntry, FilesystemBrowseResult } from "@t3tools/contracts/filesystem";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  SourceControlDiscoveryResult,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import { SettingsSectionId } from "../../routes.ts";
import type { PromptLinks } from "../palette/palettePromptLinks.ts";
import {
  type CopyReferenceTarget,
  HOSTED_APP_URL,
  pullRequestCopyTarget,
  threadCopyTarget,
} from "../../lib/copyReference.ts";
import {
  availableSettingsSearchItems,
  NO_ENVIRONMENT_AVAILABILITY,
  SETTINGS_SECTION_LABELS,
  type SettingsAvailability,
} from "../settings/CoreSettingsSearch.ts";
import { REGISTERED_SETTINGS_SECTION_LABELS } from "../settings/sections.ts";
import {
  canSnoozeNow,
  inferProjectTitleFromPath,
  isSearchableThread,
  isSnoozedNow,
  isUnreadThread,
  resolveThreadStatus,
  sidebarProjectOf,
  sortProjectsByActivity,
  type SidebarProject,
  joinableThreadGroups,
  type SidebarThread,
  threadActivityTimestamp,
  threadSearchSubjectOf,
  currentPullRequestUrl,
} from "./sidebarLogic.ts";
import {
  buildThreadMenuItems,
  currentSnoozePresets,
  THREAD_ACTION_SHORTCUTS,
  type SidebarMenuIcon,
  type SidebarMenuItem,
} from "./sidebarMenus.ts";
import { inProjectOrder } from "./appsWebSidebar.ts";
import { findForMessageMatch, type MessageFind } from "./messageFind.ts";
import { type MessageOrder, nextMessageOrder, rankMessageKeys } from "./messageOrder.ts";
import { insertLead, leadFor } from "@t3tools/client-runtime/state/thread-search";
import { SidebarOperation, type ThreadMessageMatch } from "./sidebarSchema.ts";

export const RECENT_THREAD_LIMIT = 12;
const THREAD_LIMIT = 20;
const SECONDARY_LIMIT = 3;

export type PaletteNavigateTarget =
  | "new"
  | "pull-requests"
  | "issues"
  | "workflows"
  | "usage"
  | "wrapped";

/** What choosing a row does; the palette maps each to an event or a Command. */
export type PaletteAction =
  | {
      readonly _tag: "SelectThread";
      readonly thread: ScopedThreadRef;
      /** A message match opens the thread's find on the matched text, from that message. */
      readonly find?: MessageFind;
    }
  | { readonly _tag: "CreateThread"; readonly project: ScopedProjectRef }
  | {
      readonly _tag: "CreateThreadOnBranch";
      readonly project: ScopedProjectRef;
      readonly branch: string;
    }
  | { readonly _tag: "Navigate"; readonly target: PaletteNavigateTarget }
  | { readonly _tag: "OpenSettings" }
  /** apps/web's openUseInAnotherApp, for the open thread's machine (`null`: the primary). */
  | { readonly _tag: "OpenUseInAnotherApp"; readonly environmentId: EnvironmentId | null }
  | {
      readonly _tag: "OpenSettingsSection";
      readonly section: string;
      /** The setting's anchor on that page. */
      readonly targetId?: string | undefined;
    }
  | {
      readonly _tag: "RestartAgentSession";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
    }
  | { readonly _tag: "SelectTheme"; readonly theme: "system" | "dark" | "light" }
  | { readonly _tag: "SelectPalette"; readonly palette: ThemePaletteId }
  | { readonly _tag: "SetBoringSidebar"; readonly enabled: boolean }
  | {
      readonly _tag: "SelectInstalledTheme";
      readonly themeId: string;
      /** A theme with one appearance fills just that half, as apps/web's setThemeHalf. */
      readonly half: "light" | "dark" | null;
    }
  | { readonly _tag: "FindInThread" }
  | { readonly _tag: "FindInPreview" }
  | { readonly _tag: "FocusWorkspaceArea"; readonly backward: boolean }
  | { readonly _tag: "OpenProjectSettings"; readonly project: ScopedProjectRef }
  | { readonly _tag: "ShareWithGuest"; readonly thread: ScopedThreadRef }
  | { readonly _tag: "CopyPromptLink"; readonly link: string }
  /** Copies with a toast naming what it copied, as apps/web's copyActiveReference. */
  | { readonly _tag: "CopyReference"; readonly target: CopyReferenceTarget }
  /** The right panel's tab in front copies what it shows (its link may still be loading). */
  | { readonly _tag: "CopyPanelReference" }
  | { readonly _tag: "StartTriage" }
  /** apps/web's Custom frontend rows: choose one, or go back to the bundled frontend. */
  | { readonly _tag: "SwitchFrontend"; readonly restore: boolean }
  | { readonly _tag: "StartWithoutProject" }
  /** apps/web's ThreadProjectPicker row: move the thread to a project, or to none. */
  | {
      readonly _tag: "MoveThread";
      readonly thread: ScopedThreadRef;
      readonly projectId: ProjectId | null;
    }
  | { readonly _tag: "ShowLinkedItems"; readonly thread: ScopedThreadRef }
  | { readonly _tag: "ShowSubagents"; readonly thread: ScopedThreadRef }
  | { readonly _tag: "LinkPullRequest"; readonly thread: ScopedThreadRef }
  | { readonly _tag: "ThreadAction"; readonly thread: ScopedThreadRef; readonly action: string }
  | { readonly _tag: "Operation"; readonly operation: SidebarOperation }
  /** apps/web's Forwarded ports rows: forward a remote port here, or stop or open a forward. */
  | { readonly _tag: "ForwardPort"; readonly environmentId: EnvironmentId; readonly port: number }
  | {
      readonly _tag: "StopPortForward";
      readonly environmentId: EnvironmentId;
      readonly port: number;
    }
  | { readonly _tag: "OpenExternalUrl"; readonly url: string }
  /** A new project's "Create private repository" option, switched on or off. */
  | { readonly _tag: "ToggleNewProjectPublish" }
  /** A new project's machine row: the project goes there instead. */
  | { readonly _tag: "SwitchNewProjectEnvironment"; readonly environmentId: EnvironmentId }
  /** apps/web's "Add existing project": the machine's add-project sources. */
  | { readonly _tag: "AddExistingProject"; readonly environmentId: EnvironmentId }
  | { readonly _tag: "Submenu"; readonly submenu: string }
  /** A folder row or `..` while a path is typed: the field becomes `query`, and stays open. */
  | { readonly _tag: "BrowseTo"; readonly query: string }
  | {
      readonly _tag: "EnterInput";
      readonly mode: PaletteInputMode;
      /** The machine the project goes on; absent is the primary. */
      readonly environmentId?: EnvironmentId | undefined;
      /** The host a "clone-repository" step looks the repository up on. */
      readonly provider?: SourceControlProviderKind | undefined;
    }
  | {
      readonly _tag: "OpenFile";
      readonly cwd: string;
      readonly path: string;
      readonly line: number;
    };

/** The palette's text-entry steps: a project path, a new project's name, or a clone. */
export type PaletteInputMode =
  | "add-project-path"
  | "new-project"
  | "clone-url"
  | "clone-repository"
  | "clone-destination"
  /** apps/web's change-workspace-folder intent: a folder for one thread, on its machine. */
  | "workspace-folder";

/** An installed or environment-published theme the Change theme submenu lists. */
export interface PaletteTheme {
  readonly id: string;
  readonly label: string;
  readonly modes: ReadonlyArray<"light" | "dark">;
}

/** A connected environment a project can be added to, with its display label. */
export interface PaletteEnvironment {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly primary: boolean;
  /** A backend the desktop app runs, which apps/web labels "<name> (Local)". */
  readonly desktopLocal?: boolean | undefined;
  /** The desktop app's WSL backend, which gets its own "Open WSL folder" row. */
  readonly wsl?: boolean | undefined;
  /** Pinned on this device, so the environment lists show it first. */
  readonly pinned?: boolean | undefined;
}

/** A port the desktop forwards from another environment, and its address on this machine. */
export interface PalettePortForward {
  readonly environmentId: EnvironmentId;
  readonly remotePort: number;
  readonly localPort: number;
  readonly url: string;
}

/** apps/web's Forwarded ports submenu: the desktop's forwards and what it may forward from. */
export interface PalettePortForwards {
  readonly forwards: ReadonlyArray<PalettePortForward>;
  /** Remote environments this session may forward ports from. */
  readonly sources: ReadonlyArray<{ readonly id: EnvironmentId; readonly label: string }>;
  /** The open thread's servers, when its environment is a source. */
  readonly threadServers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly port: number;
    readonly processName: string | null;
  }>;
}

/** What the environments' server configs allow, for the rows that depend on them. */
export interface PaletteCapabilities {
  /** Some environment's config loaded, so the pull request list has a source. */
  readonly pullRequests: boolean;
  readonly issues: boolean;
  readonly workflows: boolean;
  /** The environments whose servers can pin and archive projects. */
  readonly projectOrganization: ReadonlyArray<EnvironmentId>;
  /** The environments with a folder for new projects. */
  readonly newProjects: ReadonlyArray<EnvironmentId>;
  /** The environment "New thread without a project" starts in, as apps/web's scratchEnvironmentId. */
  readonly scratchEnvironmentId: EnvironmentId | null;
  /** Each environment's scratch folder, whose project the picker shows as "No project". */
  readonly scratchRoots: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly root: string;
  }>;
  /** The open thread's environment: guest links are on, and it searches its threads. */
  readonly guestSharing: boolean;
  readonly threadFind: boolean;
  /** The open thread's environment offers linked machines to move threads to. */
  readonly threadMoves: boolean;
}

export const NO_CAPABILITIES: PaletteCapabilities = {
  pullRequests: false,
  issues: false,
  workflows: false,
  projectOrganization: [],
  newProjects: [],
  scratchEnvironmentId: null,
  scratchRoots: [],
  guestSharing: false,
  threadFind: false,
  threadMoves: false,
};

/** apps/web's ProjectPinButton target on a palette row. */
export type PalettePin =
  | {
      readonly _tag: "Environment";
      readonly environmentId: EnvironmentId;
      readonly name: string;
      readonly pinned: boolean;
    }
  | {
      readonly _tag: "Project";
      readonly project: ScopedProjectRef;
      readonly name: string;
      readonly pinned: boolean;
    };

export interface PaletteItem {
  /** The row's DOM id and React-style key; thread rows embed the thread's `threadKey`. */
  readonly id: string;
  readonly label: string;
  /** A part of `label` the row sets in semibold, such as the project in "New thread in X". */
  readonly strong?: string | undefined;
  readonly description?: string | undefined;
  /** Keeps the description on its own line (a project's path) instead of beside the label. */
  readonly descriptionBelow?: boolean | undefined;
  /** What search matches in place of `description`, when it differs from what the row shows. */
  readonly searchDescription?: string | undefined;
  /** apps/web's file picker: the typed characters found in `label` and `description`, set bold. */
  readonly fuzzy?:
    | {
        readonly label: ReadonlyArray<MatchRange>;
        readonly description: ReadonlyArray<MatchRange>;
      }
    | undefined;
  /** A thread row's second line, apps/web's ThreadCommandSubtitle. */
  readonly subtitle?: ThreadSubtitle | undefined;
  /** A thread row's status before its title, apps/web's ThreadRowLeadingStatus pill. */
  readonly status?: ThreadStatusPill | undefined;
  /** The chosen option of a current-thread action group, marked with a check. */
  readonly checked?: boolean | undefined;
  /** An option switched on or off, drawn as a checkbox at the row's end, as apps/web's. */
  readonly toggled?: boolean | undefined;
  /** apps/web's host picker beside "Create private repository", when two or more hosts offer one. */
  readonly hostPicker?:
    | {
        readonly value: SourceControlProviderKind;
        readonly hosts: ReadonlyArray<{
          readonly kind: SourceControlProviderKind;
          readonly label: string;
        }>;
      }
    | undefined;
  /** Muted text after the title, such as "Current" on the theme in use. */
  readonly trailing?: string | undefined;
  readonly shortcut?: string | undefined;
  /** The keybinding `shortcut` labels; pressed in the palette, it picks this row. */
  readonly command?: KeybindingCommand | undefined;
  readonly keywords: ReadonlyArray<string>;
  /** Ranked last in its group, as apps/web's secondary settings rows. */
  readonly secondary?: boolean | undefined;
  readonly action: PaletteAction;
  /** A pin beside the row, which the thread pin shortcut also toggles while it's highlighted. */
  readonly pin?: PalettePin | undefined;
  readonly disabled?: boolean;
  readonly thread?: SidebarThread;
  readonly projectTitle?: string;
  /** The project a thread row is searched by; none for a thread without a project. */
  readonly searchProjectTitle?: string | undefined;
  /** The machine a thread row is searched by, only with two or more environments. */
  readonly searchEnvironmentLabel?: string | undefined;
  /** The context-menu icon of a current-thread action row. */
  readonly menuIcon?: SidebarMenuIcon;
  /** A source whose host isn't set up; the row opens its settings, and this says why. */
  readonly setupRequired?: string | undefined;
  /** Why a thread row matched when its title does not show it, e.g. its pull request. */
  readonly hint?: SearchMatchHint | undefined;
  /**
   * apps/web's ThreadRowContext: project and machine beside the title of a thread row whose
   * second line shows a message excerpt or match hint, so similar rows can be told apart.
   */
  readonly context?: string | undefined;
  /** The message a thread row is listed for, shown as "You:" or "Agent:" and the excerpt. */
  readonly match?:
    | {
        readonly source: "user" | "assistant" | undefined;
        readonly snippet: string;
        readonly query: string;
      }
    | undefined;
}

export interface ThreadSubtitle {
  readonly project: SidebarProject | undefined;
  readonly projectTitle: string | null;
  readonly environment: string;
  readonly branch: string | null;
  readonly worktree: boolean;
  readonly current: boolean;
}

export interface ThreadStatusPill {
  readonly label: string;
  readonly colorClass: string;
  readonly dotClass: string;
  readonly pulse: boolean;
}

const pill = (label: string, colorClass: string, dotClass: string, pulse = false) => ({
  label,
  colorClass,
  dotClass,
  pulse,
});

/**
 * apps/web's resolveThreadStatusPill from what the shell row carries. Plan-ready needs the
 * thread's proposed plan, which the shell leaves out, so it doesn't show here.
 */
export function threadStatusPill(thread: SidebarThread, m: M): ThreadStatusPill | null {
  const status = resolveThreadStatus(thread);
  switch (status) {
    case "approval":
      return pill(
        m(msg("Pending Approval")),
        "text-amber-600 dark:text-amber-300/90",
        "bg-amber-500 dark:bg-amber-300/90",
      );
    case "input":
    case "action":
      return pill(
        status === "action" ? m(msg("Needs you")) : m(msg("Awaiting Input")),
        "text-indigo-600 dark:text-indigo-300/90",
        "bg-indigo-500 dark:bg-indigo-300/90",
      );
    case "request":
      return pill(m(msg("Guest Request")), "text-guest-foreground", "bg-guest");
    // apps/web: the same words as the thread's sidebar row.
    case "preparing":
    case "working":
      return pill(
        status === "preparing"
          ? m(msg("Setting up"))
          : thread.goalActive === true
            ? m(msg({ context: "thread status: working on a goal" })`Goal`)
            : m(msg("Working")),
        "text-sky-600 dark:text-sky-300/80",
        "bg-sky-500 dark:bg-sky-300/80",
        true,
      );
    case "waiting":
      return pill(
        m(msg("Waiting")),
        "text-sidebar-muted-foreground",
        "bg-sidebar-muted-foreground",
      );
    case "limited":
      return pill(
        m(msg({ context: "thread status: usage limited" })`Limited`),
        "text-warning-foreground",
        "bg-warning",
      );
    case "failed":
      return pill(
        m(msg("Failed")),
        "text-red-600 dark:text-red-300/90",
        "bg-red-500 dark:bg-red-300/90",
      );
    case "ready":
      return isUnreadThread(thread)
        ? pill(
            m(msg("Completed")),
            "text-emerald-600 dark:text-emerald-300/90",
            "bg-emerald-500 dark:bg-emerald-300/90",
          )
        : null;
  }
}

/** apps/web's projectEnvironmentLocationById label: Local for this device, else the machine's. */
/** apps/web's projectEnvironmentLocationById label: "Local", "<name> (Local)" or the name. */
export function environmentLocationLabel(environment: PaletteEnvironment, m: M): string {
  if (environment.primary) return m(msg({ context: "machine location" })`Local`);
  if (environment.desktopLocal === true) return m(msg`${{ label: environment.label }} (Local)`);
  return environment.label;
}

function environmentLocation(input: PaletteContext, thread: SidebarThread) {
  const environment = input.environments?.find((entry) => entry.id === thread.ref.environmentId);
  if (environment !== undefined) return environmentLocationLabel(environment, input.m);
  if (thread.ref.environmentId === input.primaryEnvironmentId) {
    return input.m(msg({ context: "machine location" })`Local`);
  }
  return thread.environmentLabel ?? input.m(msg({ context: "machine location" })`Remote`);
}

export interface PaletteGroup {
  readonly id: string;
  readonly label: string;
  readonly items: ReadonlyArray<PaletteItem>;
  /** The message matches' row order, which the palette keeps to hold the rows in place. */
  readonly order?: MessageOrder;
}

/** The thread "Move to project…" moves, with its machine's projects. */
export interface PaletteMoveThread {
  readonly thread: ScopedThreadRef;
  readonly projectId: ProjectId | null;
  readonly worktreePath: string | null;
  /** The project the thread was dropped on, listed first so Enter confirms the drop. */
  readonly droppedOn?: ProjectId | undefined;
  readonly projects: ReadonlyArray<ProjectItem>;
}

export const MOVE_THREAD_SUBMENU = "move-thread";

export interface PaletteInput {
  readonly activeThread: ScopedThreadRef | null;
  readonly primaryEnvironmentId?: EnvironmentId | null | undefined;
  readonly projects: ReadonlyArray<SidebarProject>;
  readonly threads: ReadonlyArray<SidebarThread>;
  /** apps/web's `sidebarProjectSortOrder`, which the project rows follow as the sidebar's. */
  readonly projectSortOrder?: SidebarProjectSortOrder | undefined;
  /** apps/web's manual project order, from its UI state. */
  readonly projectOrder?: ReadonlyArray<string> | undefined;
  /** The Labs boring sidebar's setting; null hides its toggle until Labs is accepted. */
  readonly boringSidebar?: boolean | null | undefined;
  readonly archivedThreads: ReadonlyArray<SidebarThread>;
  readonly theme: "dark" | "light";
  readonly query: string;
  readonly submenu: string | null;
  readonly messageMatches: ReadonlyArray<ThreadMessageMatch>;
  /** The order the message rows showed in last, which holds them once locked. */
  readonly messageOrder?: MessageOrder | null | undefined;
  /** Older settled threads the shell left out that the server matched for the query. */
  readonly olderThreads?: ReadonlyArray<SidebarThread> | undefined;
  /** Connected environments; with two or more, adding a project asks which one first. */
  readonly environments?: ReadonlyArray<PaletteEnvironment> | undefined;
  /** The environments' order when a row was pinned, so rows stay in place while open. */
  readonly heldEnvironmentOrder?: ReadonlyArray<EnvironmentId> | undefined;
  /** How many machines are saved, connected or not; with two or more, search matches their names. */
  readonly environmentCount?: number | undefined;
  readonly capabilities?: PaletteCapabilities | undefined;
  /** What the connected servers offer, as apps/web's useAvailableSettingsSearchItems: any one. */
  readonly settingsAvailability?: SettingsAvailability | undefined;
  /** Links to the open thread's saved draft, when it has one that fits in a link. */
  readonly promptLinks?: PromptLinks | null | undefined;
  /** What the open thread's right-panel tab in front copies, when it has something of its own. */
  readonly panelCopy?: PanelCopyRow | null | undefined;
  readonly now: string;
  /** The machine on screen can run in-app triage. */
  readonly triageAvailable?: boolean | undefined;
  /** The desktop draws the open thread's preview, and it is the right panel's tab in front. */
  readonly previewInFront?: boolean | undefined;
  /** The open thread's machine has loaded its config, so it can link pull requests. */
  readonly linkPullRequestAvailable?: boolean | undefined;
  /** apps/web: "Show subagents" waits for the open thread's first subagent. */
  readonly activeThreadHasSubagents?: boolean | undefined;
  /** The open thread's machine moves thread workspaces for this session. */
  readonly workspaceMovesAvailable?: boolean | undefined;
  /** The applied theme and appearance setting, marked "Current" in their submenus. */
  readonly palette?: ThemePaletteId | undefined;
  readonly themeMode?: ThemeMode | undefined;
  /** Installed and environment themes, listed after the built-in palettes. */
  readonly themes?: ReadonlyArray<PaletteTheme> | undefined;
  /** The theme in use for `theme`'s appearance, null for T3 Code; absent until known. */
  readonly currentThemeId?: string | null | undefined;
  /** The keymap the rows' shortcut labels follow. */
  readonly keybindings: ResolvedKeybindingsConfig;
  /** The add-project sources' clone hosts for the machine shown, as `addProjectRemoteSources`. */
  readonly remoteSources?: ReadonlyArray<PaletteRemoteSource> | undefined;
  /** The desktop's port forwards; absent or empty outside the desktop app. */
  readonly portForwards?: PalettePortForwards | undefined;
  /** The machines with Labs → Thread groups on, whose threads the group actions offer. */
  readonly threadGroupEnvironments?: ReadonlyArray<EnvironmentId> | undefined;
  /** Projects whose new threads open on another machine, which has a usable provider. */
  readonly providerFallbacks?:
    | ReadonlyArray<{ readonly from: ScopedProjectRef; readonly to: ScopedProjectRef }>
    | undefined;
  /** The desktop's custom frontend switch; absent where the desktop offers none. */
  readonly customFrontend?: { readonly running: boolean } | null | undefined;
  /** The thread the "move-thread" submenu moves. */
  readonly moveThread?: PaletteMoveThread | null | undefined;
}

const CUSTOM_FRONTEND_SUBMENU = "custom-frontend";

/** The input plus the resolvers every label goes through, so search matches the shown text. */
interface PaletteContext extends PaletteInput {
  readonly m: M;
  readonly caps: PaletteCapabilities;
  /**
   * A row's `command` and the label of its shortcut; `focus` names the focused panel a command
   * bound only there has its shortcut in.
   */
  readonly keyed: (
    command: KeybindingCommand,
    focus?: "previewFocus",
  ) => {
    readonly command: KeybindingCommand;
    readonly shortcut: string | undefined;
  };
}

const SETTINGS_LABELS: Readonly<Record<string, string>> = {
  appearance: msg("Appearance"),
  general: msg("General"),
  providers: msg("Providers"),
  projects: msg("Projects"),
  archived: msg("Archived threads"),
  "scheduled-tasks": msg("Scheduled tasks"),
  keybindings: msg("Keybindings"),
  diagnostics: msg("Diagnostics"),
  about: msg("About"),
};

/** Rows that depend only on the language, resolved once per resolver instead of per keystroke. */
const perResolver = <A>(build: (m: M) => A) => {
  const cache = new WeakMap<M, A>();
  return (m: M): A => {
    let value = cache.get(m);
    if (value === undefined) {
      value = build(m);
      cache.set(m, value);
    }
    return value;
  };
};

/** Rows by language, keymap and availability, so a keystroke reuses them. */
const settingsItemsByAvailability = perResolver(
  () => new WeakMap<ResolvedKeybindingsConfig, Map<string, ReadonlyArray<PaletteItem>>>(),
);
function settingsItems(
  m: M,
  availability: SettingsAvailability,
  keybindings: ResolvedKeybindingsConfig,
): ReadonlyArray<PaletteItem> {
  const byKeymap = settingsItemsByAvailability(m);
  let cache = byKeymap.get(keybindings);
  if (cache === undefined) byKeymap.set(keybindings, (cache = new Map()));
  const key = JSON.stringify(availability);
  let items = cache.get(key);
  if (items === undefined) {
    items = [
      ...settingsSectionItems(m, availability),
      ...settingSearchItems(m, availability, keybindings),
    ];
    cache.set(key, items);
  }
  return items;
}

/** Sections a server must offer, hidden like the settings nav hides them. */
const sectionAvailable = (section: string, availability: SettingsAvailability) =>
  section === "secrets" ? availability.secretProviders : true;

function settingsSectionItems(
  m: M,
  availability: SettingsAvailability,
): ReadonlyArray<PaletteItem> {
  return SettingsSectionId.literals
    .filter((section) => sectionAvailable(section, availability))
    .map((section) => {
      // Registered sections' labels are their area's; resolving plain English returns it as-is.
      const label = m(
        SETTINGS_LABELS[section] ?? REGISTERED_SETTINGS_SECTION_LABELS[section] ?? section,
      );
      return {
        id: `settings:${section}`,
        label,
        keywords: ["settings", section],
        action: { _tag: "OpenSettingsSection", section },
      };
    });
}

/** Before the servers report, only rows that need no server flag show. */
const PALETTE_SETTINGS_AVAILABILITY = { ...NO_ENVIRONMENT_AVAILABILITY, hasEnvironment: true };

/** apps/web's useCommandPaletteSettingsItems: every available setting as a row, listed only while searching. */
function settingSearchItems(
  m: M,
  availability: SettingsAvailability,
  keybindings: ResolvedKeybindingsConfig,
): ReadonlyArray<PaletteItem> {
  return availableSettingsSearchItems(availability).map((item) => {
    const sectionLabel = SETTINGS_SECTION_LABELS[item.to] ?? item.to;
    const section = m(sectionLabel);
    // A setting row only shows its keybinding, in the context its own rule needs; pressing those
    // keys never opens the setting, so the row takes no `command`.
    const command = item.keybindingCommand;
    const shortcut =
      command === undefined
        ? null
        : shortcutLabelForCommand(command, {
            keybindings,
            context: shortcutContextForCommand(command, { keybindings }),
          });
    return {
      ...(shortcut === null ? {} : { shortcut }),
      id: `setting:${item.id}`,
      label: m(item.title),
      // The group is already headed "Settings"; the row names only its section.
      description: section,
      ...(item.secondary ? { secondary: true } : {}),
      // The English and the displayed language both match, as in the settings search.
      keywords: [item.title, sectionLabel, ...(item.searchTerms ?? [])].flatMap((term) => [
        m(term),
        mSource(term),
      ]),
      action: {
        _tag: "OpenSettingsSection",
        section: item.to,
        targetId: item.targetId ?? item.id,
      },
    };
  });
}

const findThread = (input: PaletteInput, ref: ScopedThreadRef | null) =>
  ref === null
    ? undefined
    : (input.threads.find((candidate) => sameThreadRef(candidate.ref, ref)) ??
      input.olderThreads?.find((candidate) => sameThreadRef(candidate.ref, ref)));

const findProject = (input: Pick<PaletteInput, "projects">, ref: ScopedProjectRef | undefined) =>
  ref === undefined
    ? undefined
    : input.projects.find((candidate) => sameProjectRef(candidate.ref, ref));

/** The open thread's project, which its pin and settings rows act on. */
function currentProject(input: PaletteContext): SidebarProject | undefined {
  return findProject(input, findThread(input, input.activeThread)?.groupProject);
}

/**
 * apps/web's useSortedProjectGroups then pickableProjectGroups: the sidebar's project order
 * (activity, or Manual's saved order), archived projects left out, pinned ones first.
 */
const pickerProjects = (input: PaletteContext): ReadonlyArray<SidebarProject> => {
  const sortOrder = input.projectSortOrder ?? "updated_at";
  const sorted = sortProjectsByActivity(
    sortOrder === "manual"
      ? inProjectOrder(input.projects, input.projectOrder ?? [])
      : input.projects,
    input.threads,
    sortOrder,
  );
  return pickableProjectGroups(
    sorted.map((project) => ({
      project,
      pinned: project.pinned === true,
      archived: project.archived === true,
    })),
  ).map(({ project }) => project);
};

function activeProject(input: PaletteContext): SidebarProject | undefined {
  return currentProject(input) ?? pickerProjects(input)[0];
}

/** The environment's own "No project" home, which the picker offers as its own row. */
const isScratch = (input: PaletteContext, project: SidebarProject) =>
  input.caps.scratchRoots.some(
    (scratch) =>
      scratch.environmentId === project.environmentId && isScratchProject(project, scratch.root),
  );

/** apps/web's project group label: a scratch project's default name shows translated. */
const projectTitleOf = (input: PaletteContext, project: SidebarProject) =>
  project.hasCustomTitle !== true && isScratch(input, project)
    ? input.m(msg("No project"))
    : project.title;

const projectTitleOrUndefined = (input: PaletteContext, project: SidebarProject | undefined) =>
  project === undefined ? undefined : projectTitleOf(input, project);

function projectThreadItems(input: PaletteContext, idPrefix: string): ReadonlyArray<PaletteItem> {
  return pickerProjects(input)
    .filter((project) => !isScratch(input, project))
    .map((project) => ({
      id: `${idPrefix}:${projectKey(project.ref)}`,
      label: project.title,
      description: project.workspaceRoot,
      descriptionBelow: true,
      // The path's tail, so a home folder's name does not match every project.
      searchDescription: projectSearchPathTerm(project.workspaceRoot),
      keywords: [`New thread in ${project.title}`, project.repoName ?? ""],
      action: { _tag: "CreateThread", project: project.ref },
      pin: projectGroupMembers(project).every((member) =>
        input.caps.projectOrganization.includes(member.environmentId),
      )
        ? {
            _tag: "Project",
            project: project.ref,
            name: project.title,
            pinned: project.pinned === true,
          }
        : undefined,
    }));
}

export const NEW_THREAD_NO_PROJECT_ID = "new-in:no-project";

/** apps/web's "New thread in..." rows: the current project first, each with its machine. */
function newThreadInItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const { m } = input;
  const current = activeProject(input)?.ref;
  const isCurrentProject = (ref: ScopedProjectRef) =>
    current !== undefined && sameProjectRef(ref, current);
  const rows = projectThreadItems(input, "new-in").map((row) => {
    const project =
      row.action._tag === "CreateThread" ? findProject(input, row.action.project) : null;
    // apps/web names the machine the thread opens on, which can be another checkout's.
    const target =
      project === null || project === undefined
        ? undefined
        : input.providerFallbacks?.find(
            ({ from }) =>
              from.environmentId === project.ref.environmentId &&
              from.projectId === project.ref.projectId,
          )?.to;
    const machine =
      target !== undefined
        ? environmentLabelOf(input, target.environmentId)
        : project?.environmentId === undefined
          ? m(msg({ context: "machine location" })`Local`)
          : (project.environmentLabel ?? m(msg({ context: "machine location" })`Remote`));
    const location = `${isolateRightToLeft(machine)} · ${row.description ?? ""}`;
    return project && isCurrentProject(project.ref)
      ? {
          ...row,
          description: `${m(msg({ context: "this project is the current one" })`Current`)} · ${location}`,
        }
      : { ...row, description: location };
  });
  const isCurrent = (row: PaletteItem) =>
    row.action._tag === "CreateThread" && isCurrentProject(row.action.project);
  const ordered = [...rows.filter(isCurrent), ...rows.filter((row) => !isCurrent(row))];
  if (input.caps.scratchEnvironmentId === null) return ordered;
  // apps/web's newThreadNoProjectIndex: after the pinned projects and the first other one.
  const pinned = ordered.filter(
    (row) =>
      row.action._tag === "CreateThread" && findProject(input, row.action.project)?.pinned === true,
  ).length;
  const at = Math.min(pinned + 1, ordered.length);
  return [
    ...ordered.slice(0, at),
    {
      id: NEW_THREAD_NO_PROJECT_ID,
      label: m(msg("No project")),
      ...input.keyed("chat.newWithoutProject"),
      keywords: ["no project", "without project", "none"],
      action: { _tag: "StartWithoutProject" },
    },
    ...ordered.slice(at),
  ];
}

/**
 * apps/web's ThreadProjectPicker: every project on the thread's machine is its own destination,
 * also when the sidebar groups some; its own project leads, then the one it was dropped on.
 */
function moveThreadItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const move = input.moveThread;
  if (move == null) return [];
  const { m } = input;
  const { thread } = move;
  const shell =
    move.projectId === null ? null : { projectId: move.projectId, worktreePath: move.worktreePath };
  const byRef = new Map(
    move.projects.map((project) => [projectKey(projectRefOf(project)), project]),
  );
  const entries = pickerProjects(input)
    .flatMap((group) =>
      projectGroupMembers(group).flatMap((ref) => {
        const project = byRef.get(projectKey(ref));
        if (
          project === undefined ||
          !isMoveThreadTarget(
            {
              id: project.id,
              environmentId: project.environmentId,
              archivedAt: project.archived === true ? "archived" : null,
            },
            thread.environmentId,
            shell,
          )
        ) {
          return [];
        }
        const canPin = projectGroupMembers(group).every((member) =>
          input.caps.projectOrganization.includes(member.environmentId),
        );
        return [{ project, group, canPin, isPreferred: project.id === move.projectId }];
      }),
    )
    .toSorted((left, right) => Number(right.isPreferred) - Number(left.isPreferred))
    .map((entry) => ({
      ...entry,
      isScratch: isScratch(input, sidebarProjectOf(entry.project)),
      pinned: entry.group.pinned === true,
    }));
  const environment = input.environments?.find((entry) => entry.id === thread.environmentId);
  const machine =
    environment !== undefined
      ? environmentLocationLabel(environment, m)
      : thread.environmentId === input.primaryEnvironmentId
        ? m(msg({ context: "machine location" })`Local`)
        : m(msg({ context: "machine location" })`Remote`);
  const rows = entries
    .filter((entry) => !entry.isScratch)
    .map(({ project, group, canPin, isPreferred }): PaletteItem => {
      const location = `${isolateRightToLeft(machine)} · ${project.workspaceRoot}`;
      return {
        id: `move-to:${projectKey(projectRefOf(project))}`,
        label: project.title,
        description: isPreferred
          ? `${m(msg({ context: "this project is the current one" })`Current`)} · ${location}`
          : location,
        descriptionBelow: true,
        searchDescription: projectSearchPathTerm(project.workspaceRoot),
        keywords: [machine],
        action: { _tag: "MoveThread", thread, projectId: project.id },
        pin: canPin
          ? {
              _tag: "Project",
              project: group.ref,
              name: group.title,
              pinned: group.pinned === true,
            }
          : undefined,
      };
    });
  const current = move.projects.find((project) => project.id === move.projectId);
  const withNoProject =
    current !== undefined && isScratch(input, sidebarProjectOf(current))
      ? rows
      : rows.toSpliced(noProjectIndex(entries), 0, {
          id: "move-to:no-project",
          label: m(msg("No project")),
          keywords: ["no project", "without project", "none"],
          action: { _tag: "MoveThread", thread, projectId: null },
        });
  const droppedFirst = (row: PaletteItem) =>
    row.action._tag === "MoveThread" &&
    move.droppedOn !== undefined &&
    row.action.projectId === move.droppedOn
      ? 0
      : 1;
  return withNoProject.toSorted((left, right) => droppedFirst(left) - droppedFirst(right));
}

/** apps/web's newThreadNoProjectIndex: where a pinned or current scratch home is, else after the pinned and one more. */
function noProjectIndex(
  entries: ReadonlyArray<{
    readonly isScratch: boolean;
    readonly pinned: boolean;
    readonly isPreferred: boolean;
  }>,
): number {
  const projects = entries.filter((entry) => !entry.isScratch);
  const scratchAt = entries.findIndex((entry) => entry.isScratch);
  const scratch = entries[scratchAt];
  if (scratch && (scratch.pinned || scratch.isPreferred)) {
    return entries.slice(0, scratchAt).filter((entry) => !entry.isScratch).length;
  }
  return Math.min(projects.filter((entry) => entry.pinned).length + 1, projects.length);
}

/** apps/web's enumerateCommandPaletteItems: the shown project rows take the jump keys in order. */
function withJumpKeys(input: PaletteContext, items: ReadonlyArray<PaletteItem>) {
  let index = 0;
  return items.map((item) => {
    if (item.action._tag !== "CreateThread") return item;
    const command = threadJumpCommandForIndex(index++);
    if (command !== null) return { ...item, ...input.keyed(command) };
    const { command: _command, shortcut: _shortcut, ...rest } = item;
    return rest;
  });
}

const currentLabel = (m: M) => m(msg({ context: "the theme or mode in use now" })`Current`);

function themeItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const current =
    input.currentThemeId === undefined ? input.palette : (input.currentThemeId ?? "default");
  const builtIn = THEME_PALETTE_OPTIONS.map((option): PaletteItem => ({
    id: `palette:${option.id}`,
    label: option.label,
    ...(option.id === current ? { trailing: currentLabel(input.m) } : {}),
    keywords: ["theme", "appearance"],
    action: { _tag: "SelectPalette", palette: option.id },
  }));
  const listed = new Set<string>(THEME_PALETTE_OPTIONS.map((option) => option.id));
  const installed = (input.themes ?? [])
    .filter((theme) => !listed.has(theme.id))
    .map((theme): PaletteItem => {
      const half = theme.modes.length === 1 ? theme.modes[0]! : null;
      return {
        id: `palette:${theme.id}`,
        label: theme.label,
        ...(half === null
          ? {}
          : {
              description:
                half === "light" ? input.m(msg("For light mode")) : input.m(msg("For dark mode")),
            }),
        ...(theme.id === current ? { trailing: currentLabel(input.m) } : {}),
        keywords: ["theme", "appearance"],
        action: { _tag: "SelectInstalledTheme", themeId: theme.id, half },
      };
    });
  return [...builtIn, ...installed];
}

function appearanceItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const modes = [
    { theme: "system", label: input.m(msg("System")) },
    { theme: "light", label: input.m(msg("Light")) },
    { theme: "dark", label: input.m(msg("Dark")) },
  ] as const;
  return modes.map(({ theme, label }) => ({
    id: `appearance:${theme}`,
    label,
    ...(theme === input.themeMode ? { trailing: currentLabel(input.m) } : {}),
    keywords: ["appearance", "mode"],
    action: { _tag: "SelectTheme", theme } as const,
  }));
}

function menuItemToPalette(
  input: PaletteContext,
  thread: ScopedThreadRef,
  item: SidebarMenuItem,
  parentDisabled: boolean,
): PaletteItem {
  const disabled = parentDisabled || item.disabled === true;
  // apps/web: toggling an unread thread marks it read, so Mark unread shows no shortcut then.
  const shown = item.id === "mark-unread" ? findThread(input, thread) : undefined;
  const unread = shown !== undefined && isUnreadThread(shown);
  const command = unread ? undefined : THREAD_ACTION_SHORTCUTS[item.id];
  return {
    id: `thread-action:${item.id}`,
    label: item.label,
    ...(item.icon ? { menuIcon: item.icon } : {}),
    ...(item.detail ? { description: item.detail } : {}),
    ...(item.checked === true ? { checked: true } : {}),
    ...(command === undefined ? {} : input.keyed(command)),
    keywords: ["current thread"],
    disabled,
    action: item.children
      ? { _tag: "Submenu", submenu: `thread:${item.id}` }
      : { _tag: "ThreadAction", thread, action: item.id },
  };
}

/** apps/web's joinableGroups: each listed group the thread is not in, by name. */
function joinableGroups(
  threads: ReadonlyArray<SidebarThread>,
  thread: SidebarThread,
): ReadonlyArray<ThreadGroup> {
  return joinableThreadGroups(threads).filter((group) => group.id !== thread.group?.id);
}

function currentThreadMenu(input: PaletteContext): ReadonlyArray<SidebarMenuItem> {
  const thread = findThread(input, input.activeThread);
  if (!thread) return [];
  return buildThreadMenuItems(
    {
      branch: thread.branch,
      isPinned: thread.pinned === true,
      isSettled: thread.settled === true,
      isSnoozed: isSnoozedNow(thread, input.now),
      canSnoozeNow: canSnoozeNow(thread, input.now),
      autoSettleEnabled: thread.autoSettleDisabled !== true,
      isRegeneratingTitle: thread.titleRegenerating === true,
      isRunning: isThreadActiveStatus(thread.status),
      hasCompletedRun: thread.latestRunCompletedAt != null,
      canRename: false,
      snoozePresets: currentSnoozePresets(new Date(input.now), input.m),
      canMoveWorkspace: input.workspaceMovesAvailable === true && thread.handoffActive !== true,
      canContinueElsewhere: input.caps.threadMoves && thread.handoffActive !== true,
      ...(input.threadGroupEnvironments?.includes(thread.environmentId) === true
        ? { grouped: thread.group !== undefined, groups: joinableGroups(input.threads, thread) }
        : {}),
    },
    input.m,
  ).filter(
    (item) => item.id !== "rename" && item.id !== "project-settings" && item.id !== "copy-thread",
  );
}

function currentThreadItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const thread = input.activeThread;
  if (thread === null) return [];
  return currentThreadMenu(input).map((item) => menuItemToPalette(input, thread, item, false));
}

/** A right-panel tab's copy row as App resolves it from the saved panel. */
export interface PanelCopyRow {
  readonly title: string;
  readonly description: string;
  readonly keywords: ReadonlyArray<string>;
}

/**
 * apps/web's copy-reference row: the right panel's tab in front when it has its own link, path,
 * commit or thread; else the open thread's PR link when it has one, else the thread. With no
 * thread (the Pull Requests and Issues pages) only the panel's own link has a row.
 */
export function copyReferenceItem(
  thread: SidebarThread | undefined,
  input: Pick<PaletteContext, "m" | "keyed" | "panelCopy">,
): PaletteItem | null {
  const { m } = input;
  const panel = input.panelCopy ?? null;
  if (panel !== null) {
    return {
      id: "action:copy-thread-reference",
      label: panel.title,
      description: panel.description,
      ...input.keyed("thread.copyReference"),
      keywords: [...panel.keywords],
      action: { _tag: "CopyPanelReference" },
    };
  }
  if (thread === undefined) return null;
  const url = currentPullRequestUrl(thread);
  const target =
    url === null
      ? threadCopyTarget(threadChipCopyTarget(thread.ref, thread.title, HOSTED_APP_URL, m), m)
      : pullRequestCopyTarget(url, m);
  return {
    id: "action:copy-thread-reference",
    label: target.paletteTitle,
    description: url === null ? thread.title : target.description,
    ...input.keyed("thread.copyReference"),
    keywords: [...target.keywords],
    action: { _tag: "CopyReference", target },
  };
}

/** apps/web: Mod+C on a highlighted thread row copies that thread's link. */
export function highlightedThreadCopyItem(
  item: PaletteItem | undefined,
  m: PaletteContext["m"],
): PaletteItem | null {
  const thread = item?.thread;
  if (thread === undefined) return null;
  const target = threadCopyTarget(
    threadChipCopyTarget(thread.ref, thread.title, HOSTED_APP_URL, m),
    m,
  );
  return {
    id: "action:copy-highlighted-thread",
    label: target.paletteTitle,
    keywords: [],
    action: { _tag: "CopyReference", target },
  };
}

/** The thread menu's Copy link, kept findable when the copy-reference row copies something else. */
function copyThreadLinkItem(
  thread: SidebarThread,
  input: Pick<PaletteContext, "m" | "panelCopy">,
): PaletteItem | null {
  if ((input.panelCopy ?? null) === null && currentPullRequestUrl(thread) === null) return null;
  const target = threadCopyTarget(
    threadChipCopyTarget(thread.ref, thread.title, HOSTED_APP_URL, input.m),
    input.m,
  );
  return {
    id: "action:copy-thread-link",
    label: target.paletteTitle,
    description: thread.title,
    keywords: [...target.keywords],
    action: { _tag: "CopyReference", target },
  };
}

/** apps/web's rows about the open thread that come before its context-menu actions. */
function currentThreadLeadItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const thread = findThread(input, input.activeThread);
  if (!thread) {
    const pageCopy = copyReferenceItem(undefined, input);
    return pageCopy === null ? [] : [pageCopy];
  }
  const project = findProject(input, thread.groupProject);
  const links = input.promptLinks ?? null;
  return [
    links !== null && {
      id: "action:copy-prompt-link",
      label: input.m(msg("Copy prompt link")),
      keywords: ["copy", "share", "prompt", "link"],
      action: { _tag: "CopyPromptLink", link: links.plain },
    },
    links?.withContext != null && {
      id: "action:copy-prompt-link-with-context",
      label: input.m(msg("Copy prompt link with repo and model")),
      keywords: ["copy", "share", "prompt", "link", "repository", "model"],
      action: { _tag: "CopyPromptLink", link: links.withContext },
    },
    copyReferenceItem(thread, input) ?? false,
    copyThreadLinkItem(thread, input) ?? false,
    input.linkPullRequestAvailable === true && {
      id: "action:link-pull-request",
      label: input.m(msg("Link pull request to thread")),
      keywords: ["link", "pull request", "pr", "merge request", "mr", "attach", "stack"],
      action: { _tag: "LinkPullRequest", thread: thread.ref },
    },
    input.linkPullRequestAvailable === true && {
      id: "action:open-thread-pull-requests",
      label: input.m(msg("Show linked items")),
      keywords: ["pull requests", "merge requests", "issues", "linked", "stack", "prs", "mrs"],
      disabled: (thread.pullRequests?.length ?? 0) === 0 && (thread.issues?.length ?? 0) === 0,
      action: { _tag: "ShowLinkedItems", thread: thread.ref },
    },
    {
      id: "action:open-thread-subagents",
      label: input.m(msg("Show subagents")),
      keywords: ["subagents", "agents", "lineage", "delegated", "children", "panel"],
      disabled: input.activeThreadHasSubagents !== true,
      action: { _tag: "ShowSubagents", thread: thread.ref },
    },
    input.caps.guestSharing && {
      id: "action:share-thread-with-guest",
      label: input.m(msg("Share with guest")),
      keywords: ["share", "guest", "invite", "link", "teammate"],
      action: { _tag: "ShareWithGuest", thread: thread.ref },
    },
    {
      id: "action:restart-agent-session",
      label: input.m(msg("Restart agent session")),
      keywords: ["restart", "reset", "reload", "agent", "session", "skills", "plugins", "mcp"],
      action: {
        _tag: "RestartAgentSession",
        environmentId: thread.environmentId,
        threadId: thread.id,
        instanceId: thread.provider,
        cwd: thread.worktreePath ?? project?.workspaceRoot ?? "",
      },
    },
  ].filter((item): item is PaletteItem => item !== false);
}

/** apps/web's Actions rows, in its order, with the open thread's rows after find. */
function actionItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const { m, caps } = input;
  const project = activeProject(input);
  const current = currentProject(input);
  const hasProjects = input.projects.length > 0;
  const pinnable =
    current !== undefined &&
    projectGroupMembers(current).every((member) =>
      caps.projectOrganization.includes(member.environmentId),
    );
  const newProjectEnvironments = newProjectEnvironmentsOf(input);
  const newProjectDefault = newProjectEnvironments.toSorted(
    (left, right) =>
      Number(right.primary) - Number(left.primary) ||
      left.label.localeCompare(right.label) ||
      left.id.localeCompare(right.id),
  )[0];
  const wslEnvironment = sortedEnvironments(input).find((environment) => environment.wsl === true);
  const rows: ReadonlyArray<PaletteItem | false> = [
    hasProjects &&
      project !== undefined && {
        id: "action:new-thread",
        label: m(msg`New thread in ${{ project: projectTitleOf(input, project) }}`),
        strong: projectTitleOf(input, project),
        ...input.keyed("chat.newLocal"),
        keywords: ["new thread", "chat", "create", "draft"],
        action: { _tag: "CreateThread", project: project.ref },
      },
    hasProjects && {
      id: "action:new-thread-in",
      label: m(msg("New thread in...")),
      keywords: ["new thread", "project", "pick", "choose", "select"],
      action: { _tag: "Submenu", submenu: "new-thread-in" },
    },
    caps.scratchEnvironmentId !== null && {
      id: "action:new-thread-without-project",
      label: m(msg("New thread without a project")),
      ...input.keyed("chat.newWithoutProject"),
      keywords: ["new thread", "no project", "without project", "none", "chat"],
      action: { _tag: "StartWithoutProject" },
    },
    input.triageAvailable === true && {
      id: "action:triage",
      label: m(msg("Triage an issue")),
      description: m(msg("An agent investigates a T3 Code problem and helps file an issue")),
      keywords: ["triage", "bug", "issue", "report", "broken", "debug", "help", "support"],
      action: { _tag: "StartTriage" },
    },
    input.customFrontend != null && {
      id: "action:custom-frontend",
      label: m(msg("Custom frontend")),
      keywords: ["custom frontend", "development server", "build folder", "fork", "bundled"],
      action: { _tag: "Submenu", submenu: CUSTOM_FRONTEND_SUBMENU },
    },
    input.activeThread !== null &&
      caps.threadFind && {
        id: "action:find-current-thread",
        label: m(msg("Find in current thread")),
        ...input.keyed("chat.find"),
        keywords: ["find", "search", "messages", "plans"],
        action: { _tag: "FindInThread" },
      },
    input.activeThread !== null &&
      input.previewInFront === true && {
        id: "action:find-in-browser-page",
        label: m(msg("Find on page in browser")),
        // Its binding applies only while the browser has focus, which the palette takes.
        ...input.keyed("preview.find", "previewFocus"),
        keywords: ["find", "search", "browser", "preview", "page"],
        action: { _tag: "FindInPreview" },
      },
    portForwardsShown(input) && {
      id: "action:port-forwards",
      label: m(msg("Forwarded ports")),
      keywords: ["forward port", "port forwarding", "forwarded ports", "ports", "tunnel"],
      action: { _tag: "Submenu", submenu: PORT_FORWARDS_SUBMENU },
    },
    ...currentThreadLeadItems(input),
    ...currentThreadItems(input),
    {
      id: "action:open-file-picker",
      label: m(msg("Go to file")),
      ...input.keyed("filePicker.toggle"),
      keywords: ["go to file", "open file", "file picker", "find file", "quick open"],
      action: { _tag: "Submenu", submenu: "files" },
    },
    {
      id: "action:search-project-contents",
      label: m(msg("Search project contents")),
      ...input.keyed("projectSearch.toggle"),
      keywords: ["search project", "find in files", "grep", "content search", "text search"],
      action: { _tag: "Submenu", submenu: "contents" },
    },
    newProjectEnvironments.length > 0 && {
      id: "action:new-project",
      label: m(msg("New project")),
      keywords: ["new project", "create project", "empty", "repository", "repo", "git init"],
      // apps/web opens on the primary, else the first by name; its rows switch the machine.
      action: {
        _tag: "EnterInput",
        mode: "new-project",
        ...(newProjectDefault?.primary === false ? { environmentId: newProjectDefault.id } : {}),
      },
    },
    {
      id: "action:add-project",
      label: m(msg("Add project")),
      keywords: [
        "add project",
        "folder",
        "directory",
        "browse",
        "clone",
        "remote",
        "repository",
        "repo",
        "git",
        "github",
        "url",
        "environment",
      ],
      action: { _tag: "Submenu", submenu: "add-project" },
    },
    wslEnvironment !== undefined && {
      id: "action:add-project:wsl-folder",
      label: m(msg("Open WSL folder")),
      description: wslEnvironment.label,
      keywords: ["add project", "open", "wsl", "linux", "folder", "directory"],
      action: {
        _tag: "EnterInput",
        mode: "add-project-path",
        ...(wslEnvironment.primary ? {} : { environmentId: wslEnvironment.id }),
      },
    },
    input.boringSidebar !== null &&
      input.boringSidebar !== undefined && {
        id: "action:toggle-boring-sidebar",
        label: input.boringSidebar
          ? m(msg("Turn off boring sidebar"))
          : m(msg("Turn on boring sidebar")),
        keywords: [
          "toggle boring sidebar",
          "group by project",
          "project folders",
          m(msg("Boring sidebar (group by project)")),
        ],
        action: { _tag: "SetBoringSidebar", enabled: !input.boringSidebar },
      },
    {
      id: "action:theme",
      label: m(msg("Change theme")),
      ...input.keyed("theme.select"),
      keywords: ["change theme", "appearance", "colors", "palette"],
      action: { _tag: "Submenu", submenu: "theme" },
    },
    {
      id: "action:appearance",
      label: m(msg("Change appearance")),
      ...input.keyed("appearance.cycle"),
      keywords: ["change appearance", "light", "dark", "system", "mode", "toggle"],
      action: { _tag: "Submenu", submenu: "appearance" },
    },
    {
      id: "action:theme-editor",
      label: m(msg("Toggle theme editor")),
      ...input.keyed("themeEditor.toggle"),
      keywords: ["theme", "appearance", "colors", "palette", "customize"],
      action: { _tag: "OpenSettingsSection", section: "appearance", targetId: "theme-editor" },
    },
    caps.pullRequests && {
      id: "action:pull-requests",
      label: m(msg("Open pull requests")),
      keywords: ["pull requests", "prs", "pr", "github", "review", "merge", "branch"],
      action: { _tag: "Navigate", target: "pull-requests" },
    },
    caps.issues && {
      id: "action:issues",
      label: m(msg("Open issues")),
      keywords: ["issues", "issue", "bugs", "tracker", "github", "triage"],
      action: { _tag: "Navigate", target: "issues" },
    },
    {
      id: "action:use-in-another-app",
      label: m(msg("Use T3 Code in another app (MCP)")),
      keywords: [
        "mcp",
        "connector",
        "another app",
        "poke",
        "claude",
        "chatgpt",
        "grok",
        "muse",
        "instinct",
        "openclaw",
        "hermes",
      ],
      action: {
        _tag: "OpenUseInAnotherApp",
        environmentId: input.activeThread?.environmentId ?? null,
      },
    },
    caps.workflows && {
      id: "action:workflows",
      label: m(msg("Open workflows")),
      keywords: ["workflows", "workflow", "runs", "automation", "definitions", "schedule"],
      action: { _tag: "Navigate", target: "workflows" },
    },
    {
      id: "action:usage",
      label: m(msg("Open usage")),
      ...input.keyed("usage.open"),
      keywords: ["usage", "use", "tokens", "cost", "spend", "limits", "stats", "analytics"],
      action: { _tag: "Navigate", target: "usage" },
    },
    {
      id: "action:wrapped",
      label: m(msg("Open Wrapped 2026")),
      keywords: ["wrapped", "year", "recap", "review", "2026", "stats", "share"],
      action: { _tag: "Navigate", target: "wrapped" },
    },
    ...([false, true] as const).map((backward): PaletteItem => {
      const label = backward
        ? m(msg("Focus Previous Workspace Area"))
        : m(msg("Focus Next Workspace Area"));
      return {
        id: `action:workspace-focus:${backward ? -1 : 1}`,
        label,
        ...input.keyed(backward ? "workspace.focusPrevious" : "workspace.focusNext"),
        keywords: [label, "accessibility", "navigation", "focus", "F6"],
        action: { _tag: "FocusWorkspaceArea", backward },
      };
    }),
    {
      id: "action:settings",
      label: m(msg("Open settings")),
      keywords: ["settings", "preferences", "configuration", "keybindings"],
      action: { _tag: "OpenSettings" },
    },
    current !== undefined &&
      pinnable && {
        id: "action:project-pin",
        label: current.pinned === true ? m(msg("Unpin project")) : m(msg("Pin project")),
        description: projectTitleOf(input, current),
        keywords: ["pin", "unpin", "project", "favorite"],
        action: {
          _tag: "Operation",
          operation: SidebarOperation.PinProject({
            project: current.ref,
            members: projectGroupMembers(current),
            pinned: current.pinned !== true,
          }),
        },
      },
    project !== undefined && {
      id: "action:project-settings",
      label: m(msg("Project settings")),
      description: projectTitleOf(input, project),
      keywords: [
        "project",
        "settings",
        "name",
        "icon",
        "scripts",
        "model",
        "workspace",
        "grouping",
        "checkout",
        "remove",
        "t3.json",
      ],
      action: { _tag: "OpenProjectSettings", project: project.ref },
    },
  ];
  return rows.filter((row): row is PaletteItem => row !== false);
}

/** A "Project: …" hint already names the project; machines show only when there are several. */
function threadRowContext(
  input: PaletteContext,
  thread: SidebarThread,
  hintText: string | null,
): string | undefined {
  const machine =
    (input.environments?.length ?? 0) > 1
      ? (input.environments?.find((entry) => entry.id === thread.ref.environmentId)?.label ??
        thread.environmentLabel)
      : undefined;
  const context = [projectTitleOrUndefined(input, findProject(input, thread.groupProject)), machine]
    .filter((part): part is string => !!part && part !== hintText)
    .map(isolateRightToLeft)
    .join(" · ");
  return context.length > 0 ? context : undefined;
}

function threadItem(input: PaletteContext, thread: SidebarThread, group: string): PaletteItem {
  const project = findProject(input, thread.groupProject);
  const age = threadActivityTimestamp(thread);
  const ageLabel = age === null ? "" : formatRelativeTimeLabel(age, input.m, Date.parse(input.now));
  const status =
    group === "archived"
      ? input.m(msg({ context: "thread state" })`Archived`)
      : thread.settled === true
        ? input.m(msg({ context: "thread status" })`Settled`)
        : null;
  // apps/web's ThreadCommandSubtitle: project · machine · branch, then the PR and the age.
  const lead = [projectTitleOrUndefined(input, project), thread.environmentLabel].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  const branch = thread.branch?.trim() || null;
  const meta = branch === null ? lead : [...lead, branch];
  // apps/web matches the machine's location label, with two or more machines saved.
  const searchEnvironment =
    (input.environmentCount ?? input.environments?.length ?? 0) > 1
      ? environmentLocation(input, thread)
      : undefined;
  const statusPill = threadStatusPill(thread, input.m);
  const trailing = [
    status,
    thread.pullRequest ? `#${thread.pullRequest.number}` : null,
    ageLabel.length > 0 ? ageLabel : null,
  ].filter((part): part is string => part !== null);
  return {
    id: `${group}:${threadKey(thread.ref)}`,
    label: thread.title,
    description: meta.join(" · "),
    subtitle: {
      project,
      projectTitle: projectTitleOrUndefined(input, project)?.trim() || null,
      environment: environmentLocation(input, thread),
      branch,
      worktree: (thread.worktreePath?.trim() ?? "").length > 0,
      current: sameThreadRef(thread.ref, input.activeThread),
    },
    ...(statusPill === null ? {} : { status: statusPill }),
    ...(trailing.length > 0 ? { trailing: trailing.join(" · ") } : {}),
    // Last in its group: picking the thread already open does nothing.
    ...(sameThreadRef(thread.ref, input.activeThread) ? { secondary: true } : {}),
    keywords: [],
    thread,
    ...(project ? { projectTitle: projectTitleOf(input, project) } : {}),
    ...(project && !isScratch(input, project) ? { searchProjectTitle: project.title } : {}),
    ...(searchEnvironment === undefined ? {} : { searchEnvironmentLabel: searchEnvironment }),
    action: { _tag: "SelectThread", thread: thread.ref },
  };
}

function recentThreadItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  return input.threads
    .filter((thread) => thread.settled !== true && !sameThreadRef(thread.ref, input.activeThread))
    .toSorted((a, b) =>
      (threadActivityTimestamp(b) ?? "").localeCompare(threadActivityTimestamp(a) ?? ""),
    )
    .slice(0, RECENT_THREAD_LIMIT)
    .map((thread) => threadItem(input, thread, "recent"));
}

/**
 * apps/web's buildNestedSearchItems: the options of each root submenu, named "Parent: Option",
 * so "grove" finds "Change theme: Grove" without opening the submenu first.
 */
function nestedSearchItems(
  input: PaletteContext,
  items: ReadonlyArray<PaletteItem>,
  query: string,
): ReadonlyArray<PaletteItem> {
  const topLevel = new Set(items.map((item) => item.label));
  return items.flatMap((parent) => {
    if (parent.action._tag !== "Submenu" || isSearchSubmenu(parent.action.submenu)) return [];
    const stem = parent.label.replace(/(\.\.\.|…)$/u, "");
    // A query that only names the submenu ("new thread in") wants the submenu row itself.
    if (foldSearchQuery(stem).startsWith(query)) return [];
    const prefix = stem === parent.label ? `${stem}: ` : `${stem.trimEnd()} `;
    return submenuGroups(input, parent.action.submenu).flatMap((group) =>
      group.items.flatMap((child): ReadonlyArray<PaletteItem> => {
        if (child.action._tag === "Submenu") return [];
        const label = `${prefix}${child.label}`;
        if (topLevel.has(label)) return [];
        // Only the combined title: child keywords like "theme" would list every theme.
        const { description: _description, thread: _thread, strong: _strong, ...rest } = child;
        return [{ ...rest, id: `suggestion:${child.id}`, label, keywords: [] }];
      }),
    );
  });
}

/** A clone host the add-project sources offer, and whether it's ready to use. */
export interface PaletteRemoteSource {
  readonly source: AddProjectRemoteSource;
  readonly ready: boolean;
  readonly hint: string | null;
}

/**
 * apps/web's add-project clone sources: a Git URL, then every offered host, ready ones first and
 * each set by name. A host the discovery hasn't reported yet needs setup, as in apps/web.
 */
export function addProjectRemoteSources(
  discovery: SourceControlDiscoveryResult | null,
  offered: OfferedSourceControlProviders | undefined,
  resolve: M = mSource,
): ReadonlyArray<PaletteRemoteSource> {
  const readiness = buildAddProjectRemoteSourceReadiness(discovery, resolve);
  return (["url", ...sortAddProjectProviderSources(readiness, offered)] as const).map((source) => ({
    source,
    ...readiness(source),
  }));
}

/** apps/web's add-project sources for one machine: a new project, a folder, or a clone. */
function addProjectSourceGroups(
  input: PaletteContext,
  environmentId: EnvironmentId,
  primary: boolean,
): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  const on = primary ? {} : { environmentId };
  const remote = input.remoteSources ?? addProjectRemoteSources(null, undefined, m);
  const items: Array<PaletteItem> = [
    {
      id: "add:local",
      label: m(msg("Local folder")),
      description: m(msg("Browse a folder on disk")),
      keywords: ["local", "folder", "directory", "browse"],
      action: { _tag: "EnterInput", mode: "add-project-path", ...on },
    },
  ];
  if (input.caps.newProjects.includes(environmentId)) {
    items.unshift({
      id: "add:new",
      label: m(msg("New project")),
      description: m(msg("Start a new Git repository from a name")),
      keywords: ["new project", "create", "empty", "repository", "git init"],
      action: { _tag: "EnterInput", mode: "new-project", ...on },
    });
  }
  for (const { source, ready, hint } of remote) {
    const label = addProjectRemoteSourceLabel(source, m);
    items.push({
      id: ready ? `add:${source}` : `add:${source}:not-ready`,
      label: source === "url" ? m(msg("Git URL")) : m(msg`${{ source: label }} repository`),
      description:
        source === "url"
          ? m(msg("Clone from a remote URL"))
          : m(
              msg`Clone ${{ source: label }} ${{ hint: addProjectRemoteSourcePathHint(source, m) }}`,
            ),
      keywords: ["clone", "remote", "repository", "repo", "git", label],
      ...(ready
        ? {
            action:
              source === "url"
                ? { _tag: "EnterInput", mode: "clone-url", ...on }
                : { _tag: "EnterInput", mode: "clone-repository", provider: source, ...on },
          }
        : {
            // apps/web's Setup Required button: the host's settings, since it can't clone yet.
            action: { _tag: "OpenSettingsSection", section: "source-control" },
            setupRequired:
              hint ??
              m(msg("Open Settings -> Source control & issues to configure this provider.")),
          }),
    });
  }
  return [{ id: "sources", label: m(msg("Sources")), items }];
}

const isSearchSubmenu = (submenu: string) => submenu === "files" || submenu === "contents";

/** The connected environments, this device first, as apps/web orders its environment picker. */
// apps/web's add-project environment order: pinned first, then the primary, then by name.
function sortedEnvironments(
  input: Pick<PaletteContext, "environments" | "heldEnvironmentOrder">,
): ReadonlyArray<PaletteEnvironment> {
  const held = input.heldEnvironmentOrder ?? [];
  const heldIndex = (environment: PaletteEnvironment) => {
    const index = held.indexOf(environment.id);
    return index === -1 ? held.length : index;
  };
  return (input.environments ?? []).toSorted(
    (left, right) =>
      heldIndex(left) - heldIndex(right) ||
      Number(right.pinned === true) - Number(left.pinned === true) ||
      Number(right.primary) - Number(left.primary) ||
      left.label.localeCompare(right.label) ||
      left.id.localeCompare(right.id),
  );
}

export const newProjectEnvironmentsOf = (
  input: Pick<PaletteContext, "environments" | "heldEnvironmentOrder" | "caps">,
) =>
  sortedEnvironments(input).filter((environment) =>
    input.caps.newProjects.includes(environment.id),
  );

/** apps/web's environment row: this device, or the environment's id under its name. */
function environmentItem(
  input: PaletteContext,
  environment: PaletteEnvironment,
  id: string,
  action: PaletteAction,
): PaletteItem {
  return {
    id,
    label: environment.label,
    description: environment.primary ? input.m(msg("This device")) : environment.id,
    keywords: [environment.id, environment.primary ? "this device" : ""],
    action,
    pin: {
      _tag: "Environment",
      environmentId: environment.id,
      name: environment.label,
      pinned: environment.pinned === true,
    },
  };
}

const PORT_FORWARDS_SUBMENU = "port-forwards";
const PORT_FORWARD_SUBMENU_PREFIX = "port-forward:";

const portForwardsShown = (input: PaletteContext) =>
  input.portForwards !== undefined &&
  (input.portForwards.forwards.length > 0 || input.portForwards.sources.length > 0);

const portForwardSubmenu = (forward: PalettePortForward) =>
  `${PORT_FORWARD_SUBMENU_PREFIX}${forward.environmentId}:${forward.remotePort}`;

const environmentLabelOf = (input: PaletteContext, environmentId: EnvironmentId) =>
  input.environments?.find((environment) => environment.id === environmentId)?.label ??
  environmentId;

const parsePort = (query: string) => {
  const trimmed = query.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65_535 ? port : null;
};

/** apps/web's useCommandPalettePortForwardItem: each forward, then ports to forward. */
function portForwardGroups(input: PaletteContext): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  const state = input.portForwards;
  if (state === undefined) return [];
  const forwarded = (environmentId: EnvironmentId, port: number) =>
    state.forwards.some(
      (forward) => forward.environmentId === environmentId && forward.remotePort === port,
    );
  const start: Array<PaletteItem> = [];
  for (const server of state.threadServers) {
    if (forwarded(server.environmentId, server.port)) continue;
    start.push({
      id: `port-forward:start:${server.environmentId}:${server.port}`,
      label: m(msg`Forward localhost:${{ port: server.port }}`),
      description: [environmentLabelOf(input, server.environmentId), server.processName]
        .filter(Boolean)
        .join(" · "),
      keywords: [String(server.port), server.processName ?? "", "forward"],
      action: { _tag: "ForwardPort", environmentId: server.environmentId, port: server.port },
    });
  }
  const typed = parsePort(input.query);
  if (typed !== null) {
    for (const source of state.sources) {
      const id = `port-forward:start:${source.id}:${typed}`;
      if (forwarded(source.id, typed) || start.some((item) => item.id === id)) continue;
      start.push({
        id,
        label: m(msg`Forward port ${{ port: typed }} from ${{ environment: source.label }}`),
        keywords: [String(typed), "forward"],
        action: { _tag: "ForwardPort", environmentId: source.id, port: typed },
      });
    }
  }
  if (start.length === 0 && state.sources.length > 0) {
    start.push({
      id: "port-forward:hint",
      label: m(msg("Type a port number to forward it")),
      keywords: [],
      action: { _tag: "Submenu", submenu: PORT_FORWARDS_SUBMENU },
      disabled: true,
    });
  }
  return [
    {
      id: "port-forwards:forwarded",
      label: m(msg("Forwarded")),
      items: state.forwards.map((forward) => {
        const address = `localhost:${forward.localPort}`;
        const environment = environmentLabelOf(input, forward.environmentId);
        return {
          id: `port-forward:${forward.environmentId}:${forward.remotePort}`,
          label: address,
          description: m(msg`Port ${{ port: forward.remotePort }} on ${{ environment }}`),
          keywords: [address, String(forward.remotePort), environment, "forwarded port"],
          action: { _tag: "Submenu", submenu: portForwardSubmenu(forward) },
        };
      }),
    },
    { id: "port-forwards:start", label: m(msg("Forward a port")), items: start },
  ];
}

/** One forward's actions: open it, copy its address, or stop forwarding. */
function portForwardActionGroups(
  input: PaletteContext,
  submenu: string,
): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  const forward = input.portForwards?.forwards.find(
    (candidate) => portForwardSubmenu(candidate) === submenu,
  );
  if (forward === undefined) return [];
  return [
    {
      id: "port-forward-actions",
      label: `localhost:${forward.localPort}`,
      items: [
        {
          id: "port-forward:open",
          label: m(msg("Open in browser")),
          keywords: ["open", "browser"],
          action: { _tag: "OpenExternalUrl", url: forward.url },
        },
        {
          id: "port-forward:copy",
          label: m(msg("Copy address")),
          keywords: ["copy", "address", "url"],
          action: {
            _tag: "Operation",
            operation: SidebarOperation.CopyText({ text: forward.url }),
          },
        },
        {
          id: "port-forward:stop",
          label: m(msg("Stop forwarding")),
          keywords: ["stop", "remove", "close"],
          action: {
            _tag: "StopPortForward",
            environmentId: forward.environmentId,
            port: forward.remotePort,
          },
        },
      ],
    },
  ];
}

/** apps/web's resolveAddProjectEntry: connect one, pick one, or go straight to the sources. */
function addProjectGroups(input: PaletteContext): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  const environments = sortedEnvironments(input);
  const only = environments[0];
  if (only === undefined) {
    return [
      {
        id: "add-project-entry",
        label: "",
        items: [
          {
            id: "action:add-project:connect-environment",
            label: m(msg("Connect an environment")),
            description: m(msg("No connected environment can add a project")),
            keywords: ["connect", "environment", "connection", "settings"],
            action: { _tag: "OpenSettingsSection", section: "connections" },
          },
        ],
      },
    ];
  }
  if (environments.length === 1) return addProjectSourceGroups(input, only.id, only.primary);
  return [
    {
      id: "environments",
      label: m(msg("Environments")),
      items: environments.map((environment) =>
        environmentItem(input, environment, `add-project:${environment.id}`, {
          _tag: "Submenu",
          submenu: `add-project:${environment.id}`,
        }),
      ),
    },
  ];
}

function submenuGroups(input: PaletteContext, submenu: string): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  switch (submenu) {
    case "new-thread-in":
      return [
        {
          id: "projects",
          label: m(msg("Projects")),
          items: withJumpKeys(input, newThreadInItems(input)),
        },
      ];
    case MOVE_THREAD_SUBMENU: {
      const items = moveThreadItems(input);
      return items.length === 0 ? [] : [{ id: "projects", label: m(msg("Projects")), items }];
    }
    case "add-project":
      return addProjectGroups(input);
    case "theme":
      return [{ id: "themes", label: m(msg("Change theme")), items: themeItems(input) }];
    case "appearance":
      return [
        { id: "appearance", label: m(msg("Change appearance")), items: appearanceItems(input) },
      ];
    case PORT_FORWARDS_SUBMENU:
      return portForwardGroups(input);
    case CUSTOM_FRONTEND_SUBMENU:
      return input.customFrontend == null
        ? []
        : [
            {
              id: CUSTOM_FRONTEND_SUBMENU,
              label: m(msg("Custom frontend")),
              items: [
                {
                  id: "custom-frontend:use",
                  label: m(msg("Configure…")),
                  keywords: ["configure", "use", "choose", "development server", "build folder"],
                  action: { _tag: "SwitchFrontend", restore: false },
                },
                {
                  id: "custom-frontend:restore",
                  label: m(msg("Restore bundled frontend")),
                  keywords: ["restore", "bundled", "default", "reset"],
                  disabled: !input.customFrontend.running,
                  action: { _tag: "SwitchFrontend", restore: true },
                },
              ],
            },
          ];
    default: {
      if (submenu.startsWith(PORT_FORWARD_SUBMENU_PREFIX))
        return portForwardActionGroups(input, submenu);
      if (submenu.startsWith("add-project:")) {
        const id = submenu.slice("add-project:".length);
        const environment = input.environments?.find((candidate) => candidate.id === id);
        return environment
          ? addProjectSourceGroups(input, environment.id, environment.primary)
          : [];
      }
      if (!submenu.startsWith("thread:")) return [];
      const thread = input.activeThread;
      const parent = currentThreadMenu(input).find((item) => `thread:${item.id}` === submenu);
      if (thread === null || !parent?.children) return [];
      return [
        {
          id: submenu,
          label: parent.label,
          items: parent.children.map((child) =>
            menuItemToPalette(input, thread, child, parent.disabled === true),
          ),
        },
      ];
    }
  }
}

export function submenuTitle(submenu: string | null, resolve: M = mSource): string | null {
  switch (submenu) {
    case null:
      return null;
    case "new-thread-in":
      return resolve(msg("New thread in..."));
    case MOVE_THREAD_SUBMENU:
      return resolve(msg("Move to project…"));
    case "add-project":
      return resolve(msg("Add project"));
    case "theme":
      return resolve(msg("Change theme"));
    case "appearance":
      return resolve(msg("Change appearance"));
    case "files":
      return resolve(msg("Go to file"));
    case "contents":
      return resolve(msg("Search project contents"));
    case PORT_FORWARDS_SUBMENU:
      return resolve(msg("Forwarded ports"));
    case CUSTOM_FRONTEND_SUBMENU:
      return resolve(msg("Custom frontend"));
    default:
      if (submenu.startsWith(PORT_FORWARD_SUBMENU_PREFIX)) return resolve(msg("Forwarded ports"));
      return submenu.startsWith("add-project:")
        ? resolve(msg("Add project"))
        : submenu.startsWith("thread:")
          ? resolve(msg("Current thread"))
          : submenu;
  }
}

function scoreItem(
  item: PaletteItem,
  query: string,
  now: number,
  options: { readonly typos: boolean },
) {
  if (item.thread) {
    return scoreThreadSearch(
      query,
      threadSearchSubjectOf(
        item.thread,
        item.searchProjectTitle ?? null,
        item.searchEnvironmentLabel ?? null,
      ),
      now,
      options,
    );
  }
  const description = item.searchDescription ?? item.description;
  const match = scoreSearchTerms(
    query,
    [item.label, ...(description ? [description] : []), ...item.keywords],
    options,
  );
  // A row listed last in its group does not decide where the group sits.
  return match && item.secondary ? { ...match, groupQuality: 0 } : match;
}

function contextOf(palette: PaletteInput, resolve: M): PaletteContext {
  const shortcuts = new Map<string, string | undefined>();
  return {
    ...palette,
    m: resolve,
    caps: palette.capabilities ?? NO_CAPABILITIES,
    keyed: (command, focus) => {
      const key = focus === undefined ? command : `${command}\n${focus}`;
      if (!shortcuts.has(key)) {
        shortcuts.set(
          key,
          shortcutLabelForCommand(command, {
            keybindings: palette.keybindings,
            ...(focus === undefined ? {} : { context: { [focus]: true } }),
          }) ?? undefined,
        );
      }
      return { command, shortcut: shortcuts.get(key) };
    },
  };
}

/** The palette's groups for the current query: ranked fuzzy matches, or the browse lists. */
export function buildPaletteGroups(
  palette: PaletteInput,
  resolve: M = mSource,
): ReadonlyArray<PaletteGroup> {
  const input = contextOf(palette, resolve);
  const { m } = input;
  const actionsOnly = input.query.startsWith(">");
  const query = foldSearchQuery((actionsOnly ? input.query.slice(1) : input.query).trim());
  const rootGroups = (): ReadonlyArray<PaletteGroup> => [
    { id: "actions", label: m(msg("Actions")), items: actionItems(input) },
    ...(actionsOnly
      ? []
      : [
          {
            id: "recent-threads",
            label: m(msg("Recent Threads")),
            items: recentThreadItems(input),
          },
        ]),
  ];
  if (input.submenu !== null) {
    const scoped = searchGroups(input, submenuGroups(input, input.submenu), query, false);
    // apps/web: a submenu query that matches none of its options searches everything instead;
    // the move picker is a dialog of its own, so it only searches its projects.
    if (scoped.length > 0 || query.length === 0 || input.submenu === MOVE_THREAD_SUBMENU)
      return scoped;
    return searchGroups(input, rootGroups(), query, true);
  }
  return searchGroups(input, rootGroups(), query, !actionsOnly);
}

function searchGroups(
  input: PaletteContext,
  root: ReadonlyArray<PaletteGroup>,
  query: string,
  searchesEverything: boolean,
): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  if (query.length === 0) return root.filter((group) => group.items.length > 0);

  const searchable: PaletteGroup[] = root.filter((group) => group.id !== "recent-threads");
  if (searchesEverything) {
    const suggestions = nestedSearchItems(
      input,
      searchable.flatMap((group) => group.items),
      query,
    );
    if (suggestions.length > 0) {
      searchable.push({ id: "suggestions", label: m(msg("Suggestions")), items: suggestions });
    }
    searchable.push(
      {
        id: "threads",
        label: m(msg("Threads")),
        items: [
          ...input.threads
            .filter(isSearchableThread)
            .map((thread) => threadItem(input, thread, "thread")),
          ...(input.olderThreads ?? [])
            .filter(
              (thread) =>
                isSearchableThread(thread) &&
                !input.threads.some((shell) => sameThreadRef(shell.ref, thread.ref)),
            )
            .map((thread) => threadItem(input, thread, "thread")),
          ...input.archivedThreads.map((thread) => threadItem(input, thread, "archived")),
        ],
      },
      { id: "projects", label: m(msg("Projects")), items: projectThreadItems(input, "project") },
      {
        id: "settings",
        label: m(msg("Settings")),
        items: settingsItems(
          m,
          input.settingsAvailability ?? PALETTE_SETTINGS_AVAILABILITY,
          input.keybindings,
        ),
      },
    );
  }
  const nowMs = Date.parse(input.now);
  // Message rows are for threads whose titles don't match, as apps/web's `withoutTitleMatches`.
  const candidates = searchesEverything
    ? input.messageMatches.flatMap((match) => {
        const thread = findThread(input, match.thread);
        if (!thread || !isSearchableThread(thread)) return [];
        return [{ ...match, thread, item: threadItem(input, thread, "message") }];
      })
    : [];
  // Ranked across machines as apps/web ranks them; shown rows hold once the order locks.
  const candidateByKey = new Map(
    candidates.map((candidate) => [threadKey(candidate.thread.ref), candidate]),
  );
  const rankedKeys = rankMessageKeys(
    [...candidateByKey].map(([key, candidate]) => ({
      key,
      match: candidate,
      subject: threadSearchSubjectOf(
        candidate.thread,
        candidate.item.searchProjectTitle ?? null,
        candidate.item.searchEnvironmentLabel ?? null,
      ),
    })),
    query,
    nowMs,
    { withoutTitleMatches: true },
  );
  const order = nextMessageOrder(
    input.messageOrder ?? null,
    input.query.trim(),
    rankedKeys,
    PALETTE_MESSAGE_LIMIT,
    (key) => {
      const candidate = candidateByKey.get(key);
      return candidate?.item.secondary !== true && isMessageWordMatch(candidate?.quality);
    },
  );
  const leadKey = leadFor(order, input.query);
  const messages = order.keys.slice(0, order.shown).flatMap((key) => {
    const entry = candidateByKey.get(key);
    return entry === undefined ? [] : [entry];
  });
  // apps/web: a thread named outright stays first, and an exact phrase in a thread's messages
  // goes above weaker matches of its name.
  const phraseThreads = new Set(
    messages.flatMap((entry) => (isMessagePhraseMatch(entry.quality) ? [entry.thread] : [])),
  );
  // Threads keep only the rows they can show: the limit, plus the secondary rows that sort below
  // them and the rows a phrase match moves to the messages.
  const ranked = rankSearchGroups(
    searchable.map((group) => {
      if (group.id !== "threads") return { group, items: group.items };
      let secondaryCount = 0;
      for (const item of group.items) if (item.secondary) secondaryCount += 1;
      return {
        group,
        items: group.items,
        limit: THREAD_LIMIT + secondaryCount + phraseThreads.size,
      };
    }),
    (item, options) => scoreItem(item, query, nowMs, options),
  );
  const threadsMatch = ranked.some(({ group }) => group.id === "threads");
  const namePhrases: PaletteGroup[] = [];
  const groups: PaletteGroup[] = [];
  // Rows matched only by their project or machine name, which a leading message match goes above.
  const byNameOnly = new Set<PaletteItem>();
  for (const { group, ranked: items } of ranked) {
    const limit =
      group.id === "threads"
        ? THREAD_LIMIT
        : group.id === "suggestions" || (searchesEverything && threadsMatch)
          ? SECONDARY_LIMIT
          : items.length;
    const exact: PaletteItem[] = [];
    const rest: PaletteItem[] = [];
    // Secondary rows stay below the rest; the sort is stable, so score order holds.
    for (const { item, match } of items.toSorted(
      (left, right) => Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false),
    )) {
      if (exact.length + rest.length >= limit) break;
      const namePhrase =
        !item.secondary && phraseThreads.size > 0 && isNamePhraseMatch(match.quality);
      if (!namePhrase && item.thread && phraseThreads.has(item.thread)) continue;
      const explain = "explain" in match ? match.explain : undefined;
      const hint = item.thread && typeof explain === "function" ? explain() : undefined;
      const shown =
        hint && item.thread
          ? { ...item, hint, context: threadRowContext(input, item.thread, hint.text) }
          : item;
      (namePhrase ? exact : rest).push(shown);
      if ("contextOnly" in match && match.contextOnly === true) byNameOnly.add(shown);
    }
    if (exact.length > 0)
      namePhrases.push({ id: `${group.id}-exact`, label: group.label, items: exact });
    if (rest.length === 0) continue;
    // Jump keys number the project rows as shown, so a match cannot move a number to another row.
    groups.push({
      id: group.id,
      label: group.label,
      items:
        input.submenu === "new-thread-in" && group.id === "projects"
          ? withJumpKeys(input, rest)
          : rest,
    });
  }
  if (messages.length === 0) return [...namePhrases, ...groups];
  const listed = new Set(
    [...namePhrases, ...groups].flatMap((group) =>
      group.items.flatMap((item) => (item.thread ? [item.thread] : [])),
    ),
  );
  const phrases: PaletteItem[] = [];
  const others: PaletteItem[] = [];
  // apps/web: the leading message match joins the threads, above those matched only by name.
  const leads =
    leadKey !== null &&
    groups.some(
      (group) => group.id === "threads" && group.items.some((row) => byNameOnly.has(row)),
    );
  let lead: PaletteItem | undefined;
  for (const { thread, item, ...match } of messages) {
    if (listed.has(thread)) continue;
    listed.add(thread);
    const row = {
      ...item,
      context: threadRowContext(input, thread, null),
      match: { source: match.source, snippet: match.snippet, query },
      action: {
        _tag: "SelectThread" as const,
        thread: thread.ref,
        find: findForMessageMatch(match, input.query.trim()),
      },
    };
    if (phraseThreads.has(thread)) phrases.push(row);
    else if (leads && threadKey(thread.ref) === leadKey) lead = row;
    else others.push(row);
  }
  const label = m(msg("In messages"));
  return [
    ...namePhrases,
    ...(phrases.length > 0 ? [{ id: "message-phrases", label, items: phrases, order }] : []),
    ...groups.map((group) =>
      lead === undefined || group.id !== "threads"
        ? group
        : { ...group, items: insertLead(group.items, lead, (row) => byNameOnly.has(row)), order },
    ),
    ...(others.length > 0 ? [{ id: "messages", label, items: others, order }] : []),
  ];
}

/** A short description sits beside the title; a disabled row's says why, so it keeps a line. */
export function inlineDescriptionOf(item: PaletteItem): string | null {
  return item.match === undefined &&
    item.hint === undefined &&
    item.subtitle === undefined &&
    item.fuzzy === undefined &&
    item.descriptionBelow !== true &&
    item.disabled !== true &&
    item.description !== undefined &&
    item.description.length > 0
    ? item.description
    : null;
}

export function flattenPalette(groups: ReadonlyArray<PaletteGroup>): ReadonlyArray<PaletteItem> {
  return groups.flatMap((group) => group.items);
}

export function inputModePlaceholder(
  mode: PaletteInputMode,
  resolve: M = mSource,
  provider: SourceControlProviderKind | null = null,
): string {
  switch (mode) {
    case "add-project-path":
    case "clone-destination":
      return resolve(msg("Enter project path (e.g. ~/projects/my-app)"));
    case "new-project":
      return resolve(msg("Project name"));
    case "clone-url":
      return resolve(msg("Enter Git clone URL"));
    case "clone-repository":
      return provider === null
        ? resolve(msg("Enter Git clone URL"))
        : resolve(
            msg`Enter ${{ source: addProjectRemoteSourceLabel(provider, resolve) }} repository (${{ hint: addProjectRemoteSourcePathHint(provider, resolve) }})`,
          );
    case "workspace-folder":
      return resolve(msg("Choose a workspace folder"));
  }
}

/** What a clone step remembers between the repository and its destination. */
export interface PaletteCloneSource {
  readonly remoteUrl: string;
  /** The looked-up `owner/name`, which names the clone's folder. */
  readonly repository?: string | undefined;
}

/** The environment settings a clone's default destination follows. */
export interface PaletteCloneSettings {
  readonly addProjectBaseDirectory?: string | null | undefined;
  readonly ghqCloneLayout?: boolean | undefined;
}

/** apps/web's getDefaultCloneDestination: the add-project folder, then the clone's own folder. */
export function cloneDestination(
  source: PaletteCloneSource,
  settings: PaletteCloneSettings,
): string {
  return getCloneDestinationPath(
    getAddProjectInitialQuery(settings.addProjectBaseDirectory),
    getCloneDirectoryPath(source.remoteUrl, settings.ghqCloneLayout === true, source.repository),
  );
}

/** The folder a clone keeps at the end of its destination while folders are browsed. */
export const cloneLeafName = (source: PaletteCloneSource, settings: PaletteCloneSettings) =>
  getCloneDirectoryLeafName(
    source.remoteUrl,
    settings.ghqCloneLayout === true,
    source.repository ?? source.remoteUrl,
  );

/** The clone a pasted URL names, as apps/web's URL source; null for an empty field. */
export function cloneUrlStep(
  value: string,
  settings: PaletteCloneSettings,
): { readonly source: PaletteCloneSource; readonly destination: string } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const source = { remoteUrl: normalizePastedCloneUrl(trimmed) };
  return { source, destination: cloneDestination(source, settings) };
}

/**
 * apps/web's new-project rows: the machines it can go on, the "Create private repository" option
 * on the picked host, and "Add existing project".
 */
export function newProjectGroups(input: {
  readonly targets: ReadonlyArray<NewProjectPublishTarget>;
  readonly publishes: boolean;
  readonly publishKind: SourceControlProviderKind | null;
  readonly name: string;
  readonly newProjectsRoot: string | undefined;
  /** The machines with a folder for new projects, in the environment picker's order. */
  readonly environments: ReadonlyArray<PaletteEnvironment>;
  readonly environmentId: EnvironmentId | null;
  readonly resolve?: M | undefined;
}): ReadonlyArray<PaletteGroup> {
  const m = input.resolve ?? mSource;
  const groups: Array<PaletteGroup> = [];
  const selected = input.environments.find((environment) => environment.id === input.environmentId);
  if (input.environments.length > 1 || (selected === undefined && input.environments.length > 0)) {
    groups.push({
      id: "new-project-machines",
      label: m(msg("Environments")),
      items: input.environments.map((environment) => ({
        id: `new-project:environment:${environment.id}`,
        label: environment.label,
        description: environment.primary ? m(msg("This device")) : environment.id,
        keywords: [environment.id, environment.primary ? "this device" : ""],
        checked: environment.id === input.environmentId,
        action: { _tag: "SwitchNewProjectEnvironment", environmentId: environment.id },
        pin: {
          _tag: "Environment",
          environmentId: environment.id,
          name: environment.label,
          pinned: environment.pinned === true,
        },
      })),
    });
  }
  const target = getNewProjectPublishTarget(input.targets, input.publishKind);
  if (target !== null && input.newProjectsRoot !== undefined) {
    const host = sourceControlProviderName(target.definition.kind);
    const name = input.name.trim();
    groups.push({
      id: "new-project-options",
      label: m(msg("Options")),
      items: [
        {
          id: "new-project:publish",
          label:
            input.targets.length > 1
              ? m(msg("Create private repository"))
              : m(msg`Create private repository on ${{ host }}`),
          description:
            name.length > 0
              ? getNewProjectRepository(
                  target,
                  getNewProjectPathPreview(input.newProjectsRoot, name),
                )
              : (target.owner ?? m(msg`Your ${{ host }} account`)),
          descriptionBelow: true,
          keywords: [],
          toggled: input.publishes,
          ...(input.targets.length > 1
            ? {
                hostPicker: {
                  value: target.definition.kind,
                  hosts: input.targets.map((candidate) => ({
                    kind: candidate.definition.kind,
                    label: sourceControlProviderName(candidate.definition.kind),
                  })),
                },
              }
            : {}),
          action: { _tag: "ToggleNewProjectPublish" },
        },
      ],
    });
  }
  if (input.environmentId !== null) {
    groups.push({
      id: "new-project-existing",
      label: "",
      items: [
        {
          id: "new-project:existing",
          label: m(msg("Add existing project")),
          description: m(msg("Open a folder or clone a repository")),
          keywords: [],
          action: { _tag: "AddExistingProject", environmentId: input.environmentId },
        },
      ],
    });
  }
  return groups;
}

export function addProjectOperation(
  mode: "add-project-path" | "new-project" | "clone-destination",
  value: string,
  environmentId: EnvironmentId | null,
  clone: PaletteCloneSource | null,
): SidebarOperation | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const on = environmentId === null ? {} : { environmentId };
  switch (mode) {
    case "add-project-path":
      return SidebarOperation.AddProject({
        workspaceRoot: trimmed,
        title: inferProjectTitleFromPath(trimmed),
        ...on,
      });
    case "new-project":
      return SidebarOperation.CreateNewProject({ name: trimmed, ...on });
    case "clone-destination":
      return clone === null
        ? null
        : SidebarOperation.CloneProject({
            title: inferProjectTitleFromPath(trimmed),
            destinationPath: trimmed,
            remoteUrl: clone.remoteUrl,
            ...on,
          });
  }
}

/** apps/web's getEnvironmentBrowsePlatform: the server's OS as `navigator.platform` spells it. */
export function browsePlatformOf(os: string | null | undefined): string {
  if (os === "windows") return "Win32";
  if (os === "darwin") return "MacIntel";
  if (os === "linux") return "Linux";
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

/** apps/web's filterPinnedBrowseEntries: a clone's own folder name never filters the listing. */
function filterPinnedBrowseEntries(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  filterQuery: string,
  pinned: string,
  caseSensitive: boolean,
) {
  const namesMatch = (left: string, right: string) =>
    caseSensitive ? left === right : left.toLowerCase() === right.toLowerCase();
  const { visibleEntries } = filterFilesystemBrowseEntries(
    entries,
    namesMatch(filterQuery, pinned) ? "" : filterQuery,
  );
  const normalized = filterQuery.normalize("NFC");
  const normalizedMatches = entries.filter((entry) =>
    namesMatch(entry.name.normalize("NFC"), normalized),
  );
  const exactEntry =
    filterQuery.length > 0
      ? (entries.find((entry) => namesMatch(entry.name, filterQuery)) ??
        (normalizedMatches.length === 1 ? normalizedMatches[0] : null))
      : null;
  return { visibleEntries, exactEntry: exactEntry ?? null };
}

/** A typed path's folder browsing, as apps/web's command palette derives it from the field. */
export interface PaletteBrowse {
  readonly browsing: boolean;
  /** `./` or `../` with no open project on the browsed machine to start from. */
  readonly relativeNeedsProject: boolean;
  /** The listing to read, or null when there is none to read. */
  readonly target: { readonly partialPath: string; readonly cwd: string | null } | null;
  readonly groups: ReadonlyArray<PaletteGroup>;
  readonly entries: ReadonlyArray<FilesystemBrowseEntry>;
  /** The folder Enter adds: the listed folder, the entry the field names, or the field itself. */
  readonly resolvedPath: string;
  /** Enter creates the folder: the field names no listed folder. */
  readonly createsFolder: boolean;
  /** What Tab does: browse into or up, complete the name, or nothing. */
  readonly tab:
    | { readonly _tag: "Query"; readonly query: string }
    | { readonly _tag: "Hold" }
    | null;
}

export const NOT_BROWSING: PaletteBrowse = {
  browsing: false,
  relativeNeedsProject: false,
  target: null,
  groups: [],
  entries: [],
  resolvedPath: "",
  createsFolder: false,
  tab: null,
};

export function paletteBrowse(
  input: {
    readonly query: string;
    readonly enabled: boolean;
    readonly platform: string;
    /** The open project's folder on the browsed machine, which `./` starts from. */
    readonly cwd: string | null;
    /** The listing of `target`, once it loaded; `pending` while it loads. */
    readonly listing: FilesystemBrowseResult | null;
    readonly pending: boolean;
    /** A clone's folder name, which stays at the end of the destination. */
    readonly pinned: string;
    /** The highlighted row's id, which Tab browses into. */
    readonly highlighted: string | undefined;
  },
  resolve: M = mSource,
): PaletteBrowse {
  const { query, platform, pinned } = input;
  const path = getFilesystemBrowsePath(query, platform, input.enabled);
  if (!path.isBrowsing) return NOT_BROWSING;
  const relativeNeedsProject = isExplicitRelativeProjectPath(query.trim()) && input.cwd === null;
  const caseSensitive = !isWindowsPlatform(platform);
  const all = input.listing?.entries ?? [];
  const { visibleEntries, exactEntry: exact } =
    pinned.length > 0
      ? filterPinnedBrowseEntries(all, path.filterQuery, pinned, caseSensitive)
      : filterFilesystemBrowseEntries(all, path.filterQuery);
  const exactEntry = exact ?? null;
  const into = (name: string) =>
    pinned.length > 0
      ? getCloneDestinationBrowsePath({
          browseDirectoryPath: path.directoryPath,
          selectedDirectoryName: name,
          cloneDirectoryName: pinned,
          caseSensitive,
        })
      : appendBrowsePathSegment(path.directoryPath, name);
  const up =
    !relativeNeedsProject && path.canBrowseUp && path.parentPath !== null
      ? getCloneDestinationPath(path.parentPath, pinned)
      : null;
  const items: Array<PaletteItem> = [
    ...(up === null
      ? []
      : [
          {
            id: "browse:up",
            label: "..",
            keywords: [],
            action: { _tag: "BrowseTo", query: up } as const,
          },
        ]),
    ...visibleEntries.map((entry): PaletteItem => ({
      id: `browse:${entry.fullPath}`,
      label: entry.name,
      keywords: [],
      action: { _tag: "BrowseTo", query: into(entry.name) },
    })),
  ];
  const listed = input.listing !== null;
  const trailing = hasTrailingPathSeparator(query);
  const highlighted = items.find((item) => item.id === input.highlighted);
  const completion =
    highlighted === undefined
      ? getFilesystemBrowseTabCompletion(visibleEntries, path.filterQuery)
      : null;
  const tab: PaletteBrowse["tab"] = relativeNeedsProject
    ? null
    : highlighted?.action._tag === "BrowseTo"
      ? { _tag: "Query", query: highlighted.action.query }
      : completion?.isComplete
        ? { _tag: "Query", query: into(completion.name) }
        : completion !== null && pinned.length === 0
          ? { _tag: "Query", query: `${path.directoryPath}${completion.name}` }
          : input.pending
            ? { _tag: "Hold" }
            : null;
  return {
    browsing: true,
    relativeNeedsProject,
    target:
      path.directoryPath.length > 0 && !relativeNeedsProject
        ? { partialPath: path.directoryPath, cwd: input.cwd }
        : null,
    groups:
      relativeNeedsProject || items.length === 0
        ? []
        : [
            {
              id: "directories",
              label:
                pinned.length > 0
                  ? resolve(msg("Select where to clone"))
                  : resolve(msg("Directories")),
              items,
            },
          ],
    entries: visibleEntries,
    resolvedPath: trailing
      ? (input.listing?.parentPath ?? query.trim())
      : (exactEntry?.fullPath ?? query.trim()),
    createsFolder:
      !relativeNeedsProject &&
      !input.pending &&
      query.trim().length > 0 &&
      (trailing ? !listed : exactEntry === null),
    tab,
  };
}
