import type { ServerConfig } from "@t3tools/contracts/server";
import { MiddleTruncate } from "../ui/MiddleTruncate.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { textDirection } from "@t3tools/shared/textDirection";
import { phoneAlertHoldTargets } from "@t3tools/client-runtime/phone-alert-hold";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { pickSnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { panelCopyTarget } from "../lib/copyReference.ts";
import { LivePreviewTabUrl } from "../queries/LivePreviewTabUrl.ts";
import {
  getAddProjectInitialQuery,
  getCloneDestinationForPickedFolder,
  getDefaultCloneUrl,
  getNewProjectPublishTarget,
  getNewProjectPublishTargets,
  githubIncompleteOwnerRepositoryMessage,
  projectPathWhitespaceMessage,
} from "@t3tools/client-runtime/operations/projects";
import {
  hasTrailingPathSeparator,
  isExplicitRelativeProjectPath,
  isFilesystemBrowseQuery,
  hasUnrepresentableProjectPathWhitespace,
  isUnsupportedWindowsProjectPath,
  isWindowsPlatform,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import { isMacPlatform } from "@t3tools/shared/keybindings";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { ThemePaletteId } from "../lib/theme.ts";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import { AuthFilesystemReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { DesktopPortForwardSchema } from "@t3tools/contracts/ipc";
import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type FilesystemBrowseResult } from "@t3tools/contracts/filesystem";
import { readUiState } from "../lib/appsWebUiState.ts";
import { type ProjectItem, projectRefOf, sameProjectRef, sameThreadRef } from "../model.ts";
import { AppRoute } from "../routes.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import * as Environments from "../services/Environments.ts";
import * as PortForwards from "../services/desktop/PortForwards.ts";
import { LivePreviewServers } from "../queries/LivePreviewServers.ts";
import { HighlightSearchLines } from "../queries/HighlightSearchLines.ts";
import { OpenExternal } from "./pullRequest/listShared.ts";
import { THREAD_DRAG_TYPE } from "./sidebar/SidebarRows.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as SidebarApi from "../services/SidebarApi.ts";
import * as DesktopHost from "../services/DesktopHost.ts";
import * as T3Rpc from "../services/T3Rpc.ts";
import { customFrontendSwitch, isElectron } from "../lib/desktop.ts";
import * as DesktopShell from "../services/desktop/DesktopShell.ts";
import { rightPanelFrontKind } from "./panel/panelFront.ts";
import { localFileManagerName } from "../lib/fileManagerName.ts";
import {
  ArrowDown,
  AppWindow,
  ArrowLeft,
  ArrowUp,
  Bug,
  ChartNoAxesColumn,
  Gift,
  Check,
  ChevronRight,
  CircleDot,
  CornerLeftUp,
  File,
  FileSearch,
  Folder,
  FolderGit2,
  FolderPlus,
  GitPullRequest,
  Link,
  Link2,
  MessageSquare,
  MessageSquareDashed,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  PanelRight,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  Settings,
  SquarePen,
  SquareTerminal,
  Cable,
  ClipboardCopy,
  ExternalLink,
  Square,
  Sun,
  TextSearch,
  Workflow,
} from "lucide";

import {
  Badge,
  Dialog,
  Kbd,
  KbdGroup,
  LucideIcon,
  type LucideIconNode,
  PickerRowContent,
  PlainButton,
  Select,
  Toast,
  Tooltip,
  Button,
} from "../ui/index.ts";
import { PR_BADGE_ICONS } from "./sidebar/sidebarLinkedItems.ts";
import type { PullRequestStatus } from "./sidebar/sidebarPullRequestBadge.ts";
import {
  finalsOf,
  leasedPullRequestArgs,
  LeasePaletteRowNearViewport,
  livePullRequestLookup,
  PaletteRowLeases,
} from "./sidebar/sidebarRowLease.ts";
import { paletteGitStatusArgs, palettePullRequestStatuses } from "./palette/palettePullRequests.ts";
import {
  FinalPullRequestSummaries,
  LivePullRequestSummary,
} from "../queries/LivePullRequestSummary.ts";
import { LiveVcsStatus } from "../queries/LiveVcsStatus.ts";
import { ACTIVE_ITEM_FORCED_COLORS } from "../ui/internal.ts";
import { Shortcut as CommandShortcut } from "../ui/Command.ts";
import { GuestShareDialog } from "./palette/GuestShareDialog.ts";
import {
  ContentSearchOptionToggles,
  contentSearchRenderedMatches,
  ContentSearchResults,
  ContentSearchStatus,
  INITIAL_CONTENT_SEARCH_WINDOW,
  PaletteRowRef,
} from "./palette/ProjectContentSearch.ts";
import { LinkPullRequestDialog } from "./palette/LinkPullRequestDialog.ts";
import { fileMatchRanges, type MatchRange } from "./palette/filePickerMatches.ts";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { GetStoredDraft, promptLinksOf } from "./palette/palettePromptLinks.ts";
import {
  type CoreThemeState,
  themeDefinitions,
  themeModes,
} from "../domain/settings/CoreThemes.ts";
import type { StoredDraft } from "../domain/composer/composerSchemas.ts";
import { BrowseFilesystem } from "../queries/BrowseFilesystem.ts";
import { GetSourceControlDiscovery } from "../queries/GetSourceControlDiscovery.ts";
import { LiveProjectFavicon } from "../queries/LiveProjectFavicon.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { LiveSubagentsSummary } from "../queries/LiveSubagentsSummary.ts";
import { LiveTheme } from "../queries/LiveTheme.ts";
import {
  type KeybindingCommand,
  keybindingsOf,
  type KeyPressLike,
  COPY_SHORTCUT,
  currentPlatform,
  formatShortcutLabel,
  isCopyPress,
  shortcutLabelForCommand,
  resolveShortcutCommand,
  threadJumpIndexFromCommand,
} from "../lib/keybindings.ts";
import { THREAD_SEARCH_SETTLE_MS } from "@t3tools/client-runtime/state/thread-search";
import { lockedMessageOrder, MessageOrder } from "./sidebar/messageOrder.ts";
import {
  SearchThreadMessages,
  THREAD_SEARCH_DEBOUNCE,
  THREAD_SEARCH_MULTI_ENV_DEBOUNCE,
} from "../queries/SearchThreadMessages.ts";
import { makeInEnvironment } from "./palette/paletteEnvironment.ts";
import {
  desktopBackendIdOf,
  parseWslUncPath,
  pickerTargetOf,
  resolveWslFolder,
} from "./palette/paletteWsl.ts";
import {
  EnvironmentFeatures,
  environmentFeatures,
  StartTriage,
  TRIAGE_CLI_COMMAND,
} from "./palette/paletteTriage.ts";
import {
  MENU_ICONS,
  ProjectAvatar,
  ProviderGlyph,
  SearchMatchExcerpt,
  SearchMatchHintText,
} from "./sidebar/sidebarVisuals.ts";
import {
  addProjectOperation,
  addProjectRemoteSources,
  newProjectEnvironmentsOf,
  newProjectGroups,
  browsePlatformOf,
  cloneDestination,
  cloneLeafName,
  cloneUrlStep,
  copyReferenceItem,
  highlightedThreadCopyItem,
  NOT_BROWSING,
  type PaletteBrowse,
  paletteBrowse,
  NO_CAPABILITIES,
  type PaletteCapabilities,
  type PalettePortForwards,
  type PaletteInputMode,
  buildPaletteGroups,
  environmentLocationLabel,
  flattenPalette,
  inlineDescriptionOf,
  inputModePlaceholder,
  type PaletteAction,
  type PaletteGroup,
  type PaletteItem,
  type PalettePin,
  MOVE_THREAD_SUBMENU,
  submenuTitle,
  type ThreadStatusPill,
  type ThreadSubtitle,
} from "./sidebar/paletteLogic.ts";
import {
  environmentPinFailedToast,
  SetEnvironmentPinned,
  setEnvironmentPinned,
} from "./settings/connections/environmentPin.ts";
import {
  SidebarProject,
  sidebarProjectOf,
  SidebarThread,
  sidebarThreadOf,
} from "./sidebar/sidebarLogic.ts";
import { projectGroupMembers } from "../lib/projectGroups.ts";
import { scopeProjectKey } from "./settings/CoreScopeSentence.ts";
import type { SettingsAvailability } from "./settings/CoreSettingsSearch.ts";
import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";
import { currentSnoozePresets, THREAD_ACTION_SHORTCUTS } from "./sidebar/sidebarMenus.ts";
import {
  makeNewProjectCreator,
  makeNewProjectPublisher,
  makeOperationRunner,
  makeProjectAdder,
  operationErrorText,
} from "./sidebar/sidebarOperations.ts";
import { startWithoutProject } from "./sidebar/sidebarNavigation.ts";
import {
  MoveThreadWorkspace,
  WorkspaceFolderTarget,
  workspaceMoveAccess,
} from "./thread/threadWorkspace.ts";
import { SidebarOperation, ThreadMessageMatch } from "./sidebar/sidebarSchema.ts";
import { CommandPaletteEvents, CommandPaletteProps } from "./palette/commandPaletteSchema.ts";

const SearchOptions = Schema.Struct({
  caseSensitive: Schema.Boolean,
  wholeWord: Schema.Boolean,
  useRegex: Schema.Boolean,
});
const NO_SEARCH_OPTIONS = { caseSensitive: false, wholeWord: false, useRegex: false } as const;

const PaletteEnvironmentSchema = Schema.Struct({
  id: EnvironmentId,
  label: Schema.String,
  primary: Schema.Boolean,
  /** The saved address, which tells a desktop pool backend (WSL) apart. */
  address: Schema.optional(Schema.NullOr(Schema.String)),
  /** A backend the desktop app runs, such as its WSL one, whose folders the native picker sees. */
  desktopLocal: Schema.optional(Schema.Boolean),
  wsl: Schema.optional(Schema.Boolean),
  pinned: Schema.optional(Schema.Boolean),
});

const InputMode = Schema.Literals([
  "add-project-path",
  "new-project",
  "clone-url",
  "clone-repository",
  "clone-destination",
  "workspace-folder",
]);

/** The installed and environment themes the Change theme submenu lists. */
const themeLibraries = new WeakMap<
  CoreThemeState,
  ReadonlyArray<{ id: string; label: string; modes: ReadonlyArray<"light" | "dark"> }>
>();
const themeLibraryOf = (state: CoreThemeState) => {
  const cached = themeLibraries.get(state);
  if (cached !== undefined) return cached;
  const themes = themeDefinitions(state).map((theme) => ({
    id: theme.id,
    label: theme.label,
    modes: themeModes(theme),
  }));
  themeLibraries.set(state, themes);
  return themes;
};

/** Where New project creates folders; older servers name only `newProjectsRoot` (apps/web). */
const newProjectFolderOf = (
  config: Pick<ServerConfig, "newProjectDestination" | "newProjectsRoot"> | null | undefined,
) => config?.newProjectDestination ?? config?.newProjectsRoot;

export const CommandPaletteModel = Schema.Struct({
  query: Schema.String,
  /** The order "In messages" rows show in, held once the selection moves or every machine answered. */
  messageOrder: Schema.NullOr(MessageOrder),
  /** The open thread's right panel has its preview in front, as read when the palette opened. */
  previewInFront: Schema.Boolean,
  activeIndex: Schema.Number,
  /** The row the user moved to, by id: the highlight follows it as rows arrive, as apps/web. */
  activeItem: Schema.NullOr(Schema.String),
  submenu: Schema.NullOr(Schema.String),
  /** The root query a submenu was opened from; Backspace on its empty query brings it back. */
  parentQuery: Schema.String,
  inputMode: Schema.NullOr(InputMode),
  /** The machine an add-project step puts the project on; null is the primary. */
  inputEnvironment: Schema.NullOr(EnvironmentId),
  /** The repository a clone's destination step clones, and its `owner/name` once looked up. */
  cloneSource: Schema.NullOr(
    Schema.Struct({ remoteUrl: Schema.String, repository: Schema.optional(Schema.String) }),
  ),
  /** The host a "clone-repository" step looks the repository up on, and that lookup in flight. */
  cloneProvider: Schema.NullOr(SourceControlProviderKind),
  cloneLookingUp: Schema.Boolean,
  /** apps/web's new project "Create private repository" option, the host picked, and its picker. */
  newProjectPublishes: Schema.Boolean,
  newProjectPublishKind: Schema.NullOr(SourceControlProviderKind),
  newProjectHostPickerOpen: Schema.Boolean,
  /** Connected environments with display labels, for the add-project machine step. */
  environments: Schema.Array(PaletteEnvironmentSchema),
  /** The environment rows' order when one was pinned, so rows stay in place while open. */
  heldEnvironmentOrder: Schema.Array(EnvironmentId),
  /** How many machines are saved, connected or not; with two or more, search matches their names. */
  environmentCount: Schema.Number,
  /** The time rows are ranked and labelled at, from the clock while the palette is open. */
  now: Schema.String,
  /** File or content search results for `searchQuery`. */
  searchResults: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      line: Schema.Number,
      text: Schema.String,
      ranges: Schema.Array(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
    }),
  ),
  searchQuery: Schema.String,
  searching: Schema.Boolean,
  /** Content search stopped at its limit: more matches exist than `searchResults`. */
  searchTruncated: Schema.Boolean,
  /** The part of the content matches in view, in --spacing units; only rows near it render. */
  searchWindow: Schema.Struct({ top: Schema.Number, height: Schema.Number }),
  /** Counts content-search answers, so each one's list starts at the top. */
  searchGeneration: Schema.Number,
  /** apps/web's Match case, Match whole word and Use regular expression toggles. */
  searchOptions: SearchOptions,
  /** The regex toggle is on and the pattern isn't one, so the server searched for it as text. */
  searchInvalidRegex: Schema.Boolean,
  /** The project folder the open search last saw ("" for none); null until the search shows. */
  searchRoot: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  features: Schema.NullOr(EnvironmentFeatures),
  /** The thread whose Link pull request dialog is open; it outlives the palette. */
  linkPullRequestThread: Schema.NullOr(ScopedThreadRef),
  /** The thread whose Share with guest dialog is open; it outlives the palette too. */
  guestShareThread: Schema.NullOr(ScopedThreadRef),
  /** The folder pick's thread while `inputMode` is "workspace-folder", and its move in flight. */
  workspaceFolder: Schema.NullOr(WorkspaceFolderTarget),
  workspaceFolderPending: Schema.Boolean,
  /** The folder an add is in flight for, as `environmentId\0path`; a held Enter adds it once. */
  addingProject: Schema.NullOr(Schema.String),
  /** Every folder add in flight; submitting one again reuses its add, as apps/web. */
  pendingProjectAdds: Schema.Array(Schema.String),
  /** The add submitted last: only it opens its project, so overlapping adds open the latest. */
  latestProjectAdd: Schema.NullOr(Schema.String),
  /** The open thread's machine moves thread workspaces for this session. */
  workspaceMoves: Schema.NullOr(
    Schema.Struct({ environmentId: EnvironmentId, canMove: Schema.Boolean }),
  ),
  /** The desktop's port forwards, and the remote environments this session may forward from. */
  portForwards: Schema.Array(DesktopPortForwardSchema),
  forwardableEnvironments: Schema.Array(EnvironmentId),
  /** Whether this session may read folders on the machine a typed path browses. */
  browseAccess: Schema.NullOr(
    Schema.Struct({ environmentId: EnvironmentId, readable: Schema.Boolean }),
  ),
  /** The thread rows near the result list's visible part, which read their pull request live. */
  leasedRows: Schema.Array(Schema.String),
  /** Search text is selected, so Mod+C copies it rather than the highlighted thread. */
  inputHasSelection: Schema.Boolean,
});
export type CommandPaletteModel = typeof CommandPaletteModel.Type;

export const CommandPaletteMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  ReadPanelFront: { preview: Schema.Boolean },
  MovedSelection: { delta: Schema.Number },
  /** `primaryModifier` (Mod+Enter) submits a typed path over the highlighted folder row. */
  PressedEnter: {
    primaryModifier: Schema.optional(Schema.Boolean),
    repeat: Schema.optional(Schema.Boolean),
  },
  /** Tab while a path is typed: the field it completes to, or null to hold Tab while folders load. */
  PressedTab: { query: Schema.NullOr(Schema.String) },
  PressedBack: {},
  PressedHome: {},
  PressedEnd: {},
  PressedBackspaceOnEmpty: {},
  PressedItem: { paletteItemId: Schema.String },
  PressedPinItem: { paletteItemId: Schema.String },
  CompletedPinEnvironment: { pinned: Schema.Boolean, error: Schema.NullOr(Schema.String) },
  HoveredItem: { index: Schema.Number },
  /** A machine answered the message search. */
  AnsweredMessageSearch: {},
  /** The settle window passed while a machine was still answering `query`. */
  SettledMessageOrder: { query: Schema.String },
  RequestedCloseDialog: {},
  Ticked: { now: Schema.String },
  FailedPaletteOperation: { message: Schema.String },
  /** apps/web's "Created" toast; then the repository is made when `publish` names a host. */
  CreatedNewProject: {
    environmentId: EnvironmentId,
    name: Schema.String,
    workspaceRoot: Schema.String,
    commitError: Schema.NullOr(Schema.String),
    publish: Schema.NullOr(
      Schema.Struct({
        provider: SourceControlProviderKind,
        owner: Schema.NullOr(Schema.String),
        label: Schema.String,
      }),
    ),
  },
  /** The host picked beside "Create private repository", and its picker opening or closing. */
  PickedNewProjectHost: { kind: SourceControlProviderKind },
  RequestedNewProjectHostPicker: { open: Schema.Boolean },
  /** A new project's private repository was made on `label`, or not, for `message`. */
  PublishedNewProject: { label: Schema.String, nameWithOwner: Schema.String },
  FailedPublishNewProject: { label: Schema.String, message: Schema.String },
  AddedProject: { project: ScopedProjectRef, key: Schema.String },
  FailedAddProject: { key: Schema.String, message: Schema.String },
  OpenedInMode: { mode: Schema.Literals(["files", "contents"]) },
  OpenedWithQuery: { query: Schema.String },
  OpenedNewThreadPicker: {},
  OpenedMoveThread: {},
  SettledMoveThread: {
    result: Schema.Union([
      Schema.TaggedStruct("Moved", {}),
      Schema.TaggedStruct("Failed", { message: Schema.String }),
    ]),
    /** The destination's name for the toast; null is "No project". */
    title: Schema.NullOr(Schema.String),
  },
  /** `theme.select`: opened on the Change theme submenu, as apps/web's OpenChangeTheme. */
  OpenedChangeTheme: {},
  /** Opened on the add-project flow: its machine step, or its sources with one machine. */
  OpenedAddProject: {},
  /** The desktop app's "Open in Finder" on the add-project path step. */
  PressedOpenInFileManager: {},
  PickedProjectFolder: { path: Schema.String, environmentId: EnvironmentId },
  /** The native picker returned a WSL folder that no running backend's distro holds. */
  PickedUnmatchedWslFolder: {},
  FoundCloneRepository: { remoteUrl: Schema.String, repository: Schema.String },
  FailedCloneLookup: { message: Schema.String },
  FoundProjectMatches: {
    cwd: Schema.String,
    query: Schema.String,
    results: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        line: Schema.Number,
        text: Schema.String,
        ranges: Schema.Array(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
      }),
    ),
    truncated: Schema.Boolean,
    invalidRegex: Schema.Boolean,
  },
  ToggledSearchOption: { option: Schema.Literals(["caseSensitive", "wholeWord", "useRegex"]) },
  /** Content search's rows scrolled or resized to another window. */
  ScrolledContentSearch: { window: Schema.Struct({ top: Schema.Number, height: Schema.Number }) },
  /** `scanTimedOut`: the server's first index scan outlasted its timeout, so it's worth a retry. */
  /** The active project changed while a file or content search shows. */
  ChangedSearchRoot: { cwd: Schema.String },
  FailedProjectSearch: {
    cwd: Schema.String,
    query: Schema.String,
    message: Schema.String,
    scanTimedOut: Schema.Boolean,
  },
  /** The wait after a scan timeout ended; the search for `query` runs again if it still failed. */
  ElapsedSearchScanWait: { query: Schema.String },
  ReceivedEnvironmentFeatures: { features: EnvironmentFeatures },
  ReceivedEnvironments: {
    environments: Schema.Array(PaletteEnvironmentSchema),
    /** Saved machines, connected or not; the connected ones when absent. */
    count: Schema.optional(Schema.Number),
  },
  ReceivedPortForwards: { forwards: Schema.Array(DesktopPortForwardSchema) },
  ReceivedBrowseAccess: { environmentId: EnvironmentId, readable: Schema.Boolean },
  /** A thread row began dragging out, toward a composer. */
  StartedThreadDrag: {},
  ReceivedForwardableEnvironments: { environmentIds: Schema.Array(EnvironmentId) },
  ForwardedPort: { port: Schema.Number, localPort: Schema.Number },
  FailedPortForward: {
    port: Schema.Number,
    reason: Schema.Literals(["same-machine", "unreachable", "failed"]),
    detail: Schema.String,
  },
  /** A keybinding pressed in the search field, which picks the row it labels. */
  PressedShortcut: {
    command: Schema.String,
    /** A held key's auto-repeat, which must not undo the pin it made, as apps/web. */
    held: Schema.optional(Schema.Boolean),
  },
  /** Mod+C with no search text selected: copies the highlighted thread. */
  PressedCopyThread: {},
  SelectedInputText: { selected: Schema.Boolean },
  RestartedAgentSession: {},
  ClosedGuestShare: {},
  StartedTriage: { thread: ScopedThreadRef },
  FailedTriage: { description: Schema.String },
  ClosedLinkPullRequest: {},
  OpenedWorkspaceFolder: { target: WorkspaceFolderTarget },
  SettledWorkspaceFolder: {
    result: Schema.Union([
      Schema.TaggedStruct("Moved", {}),
      Schema.TaggedStruct("Failed", { message: Schema.String }),
    ]),
  },
  ReceivedWorkspaceMoves: { environmentId: EnvironmentId, canMove: Schema.Boolean },
  ChangedRowLeases: { rows: Schema.Array(Schema.String) },
});
export type CommandPaletteMessage = typeof CommandPaletteMessage.Type;

