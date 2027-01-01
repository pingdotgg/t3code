import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import { uuidv4 } from "../../lib/uuid";
import { useNavigation } from "@react-navigation/native";
import {
  filterSearchableThreads,
  leadFor,
  nextShownOrder,
  type EnvironmentThreadSearchMatch,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { THREAD_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts/keybindings";
import {
  foldSearchQuery,
  isMessageWordMatch,
  PALETTE_MESSAGE_LIMIT,
  projectSearchPathTerm,
  rankMessageMatches,
  splitSearchText,
  pickedQuery,
  threadRecentUse,
} from "@t3tools/shared/paletteSearch";
import { searchMatchHintLabel } from "@t3tools/shared/paletteSearchCopy";
import { POP_DIRECTIONAL_ISOLATE, textDirectionIsolate } from "@t3tools/shared/textDirection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  canPromoteThreadToWorktree,
  threadRuntimeCanArchive,
  worktreePromotionLeavesBehind,
} from "@t3tools/client-runtime/state/models";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Pressable,
  Text as NativeText,
  TextInput,
  useWindowDimensions,
  View,
  type TextInputInstance,
} from "react-native";

import { GestureHandlerRootView } from "react-native-gesture-handler";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { RowPressable } from "../../components/ui/RowPressable";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { deriveBottomControlInsets } from "../../lib/reserved-regions";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { T3KeyboardCommands } from "../../native/T3KeyboardCommands";
import {
  readThreadShell,
  usePaletteThreadShells,
  useProjects,
  useQuietThreadShell,
} from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import { readNewThreadProject } from "../../state/new-thread-project";
import { environmentPresentations } from "../../state/presentation";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { useThreadSearch, VCS_REF_LIST_LIMIT } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { worktreePromotionActionId } from "../../state/thread-git-target";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { useCanShareWithGuest } from "../threads/useCanShareWithGuest";
import { useCanMoveThreads } from "../../state/threadHandoff";
import {
  useCanMoveThreadWorkspace,
  useCanPromoteThreadToWorktree,
} from "../threads/useThreadWorkspace";
import {
  threadCanChangeProject,
  threadCanStartHandoff,
} from "@t3tools/client-runtime/state/peerLinks";
import { pickTriageEnvironment } from "@t3tools/client-runtime/state/triage-target";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatWorktreePromotionDescription } from "../../state/use-selected-thread-git-actions";
import { showGitActionResult } from "../../state/use-vcs-action-state";
import { serverEnvironment } from "../../state/server";
import { vcsActionManager, vcsEnvironment } from "../../state/vcs";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { ThreadSearchMatchExcerpt } from "../threads/thread-search-match";
import { useStartTriage } from "../triage/useStartTriage";
import { useActiveNewTaskEnvironmentId } from "../../state/active-new-task";
import {
  filterCommandPaletteItems,
  nextPaletteIndex,
  type CommandPaletteItem,
  type CommandPaletteResult,
} from "./commandPaletteItems";
import { parseActiveThreadPath, type HardwareKeyboardCommand } from "./hardwareKeyboardCommands";
import { threadJumpIndex } from "./threadKeyboardShortcuts";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { openSettings } from "../settings/settings-navigation";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useProjectsInSidebarOrder } from "../home/projects-in-sidebar-order";
import { threadOpens } from "../../state/threadOpens";

const PALETTE_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [
  "commandPalette",
  "paletteDismiss",
  "paletteNext",
  "palettePrevious",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
];
const ROW_MIN_HEIGHT = 50;

const ACTION_ICONS: Record<string, AppSymbolName> = {
  newTask: "square.and.pencil",
  newThread: "square.and.pencil",
  addProject: "folder.badge.plus",
  settings: "gearshape",
  appearance: "paintbrush",
  toggleBoringSidebar: "folder",
  environments: "desktopcomputer",
  usage: "chart.bar.xaxis",
  wrapped: "star",
  archive: "archivebox",
  files: "doc.text",
  agents: "person.2",
  terminal: "terminal",
  review: PullRequestGlyph.pullRequest,
  copyThreadReference: "link",
  moveToNewWorktree: "square.split.2x1",
};

function itemIcon(item: CommandPaletteItem): AppSymbolName {
  if (item.kind === "thread") return "text.bubble";
  return ACTION_ICONS[item.key] ?? "ellipsis";
}

