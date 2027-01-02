import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  foldSearchQuery,
  isMessagePhraseMatch,
  isNamePhraseMatch,
  PALETTE_SECONDARY_LIMIT,
  PALETTE_THREAD_LIMIT,
  projectSearchPathTerm,
  rankSearchGroups,
  scoreSearchTerms,
  scoreThreadSearch,
  searchAsTypedOrSpoken,
  type SearchMatchHint,
  type SearchRange,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import {
  filterSearchableThreads,
  insertLead,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import type { CommandPaletteLinkedThreads } from "../commandPaletteBus";
import type { DraftId } from "../composerDraftStore";
import type { ShortcutMatchContext } from "../keybindings";
import {
  addProjectRemoteSourceLabel,
  addProjectRemoteSourcePathHint,
  buildAddProjectRemoteSourceReadiness,
  type AddProjectRemoteSource,
  type AddProjectRemoteSourceReadiness,
} from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef, EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { FilesystemBrowseEntry } from "@t3tools/contracts/filesystem";
import {
  type KeybindingCommand,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts/keybindings";
import type {
  SourceControlDiscoveryResult,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts/sourceControl";
import { filterFilesystemBrowseEntries } from "@t3tools/client-runtime/state/filesystem";
import { type ReactNode } from "react";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { Project, SidebarThreadSummary, Thread } from "../types";

export const RECENT_THREAD_LIMIT = 12;
export const ITEM_ICON_CLASS = "size-4 text-icon-muted";
export const ADDON_ICON_CLASS = "size-4";

export function buildLinkedThreadActionItems(
  input: CommandPaletteLinkedThreads & {
    query: string;
    icon: ReactNode;
    runThread: (thread: Pick<SidebarThreadSummary, "environmentId" | "id">) => Promise<void>;
  },
  resolve: MessageResolver = mSource,
): CommandPaletteActionItem[] {
  return input.threads.map((thread) => ({
    kind: "action",
    value: `thread:${input.environmentId}:${thread.id}`,
    threadRef: { environmentId: input.environmentId, threadId: thread.id },
    title: thread.title || resolve(msg("Untitled thread")),
    description:
      thread.archivedAt === null ? resolve(msg("Linked thread")) : resolve(msg("Archived thread")),
    searchTerms: [input.query, thread.title],
    icon: input.icon,
    run: () => input.runThread({ environmentId: input.environmentId, id: thread.id }),
  }));
}

export function browseInputEndPaddingClass(input: {
  readonly willCreateProjectPath: boolean;
  readonly hasHighlightedBrowseItem: boolean;
}): string {
  if (input.willCreateProjectPath) {
    return "*:data-[slot=autocomplete-input]:pr-38!";
  }
  if (input.hasHighlightedBrowseItem) {
    return "*:data-[slot=autocomplete-input]:pr-30!";
  }
  return "*:data-[slot=autocomplete-input]:pr-24!";
}

export type SearchOverlayMode = "command" | "files" | "content";

export interface WorkspaceFolderPickerTarget {
  readonly thread: ScopedThreadRef;
  readonly mode: "directory" | "project-directory";
}

export type CommandPaletteOpenIntent =
  | { readonly kind: "new-thread-in" | "change-theme" }
  | { readonly kind: "change-workspace-folder"; readonly target: WorkspaceFolderPickerTarget }
  | {
      readonly kind: "add-project";
      /** The draft a project is being picked for; one with user content moves to it. */
      readonly draftId?: DraftId;
    }
  | {
      readonly kind: "search";
      readonly query: string;
      readonly linkedThreads?: CommandPaletteLinkedThreads;
    };

export interface CommandPaletteUiState {
  readonly open: boolean;
  readonly mode: SearchOverlayMode;
  /** What the current palette session opened to; read once when the palette view mounts. */
  readonly openIntent: CommandPaletteOpenIntent | null;
  /** Advances when the palette opens or a new intent replaces the current session. */
  readonly session: number;
  readonly parentSearch?: CommandPaletteReturnContext;
  readonly restoredSearch?: CommandPaletteReturnContext;
}

export type CommandPaletteUiAction =
  | { readonly _tag: "SetOpen"; readonly open: boolean }
  | { readonly _tag: "ToggleMode"; readonly mode: SearchOverlayMode }
  | {
      readonly _tag: "OpenSearch";
      readonly query: string;
      readonly linkedThreads?: CommandPaletteLinkedThreads;
    }
  | { readonly _tag: "OpenAddProject"; readonly draftId?: DraftId }
  | { readonly _tag: "OpenNewThreadIn" }
  | { readonly _tag: "OpenWorkspaceFolder"; readonly target: WorkspaceFolderPickerTarget }
  | { readonly _tag: "OpenChangeTheme" }
  | {
      readonly _tag: "OpenChildSearch";
      readonly mode: "files" | "content";
      readonly context: CommandPaletteReturnContext;
    }
  | { readonly _tag: "BackToCommand" };

export function reduceCommandPaletteUiState(
  state: CommandPaletteUiState,
  action: CommandPaletteUiAction,
): CommandPaletteUiState {
  const { session } = state;
  const openWithIntent = (openIntent: CommandPaletteOpenIntent): CommandPaletteUiState => ({
    open: true,
    mode: "command",
    openIntent,
    session: session + 1,
  });
  switch (action._tag) {
    case "SetOpen":
      return action.open
        ? {
            open: true,
            mode: "command",
            openIntent: state.openIntent,
            session: state.open && state.mode === "command" ? session : session + 1,
          }
        : { open: false, mode: state.mode, openIntent: null, session };
    case "ToggleMode":
      return state.open && state.mode === action.mode
        ? { open: false, mode: state.mode, openIntent: null, session }
        : { open: true, mode: action.mode, openIntent: null, session: session + 1 };
    case "OpenChildSearch":
      return {
        open: true,
        mode: action.mode,
        openIntent: null,
        session: state.open ? session : session + 1,
        parentSearch: action.context,
      };
    case "BackToCommand":
      return state.open && state.mode !== "command"
        ? {
            open: true,
            mode: "command",
            openIntent: null,
            session,
            ...(state.parentSearch ? { restoredSearch: state.parentSearch } : {}),
          }
        : state;
    case "OpenSearch":
      return openWithIntent({
        kind: "search",
        query: action.query,
        ...(action.linkedThreads ? { linkedThreads: action.linkedThreads } : {}),
      });
    case "OpenAddProject":
      return openWithIntent({
        kind: "add-project",
        ...(action.draftId ? { draftId: action.draftId } : {}),
      });
    case "OpenWorkspaceFolder":
      return openWithIntent({ kind: "change-workspace-folder", target: action.target });
    case "OpenNewThreadIn":
      return openWithIntent({ kind: "new-thread-in" });
    case "OpenChangeTheme":
      return openWithIntent({ kind: "change-theme" });
  }
}

/** Where "Add project" starts, given the environments that can take a new project. */
export type AddProjectEntry =
  | { readonly kind: "connect-environment" }
  | { readonly kind: "choose-environment" }
  | { readonly kind: "choose-source"; readonly environmentId: EnvironmentId };

export function resolveAddProjectEntry(
  options: ReadonlyArray<Pick<AddProjectEnvironmentOption, "environmentId">>,
  defaultEnvironmentId: EnvironmentId | null,
): AddProjectEntry {
  if (options.length === 0) return { kind: "connect-environment" };
  if (options.length > 1 || defaultEnvironmentId === null) return { kind: "choose-environment" };
  return { kind: "choose-source", environmentId: defaultEnvironmentId };
}

export interface CommandPaletteThreadContentMatch {
  readonly source: "user" | "assistant";
  readonly snippet: string;
  readonly query: string;
  readonly quality?: number | undefined;
}

export interface CommandPaletteItem {
  readonly kind: "action" | "submenu";
  readonly value: string;
  readonly searchTerms: ReadonlyArray<string>;
  readonly title: ReactNode;
  /** The title as plain text, for searching, when `title` is styled. */
  readonly searchTitle?: string;
  /** The start of a string `title` that is laid out apart from the name after it. */
  readonly titlePrefix?: string;
  readonly description?: ReactNode;
  /** Keeps project paths and thread details on their own line. */
  readonly descriptionBelow?: boolean;
  readonly threadContentMatch?: CommandPaletteThreadContentMatch;
  readonly timestamp?: string;
  /** Thread rows rank by this, with use history, instead of by `searchTerms`. */
  readonly threadSearch?: ThreadSearchSubject;
  readonly threadRef?: ScopedThreadRef;
  /** Shown in place of the description when the match is not in the title. */
  readonly matchHint?: SearchMatchHint;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly titleLeadingContent?: ReactNode;
  readonly titleTrailingContent?: ReactNode;
  readonly shortcutCommand?: KeybindingCommand;
  /** For a command bound only inside a focused panel, the context its shortcut applies in. */
  readonly shortcutContext?: Partial<ShortcutMatchContext>;
  readonly secondary?: boolean;
}

export interface CommandPaletteActionItem extends CommandPaletteItem {
  readonly kind: "action";
  readonly keepOpen?: boolean;
  readonly run: () => Promise<void>;
  /** A pin toggle on the row, also reached with the pin shortcut while the row is highlighted. */
  readonly pin?: CommandPaletteItemPin;
  /** Set on toggle rows; exposed to assistive technology as `aria-checked`. */
  readonly checked?: boolean;
}

export interface CommandPaletteItemPin {
  readonly name: string;
  readonly pinned: boolean;
  readonly toggle: () => void;
}

export interface CommandPaletteSubmenuItem extends CommandPaletteItem {
  readonly kind: "submenu";
  readonly addonIcon: ReactNode;
  readonly groups: ReadonlyArray<CommandPaletteGroup>;
  readonly initialQuery?: string;
}

export interface CommandPaletteGroup {
  readonly value: string;
  readonly label: string;
  readonly items: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
}

export interface CommandPaletteView {
  readonly addonIcon: ReactNode;
  readonly groups: ReadonlyArray<CommandPaletteGroup>;
  readonly initialQuery?: string;
}

// Child search unmounts the palette; retain search data without its view closures.
export interface CommandPaletteReturnContext {
  readonly query: string;
  readonly linkedThreadSearch: Extract<CommandPaletteOpenIntent, { kind: "search" }> | null;
}

export interface CommandPaletteSearchState {
  readonly query: string;
  readonly views: ReadonlyArray<{
    readonly view: CommandPaletteView;
    readonly parentQuery: string;
  }>;
}

export function createCommandPaletteSearchState(query = ""): CommandPaletteSearchState {
  return { query, views: [] };
}

export function reduceCommandPaletteSearchState(
  state: CommandPaletteSearchState,
  action:
    | { readonly type: "query"; readonly query: string }
    | { readonly type: "push"; readonly view: CommandPaletteView }
    | { readonly type: "back" }
    | { readonly type: "reset"; readonly query?: string },
): CommandPaletteSearchState {
  switch (action.type) {
    case "query":
      return { ...state, query: action.query };
    case "push":
      return {
        query: action.view.initialQuery ?? "",
        views: [...state.views, { view: action.view, parentQuery: state.query }],
      };
    case "back": {
      const parent = state.views.at(-1);
      return parent ? { query: parent.parentQuery, views: state.views.slice(0, -1) } : state;
    }
    case "reset":
      return createCommandPaletteSearchState(action.query);
  }
}

export type CommandPaletteRow =
  | {
      readonly kind: "label";
      readonly key: string;
      readonly label: string;
      readonly first: boolean;
    }
  | {
      readonly kind: "item";
      readonly key: string;
      readonly item: CommandPaletteActionItem | CommandPaletteSubmenuItem;
      readonly itemIndex: number | null;
    };

export function buildCommandPaletteRows(groups: ReadonlyArray<CommandPaletteGroup>) {
  const rows: CommandPaletteRow[] = [];
  const itemValues: string[] = [];
  const rowIndexByItemIndex: number[] = [];
  for (const group of groups) {
    if (group.label) {
      rows.push({
        kind: "label",
        key: `group:${group.value}`,
        label: group.label,
        first: rows.length === 0,
      });
    }
    for (const item of group.items) {
      const itemIndex = item.disabled ? null : itemValues.length;
      if (itemIndex !== null) {
        itemValues.push(item.value);
        rowIndexByItemIndex.push(rows.length);
      }
      rows.push({ kind: "item", key: `${group.value}:${item.value}`, item, itemIndex });
    }
  }
  return { rows, itemValues, rowIndexByItemIndex };
}

export function findHighlightedCommandPaletteItem(
  groups: ReadonlyArray<CommandPaletteGroup>,
  highlightedItemValue: string | null,
): CommandPaletteActionItem | CommandPaletteSubmenuItem | null {
  if (highlightedItemValue === null) return null;
  for (const group of groups) {
    for (const item of group.items) {
      if (item.value === highlightedItemValue && !item.disabled) return item;
    }
  }
  return null;
}

export function enumerateCommandPaletteItems(
  items: ReadonlyArray<CommandPaletteActionItem>,
): CommandPaletteActionItem[] {
  return items.map((item, index) => {
    const shortcutCommand = THREAD_JUMP_KEYBINDING_COMMANDS[index];
    if (shortcutCommand) return { ...item, shortcutCommand };

    const { shortcutCommand: _shortcutCommand, ...itemWithoutShortcut } = item;
    return itemWithoutShortcut;
  });
}

export type CommandPaletteMode = "root" | "root-browse" | "submenu" | "submenu-browse";

export type CommandPaletteProject = Project & { readonly displayName: string };

export function buildCommandPaletteProjectMetadata(
  input: {
    readonly projects: ReadonlyArray<Pick<Project, "environmentId" | "title" | "workspaceRoot">>;
    readonly locationByEnvironmentId: ReadonlyMap<EnvironmentId, { readonly label: string }>;
  },
  resolve: MessageResolver = mSource,
) {
  const searchTerms: string[] = [];
  const environmentLabels = new Set<string>();

  for (const project of input.projects) {
    const label =
      input.locationByEnvironmentId.get(project.environmentId)?.label ??
      resolve(msg({ context: "machine location" })`Remote`);
    const pathTerm = projectSearchPathTerm(project.workspaceRoot);
    searchTerms.push(project.title, ...(pathTerm ? [pathTerm] : []), label);
    environmentLabels.add(label);
  }

  return { searchTerms, environmentLabels: [...environmentLabels] };
}

export function buildProjectActionItems(input: {
  projects: ReadonlyArray<CommandPaletteProject>;
  valuePrefix: string;
  icon: (project: CommandPaletteProject) => ReactNode;
  runProject: (project: CommandPaletteProject) => Promise<void>;
  searchTerms?: (project: CommandPaletteProject) => ReadonlyArray<string>;
  renderDescription?: (project: CommandPaletteProject) => ReactNode;
  renderTrailingContent?: (project: CommandPaletteProject) => ReactNode;
  shortcutCommand?: KeybindingCommand;
  pin?: (project: CommandPaletteProject) => CommandPaletteItemPin | null;
}): CommandPaletteActionItem[] {
  return input.projects.map((project) => {
    const pin = input.pin?.(project) ?? null;
    const pathTerm = projectSearchPathTerm(project.workspaceRoot);
    return {
      kind: "action",
      value: `${input.valuePrefix}:${project.environmentId}:${project.id}`,
      searchTerms: [
        project.displayName,
        project.title,
        ...(pathTerm ? [pathTerm] : []),
        ...(input.searchTerms?.(project) ?? []),
      ],
      title: project.displayName,
      description: input.renderDescription?.(project) ?? project.workspaceRoot,
      titleTrailingContent: input.renderTrailingContent?.(project),
      descriptionBelow: true,
      icon: input.icon(project),
      ...(input.shortcutCommand !== undefined ? { shortcutCommand: input.shortcutCommand } : {}),
      ...(pin ? { pin } : {}),
      run: async () => {
        await input.runProject(project);
      },
    };
  });
}

export type BuildThreadActionItemsThread = Pick<
  SidebarThreadSummary,
  | "archivedAt"
  | "branch"
  | "createdAt"
  | "environmentId"
  | "id"
  | "lineage"
  | "latestRun"
  | "latestUserMessageAt"
  | "modelSelection"
  | "projectId"
  | "runtime"
  | "title"
  | "worktreePath"
> &
  Partial<
    Pick<
      SidebarThreadSummary,
      | "pullRequests"
      | "linkedPullRequest"
      | "branchPullRequest"
      | "opens"
      | "latestUserAuthoredMessageAt"
      | "delegatedFrom"
      | "handoff"
      | "movedFrom"
      | "settledOverride"
      | "pinnedAt"
    >
  > & {
    updatedAt: string;
  };

export function buildThreadActionItems<TThread extends BuildThreadActionItemsThread>(
  input: {
    threads: ReadonlyArray<TThread>;
    activeThread?: Pick<Thread, "environmentId" | "id">;
    projectByKey: ReadonlyMap<string, Pick<Project, "title"> & { readonly isScratch?: boolean }>;
    icon: ReactNode;
    renderLeadingContent?: (thread: TThread) => ReactNode;
    renderTrailingContent?: (thread: TThread) => ReactNode;
    renderDescription?: (thread: TThread, meta: { projectTitle: string | undefined }) => ReactNode;
    runThread: (thread: TThread) => Promise<void>;
    /** Makes the environment searchable; pass it only with two or more environments. */
    environmentLabelOf?: (thread: TThread) => string | null;
  },
  resolve: MessageResolver = mSource,
): CommandPaletteActionItem[] {
  // Callers order these: recents by last use, search results by rank.
  const visibleThreads = filterSearchableThreads(input.threads);

  return visibleThreads.map((thread) => {
    const project = input.projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    const projectTitle = project?.title;
    const searchableProjectTitle = project?.isScratch ? null : projectTitle;
    const descriptionParts: string[] = [];

    if (projectTitle) {
      descriptionParts.push(projectTitle);
    }
    if (thread.branch) {
      descriptionParts.push(`#${thread.branch}`);
    }
    const isCurrent =
      thread.id === input.activeThread?.id &&
      thread.environmentId === input.activeThread.environmentId;
    if (isCurrent) {
      descriptionParts.push(resolve(msg("Current thread")));
    }

    const leadingContent = input.renderLeadingContent?.(thread);
    const trailingContent = input.renderTrailingContent?.(thread);
    const description = input.renderDescription
      ? input.renderDescription(thread, { projectTitle })
      : descriptionParts.join(` · `);

    return Object.assign(
      {
        kind: "action" as const,
        value: `thread:${thread.environmentId}:${thread.id}`,
        threadRef: { environmentId: thread.environmentId, threadId: thread.id },
        searchTerms: [thread.title],
        // The shell itself keys the subject cache, so a copy would rebuild it every time.
        threadSearch: threadSearchSubject(
          thread,
          searchableProjectTitle,
          input.environmentLabelOf?.(thread),
        ),
        title: thread.title,
        description,
        descriptionBelow: true,
        timestamp: formatRelativeTimeLabel(
          resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
          resolve,
        ),
        icon: input.icon,
      },
      leadingContent ? { titleLeadingContent: leadingContent } : {},
      trailingContent ? { titleTrailingContent: trailingContent } : {},
      // Last in its group: picking the thread already open does nothing.
      isCurrent ? { secondary: true } : {},
      {
        run: async () => {
          await input.runThread(thread);
        },
      },
    );
  });
}

type PaletteItem = CommandPaletteActionItem | CommandPaletteSubmenuItem;

function rankPaletteItem(
  item: PaletteItem,
  normalizedQuery: string,
  now: number,
  options: { readonly typos: boolean },
): {
  readonly score: number;
  readonly quality: number;
  readonly groupQuality?: number;
  readonly strong: boolean;
  readonly ranges: ReadonlyArray<SearchRange>;
  readonly explain?: () => SearchMatchHint | undefined;
  readonly pickedAt?: number;
  readonly pickedExactly?: boolean;
  readonly contextOnly?: boolean;
} | null {
  const match = scorePaletteItem(item, normalizedQuery, now, options);
  // A row listed last in its group (a keybinding setting, the open thread)
  // does not decide where the group sits.
  return match && item.secondary ? { ...match, groupQuality: 0 } : match;
}

function scorePaletteItem(
  item: PaletteItem,
  normalizedQuery: string,
  now: number,
  options: { readonly typos: boolean },
) {
  if (item.threadSearch) return scoreThreadSearch(normalizedQuery, item.threadSearch, now, options);
  // The title names the item; search terms are keywords. Ranges index the
  // first term, so they only highlight a title that is that term.
  const name = typeof item.title === "string" ? item.title : item.searchTitle;
  const terms =
    name !== undefined && name !== item.searchTerms[0]
      ? [name, ...item.searchTerms]
      : item.searchTerms;
  const match = scoreSearchTerms(normalizedQuery, terms, options);
  return match && (item.title === terms[0] ? match : { ...match, ranges: [] });
}

interface CommandPaletteFilterInput {
  activeGroups: ReadonlyArray<CommandPaletteGroup>;
  query: string;
  isInSubmenu: boolean;
  /** Submenu options join the root search, and a submenu with no match falls back to it. */
  allOptions?: {
    readonly rootGroups: ReadonlyArray<CommandPaletteGroup>;
    readonly nestedItems: ReadonlyArray<CommandPaletteActionItem>;
  };
  projectSearchItems: ReadonlyArray<CommandPaletteActionItem>;
  settingsSearchItems?: ReadonlyArray<CommandPaletteActionItem>;
  threadSearchItems: ReadonlyArray<CommandPaletteActionItem>;
  /** Threads whose messages match, best first; threads already listed are skipped. */
  threadMessageItems?: ReadonlyArray<CommandPaletteActionItem>;
  /** After interaction, only phrases already shown above the other results can stay there. */
  heldPhraseValues?: ReadonlySet<string> | undefined;
  /** The value of the message item that leads; see `leadFor`. */
  leadingMessageValue?: string | null;
  now?: number;
}

const paletteNameQuery = (query: string) =>
  foldSearchQuery(query.startsWith(">") ? query.slice(1) : query);

/**
 * Equal match classes put commands before threads, so "new" runs "New thread".
 * Exact message phrases go after names that hold the phrase and before weaker matches. The leading
 * message match joins the threads, above those matched only by project or environment name.
 */
export function filterCommandPaletteGroups(
  input: CommandPaletteFilterInput,
  resolve: MessageResolver = mSource,
): CommandPaletteGroup[] {
  // Around the whole name search, the fallback from a submenu to the root included: a name that
  // matches only without its period never replaces one that holds the query as typed. Message
  // rows join afterwards, so a message that holds the query does not hide the dictated name.
  const typedQuery = paletteNameQuery(input.query);
  const names = searchAsTypedOrSpoken(typedQuery, (nameQuery) =>
    matchPaletteNames(input, nameQuery, nameQuery !== typedQuery, resolve),
  );
  const { namePhrases, groups, contextOnly, phraseItems, phraseValues, messageItems } = names;
  if (messageItems.length === 0) return groups;
  const listed = new Set(
    [...namePhrases, ...groups].flatMap((group) => group.items.map((item) => item.value)),
  );
  const phrases = phraseItems.filter((item) => !listed.has(item.value));
  const unlistedMessages = messageItems.filter(
    (item) => !listed.has(item.value) && !phraseValues.has(item.value),
  );
  const lead =
    contextOnly.size === 0
      ? undefined
      : unlistedMessages.find((item) => item.value === input.leadingMessageValue);
  const otherMessages = unlistedMessages.filter((item) => item !== lead);
  const label = resolve(msg("In messages"));
  return [
    ...namePhrases,
    ...(phrases.length > 0 ? [{ value: "threads-message-phrases", label, items: phrases }] : []),
    ...groups.map((group) =>
      lead === undefined || group.value !== "threads-search"
        ? group
        : { ...group, items: insertLead(group.items, lead, (item) => contextOnly.has(item.value)) },
    ),
    ...(otherMessages.length > 0
      ? [{ value: "threads-messages", label, items: otherMessages }]
      : []),
  ];
}

interface PaletteNameMatches {
  /** How many groups matched by name; none asks `searchAsTypedOrSpoken` for the spoken query. */
  readonly length: number;
  readonly namePhrases: ReadonlyArray<CommandPaletteGroup>;
  readonly groups: CommandPaletteGroup[];
  readonly contextOnly: ReadonlySet<string>;
  readonly phraseItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly phraseValues: ReadonlySet<string>;
  readonly messageItems: ReadonlyArray<CommandPaletteActionItem>;
}

const NO_VALUES: ReadonlySet<string> = new Set();

function unfilteredPaletteGroups(groups: CommandPaletteGroup[]): PaletteNameMatches {
  return {
    length: groups.length,
    namePhrases: [],
    groups,
    contextOnly: NO_VALUES,
    phraseItems: [],
    phraseValues: NO_VALUES,
    messageItems: [],
  };
}

function matchPaletteNames(
  input: CommandPaletteFilterInput,
  normalizedQuery: string,
  spoken: boolean,
  resolve: MessageResolver,
): PaletteNameMatches {
  if (input.allOptions && input.isInSubmenu) {
    const { allOptions, ...submenuInput } = input;
    const scoped = matchPaletteNames(submenuInput, normalizedQuery, spoken, resolve);
    if (scoped.length > 0 || input.query.trim().length === 0) return scoped;
    return matchPaletteNames(
      { ...input, activeGroups: allOptions.rootGroups, isInSubmenu: false },
      normalizedQuery,
      spoken,
      resolve,
    );
  }

  const isActionsFilter = input.query.startsWith(">");
  const searchQuery = isActionsFilter ? input.query.slice(1) : input.query;

  if (normalizedQuery.length === 0) {
    return unfilteredPaletteGroups(
      isActionsFilter
        ? input.activeGroups.filter((group) => group.value === "actions")
        : [...input.activeGroups],
    );
  }

  let baseGroups = [...input.activeGroups];
  if (isActionsFilter) {
    baseGroups = baseGroups.filter((group) => group.value === "actions");
  } else if (!input.isInSubmenu) {
    baseGroups = baseGroups.filter((group) => group.value !== "recent-threads");
  }

  const searchableGroups = [...baseGroups];
  const searchesEverything = !input.isInSubmenu && !isActionsFilter;
  // On equal match classes, groups keep this order: threads, what people search
  // for most, right after commands.
  if (searchesEverything) {
    if (input.allOptions && input.allOptions.nestedItems.length > 0) {
      searchableGroups.push({
        value: "nested-search",
        label: resolve(msg("Suggestions")),
        items: input.allOptions.nestedItems,
      });
    }
    if (input.threadSearchItems.length > 0) {
      searchableGroups.push({
        value: "threads-search",
        label: resolve(msg("Threads")),
        items: input.threadSearchItems,
      });
    }
    if (input.projectSearchItems.length > 0) {
      searchableGroups.push({
        value: "projects-search",
        label: resolve(msg("Projects")),
        items: input.projectSearchItems,
      });
    }
    if (input.settingsSearchItems && input.settingsSearchItems.length > 0) {
      searchableGroups.push({
        value: "settings-search",
        label: resolve(msg("Settings")),
        items: input.settingsSearchItems,
      });
    }
  }

  const messageItems = searchesEverything ? (input.threadMessageItems ?? []) : [];
  const currentQuery = searchQuery.trim();
  const phraseItems = messageItems.filter(
    (item) =>
      item.threadContentMatch?.query === currentQuery &&
      (input.heldPhraseValues === undefined || input.heldPhraseValues.has(item.value)) &&
      isMessagePhraseMatch(item.threadContentMatch.quality),
  );
  const phraseValues = new Set(phraseItems.map((item) => item.value));
  const now = input.now ?? Date.now();
  const rankedGroups = searchableGroups.map((group) => {
    if (group.value !== "threads-search") return { group, items: group.items };
    let secondaryCount = 0;
    for (const item of group.items) {
      if (item.secondary) secondaryCount += 1;
    }
    return {
      group,
      items: group.items,
      limit: PALETTE_THREAD_LIMIT + secondaryCount + phraseValues.size,
    };
  });
  // A thread whose message holds the query as typed keeps its message row: its title matching
  // only without the period would take the row's place, snippet and jump to the message.
  const typedMessageValues = spoken ? new Set(messageItems.map((item) => item.value)) : NO_VALUES;
  const ranked = rankSearchGroups(rankedGroups, (item, options) =>
    typedMessageValues.has(item.value)
      ? null
      : rankPaletteItem(item, normalizedQuery, now, options),
  );
  const threadsMatch = ranked.some(({ group }) => group.value === "threads-search");
  const namePhrases: CommandPaletteGroup[] = [];
  const groups: CommandPaletteGroup[] = [];
  const contextOnly = new Set<string>();
  for (const { group, ranked: entries } of ranked) {
    // Secondary items stay below the rest; the sort is stable, so score order holds.
    const limit =
      group.value === "threads-search"
        ? PALETTE_THREAD_LIMIT
        : group.value === "nested-search" || (searchesEverything && threadsMatch)
          ? PALETTE_SECONDARY_LIMIT
          : entries.length;
    // Hints are built only for the rows shown.
    const exactItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];
    const items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];
    for (const { item, match } of entries.toSorted(
      (left, right) => Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false),
    )) {
      if (exactItems.length + items.length >= limit) break;
      const namePhrase =
        !item.secondary && phraseValues.size > 0 && isNamePhraseMatch(match.quality);
      if (!namePhrase && phraseValues.has(item.value)) continue;
      const matchHint = match.ranges.length === 0 ? match.explain?.() : undefined;
      const result = matchHint ? { ...item, matchHint } : item;
      (namePhrase ? exactItems : items).push(result);
      if (match.contextOnly) contextOnly.add(item.value);
    }
    if (exactItems.length > 0) {
      namePhrases.push({ ...group, value: `${group.value}-exact`, items: exactItems });
    }
    if (items.length > 0) groups.push({ ...group, items });
  }

  return {
    length: namePhrases.length + groups.length,
    namePhrases,
    groups,
    contextOnly,
    phraseItems,
    phraseValues,
    messageItems,
  };
}