/** apps/web's theme pick: a whole theme replaces the light/dark mix; a one-appearance theme fills its half. */
class SelectInstalledTheme extends Command.Service<SelectInstalledTheme>()(
  "commandPalette/SelectInstalledTheme",
  {
    args: { themeId: Schema.String, half: Schema.NullOr(Schema.Literals(["light", "dark"])) },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return Effect.fnUntraced(function* ({ themeId, half }) {
        if (half === null) {
          yield* api.updateThemeState({ preference: themeId, halves: { light: null, dark: null } });
          return Component.noop;
        }
        const state = yield* Stream.runHead(api.themeState);
        const halves = Option.match(state, {
          onNone: () => ({ light: null, dark: null }),
          onSome: (current) => current.halves,
        });
        yield* api.updateThemeState({ halves: { ...halves, [half]: themeId } });
        return Component.noop;
      });
    }),
  );
}

const isPaletteId = Schema.is(ThemePaletteId);

/** What the Change theme submenu marks "Current", as apps/web picks it. */
const currentThemeIdOf = (state: CoreThemeState, appearance: "dark" | "light") => {
  const half = state.halves[appearance];
  if (half !== null) return half;
  const preference = state.preference;
  return isPaletteId(preference) || themeLibraryOf(state).some((theme) => theme.id === preference)
    ? preference
    : null;
};

export class RunPaletteOperations extends Command.Service<RunPaletteOperations>()(
  "commandPalette/RunPaletteOperations",
  {
    args: { operations: Schema.Array(SidebarOperation) },
    success: Schema.Union([CommandPaletteMessage, Component.Noop]),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const run = yield* makeOperationRunner;
      return ({ operations }) =>
        Effect.forEach(operations, run, { discard: true }).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              CommandPaletteMessage.FailedPaletteOperation({ message: operationErrorText(error) }),
          }),
        );
    }),
  );
}

const isSourceControlProviderKind = Schema.is(SourceControlProviderKind);

const NewProjectPublishArgs = Schema.Struct({
  provider: SourceControlProviderKind,
  owner: Schema.NullOr(Schema.String),
  label: Schema.String,
});

/** apps/web's new project: made on its machine, then published when its option is on. */
export class CreatePaletteProject extends Command.Service<CreatePaletteProject>()(
  "commandPalette/CreatePaletteProject",
  {
    args: {
      environmentId: Schema.NullOr(EnvironmentId),
      name: Schema.String,
      publish: Schema.NullOr(NewProjectPublishArgs),
    },
    success: CommandPaletteMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const create = yield* makeNewProjectCreator;
      return ({ environmentId, name, publish }) =>
        create({ environmentId, name }).pipe(
          Effect.match({
            onSuccess: (created) =>
              CommandPaletteMessage.CreatedNewProject({
                environmentId: created.environmentId,
                name,
                workspaceRoot: created.workspaceRoot,
                commitError: created.commitError,
                publish,
              }),
            onFailure: (error) =>
              CommandPaletteMessage.FailedPaletteOperation({ message: operationErrorText(error) }),
          }),
        );
    }),
  );
}

/** apps/web's publishNewRepository, once the new project's "Created" toast showed. */
export class PublishPaletteProject extends Command.Service<PublishPaletteProject>()(
  "commandPalette/PublishPaletteProject",
  {
    args: {
      environmentId: EnvironmentId,
      workspaceRoot: Schema.String,
      publish: NewProjectPublishArgs,
    },
    success: CommandPaletteMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const publishTo = yield* makeNewProjectPublisher;
      return ({ environmentId, workspaceRoot, publish }) =>
        publishTo({ environmentId, workspaceRoot, publish }).pipe(
          Effect.match({
            onSuccess: (outcome) =>
              outcome._tag === "Published"
                ? CommandPaletteMessage.PublishedNewProject({
                    label: publish.label,
                    nameWithOwner: outcome.nameWithOwner,
                  })
                : CommandPaletteMessage.FailedPublishNewProject({
                    label: publish.label,
                    message: outcome.message,
                  }),
            onFailure: (error) =>
              CommandPaletteMessage.FailedPaletteOperation({ message: operationErrorText(error) }),
          }),
        );
    }),
  );
}

// The palette stays open until the project exists, then opens a thread in it, as apps/web does.
export class AddPaletteProject extends Command.Service<AddPaletteProject>()(
  "commandPalette/AddPaletteProject",
  {
    args: { operation: SidebarOperation, key: Schema.String },
    success: CommandPaletteMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const add = yield* makeProjectAdder;
      return ({ operation, key }) =>
        (operation._tag === "AddProject"
          ? add(operation)
          : Effect.die(new Error("AddPaletteProject takes an AddProject operation"))
        ).pipe(
          Effect.match({
            onSuccess: (project) => CommandPaletteMessage.AddedProject({ project, key }),
            onFailure: (error) =>
              CommandPaletteMessage.FailedAddProject({ key, message: operationErrorText(error) }),
          }),
        );
    }),
  );
}

/**
 * The desktop app's native folder picker, as apps/web's handleOpenProjectFromFileManager: it opens
 * in the browsed machine's pool backend, and a WSL folder goes to the backend running that
 * distro, at its Linux path. Cancelling it changes nothing.
 */
export class PickProjectFolder extends Command.Service<PickProjectFolder>()(
  "commandPalette/PickProjectFolder",
  {
    args: {
      initialPath: Schema.NullOr(Schema.String),
      environmentId: EnvironmentId,
      primaryEnvironmentId: Schema.NullOr(EnvironmentId),
      platform: Schema.String,
      environments: Schema.Array(
        Schema.Struct({ environmentId: EnvironmentId, address: Schema.NullOr(Schema.String) }),
      ),
    },
    success: Schema.Union([CommandPaletteMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      const wslState = host.wsl.getState.pipe(Effect.orElseSucceed(() => null));
      return (input) =>
        Effect.gen(function* () {
          const isPrimary = input.environmentId === input.primaryEnvironmentId;
          const address =
            input.environments.find(
              (environment) => environment.environmentId === input.environmentId,
            )?.address ?? null;
          const wsl = isPrimary && input.platform === "Linux" ? yield* wslState : null;
          const target = pickerTargetOf({ backendId: desktopBackendIdOf(address), isPrimary, wsl });
          const picked = yield* host.pickFolder({
            ...(input.initialPath === null ? {} : { initialPath: input.initialPath }),
            ...(target === null ? {} : { targetEnvironmentId: target }),
          });
          if (picked === null) return Component.noop;
          if (parseWslUncPath(picked) === null) {
            return CommandPaletteMessage.PickedProjectFolder({
              path: picked,
              environmentId: input.environmentId,
            });
          }
          const selection = resolveWslFolder({
            path: picked,
            environments: input.environments,
            primaryEnvironmentId: input.primaryEnvironmentId,
            wsl: wsl ?? (yield* wslState),
          });
          return selection === null
            ? CommandPaletteMessage.PickedUnmatchedWslFolder()
            : CommandPaletteMessage.PickedProjectFolder({
                path: selection.linuxPath,
                environmentId: selection.environmentId,
              });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              CommandPaletteMessage.FailedPaletteOperation({ message: error.message }),
            ),
          ),
        );
    }),
  );
}

/** apps/web's clone lookup: the host's own name and clone URL for a typed repository. */
export class LookupCloneRepository extends Command.Service<LookupCloneRepository>()(
  "commandPalette/LookupCloneRepository",
  {
    args: {
      environmentId: EnvironmentId,
      provider: SourceControlProviderKind,
      repository: Schema.String,
    },
    success: CommandPaletteMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeInEnvironment,
      (inEnvironment) =>
        ({ environmentId, provider, repository }) =>
          inEnvironment(
            environmentId,
            Effect.gen(function* () {
              const client = yield* Effect.flatMap(
                Effect.service(T3Rpc.T3Rpc),
                (rpc) => rpc.client,
              );
              return yield* client[WS_METHODS.sourceControlLookupRepository]({
                provider,
                repository,
              });
            }),
          ).pipe(
            Effect.match({
              onSuccess: (info) =>
                CommandPaletteMessage.FoundCloneRepository({
                  remoteUrl: getDefaultCloneUrl(info),
                  repository: info.nameWithOwner,
                }),
              onFailure: (error) =>
                CommandPaletteMessage.FailedCloneLookup({ message: error.message }),
            }),
          ),
    ),
  );
}

/** apps/web's restart: on the thread's own environment, which keeps the conversation. */
export class RestartAgentSession extends Command.Service<RestartAgentSession>()(
  "commandPalette/RestartAgentSession",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
      cwd: Schema.String,
    },
    success: CommandPaletteMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeInEnvironment,
      (inEnvironment) =>
        ({ environmentId, ...input }) =>
          inEnvironment(
            environmentId,
            Effect.flatMap(ComposerApi.ComposerApi, (api) => api.restartAgentSession(input)),
          ).pipe(
            Effect.match({
              onSuccess: () => CommandPaletteMessage.RestartedAgentSession(),
              onFailure: (error) =>
                CommandPaletteMessage.FailedPaletteOperation({
                  message: ComposerApi.composerErrorText(error),
                }),
            }),
          ),
    ),
  );
}

/**
 * apps/web's port-forward sources: environments on another machine the desktop can tunnel to,
 * whose session lets this client operate terminals.
 */
const forwardableEnvironmentsOf = Effect.fn("forwardableEnvironmentsOf")(function* (
  environmentIds: ReadonlyArray<EnvironmentId>,
) {
  const portForwards = yield* PortForwards.PortForwards;
  const environments = yield* Environments.Environments;
  const allowed = yield* Effect.forEach(environmentIds, (environmentId) =>
    Effect.gen(function* () {
      if (!(yield* portForwards.forwardable(environmentId))) return false;
      const grants = yield* environments.sessionGrants(environmentId);
      return grants.authenticated && grants.scopes.includes(AuthTerminalOperateScope);
    }).pipe(Effect.orElseSucceed(() => false)),
  );
  return CommandPaletteMessage.ReceivedForwardableEnvironments({
    environmentIds: environmentIds.filter((_, index) => allowed[index] === true),
  });
});

/** apps/web's chooseCustomFrontend / restoreBundledFrontend; the desktop reloads the window. */
export class SwitchFrontend extends Command.Service<SwitchFrontend>()(
  "commandPalette/SwitchFrontend",
  { args: { restore: Schema.Boolean }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      DesktopShell.DesktopShell,
      (shell) =>
        ({ restore }) =>
          shell.switchFrontend(restore).pipe(Effect.as(Component.noop)),
    ),
  );
}

/** apps/web's forwardPort / stopPortForward from the Forwarded ports submenu. */
export class RunPortForward extends Command.Service<RunPortForward>()(
  "commandPalette/RunPortForward",
  {
    args: { environmentId: EnvironmentId, port: Schema.Number, stop: Schema.Boolean },
    success: Schema.Union([CommandPaletteMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(PortForwards.PortForwards, (portForwards) => ({ environmentId, port, stop }) => {
      const failed = (error: PortForwards.PortForwardError) =>
        CommandPaletteMessage.FailedPortForward({
          port,
          reason: error.reason,
          detail: error.detail,
        });
      return stop
        ? portForwards
            .stop(environmentId, port)
            .pipe(Effect.match({ onSuccess: () => Component.noop, onFailure: failed }))
        : portForwards.forward(environmentId, port).pipe(
            Effect.match({
              onSuccess: (forward) =>
                CommandPaletteMessage.ForwardedPort({ port, localPort: forward.localPort }),
              onFailure: failed,
            }),
          );
    }),
  );
}

/** apps/web's PROJECT_CONTENT_SEARCH_DEBOUNCE_MS. */
const CONTENT_SEARCH_DEBOUNCE = "120 millis";

export class SearchProjectFiles extends Command.Service<SearchProjectFiles>()(
  "commandPalette/SearchProjectFiles",
  {
    args: {
      mode: Schema.Literals(["files", "contents"]),
      cwd: Schema.String,
      query: Schema.String,
      options: SearchOptions,
    },
    success: CommandPaletteMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SidebarApi.SidebarApi;
      return ({ mode, cwd, query, options }) =>
        // A newer keystroke replaces this command, so content search waits out apps/web's
        // debounce before it asks the server.
        (mode === "files"
          ? api.searchFiles({ cwd, query }).pipe(
              Effect.map((files) =>
                files
                  .filter((file) => file.kind === "file")
                  .map((file) => ({ path: file.path, line: 0, text: "", ranges: [] })),
              ),
              Effect.map((matches) => ({ matches, truncated: false, invalidRegex: false })),
            )
          : Effect.sleep(CONTENT_SEARCH_DEBOUNCE).pipe(
              Effect.andThen(api.searchContents({ cwd, query, ...options })),
            )
        ).pipe(
          Effect.match({
            onSuccess: ({ matches, truncated, invalidRegex }) =>
              CommandPaletteMessage.FoundProjectMatches({
                cwd,
                query,
                results: matches,
                truncated,
                invalidRegex,
              }),
            onFailure: (error) =>
              CommandPaletteMessage.FailedProjectSearch({
                cwd,
                query,
                message:
                  mode === "contents"
                    ? SidebarApi.contentSearchErrorText(error)
                    : SidebarApi.sidebarErrorText(error),
                scanTimedOut: SidebarApi.isContentSearchScanTimeout(error),
              }),
          }),
        );
    }),
  );
}

/**
 * apps/web's PROJECT_CONTENT_SEARCH_SCAN_RETRY_MS: nothing tells the client when the server's
 * first scan ends, so a timed-out search tries again after this, for as long as it times out.
 */
export class WaitForSearchScan extends Command.Service<WaitForSearchScan>()(
  "commandPalette/WaitForSearchScan",
  {
    args: { query: Schema.String },
    success: CommandPaletteMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ query }) =>
      Effect.sleep("30 seconds").pipe(
        Effect.as(CommandPaletteMessage.ElapsedSearchScanWait({ query })),
      ),
    ),
  );
}

const threadIn = (props: CommandPaletteProps, ref: ScopedThreadRef | null) =>
  ref === null ? undefined : props.threads.find((candidate) => sameThreadRef(candidate.ref, ref));

const projectIn = (props: CommandPaletteProps, ref: ScopedProjectRef | undefined) =>
  ref === undefined
    ? undefined
    : props.projects.find((candidate) => sameProjectRef(candidate.ref, ref));

/** The folder file and content search look in: the open thread's checkout, else a project. */
function searchTarget(props: CommandPaletteProps) {
  const thread = threadIn(props, props.activeThread ?? null);
  const project =
    projectIn(props, thread?.groupProject) ??
    props.projects.find((candidate) => candidate.archived !== true);
  return { cwd: thread?.worktreePath ?? project?.workspaceRoot ?? null, project };
}

export const paletteSearchRoot = (props: CommandPaletteProps): string | null =>
  searchTarget(props).cwd;

/**
 * Starts a search for `query`; the file picker lists files with an empty query, as apps/web's.
 * A content query over the server's limit doesn't search, and `tooLong` says why.
 */
const searchStep = (
  props: CommandPaletteProps,
  mode: "files" | "contents",
  query: string,
  options: typeof SearchOptions.Type = NO_SEARCH_OPTIONS,
): {
  readonly searching: boolean;
  readonly tooLong: boolean;
  readonly command: ReturnType<typeof SearchProjectFiles.make> | null;
} => {
  const cwd = paletteSearchRoot(props);
  const tooLong = mode === "contents" && query.length > PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH;
  return cwd === null || tooLong || (mode === "contents" && query.trim().length === 0)
    ? { searching: false, tooLong, command: null }
    : {
        searching: true,
        tooLong,
        command: SearchProjectFiles.make({ mode, cwd, query, options }),
      };
};

const queryTooLongText = (m: M) =>
  m(msg`Search is limited to ${{ count: PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH }} characters.`);

const isSearchMode = (submenu: string | null): submenu is "files" | "contents" =>
  submenu === "files" || submenu === "contents";

const contentSearchBusy = (model: {
  readonly submenu: string | null;
  readonly searching: boolean;
}) => model.submenu === "contents" && model.searching;

function searchModeGroups(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  mode: "files" | "contents",
  m: M,
): ReadonlyArray<PaletteGroup> {
  const cwd = paletteSearchRoot(props);
  // Content search keeps the last matches on screen while the next query runs, as apps/web.
  if (
    cwd === null ||
    (mode === "files"
      ? model.searchQuery !== model.query.trim()
      : model.query.trim() === "" || model.error !== null)
  ) {
    return [];
  }
  const ranges =
    mode === "files" && /\S/.test(model.searchQuery) ? fileMatchRanges(model.searchQuery) : null;
  const items: ReadonlyArray<PaletteItem> = model.searchResults.map((result, index) => {
    const slash = result.path.lastIndexOf("/");
    const name = slash === -1 ? result.path : result.path.slice(slash + 1);
    const matched = ranges?.(result.path);
    return {
      ...(matched === undefined
        ? {}
        : { fuzzy: { label: matched.name, description: matched.path } }),
      id:
        mode === "files"
          ? `files:${result.path}:${result.line}`
          : `contents:${index}:${result.path}:${result.line}`,
      label: mode === "files" ? name : `${result.path}:${result.line}`,
      description: mode === "files" ? result.path : result.text.trim(),
      descriptionBelow: true,
      keywords: [],
      action: { _tag: "OpenFile", cwd, path: projectPanelPath(result.path), line: result.line },
    };
  });
  return items.length === 0
    ? []
    : [
        {
          id: mode,
          label:
            mode === "files"
              ? (searchTarget(props).project?.title ?? m(msg("Files")))
              : m(msg({ context: "search results" })`Matches`),
          items,
        },
      ];
}

/** apps/web's empty states while a step takes typed text: what Enter will do with it. */
function inputEmptyState(
  model: CommandPaletteModel,
  browse: PaletteBrowse,
  createsFolder: boolean,
  m: M,
): string | null {
  switch (model.inputMode) {
    case "clone-url":
      return m(msg("Enter a Git clone URL and press Enter to continue."));
    case "clone-repository":
      return m(msg("Enter a repository path and press Enter to look it up."));
    case "clone-destination":
      return m(msg("Choose a destination path and press Enter to clone."));
    case "new-project":
      return m(msg("Press Enter to create the project."));
    default:
      return browse.relativeNeedsProject
        ? m(msg("Relative paths require an active project."))
        : createsFolder
          ? m(msg("Press Enter to create this folder and add it as a project."))
          : null;
  }
}

/** apps/web's ProjectFilePicker and ProjectContentSearchDialog empty states. */
function searchEmptyState(props: CommandPaletteProps, model: CommandPaletteModel, m: M): string {
  if (paletteSearchRoot(props) === null) return m(msg("Open a project to search its files."));
  if (model.error !== null) return model.error;
  const typed = model.query.trim().length > 0;
  if (model.submenu === "files") {
    if (model.searching) {
      return typed ? m(msg("Searching workspace files…")) : m(msg("Indexing workspace files…"));
    }
    return typed ? m(msg("No matching files.")) : m(msg("No files found."));
  }
  if (model.searching) return m(msg("Searching…"));
  return typed ? m(msg("No results found.")) : m(msg("Type to search across your project."));
}

const PaletteInput = Html.ref("CommandPaletteInput", "input");
// SidebarApi sends two letters only for titles below the older-settled cut.
const MESSAGE_SEARCH_MIN_LENGTH = 2;

const THREAD_GROUPS = new Set(["threads", "recent-threads", "messages"]);

function linkedThreadGroup(
  linked: NonNullable<CommandPaletteProps["linkedThreads"]>,
  m: M,
): PaletteGroup {
  return {
    id: "linked-threads",
    label: m(msg("Threads")),
    items: linked.map((thread) => ({
      id: `linked:${threadKey(thread.thread)}`,
      label: thread.title || m(msg("Untitled thread")),
      description: thread.archived ? m(msg("Archived thread")) : m(msg("Linked thread")),
      keywords: [],
      action: { _tag: "SelectThread", thread: thread.thread },
    })),
  };
}

/** The machine triage and pull request links target: the open thread's, else the primary. */
const screenEnvironmentId = (props: CommandPaletteProps) =>
  props.activeThread?.environmentId ?? props.primaryEnvironmentId ?? null;

function featuresOnScreen(props: CommandPaletteProps, model: CommandPaletteModel) {
  const features =
    model.features?.environmentId === screenEnvironmentId(props) ? model.features : null;
  return {
    triageAvailable: features?.triage === true,
    previewInFront: isElectron && model.previewInFront,
    linkPullRequestAvailable: features?.loaded === true,
  };
}