function PaletteRow(props: {
  readonly item: CommandPaletteResult;
  readonly index: number;
  readonly selected: boolean;
  readonly searchMatch?: EnvironmentThreadSearchMatch;
  readonly searchQuery: string;
  readonly onSelect: () => void;
}) {
  const foregroundClassName = props.selected
    ? "text-thread-selected-foreground"
    : "text-foreground";
  const mutedForegroundClassName = props.selected
    ? "text-thread-selected-foreground-muted"
    : "text-foreground-muted";
  const m = useMessages();
  const detail = props.searchMatch ? (
    <ThreadSearchMatchExcerpt
      match={props.searchMatch}
      query={props.searchQuery}
      selected={props.selected}
      compact
    />
  ) : props.item.matchHint ? (
    <Text numberOfLines={1} className={cn("text-sm", mutedForegroundClassName)}>
      {searchMatchHintLabel(props.item.matchHint.field, m)}:{" "}
      {textDirectionIsolate(props.item.matchHint.text)}
      {splitSearchText(props.item.matchHint.text, props.item.matchHint.ranges).map((part) => (
        <Text key={part.start} className={cn("text-sm", part.highlighted && "font-t3-bold")}>
          {part.text}
        </Text>
      ))}
      {POP_DIRECTIONAL_ISOLATE}
    </Text>
  ) : props.item.detail ? (
    <Text
      numberOfLines={props.item.key === "moveToNewWorktree" ? undefined : 1}
      className={cn("text-sm", mutedForegroundClassName)}
    >
      {props.item.detail}
    </Text>
  ) : null;

  return (
    <RowPressable
      accessibilityRole="button"
      interactionOpacity={props.selected ? 0 : 1}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onSelect}
      className={cn(
        "mx-2 flex-row items-center gap-3 rounded-xl px-3 py-1",
        props.selected && "bg-thread-selected",
      )}
      style={{ minHeight: ROW_MIN_HEIGHT }}
    >
      <View className="min-w-0 flex-1">
        <View className="flex-row items-center">
          <View className="w-10 shrink-0 items-center pe-3">
            {props.item.project ? (
              <ProjectFavicon
                environmentId={props.item.project.environmentId}
                faviconPath={props.item.project.faviconPath}
                projectIcon={props.item.project.projectIcon}
                projectTitle={props.item.project.title}
                size={20}
                workspaceRoot={props.item.project.workspaceRoot}
              />
            ) : (
              <SymbolView
                name={itemIcon(props.item)}
                size={20}
                tintColorClassName={
                  props.selected ? "accent-thread-selected-foreground" : "accent-icon"
                }
              />
            )}
          </View>
          <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
            <Text numberOfLines={1} className={cn("shrink text-base", foregroundClassName)}>
              {props.item.titleRanges?.length
                ? splitSearchText(props.item.title, props.item.titleRanges).map((part) => (
                    <Text
                      key={part.start}
                      className={cn("text-base", part.highlighted && "font-t3-bold")}
                    >
                      {part.text}
                    </Text>
                  ))
                : props.item.title}
            </Text>
            {/* The second line shows the snippet or hint, so keep where the thread
              lives, unless the hint already names it. */}
            {(props.searchMatch ||
              (props.item.matchHint &&
                props.item.matchHint.field !== "project" &&
                props.item.matchHint.field !== "environment")) &&
            props.item.detail ? (
              <Text
                numberOfLines={1}
                className={cn("max-w-[45%] shrink-0 text-sm", mutedForegroundClassName)}
              >
                {props.item.detail}
              </Text>
            ) : null}
          </View>
        </View>
        {detail ? <View className="ps-10">{detail}</View> : null}
      </View>
      {props.index < 9 ? (
        <NativeText
          numberOfLines={1}
          className={cn(
            "min-w-8 shrink-0 text-right text-sm tabular-nums",
            mutedForegroundClassName,
          )}
        >
          ⌘{props.index + 1}
        </NativeText>
      ) : null}
    </RowPressable>
  );
}