/** Every option inside a submenu as one row, e.g. "New thread in t3code" or "Change theme: Dracula". */
export function buildNestedSearchItems(
  items: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>,
  query: string,
): CommandPaletteActionItem[] {
  const nameOf = (item: CommandPaletteItem) =>
    typeof item.title === "string" ? item.title : item.searchTitle;
  const topLevelNames = new Set(items.map(nameOf));
  const foldedQuery = foldSearchQuery(query);
  return items.flatMap((parent) => {
    if (parent.kind !== "submenu" || typeof parent.title !== "string") return [];
    const stem = parent.title.replace(/(\.\.\.|…)$/u, "");
    // A query that only names the submenu ("new thread in") wants the submenu row itself.
    if (foldSearchQuery(stem).startsWith(foldedQuery)) return [];
    const prefix = stem === parent.title ? `${stem}: ` : `${stem.trimEnd()} `;
    return parent.groups.flatMap((group) =>
      group.items.flatMap((child) => {
        const name = nameOf(child);
        if (child.kind !== "action" || name === undefined) return [];
        const title = `${prefix}${name}`;
        if (topLevelNames.has(title)) return [];
        const { searchTitle: _searchTitle, ...rest } = child;
        // Only the combined title: child keywords like "theme" would list every theme.
        return [{ ...rest, title, titlePrefix: prefix, searchTerms: [title] }];
      }),
    );
  });
}