/** What the palette's queries hold that its rows read. */
interface PaletteResults {
  readonly messages: Component.KeyedResults<typeof SearchThreadMessages>;
  readonly messagesAcross: Component.KeyedResults<typeof SearchThreadMessages>;
  readonly theme: AsyncResult.AsyncResult<CoreThemeState, never>;
  readonly configs: Component.KeyedResults<typeof LiveServerConfig>;
  readonly favicons: Component.KeyedResults<typeof LiveProjectFavicon>;
  readonly draft: AsyncResult.AsyncResult<StoredDraft | null, never>;
  readonly subagents: Query.Result<typeof LiveSubagentsSummary>;
  readonly highlighted: AsyncResult.AsyncResult<Query.Success<typeof HighlightSearchLines>, never>;
  readonly browse: AsyncResult.AsyncResult<
    FilesystemBrowseResult,
    Query.Error<typeof BrowseFilesystem>
  >;
  readonly discovery: Query.Result<typeof GetSourceControlDiscovery>;
  readonly servers: Query.Result<typeof LivePreviewServers>;
  readonly previewUrl: Query.Result<typeof LivePreviewTabUrl>;
}

/**
 * The copy row for the right panel's tab in front: App's, or for a browser tab the page it shows
 * now, as apps/web's palette reads the tab's live address. A tab showing no page has no row.
 */
function panelCopyRowOf(props: CommandPaletteProps, results: PaletteResults, m: M) {
  if (props.panelPreview == null) return props.panelCopy ?? null;
  const url = Option.getOrNull(AsyncResult.value(results.previewUrl));
  const target =
    url === null
      ? null
      : panelCopyTarget({ surface: { kind: "preview", url }, workspaceRoot: "" }, m);
  return target === null || target === "wait"
    ? null
    : { title: target.paletteTitle, description: target.description, keywords: target.keywords };
}

const NO_MATCHES = { matches: [], threads: [], pending: false, error: null } as const;
const searchedThreads = new WeakMap<
  PaletteResults["messages"],
  {
    readonly matches: ReadonlyArray<ThreadMessageMatch>;
    readonly threads: ReadonlyArray<SidebarThread>;
    readonly pending: boolean;
    readonly error: SidebarApi.SidebarError | null;
  }
>();

/** One machine's search, or several machines', which wait longer before they ask. */
const messageResultsOf = (results: Pick<PaletteResults, "messages" | "messagesAcross">) =>
  results.messagesAcross.length === 0 ? results.messages : results.messagesAcross;

/** Every environment's message search for the typed query; an unsettled one adds nothing yet. */
function messageSearchOf(results: PaletteResults["messages"]) {
  if (results.length === 0) return NO_MATCHES;
  const cached = searchedThreads.get(results);
  if (cached !== undefined) return cached;
  const settled = results.flatMap((entry) =>
    AsyncResult.isSuccess(entry.result) && !entry.result.waiting ? [entry.result.value] : [],
  );
  const search = {
    matches: settled.flatMap((value) => value.matches),
    threads: settled.flatMap((value) => value.threads.map(sidebarThreadOf)),
    pending: results.some((entry) => entry.result.waiting),
    error: results.reduce<SidebarApi.SidebarError | null>(
      (found, entry) => found ?? Option.getOrNull(AsyncResult.error(entry.result)),
      null,
    ),
  };
  searchedThreads.set(results, search);
  return search;
}

/** Found folder icons by `projectKey`. */
type ProjectFaviconUrls = ReadonlyMap<string, string>;

const faviconMaps = new WeakMap<
  PaletteResults["favicons"],
  { readonly projects: ReadonlyArray<SidebarProject>; readonly urls: ProjectFaviconUrls }
>();
const faviconsOf = (
  projects: ReadonlyArray<SidebarProject>,
  results: PaletteResults["favicons"],
) => {
  const cached = faviconMaps.get(results);
  if (cached?.projects === projects) return cached.urls;
  const urls = new Map<string, string>();
  for (const folder of projects.flatMap(faviconFolders)) {
    const url = results.find(
      ({ args }) =>
        args.environmentId === folder.ref.environmentId && args.cwd === folder.workspaceRoot,
    );
    const found = url === undefined ? null : Option.getOrNull(AsyncResult.value(url.result));
    if (found != null) urls.set(projectKey(folder.ref), found);
  }
  faviconMaps.set(results, { projects, urls });
  return urls;
};

/** The folders whose icon files a project row may show: its own, then a group's fallbacks. */
const faviconFolders = (project: SidebarProject) => [
  { ref: project.ref, workspaceRoot: project.workspaceRoot, faviconPath: project.faviconPath },
  ...(project.groupIconFallbacks ?? []).map((member) => ({
    ref: { environmentId: member.environmentId, projectId: member.id },
    workspaceRoot: member.workspaceRoot,
    faviconPath: member.faviconPath,
  })),
];

/**
 * A project's icon setting, else its folder's icon file, else the next group member's, as
 * apps/web's ProjectFavicon falls back: a repository root often has none while a nested one does.
 */
export const withFavicon = (
  project: SidebarProject | undefined,
  favicons: ProjectFaviconUrls,
): SidebarProject | undefined => {
  if (project === undefined || project.icon != null) return project;
  const own = favicons.get(projectKey(project.ref));
  if (own !== undefined) return { ...project, faviconUrl: own };
  for (const member of project.groupIconFallbacks ?? []) {
    if (member.icon != null) return { ...project, icon: member.icon };
    const url = favicons.get(
      projectKey({ environmentId: member.environmentId, projectId: member.id }),
    );
    if (url !== undefined) return { ...project, faviconUrl: url };
  }
  return project;
};

const configIn = (configs: PaletteResults["configs"], environmentId: EnvironmentId | null) => {
  const entry = configs.find((candidate) => candidate.args.environmentId === environmentId);
  return entry !== undefined && AsyncResult.isSuccess(entry.result) ? entry.result.value : null;
};

/** What the environments' configs allow, as apps/web reads each from its server config. */
/** apps/web's useAvailableSettingsSearchItems: a setting shows when any connected server offers it. */
function settingsAvailabilityOf(configs: PaletteResults["configs"]): SettingsAvailability {
  const loaded = configs.flatMap((entry) =>
    AsyncResult.isSuccess(entry.result) ? [entry.result.value] : [],
  );
  return {
    hasEnvironment: loaded.length > 0,
    cloud: hasCloudPublicConfig(),
    agentFeedback: loaded.some((config) => config.environment.capabilities.agentFeedback === true),
    fastWorktreeCheckout: loaded.some(
      (config) => config.environment.capabilities.fastWorktreeCheckout === true,
    ),
    deleteOldToolCalls: loaded.some(
      (config) => config.environment.capabilities.deleteOldToolCalls === true,
    ),
    // The palette doesn't read the primary's T3 Connect link, so only the server's own word counts.
    phoneAlertHold:
      phoneAlertHoldTargets(
        loaded.map((config) => ({
          environmentId: config.environment.environmentId,
          label: config.environment.label,
          connection: { phase: "connected" as const },
          serverConfig: config,
        })),
        () => true,
      ).length > 0,
    textGenerators: loaded.some(
      (config) => config.managedPolicy?.limits?.providers?.allowedDrivers === undefined,
    ),
    secretProviders: loaded.some((config) => config.featureFlags?.secretProviders === true),
  };
}

function capabilitiesOf(
  props: CommandPaletteProps,
  configs: PaletteResults["configs"],
): PaletteCapabilities {
  const loaded = configs.flatMap((entry) =>
    AsyncResult.isSuccess(entry.result)
      ? [{ environmentId: entry.args.environmentId, config: entry.result.value }]
      : [],
  );
  if (loaded.length === 0) return NO_CAPABILITIES;
  const scratchRoots = loaded.flatMap(({ environmentId, config }) =>
    config.scratchWorkspaceRoot == null
      ? []
      : [{ environmentId, root: config.scratchWorkspaceRoot }],
  );
  const offersScratch = (environmentId: EnvironmentId | null | undefined) =>
    environmentId != null && scratchRoots.some((root) => root.environmentId === environmentId);
  const screen = screenEnvironmentId(props);
  // apps/web's scratchEnvironmentId: the primary, else the screen's, else the only one offering.
  const scratchEnvironmentId = offersScratch(props.primaryEnvironmentId)
    ? (props.primaryEnvironmentId ?? null)
    : offersScratch(screen)
      ? screen
      : scratchRoots.length === 1
        ? (scratchRoots[0]?.environmentId ?? null)
        : null;
  const thread =
    props.activeThread == null ? null : configIn(configs, props.activeThread.environmentId);
  return {
    pullRequests: true,
    issues: loaded.some(({ config }) => config.environment.capabilities.issues === true),
    workflows: loaded.some(({ config }) => config.settings.workflowsEnabled),
    projectOrganization: loaded.flatMap(({ environmentId, config }) =>
      config.environment.capabilities.projectOrganization === true ? [environmentId] : [],
    ),
    newProjects: loaded.flatMap(({ environmentId, config }) =>
      config.newProjectsRoot === undefined ? [] : [environmentId],
    ),
    scratchEnvironmentId,
    scratchRoots,
    guestSharing:
      thread !== null &&
      thread.settings.guestSharingEnabled &&
      managedCapabilityDenial(thread.managedPolicy, "connect") === undefined,
    threadFind: thread?.threadFind === true,
    threadMoves: offersLinkedEnvironments(thread),
  };
}

/** apps/web's prompt links for the open thread's saved draft, with its repository and model. */
function promptLinksFor(props: CommandPaletteProps, results: PaletteResults) {
  const draft = Option.getOrNull(AsyncResult.value(results.draft));
  const thread = threadIn(props, props.activeThread ?? null);
  if (draft === null || thread === undefined) return null;
  const driver =
    configIn(results.configs, thread.environmentId)?.providers.find(
      (provider) => provider.instanceId === thread.provider,
    )?.driver ?? null;
  return promptLinksOf({
    draft: draft.text,
    repositoryIdentity: projectIn(props, thread.groupProject)?.repositoryIdentity,
    provider: driver,
    model: thread.model,
  });
}

/** The forwardable environments whose servers serve the preview tunnel, as apps/web's canForwardPorts. */
const forwardSourceIds = (
  model: Pick<CommandPaletteModel, "forwardableEnvironments">,
  configs: PaletteResults["configs"],
): ReadonlyArray<EnvironmentId> =>
  model.forwardableEnvironments.filter((environmentId) => {
    const config = configIn(configs, environmentId);
    return config !== null && allowsPreviewTunnel(config);
  });

/** apps/web's Forwarded ports rows: the forwards, the sources, and the open thread's servers. */
function portForwardsOf(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  results: PaletteResults,
): PalettePortForwards {
  const sources = forwardSourceIds(model, results.configs);
  const thread = props.activeThread ?? null;
  const threadServers =
    thread === null || !sources.includes(thread.environmentId)
      ? []
      : Option.getOrElse(AsyncResult.value(results.servers), () => [])
          .filter(
            (server) =>
              server.terminal?.threadId === thread.threadId ||
              server.agent?.threadId === thread.threadId,
          )
          .map((server) => ({
            environmentId: thread.environmentId,
            port: server.port,
            processName: server.processName,
          }));
  return {
    forwards: model.portForwards.map((forward) => ({
      ...forward,
      url: PortForwards.forwardedUrl(forward),
    })),
    sources: sources.map((id) => ({
      id,
      label: model.environments.find((environment) => environment.id === id)?.label ?? id,
    })),
    threadServers,
  };
}

/** The primary server's keymap, which the rows' shortcut labels and in-palette keys follow. */
const keybindingsIn = (props: CommandPaletteProps, configs: PaletteResults["configs"]) => {
  const entry = configs.find(
    (candidate) => candidate.args.environmentId === props.primaryEnvironmentId,
  );
  return keybindingsOf(entry?.result ?? AsyncResult.initial());
};

/** The machine a typed path browses: the folder pick's thread's, the add-project step's, else the primary. */
function browseEnvironmentOf(props: CommandPaletteProps, model: CommandPaletteModel) {
  if (model.inputMode === "workspace-folder") {
    return model.workspaceFolder?.thread.environmentId ?? null;
  }
  return (
    model.inputEnvironment ??
    sourcesEnvironmentOf(props, model) ??
    props.primaryEnvironmentId ??
    null
  );
}

/** The machine whose add-project sources show: the picked one, or the only one connected. */
function sourcesEnvironmentOf(props: CommandPaletteProps, model: CommandPaletteModel) {
  // A new project's Options offer a repository on the machine's signed-in hosts.
  if (model.inputMode === "new-project") {
    return model.inputEnvironment ?? props.primaryEnvironmentId ?? null;
  }
  if (model.inputMode !== null) return null;
  if (model.submenu === "add-project") {
    return model.environments.length === 1 ? (model.environments[0]?.id ?? null) : null;
  }
  return (
    model.environments.find((environment) => model.submenu === `add-project:${environment.id}`)
      ?.id ?? null
  );
}

const NON_PATH_MODES: ReadonlySet<string> = new Set([
  "new-project",
  "clone-url",
  "clone-repository",
]);

/** What apps/web's folder browsing reads besides the field: the machine, its OS, and `./`'s folder. */
function browseInputOf(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  configs: PaletteResults["configs"],
) {
  const environmentId = browseEnvironmentOf(props, model);
  const config = configIn(configs, environmentId);
  const thread = threadIn(props, props.activeThread ?? null);
  const cwd =
    model.inputMode !== "workspace-folder" &&
    thread !== undefined &&
    thread.environmentId === environmentId
      ? (thread.memberProject?.workspaceRoot ??
        projectIn(props, thread.groupProject)?.workspaceRoot ??
        null)
      : null;
  return {
    environmentId,
    config,
    platform: browsePlatformOf(config?.environment.platform.os),
    cwd,
    pinned:
      model.inputMode === "clone-destination" && model.cloneSource !== null
        ? cloneLeafName(model.cloneSource, config?.settings ?? {})
        : "",
    enabled:
      props.open &&
      environmentId !== null &&
      !isSearchMode(model.submenu) &&
      // The move picker searches its projects by folder; a typed path picks no folder there.
      model.submenu !== MOVE_THREAD_SUBMENU &&
      (model.inputMode === null || !NON_PATH_MODES.has(model.inputMode)),
  };
}

/** This session can't read folders on `environmentId`, as apps/web's useFilesystemReadAccess. */
const browseDenied = (model: CommandPaletteModel, environmentId: EnvironmentId | null) =>
  model.browseAccess !== null &&
  model.browseAccess.environmentId === environmentId &&
  !model.browseAccess.readable;

/** The machine whose folder access to check: the one a typed path or path step browses. */
const browseAccessTarget = (props: CommandPaletteProps, model: CommandPaletteModel) => {
  if (!props.open) return null;
  const pathStep = model.inputMode !== null && !NON_PATH_MODES.has(model.inputMode);
  const typedPath =
    model.inputMode === null &&
    !isSearchMode(model.submenu) &&
    isFilesystemBrowseQuery(model.query.trim());
  return pathStep || typedPath ? browseEnvironmentOf(props, model) : null;
};

const readsFolders = Effect.fn("readsFolders")(function* (environmentId: EnvironmentId) {
  const environments = yield* Environments.Environments;
  const readable = yield* environments.sessionGrants(environmentId).pipe(
    Effect.map((grants) => grants.authenticated && grants.scopes.includes(AuthFilesystemReadScope)),
    // An unreadable session leaves the browse to report its own failure.
    Effect.orElseSucceed(() => true),
  );
  return CommandPaletteMessage.ReceivedBrowseAccess({ environmentId, readable });
});

/** The typed path's folder rows and what Enter and Tab do with it; `highlighted` only sets Tab. */
function browseOf(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  m: M,
  results: Pick<PaletteResults, "configs" | "browse">,
  highlighted?: string,
): PaletteBrowse {
  const input = browseInputOf(props, model, results.configs);
  if (!input.enabled) return NOT_BROWSING;
  return paletteBrowse(
    {
      query: model.query,
      enabled: true,
      platform: input.platform,
      cwd: input.cwd,
      listing: Option.getOrNull(AsyncResult.value(results.browse)),
      pending: AsyncResult.isInitial(results.browse) || results.browse.waiting,
      pinned: input.pinned,
      highlighted,
    },
    m,
  );
}

interface BuiltGroups {
  readonly model: CommandPaletteModel;
  readonly props: CommandPaletteProps;
  readonly m: M;
  readonly results: PaletteResults;
  readonly groups: ReturnType<typeof buildGroups>;
}

/** The fields only the highlight moves; the groups read `activeIndex` only to widen content search. */
const sameRowsModel = (a: CommandPaletteModel, b: CommandPaletteModel) =>
  a === b ||
  (Object.keys(a) as Array<keyof CommandPaletteModel>).every(
    (key) =>
      key === "activeIndex" || key === "activeItem" || key === "searchWindow" || a[key] === b[key],
  );

// Moving the highlight changes the Model but not its rows, so the last build is kept for it.
let lastBuilt: BuiltGroups | null = null;

function groupsFor(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  m: M,
  results: PaletteResults,
) {
  const built = lastBuilt;
  if (
    built !== null &&
    built.props === props &&
    built.m === m &&
    built.results.messages === results.messages &&
    built.results.messagesAcross === results.messagesAcross &&
    built.results.theme === results.theme &&
    built.results.configs === results.configs &&
    built.results.draft === results.draft &&
    built.results.browse === results.browse &&
    built.results.discovery === results.discovery &&
    built.results.servers === results.servers &&
    built.results.previewUrl === results.previewUrl &&
    sameRowsModel(built.model, model)
  ) {
    return built.groups;
  }
  const groups = buildGroups(props, model, m, results);
  lastBuilt = { model, props, m, results, groups };
  return groups;
}

/** apps/web's new-project publish targets: the hosts signed in on the project's machine. */
function newProjectPublishTargetsOf(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  results: PaletteResults,
) {
  const environmentId = sourcesEnvironmentOf(props, model);
  return getNewProjectPublishTargets(
    Option.getOrNull(AsyncResult.value(results.discovery)),
    configIn(results.configs, environmentId)?.settings.offeredSourceControlProviders,
  );
}

function newProjectGroupsOf(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  m: M,
  results: PaletteResults,
) {
  const environmentId = sourcesEnvironmentOf(props, model);
  return newProjectGroups({
    targets: newProjectPublishTargetsOf(props, model, results),
    publishes: model.newProjectPublishes,
    publishKind: model.newProjectPublishKind,
    name: model.query,
    newProjectsRoot: newProjectFolderOf(configIn(results.configs, environmentId)),
    environments: newProjectEnvironmentsOf({
      environments: model.environments,
      heldEnvironmentOrder: model.heldEnvironmentOrder,
      caps: capabilitiesOf(props, results.configs),
    }),
    environmentId,
    resolve: m,
  });
}

function buildGroups(
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  m: M,
  results: PaletteResults,
) {
  const browse = browseOf(props, model, m, results);
  if (browse.browsing) return browse.groups;
  if (model.inputMode === "new-project") return newProjectGroupsOf(props, model, m, results);
  if (model.inputMode !== null) return [];
  if (isSearchMode(model.submenu)) return searchModeGroups(props, model, model.submenu, m);
  // Rows rank and label by the time, which the clock reports once the palette opens.
  if (model.now === "") return [];
  const linked =
    props.linkedThreads !== undefined &&
    model.submenu === null &&
    model.query === props.initialQuery
      ? props.linkedThreads
      : null;
  const search = messageSearchOf(messageResultsOf(results));
  const groups = buildPaletteGroups(
    {
      activeThread: props.activeThread ?? null,
      primaryEnvironmentId: props.primaryEnvironmentId ?? null,
      projects: props.projects,
      threads: props.threads,
      ...(props.projectSortOrder === undefined ? {} : { projectSortOrder: props.projectSortOrder }),
      boringSidebar: props.boringSidebar ?? null,
      // apps/web's manual order, which only apps/web writes.
      projectOrder: readUiState().projectOrder,
      archivedThreads: props.archivedThreads ?? [],
      theme: props.theme,
      query: model.query,
      submenu: model.submenu,
      messageMatches: search.matches,
      messageOrder: model.messageOrder,
      olderThreads: search.threads,
      environments: model.environments,
      heldEnvironmentOrder: model.heldEnvironmentOrder,
      environmentCount: model.environmentCount,
      capabilities: capabilitiesOf(props, results.configs),
      settingsAvailability: {
        ...settingsAvailabilityOf(results.configs),
        hiddenSettings: props.hiddenSettings === true,
      },
      promptLinks: promptLinksFor(props, results),
      panelCopy: panelCopyRowOf(props, results, m),
      now: model.now,
      ...featuresOnScreen(props, model),
      activeThreadHasSubagents: Option.match(AsyncResult.value(results.subagents), {
        onNone: () => (threadIn(props, props.activeThread ?? null)?.runningSubagents ?? 0) > 0,
        onSome: (summary) => summary.available,
      }),
      workspaceMovesAvailable:
        model.workspaceMoves?.environmentId === screenEnvironmentId(props) &&
        model.workspaceMoves.canMove,
      palette: props.palette,
      themeMode: props.themeMode,
      ...(AsyncResult.isSuccess(results.theme)
        ? {
            themes: themeLibraryOf(results.theme.value),
            currentThemeId: currentThemeIdOf(results.theme.value, props.theme),
          }
        : {}),
      keybindings: keybindingsIn(props, results.configs),
      remoteSources: addProjectRemoteSources(
        Option.getOrNull(AsyncResult.value(results.discovery)),
        configIn(results.configs, sourcesEnvironmentOf(props, model))?.settings
          .offeredSourceControlProviders,
        m,
      ),
      portForwards: portForwardsOf(props, model, results),
      customFrontend: customFrontendSwitch,
      providerFallbacks: props.providerFallbacks,
      moveThread: props.mode === "move-thread" ? (props.moveThread ?? null) : null,
      threadGroupEnvironments: results.configs.flatMap(({ args, result }) =>
        AsyncResult.isSuccess(result) && result.value.settings.threadGroupsEnabled === true
          ? [args.environmentId]
          : [],
      ),
    },
    m,
  );
  if (linked === null) return groups;
  const others = groups.filter((group) => !THREAD_GROUPS.has(group.id));
  return linked.length === 0 ? others : [linkedThreadGroup(linked, m), ...others];
}

