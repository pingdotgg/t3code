import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { threadCanChangeProject } from "@t3tools/client-runtime/state/peerLinks";
import { homeProjectGroupOrder } from "@t3tools/client-runtime/state/home-project-scopes";
import {
  sameProjectGroupOrder,
  sortProjectsByGroupOrder,
} from "@t3tools/client-runtime/state/project-grouping";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  claimThreadOpen,
  filterSearchableThreads,
  nextShownOrder,
  threadSearchMatchThread,
  threadSearchRemainder,
  threadSearchSubject,
  type EnvironmentThreadSearchMatch,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  THREAD_SEARCH_EXPANDED_LIMIT,
} from "@t3tools/contracts";
import {
  foldSearchQuery,
  PALETTE_MESSAGE_LIMIT,
  PALETTE_THREAD_LIMIT,
  pickedQuery,
  projectSearchPathTerm,
  rankMessageMatches,
  threadRecentUse,
} from "@t3tools/shared/paletteSearch";
import { searchMatchHintLabel } from "@t3tools/shared/paletteSearchCopy";
import { POP_DIRECTIONAL_ISOLATE, textDirectionIsolate } from "@t3tools/shared/textDirection";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ListDataSource,
  List,
  type ListRenderers,
  renderRoot,
  Text,
  TextInput,
  type TextInputRef,
  View,
  ViewController,
} from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  canToggleActiveInspector,
  canToggleActiveSidebar,
  openAppLink,
  openNewChatWithDraft,
  openTabDetail,
} from "../../navigation/rootNavigation.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { beginNewChat, newChatDraftAtom, selectNewChatProject } from "../../state/newChat.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { useThreadSearch } from "../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadShells,
  steadyNavigationThreadShellsAtom,
  threadEnvironment,
} from "../../state/threads.ts";
import { launchingChatsAtom, withLaunchingThreads } from "../../state/threadOutbox.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { useCanMoveThreadWorkspace } from "../thread/useThreadWorkspace.ts";
import { pickTriageEnvironment } from "../triage/triageTarget.ts";
import { startTriage } from "../triage/useStartTriage.ts";
import {
  type CommandPaletteItem,
  type CommandPaletteResult,
  filterCommandPaletteItems,
  nextPaletteIndex,
} from "./commandPaletteItems.ts";
import { type HardwareKeyboardCommand, threadJumpIndex } from "./hardwareKeyboardCommands.ts";

export const PALETTE_HARDWARE_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [
  "commandPalette",
  "paletteDismiss",
  "paletteNext",
  "palettePrevious",
  "paletteSubmit",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
];

export const commandPaletteOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:command-palette-open"),
);

const queryAtom = Atom.make("").pipe(Atom.keepAlive);
const openedAtAtom = Atom.make(0).pipe(Atom.keepAlive);
const selectionAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);

const SHOW_MORE_KEY = "showMoreResults";

// A row says who wrote its snippet only when picking it opens another thread than the one listed.
const matchDetail = (match: EnvironmentThreadSearchMatch, m: MessageResolver) =>
  match.subagentThreadId === undefined
    ? match.snippet
    : `${m(msg({ context: "label before a search snippet a subagent wrote" })`Subagent:`)} ${match.snippet}`;

const ACTION_ICONS: Readonly<Record<string, string>> = {
  [SHOW_MORE_KEY]: "chevron.down",
  newTask: "square.and.pencil",
  newThread: "square.and.pencil",
  addProject: "folder.badge.plus",
  settings: "gearshape",
  appearance: "paintbrush",
  toggleBoringSidebar: "folder",
  threadRows: "text.alignleft",
  environments: "desktopcomputer",
  scheduledTasks: "clock",
  usage: "chart.bar.xaxis",
  archive: "archivebox",
  triage: "stethoscope",
  agents: "person.2",
  files: "doc.text",
  terminal: "terminal",
  review: "doc.plaintext",
  copyThreadReference: "link",
  shareWithGuest: "person.badge.plus",
  moveWorkspace: "folder",
  toggleSidebar: "sidebar.left",
  toggleInspector: "sidebar.right",
};

const ROW_MIN_HEIGHT = 50;

function itemIcon(item: CommandPaletteItem & { readonly archived?: boolean }): string {
  if (item.archived) return "archivebox";
  if (item.kind === "thread") return "text.bubble";
  return ACTION_ICONS[item.key] ?? "ellipsis";
}