export function buildBrowseGroups(
  input: {
    browseEntries: ReadonlyArray<FilesystemBrowseEntry>;
    browseQuery: string;
    canBrowseUp: boolean;
    upIcon: ReactNode;
    directoryIcon: ReactNode;
    browseUp: () => void | Promise<void>;
    browseTo: (name: string) => void | Promise<void>;
  },
  resolve: MessageResolver = mSource,
): CommandPaletteGroup[] {
  const items: CommandPaletteActionItem[] = [];

  if (input.canBrowseUp) {
    items.push({
      kind: "action",
      value: "browse:up",
      searchTerms: [input.browseQuery, ".."],
      title: "..",
      icon: input.upIcon,
      keepOpen: true,
      run: async () => {
        await input.browseUp();
      },
    });
  }

  for (const entry of input.browseEntries) {
    items.push({
      kind: "action",
      value: `browse:${entry.fullPath}`,
      searchTerms: [input.browseQuery, entry.fullPath, entry.name],
      title: entry.name,
      icon: input.directoryIcon,
      keepOpen: true,
      run: async () => {
        await input.browseTo(entry.name);
      },
    });
  }

  return [{ value: "directories", label: resolve(msg("Directories")), items }];
}

export function filterPinnedBrowseEntries(input: {
  browseEntries: ReadonlyArray<FilesystemBrowseEntry>;
  filterQuery: string;
  pinnedDirectoryName: string;
  caseSensitive: boolean;
}): ReturnType<typeof filterFilesystemBrowseEntries> {
  const namesMatch = (left: string, right: string) =>
    input.caseSensitive ? left === right : left.toLowerCase() === right.toLowerCase();
  const visibleFilterQuery = namesMatch(input.filterQuery, input.pinnedDirectoryName)
    ? ""
    : input.filterQuery;
  const { visibleEntries } = filterFilesystemBrowseEntries(input.browseEntries, visibleFilterQuery);
  const normalizedFilterQuery = input.filterQuery.normalize("NFC");
  const normalizedMatches = input.browseEntries.filter((entry) =>
    namesMatch(entry.name.normalize("NFC"), normalizedFilterQuery),
  );
  const exactEntry =
    input.filterQuery.length > 0
      ? (input.browseEntries.find((entry) => namesMatch(entry.name, input.filterQuery)) ??
        (normalizedMatches.length === 1 ? normalizedMatches[0] : null))
      : null;
  return { visibleEntries, exactEntry };
}