type Resolution =
  | { readonly kind: "events"; readonly events: ReadonlyArray<CommandPaletteEvents> }
  | {
      readonly kind: "operations";
      readonly operations: ReadonlyArray<SidebarOperation>;
      readonly events?: ReadonlyArray<CommandPaletteEvents>;
    }
  | { readonly kind: "submenu"; readonly submenu: string }
  | { readonly kind: "browse"; readonly query: string }
  | {
      readonly kind: "input";
      readonly mode: PaletteInputMode;
      readonly environmentId: EnvironmentId | null;
      readonly provider: SourceControlProviderKind | null;
    }
  | {
      readonly kind: "restart";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
    }
  | { readonly kind: "triage" }
  | { readonly kind: "switch-frontend"; readonly restore: boolean }
  | { readonly kind: "without-project" }
  | {
      readonly kind: "move-thread";
      readonly thread: ScopedThreadRef;
      readonly projectId: ProjectId | null;
    }
  /** Hands the palette to the move picker, which the app opens in its place. */
  | { readonly kind: "move-workspace"; readonly thread: ScopedThreadRef }
  | { readonly kind: "link-pull-request"; readonly thread: ScopedThreadRef }
  | { readonly kind: "guest-share"; readonly thread: ScopedThreadRef }
  | { readonly kind: "project-settings"; readonly projectKey: string }
  | { readonly kind: "focus-area"; readonly backward: boolean }
  | { readonly kind: "theme"; readonly themeId: string; readonly half: "light" | "dark" | null }
  | {
      readonly kind: "port-forward";
      readonly environmentId: EnvironmentId;
      readonly port: number;
      readonly stop: boolean;
    }
  | { readonly kind: "open-url"; readonly url: string }
  | { readonly kind: "toggle-publish" }
  | { readonly kind: "new-project-environment"; readonly environmentId: EnvironmentId }
  | { readonly kind: "existing-project"; readonly environmentId: EnvironmentId }
  | { readonly kind: "none" };

function resolveThreadAction(
  props: CommandPaletteProps,
  ref: ScopedThreadRef,
  action: string,
  nowIso: string,
): Resolution {
  const thread = threadIn(props, ref);
  const events = (...list: ReadonlyArray<CommandPaletteEvents>): Resolution => ({
    kind: "events",
    events: list,
  });
  const ops = (...list: ReadonlyArray<SidebarOperation>): Resolution => ({
    kind: "operations",
    operations: list,
  });
  if (action.startsWith("group:")) {
    const id = action.slice("group:".length);
    // A member that joined from an older client may lack the group's icon.
    const copies = props.threads.flatMap((candidate) =>
      candidate.group?.id === id ? [candidate.group] : [],
    );
    const group = copies.find((copy) => copy.icon !== undefined) ?? copies[0];
    return group === undefined
      ? { kind: "none" }
      : ops(
          SidebarOperation.SetThreadGroup({
            thread: ref,
            group,
            expectedGroup: thread?.group ?? null,
          }),
        );
  }
  if (action.startsWith("snooze:")) {
    // The time the shown presets were built at, so the pick matches its label.
    const now = new Date(nowIso);
    const picked = pickSnoozePreset({
      shown: currentSnoozePresets(now),
      id: action.slice("snooze:".length),
      now,
    });
    return picked
      ? {
          kind: "operations",
          operations: [
            SidebarOperation.SnoozeUntil({ thread: ref, snoozedUntil: picked.snoozedUntil }),
          ],
          events: [CommandPaletteEvents.SnoozedThread({ thread: ref })],
        }
      : events(CommandPaletteEvents.RequestedSnoozeThread({ thread: ref }));
  }
  switch (action) {
    case "new-thread-on-branch":
      return thread?.branch
        ? events(
            CommandPaletteEvents.RequestedCreateThreadOnBranch({
              project: thread.groupProject,
              branch: thread.branch,
            }),
          )
        : { kind: "none" };
    case "pin":
      return events(CommandPaletteEvents.RequestedTogglePinThread({ thread: ref, pinned: true }));
    case "unpin":
      return events(
        CommandPaletteEvents.RequestedUnpinThread({ thread: ref, title: thread?.title ?? "" }),
      );
    case "settle":
      return events(CommandPaletteEvents.RequestedSettleThread({ thread: ref }));
    case "unsettle":
      return events(CommandPaletteEvents.RequestedUnsettleThread({ thread: ref }));
    case "unsnooze":
      return events(CommandPaletteEvents.RequestedUnsnoozeThread({ thread: ref }));
    case "regenerate-title":
      return ops(SidebarOperation.RegenerateTitle({ thread: ref }));
    case "mark-unread":
      return events(CommandPaletteEvents.RequestedMarkThreadUnread({ thread: ref }));
    case "fork":
      return events(CommandPaletteEvents.RequestedForkThread({ thread: ref }));
    case "auto-settle:enabled":
    case "auto-settle:disabled":
      return ops(
        SidebarOperation.SetAutoSettle({ thread: ref, enabled: action === "auto-settle:enabled" }),
      );
    case "copy-path": {
      const project = projectIn(props, thread?.groupProject);
      const path =
        thread?.worktreePath ?? thread?.memberProject?.workspaceRoot ?? project?.workspaceRoot;
      return path ? ops(SidebarOperation.CopyText({ text: path })) : { kind: "none" };
    }
    case "copy-branch":
      return thread?.branch
        ? ops(SidebarOperation.CopyText({ text: thread.branch }))
        : { kind: "none" };
    case "copy-thread":
      return thread
        ? ops(SidebarOperation.CopyThreadChip({ thread: ref, title: thread.title }))
        : { kind: "none" };
    case "copy-thread-id":
      return ops(SidebarOperation.CopyText({ text: ref.threadId }));
    case "archive":
      return events(CommandPaletteEvents.RequestedArchiveThread({ thread: ref }));
    case "move-workspace":
      return { kind: "move-workspace", thread: ref };
    case "continue-elsewhere":
      return events(CommandPaletteEvents.RequestedThreadHandoff({ thread: ref }));
    case "group":
      return events(CommandPaletteEvents.RequestedAddThreadToGroup({ thread: ref }));
    case "ungroup":
      return thread?.group === undefined
        ? { kind: "none" }
        : ops(
            SidebarOperation.SetThreadGroup({
              thread: ref,
              group: null,
              expectedGroup: thread.group,
            }),
          );
    case "delete":
      return events(CommandPaletteEvents.RequestedDeleteThread({ thread: ref }));
    default:
      return { kind: "none" };
  }
}

function resolveAction(props: CommandPaletteProps, action: PaletteAction, now: string): Resolution {
  const events = (...list: ReadonlyArray<CommandPaletteEvents>): Resolution => ({
    kind: "events",
    events: list,
  });
  switch (action._tag) {
    case "SelectThread":
      return events(
        CommandPaletteEvents.SelectedThread({
          thread: action.thread,
          ...(action.find === undefined ? {} : { find: action.find }),
        }),
      );
    case "CreateThread":
      return events(CommandPaletteEvents.RequestedCreateThread({ project: action.project }));
    case "CreateThreadOnBranch":
      return events(
        CommandPaletteEvents.RequestedCreateThreadOnBranch({
          project: action.project,
          branch: action.branch,
        }),
      );
    case "Navigate":
      return events(CommandPaletteEvents.RequestedNavigate({ target: action.target }));
    case "OpenSettings":
      return events(CommandPaletteEvents.RequestedOpenSettings());
    case "OpenUseInAnotherApp":
      return events(
        CommandPaletteEvents.RequestedUseInAnotherApp({ environmentId: action.environmentId }),
      );
    case "OpenSettingsSection":
      return events(
        CommandPaletteEvents.RequestedOpenSettingsSection({
          section: action.section,
          ...(action.targetId === undefined ? {} : { targetId: action.targetId }),
        }),
      );
    case "RestartAgentSession":
      return {
        kind: "restart",
        environmentId: action.environmentId,
        threadId: action.threadId,
        instanceId: action.instanceId,
        cwd: action.cwd,
      };
    case "SelectTheme":
      return events(CommandPaletteEvents.RequestedSelectTheme({ theme: action.theme }));
    case "SelectPalette":
      return events(CommandPaletteEvents.RequestedSelectPalette({ palette: action.palette }));
    case "SetBoringSidebar":
      return events(CommandPaletteEvents.RequestedSetBoringSidebar({ enabled: action.enabled }));
    case "SelectInstalledTheme":
      return { kind: "theme", themeId: action.themeId, half: action.half };
    case "FindInThread":
      return events(CommandPaletteEvents.RequestedFindInThread());
    case "FindInPreview":
      return events(CommandPaletteEvents.RequestedFindInPreview());
    case "FocusWorkspaceArea":
      return { kind: "focus-area", backward: action.backward };
    case "OpenProjectSettings": {
      const project = projectIn(props, action.project);
      return project === undefined
        ? { kind: "none" }
        : { kind: "project-settings", projectKey: scopeProjectKey(project) };
    }
    case "ShareWithGuest":
      return { kind: "guest-share", thread: action.thread };
    case "CopyPromptLink":
      return { kind: "operations", operations: [SidebarOperation.CopyText({ text: action.link })] };
    case "CopyReference":
      return events(CommandPaletteEvents.RequestedCopyReference({ target: action.target }));
    case "CopyPanelReference":
      return events(CommandPaletteEvents.RequestedCopyPanelReference());
    case "StartTriage":
      return { kind: "triage" };
    case "SwitchFrontend":
      return { kind: "switch-frontend", restore: action.restore };
    case "StartWithoutProject":
      return { kind: "without-project" };
    case "MoveThread":
      return { kind: "move-thread", thread: action.thread, projectId: action.projectId };
    case "ShowLinkedItems":
      return events(CommandPaletteEvents.RequestedShowLinkedItems({ thread: action.thread }));
    case "ShowSubagents":
      return events(CommandPaletteEvents.RequestedShowSubagents({ thread: action.thread }));
    case "LinkPullRequest":
      return { kind: "link-pull-request", thread: action.thread };
    case "ThreadAction":
      return resolveThreadAction(props, action.thread, action.action, now);
    case "Operation":
      return { kind: "operations", operations: [action.operation] };
    case "ForwardPort":
      return {
        kind: "port-forward",
        environmentId: action.environmentId,
        port: action.port,
        stop: false,
      };
    case "StopPortForward":
      return {
        kind: "port-forward",
        environmentId: action.environmentId,
        port: action.port,
        stop: true,
      };
    case "OpenExternalUrl":
      return { kind: "open-url", url: action.url };
    case "Submenu":
      return { kind: "submenu", submenu: action.submenu };
    case "BrowseTo":
      return { kind: "browse", query: action.query };
    case "EnterInput":
      return {
        kind: "input",
        mode: action.mode,
        environmentId: action.environmentId ?? null,
        provider: action.provider ?? null,
      };
    case "ToggleNewProjectPublish":
      return { kind: "toggle-publish" };
    case "SwitchNewProjectEnvironment":
      return { kind: "new-project-environment", environmentId: action.environmentId };
    case "AddExistingProject":
      return { kind: "existing-project", environmentId: action.environmentId };
    case "OpenFile":
      return events(
        CommandPaletteEvents.RequestedOpenFile({
          cwd: action.cwd,
          path: action.path,
          line: action.line,
        }),
      );
  }
}

const reset = {
  query: "",
  messageOrder: null,
  activeItem: null,
  activeIndex: 0,
  submenu: null,
  parentQuery: "",
  inputEnvironment: null,
  cloneSource: null,
  cloneProvider: null,
  cloneLookingUp: false,
  newProjectPublishes: false,
  newProjectPublishKind: null,
  newProjectHostPickerOpen: false,
  inputMode: null,
  searchResults: [],
  searchQuery: "",
  searching: false,
  searchTruncated: false,
  searchWindow: INITIAL_CONTENT_SEARCH_WINDOW,
  searchGeneration: 0,
  searchOptions: NO_SEARCH_OPTIONS,
  searchInvalidRegex: false,
  searchRoot: null,
  error: null,
  workspaceFolder: null,
  workspaceFolderPending: false,
  addingProject: null,
  heldEnvironmentOrder: [],
} satisfies Partial<CommandPaletteModel>;

const ACTION_ICONS: Record<string, LucideIconNode> = {
  "action:new-thread": SquarePen,
  "action:new-thread-in": SquarePen,
  "action:add-project": FolderPlus,
  "action:open-file-picker": FileSearch,
  "action:search-project-contents": TextSearch,
  "action:pull-requests": GitPullRequest,
  "action:issues": CircleDot,
  "action:workflows": Workflow,
  "action:usage": ChartNoAxesColumn,
  "action:wrapped": Gift,
  "action:settings": Settings,
  "action:theme": Palette,
  "action:toggle-boring-sidebar": Folder,
  "action:toggle-theme": Monitor,
  "action:diff": PanelRight,
  "action:terminal": SquareTerminal,
  "action:sidebar": PanelLeft,
  "action:project-pin": Pin,
  "action:project-settings": Folder,
  "action:triage": Bug,
  "action:find-current-thread": TextSearch,
  "action:find-in-browser-page": TextSearch,
  "action:copy-thread-reference": Link,
  "action:copy-thread-link": Link,
  "action:restart-agent-session": RotateCcw,
  "action:link-pull-request": Link2,
  "action:open-thread-pull-requests": Link2,
  "action:new-thread-without-project": MessageSquareDashed,
  "move-to:no-project": MessageSquareDashed,
  "action:port-forwards": Cable,
  "action:custom-frontend": AppWindow,
  "custom-frontend:use": AppWindow,
  "custom-frontend:restore": RotateCcw,
  "port-forward:open": ExternalLink,
  "port-forward:copy": ClipboardCopy,
  "port-forward:stop": Square,
  "add:local": FolderPlus,
  "add:new": FolderPlus,
  "theme:light": Sun,
  "theme:dark": Moon,
};

/** What rows draw besides their item: project icons and each thread's provider. */
interface RowLook {
  readonly pullRequestOf: (thread: SidebarThread) => PullRequestStatus | null;
  readonly projects: ReadonlyArray<SidebarProject>;
  /** The move picker's projects, which list group members the sidebar folds away. */
  readonly moveProjects: ReadonlyArray<ProjectItem>;
  readonly favicons: ProjectFaviconUrls;
  readonly configs: PaletteResults["configs"];
  readonly dark: boolean;
}

/** apps/web's per-row icon: a muted 16px Lucide glyph, or the project's avatar. */
function rowIcon(h: Html.H<CommandPaletteMessage>, item: PaletteItem, look: RowLook) {
  const action = item.action;
  if (action._tag === "MoveThread" && action.projectId !== null) {
    const ref = { environmentId: action.thread.environmentId, projectId: action.projectId };
    const member = look.moveProjects.find((project) => sameProjectRef(projectRefOf(project), ref));
    return ProjectAvatar(
      h,
      withFavicon(
        look.projects.find((project) => sameProjectRef(project.ref, ref)) ??
          (member === undefined ? undefined : sidebarProjectOf(member)),
        look.favicons,
      ),
      16,
    );
  }
  if (action._tag === "CreateThread" && item.id !== "action:new-thread") {
    return ProjectAvatar(
      h,
      withFavicon(
        look.projects.find((project) => sameProjectRef(project.ref, action.project)),
        look.favicons,
      ),
      16,
    );
  }
  if (action._tag === "BrowseTo") {
    return LucideIcon(h, item.id === "browse:up" ? CornerLeftUp : Folder, { size: 16 }).attr(
      "class",
      "size-4 shrink-0 text-icon-muted",
    );
  }
  const node =
    ACTION_ICONS[item.id] ??
    (item.menuIcon !== undefined
      ? MENU_ICONS[item.menuIcon]
      : action._tag === "SelectThread"
        ? MessageSquare
        : action._tag === "OpenFile"
          ? File
          : action._tag === "OpenSettingsSection"
            ? Settings
            : action._tag === "SelectPalette" || action._tag === "SelectInstalledTheme"
              ? Palette
              : null);
  return node === null
    ? null
    : LucideIcon(h, node, { size: 16 }).attr("class", "size-4 shrink-0 text-icon-muted");
}

/** apps/web's CommandPaletteResultRow: icon, title over an optional description, trailing hints. */
function RowLabel(h: Html.H<CommandPaletteMessage>, item: PaletteItem) {
  const at = item.strong ? item.label.lastIndexOf(item.strong) : -1;
  if (item.strong === undefined || at === -1) return item.label;
  return [
    item.label.slice(0, at),
    h.span.class("font-semibold").children(item.strong),
    item.label.slice(at + item.strong.length),
  ];
}

/** apps/web's HighlightedFuzzyText: the matched characters bold over muted text. */
function FuzzyText(
  h: Html.H<CommandPaletteMessage>,
  value: string,
  ranges: ReadonlyArray<MatchRange>,
) {
  let cursor = 0;
  const parts = ranges.flatMap(([start, end]) => {
    const before = value.slice(cursor, start);
    cursor = end;
    return [
      before,
      h.strong.class("font-semibold text-foreground").children(value.slice(start, end)),
    ];
  });
  return h.span.class("text-muted-foreground").children(parts, value.slice(cursor));
}

const metaDot = (h: Html.H<CommandPaletteMessage>) =>
  h.span.class("shrink-0 text-muted-foreground/50").children("·");

/** apps/web's ThreadCommandSubtitle: project · machine · checkout · provider · current. */
function ThreadSubtitleLine(
  h: Html.H<CommandPaletteMessage>,
  m: M,
  item: PaletteItem,
  subtitle: ThreadSubtitle,
  look: RowLook,
) {
  const thread = item.thread;
  const driver =
    thread === undefined
      ? undefined
      : configIn(look.configs, thread.ref.environmentId)?.providers.find(
          (provider) => provider.instanceId === thread.provider,
        )?.driver;
  const harness = ProviderGlyph(h, driver, look.dark);
  const { projectTitle, branch } = subtitle;
  // A thread without a project still names its machine.
  const environment = subtitle.environment.trim() || null;
  const located = projectTitle !== null || environment !== null;
  return h.span
    .class("inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground/70")
    .children(
      // apps/web: each label shrinks in turn, so a long one cannot push the rest over it.
      projectTitle !== null &&
        subtitle.project !== undefined &&
        ProjectAvatar(h, withFavicon(subtitle.project, look.favicons), 12),
      projectTitle !== null &&
        h.span
          .class("max-w-max flex-1 truncate")
          .attr("dir", textDirection(projectTitle))
          .children(projectTitle),
      projectTitle !== null && environment !== null && metaDot(h),
      environment !== null &&
        h.span
          .class("max-w-max flex-1 truncate")
          .attr("dir", textDirection(environment))
          .children(environment),
      branch !== null && [
        located && metaDot(h),
        LucideIcon(h, subtitle.worktree ? FolderGit2 : Folder, { size: 12 })
          .attr("class", "size-3 shrink-0 text-muted-foreground/70")
          .attr("aria-hidden", "true"),
        MiddleTruncate(h, branch, { className: "max-w-max flex-1" }),
      ],
      harness !== null && [
        (located || branch !== null) && metaDot(h),
        harness.attr("class", "size-3 shrink-0 opacity-70"),
      ],
      subtitle.current && [
        (located || branch !== null || harness !== null) && metaDot(h),
        h.span.class("max-w-max flex-1 truncate").children(m(msg("Current thread"))),
      ],
    );
}

/**
 * apps/web's ThreadRowLeadingStatus pull request icon: its state, with the number and title in a
 * tooltip; a link whose status has not loaded shows a muted icon.
 */
function PullRequestStatusIcon(
  h: Html.H<CommandPaletteMessage>,
  id: string,
  status: PullRequestStatus,
) {
  const icon = LucideIcon(h, PR_BADGE_ICONS[status.icon], { size: 12 }).attr("class", "size-3");
  const tooltip = status.tooltip;
  if (tooltip === null) {
    return h.span
      .attr("role", "img")
      .attr("aria-label", status.label)
      .class("inline-flex shrink-0", status.tone)
      .children(icon);
  }
  return Tooltip.Trigger(h, {
    key: `pr-status:${id}`,
    label: h.span
      .class(
        "flex max-w-[min(34rem,calc(100vw-2rem))] items-stretch overflow-hidden whitespace-nowrap",
      )
      .children(
        h.span.class("shrink-0 pr-2 font-medium").children(tooltip.lead),
        h.span.attr("aria-hidden", "true").class("min-h-4 shrink-0 border-border/70 border-l"),
        h.span
          .class("min-w-0 truncate pl-2")
          .attr("dir", textDirection(tooltip.title))
          .children(tooltip.title),
      ),
    // An `a` without `href` is not interactive, so it may sit in the row's button; hover shows it.
    render: (trigger) =>
      trigger(
        h.a
          .attr("role", "img")
          .attr("aria-label", status.label)
          .class("inline-flex shrink-0 items-center justify-center", status.tone)
          .children(icon),
      ),
  });
}