function scopedKey(environmentId: EnvironmentId, id: string): string {
  return `${environmentId}:${id}`;
}

type PaletteListRow = {
  section: { readonly title: string };
  item: {
    readonly item: CommandPaletteResult;
    readonly index: number;
    readonly selected: boolean;
    readonly detail: string | null;
  };
  /** `footer` is the note under results that more may still arrive. */
  status: { readonly text: string; readonly footer: boolean };
};

type PaletteHandlers = {
  readonly select: (item: CommandPaletteResult) => void;
};

const PaletteHandlersContext = createContext<React.RefObject<PaletteHandlers> | null>(null);

function PaletteRowView(props: PaletteListRow["item"]) {
  const theme = useTheme();
  const handlers = useContext(PaletteHandlersContext);
  const { item, index, selected, detail } = props;
  const fg = theme.foreground;
  const muted = theme.muted;

  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8 }}>
      <Pressable
        onPress={() => handlers?.current.select(item)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: ROW_MIN_HEIGHT,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 4,
          paddingBottom: 4,
        }}
        style={{
          // apps/mobile's thread-selected reads as grey on its glass card, but is the sheet's own
          // color here.
          background: selected ? theme.splitSelection : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        <View layout={{ flex: 1 }}>
          <View layout={{ flexDirection: "row", alignItems: "center" }}>
            <View layout={{ width: 40, paddingRight: 12, alignItems: "center" }}>
              {item.project ? (
                <ProjectFavicon
                  environmentId={item.project.environmentId}
                  faviconPath={item.project.faviconPath}
                  projectIcon={item.project.projectIcon}
                  projectTitle={item.project.title}
                  size={20}
                  workspaceRoot={item.project.workspaceRoot}
                />
              ) : (
                <Icon name={itemIcon(item)} size={20} color={theme.icon} />
              )}
            </View>
            <Text
              fontSize={16}
              color={fg}
              numberOfLines={1}
              iosRenderer="label"
              ellipsizeMode="tail"
              layout={{ flex: 1 }}
            >
              {item.title}
            </Text>
          </View>
          {detail ? (
            <View layout={{ paddingLeft: 40 }}>
              <Text
                fontSize={14}
                color={muted}
                numberOfLines={1}
                iosRenderer="label"
                ellipsizeMode="tail"
              >
                {detail}
              </Text>
            </View>
          ) : null}
        </View>
        {index < 9 ? (
          <Text fontSize={14} color={muted} textAlign="end" layout={{ minWidth: 32 }}>
            {`⌘${index + 1}`}
          </Text>
        ) : null}
      </Pressable>
    </View>
  );
}

const renderers: ListRenderers<PaletteListRow> = {
  section: ({ item }) => <PaletteSectionHeader title={item.data.title} />,
  item: ({ item }) => <PaletteRowView {...item.data} />,
  status: ({ item }) => <PaletteStatusRow {...item.data} />,
};

function PaletteSectionHeader(props: { readonly title: string }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 8, minHeight: 26 }}>
      <Text fontSize={13} color={theme.muted}>
        {props.title}
      </Text>
    </View>
  );
}

function PaletteStatusRow(props: PaletteListRow["status"]) {
  const theme = useTheme();
  return props.footer ? (
    <View layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 8 }}>
      <Text fontSize={13} color={theme.muted}>
        {props.text}
      </Text>
    </View>
  ) : (
    <View layout={{ padding: 20, alignItems: "center" }}>
      <Text fontSize={16} color={theme.muted}>
        {props.text}
      </Text>
    </View>
  );
}

let paletteKeyDispatcher: ((command: HardwareKeyboardCommand) => void) | null = null;
let paletteCommandRunner: ((command: HardwareKeyboardCommand) => void) | null = null;
let pendingAfterDismiss: (() => void) | null = null;

function closeWithAction(action?: () => void) {
  pendingAfterDismiss = action ?? null;
  dismissCommandPalette();
}

/** The sheet's root outlives a dismissal; its content mounts only while open, so nothing subscribes after. */
function CommandPaletteContent() {
  return useAtomValue(commandPaletteOpenAtom) ? <OpenCommandPaletteContent /> : null;
}