export function getCommandPaletteMode(input: {
  currentView: CommandPaletteView | null;
  isBrowsing: boolean;
}): CommandPaletteMode {
  if (input.currentView) {
    return input.isBrowsing ? "submenu-browse" : "submenu";
  }
  return input.isBrowsing ? "root-browse" : "root";
}

export function buildRootGroups(
  input: {
    actionItems: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
    recentThreadItems: ReadonlyArray<CommandPaletteActionItem>;
  },
  resolve: MessageResolver = mSource,
): CommandPaletteGroup[] {
  const groups: CommandPaletteGroup[] = [];
  if (input.actionItems.length > 0) {
    groups.push({ value: "actions", label: resolve(msg("Actions")), items: input.actionItems });
  }
  if (input.recentThreadItems.length > 0) {
    groups.push({
      value: "recent-threads",
      label: resolve(msg("Recent Threads")),
      items: input.recentThreadItems,
    });
  }
  return groups;
}

export function getCommandPaletteInputPlaceholder(
  mode: CommandPaletteMode,
  resolve: MessageResolver = mSource,
): string {
  switch (mode) {
    case "root":
      return resolve(msg("Search commands, projects, and threads..."));
    case "root-browse":
      return resolve(msg("Enter project path (e.g. ~/projects/my-app)"));
    case "submenu":
      return resolve(msg("Search..."));
    case "submenu-browse":
      return resolve(msg("Enter path (e.g. ~/projects/my-app)"));
  }
}