/** apps/web's ThreadStatusLabel: a dot and, from the md breakpoint, the status. */
function StatusPill(h: Html.H<CommandPaletteMessage>, status: ThreadStatusPill) {
  return h.span
    .attr("role", "img")
    .attr("aria-label", status.label)
    .attr("title", status.label)
    .class("inline-flex shrink-0 items-center gap-1 text-3xs", status.colorClass)
    .children(
      h.span.class(
        "h-1.5 w-1.5 rounded-full",
        status.dotClass,
        status.pulse && "motion-safe:animate-status-pulse",
      ),
      h.span.class("hidden md:inline").children(status.label),
    );
}

function PaletteRow(
  h: Html.H<CommandPaletteMessage>,
  item: PaletteItem,
  options: {
    readonly active: boolean;
    readonly index: number;
    readonly look: RowLook;
    readonly m: M;
    readonly pinShortcut: string | null;
    readonly hostPickerOpen: boolean;
  },
) {
  const icon = rowIcon(h, item, options.look);
  const subtitle =
    item.match !== undefined
      ? SearchMatchExcerpt(h, options.m, item.match)
      : item.hint !== undefined
        ? SearchMatchHintText(h, options.m, item.hint)
        : item.subtitle !== undefined
          ? ThreadSubtitleLine(h, options.m, item, item.subtitle, options.look)
          : item.fuzzy !== undefined && item.description !== undefined
            ? FuzzyText(h, item.description, item.fuzzy.description)
            : item.description;
  const pullRequest =
    item.thread === undefined || item.fuzzy !== undefined
      ? null
      : options.look.pullRequestOf(item.thread);
  const leading = pullRequest !== null || item.status !== undefined;
  const title =
    item.fuzzy !== undefined
      ? FuzzyText(h, item.label, item.fuzzy.label)
      : !leading
        ? RowLabel(h, item)
        : [
            pullRequest !== null && PullRequestStatusIcon(h, item.id, pullRequest),
            item.status !== undefined && StatusPill(h, item.status),
            h.span.class("truncate").children(RowLabel(h, item)),
          ];
  const titleClass = !leading
    ? "truncate text-sm text-foreground"
    : "flex min-w-0 items-center gap-1.5 text-sm text-foreground";
  const inlineDescription = inlineDescriptionOf(item);
  const hasDescription =
    inlineDescription === null &&
    (item.match !== undefined ||
      item.hint !== undefined ||
      item.subtitle !== undefined ||
      (item.description !== undefined && item.description.length > 0));
  const row = PlainButton(h, {
    onPress: CommandPaletteMessage.PressedItem({ paletteItemId: item.id }),
  });
  const action = item.action;
  // apps/web drags a thread row out onto a composer as context; the palette closes as it starts.
  const draggableRow =
    action._tag === "SelectThread"
      ? row
          .draggable({ [THREAD_DRAG_TYPE]: threadKey(action.thread) }, { effectAllowed: "move" })
          .on("dragstart", () => CommandPaletteMessage.StartedThreadDrag())
      : row;
  const leased =
    item.thread === undefined
      ? draggableRow
      : draggableRow.onMount(LeasePaletteRowNearViewport({ row: threadKey(item.thread.ref) }));
  const button = leased
    .key(item.id)
    .ref(PaletteRowRef.at(item.id))
    .attr("id", `palette-item-${item.id}`)
    .attr("role", "option")
    .attr("aria-selected", options.active ? "true" : "false")
    .attr("aria-checked", item.toggled === undefined ? undefined : item.toggled ? "true" : "false")
    .attr("aria-disabled", item.disabled ? "true" : undefined)
    .attr("aria-label", item.label)
    .attr("data-active", options.active ? "true" : undefined)
    // Moves only: a row that opens under a resting pointer is not picked, as in apps/web.
    .on("pointermove", CommandPaletteMessage.HoveredItem({ index: options.index }))
    .class(
      "flex min-h-8 w-full select-none items-center gap-2 rounded-sm px-2 py-1.5 text-left text-base outline-none sm:min-h-7 sm:text-sm",
      item.disabled
        ? "cursor-default opacity-64"
        : options.active
          ? `cursor-pointer bg-accent text-accent-foreground dark:not-forced-colors:bg-foreground/8 dark:not-forced-colors:text-foreground ${ACTIVE_ITEM_FORCED_COLORS}`
          : "cursor-pointer",
    )
    .children(
      // apps/web keeps the slot when a row has no icon, so titles still line up.
      PickerRowContent(h, {
        variant: "palette",
        icon,
        title: [
          h.span
            .class(titleClass)
            .attr("dir", leading ? undefined : textDirection(item.label))
            .children(title),
          inlineDescription !== null &&
            h.span
              .class("min-w-0 max-w-[45%] shrink-0 truncate text-xs text-muted-foreground/70")
              .attr("dir", textDirection(inlineDescription))
              .children(inlineDescription),
          hasDescription && item.context !== undefined
            ? h.span
                .class("max-w-[45%] shrink-0 truncate text-xs text-muted-foreground/70")
                .children(item.context)
            : null,
        ],
        description: hasDescription
          ? h.span
              // A project's path reads left to right, as apps/web.
              .attr("dir", item.descriptionBelow === true ? "ltr" : undefined)
              .class("min-w-0 truncate text-xs text-muted-foreground/70")
              .children(subtitle)
          : undefined,
      }),
      item.checked === true &&
        LucideIcon(h, Check, { size: 16 }).attr(
          "class",
          "ms-auto size-4 shrink-0 text-muted-foreground/70",
        ),
      // apps/web's Options checkbox, which only shows the row's state.
      item.toggled !== undefined &&
        h.span
          .attr("aria-hidden", "true")
          .class(
            "pointer-events-none ms-auto inline-flex size-4 shrink-0 items-center justify-center rounded-[.25rem] border",
            item.toggled
              ? "border-primary bg-primary text-primary-foreground"
              : "border-foreground/55 bg-background",
          )
          .children(item.toggled && LucideIcon(h, Check, { size: 14 })),
      item.trailing !== undefined &&
        h.span.class("ms-auto shrink-0 text-xs text-muted-foreground/70").children(item.trailing),
      // apps/web's Setup Required button; the row itself opens the host's settings here.
      item.setupRequired !== undefined &&
        h.span
          .class("ms-auto flex shrink-0")
          .attr("title", item.setupRequired)
          .children(
            Badge(h, { variant: "warning", size: "sm" }).children(options.m(msg("Setup Required"))),
          ),
      item.shortcut !== undefined && CommandShortcut(h, item.shortcut),
      item.action._tag === "Submenu" &&
        LucideIcon(h, ChevronRight, { size: 16 }).attr(
          "class",
          "-me-0.5 ms-auto size-4 shrink-0 text-muted-foreground/70",
        ),
    );
  const hostPicker = item.hostPicker;
  if (hostPicker !== undefined) {
    // apps/web's NewProjectPublishHostPicker, before the checkbox; a sibling, as the pin is.
    return h.div
      .key(item.id)
      .attr("role", "none")
      .class("relative flex min-w-0 flex-col")
      .children(
        button.class("pe-28"),
        h.span.class("absolute top-1/2 end-8 flex -translate-y-1/2").children(
          Select.Root(h, {
            key: `${item.id}:host`,
            props: {
              open: options.hostPickerOpen,
              items: hostPicker.hosts.map((host) => ({ value: host.kind, label: host.label })),
              value: hostPicker.value,
            },
            onEmit: Select.events(h, {
              onOpen: () => CommandPaletteMessage.RequestedNewProjectHostPicker({ open: true }),
              onClose: () => CommandPaletteMessage.RequestedNewProjectHostPicker({ open: false }),
              onPick: (value) =>
                isSourceControlProviderKind(value)
                  ? CommandPaletteMessage.PickedNewProjectHost({ kind: value })
                  : undefined,
            }),
            view: (select) =>
              h.div.class("contents").children(
                Select.Trigger(h, select, {
                  size: "compact",
                  variant: "ghost",
                  width: "w-auto",
                }).attr("aria-label", options.m(msg("Host for the new repository"))),
                Select.Content(h, select, {
                  children: hostPicker.hosts.map((host) =>
                    Select.Item(h, select, { value: host.kind, label: host.label }).key(host.kind),
                  ),
                }),
              ),
          }),
        ),
      );
  }
  const pin = item.pin;
  if (pin === undefined) return button;
  // apps/web's ProjectPinButton: a pinned row always shows its pin, others while highlighted.
  // A sibling of the row's button, since a button cannot hold another.
  const pinLabel = pin.pinned
    ? options.m(msg`Unpin ${{ name: pin.name }}`)
    : options.m(msg`Pin ${{ name: pin.name }}`);
  return h.div
    .key(item.id)
    .attr("role", "none")
    .class("relative flex min-w-0 flex-col")
    .children(
      button.class(item.action._tag === "Submenu" ? "pe-14" : "pe-9"),
      h.span
        .class(
          "absolute top-1/2 flex -translate-y-1/2",
          item.action._tag === "Submenu" ? "end-7" : "end-1.5",
          pin.pinned || options.active ? "" : "opacity-0 pointer-coarse:opacity-100",
        )
        .children(
          Button(h, {
            // apps/web's pin buttons take no focus from a press, which would leave the menu.
            element: h.button.on("mousedown", () => undefined, { preventDefault: "always" }),
            variant: "ghost-muted",
            size: "icon-xs",
            onPress: CommandPaletteMessage.PressedPinItem({ paletteItemId: item.id }),
          })
            .attr("tabindex", "-1")
            .attr("aria-label", pinLabel)
            .attr(
              "title",
              options.pinShortcut === null
                ? pinLabel
                : options.m(msg`${{ action: pinLabel }} (${{ shortcut: options.pinShortcut }})`),
            )
            .class("group/pin")
            .children(
              pin.pinned
                ? [
                    h.span
                      .key("pin")
                      .class("inline-flex group-hover/pin:hidden")
                      .children(LucideIcon(h, Pin, { size: 14 })),
                    h.span
                      .key("unpin")
                      .class("hidden group-hover/pin:inline-flex")
                      .children(LucideIcon(h, PinOff, { size: 14 })),
                  ]
                : LucideIcon(h, Pin, { size: 14 }),
            ),
        ),
    );
}

function FooterHint(
  h: Html.H<CommandPaletteMessage>,
  keys: ReadonlyArray<string | LucideIconNode>,
  label: string,
) {
  return KbdGroup(h)
    .class("font-sans")
    .children(
      keys.map((key) =>
        Kbd(h, { tone: "strong" }).children(
          typeof key === "string" ? key : LucideIcon(h, key, { size: 12 }),
        ),
      ),
      h.span.children(label),
    );
}

/**
 * The connected machines the palette's message search asks for the typed query, one entry each,
 * from each machine's older-settled cut and, with two or more saved, with its name, as apps/web.
 */
function messageSearchArgs(props: CommandPaletteProps, model: CommandPaletteModel, m: M) {
  const query = model.query.trim();
  if (
    !props.open ||
    model.inputMode !== null ||
    model.submenu !== null ||
    model.query.startsWith(">") ||
    isFilesystemBrowseQuery(query) ||
    query.length < MESSAGE_SEARCH_MIN_LENGTH
  ) {
    return [];
  }
  return model.environments.map((environment) => {
    const cut =
      props.olderSettledCuts?.find((entry) => entry.environmentId === environment.id)?.cut ??
      (environment.id === props.primaryEnvironmentId ? props.olderSettled : null) ??
      null;
    return {
      environmentId: environment.id,
      query,
      ...(cut === null
        ? {}
        : {
            olderSettledBefore: cut.before,
            ...(model.environmentCount > 1
              ? { environmentLabel: environmentLocationLabel(environment, m) }
              : {}),
          }),
    };
  });
}

/** Some machine answered the typed query and another is still answering, before the order held. */
function paletteSettling(
  model: CommandPaletteModel,
  queries: Pick<PaletteResults, "messages" | "messagesAcross">,
) {
  const query = model.query.trim();
  const results = messageResultsOf(queries);
  return (
    query.length > 0 &&
    !(model.messageOrder?.query === query && model.messageOrder.locked) &&
    results.some(({ result }) => AsyncResult.isSuccess(result) && !result.waiting) &&
    messageSearchOf(results).pending
  );
}

/** apps/web's `holdOrder`: the pointer touched the results while the order could still move. */
const touchedResults = (
  model: CommandPaletteModel,
  queries: Pick<PaletteResults, "messages" | "messagesAcross">,
) =>
  paletteSettling(model, queries)
    ? CommandPaletteMessage.SettledMessageOrder({ query: model.query.trim() })
    : undefined;

const CommandPaletteDef = Html.component({
  name: "CommandPalette",
  props: CommandPaletteProps,
  model: CommandPaletteModel,
  message: CommandPaletteMessage,
  events: CommandPaletteEvents,
  reads: { i18n: I18n },
  queries: {
    // Every connected environment's threads, as apps/web; typed text waits for a pause, longer
    // when several machines are asked.
    messages: {
      queryMany: SearchThreadMessages,
      debounce: THREAD_SEARCH_DEBOUNCE,
      onChange: () => CommandPaletteMessage.AnsweredMessageSearch(),
      args: ({ props, model, reads }) => {
        const args = messageSearchArgs(props, model, messagesFor(reads.i18n.locale));
        return args.length === 1 ? args : [];
      },
    },
    messagesAcross: {
      queryMany: SearchThreadMessages,
      debounce: THREAD_SEARCH_MULTI_ENV_DEBOUNCE,
      onChange: () => CommandPaletteMessage.AnsweredMessageSearch(),
      args: ({ props, model, reads }) => {
        const args = messageSearchArgs(props, model, messagesFor(reads.i18n.locale));
        return args.length > 1 ? args : [];
      },
    },
    theme: { query: LiveTheme, args: () => ({}) },
    // Each connected server's config: the primary's keymap, and what each allows.
    configs: {
      queryMany: LiveServerConfig,
      args: ({ props, model }) => {
        const ids = new Set(model.environments.map(({ id }) => id));
        if (props.primaryEnvironmentId != null) ids.add(props.primaryEnvironmentId);
        return [...ids].map((environmentId) => ({ environmentId }));
      },
      restore: false,
    },
    // Folder icons for the project rows and thread subtitles; a project's own icon wins.
    favicons: {
      queryMany: LiveProjectFavicon,
      args: ({ props }) =>
        props.open
          ? props.projects
              .filter((project) => project.icon == null)
              .flatMap(faviconFolders)
              .map((folder) => ({
                environmentId: folder.ref.environmentId,
                cwd: folder.workspaceRoot,
                faviconPath: folder.faviconPath ?? null,
              }))
          : [],
      restore: false,
    },
    // The folders under a typed path, on the machine it browses.
    browse: {
      query: BrowseFilesystem,
      debounce: "100 millis",
      // Another folder's listing would add the wrong path, so a new folder starts empty.
      dropPrevious: true,
      args: ({ props, model, queries }) => {
        const input = browseInputOf(props, model, queries.configs);
        if (!input.enabled || input.environmentId === null) return undefined;
        if (browseDenied(model, input.environmentId)) return undefined;
        const target = paletteBrowse({
          query: model.query,
          enabled: true,
          platform: input.platform,
          cwd: input.cwd,
          listing: null,
          pending: false,
          pinned: input.pinned,
          highlighted: undefined,
        }).target;
        return target === null ? undefined : { environmentId: input.environmentId, ...target };
      },
      restore: false,
    },
    // The add-project sources' hosts: which are installed and signed in.
    discovery: {
      query: GetSourceControlDiscovery,
      args: ({ props, model }) => {
        const environmentId = props.open ? sourcesEnvironmentOf(props, model) : null;
        return environmentId === null ? undefined : { environmentId };
      },
      restore: false,
    },
    previewUrl: {
      query: LivePreviewTabUrl,
      args: ({ props }) => (props.open ? (props.panelPreview ?? undefined) : undefined),
    },
    // The open thread's servers, offered to forward while its environment is a forward source.
    servers: {
      query: LivePreviewServers,
      args: ({ props, model, queries }) => {
        const environmentId = props.activeThread?.environmentId;
        return props.open &&
          model.submenu === "port-forwards" &&
          environmentId !== undefined &&
          forwardSourceIds(model, queries.configs).includes(environmentId)
          ? { environmentId }
          : undefined;
      },
      restore: false,
    },
    // Syntax colours for the content-search rows on screen.
    highlighted: {
      query: HighlightSearchLines,
      args: ({ props, model }) =>
        props.open &&
        model.submenu === "contents" &&
        model.query.trim().length > 0 &&
        model.error === null &&
        model.searchResults.length > 0
          ? {
              appearance: props.theme,
              lines: contentSearchRenderedMatches(
                model.searchResults,
                model.searchWindow,
                model.activeIndex,
              ).map(({ path, text }) => ({ path, text })),
            }
          : undefined,
      restore: false,
    },
    // apps/web's "Show subagents" is offered while the open thread has subagents.
    subagents: {
      query: LiveSubagentsSummary,
      args: ({ props }) =>
        props.open && props.activeThread != null
          ? {
              environmentId: props.activeThread.environmentId,
              threadId: props.activeThread.threadId,
            }
          : undefined,
      restore: false,
    },
    // apps/web's row lease: thread rows near the list's visible part read their pull request live.
    finalPullRequests: {
      query: FinalPullRequestSummaries,
      args: () => ({}),
      restore: false,
    },
    livePullRequests: {
      queryMany: LivePullRequestSummary,
      args: ({ props, model, queries }) =>
        props.open
          ? leasedPullRequestArgs({
              threads: leasableThreads(props, queries),
              leased: new Set(model.leasedRows),
              search: "",
              configs: queries.configs,
              finals: finalsOf(queries.finalPullRequests),
            })
          : [],
      restore: false,
    },
    // And a row without its own link finds the open pull request for its branch in git status.
    gitStatuses: {
      queryMany: LiveVcsStatus,
      args: ({ props, model, queries }) =>
        props.open
          ? paletteGitStatusArgs({
              threads: leasableThreads(props, queries),
              leased: new Set(model.leasedRows),
              projects: props.projects,
            })
          : [],
      restore: false,
    },
    // The open thread's saved draft, which its prompt links carry.
    draft: {
      query: GetStoredDraft,
      args: ({ props }) =>
        props.open && props.activeThread != null
          ? { key: threadKey(props.activeThread) }
          : undefined,
      restore: false,
    },
  },
});

/** The threads palette rows can show: every thread, and those found by message search. */
const leasableThreads = (
  props: CommandPaletteProps,
  queries: Pick<PaletteResults, "messages" | "messagesAcross">,
) => {
  const found = messageSearchOf(messageResultsOf(queries)).threads;
  return found.length === 0 ? props.threads : [...props.threads, ...found];
};

/** Where the selection moved to, kept in view: the input keeps focus, so nothing scrolls it. */
const revealRow = (id: string | undefined) =>
  id === undefined
    ? []
    : [
        HtmlCommand.scrollIntoView(PaletteRowRef.at(id), () => Component.noop, {
          block: "nearest",
        }),
      ];

/** The rows the view shows for `$`'s Model, so a key picks what the user sees. */
const itemsOf = ($: {
  readonly props: CommandPaletteProps;
  readonly model: CommandPaletteModel;
  readonly reads: { readonly i18n: { readonly locale: string } };
  readonly queries: PaletteResults;
}) => flattenPalette(groupsFor($.props, $.model, messagesFor($.reads.i18n.locale), $.queries));

/**
 * The "In messages" rows' order now, held from here on when `lock` is set: moving through the
 * results or every machine answering stops late answers from moving rows, as apps/web.
 */
/** The highlighted row: the one the user moved to, wherever it is now, else `activeIndex`. */
function activeIndexIn(model: CommandPaletteModel, items: ReadonlyArray<PaletteItem>): number {
  const at =
    model.activeItem === null ? -1 : items.findIndex((item) => item.id === model.activeItem);
  return at >= 0 ? at : model.activeIndex;
}

const messageOrderNow = (
  $: Parameters<typeof itemsOf>[0],
  lock: boolean,
): CommandPaletteModel["messageOrder"] => {
  if ($.model.query.trim().length === 0) return $.model.messageOrder;
  // Any group listing message matches carries their order, the leading one's too.
  const order = groupsFor($.props, $.model, messagesFor($.reads.i18n.locale), $.queries).find(
    (group) => group.order !== undefined,
  )?.order;
  if (order === undefined) return $.model.messageOrder;
  return lock ? lockedMessageOrder(order) : order;
};

