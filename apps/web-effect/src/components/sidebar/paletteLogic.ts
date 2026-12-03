import {
  foldSearchQuery,
  rankSearchGroups,
  scoreSearchTerms,
  scoreThreadSearch,
  type SearchMatchHint,
} from "@t3tools/shared/paletteSearch";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { THEME_PALETTE_OPTIONS, type ThemeMode, type ThemePaletteId } from "../../lib/theme.ts";
import { type KeybindingCommand, shortcutLabelForCommand } from "../../lib/keybindings.ts";
import { projectGroupMembers } from "../../lib/projectGroups.ts";
import { isThreadActiveStatus, sameProjectRef, sameThreadRef } from "../../model.ts";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { formatRelativeTimeLabel } from "../../lib/time.ts";
import {
  addProjectRemoteSourceLabel,
  addProjectRemoteSourcePathHint,
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryName,
  getCloneDirectoryPath,
  normalizePastedCloneUrl,
} from "@t3tools/client-runtime/operations/projects";
import { type ResolvedKeybindingsConfig, SourceControlProviderKind } from "@t3tools/contracts";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { SettingsSectionId } from "../../routes.ts";
import {
  availableSettingsSearchItems,
  NO_ENVIRONMENT_AVAILABILITY,
  SETTINGS_SECTION_LABELS,
} from "../settings/CoreSettingsSearch.ts";
import { REGISTERED_SETTINGS_SECTION_LABELS } from "../settings/sections.ts";
import {
  canSnoozeNow,
  inferProjectTitleFromPath,
  isSnoozedNow,
  sortProjects,
  type SidebarProject,
  type SidebarThread,
  threadActivityTimestamp,
  threadSearchSubjectOf,
  currentPullRequestUrl,
} from "./sidebarLogic.ts";
import {
  buildThreadMenuItems,
  currentSnoozePresets,
  type SidebarMenuIcon,
  type SidebarMenuItem,
} from "./sidebarMenus.ts";
import { SidebarOperation, type ThreadMessageMatch } from "./sidebarSchema.ts";

export const RECENT_THREAD_LIMIT = 12;
const THREAD_LIMIT = 20;
const SECONDARY_LIMIT = 3;

export type PaletteNavigateTarget = "new" | "pull-requests" | "issues" | "workflows" | "usage";

/** What choosing a row does; the palette maps each to an event or a Command. */
export type PaletteAction =
  | { readonly _tag: "SelectThread"; readonly thread: ScopedThreadRef }
  | { readonly _tag: "CreateThread"; readonly project: ScopedProjectRef }
  | {
      readonly _tag: "CreateThreadOnBranch";
      readonly project: ScopedProjectRef;
      readonly branch: string;
    }
  | { readonly _tag: "Navigate"; readonly target: PaletteNavigateTarget }
  | { readonly _tag: "OpenSettings" }
  | {
      readonly _tag: "OpenSettingsSection";
      readonly section: string;
      /** The setting's anchor on that page. */
      readonly targetId?: string | undefined;
    }
  | {
      readonly _tag: "RestartAgentSession";
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
    }
  | { readonly _tag: "SelectTheme"; readonly theme: "system" | "dark" | "light" }
  | { readonly _tag: "SelectPalette"; readonly palette: ThemePaletteId }
  | {
      readonly _tag: "SelectInstalledTheme";
      readonly themeId: string;
      /** A theme with one appearance fills just that half, as apps/web's setThemeHalf. */
      readonly half: "light" | "dark" | null;
    }
  | { readonly _tag: "FindInThread" }
  | { readonly _tag: "StartTriage" }
  | { readonly _tag: "StartWithoutProject" }
  | { readonly _tag: "ShowLinkedItems"; readonly thread: ScopedThreadRef }
  | { readonly _tag: "LinkPullRequest"; readonly thread: ScopedThreadRef }
  | { readonly _tag: "ThreadAction"; readonly thread: ScopedThreadRef; readonly action: string }
  | { readonly _tag: "Operation"; readonly operation: SidebarOperation }
  | { readonly _tag: "Submenu"; readonly submenu: string }
  | {
      readonly _tag: "EnterInput";
      readonly mode: PaletteInputMode;
      /** The machine the project goes on; absent is the primary. */
      readonly environmentId?: EnvironmentId | undefined;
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
}