/** Mounted only while open, so the app root does not subscribe to the full thread catalog. */
export function CommandPalette(props: {
  readonly pathname: string;
  readonly onClose: () => void;
  readonly onCommand: (command: HardwareKeyboardCommand) => void;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const selectTab = useSelectWorkspaceTab();
  const { themeVariables } = useAppearancePreferences();
  const selectDetail = useSelectWorkspaceDetail();
  const runCommand = props.onCommand;
  const projects = useProjects();
  const sidebarOrderedProjects = useProjectsInSidebarOrder(projects);
  const threads = usePaletteThreadShells();
  const activeThreadRef = parseActiveThreadPath(props.pathname);
  const activeThread = useQuietThreadShell(activeThreadRef);
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const boringSidebarEnabled = useAtomValue(mobilePreferencesAtom, (prefs) =>
    AsyncResult.isSuccess(prefs) ? prefs.value.boringSidebarEnabled === true : null,
  );
  const environments = useWorkspaceEnvironments();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const [query, setQuery] = useState("");
  // Ranking is relative to when the palette opened, so rows do not reorder as time passes.
  const [now] = useState(() => Date.now());
  const [selection, setSelection] = useState<string | null>(null);
  const [visible, setVisible] = useState(true);
  const pendingAction = useRef<(() => void) | null>(null);
  const closing = useRef(false);
  const inputRef = useRef<TextInputInstance>(null);
  const listRef = useRef<LegendListRef>(null);
  const { width, height } = useWindowDimensions();
  // The palette floats above every column, so it keeps itself inside the window's side insets
  // and to one side of a book fold.
  const layout = useNativeLayoutMetrics();
  const bounds = deriveBottomControlInsets(layout);
  const searchEnvironmentIds = useMemo(
    () =>
      environments
        .filter((environment) => environment.connectionState === "connected")
        .map((environment) => environment.environmentId),
    [environments],
  );
  // The palette matches environment names when there are several; older rows must match the same.
  const environmentLabels = useMemo(
    () =>
      environments.length > 1
        ? Object.fromEntries(
            searchEnvironmentIds.flatMap((environmentId) => {
              const label = savedConnectionsById[environmentId]?.environmentLabel;
              return label === undefined ? [] : [[environmentId, label]];
            }),
          )
        : undefined,
    [environments.length, savedConnectionsById, searchEnvironmentIds],
  );
  const search = useThreadSearch(
    searchEnvironmentIds,
    query.startsWith(">") ? "" : query,
    environmentLabels === undefined ? {} : { environmentLabels },
  );
  // Without providers, so a provider status push leaves the palette alone.
  const serverConfigs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const startTriage = useStartTriage();
  const draftEnvironmentId = useActiveNewTaskEnvironmentId();
  const triageEnvironmentId = pickTriageEnvironment({
    // The route names the machine even before the thread shell loads.
    onScreen: activeThreadRef?.environmentId ?? draftEnvironmentId,
    connected: searchEnvironmentIds,
    supportsTriage: (environmentId) =>
      serverConfigs.get(environmentId)?.environment.capabilities.triage === true,
  });
  const canTriage =
    useAtomValue(serverEnvironment.prepareTriage.permissionAtom(triageEnvironmentId)) &&
    triageEnvironmentId !== null &&
    serverConfigs.get(triageEnvironmentId)?.environment.capabilities.triage === true;
  const canShareWithGuest = useCanShareWithGuest(activeThreadRef?.environmentId ?? null);
  const canMoveThreads = useCanMoveThreads(activeThreadRef?.environmentId ?? null);
  const canMoveWorkspace = useCanMoveThreadWorkspace(activeThreadRef?.environmentId ?? null);
  const canPromoteWorktreeInEnvironment = useCanPromoteThreadToWorktree(
    activeThreadRef?.environmentId ?? null,
  );
  const activeThreadProject = activeThread
    ? (projects.find(
        (project) =>
          project.environmentId === activeThread.environmentId &&
          project.id === activeThread.projectId,
      ) ?? null)
    : null;
  const activeThreadVcsActionState = useAtomValue(
    vcsActionManager.stateAtom({
      environmentId: activeThread?.environmentId ?? null,
      cwd: activeThreadProject?.workspaceRoot ?? null,
    }),
  );
  const activeThreadEligibleForWorktree = canPromoteThreadToWorktree({
    thread: activeThread,
    project: activeThreadProject,
    serverSupportsWorktreePromotion: canPromoteWorktreeInEnvironment,
    canOperateThread: canPromoteWorktreeInEnvironment,
    scratchWorkspaceRoot:
      activeThreadProject !== null
        ? serverConfigs.get(activeThreadProject.environmentId)?.scratchWorkspaceRoot
        : null,
  });
  const activeThreadVcsStatus = useEnvironmentQuery(
    activeThreadEligibleForWorktree && activeThread != null && activeThreadProject !== null
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: activeThreadProject.workspaceRoot },
        })
      : null,
  );
  const canPromoteWorktree =
    activeThreadEligibleForWorktree &&
    activeThreadProject !== null &&
    !activeThreadVcsActionState.isRunning &&
    (activeThreadVcsStatus.data?.isRepo === true ||
      (activeThreadProject.trackedFolders?.length ?? 0) > 0);
  const worktreeLeftBehind = canPromoteWorktree
    ? worktreePromotionLeavesBehind({
        status: activeThreadVcsStatus.data,
        settings: serverConfigs.get(activeThreadProject.environmentId)?.settings,
        project: activeThreadProject,
      })
    : null;
  const contentMatchByKey = useMemo(
    () =>
      new Map(
        search.matches.map((match) => [
          scopedThreadKey(match.environmentId, match.threadId),
          match,
        ]),
      ),
    [search.matches],
  );
  const items = useMemo(() => {
    const actions: CommandPaletteItem[] = [
      {
        key: "newTask",
        kind: "action",
        title: gt`New thread in…`,
        searchTerms: ["new task", "chat", "create", "project"],
        run: () => runCommand("newTask"),
      },
      {
        key: "arrangeThreads",
        kind: "action",
        title: gt`Arrange threads`,
        searchTerms: ["reorder", "organize", "pin", "group", "sort"],
        run: () => runCommand("arrangeThreads"),
      },
      {
        key: "addProject",
        kind: "action",
        title: gt`Add project`,
        searchTerms: ["folder", "clone", "repository", "git"],
        run: () => navigation.navigate("AddProject"),
      },
      {
        key: "settings",
        kind: "action",
        title: gt`Open settings`,
        searchTerms: ["preferences", "configuration"],
        run: () => selectTab("settings"),
      },
      {
        key: "appearance",
        kind: "action",
        title: gt`Appearance`,
        searchTerms: ["theme", "colors", "dark", "light"],
        run: () => openSettings(navigation, "SettingsAppearance"),
      },
      {
        key: "threadRows",
        kind: "action",
        title: gt`Thread rows`,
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
        run: () => openSettings(navigation, "SettingsThreadRows"),
      },
      {
        key: "environments",
        kind: "action",
        title: gt`Manage environments`,
        searchTerms: ["connections", "server", "remote"],
        run: () => openSettings(navigation, "SettingsEnvironments"),
      },
      {
        key: "scheduledTasks",
        kind: "action",
        title: gt`Scheduled tasks`,
        searchTerms: ["schedule", "automations", "recurring"],
        run: () => openSettings(navigation, "SettingsScheduledTasks"),
      },
      {
        key: "tools",
        kind: "action",
        title: gt`MCP servers`,
        searchTerms: ["tools", "mcp", "sign in", "oauth"],
        run: () => openSettings(navigation, "SettingsTools"),
      },
      {
        key: "wrapped",
        kind: "action",
        title: gt`Open Wrapped 2026`,
        searchTerms: ["wrapped", "year", "recap", "review", "stats", "share"],
        run: () => navigation.navigate("Wrapped"),
      },
      {
        key: "usage",
        kind: "action",
        title: gt({ context: "command, opens usage settings" })`Usage`,
        searchTerms: ["limits", "accounts", "quota"],
        run: () => openSettings(navigation, "SettingsUsage"),
      },
      {
        key: "archive",
        kind: "action",
        title: gt`Archived threads`,
        searchTerms: ["restore", "history"],
        run: () => openSettings(navigation, "SettingsArchive"),
      },
    ];
    if (boringSidebarEnabled !== null) {
      actions.push({
        key: "toggleBoringSidebar",
        kind: "action",
        title: boringSidebarEnabled ? gt`Turn off boring sidebar` : gt`Turn on boring sidebar`,
        searchTerms: [
          "toggle boring sidebar",
          "group by project",
          "project folders",
          gt`Boring sidebar (group by project)`,
        ],
        run: () => void savePreferences({ boringSidebarEnabled: !boringSidebarEnabled }),
      });
    }
    if (canTriage) {
      const triageEnvironmentLabel = savedConnectionsById[triageEnvironmentId]?.environmentLabel;
      actions.push({
        key: "triage",
        kind: "action",
        title: gt`Triage an issue`,
        // Mobile has no triage hero, so name the machine before it starts.
        detail:
          triageEnvironmentLabel !== undefined
            ? gt`On ${{ environment: triageEnvironmentLabel }}`
            : gt`On this machine`,
        searchTerms: ["triage", "bug", "issue", "report", "broken", "debug", "help", "support"],
        run: () => void startTriage(triageEnvironmentId),
      });
    }
    const projectByKey = new Map(
      projects.map((project) => [scopedProjectKey(project.environmentId, project.id), project]),
    );
    const activeProject = activeThread
      ? projectByKey.get(scopedProjectKey(activeThread.environmentId, activeThread.projectId))
      : null;
    if (activeProject) {
      actions.unshift({
        key: "newThread",
        kind: "action",
        title: gt`New thread in ${{ project: activeProject.title }}`,
        searchTerms: ["new task", "chat", "create"],
        run: () => {
          const project = readNewThreadProject(activeProject);
          selectDetail({
            name: "Thread",
            params: {
              draft: {
                requestId: uuidv4(),
                environmentId: project.environmentId,
                projectId: project.id,
                title: project.title,
              },
            },
          });
        },
      });
    }
    if (activeThreadRef) {
      const threadActions = [
        ["files", gt`Go to file`, ["open", "files", "browse", "search"]],
        ["agents", gt`Agents`, ["subagents", "agents", "workers"]],
        ["terminal", gt`Open terminal`, ["shell", "console"]],
        ["review", gt`Review changes`, ["diff", "git", "pull request", "merge request"]],
        ["copyThreadReference", gt`Copy PR link or thread`, ["mr", "reference", "clipboard"]],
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
      if (canShareWithGuest) {
        actions.push({
          key: "shareWithGuest",
          kind: "action",
          title: gt`Share with guest`,
          searchTerms: ["share", "guest", "invite", "link", "teammate"],
          run: () => navigation.navigate("ThreadGuestShare", activeThreadRef),
        });
      }
      if (canPromoteWorktree && activeThread != null && activeThreadProject != null) {
        const targetThread = activeThread;
        const targetThreadRef = activeThreadRef;
        const targetProjectRoot = activeThreadProject.workspaceRoot;
        actions.push({
          key: "moveToNewWorktree",
          kind: "action",
          title: gt`Move to new worktree`,
          ...(worktreeLeftBehind ? { detail: m(worktreeLeftBehind) } : {}),
          searchTerms: [
            "move",
            "worktree",
            "branch",
            "isolate",
            "checkout",
            "workspace",
            "promote",
          ],
          run: () => {
            const vcsTarget = {
              environmentId: targetThread.environmentId,
              cwd: targetProjectRoot,
            };
            if (appAtomRegistry.get(vcsActionManager.stateAtom(vcsTarget)).isRunning) {
              return;
            }
            void vcsActionManager
              .track(
                appAtomRegistry,
                vcsTarget,
                {
                  operation: "create_worktree",
                  label: m(msg("Moving to worktree")),
                  actionId: worktreePromotionActionId(targetThread.id),
                },
                async () => {
                  const result = await runAtomCommand(
                    appAtomRegistry,
                    projectEnvironment.promoteThreadToWorktree,
                    {
                      environmentId: targetThread.environmentId,
                      input: { threadId: targetThread.id },
                    },
                    { reportFailure: false },
                  );
                  if (AsyncResult.isFailure(result)) {
                    return result;
                  }
                  appAtomRegistry.refresh(
                    vcsEnvironment.listRefs({
                      environmentId: targetThread.environmentId,
                      input: { cwd: targetProjectRoot, limit: VCS_REF_LIST_LIMIT },
                    }),
                  );
                  await runAtomCommand(
                    appAtomRegistry,
                    vcsEnvironment.refreshStatus,
                    {
                      environmentId: targetThread.environmentId,
                      input: { cwd: result.value.worktreePath, omitResult: true },
                    },
                    { reportFailure: false },
                  );
                  showGitActionResult({
                    threadRef: targetThreadRef,
                    type: "success",
                    title: m(msg("Moved to new worktree")),
                    description: formatWorktreePromotionDescription(result.value, m),
                  });
                  return result;
                },
              )
              .then((result) => {
                if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
                  showGitActionResult({
                    threadRef: targetThreadRef,
                    type: "error",
                    title: m(msg("Failed to move to new worktree")),
                    description:
                      errorDisplayMessage(Cause.squash(result.cause), m) ??
                      m(msg("An error occurred.")),
                  });
                }
              });
          },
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
          title: gt`Move to project…`,
          searchTerms: ["move", "project", "workspace", "folder"],
          run: () =>
            navigation.navigate("ThreadWorkspace", { ...activeThreadRef, mode: "project" }),
        });
      }
      if (
        canMoveThreads &&
        activeThread != null &&
        threadCanStartHandoff(activeThread.handoff) &&
        threadRuntimeCanArchive(activeThread.runtime)
      ) {
        actions.push({
          key: "continueElsewhere",
          kind: "action",
          title: gt`Continue on another machine`,
          searchTerms: ["continue", "move", "hand off", "handoff", "machine", "environment"],
          run: () => navigation.navigate("ThreadHandoff", activeThreadRef),
        });
      }
    }
    const projectItems: CommandPaletteItem[] = sidebarOrderedProjects
      .filter((project) => project.archivedAt == null)
      .map((project) => {
        const pathTerm = projectSearchPathTerm(project.workspaceRoot);
        return {
          key: `project:${scopedProjectKey(project.environmentId, project.id)}`,
          kind: "project",
          project,
          title: project.title,
          detail: gt`New thread · ${{ environment: savedConnectionsById[project.environmentId]?.environmentLabel ?? project.environmentId }}`,
          searchTerms: [...(pathTerm ? [pathTerm] : []), "new thread", "project"],
          run: () =>
            selectDetail({
              name: "Thread",
              params: {
                draft: {
                  requestId: uuidv4(),
                  environmentId: project.environmentId,
                  projectId: project.id,
                  title: project.title,
                },
              },
            }),
        };
      });
    const threadItems: CommandPaletteItem[] = filterSearchableThreads(threads).map((thread) => {
      const project = projectByKey.get(scopedProjectKey(thread.environmentId, thread.projectId));
      const environment =
        savedConnectionsById[thread.environmentId]?.environmentLabel ?? thread.environmentId;
      return {
        key: scopedThreadKey(thread.environmentId, thread.id),
        kind: "thread",
        title: thread.title || gt`Untitled thread`,
        // First-strong isolates keep right-to-left names from reordering across the dot.
        detail: [project?.title, environment]
          .filter(Boolean)
          .map((label) => `\u2068${label}\u2069`)
          .join(" · "),
        searchTerms: [],
        threadSearch: threadOpens.subject(
          thread,
          project?.isScratch ? null : project?.title,
          environments.length > 1 ? environment : null,
        ),
        // Last among threads: picking the thread already open does nothing.
        ...(thread.environmentId === activeThread?.environmentId && thread.id === activeThread.id
          ? { secondary: true }
          : {}),
        run: () =>
          selectDetail({
            name: "Thread",
            params: { environmentId: String(thread.environmentId), threadId: String(thread.id) },
          }),
      };
    });
    // Recent means used recently: written in or opened, whichever is later.
    threadItems.sort(
      (left, right) =>
        (right.threadSearch ? threadRecentUse(right.threadSearch) : 0) -
        (left.threadSearch ? threadRecentUse(left.threadSearch) : 0),
    );
    return [...actions, ...projectItems, ...threadItems];
  }, [
    selectTab,
    activeThread,
    activeThreadProject,
    activeThreadRef,
    boringSidebarEnabled,
    savePreferences,
    environments.length,
    canTriage,
    canShareWithGuest,
    canMoveThreads,
    canMoveWorkspace,
    canPromoteWorktree,
    worktreeLeftBehind,
    m,
    navigation,
    projects,
    sidebarOrderedProjects,
    runCommand,
    savedConnectionsById,
    selectDetail,
    startTriage,
    threads,
    triageEnvironmentId,
    gt,
  ]);
  const rankedMessageKeys = useMemo(() => {
    const subjectByKey = new Map(
      items.flatMap((item) => (item.threadSearch ? [[item.key, item.threadSearch] as const] : [])),
    );
    const keyOf = (match: EnvironmentThreadSearchMatch) =>
      scopedThreadKey(match.environmentId, match.threadId);
    return rankMessageMatches(
      search.matches,
      (match) => subjectByKey.get(keyOf(match)),
      foldSearchQuery(query),
      now,
      { withoutTitleMatches: true },
    ).map(keyOf);
  }, [items, now, query, search.matches]);
  // Rows already shown keep their places when a slower environment answers.
  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownOrder,
    search.query,
    rankedMessageKeys,
    PALETTE_MESSAGE_LIMIT,
    {
      locked: selection !== null || search.isSettled,
      canLead: (key) =>
        isMessageWordMatch(contentMatchByKey.get(key)?.quality) &&
        (activeThread == null ||
          key !== scopedThreadKey(activeThread.environmentId, activeThread.id)),
    },
  );
  if (messageOrder !== shownOrder) setShownOrder(messageOrder);
  const leadKey = leadFor(messageOrder, query);
  const messageMatchKeys = useMemo(
    () => messageOrder.keys.slice(0, messageOrder.shown),
    [messageOrder.keys, messageOrder.shown],
  );
  const results = useMemo(() => {
    const ranked = filterCommandPaletteItems(
      items,
      query,
      messageMatchKeys,
      now,
      search.query === query.trim() ? contentMatchByKey : undefined,
      leadKey,
    );
    // Recent threads leave out the open one, which would always lead them.
    const activeKey = activeThread
      ? scopedThreadKey(activeThread.environmentId, activeThread.id)
      : null;
    return query.trim() ? ranked : ranked.filter((item) => item.key !== activeKey);
  }, [activeThread, contentMatchByKey, items, messageMatchKeys, leadKey, now, query, search.query]);
  const runResult = (item: CommandPaletteResult) => {
    const thread =
      item.kind === "thread" && query.trim() && !query.startsWith(">")
        ? threads.find(
            (candidate) => scopedThreadKey(candidate.environmentId, candidate.id) === item.key,
          )
        : undefined;
    // A message result opens the thread at that message.
    const messageId = item.fromMessages ? contentMatchByKey.get(item.key)?.messageId : undefined;
    if (messageId) requestThreadMessageJump(item.key, messageId);
    // A pick sends its open with the query, always, so the server records it;
    // the thread screen then skips its own open. The open thread is no pick.
    if (thread && !item.secondary) threadOpens.claim(thread.environmentId, thread.id, Date.now());
    if (thread && thread.lastVisitedAt !== undefined && !item.secondary) {
      void visitThread({
        environmentId: thread.environmentId,
        input: {
          threadId: thread.id,
          // The palette's rows hold `updatedAt` through streaming ticks.
          visitedAt:
            readThreadShell({ environmentId: thread.environmentId, threadId: thread.id })
              ?.updatedAt ?? thread.updatedAt,
          opened: true,
          searchQuery: pickedQuery(query),
        },
      });
    }
    item.run();
  };
  const selectedIndex = Math.max(
    0,
    results.findIndex((item) => item.key === selection),
  );
  const selectedKey = results[selectedIndex]?.key;
  // The native list follows the highlighted row. Key presses move it, but so do
  // live thread updates and late message matches that reorder or drop the
  // selected row under a kept selection, so no single handler owns the scroll.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list to the highlighted row, which key presses and live result updates both move
  useEffect(() => {
    if (selectedIndex === 0) {
      // Centering before the list measures its height scrolls half the first row out of view.
      listRef.current?.scrollToOffset({ offset: 0, animated: false });
    } else if (selectedKey !== undefined) {
      listRef.current?.scrollToIndex({ index: selectedIndex, animated: false, viewPosition: 0.5 });
    }
  }, [selectedIndex, selectedKey]);

  const dismissed = useRef(false);
  const dismissFallback = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleDismissed = () => {
    if (dismissFallback.current !== null) clearTimeout(dismissFallback.current);
    dismissFallback.current = null;
    if (dismissed.current) return;
    dismissed.current = true;
    // Present navigation sheets only after UIKit has dismissed this modal.
    props.onClose();
    pendingAction.current?.();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the dismiss fallback timer on unmount
  useEffect(
    () => () => {
      if (dismissFallback.current !== null) clearTimeout(dismissFallback.current);
    },
    [],
  );

  function close(run?: () => void) {
    if (closing.current) return;
    closing.current = true;
    pendingAction.current = run ?? null;
    setVisible(false);
    // iOS may drop onDismiss during presentation or competing sheets; a fallback clears stale palette state.
    dismissFallback.current = setTimeout(handleDismissed, 400);
  }

  function onCommand(command: HardwareKeyboardCommand) {
    if (command === "commandPalette" || command === "paletteDismiss") {
      close();
    } else if (command === "paletteNext" || command === "palettePrevious") {
      setSelection(
        results[nextPaletteIndex(selectedIndex, command === "paletteNext" ? 1 : -1, results.length)]
          ?.key ?? null,
      );
    } else {
      const item = results[threadJumpIndex(command)];
      if (item) close(() => runResult(item));
    }
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onShow={() => inputRef.current?.focus()}
      onRequestClose={() => close()}
      onDismiss={handleDismissed}
    >
      <GestureHandlerRootView className="flex-1">
        <T3KeyboardCommands enabledCommands={PALETTE_COMMANDS} onCommand={onCommand}>
          <KeyboardAvoidingView
            behavior="padding"
            className="flex-1 items-center justify-center py-4"
            style={{
              paddingTop: Math.max(16, layout?.safeArea.top ?? 0),
              paddingLeft: 16 + bounds.left,
              paddingRight: 16 + bounds.right,
            }}
          >
            <Pressable
              className="absolute inset-0 bg-backdrop"
              accessibilityLabel={gt`Close command palette`}
              onPress={() => close()}
            />
            <GlassSurface
              accessibilityViewIsModal
              className="bg-sheet"
              tintColorClassName="accent-sheet/20"
              fallbackColor={themeVariables["--color-sheet"]}
              style={{
                width: Math.min(600, width - 32 - bounds.left - bounds.right),
                height: Math.min(520, height - 80),
                flexShrink: 1,
                borderRadius: 20,
              }}
            >
              <View className="px-3 pb-2.5 pt-3.5">
                <View className="min-h-[38px] flex-row items-center gap-1.5 pr-2.5 pl-[11px]">
                  <SymbolView
                    name="magnifyingglass"
                    size={15}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <TextInput
                    ref={inputRef}
                    accessibilityLabel={gt`Search commands, projects, and threads`}
                    placeholder={gt`Search commands, projects, and threads…`}
                    placeholderTextColorClassName="accent-placeholder"
                    autoCorrect={false}
                    autoCapitalize="none"
                    clearButtonMode="while-editing"
                    className="min-h-[34px] flex-1 px-0 py-0 font-sans text-base text-foreground"
                    value={query}
                    onChangeText={(value) => {
                      setQuery(value);
                      setSelection(null);
                      // The follow effect stays idle when the top row and its key are unchanged,
                      // so a touch-scrolled list would otherwise keep its old offset.
                      listRef.current?.scrollToOffset({ offset: 0, animated: false });
                    }}
                    returnKeyType="go"
                    submitBehavior="submit"
                    onSubmitEditing={() => {
                      const item = results[selectedIndex];
                      if (item) close(() => runResult(item));
                    }}
                  />
                </View>
              </View>
              {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- The palette is a modal with no navigation header to register with. */}
              <LegendList
                ref={listRef}
                data={results}
                extraData={{
                  selectedKey,
                  contentMatchByKey,
                  query: search.query,
                }}
                onTouchStart={search.holdOrder}
                keyboardShouldPersistTaps="handled"
                keyExtractor={(item) => item.key}
                estimatedItemSize={ROW_MIN_HEIGHT}
                recycleItems
                contentContainerStyle={{ paddingBottom: 8 }}
                ListEmptyComponent={
                  <Text className="p-5 text-center text-foreground-muted">
                    {search.isPending
                      ? gt`Searching…`
                      : search.failed
                        ? gt`Couldn't search messages`
                        : gt`No results`}
                  </Text>
                }
                // Message results from slower environments may still arrive below.
                ListFooterComponent={
                  results.length > 0 && search.isPending && !query.startsWith(">") ? (
                    <Text className="px-5 pt-2 text-xs text-foreground-muted">
                      <T>Searching messages…</T>
                    </Text>
                  ) : undefined
                }
                renderItem={({ item, index }) => (
                  <>
                    {item.fromMessages && !item.leads && !results[index - 1]?.fromMessages ? (
                      <Text
                        className="px-5 pt-2 text-xs text-foreground-muted"
                        style={{ minHeight: 26 }}
                      >
                        <T>In messages</T>
                      </Text>
                    ) : null}
                    <PaletteRow
                      item={item}
                      index={index}
                      selected={item.key === selectedKey}
                      searchMatch={item.fromMessages ? contentMatchByKey.get(item.key) : undefined}
                      searchQuery={search.query}
                      onSelect={() => close(() => runResult(item))}
                    />
                  </>
                )}
              />
            </GlassSurface>
          </KeyboardAvoidingView>
        </T3KeyboardCommands>
      </GestureHandlerRootView>
    </Modal>
  );
}