const choose = (item: PaletteItem | undefined) =>
  CommandPaletteDef.update(($) => {
    if (!item || item.disabled) return $.model;
    const resolution = resolveAction($.props, item.action, $.model.now);
    switch (resolution.kind) {
      case "none":
        return $.model;
      case "toggle-publish":
        return $.evolve({ newProjectPublishes: !$.model.newProjectPublishes });
      case "new-project-environment":
        return $.evolve({ inputEnvironment: resolution.environmentId });
      case "existing-project": {
        // apps/web's "Add existing project": back to the machine's sources when they opened it.
        const sources = `add-project:${resolution.environmentId}`;
        const fromSources =
          $.model.submenu === sources ||
          ($.model.submenu === "add-project" &&
            sourcesEnvironmentOf($.props, { ...$.model, inputMode: null }) ===
              resolution.environmentId);
        return $.evolve({
          inputMode: null,
          inputEnvironment: null,
          query: "",
          activeIndex: -1,
          activeItem: null,
          newProjectPublishes: false,
          newProjectPublishKind: null,
          newProjectHostPickerOpen: false,
          ...(fromSources ? {} : { submenu: sources }),
        }).run(HtmlCommand.focus(PaletteInput, () => Component.noop));
      }
      case "submenu": {
        // apps/web opens a submenu with no row highlighted until the keyboard or pointer picks one.
        const step = $.evolve({
          submenu: resolution.submenu,
          parentQuery: $.model.submenu === null ? $.model.query : $.model.parentQuery,
          query: "",
          activeIndex: -1,
          activeItem: null,
        }).run(HtmlCommand.focus(PaletteInput, () => Component.noop));
        if (resolution.submenu !== "files") return step;
        const search = searchStep($.props, "files", "");
        return search.command === null
          ? step
          : step.evolve({ searching: true, activeIndex: 0, activeItem: null }).run(search.command);
      }
      case "browse":
        // apps/web leaves no folder row highlighted after a browse, so Enter adds the path.
        return $.evolve({ query: resolution.query, activeIndex: -1, activeItem: null }).run(
          HtmlCommand.focus(PaletteInput, () => Component.noop),
        );
      case "input": {
        const environmentId = resolution.environmentId ?? $.props.primaryEnvironmentId ?? null;
        const settings = configIn($.queries.configs, environmentId)?.settings;
        return $.evolve({
          inputMode: resolution.mode,
          inputEnvironment: resolution.environmentId,
          cloneSource: null,
          cloneProvider: resolution.provider,
          // A folder starts at the machine's add-project folder, as apps/web's Local folder.
          query:
            resolution.mode === "add-project-path"
              ? getAddProjectInitialQuery(settings?.addProjectBaseDirectory)
              : "",
          // apps/web starts a new project with its options off and none highlighted.
          activeIndex:
            resolution.mode === "add-project-path" || resolution.mode === "new-project" ? -1 : 0,
          activeItem: null,
          newProjectPublishes: false,
          newProjectPublishKind: null,
          newProjectHostPickerOpen: false,
        }).run(HtmlCommand.focus(PaletteInput, () => Component.noop));
      }
      case "operations":
        return $.evolve(reset)
          .run(RunPaletteOperations.make({ operations: resolution.operations }))
          .emit(...(resolution.events ?? []), CommandPaletteEvents.RequestedClose());
      case "events":
        return $.evolve(reset)
          .emit(...resolution.events)
          .emit(CommandPaletteEvents.RequestedClose());
      case "triage": {
        // Triage is offered once the screen's environment reported it; it is known by then.
        const environmentId = screenEnvironmentId($.props);
        if (environmentId === null) return $.evolve(reset);
        return $.evolve(reset)
          .run(
            StartTriage.make({ environmentId }).pipe(
              Command.map((result) =>
                result._tag === "Started"
                  ? CommandPaletteMessage.StartedTriage({ thread: result.thread })
                  : CommandPaletteMessage.FailedTriage({ description: result.description }),
              ),
            ),
          )
          .emit(CommandPaletteEvents.RequestedClose());
      }
      case "switch-frontend":
        return $.evolve(reset)
          .run(SwitchFrontend.make({ restore: resolution.restore }))
          .emit(CommandPaletteEvents.RequestedClose());
      case "without-project":
        return $.evolve(reset)
          .run(
            startWithoutProject(
              $.props.activeThread?.environmentId ?? $.props.primaryEnvironmentId,
            ),
          )
          .emit(CommandPaletteEvents.RequestedClose());
      case "move-workspace":
        return $.evolve(reset).emit(
          CommandPaletteEvents.RequestedMoveThreadWorkspace({ thread: resolution.thread }),
        );
      case "move-thread": {
        // apps/web closes the picker first; the move's toast reports how it went.
        const { thread, projectId } = resolution;
        const title =
          projectId === null
            ? null
            : ($.props.moveThread?.projects.find((project) => project.id === projectId)?.title ??
              null);
        return $.evolve(reset)
          .run(
            MoveThreadWorkspace.make({
              thread,
              target: projectId === null ? { type: "scratch" } : { type: "project", projectId },
            }).pipe(
              Command.map((result) => CommandPaletteMessage.SettledMoveThread({ result, title })),
            ),
          )
          .emit(CommandPaletteEvents.RequestedClose());
      }
      case "link-pull-request":
        return $.evolve({ ...reset, linkPullRequestThread: resolution.thread }).emit(
          CommandPaletteEvents.RequestedClose(),
        );
      case "guest-share":
        return $.evolve({ ...reset, guestShareThread: resolution.thread }).emit(
          CommandPaletteEvents.RequestedClose(),
        );
      case "project-settings":
        return $.evolve(reset)
          .run(
            Router.push(
              AppRoute,
              AppRoute.ProjectLanding({ params: { projectKey: resolution.projectKey } }),
            ).pipe(Command.asNoop),
          )
          .emit(CommandPaletteEvents.RequestedClose());
      case "focus-area":
        // Closing first hands focus back to the page, so the move starts from there.
        return $.evolve(reset).emit(
          CommandPaletteEvents.RequestedClose(),
          CommandPaletteEvents.RequestedFocusWorkspaceArea({ backward: resolution.backward }),
        );
      case "theme":
        return $.evolve(reset)
          .run(SelectInstalledTheme.make({ themeId: resolution.themeId, half: resolution.half }))
          .emit(CommandPaletteEvents.RequestedClose());
      case "port-forward":
        return $.evolve(reset)
          .run(
            RunPortForward.make({
              environmentId: resolution.environmentId,
              port: resolution.port,
              stop: resolution.stop,
            }),
          )
          .emit(CommandPaletteEvents.RequestedClose());
      case "open-url":
        return $.evolve(reset)
          .run(OpenExternal.make({ url: resolution.url }))
          .emit(CommandPaletteEvents.RequestedClose());
      case "restart":
        return $.evolve(reset)
          .run(
            RestartAgentSession.make({
              environmentId: resolution.environmentId,
              threadId: resolution.threadId,
              instanceId: resolution.instanceId,
              cwd: resolution.cwd,
            }),
          )
          .emit(CommandPaletteEvents.RequestedClose());
    }
  });

const PALETTE_SHORTCUTS: ReadonlySet<string> = new Set([
  "thread.pin",
  "thread.copyReference",
  "chat.find",
  "chat.new",
  "chat.newLocal",
  "chat.newWithoutProject",
]);
/** The current thread's actions; the page ignores their keys while the palette lists them. */
const THREAD_ACTION_COMMANDS: ReadonlySet<string> = new Set(Object.values(THREAD_ACTION_SHORTCUTS));

/** The palette's own keys, as apps/web's handleKeyDown; the page ignores them while it shows. */
export function paletteShortcut(
  press: KeyPressLike,
  keybindings: CommandPaletteKeybindings,
  items: ReadonlyArray<PaletteItem>,
  draftThreadRoute: boolean,
): KeybindingCommand | null {
  if (!press.meta && !press.ctrl && !press.alt) return null;
  const command = resolveShortcutCommand(press, {
    keybindings,
    context: { editableFocus: true, modelPickerOpen: false, draftThreadRoute },
  });
  if (command === null) return null;
  if (threadJumpIndexFromCommand(command) !== null) return command;
  // Pin acts on the highlighted row, whatever the palette lists.
  const runsListedItem =
    command.startsWith("chat.new") ||
    (command !== "thread.pin" && THREAD_ACTION_COMMANDS.has(command));
  if (!PALETTE_SHORTCUTS.has(command) && !runsListedItem) return null;
  // A new-thread or thread action key with no row to pick keeps its usual meaning.
  return runsListedItem && !items.some((item) => item.command === command) ? null : command;
}

type CommandPaletteKeybindings = ReturnType<typeof keybindingsOf>;

const pressedShortcut = (command: string, held: boolean) =>
  CommandPaletteDef.update(($) => {
    const items = itemsOf($);
    if (command === "thread.pin") {
      if (held) return $.model;
      // Pins the highlighted row, as its trailing pin button does in apps/web.
      const pin = items[activeIndexIn($.model, items)]?.pin;
      return pin === undefined ? $.model : $.combine(togglePin(pin));
    }
    if (command === "thread.copyReference") {
      const m = messagesFor($.reads.i18n.locale);
      const item = copyReferenceItem(threadIn($.props, $.props.activeThread ?? null), {
        m,
        keyed: (key) => ({ command: key, shortcut: undefined }),
        panelCopy: panelCopyRowOf($.props, $.queries, m),
      });
      return item === null ? $.model : $.combine(choose(item));
    }
    if (command === "chat.find") {
      if ($.props.activeThread == null) return $.model;
      if (capabilitiesOf($.props, $.queries.configs).threadFind) {
        return $.evolve(reset).emit(
          CommandPaletteEvents.RequestedFindInThread(),
          CommandPaletteEvents.RequestedClose(),
        );
      }
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve(reset)
        .send(
          Toast.Owner,
          Toast.add({
            id: "thread-find-unavailable",
            title: m(msg("Thread search is unavailable on this server.")),
            description: m(msg("Update the server to enable it.")),
          }),
        )
        .emit(CommandPaletteEvents.RequestedClose());
    }
    return $.combine(choose(items.find((item) => item.command === command)));
  });

/** apps/web submitBrowseFolder's change-workspace-folder branch: move, then close on success. */
const submitWorkspaceFolder = (path: string) =>
  CommandPaletteDef.update(($) => {
    const target = $.model.workspaceFolder;
    const trimmed = path.trim();
    if (target === null || $.model.workspaceFolderPending || trimmed.length === 0) return $.model;
    return $.evolve({ workspaceFolderPending: true, error: null }).run(
      MoveThreadWorkspace.make({
        thread: target.thread,
        target: { type: target.mode, path: trimmed },
      }).pipe(Command.map((result) => CommandPaletteMessage.SettledWorkspaceFolder({ result }))),
    );
  });

/**
 * apps/web's submitBrowseFolder and clone destination: the typed or picked folder for the step the
 * palette is on, on `environmentId` (the picked folder's machine) or the browsed one.
 */
const submitPath = (raw: string, environmentId: EnvironmentId | null) =>
  CommandPaletteDef.update(($) => {
    const m = messagesFor($.reads.i18n.locale);
    const input = browseInputOf($.props, $.model, $.queries.configs);
    const mode = $.model.inputMode;
    // Saving trims the path, so a folder whose name ends in whitespace would name its sibling.
    if (hasUnrepresentableProjectPathWhitespace(raw, input.platform, input.cwd)) {
      return mode === "clone-destination"
        ? $.send(
            Toast.Owner,
            errorToast("palette-clone", m(msg("Clone failed")), m(projectPathWhitespaceMessage)),
          )
        : $.evolve({ error: m(projectPathWhitespaceMessage) });
    }
    if (mode === "workspace-folder") {
      return $.combine(
        submitWorkspaceFolder(resolveProjectPathForDispatch(raw, input.cwd, input.platform)),
      );
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) return $.model;
    if (isUnsupportedWindowsProjectPath(trimmed, input.platform)) {
      return $.evolve({ error: m(msg("Windows-style paths are only supported on Windows.")) });
    }
    if (isExplicitRelativeProjectPath(trimmed) && input.cwd === null) {
      return $.evolve({ error: m(msg("Relative paths require an active project.")) });
    }
    const path = resolveProjectPathForDispatch(trimmed, input.cwd, input.platform);
    const target = environmentId ?? input.environmentId;
    const on = target === $.props.primaryEnvironmentId ? null : target;
    if (mode === "clone-destination") {
      const operation = addProjectOperation("clone-destination", path, on, $.model.cloneSource);
      return operation === null
        ? $.model
        : $.evolve(reset)
            .run(RunPaletteOperations.make({ operations: [operation] }))
            .emit(CommandPaletteEvents.RequestedClose());
    }
    const adding = `${target}\0${path}`;
    if ($.model.pendingProjectAdds.includes(adding)) {
      return $.evolve({ addingProject: adding, latestProjectAdd: adding });
    }
    const operation = addProjectOperation("add-project-path", path, on, null);
    return operation === null
      ? $.model
      : $.evolve({
          error: null,
          addingProject: adding,
          latestProjectAdd: adding,
          pendingProjectAdds: (pending) => [...pending, adding],
        }).run(AddPaletteProject.make({ operation, key: adding }));
  });

// A closed palette shows nothing, so a failure that lands after it closed is a toast.
/** apps/web's ProjectPinButton on a palette row: pins the row's project or environment. */
const togglePin = (pin: PalettePin) =>
  CommandPaletteDef.update(($) => {
    if (pin._tag === "Environment") {
      // apps/web keeps the rows in place while the palette is open.
      const shown = itemsOf($).flatMap((item) =>
        item.pin?._tag === "Environment" ? [item.pin.environmentId] : [],
      );
      return $.evolve({
        heldEnvironmentOrder: (held) => (held.length > 0 ? held : shown),
      }).run(
        setEnvironmentPinned(pin.environmentId, !pin.pinned, (error) =>
          CommandPaletteMessage.CompletedPinEnvironment({ pinned: !pin.pinned, error }),
        ),
      );
    }
    const project = projectIn($.props, pin.project);
    if (project === undefined) return $.model;
    return $.run(
      RunPaletteOperations.make({
        operations: [
          SidebarOperation.PinProject({
            project: project.ref,
            members: projectGroupMembers(project),
            pinned: project.pinned !== true,
          }),
        ],
      }),
    );
  });

const failedOperation = (message: string) =>
  CommandPaletteDef.update(($) => {
    if ($.props.open) return $.evolve({ error: message, addingProject: null });
    const m = messagesFor($.reads.i18n.locale);
    return $.evolve({ addingProject: null }).send(
      Toast.Owner,
      Toast.add({
        id: "palette-command",
        variant: "error",
        title: m(msg("Unable to run command")),
        description: m(message),
      }),
    );
  });

const errorToast = (id: string, title: string, description: string) =>
  Toast.add({ id, variant: "error", title, description });

const back = CommandPaletteDef.update(($) =>
  // The folder and project picks open on their own, so leaving them closes the palette.
  $.model.submenu === MOVE_THREAD_SUBMENU
    ? $.evolve(reset).emit(CommandPaletteEvents.RequestedClose())
    : $.model.inputMode === "workspace-folder"
      ? $.model.workspaceFolderPending
        ? $.model
        : $.evolve(reset).emit(CommandPaletteEvents.RequestedClose())
      : $.model.inputMode !== null
        ? $.evolve({ inputMode: null, query: "", activeIndex: 0, activeItem: null })
        : $.model.submenu !== null
          ? $.evolve({
              submenu: null,
              query: $.model.parentQuery,
              parentQuery: "",
              activeIndex: 0,
              activeItem: null,
            })
          : $.evolve(reset).emit(CommandPaletteEvents.RequestedClose()),
);