export interface PaletteItem {
  /** The row's DOM id and React-style key; thread rows embed the thread's `threadKey`. */
  readonly id: string;
  readonly label: string;
  /** A part of `label` the row sets in semibold, such as the project in "New thread in X". */
  readonly strong?: string | undefined;
  readonly description?: string | undefined;
  /** Muted text after the title, such as "Current" on the theme in use. */
  readonly trailing?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly keywords: ReadonlyArray<string>;
  readonly action: PaletteAction;
  readonly disabled?: boolean;
  readonly thread?: SidebarThread;
  readonly projectTitle?: string;
  /** The context-menu icon of a current-thread action row. */
  readonly menuIcon?: SidebarMenuIcon;
  /** Why a thread row matched when its title does not show it, e.g. its pull request. */
  readonly hint?: SearchMatchHint | undefined;
  /** The message a thread row is listed for, shown as "You:" or "Agent:" and the excerpt. */
  readonly match?:
    | {
        readonly source: "user" | "assistant" | undefined;
        readonly snippet: string;
        readonly query: string;
      }
    | undefined;
}

export interface PaletteGroup {
  readonly id: string;
  readonly label: string;
  readonly items: ReadonlyArray<PaletteItem>;
}

export interface PaletteInput {
  readonly activeThread: ScopedThreadRef | null;
  readonly primaryEnvironmentId?: EnvironmentId | null | undefined;
  readonly projects: ReadonlyArray<SidebarProject>;
  readonly threads: ReadonlyArray<SidebarThread>;
  readonly archivedThreads: ReadonlyArray<SidebarThread>;
  readonly theme: "dark" | "light";
  readonly query: string;
  readonly submenu: string | null;
  readonly messageMatches: ReadonlyArray<ThreadMessageMatch>;
  /** Older settled threads the shell left out that the server matched for the query. */
  readonly olderThreads?: ReadonlyArray<SidebarThread> | undefined;
  /** Connected environments; with two or more, adding a project asks which one first. */
  readonly environments?: ReadonlyArray<PaletteEnvironment> | undefined;
  readonly now: string;
  /** The machine on screen can run in-app triage. */
  readonly triageAvailable?: boolean | undefined;
  /** The open thread's machine has loaded its config, so it can link pull requests. */
  readonly linkPullRequestAvailable?: boolean | undefined;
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
}