export function getEnvironmentBrowsePlatform(os: string | null | undefined): string {
  if (os === "windows") {
    return "Win32";
  }
  if (os === "darwin") {
    return "MacIntel";
  }
  if (os === "linux") {
    return "Linux";
  }
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

export interface AddProjectEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly isPrimary: boolean;
  readonly pinned?: boolean;
  readonly isConnected: boolean;
  readonly status: string;
}

export type AddProjectCloneFlow =
  | {
      readonly step: "repository";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
    }
  | {
      readonly step: "confirm";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
      readonly repositoryInput: string;
      readonly repository: SourceControlRepositoryInfo | null;
      readonly remoteUrl: string;
    };

export function remoteProjectInputPlaceholder(
  flow: AddProjectCloneFlow | null,
  resolve: MessageResolver = mSource,
): string | null {
  if (!flow) return null;
  if (flow.step === "confirm") return null;
  if (flow.source === "url") {
    return resolve(msg("Enter Git clone URL"));
  }
  return resolve(
    msg`Enter ${{ source: addProjectRemoteSourceLabel(flow.source, resolve) }} repository (${{ hint: addProjectRemoteSourcePathHint(flow.source, resolve) }})`,
  );
}

export function buildPaletteRemoteSourceReadiness(
  discovery: SourceControlDiscoveryResult | null,
  resolve: MessageResolver = mSource,
): AddProjectRemoteSourceReadiness {
  return buildAddProjectRemoteSourceReadiness(discovery, resolve);
}