export const CommandPaletteNoDeps = CommandPaletteDef.make({
  init: () => ({
    ...reset,
    pendingProjectAdds: [],
    latestProjectAdd: null,
    features: null,
    previewInFront: false,
    linkPullRequestThread: null,
    guestShareThread: null,
    environments: [],
    environmentCount: 0,
    now: "",
    workspaceMoves: null,
    portForwards: [],
    forwardableEnvironments: [],
    leasedRows: [],
    inputHasSelection: false,
    browseAccess: null,
  }),
  update: {
    UpdatedQuery: ($, { value }) => {
      const submenu = $.model.submenu;
      if (isSearchMode(submenu)) {
        const search = searchStep($.props, submenu, value, $.model.searchOptions);
        // A cleared content query drops its matches, so typing again at once can't show them
        // under the next query, as apps/web.
        const cleared = submenu === "contents" && value.trim().length === 0;
        const step = $.evolve({
          query: value,
          activeIndex: 0,
          activeItem: null,
          error: search.tooLong ? queryTooLongText(messagesFor($.reads.i18n.locale)) : null,
          searching: search.searching,
          ...(cleared
            ? { searchResults: [], searchTruncated: false, searchInvalidRegex: false }
            : {}),
        });
        return search.command === null ? step : step.run(search.command);
      }
      // apps/web highlights no folder row while a path is typed, so Enter adds the path.
      const browsing = browseOf(
        $.props,
        { ...$.model, query: value },
        messagesFor($.reads.i18n.locale),
        $.queries,
      ).browsing;
      return $.evolve({
        query: value,
        // apps/web highlights no row in the new-project flow either, so Enter creates.
        activeIndex: browsing || $.model.inputMode === "new-project" ? -1 : 0,
        activeItem: null,
        error: null,
        cloneLookingUp: false,
      });
    },
    PressedTab: ($, { query }) =>
      query === null ? $.model : $.evolve({ query, activeIndex: -1, activeItem: null }),
    Ticked: ($, { now }) => $.evolve({ now }),
    MovedSelection: ($, { delta }) => {
      const items = itemsOf($);
      const count = items.length;
      if (count === 0) return $.model;
      const from = activeIndexIn($.model, items);
      const activeIndex = from < 0 ? (delta > 0 ? 0 : count - 1) : (from + delta + count) % count;
      return $.evolve({
        activeIndex,
        activeItem: items[activeIndex]?.id ?? null,
        messageOrder: messageOrderNow($, true),
      }).run(...revealRow(items[activeIndex]?.id));
    },
    PressedHome: ($) =>
      $.evolve({
        activeIndex: 0,
        activeItem: itemsOf($)[0]?.id ?? null,
        messageOrder: messageOrderNow($, true),
      }).run(...revealRow(itemsOf($)[0]?.id)),
    HoveredItem: ($, { index }) => {
      const items = itemsOf($);
      if (index === activeIndexIn($.model, items)) {
        // apps/web: the pointer on the highlighted row still holds the results' order.
        return paletteSettling($.model, $.queries)
          ? $.evolve({ messageOrder: messageOrderNow($, true) })
          : $.model;
      }
      return $.evolve({
        activeIndex: index,
        activeItem: items[index]?.id ?? null,
        messageOrder: messageOrderNow($, true),
      });
    },
    PressedEnd: ($) => {
      const items = itemsOf($);
      const activeIndex = Math.max(0, items.length - 1);
      return $.evolve({
        activeIndex,
        activeItem: items[activeIndex]?.id ?? null,
        messageOrder: messageOrderNow($, true),
      }).run(...revealRow(items[activeIndex]?.id));
    },
    // This answer still ranks freely; once no machine is answering, the order holds.
    AnsweredMessageSearch: ($) =>
      $.evolve({
        messageOrder: messageOrderNow($, !messageSearchOf(messageResultsOf($.queries)).pending),
      }),
    SettledMessageOrder: ($, { query }) =>
      $.model.query.trim() === query
        ? $.evolve({ messageOrder: messageOrderNow($, true) })
        : $.model,
    PressedEnter: ($, { primaryModifier, repeat }) => {
      if (repeat === true) return $.model;
      // apps/web opens no match until the search answers, so Enter can't open a stale one.
      if (contentSearchBusy($.model)) return $.model;
      const mode = $.model.inputMode;
      const m = messagesFor($.reads.i18n.locale);
      const environmentId = $.model.inputEnvironment ?? $.props.primaryEnvironmentId ?? null;
      const settings = configIn($.queries.configs, environmentId)?.settings ?? {};
      if (mode === "clone-url") {
        // The repository first, then its folder, which starts at apps/web's default.
        const next = cloneUrlStep($.model.query, settings);
        return next === null
          ? $.model
          : $.evolve({
              inputMode: "clone-destination",
              cloneSource: next.source,
              query: next.destination,
              activeIndex: -1,
              activeItem: null,
            });
      }
      if (mode === "clone-repository") {
        const repository = $.model.query.trim();
        const provider = $.model.cloneProvider;
        if (
          repository.length === 0 ||
          provider === null ||
          environmentId === null ||
          $.model.cloneLookingUp
        ) {
          return $.model;
        }
        const incomplete = githubIncompleteOwnerRepositoryMessage(provider, repository, m);
        if (incomplete !== null) {
          return $.send(
            Toast.Owner,
            errorToast("palette-clone", m(msg("Repository name incomplete")), incomplete),
          );
        }
        return $.evolve({ cloneLookingUp: true, error: null }).run(
          LookupCloneRepository.make({ environmentId, provider, repository }),
        );
      }
      if (mode === "new-project") {
        // A highlighted option takes Enter; Mod+Enter creates, as apps/web.
        const items = itemsOf($);
        const at = activeIndexIn($.model, items);
        if (at >= 0 && items[at] !== undefined && primaryModifier !== true) {
          return $.combine(choose(items[at]));
        }
        const name = $.model.query.trim();
        if (name.length === 0) return $.model;
        const target = $.model.newProjectPublishes
          ? getNewProjectPublishTarget(
              newProjectPublishTargetsOf($.props, $.model, $.queries),
              $.model.newProjectPublishKind,
            )
          : null;
        return $.evolve(reset)
          .run(
            CreatePaletteProject.make({
              environmentId: $.model.inputEnvironment,
              name,
              publish:
                target === null
                  ? null
                  : {
                      provider: target.definition.kind,
                      owner: target.owner,
                      label: target.definition.label,
                    },
            }),
          )
          .emit(CommandPaletteEvents.RequestedClose());
      }
      const items = itemsOf($);
      const browse = browseOf($.props, $.model, m, $.queries);
      if (browse.browsing) {
        // A highlighted folder opens; Enter on none, or Mod+Enter, adds the typed path.
        const at = activeIndexIn($.model, items);
        const highlighted = at >= 0 ? items[at] : undefined;
        if (highlighted?.action._tag === "BrowseTo" && primaryModifier !== true) {
          return $.combine(choose(highlighted));
        }
        return browse.relativeNeedsProject
          ? $.model
          : $.combine(submitPath(browse.resolvedPath, null));
      }
      if (mode !== null) return $.model;
      return $.combine(
        choose(items[Math.min(activeIndexIn($.model, items), items.length - 1)] ?? items[0]),
      );
    },
    PressedItem: ($, { paletteItemId }) =>
      contentSearchBusy($.model)
        ? $.model
        : $.combine(choose(itemsOf($).find((item) => item.id === paletteItemId))),
    PressedPinItem: ($, { paletteItemId }) => {
      const pin = itemsOf($).find((item) => item.id === paletteItemId)?.pin;
      return pin === undefined ? $.model : $.combine(togglePin(pin));
    },
    CompletedPinEnvironment: ($, { pinned, error }) =>
      error === null
        ? $.model
        : $.send(
            Toast.Owner,
            environmentPinFailedToast(pinned, error, messagesFor($.reads.i18n.locale)),
          ),
    PressedBack: ($) => $.combine(back),
    PressedBackspaceOnEmpty: ($) =>
      $.model.submenu !== null || $.model.inputMode !== null ? $.combine(back) : $.model,
    RequestedCloseDialog: ($) =>
      $.model.workspaceFolderPending
        ? $.model
        : $.evolve(reset).emit(CommandPaletteEvents.RequestedClose()),
    FailedPaletteOperation: ($, { message }) => $.combine(failedOperation(message)),
    CreatedNewProject: ($, { environmentId, name, workspaceRoot, commitError, publish }) => {
      const m = messagesFor($.reads.i18n.locale);
      const created = $.send(
        Toast.Owner,
        Toast.add(
          commitError === null
            ? {
                id: "palette-new-project",
                variant: "success",
                title: m(msg`Created ${{ name }}`),
                description: workspaceRoot,
              }
            : {
                id: "palette-new-project",
                variant: "warning",
                title: m(msg`Created ${{ name }} without a first commit`),
                description: m(
                  msg`${{ error: commitError }} The project is in ${{ path: workspaceRoot }}.`,
                ),
              },
        ),
      );
      return publish === null
        ? created
        : created.run(PublishPaletteProject.make({ environmentId, workspaceRoot, publish }));
    },
    PickedNewProjectHost: ($, { kind }) =>
      $.evolve({ newProjectPublishKind: kind, newProjectHostPickerOpen: false }),
    RequestedNewProjectHostPicker: ($, { open }) => $.evolve({ newProjectHostPickerOpen: open }),
    PublishedNewProject: ($, { label, nameWithOwner }) =>
      $.send(
        Toast.Owner,
        Toast.add({
          id: "palette-new-project-publish",
          variant: "success",
          title: messagesFor($.reads.i18n.locale)(msg`Published to ${{ label }}`),
          description: nameWithOwner,
        }),
      ),
    FailedPublishNewProject: ($, { label, message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "palette-new-project-publish",
          variant: "error",
          title: m(msg`Could not create the ${{ label }} repository`),
          description: m(
            msg`${{ error: message }} Use Publish Repository in the Git menu to try again.`,
          ),
        }),
      );
    },
    FailedAddProject: ($, { key, message }) =>
      $.combine(failedOperation(message)).evolve({
        pendingProjectAdds: (pending) => pending.filter((candidate) => candidate !== key),
        latestProjectAdd: (latest) => (latest === key ? null : latest),
      }),
    RestartedAgentSession: ($) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "palette-restart-agent-session",
          variant: "success",
          title: m(msg("Agent session will restart")),
          description: m(msg("Your next message restarts the agent. This conversation is kept.")),
        }),
      );
    },
    PressedShortcut: ($, { command, held }) => $.combine(pressedShortcut(command, held === true)),
    PressedCopyThread: ($) => {
      const items = itemsOf($);
      const item = highlightedThreadCopyItem(
        items[Math.min(activeIndexIn($.model, items), items.length - 1)],
        messagesFor($.reads.i18n.locale),
      );
      return item === null ? $.model : $.combine(choose(item));
    },
    SelectedInputText: ($, { selected }) =>
      selected === $.model.inputHasSelection ? $.model : $.evolve({ inputHasSelection: selected }),
    ClosedGuestShare: ($) => $.evolve({ guestShareThread: null }),
    AddedProject: ($, { project, key }) => {
      const step = $.evolve({
        pendingProjectAdds: (pending) => pending.filter((candidate) => candidate !== key),
      });
      return $.model.latestProjectAdd !== key
        ? step
        : step
            .evolve({ addingProject: null, latestProjectAdd: null })
            .emit(
              CommandPaletteEvents.RequestedCreateThread({
                project,
                ...($.props.addProjectGroup === undefined
                  ? {}
                  : { group: $.props.addProjectGroup }),
              }),
            )
            .emit(CommandPaletteEvents.RequestedClose());
    },
    ReceivedEnvironments: ($, { environments, count }) =>
      $.evolve({ environments, environmentCount: count ?? environments.length }),
    ReceivedPortForwards: ($, { forwards }) => $.evolve({ portForwards: forwards }),
    ReceivedBrowseAccess: ($, { environmentId, readable }) =>
      $.evolve({ browseAccess: { environmentId, readable } }),
    StartedThreadDrag: ($) => $.evolve(reset).emit(CommandPaletteEvents.RequestedClose()),
    ReceivedForwardableEnvironments: ($, { environmentIds }) =>
      $.evolve({ forwardableEnvironments: environmentIds }),
    ForwardedPort: ($, { port, localPort }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: `palette-port-forward:${port}`,
          variant: "success",
          title: m(msg`Forwarded port ${{ port }}`),
          description: m(msg`Apps on this machine reach it at localhost:${{ port: localPort }}.`),
        }),
      );
    },
    FailedPortForward: ($, { port, reason, detail }) => {
      const m = messagesFor($.reads.i18n.locale);
      const why =
        reason === "same-machine"
          ? m(
              msg`This environment runs on this computer, so localhost:${{ port }} already reaches it.`,
            )
          : reason === "unreachable"
            ? m(msg("This environment can't be reached right now. Try again once it reconnects."))
            : detail;
      return $.send(
        Toast.Owner,
        Toast.add({
          id: `palette-port-forward:${port}`,
          variant: "error",
          title: m(msg`Could not forward port ${{ port }}`),
          description: why,
        }),
      );
    },
    OpenedInMode: ($, { mode }) => {
      const search = searchStep($.props, mode, "");
      const step = $.evolve({ ...reset, submenu: mode, searching: search.searching }).run(
        HtmlCommand.focus(PaletteInput, () => Component.noop),
      );
      return search.command === null ? step : step.run(search.command);
    },
    OpenedAddProject: ($) =>
      $.evolve({ ...reset, submenu: "add-project", activeIndex: -1, activeItem: null }).run(
        HtmlCommand.focus(PaletteInput, () => Component.noop),
      ),
    PressedOpenInFileManager: ($) => {
      const input = browseInputOf($.props, $.model, $.queries.configs);
      if (input.environmentId === null) return $.model;
      const browse = browseOf($.props, $.model, messagesFor($.reads.i18n.locale), $.queries);
      // apps/web's fileManagerInitialPath: the listed folder, else the folder being typed into.
      const initial = hasTrailingPathSeparator($.model.query)
        ? browse.resolvedPath
        : (browse.target?.partialPath ?? $.model.query.trim());
      const initialPath =
        initial.length === 0
          ? ""
          : resolveProjectPathForDispatch(initial, input.cwd, input.platform);
      return $.run(
        PickProjectFolder.make({
          initialPath: initialPath.length === 0 ? null : initialPath,
          environmentId: input.environmentId,
          primaryEnvironmentId: $.props.primaryEnvironmentId ?? null,
          platform: input.platform,
          environments: $.model.environments.map((environment) => ({
            environmentId: environment.id,
            address: environment.address ?? null,
          })),
        }),
      );
    },
    PickedProjectFolder: ($, { path, environmentId }) => {
      const m = messagesFor($.reads.i18n.locale);
      if ($.model.inputMode === "workspace-folder") {
        return environmentId === $.model.workspaceFolder?.thread.environmentId
          ? $.combine(submitPath(path, environmentId))
          : $.evolve({ error: m(msg("Choose a folder on the thread's machine.")) });
      }
      const input = browseInputOf($.props, $.model, $.queries.configs);
      if ($.model.inputMode !== "clone-destination") {
        // A picked folder named `demo ` can't be kept: the trimmed path names its sibling `demo`.
        const platform = environmentId === input.environmentId ? input.platform : "Linux";
        if (hasUnrepresentableProjectPathWhitespace(path, platform)) {
          return $.send(
            Toast.Owner,
            errorToast(
              "palette-picked-folder",
              m(msg("Failed to add project")),
              m(projectPathWhitespaceMessage),
            ),
          );
        }
        return $.combine(submitPath(path, environmentId));
      }
      if (environmentId !== input.environmentId) {
        return $.send(
          Toast.Owner,
          errorToast(
            "palette-clone",
            m(msg("Clone failed")),
            m(msg("Choose a folder in the environment the repository is cloned into.")),
          ),
        );
      }
      return $.combine(
        submitPath(
          getCloneDestinationForPickedFolder({
            pickedPath: path,
            cloneDirectoryName: input.pinned,
            caseSensitive: !isWindowsPlatform(input.platform),
          }),
          environmentId,
        ),
      );
    },
    PickedUnmatchedWslFolder: ($) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.model.inputMode === "workspace-folder"
        ? $.evolve({ error: m(msg("Choose a folder on the thread's machine.")) })
        : $.send(
            Toast.Owner,
            errorToast(
              "palette-wsl-folder",
              m(msg("Could not add WSL project")),
              m(msg("Start the matching WSL backend, then choose the folder again.")),
            ),
          );
    },
    FoundCloneRepository: ($, { remoteUrl, repository }) => {
      if (!$.model.cloneLookingUp || $.model.inputMode !== "clone-repository") return $.model;
      const environmentId = $.model.inputEnvironment ?? $.props.primaryEnvironmentId ?? null;
      const source = { remoteUrl, repository };
      return $.evolve({
        inputMode: "clone-destination",
        cloneSource: source,
        cloneLookingUp: false,
        query: cloneDestination(source, configIn($.queries.configs, environmentId)?.settings ?? {}),
        activeIndex: -1,
        activeItem: null,
      });
    },
    FailedCloneLookup: ($, { message }) => {
      if (!$.model.cloneLookingUp) return $.model;
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ cloneLookingUp: false }).send(
        Toast.Owner,
        errorToast("palette-clone", m(msg("Repository lookup failed")), m(message)),
      );
    },
    OpenedNewThreadPicker: ($) =>
      $.evolve({ ...reset, submenu: "new-thread-in", activeIndex: -1, activeItem: null }).run(
        HtmlCommand.focus(PaletteInput, () => Component.noop),
      ),
    // apps/web's picker highlights its first row, so Enter confirms a drop.
    OpenedMoveThread: ($) =>
      $.evolve({ ...reset, submenu: MOVE_THREAD_SUBMENU, activeIndex: 0, activeItem: null }).run(
        HtmlCommand.focus(PaletteInput, () => Component.noop),
      ),
    SettledMoveThread: ($, { result, title }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        result._tag === "Failed"
          ? errorToast(
              "thread-workspace",
              m(msg("Could not change the workspace.")),
              m(result.message),
            )
          : Toast.add({
              id: "thread-workspace",
              variant: "success",
              title: m(msg("Thread moved")),
              description: title ?? m(msg("No project")),
            }),
      );
    },
    OpenedChangeTheme: ($) =>
      $.evolve({ ...reset, submenu: "theme", activeIndex: -1, activeItem: null }).run(
        HtmlCommand.focus(PaletteInput, () => Component.noop),
      ),
    ReadPanelFront: ($, { preview }) =>
      $.model.previewInFront === preview ? $ : $.evolve({ previewInFront: preview }),
    OpenedWithQuery: ($, { query }) =>
      $.evolve({ ...reset, query }).run(HtmlCommand.focus(PaletteInput, () => Component.noop)),
    // A search of the previous project, still answering, does not show under the new one's heading.
    FoundProjectMatches: ($, { cwd, query, results, truncated, invalidRegex }) =>
      query === $.model.query && cwd === paletteSearchRoot($.props)
        ? $.evolve({
            searchResults: results,
            searchQuery: query.trim(),
            searching: false,
            searchTruncated: truncated,
            searchInvalidRegex: invalidRegex,
            searchWindow: { ...$.model.searchWindow, top: 0 },
            searchGeneration: $.model.searchGeneration + 1,
            error: null,
          })
        : $.model,
    // Other options are another search: their old matches don't stay on screen, as apps/web.
    ToggledSearchOption: ($, { option }) => {
      const options = { ...$.model.searchOptions, [option]: !$.model.searchOptions[option] };
      const search = searchStep($.props, "contents", $.model.query, options);
      const step = $.evolve({
        searchOptions: options,
        searchResults: [],
        searchTruncated: false,
        searchInvalidRegex: false,
        activeIndex: 0,
        activeItem: null,
        searching: search.searching,
        error: search.tooLong ? queryTooLongText(messagesFor($.reads.i18n.locale)) : null,
      });
      return search.command === null ? step : step.run(search.command);
    },
    ChangedSearchRoot: ($, { cwd }) => {
      const seen = $.model.searchRoot;
      const submenu = $.model.submenu;
      if (seen === cwd) return $.model;
      if (seen === null || !isSearchMode(submenu)) return $.evolve({ searchRoot: cwd });
      const search = searchStep($.props, submenu, $.model.query, $.model.searchOptions);
      const step = $.evolve({
        searchRoot: cwd,
        searchResults: [],
        searchTruncated: false,
        searchInvalidRegex: false,
        activeIndex: 0,
        activeItem: null,
        searching: search.searching,
        error: null,
      });
      return search.command === null ? step : step.run(search.command);
    },
    ScrolledContentSearch: ($, { window }) => $.evolve({ searchWindow: window }),
    FailedProjectSearch: ($, { cwd, query, message, scanTimedOut }) => {
      if (query !== $.model.query || cwd !== paletteSearchRoot($.props)) return $.model;
      const step = $.evolve({ error: message, searching: false });
      return scanTimedOut && $.model.submenu === "contents"
        ? step.run(WaitForSearchScan.make({ query }))
        : step;
    },
    // apps/web keeps the failure on screen while the retry runs.
    ElapsedSearchScanWait: ($, { query }) => {
      if ($.model.submenu !== "contents" || query !== $.model.query || $.model.error === null) {
        return $.model;
      }
      const search = searchStep($.props, "contents", query, $.model.searchOptions);
      return search.command === null ? $.model : $.evolve({ searching: true }).run(search.command);
    },
    ReceivedEnvironmentFeatures: ($, { features }) => $.evolve({ features }),
    StartedTriage: ($, { thread }) => $.emit(CommandPaletteEvents.SelectedThread({ thread })),
    FailedTriage: ($, { description }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "palette-triage",
          variant: "error",
          title: m(msg("Could not start triage")),
          description: m(
            msg`${{ description: m(description) }} Run ${{ command: TRIAGE_CLI_COMMAND }} in a terminal on that machine instead.`,
          ),
          timeout: 0,
        }),
      );
    },
    ClosedLinkPullRequest: ($) => $.evolve({ linkPullRequestThread: null }),
    OpenedWorkspaceFolder: ($, { target }) => {
      // apps/web starts at the owner's add-project folder; a relative one has no project here.
      const path = getAddProjectInitialQuery(
        configIn($.queries.configs, target.thread.environmentId)?.settings.addProjectBaseDirectory,
      );
      return $.evolve({
        ...reset,
        inputMode: "workspace-folder",
        workspaceFolder: target,
        query: isExplicitRelativeProjectPath(path) ? "~/" : path,
        activeIndex: -1,
        activeItem: null,
      }).run(HtmlCommand.focus(PaletteInput, () => Component.noop));
    },
    SettledWorkspaceFolder: ($, { result }) => {
      const m = messagesFor($.reads.i18n.locale);
      const target = $.model.workspaceFolder;
      if (result._tag === "Failed") {
        // Leaving the thread closed the picker, so its failure needs a toast to be seen.
        return $.props.open
          ? $.evolve({ workspaceFolderPending: false, error: m(result.message) })
          : $.evolve({ workspaceFolderPending: false }).send(
              Toast.Owner,
              errorToast(
                "thread-workspace",
                m(msg("Could not change the workspace.")),
                m(result.message),
              ),
            );
      }
      return $.evolve(reset)
        .send(
          Toast.Owner,
          Toast.add({
            id: "thread-workspace",
            variant: "success",
            title:
              target?.mode === "project-directory"
                ? m(msg("Project folder updated"))
                : m(msg("Thread workspace updated")),
          }),
        )
        .emit(CommandPaletteEvents.RequestedClose());
    },
    ReceivedWorkspaceMoves: ($, { environmentId, canMove }) =>
      $.evolve({ workspaceMoves: { environmentId, canMove } }),
    ChangedRowLeases: ($, { rows }) => $.evolve({ leasedRows: rows }),
  },
  subscriptions: ({ props, model, queries }) => [
    // The thread rows holding a lease, which they release as they scroll away or unmount.
    Subscription.make(
      "rowLeases",
      Stream.unwrap(
        Effect.map(PaletteRowLeases, (leases) =>
          leases.changes.pipe(
            Stream.map((rows) => CommandPaletteMessage.ChangedRowLeases({ rows })),
          ),
        ),
      ),
    ),
    // apps/web's settle window: once one machine answered, the order holds after a short wait
    // even while another is still answering.
    paletteSettling(model, queries) &&
      Subscription.make("messageOrderSettle", model.query.trim(), (query) =>
        Stream.fromEffect(
          Effect.as(
            Effect.sleep(Duration.millis(THREAD_SEARCH_SETTLE_MS)),
            CommandPaletteMessage.SettledMessageOrder({ query }),
          ),
        ),
      ),
    // apps/web's picker searches the active project, so a switch while it shows searches again.
    props.open &&
      isSearchMode(model.submenu) &&
      Subscription.make("searchRoot", paletteSearchRoot(props) ?? "", (cwd) =>
        Stream.make(CommandPaletteMessage.ChangedSearchRoot({ cwd })),
      ),
    // Row ages, snooze presets and ranking read the time; it ticks only while the palette shows.
    props.open &&
      Subscription.make(
        "clock",
        Stream.tick("30 seconds").pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((millis) =>
            CommandPaletteMessage.Ticked({ now: new Date(millis).toISOString() }),
          ),
        ),
      ),
    Subscription.make(
      "environments",
      Stream.unwrap(
        Effect.map(Environments.Environments, (environments) =>
          environments.entries.pipe(
            Stream.map((entries) =>
              CommandPaletteMessage.ReceivedEnvironments({
                count: entries.length,
                environments: entries
                  .filter((entry) => entry.phase === "connected")
                  .map((entry) => ({
                    id: entry.environmentId,
                    label: Environments.environmentDisplayLabel(entry, entries),
                    primary: entry.primary,
                    address: entry.address,
                    desktopLocal: desktopBackendIdOf(entry.address) !== null,
                    wsl: desktopBackendIdOf(entry.address)?.startsWith("wsl:") === true,
                    pinned: entry.pinned === true,
                  })),
              }),
            ),
          ),
        ),
      ),
    ),
    // apps/web's Forwarded ports: only the desktop forwards, so elsewhere these stay empty.
    props.open &&
      Subscription.make(
        "port-forwards",
        Stream.unwrap(
          Effect.map(PortForwards.PortForwards, (portForwards) =>
            portForwards.forwards.pipe(
              Stream.map((forwards) => CommandPaletteMessage.ReceivedPortForwards({ forwards })),
            ),
          ),
        ),
      ),
    props.open &&
      Subscription.make(
        "forwardable-environments",
        model.environments
          .filter((environment) => !environment.primary)
          .map((environment) => environment.id),
        (ids) => Stream.fromEffect(forwardableEnvironmentsOf(ids)),
      ),
    Subscription.make("browse-access", browseAccessTarget(props, model), (environmentId) =>
      environmentId === null ? Stream.empty : Stream.fromEffect(readsFolders(environmentId)),
    ),
    Subscription.make("workspaceMoves", screenEnvironmentId(props), (environmentId) =>
      environmentId === null
        ? Stream.empty
        : workspaceMoveAccess(environmentId).pipe(
            Stream.map((access) =>
              CommandPaletteMessage.ReceivedWorkspaceMoves({
                environmentId,
                canMove: access.canMove,
              }),
            ),
          ),
    ),
    Subscription.make("environmentFeatures", screenEnvironmentId(props), (environmentId) =>
      environmentId === null
        ? Stream.empty
        : environmentFeatures(environmentId).pipe(
            Stream.map((features) =>
              CommandPaletteMessage.ReceivedEnvironmentFeatures({ features }),
            ),
          ),
    ),
    // Opening in a search mode is a prop the app sets with the palette's shortcut.
    Subscription.make(
      "openMode",
      [
        props.open,
        props.mode ?? "command",
        props.workspaceFolder
          ? `${threadKey(props.workspaceFolder.thread)}:${props.workspaceFolder.mode}`
          : "",
        props.mode === "move-thread" && props.moveThread
          ? `${threadKey(props.moveThread.thread)}:${props.moveThread.droppedOn ?? ""}`
          : "",
      ],
      ([open, mode]) => {
        const workspaceFolder = props.workspaceFolder ?? null;
        return Stream.fromIterable<CommandPaletteMessage>(
          !open
            ? []
            : mode === "files" || mode === "contents"
              ? [CommandPaletteMessage.OpenedInMode({ mode })]
              : mode === "new-thread"
                ? [CommandPaletteMessage.OpenedNewThreadPicker()]
                : mode === "add-project"
                  ? [CommandPaletteMessage.OpenedAddProject()]
                  : mode === "change-theme"
                    ? [CommandPaletteMessage.OpenedChangeTheme()]
                    : mode === "move-thread" && props.moveThread
                      ? [CommandPaletteMessage.OpenedMoveThread()]
                      : mode === "workspace-folder" && workspaceFolder !== null
                        ? [CommandPaletteMessage.OpenedWorkspaceFolder({ target: workspaceFolder })]
                        : [],
        );
      },
    ),
    // apps/web offers Find on page only while the desktop's preview is the panel's tab in front.
    props.open &&
      props.activeThread != null &&
      Subscription.make(
        "preview-in-front",
        [props.activeThread.environmentId, props.activeThread.threadId],
        ([environmentId, threadId]) =>
          Stream.fromEffect(
            Effect.map(rightPanelFrontKind({ environmentId, threadId }), (kind) =>
              CommandPaletteMessage.ReadPanelFront({ preview: kind === "preview" }),
            ),
          ),
      ),
    Subscription.make("initialQuery", [props.open, props.initialQuery ?? ""], ([open, query]) =>
      open && query !== ""
        ? Stream.make(CommandPaletteMessage.OpenedWithQuery({ query }))
        : Stream.empty,
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const linkThread = threadIn(h.props, model.linkPullRequestThread);
    const linkProject = projectIn(h.props, linkThread?.groupProject);
    const palette = Dialog.Root(h, {
      props: { open: h.props.open },
      onEmit: (event) =>
        event._tag === "RequestedClose" ? CommandPaletteMessage.RequestedCloseDialog() : undefined,
      view: (dialog) => {
        // A closed palette builds no rows: its groups are only worth computing while it shows.
        if (!dialog.mounted)
          return Dialog.Content(h, dialog, {
            position: "top",
            size: "xl",
            showClose: false,
            children: [],
          });
        const groups = groupsFor(h.props, model, m, h.queries);
        const messageSearch = messageSearchOf(messageResultsOf(h.queries));
        const keybindings = keybindingsIn(h.props, h.queries.configs);
        const pinShortcut = shortcutLabelForCommand("thread.pin", { keybindings });
        const items = flattenPalette(groups);
        const activeIndex = Math.min(activeIndexIn(model, items), Math.max(0, items.length - 1));
        const activeId = items[activeIndex]?.id;
        const highlightedThread = items[activeIndex]?.thread !== undefined;
        const indexById = new Map(items.map((item, index) => [item.id, index]));
        const look: RowLook = {
          pullRequestOf: palettePullRequestStatuses({
            projects: h.props.projects,
            threads: leasableThreads(h.props, h.queries),
            configs: h.queries.configs,
            livePullRequestOf: livePullRequestLookup(
              h.queries.configs,
              finalsOf(h.queries.finalPullRequests),
              h.queries.livePullRequests,
            ),
            gitStatuses: h.queries.gitStatuses,
            m,
          }),
          projects: h.props.projects,
          moveProjects: h.props.moveThread?.projects ?? [],
          favicons: faviconsOf(h.props.projects, h.queries.favicons),
          configs: h.queries.configs,
          dark: h.props.theme === "dark",
        };
        const title = submenuTitle(model.submenu, m);
        const searchMode = isSearchMode(model.submenu);
        const browse = browseOf(h.props, model, m, h.queries, activeId);
        const browseRowHighlighted = activeId?.startsWith("browse:") === true;
        // apps/web's willCreateProjectPath: Enter makes the folder the field names.
        const createsFolder =
          browse.createsFolder && model.inputMode !== "workspace-folder" && !browseRowHighlighted;
        const modifierLabel = isMacPlatform(currentPlatform()) ? "\u2318" : "Ctrl";
        const searchProject = searchMode ? searchTarget(h.props).project : undefined;
        const placeholder =
          model.inputMode !== null
            ? inputModePlaceholder(model.inputMode, m, model.cloneProvider)
            : browse.browsing
              ? model.submenu === null
                ? m(msg("Enter project path (e.g. ~/projects/my-app)"))
                : m(msg("Enter path (e.g. ~/projects/my-app)"))
              : model.submenu === "files"
                ? m(msg("Search files…"))
                : model.submenu === "contents"
                  ? searchProject === undefined
                    ? m(msg("Search project contents…"))
                    : m(msg`Search in ${{ project: searchProject.title }}`)
                  : model.submenu === MOVE_THREAD_SUBMENU
                    ? m(msg("Move to project…"))
                    : model.submenu !== null
                      ? m(msg("Search..."))
                      : m(msg("Search commands, projects, and threads..."));

        const movePicker = model.submenu === MOVE_THREAD_SUBMENU;
        // The move picker opens on its own, so it has no root to go back to, as apps/web's dialog.
        const inSubview = !movePicker && (model.submenu !== null || model.inputMode !== null);
        const enterLabel =
          model.inputMode === "workspace-folder"
            ? model.workspaceFolderPending
              ? m(msg("Saving…"))
              : m(msg("Use folder"))
            : model.inputMode === "new-project"
              ? m(msg("Create"))
              : model.inputMode === "clone-url"
                ? m(msg("Continue"))
                : model.inputMode === "clone-repository"
                  ? model.cloneLookingUp
                    ? m(msg("Working"))
                    : m(msg("Lookup"))
                  : model.inputMode === "clone-destination"
                    ? createsFolder
                      ? m(msg("Create & Clone"))
                      : m(msg("Clone"))
                    : browse.browsing || model.inputMode === "add-project-path"
                      ? createsFolder
                        ? m(msg("Create & Add"))
                        : m(msg("Add"))
                      : movePicker
                        ? m(msg("Move"))
                        : m(msg("Select"));
        const browseEnvironment = model.environments.find(
          (environment) => environment.id === browseEnvironmentOf(h.props, model),
        );
        const onPickerMachine =
          browseEnvironment !== undefined &&
          (browseEnvironment.id === h.props.primaryEnvironmentId ||
            browseEnvironment.desktopLocal === true);
        // apps/web's canOpenProjectFromFileManager; the native WSL picker can drop the distro
        // name of a thread folder it converts, so a WSL primary on Windows types it instead.
        const canPickFolder =
          isElectron &&
          browse.browsing &&
          onPickerMachine &&
          (model.inputMode !== "workspace-folder" ||
            (!model.workspaceFolderPending &&
              !(
                isWindowsPlatform(currentPlatform()) &&
                browseInputOf(h.props, model, h.queries.configs).platform === "Linux"
              )));
        // apps/web's content search: a fixed-height panel, a count line, matches under file headers.
        const contentSearch = model.submenu === "contents" && paletteSearchRoot(h.props) !== null;
        const contentTyped = model.query.trim().length > 0;
        // The last matches stay while the next query runs; a refused query shows none.
        const contentMatches =
          contentSearch && contentTyped && model.error === null ? model.searchResults : [];
        return Dialog.Content(h, dialog, {
          position: "top",
          size: "xl",
          showClose: false,
          children: [
            h.div.class(contentSearch ? "flex h-105 min-h-0 flex-col" : "contents").children(
              dialog
                .title(h.h2)
                .class("sr-only")
                .children(title ?? m(msg("Command palette"))),
              h.div.class("px-2 py-1.5").children(
                h.div.class("relative flex items-center").children(
                  h.span
                    .class(
                      "pointer-events-none absolute inset-y-0 start-0 flex items-center ps-3 text-icon-muted",
                    )
                    .children(
                      inSubview && !searchMode
                        ? PlainButton(h, { onPress: CommandPaletteMessage.PressedBack() })
                            .attr("aria-label", m(msg("Back")))
                            .class("pointer-events-auto flex cursor-pointer items-center")
                            .children(LucideIcon(h, ArrowLeft, { size: 16 }))
                        : LucideIcon(h, Search, { size: 16 }).attr("class", "translate-x-0.5"),
                    ),
                  dialog
                    .initialFocus(h.input)
                    .ref(PaletteInput)
                    .attr("type", "text")
                    .attr("placeholder", placeholder)
                    .attr("aria-label", m(msg("Command palette search")))
                    // A typed path or file search reads left to right, as apps/web.
                    .attr("dir", browse.browsing || model.submenu === "files" ? "ltr" : undefined)
                    .attr("role", "combobox")
                    .attr("aria-expanded", "true")
                    .attr("aria-controls", "command-palette-results")
                    .attr(
                      "aria-activedescendant",
                      activeId ? `palette-item-${activeId}` : undefined,
                    )
                    .class(
                      contentSearch ? "pe-36" : "pe-3",
                      "h-9.5 w-full min-w-0 rounded-lg bg-transparent ps-9 text-base text-foreground outline-none placeholder:text-placeholder sm:h-8.5 sm:ps-[calc(0.5rem+1.5rem)] sm:text-sm",
                    )
                    .value(model.query)
                    .on("input", ({ value }) => CommandPaletteMessage.UpdatedQuery({ value }))
                    .on("selectionchange", ({ selectionStart, selectionEnd }) =>
                      CommandPaletteMessage.SelectedInputText({
                        selected: selectionStart !== selectionEnd,
                      }),
                    )
                    .on(
                      "keydown",
                      (press) => {
                        if (press.composing) return undefined;
                        const command = paletteShortcut(
                          press,
                          keybindings,
                          items,
                          h.props.draftThreadRoute === true,
                        );
                        if (command !== null)
                          return CommandPaletteMessage.PressedShortcut({
                            command,
                            held: press.repeat,
                          });
                        // apps/web: Mod+C copies the highlighted thread, unless search text is
                        // selected, which copies as usual.
                        if (isCopyPress(press)) {
                          return !press.repeat &&
                            press.selectionStart === press.selectionEnd &&
                            highlightedThread
                            ? CommandPaletteMessage.PressedCopyThread()
                            : undefined;
                        }
                        const modified = press.ctrl || press.shift || press.alt || press.meta;
                        // apps/web: modified arrows, Home and End move the caret or the text
                        // selection, and Project Content Search leaves a modified Enter alone.
                        if (
                          modified &&
                          (["ArrowDown", "ArrowUp", "Home", "End"].includes(press.key) ||
                            (contentSearch && press.key === "Enter"))
                        ) {
                          return undefined;
                        }
                        switch (press.key) {
                          case "ArrowDown":
                            return CommandPaletteMessage.MovedSelection({ delta: 1 });
                          case "ArrowUp":
                            return CommandPaletteMessage.MovedSelection({ delta: -1 });
                          case "Enter":
                            // A held Enter must not accept the next step, such as the proposed
                            // clone destination; it is still claimed, so no row takes it.
                            if (press.repeat)
                              return CommandPaletteMessage.PressedEnter({ repeat: true });
                            return CommandPaletteMessage.PressedEnter({
                              primaryModifier: isMacPlatform(currentPlatform())
                                ? press.meta && !press.ctrl
                                : press.ctrl && !press.meta,
                            });
                          case "Tab":
                            // Claimed only when it browses, completes, or waits on the listing.
                            return browse.tab === null ||
                              press.meta ||
                              press.ctrl ||
                              press.alt ||
                              press.shift
                              ? undefined
                              : CommandPaletteMessage.PressedTab({
                                  query: browse.tab._tag === "Query" ? browse.tab.query : null,
                                });
                          case "Home":
                            return model.query.length === 0
                              ? CommandPaletteMessage.PressedHome()
                              : undefined;
                          case "End":
                            return model.query.length === 0
                              ? CommandPaletteMessage.PressedEnd()
                              : undefined;
                          case "Escape":
                            return inSubview || movePicker
                              ? CommandPaletteMessage.PressedBack()
                              : undefined;
                          case "Backspace":
                            return model.query.length === 0
                              ? CommandPaletteMessage.PressedBackspaceOnEmpty()
                              : undefined;
                          default:
                            return undefined;
                        }
                      },
                      { preventDefault: true },
                    ),
                  contentSearch &&
                    ContentSearchOptionToggles(h, m, {
                      options: model.searchOptions,
                      onToggle: (option) => CommandPaletteMessage.ToggledSearchOption({ option }),
                    }),
                ),
              ),
              model.error !== null &&
                !searchMode &&
                h.div
                  .attr("role", "alert")
                  .class("border-y border-error/30 bg-error-surface px-4 py-2 text-xs text-error")
                  .children(model.error),
              browse.target !== null &&
                browseDenied(model, browseEnvironmentOf(h.props, model)) &&
                h.div
                  .attr("role", "alert")
                  .class("px-4 py-3 text-sm text-muted-foreground")
                  .children(m(msg("This connection cannot browse host folders."))),
              browse.target !== null &&
                !browseDenied(model, browseEnvironmentOf(h.props, model)) &&
                AsyncResult.isInitial(h.queries.browse) &&
                h.div
                  .attr("role", "status")
                  .class("px-4 py-3 text-sm text-muted-foreground")
                  .children(m(msg("Loading folders..."))),
              contentSearch &&
                (contentTyped || model.searching || model.error !== null) &&
                ContentSearchStatus(h, m, {
                  searching: model.searching,
                  error: model.error,
                  invalidRegex: model.searchInvalidRegex,
                  matches: contentMatches,
                  truncated: model.searchTruncated,
                }),
              contentSearch
                ? contentMatches.length === 0
                  ? h.div
                      .class(
                        "flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground",
                      )
                      .children(
                        !contentTyped
                          ? m(msg("Type to search across your project."))
                          : !model.searching &&
                              model.error === null &&
                              !model.searchInvalidRegex &&
                              m(msg("No results found.")),
                      )
                  : ContentSearchResults(h, {
                      label: m(msg("Search project contents")),
                      matches: contentMatches,
                      ids: items.map((item) => item.id),
                      activeIndex,
                      window: model.searchWindow,
                      generation: model.searchGeneration,
                      disabled: model.searching,
                      tokens: h.queries.highlighted,
                      onHover: (index) => CommandPaletteMessage.HoveredItem({ index }),
                      onPress: (paletteItemId) =>
                        CommandPaletteMessage.PressedItem({ paletteItemId }),
                      onScrolled: (window) =>
                        CommandPaletteMessage.ScrolledContentSearch({ window }),
                    })
                : h.div
                    .attr("id", "command-palette-results")
                    .attr("role", "listbox")
                    // apps/web: touching the results, even the highlighted row, holds their order.
                    .on("pointermove", () => touchedResults(model, h.queries))
                    .on("pointerdown", () => touchedResults(model, h.queries))
                    .on("scroll", () => touchedResults(model, h.queries))
                    .class(
                      "max-h-[min(28rem,70vh)] min-h-0 scroll-py-2 overflow-y-auto overflow-x-hidden overscroll-y-contain rounded-t-xl not-empty:p-2",
                    )
                    .children(
                      items.length === 0
                        ? model.inputMode !== null || browse.browsing
                          ? inputEmptyState(model, browse, createsFolder, m) !== null &&
                            h.div
                              .class("px-2 py-4 text-center text-sm text-muted-foreground")
                              .children(inputEmptyState(model, browse, createsFolder, m))
                          : (searchMode || model.now !== "") &&
                            h.div
                              .class("px-2 py-4 text-center text-sm text-muted-foreground")
                              .children(
                                searchMode
                                  ? searchEmptyState(h.props, model, m)
                                  : messageSearch.pending
                                    ? m(msg("Searching thread messages…"))
                                    : messageSearch.error !== null
                                      ? m(msg("Couldn't search thread messages."))
                                      : movePicker
                                        ? m(msg("No matching projects."))
                                        : model.query.startsWith(">")
                                          ? m(msg("No matching actions."))
                                          : m(msg("No matching commands, projects, or threads.")),
                              )
                        : groups.map((group, groupIndex) =>
                            h.div
                              .key(group.id)
                              .attr("role", "group")
                              .attr("aria-label", group.label)
                              .class("flex flex-col", groupIndex > 0 && "pt-1.5")
                              .children(
                                h.div
                                  .attr("role", "presentation")
                                  .class("px-2 py-1.5 text-xs font-medium text-muted-foreground")
                                  .children(group.label),
                                group.items.map((item) =>
                                  PaletteRow(h, item, {
                                    active: item.id === activeId,
                                    index: indexById.get(item.id) ?? 0,
                                    look,
                                    m,
                                    pinShortcut,
                                    hostPickerOpen: model.newProjectHostPickerOpen,
                                  }),
                                ),
                              ),
                          ),
                    ),
              h.div
                .attr("data-slot", "command-footer")
                .class(
                  "relative flex items-center justify-between gap-2 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-foreground/[0.07] bg-foreground/[0.025] px-4 py-2.5 text-sm font-medium text-muted-foreground max-sm:flex-col max-sm:items-start",
                )
                .children(
                  h.div.class("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5").children(
                    FooterHint(h, [ArrowUp, ArrowDown], m(msg("Navigate"))),
                    // apps/web's file and content pickers open files, and Esc backs out of them.
                    FooterHint(
                      h,
                      browse.browsing && browseRowHighlighted
                        ? [modifierLabel, "Enter"]
                        : ["Enter"],
                      searchMode ? m(msg("Open file")) : enterLabel,
                    ),
                    // Hidden on narrow screens, where it would wrap the footer between rows.
                    highlightedThread &&
                      !model.inputHasSelection &&
                      FooterHint(
                        h,
                        [formatShortcutLabel(COPY_SHORTCUT)],
                        m(msg("Copy thread")),
                      ).class("max-sm:hidden"),
                    inSubview && !searchMode && FooterHint(h, ["Backspace"], m(msg("Back"))),
                    inSubview
                      ? FooterHint(h, ["Esc"], m(msg("Back")))
                      : FooterHint(h, ["Esc"], m(msg("Close"))),
                  ),
                  movePicker
                    ? h.span
                        .class("text-xs text-muted-foreground")
                        .children(m(msg("Files don't move")))
                    : canPickFolder
                      ? PlainButton(h, {
                          onPress: CommandPaletteMessage.PressedOpenInFileManager(),
                        })
                          .class(
                            "shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                          )
                          .children(m(msg`Open in ${{ app: localFileManagerName(m) }}`))
                      : // In the footer, so the list keeps its height while message results arrive.
                        messageSearch.pending &&
                        items.length > 0 &&
                        h.span
                          .class("text-xs text-muted-foreground")
                          .children(m(msg("Searching messages…"))),
                ),
            ),
          ],
        });
      },
    });
    return h.div.class("contents").children(
      palette,
      model.linkPullRequestThread !== null &&
        LinkPullRequestDialog(h, {
          key: `link-pull-request:${threadKey(model.linkPullRequestThread)}`,
          props: {
            thread: model.linkPullRequestThread,
            repositoryIdentity: linkProject?.repositoryIdentity ?? null,
            projectId: linkProject?.id ?? null,
          },
          onEmit: () => CommandPaletteMessage.ClosedLinkPullRequest(),
        }),
      model.guestShareThread !== null &&
        GuestShareDialog(h, {
          key: `guest-share:${threadKey(model.guestShareThread)}`,
          props: { thread: model.guestShareThread },
          onEmit: () => CommandPaletteMessage.ClosedGuestShare(),
        }),
    );
  },
});