/** The input plus the resolvers every label goes through, so search matches the shown text. */
interface PaletteContext extends PaletteInput {
  readonly m: M;
  readonly shortcut: (command: string) => string | undefined;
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

const settingsItems = perResolver((m): ReadonlyArray<PaletteItem> => [
  ...settingsSectionItems(m),
  ...settingSearchItems(m),
]);

function settingsSectionItems(m: M): ReadonlyArray<PaletteItem> {
  return SettingsSectionId.literals.map((section) => {
    // Registered sections' labels are their area's; resolving plain English returns it as-is.
    const label = m(
      SETTINGS_LABELS[section] ?? REGISTERED_SETTINGS_SECTION_LABELS[section] ?? section,
    );
    return {
      id: `settings:${section}`,
      label,
      description: m(msg`Settings · ${{ section: label }}`),
      keywords: ["settings", section],
      action: { _tag: "OpenSettingsSection", section },
    };
  });
}

/** The server-specific settings flags are unknown here; rows that need them stay out. */
const PALETTE_SETTINGS_AVAILABILITY = { ...NO_ENVIRONMENT_AVAILABILITY, hasEnvironment: true };

/** apps/web's useCommandPaletteSettingsItems: every setting as a row, listed only while searching. */
function settingSearchItems(m: M): ReadonlyArray<PaletteItem> {
  return availableSettingsSearchItems(PALETTE_SETTINGS_AVAILABILITY).map((item) => {
    const sectionLabel = SETTINGS_SECTION_LABELS[item.to] ?? item.to;
    const section = m(sectionLabel);
    return {
      id: `setting:${item.id}`,
      label: m(item.title),
      description: m(msg`Settings · ${{ section }}`),
      // The English and the displayed language both match, as in the settings search.
      keywords: [item.title, sectionLabel, ...(item.searchTerms ?? [])].flatMap((term) => [
        m(term),
        mFallback(term),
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

function activeProject(input: PaletteContext): SidebarProject | undefined {
  const thread = findThread(input, input.activeThread);
  return (
    findProject(input, thread?.groupProject) ??
    sortProjects(input.projects).find((project) => project.archived !== true)
  );
}

function projectThreadItems(input: PaletteContext, idPrefix: string): ReadonlyArray<PaletteItem> {
  return sortProjects(input.projects)
    .filter((project) => project.archived !== true)
    .map((project) => ({
      id: `${idPrefix}:${projectKey(project.ref)}`,
      label: project.title,
      description: project.workspaceRoot,
      keywords: [`New thread in ${project.title}`, project.repoName ?? ""],
      action: { _tag: "CreateThread", project: project.ref },
    }));
}

/** apps/web's "New thread in..." rows: the current project first, each with its machine. */
function newThreadInItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const { m } = input;
  const current = activeProject(input)?.ref;
  const isCurrentProject = (ref: ScopedProjectRef) =>
    current !== undefined && sameProjectRef(ref, current);
  const rows = projectThreadItems(input, "new-in").map((row) => {
    const project =
      row.action._tag === "CreateThread" ? findProject(input, row.action.project) : null;
    const machine =
      project?.environmentId === undefined
        ? m(msg({ context: "machine location" })`Local`)
        : (project.environmentLabel ?? m(msg({ context: "machine location" })`Remote`));
    const location = `${machine} · ${row.description ?? ""}`;
    return project && isCurrentProject(project.ref)
      ? {
          ...row,
          description: `${m(msg({ context: "this project is the current one" })`Current`)} · ${location}`,
        }
      : { ...row, description: location };
  });
  const isCurrent = (row: PaletteItem) =>
    row.action._tag === "CreateThread" && isCurrentProject(row.action.project);
  return [...rows.filter(isCurrent), ...rows.filter((row) => !isCurrent(row))];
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
  return {
    id: `thread-action:${item.id}`,
    label: item.label,
    ...(item.icon ? { menuIcon: item.icon } : {}),
    ...(item.detail ? { description: item.detail } : {}),
    ...(item.id === "settle" || item.id === "unsettle"
      ? { shortcut: input.shortcut("thread.settle") }
      : item.id === "pin" || item.id === "unpin"
        ? { shortcut: input.shortcut("thread.pin") }
        : {}),
    keywords: ["current thread"],
    disabled,
    action: item.children
      ? { _tag: "Submenu", submenu: `thread:${item.id}` }
      : { _tag: "ThreadAction", thread, action: item.id },
  };
}

function currentThreadMenu(input: PaletteContext): ReadonlyArray<SidebarMenuItem> {
  const thread = findThread(input, input.activeThread);
  if (!thread) return [];
  return buildThreadMenuItems(
    {
      branch: thread.branch,
      projectFilter: null,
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
    },
    input.m,
  ).filter((item) => item.id !== "rename" && item.id !== "project-settings");
}

function currentThreadItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const thread = input.activeThread;
  if (thread === null) return [];
  return currentThreadMenu(input).map((item) => menuItemToPalette(input, thread, item, false));
}

/** apps/web's copy-reference row: the thread's PR link when it has one, else the thread. */
function copyReferenceItem(thread: SidebarThread, input: PaletteContext): PaletteItem {
  const { m } = input;
  const url = currentPullRequestUrl(thread);
  return url
    ? {
        id: "action:copy-thread-reference",
        label: m(msg("Copy PR link")),
        description: url,
        shortcut: input.shortcut("thread.copyReference"),
        keywords: ["copy", "pull request", "link", "reference"],
        action: { _tag: "Operation", operation: SidebarOperation.CopyText({ text: url }) },
      }
    : {
        id: "action:copy-thread-reference",
        label: m(msg("Copy thread")),
        description: thread.title,
        shortcut: input.shortcut("thread.copyReference"),
        keywords: ["copy", "thread", "thread id", "reference"],
        action: {
          _tag: "Operation",
          operation: SidebarOperation.CopyThreadChip({ thread: thread.ref, title: thread.title }),
        },
      };
}

/** apps/web's rows about the open thread that come before its context-menu actions. */
function currentThreadLeadItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const thread = findThread(input, input.activeThread);
  if (!thread) return [];
  const project = findProject(input, thread.groupProject);
  // Restarting reaches the primary's server; another machine's threads leave it out.
  const primary = thread.environmentId === input.primaryEnvironmentId;
  return [
    copyReferenceItem(thread, input),
    input.linkPullRequestAvailable === true && {
      id: "action:link-pull-request",
      label: input.m(msg("Link pull request to thread")),
      keywords: ["link", "pull request", "pr", "attach", "stack"],
      action: { _tag: "LinkPullRequest", thread: thread.ref },
    },
    input.linkPullRequestAvailable === true && {
      id: "action:open-thread-pull-requests",
      label: input.m(msg("Show linked items")),
      keywords: ["pull requests", "issues", "linked", "stack", "prs"],
      disabled: (thread.pullRequests?.length ?? 0) === 0 && (thread.issues?.length ?? 0) === 0,
      action: { _tag: "ShowLinkedItems", thread: thread.ref },
    },
    primary && {
      id: "action:restart-agent-session",
      label: input.m(msg("Restart agent session")),
      keywords: ["restart", "reset", "reload", "agent", "session", "skills", "plugins", "mcp"],
      action: {
        _tag: "RestartAgentSession",
        threadId: thread.id,
        instanceId: thread.provider,
        cwd: thread.worktreePath ?? project?.workspaceRoot ?? "",
      },
    },
  ].filter((item): item is PaletteItem => item !== false);
}

function actionItems(input: PaletteContext): ReadonlyArray<PaletteItem> {
  const { m } = input;
  const project = activeProject(input);
  return [
    ...(project
      ? [
          {
            id: "action:new-thread",
            label: m(msg`New thread in ${{ project: project.title }}`),
            strong: project.title,
            shortcut: input.shortcut("chat.newLocal"),
            keywords: ["new thread", "chat", "create", "draft"],
            action: { _tag: "CreateThread", project: project.ref } as const,
          },
        ]
      : []),
    {
      id: "action:new-thread-in",
      label: m(msg("New thread in...")),
      keywords: ["new thread", "project", "pick", "choose", "select"],
      action: { _tag: "Submenu", submenu: "new-thread-in" },
    },
    {
      id: "action:new-thread-without-project",
      label: m(msg("New thread without a project")),
      shortcut: input.shortcut("chat.newWithoutProject"),
      keywords: ["new thread", "no project", "without project", "none", "chat"],
      action: { _tag: "StartWithoutProject" } as const,
    },
    ...(input.triageAvailable === true
      ? [
          {
            id: "action:triage",
            label: m(msg("Triage an issue")),
            description: m(msg("An agent investigates a T3 Code problem and helps file an issue")),
            keywords: ["triage", "bug", "issue", "report", "broken", "debug", "help", "support"],
            action: { _tag: "StartTriage" } as const,
          },
        ]
      : []),
    ...(input.activeThread !== null
      ? [
          {
            id: "action:find-current-thread",
            label: m(msg("Find in current thread")),
            shortcut: input.shortcut("chat.find"),
            keywords: ["find", "search", "messages", "plans"],
            action: { _tag: "FindInThread" } as const,
          },
        ]
      : []),
    {
      id: "action:open-file-picker",
      label: m(msg("Go to file")),
      shortcut: input.shortcut("filePicker.toggle"),
      keywords: ["open", "file", "picker"],
      action: { _tag: "Submenu", submenu: "files" },
    },
    {
      id: "action:search-project-contents",
      label: m(msg("Search project contents")),
      shortcut: input.shortcut("projectSearch.toggle"),
      keywords: ["grep", "find", "text"],
      action: { _tag: "Submenu", submenu: "contents" },
    },
    {
      id: "action:new-project",
      label: m(msg("New project")),
      keywords: ["new project", "create project", "empty", "repository", "repo", "git init"],
      action:
        (input.environments?.length ?? 0) > 1
          ? ({ _tag: "Submenu", submenu: "new-project" } as const)
          : ({ _tag: "EnterInput", mode: "new-project" } as const),
    },
    {
      id: "action:add-project",
      label: m(msg("Add project")),
      keywords: ["folder", "open", "clone", "repository"],
      action: { _tag: "Submenu", submenu: "add-project" },
    },
    {
      id: "action:theme",
      label: m(msg("Change theme")),
      shortcut: input.shortcut("theme.select"),
      keywords: ["change theme", "appearance", "colors", "palette"],
      action: { _tag: "Submenu", submenu: "theme" },
    },
    {
      id: "action:appearance",
      label: m(msg("Change appearance")),
      shortcut: input.shortcut("appearance.cycle"),
      keywords: ["change appearance", "light", "dark", "system", "mode", "toggle"],
      action: { _tag: "Submenu", submenu: "appearance" },
    },
    {
      id: "action:theme-editor",
      label: m(msg("Toggle theme editor")),
      shortcut: input.shortcut("themeEditor.toggle"),
      keywords: ["theme", "appearance", "colors", "palette", "customize"],
      action: { _tag: "OpenSettingsSection", section: "appearance", targetId: "theme-editor" },
    },
    {
      id: "action:pull-requests",
      label: m(msg("Open pull requests")),
      keywords: ["pr", "review"],
      action: { _tag: "Navigate", target: "pull-requests" },
    },
    {
      id: "action:issues",
      label: m(msg("Open issues")),
      keywords: ["bug", "tracker"],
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
      action: { _tag: "OpenSettingsSection", section: "integrations" },
    },
    {
      id: "action:workflows",
      label: m(msg("Open workflows")),
      keywords: ["runs", "automation"],
      action: { _tag: "Navigate", target: "workflows" },
    },
    {
      id: "action:usage",
      label: m(msg("Open usage")),
      shortcut: input.shortcut("usage.open"),
      keywords: ["spend", "tokens", "cost"],
      action: { _tag: "Navigate", target: "usage" },
    },
    {
      id: "action:settings",
      label: m(msg("Open settings")),
      keywords: ["settings", "preferences"],
      action: { _tag: "OpenSettings" },
    },
    ...(project
      ? [
          {
            id: "action:project-pin",
            label: project.pinned === true ? m(msg("Unpin project")) : m(msg("Pin project")),
            description: project.title,
            keywords: [project.title],
            action: {
              _tag: "Operation",
              operation: SidebarOperation.PinProject({
                project: project.ref,
                members: projectGroupMembers(project),
                pinned: project.pinned !== true,
              }),
            } as const,
          },
          {
            id: "action:project-settings",
            label: m(msg("Project settings")),
            description: project.title,
            keywords: [project.title],
            action: { _tag: "OpenSettingsSection", section: "projects" } as const,
          },
        ]
      : []),
  ];
}

function threadItem(input: PaletteContext, thread: SidebarThread, group: string): PaletteItem {
  const project = findProject(input, thread.groupProject);
  const age = threadActivityTimestamp(thread);
  const ageLabel = age === null ? "" : formatRelativeTimeLabel(age, Date.parse(input.now), input.m);
  const status =
    group === "archived"
      ? input.m(msg({ context: "thread state" })`Archived`)
      : thread.settled === true
        ? input.m(msg({ context: "thread status" })`Settled`)
        : null;
  // apps/web's ThreadCommandSubtitle: project · machine · branch, then the PR and the age.
  const meta = [project?.title, thread.environmentLabel, thread.branch].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  const trailing = [
    status,
    thread.pullRequest ? `#${thread.pullRequest.number}` : null,
    ageLabel.length > 0 ? ageLabel : null,
  ].filter((part): part is string => part !== null);
  return {
    id: `${group}:${threadKey(thread.ref)}`,
    label: thread.title,
    description: meta.join(" · "),
    ...(trailing.length > 0 ? { trailing: trailing.join(" · ") } : {}),
    keywords: [],
    thread,
    ...(project ? { projectTitle: project.title } : {}),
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

/** apps/web's add-project sources for one machine: a new project, a folder, or a clone. */
function addProjectSourceGroups(
  input: PaletteContext,
  environmentId: EnvironmentId | undefined,
): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  const on = environmentId === undefined ? {} : { environmentId };
  return [
    {
      id: "sources",
      label: m(msg("Add project")),
      items: [
        {
          id: "add:new",
          label: m(msg("New project")),
          description: m(msg("Start a new Git repository from a name")),
          keywords: ["create", "repository"],
          action: { _tag: "EnterInput", mode: "new-project", ...on },
        },
        {
          id: "add:local",
          label: m(msg("Local folder")),
          description: m(msg("Browse a folder on disk")),
          keywords: ["path", "directory"],
          action: { _tag: "EnterInput", mode: "add-project-path", ...on },
        },
        {
          id: "add:url",
          label: addProjectRemoteSourceLabel("url", m),
          description: m(msg("Clone from a remote URL")),
          keywords: ["clone", "git", "url", "remote"],
          action: { _tag: "EnterInput", mode: "clone-url", ...on },
        },
        {
          id: "add:github",
          label: addProjectRemoteSourceLabel(GITHUB, m),
          description: m(
            msg`Clone ${{ source: addProjectRemoteSourceLabel(GITHUB, m) }} ${{ hint: addProjectRemoteSourcePathHint(GITHUB, m) }}`,
          ),
          keywords: ["clone", "github", "repository"],
          action: { _tag: "EnterInput", mode: "clone-repository", ...on },
        },
      ],
    },
  ];
}

const isSearchSubmenu = (submenu: string) => submenu === "files" || submenu === "contents";

function submenuGroups(input: PaletteContext, submenu: string): ReadonlyArray<PaletteGroup> {
  const { m } = input;
  switch (submenu) {
    case "new-thread-in":
      return [{ id: "projects", label: m(msg("Projects")), items: newThreadInItems(input) }];
    case "add-project":
    case "new-project": {
      const environments = input.environments ?? [];
      if (environments.length <= 1) {
        return submenu === "add-project" ? addProjectSourceGroups(input, undefined) : [];
      }
      // apps/web asks for the machine first, then the source.
      return [
        {
          id: "environments",
          label: m(msg("Environment")),
          items: environments.map((environment) => ({
            id: `${submenu}:${environment.id}`,
            label: environment.label,
            keywords: [],
            action:
              submenu === "add-project"
                ? ({ _tag: "Submenu", submenu: `add-project:${environment.id}` } as const)
                : ({
                    _tag: "EnterInput",
                    mode: "new-project",
                    environmentId: environment.id,
                  } as const),
          })),
        },
      ];
    }
    case "theme":
      return [{ id: "themes", label: m(msg("Change theme")), items: themeItems(input) }];
    case "appearance":
      return [
        { id: "appearance", label: m(msg("Change appearance")), items: appearanceItems(input) },
      ];
    default: {
      if (submenu.startsWith("add-project:")) {
        const id = submenu.slice("add-project:".length);
        const environment = input.environments?.find((candidate) => candidate.id === id);
        return environment ? addProjectSourceGroups(input, environment.id) : [];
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

export function submenuTitle(submenu: string | null, resolve: M = mFallback): string | null {
  switch (submenu) {
    case null:
      return null;
    case "new-thread-in":
      return resolve(msg("New thread in..."));
    case "add-project":
      return resolve(msg("Add project"));
    case "new-project":
      return resolve(msg("New project"));
    case "theme":
      return resolve(msg("Change theme"));
    case "appearance":
      return resolve(msg("Change appearance"));
    case "files":
      return resolve(msg("Go to file"));
    case "contents":
      return resolve(msg("Search project contents"));
    default:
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
      threadSearchSubjectOf(item.thread, item.projectTitle ?? null),
      now,
      options,
    );
  }
  return scoreSearchTerms(
    query,
    [item.label, ...(item.description ? [item.description] : []), ...item.keywords],
    options,
  );
}

function withThreadActions(
  actions: ReadonlyArray<PaletteItem>,
  threadActions: ReadonlyArray<PaletteItem>,
): ReadonlyArray<PaletteItem> {
  const find = actions.findIndex((item) => item.id === "action:find-current-thread");
  const at =
    (find === -1 ? actions.findIndex((item) => item.id === "action:new-thread-in") : find) + 1;
  return [...actions.slice(0, at), ...threadActions, ...actions.slice(at)];
}

/** The palette's groups for the current query: ranked fuzzy matches, or the browse lists. */
export function buildPaletteGroups(
  palette: PaletteInput,
  resolve: M = mFallback,
): ReadonlyArray<PaletteGroup> {
  const input: PaletteContext = {
    ...palette,
    m: resolve,
    shortcut: (command) =>
      shortcutLabelForCommand(command as KeybindingCommand, {
        keybindings: palette.keybindings,
      }) ?? undefined,
  };
  const { m } = input;
  const actionsOnly = input.query.startsWith(">");
  const query = foldSearchQuery((actionsOnly ? input.query.slice(1) : input.query).trim());
  const root: ReadonlyArray<PaletteGroup> =
    input.submenu !== null
      ? submenuGroups(input, input.submenu)
      : [
          // apps/web lists the open thread's actions inside Actions, after the new-thread rows.
          {
            id: "actions",
            label: m(msg("Actions")),
            items: withThreadActions(actionItems(input), [
              ...currentThreadLeadItems(input),
              ...currentThreadItems(input),
            ]),
          },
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
  if (query.length === 0) return root.filter((group) => group.items.length > 0);

  const searchable: PaletteGroup[] = root.filter((group) => group.id !== "recent-threads");
  if (input.submenu === null && !actionsOnly) {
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
          ...input.threads.map((thread) => threadItem(input, thread, "thread")),
          ...(input.olderThreads ?? [])
            .filter(
              (thread) => !input.threads.some((shell) => sameThreadRef(shell.ref, thread.ref)),
            )
            .map((thread) => threadItem(input, thread, "thread")),
          ...input.archivedThreads.map((thread) => threadItem(input, thread, "archived")),
        ],
      },
      { id: "projects", label: m(msg("Projects")), items: projectThreadItems(input, "project") },
      {
        id: "settings",
        label: m(msg("Settings")),
        items: settingsItems(m),
      },
    );
  }
  const nowMs = Date.parse(input.now);
  const ranked = rankSearchGroups(
    searchable.map((group) => ({ group, items: group.items })),
    (item, options) => scoreItem(item, query, nowMs, options),
  );
  const threadsMatch = ranked.some(({ group }) => group.id === "threads");
  const groups = ranked.map(({ group, ranked: items }) => ({
    id: group.id,
    label: group.label,
    items: items
      .slice(
        0,
        group.id === "threads"
          ? THREAD_LIMIT
          : group.id === "suggestions" || (threadsMatch && group.id !== "actions")
            ? SECONDARY_LIMIT
            : items.length,
      )
      .map(({ item, match }) => {
        const explain = "explain" in match ? match.explain : undefined;
        const hint = item.thread && typeof explain === "function" ? explain() : undefined;
        return hint ? { ...item, hint } : item;
      }),
  }));
  if (input.submenu !== null || actionsOnly) return groups;
  const listed = new Set(
    groups.flatMap((group) => group.items.flatMap((item) => (item.thread ? [item.thread] : []))),
  );
  const messageItems = input.messageMatches.flatMap((match) => {
    const thread = findThread(input, match.thread);
    if (!thread || listed.has(thread)) return [];
    listed.add(thread);
    return [
      {
        ...threadItem(input, thread, "message"),
        match: { source: match.source, snippet: match.snippet, query },
      },
    ];
  });
  return messageItems.length === 0
    ? groups
    : [...groups, { id: "messages", label: m(msg("In messages")), items: messageItems }];
}

export function flattenPalette(groups: ReadonlyArray<PaletteGroup>): ReadonlyArray<PaletteItem> {
  return groups.flatMap((group) => group.items);
}

export function inputModePlaceholder(mode: PaletteInputMode, resolve: M = mFallback): string {
  switch (mode) {
    case "add-project-path":
      return resolve(msg("Enter project path (e.g. ~/projects/my-app)"));
    case "new-project":
      return resolve(msg("Project name"));
    case "clone-url":
      return addProjectRemoteSourcePathHint("url", resolve);
    case "clone-repository":
      return addProjectRemoteSourcePathHint(GITHUB, resolve);
    case "clone-destination":
      return resolve(msg("Enter project path (e.g. ~/projects/my-app)"));
    case "workspace-folder":
      return resolve(msg("Choose a workspace folder"));
  }
}

const GITHUB = SourceControlProviderKind.make("github");

/** What a clone step remembers between the repository and its destination. */
export interface PaletteCloneSource {
  readonly remoteUrl?: string | undefined;
  readonly repository?: string | undefined;
}

/**
 * The clone a repository field names, and the folder it goes in below `~/`, as apps/web's
 * getDefaultCloneDestination. Null for an empty field.
 */
export function cloneStep(
  mode: "clone-url" | "clone-repository",
  value: string,
): { readonly source: PaletteCloneSource; readonly destination: string } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const base = getAddProjectInitialQuery(null);
  if (mode === "clone-repository") {
    return {
      source: { repository: trimmed },
      destination: getCloneDestinationPath(base, getCloneDirectoryName(trimmed)),
    };
  }
  const remoteUrl = normalizePastedCloneUrl(trimmed);
  return {
    source: { remoteUrl },
    destination: getCloneDestinationPath(base, getCloneDirectoryPath(remoteUrl, false)),
  };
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
            ...(clone.remoteUrl ? { remoteUrl: clone.remoteUrl } : {}),
            ...(clone.repository ? { provider: "github", repository: clone.repository } : {}),
            ...on,
          });
  }
}