export function errorMessage(error: unknown, resolve: MessageResolver = mSource): string {
  return (
    (error instanceof Error ? errorDisplayMessage(error, resolve) : null) ??
    resolve(msg("An error occurred."))
  );
}

const OVERLAY_MODE_BY_COMMAND = {
  "commandPalette.toggle": "command",
  "filePicker.toggle": "files",
  "projectSearch.toggle": "content",
} as const satisfies Partial<Record<string, SearchOverlayMode>>;

export function overlayModeForCommand(command: string | null): SearchOverlayMode | null {
  if (command === null) return null;
  return command in OVERLAY_MODE_BY_COMMAND
    ? OVERLAY_MODE_BY_COMMAND[command as keyof typeof OVERLAY_MODE_BY_COMMAND]
    : null;
}

export function resolveCommandPaletteProject<TProject>(
  projects: ReadonlyMap<string, TProject>,
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
) {
  return environmentId && projectId ? projects.get(`${environmentId}:${projectId}`) : undefined;
}

/**
 * Where "No project" goes among the new-thread picker's real projects: at the
 * scratch project's own place when it is pinned or current, else after the
 * pinned projects and the first unpinned one.
 */
export function newThreadNoProjectIndex(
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
  const pinnedCount = projects.filter((entry) => entry.pinned).length;
  return Math.min(pinnedCount + 1, projects.length);
}