export const CommandPalette = CommandPaletteNoDeps.pipe(
  Component.provide(RunPaletteOperations.layer),
  Component.provide(
    Layer.mergeAll(
      AddPaletteProject.layer,
      CreatePaletteProject.layer,
      PublishPaletteProject.layer,
    ),
  ),
  Component.provide(PickProjectFolder.layer),
  Component.provide(LookupCloneRepository.layer),
  Component.provide(BrowseFilesystem.layer),
  Component.provide(GetSourceControlDiscovery.layer),
  Component.provide(RestartAgentSession.layer),
  Component.provide(RunPortForward.layer),
  Component.provide([LivePreviewServers.layer, LivePreviewTabUrl.layer]),
  Component.provide([
    SearchThreadMessages.layer,
    LivePullRequestSummary.layer,
    FinalPullRequestSummaries.layer,
    LiveVcsStatus.layer,
  ]),
  Component.provide(LiveTheme.layer),
  Component.provide(LiveServerConfig.layer),
  Component.provide(LiveProjectFavicon.layer),
  Component.provide(SearchProjectFiles.layer),
  Component.provide(WaitForSearchScan.layer),
  Component.provide(StartTriage.layer),
  Component.provide(SelectInstalledTheme.layer),
  Component.provide(GetStoredDraft.layer),
  Component.provide(HighlightSearchLines.layer),
  Component.provide(MoveThreadWorkspace.layer),
).pipe(
  Component.provide(SetEnvironmentPinned.layer),
  Component.provide(SwitchFrontend.layer),
  Component.provide(LiveSubagentsSummary.layer),
);