function OpenCommandPaletteContent() {
  const theme = useTheme();
  const m = useMessages();
  const projectOrder = useAtomValue(paletteProjectOrderFamily(m));
  const insets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const query = useAtomValue(queryAtom);
  const now = useAtomValue(openedAtAtom);
  const activeRoute = useAtomValue(activeNavigationRouteAtom);
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()];
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = useAtomValue(paletteThreadShellsAtom);
  const draft = useAtomValue(newChatDraftAtom);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) =>
    prefs.labsWarningAccepted ? prefs.boringSidebarEnabled : null,
  );

  const selection = useAtomValue(selectionAtom);
  const inputRef = useRef<TextInputRef | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), 60);
    return () => clearTimeout(timer);
  }, []);

  const activeThreadRef: ScopedThreadRef | null = activeRoute.threadRef;
  const activeThread = useAtomValue(
    activeThreadRef
      ? environmentThreadShells.quietThreadShellAtom(activeThreadRef)
      : NO_THREAD_SHELL,
  );
  const connectedEnvironments = useMemo(
    () => presentations.filter((entry) => entry.connection.phase === "connected"),
    [presentations],
  );
  const searchEnvironmentIds = useMemo(
    () => connectedEnvironments.map((entry) => entry.entry.target.environmentId),
    [connectedEnvironments],
  );
  const labelByEnvironmentId = useMemo(
    () =>
      new Map(
        presentations.map(
          (entry) => [entry.entry.target.environmentId, entry.entry.target.label] as const,
        ),
      ),
    [presentations],
  );
  const environmentLabels = useMemo(
    () =>
      presentations.length > 1
        ? Object.fromEntries(
            searchEnvironmentIds.flatMap((id) => {
              const label = labelByEnvironmentId.get(id);
              return label ? [[id, label] as const] : [];
            }),
          )
        : undefined,
    [labelByEnvironmentId, presentations.length, searchEnvironmentIds],
  );

  const search = useThreadSearch(searchEnvironmentIds, query.startsWith(">") ? "" : query, {
    includeArchived: true,
    ...(environmentLabels ? { environmentLabels } : {}),
  });

  const draftEnvironmentId = activeRoute.name === "NewChat" ? (draft?.environmentId ?? null) : null;
  const triageEnvironmentId = pickTriageEnvironment({
    onScreen: activeThreadRef?.environmentId ?? draftEnvironmentId,
    connected: searchEnvironmentIds,
    supportsTriage: (environmentId) =>
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment
        .capabilities.triage === true,
  });
  const triagePermitted = useAtomValue(
    serverEnvironment.prepareTriage.permissionAtom(triageEnvironmentId),
  );
  const triageCapable =
    triageEnvironmentId !== null &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(triageEnvironmentId))?.environment
      .capabilities.triage === true;
  const canTriage = triagePermitted && triageCapable;
  const guestSharePermitted = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(activeThreadRef?.environmentId ?? null),
  );
  // Selected, so a provider status push that replaces the config leaves the palette alone.
  const shareWithGuestAllowed = useAtomValue(
    serverEnvironment.configValueAtom(activeThreadRef?.environmentId ?? null),
    (config) => canShareWithGuest(guestSharePermitted, config ?? undefined),
  );
  const canMoveWorkspace = useCanMoveThreadWorkspace(activeThreadRef?.environmentId ?? null);

  const contentMatchByKey = useMemo(
    () =>
      new Map(
        search.matches
          .filter((match) => match.source === "user" || match.source === "assistant")
          .map((match) => [scopedKey(match.environmentId, match.threadId), match] as const),
      ),
    [search.matches],
  );

  const items = useMemo((): CommandPaletteItem[] => {
    const runCommand = (cmd: HardwareKeyboardCommand) => paletteCommandRunner?.(cmd);
    const actions: CommandPaletteItem[] = [
      {
        key: "newTask",
        kind: "action",
        title: m(msg("New thread in…")),
        searchTerms: ["new task", "chat", "create", "project"],
        run: () => runCommand("newTask"),
      },
      {
        key: "addProject",
        kind: "action",
        title: m(msg("Add project")),
        searchTerms: ["folder", "clone", "repository", "git"],
        run: () => openTabDetail("Chats", "AddProject"),
      },
      {
        key: "settings",
        kind: "action",
        title: m(msg("Open settings")),
        searchTerms: ["preferences", "configuration"],
        run: () => openAppLink({ kind: "settings", screen: { name: "Settings" } }),
      },
      {
        key: "appearance",
        kind: "action",
        title: m(msg("Appearance")),
        searchTerms: ["theme", "colors", "dark", "light"],
        run: () => openAppLink({ kind: "settings", screen: { name: "Appearance" } }),
      },
      {
        key: "threadRows",
        kind: "action",
        title: m(msg("Thread rows")),
        searchTerms: [
          "customize",
          "layout",
          "sidebar",
          "card",
          "branch",
          "worktree",
          "environment",
          "row height",
        ],
        run: () => openAppLink({ kind: "settings", screen: { name: "ThreadRows" } }),
      },
      {
        key: "environments",
        kind: "action",
        title: m(msg("Manage environments")),
        searchTerms: ["connections", "server", "remote"],
        run: () => openAppLink({ kind: "settings", screen: { name: "Environments" } }),
      },
      {
        key: "scheduledTasks",
        kind: "action",
        title: m(msg("Scheduled tasks")),
        searchTerms: ["schedule", "automations", "recurring"],
        run: () => openAppLink({ kind: "settings", screen: { name: "ScheduledTasks" } }),
      },
      {
        key: "tools",
        kind: "action",
        title: m(msg("MCP servers")),
        searchTerms: ["tools", "mcp", "sign in", "oauth"],
        run: () => openAppLink({ kind: "settings", screen: { name: "Tools" } }),
      },
      {
        key: "homeWidgets",
        kind: "action",
        title: m(msg("Home Screen widgets")),
        searchTerms: ["widget"],
        run: () => openAppLink({ kind: "settings", screen: { name: "HomeWidgets" } }),
      },
      {
        key: "usage",
        kind: "action",
        title: m(msg({ context: "command, opens usage settings" })`Usage`),
        searchTerms: ["limits", "accounts", "quota"],
        run: () => openAppLink({ kind: "usage" }),
      },
      {
        key: "archive",
        kind: "action",
        title: m(msg("Archived threads")),
        searchTerms: ["restore", "history"],
        run: () => openAppLink({ kind: "settings", screen: { name: "Archive" } }),
      },
    ];

    if (canToggleActiveInspector()) {
      actions.push({
        key: "toggleInspector",
        kind: "action",
        title: m(msg("Toggle inspector")),
        searchTerms: ["inspector", "pane", "sidebar", "right", "files", "git", "panel"],
        run: () => runCommand("toggleInspector"),
      });
    }
    if (canToggleActiveSidebar()) {
      actions.push({
        key: "toggleSidebar",
        kind: "action",
        title: m(msg("Toggle sidebar")),
        searchTerms: ["sidebar", "pane", "left", "split", "list"],
        run: () => runCommand("toggleSidebar"),
      });
    }

    if (boringSidebarEnabled !== null) {
      actions.push({
        key: "toggleBoringSidebar",
        kind: "action",
        title: boringSidebarEnabled
          ? m(msg("Turn off boring sidebar"))
          : m(msg("Turn on boring sidebar")),
        searchTerms: [
          "toggle boring sidebar",
          "group by project",
          "project folders",
          m(msg("Boring sidebar (group by project)")),
        ],
        run: () => void savePreferences({ boringSidebarEnabled: !boringSidebarEnabled }),
      });
    }

    if (canTriage && triageEnvironmentId !== null) {
      const label = labelByEnvironmentId.get(triageEnvironmentId);
      actions.push({
        key: "triage",
        kind: "action",
        title: m(msg("Triage an issue")),
        detail: label ? m(msg`On ${{ environment: label }}`) : m(msg("On this machine")),
        searchTerms: ["triage", "bug", "issue", "report", "broken", "debug", "help", "support"],
        run: () => void startTriage(triageEnvironmentId),
      });
    }

    const projectByKey = new Map(
      projects.map((project) => [scopedKey(project.environmentId, project.id), project] as const),
    );
    const activeProject = activeThread
      ? (projectByKey.get(scopedKey(activeThread.environmentId, activeThread.projectId)) ?? null)
      : null;

    if (activeProject) {
      actions.unshift({
        key: "newThread",
        kind: "action",
        title: m(msg`New thread in ${{ project: activeProject.title }}`),
        searchTerms: ["new task", "chat", "create"],
        run: () => {
          beginNewChat();
          selectNewChatProject(activeProject.environmentId, activeProject.id);
          openNewChatWithDraft();
        },
      });
    }

    if (activeThreadRef) {
      const threadActions = [
        ["agents", m(msg("Agents")), ["agents", "subagents", "workers"]],
        ["files", m(msg("Go to file")), ["open", "files", "browse", "search"]],
        ["terminal", m(msg("Open terminal")), ["shell", "console"]],
        ["review", m(msg("Review changes")), ["diff", "git", "pull request"]],
        ["copyThreadReference", m(msg("Copy PR link or thread")), ["reference", "clipboard"]],
      ] as const;
      actions.push(
        ...threadActions.map(([command, title, searchTerms]) => ({
          key: command,
          kind: "action" as const,
          title,
          searchTerms,
          run: () => runCommand(command),
        })),
      );
      if (shareWithGuestAllowed) {
        actions.push({
          key: "shareWithGuest",
          kind: "action",
          title: m(msg("Share with guest")),
          searchTerms: ["share", "guest", "invite", "link", "teammate"],
          run: () => openTabDetail("Chats", "ThreadGuestShare", activeThreadRef),
        });
      }
      if (
        canMoveWorkspace &&
        activeThread != null &&
        threadCanChangeProject(activeThread) &&
        threadRuntimeCanArchive(activeThread.runtime)
      ) {
        actions.push({
          key: "moveWorkspace",
          kind: "action",
          title: m(msg("Move to project…")),
          searchTerms: ["move", "project", "workspace", "folder"],
          run: () =>
            openTabDetail("Chats", "ThreadWorkspace", { ...activeThreadRef, mode: "project" }),
        });
      }
    }

    const projectItems: CommandPaletteItem[] = sortProjectsByGroupOrder(projects, projectOrder)
      .filter((project) => project.archivedAt == null)
      .map((project) => {
        const pathTerm = projectSearchPathTerm(project.workspaceRoot);
        return {
          key: `project:${scopedKey(project.environmentId, project.id)}`,
          kind: "project",
          project,
          title: project.title,
          detail: m(
            msg`New thread · ${{ environment: labelByEnvironmentId.get(project.environmentId) ?? project.environmentId }}`,
          ),
          searchTerms: [...(pathTerm ? [pathTerm] : []), "new thread", "project"],
          run: () => {
            beginNewChat();
            selectNewChatProject(project.environmentId, project.id);
            openNewChatWithDraft();
          },
        };
      });

    const threadItems: CommandPaletteItem[] = filterSearchableThreads(threads).map((thread) => {
      const project = projectByKey.get(scopedKey(thread.environmentId, thread.projectId));
      const environment =
        labelByEnvironmentId.get(thread.environmentId) ?? String(thread.environmentId);
      return {
        key: scopedKey(thread.environmentId, thread.id),
        kind: "thread",
        title: thread.title || m(msg("Untitled thread")),
        // First-strong isolates keep right-to-left names from reordering across the dot.
        detail: [project?.title, environment]
          .filter(Boolean)
          .map((label) => `\u2068${label}\u2069`)
          .join(" · "),
        searchTerms: [],
        threadSearch: threadSearchSubject(
          thread,
          project?.isScratch ? null : project?.title,
          presentations.length > 1 ? environment : null,
        ),
        ...(thread.environmentId === activeThread?.environmentId && thread.id === activeThread.id
          ? { secondary: true }
          : {}),
        run: () =>
          openAppLink({
            kind: "thread",
            environmentId: thread.environmentId,
            threadId: thread.id,
          }),
      };
    });

    threadItems.sort(
      (left, right) =>
        (right.threadSearch ? threadRecentUse(right.threadSearch) : 0) -
        (left.threadSearch ? threadRecentUse(left.threadSearch) : 0),
    );
    return [...actions, ...projectItems, ...threadItems];
  }, [
    activeThread,
    activeThreadRef,
    boringSidebarEnabled,
    canMoveWorkspace,
    shareWithGuestAllowed,
    canTriage,
    labelByEnvironmentId,
    m,
    presentations.length,
    projectOrder,
    projects,
    threads,
    triageEnvironmentId,
  ]);

  const rankedMessageKeys = useMemo(() => {
    const subjectByKey = new Map(
      items.flatMap((item) => (item.threadSearch ? [[item.key, item.threadSearch] as const] : [])),
    );
    const keyOf = (match: EnvironmentThreadSearchMatch) =>
      scopedKey(match.environmentId, match.threadId);
    return rankMessageMatches(
      search.matches,
      (match) => subjectByKey.get(keyOf(match)),
      foldSearchQuery(query),
      now,
      { withoutTitleMatches: true },
    ).map(keyOf);
  }, [items, now, query, search.matches]);

  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  const messageLimit = search.isExpanded ? THREAD_SEARCH_EXPANDED_LIMIT : PALETTE_MESSAGE_LIMIT;
  const messageOrder = nextShownOrder(shownOrder, search.query, rankedMessageKeys, messageLimit, {
    locked: selection !== null || search.isSettled,
  });
  if (messageOrder !== shownOrder) setShownOrder(messageOrder);

  const messageMatchKeys = useMemo(
    () => messageOrder.keys.slice(0, messageOrder.shown),
    [messageOrder.keys, messageOrder.shown],
  );

  const archivedItems = useMemo((): CommandPaletteResult[] => {
    if (!query.trim() || query.startsWith(">") || search.archivedThreads.length === 0) return [];
    const activeKeys = new Set(
      items.filter((item) => item.kind === "thread").map((item) => item.key),
    );
    const archivedMatchByKey = new Map(
      search.archivedMatches.map((match) => [
        scopedKey(match.environmentId, match.threadId),
        match,
      ]),
    );
    const archivedProjectByKey = new Map(
      projects.map((project) => [scopedKey(project.environmentId, project.id), project]),
    );
    const seen = new Set<string>();
    return search.archivedThreads.flatMap((thread): CommandPaletteResult[] => {
      const key = scopedKey(thread.environmentId, thread.id);
      if (thread.archivedAt === null || activeKeys.has(key) || seen.has(key)) return [];
      seen.add(key);
      const project = archivedProjectByKey.get(scopedKey(thread.environmentId, thread.projectId));
      const environment =
        labelByEnvironmentId.get(thread.environmentId) ?? String(thread.environmentId);
      const match = archivedMatchByKey.get(key);
      return [
        {
          key,
          kind: "thread",
          title: thread.title || m(msg("Untitled thread")),
          detail: match
            ? matchDetail(match, m)
            : [m(msg("Archived")), project?.title, environment]
                .filter(Boolean)
                .map((label) => `\u2068${label}\u2069`)
                .join(" · "),
          searchTerms: [],
          archived: true,
          ...(match ? { fromMessages: true } : {}),
          run: () =>
            openAppLink({
              kind: "thread",
              ...(match
                ? threadSearchMatchThread(match)
                : { environmentId: thread.environmentId, threadId: thread.id }),
            }),
        },
      ];
    });
  }, [
    items,
    labelByEnvironmentId,
    m,
    projects,
    query,
    search.archivedMatches,
    search.archivedThreads,
  ]);
  const remainder = threadSearchRemainder(
    search,
    messageOrder.keys.length > messageOrder.shown || archivedItems.length > messageLimit,
  );
  const { isExpanded, showMore } = search;
  const results = useMemo(() => {
    const ranked = filterCommandPaletteItems(
      items,
      query,
      messageMatchKeys,
      now,
      search.query === query.trim() ? contentMatchByKey : undefined,
      archivedItems.slice(0, messageLimit),
      isExpanded ? THREAD_SEARCH_EXPANDED_LIMIT : PALETTE_THREAD_LIMIT,
      isExpanded
        ? undefined
        : {
            item: {
              key: SHOW_MORE_KEY,
              kind: "action",
              title: m(msg("Show more results")),
              searchTerms: [],
              keepOpen: true,
              run: showMore,
            },
            threadsCut: remainder === "more",
          },
    );
    const activeKey = activeThread ? scopedKey(activeThread.environmentId, activeThread.id) : null;
    return query.trim() ? ranked : ranked.filter((item) => item.key !== activeKey);
  }, [
    activeThread,
    archivedItems,
    contentMatchByKey,
    isExpanded,
    items,
    m,
    messageLimit,
    messageMatchKeys,
    now,
    query,
    remainder,
    search.query,
    showMore,
  ]);

  const selectedIndex = Math.max(
    0,
    results.findIndex((item) => item.key === selection),
  );

  const runResult = (item: CommandPaletteResult) => {
    const thread =
      !item.archived && item.kind === "thread" && query.trim() && !query.startsWith(">")
        ? threads.find((candidate) => scopedKey(candidate.environmentId, candidate.id) === item.key)
        : undefined;
    if (thread && !item.secondary) {
      claimThreadOpen(thread.environmentId, thread.id, Date.now());
    }
    if (thread && thread.lastVisitedAt !== undefined && !item.secondary) {
      void runAtomCommand(
        appAtomRegistry,
        threadEnvironment.visit,
        {
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            // The palette's rows hold `updatedAt` through streaming ticks.
            visitedAt:
              appAtomRegistry.get(
                environmentThreadShells.threadShellAtom({
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                }),
              )?.updatedAt ?? thread.updatedAt,
            opened: true,
            searchQuery: pickedQuery(query),
          },
        },
        { reportFailure: false },
      );
    }
    const match = item.fromMessages ? contentMatchByKey.get(item.key) : undefined;
    if (match?.subagentThreadId) openAppLink({ kind: "thread", ...threadSearchMatchThread(match) });
    else item.run();
  };

  const handlersRef = useRef<PaletteHandlers>({ select: () => {} });
  useLayoutEffect(() => {
    const choose = (item: CommandPaletteResult) => {
      if (!item.keepOpen) {
        closeWithAction(() => runResult(item));
        return;
      }
      // The rows that arrive go below the last message row, so a keyboard selection waits there.
      if (selection !== null) appAtomRegistry.set(selectionAtom, messageMatchKeys.at(-1) ?? null);
      item.run();
    };
    handlersRef.current = { select: choose };
    paletteKeyDispatcher = (command) => {
      if (command === "commandPalette" || command === "paletteDismiss") {
        closeWithAction();
        return;
      }
      if (command === "paletteSubmit") {
        const chosen = results[selectedIndex];
        if (chosen) choose(chosen);
        return;
      }
      if (command === "paletteNext" || command === "palettePrevious") {
        const nextIdx = nextPaletteIndex(
          selectedIndex,
          command === "paletteNext" ? 1 : -1,
          results.length,
        );
        appAtomRegistry.set(selectionAtom, results[nextIdx]?.key ?? null);
        return;
      }
      const jump = threadJumpIndex(command);
      if (jump >= 0) {
        const picked = results[jump];
        if (picked) choose(picked);
      }
    };
  });

  // The dispatcher closes over this mount's results.
  useEffect(
    () => () => {
      paletteKeyDispatcher = null;
    },
    [],
  );

  const [dataSource] = useState(
    () =>
      new ListDataSource<PaletteListRow>({
        isContentEqualByType: {
          section: (left, right) => left.data.title === right.data.title,
          status: (left, right) =>
            left.data.text === right.data.text && left.data.footer === right.data.footer,
          item: (left, right) =>
            left.data.item.key === right.data.item.key &&
            left.data.item.title === right.data.item.title &&
            left.data.index === right.data.index &&
            left.data.selected === right.data.selected &&
            left.data.detail === right.data.detail,
        },
      }),
  );

  const listItems = useMemo(() => {
    const rows: Array<
      | { readonly type: "section"; readonly key: string; readonly data: PaletteListRow["section"] }
      | { readonly type: "item"; readonly key: string; readonly data: PaletteListRow["item"] }
      | { readonly type: "status"; readonly key: string; readonly data: PaletteListRow["status"] }
    > = [];
    if (results.length === 0) {
      rows.push({
        type: "status",
        key: "empty",
        data: {
          text: search.isPending
            ? m(msg("Searching…"))
            : search.failed
              ? m(msg("Couldn't search messages"))
              : m(msg("No results")),
          footer: false,
        },
      });
    } else {
      results.forEach((item, index) => {
        if (item.fromMessages && !results[index - 1]?.fromMessages) {
          rows.push({
            type: "section",
            key: `section:messages:${item.key}`,
            data: { title: m(msg("In messages")) },
          });
        }
        const match = item.fromMessages ? contentMatchByKey.get(item.key) : undefined;
        const detail = match
          ? matchDetail(match, m)
          : item.matchHint
            ? `${searchMatchHintLabel(item.matchHint.field, m)}: ${textDirectionIsolate(item.matchHint.text)}${item.matchHint.text}${POP_DIRECTIONAL_ISOLATE}`
            : (item.detail ?? null);
        rows.push({
          type: "item",
          key: item.key,
          data: {
            item,
            index,
            selected: index === selectedIndex,
            detail,
          },
        });
      });
      const footer = query.startsWith(">")
        ? null
        : search.isPending
          ? m(msg("Searching messages…"))
          : remainder === "narrow"
            ? m(msg("Too many results to show them all. Add a word to narrow the search."))
            : null;
      if (footer !== null) {
        rows.push({ type: "status", key: "footer", data: { text: footer, footer: true } });
      }
    }
    return rows;
  }, [
    contentMatchByKey,
    m,
    query,
    remainder,
    results,
    search.failed,
    search.isPending,
    selectedIndex,
  ]);

  useEffect(() => {
    dataSource.replaceData(listItems);
  }, [dataSource, listItems]);

  return (
    <PaletteHandlersContext.Provider value={handlersRef}>
      <View
        layout={{
          flex: 1,
          paddingLeft: insets.left,
          paddingRight: insets.right,
          paddingBottom: bottomInset,
        }}
        style={{ background: theme.variables["--color-sheet-solid"] }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            // Clears the sheet's grabber: the palette has no title bar, like apps/mobile's.
            marginTop: 18,
            marginBottom: 10,
            paddingLeft: 23,
            paddingRight: 22,
            minHeight: 38,
          }}
        >
          <Icon name="magnifyingglass" size={15} color={theme.muted} />
          <TextInput
            ref={inputRef}
            defaultValue={query}
            placeholder={m(msg("Search commands, projects, and threads…"))}
            onTextChanged={(change) => {
              appAtomRegistry.set(queryAtom, change.text);
              appAtomRegistry.set(selectionAtom, null);
            }}
            layout={{ flex: 1, height: 34 }}
          />
        </View>
        <List
          dataSource={dataSource}
          renderers={renderers}
          estimatedItemSize={ROW_MIN_HEIGHT}
          contentPadding={{ top: 0, bottom: 8, left: 0, right: 0 }}
          layout={{ flex: 1 }}
        />
      </View>
    </PaletteHandlersContext.Provider>
  );
}

const NO_THREAD_SHELL = Atom.make(null);
// Read only while the palette is open, so it reseeds from live rows on each open. The palette
// ranks Recent Threads by recorded opens, so it follows them.
// Home's project order, from the rows Home lists. Shells change on every agent tick but the order
// rarely does; the equality check keeps the open palette from rebuilding its items on each tick.
const paletteProjectOrderFamily = Atom.family((m: MessageResolver) =>
  Atom.make((get) =>
    homeProjectGroupOrder(
      {
        projects: get(environmentProjects.projectsAtom),
        threads: withLaunchingThreads(
          get(steadyNavigationThreadShellsAtom),
          get(launchingChatsAtom),
        ),
        projectGroupingMode: get(preferencesAtom).projectGroupingMode,
      },
      m,
    ),
  ).pipe(Atom.withEquality(sameProjectGroupOrder)),
);

const paletteThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
  { followOpens: true },
);

let nativeUIKit: T3UIKit | undefined;
const uikit = () => (nativeUIKit ??= new T3UIKit());
let paletteController: ViewController | undefined;

export function registerCommandPaletteCommandRunner(
  runner: ((command: HardwareKeyboardCommand) => void) | null,
): void {
  paletteCommandRunner = runner;
}

export function handleCommandPaletteKey(command: HardwareKeyboardCommand): boolean {
  if (!appAtomRegistry.get(commandPaletteOpenAtom)) return false;
  paletteKeyDispatcher?.(command);
  return true;
}

export function openCommandPalette(): void {
  if (appAtomRegistry.get(commandPaletteOpenAtom)) return;
  appAtomRegistry.set(queryAtom, "");
  appAtomRegistry.set(selectionAtom, null);
  appAtomRegistry.set(openedAtAtom, Date.now());
  appAtomRegistry.set(commandPaletteOpenAtom, true);
  if (paletteController === undefined) {
    paletteController = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <CommandPaletteContent />
      </RegistryContext.Provider>,
      paletteController,
    );
  }
  uikit().presentSheet(
    paletteController,
    "",
    "",
    () => {},
    () => {
      appAtomRegistry.set(commandPaletteOpenAtom, false);
      appAtomRegistry.set(queryAtom, "");
      const next = pendingAfterDismiss;
      pendingAfterDismiss = null;
      next?.();
    },
  );
}

function dismissCommandPalette(): void {
  if (!appAtomRegistry.get(commandPaletteOpenAtom)) return;
  uikit().dismissSheet();
}
