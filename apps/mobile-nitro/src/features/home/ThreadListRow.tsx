import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  threadRuntimeCanArchive,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  layoutThreadListV2RowMenuActions,
  resolveThreadListV2ProviderDrivers,
  resolveThreadListV2RowStatus,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2Status,
  resolveThreadListV2SwipeActions,
  threadHasUnseenCompletion,
  type ThreadListMenuAction,
  type ThreadListMenuGroup,
  type ThreadListV2Status,
  type ThreadListV2ThreadListItem,
} from "@t3tools/client-runtime/state/thread-list";
import type { ThreadListProvider } from "@t3tools/client-runtime/state/thread-list-environments";
import {
  providerInstanceNameLabel,
  type ThreadRowProviderInstance,
} from "@t3tools/client-runtime/state/thread-provider-instance";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type EnvironmentMachineKind,
} from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { findSearchTokenRanges, splitSearchText } from "@t3tools/shared/paletteSearch";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { beginNewChat, updateNewChat } from "../../state/newChat.ts";
import { environmentSession, sessionHasScope } from "../../state/server.ts";
import { environmentServerConfigsAtom, useNowAfter } from "../../state/threadList.ts";
import { environmentProjects, warmThread } from "../../state/threads.ts";
import { type MenuEntry, ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type SwipeActionSpec, SwipeActions } from "../../ui/SwipeActions.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { alert, copyText } from "../../ui/uikit.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import { useCanShareWithGuest } from "../thread/ThreadGuestShareScreen.tsx";
import * as Actions from "./threadListActions.ts";
import { threadPrBadge } from "./threadPrBadge.ts";

// apps/mobile's ThreadListV2Row (features/threads/thread-list-v2-items.tsx) and its metrics: body
// text 16/23, label text 13/17, a 20 pt project icon, 20/10 row padding.
const TITLE_LINE_HEIGHT = 23;
const PROJECT_ICON_SIZE = 20;
const TITLE_INSET = PROJECT_ICON_SIZE + 8;

/** What a row reads beyond its list item; rows re-render when any of it changes. */
export interface ThreadRowContext {
  readonly environmentLabel: string | null;
  readonly machine: EnvironmentMachineKind | undefined;
  readonly providers: ReadonlyArray<ThreadListProvider> | undefined;
  /** The thread's provider instance, with its custom name and accent; null when unknown. */
  readonly providerInstance: ThreadRowProviderInstance | null;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly reorderSupported: boolean;
  readonly searchMatch: EnvironmentThreadSearchMatch | undefined;
  readonly searchQuery: string;
}

export function threadRowContextsEqual(left: ThreadRowContext, right: ThreadRowContext) {
  return (Object.keys(left) as Array<keyof ThreadRowContext>).every(
    (key) => left[key] === right[key],
  );
}

export const ENVIRONMENT_MACHINE_SYMBOLS: Record<EnvironmentMachineKind, string> = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
};

const TRIAGE_ACTION_IDS = new Set(["settle", "snooze", "unsettle", "unsnooze"]);

type StatusEntry = {
  readonly label: string | null;
  readonly icon: string;
  readonly color: (theme: Theme) => string;
};

const STATUS_BY_STATUS: Partial<Record<ThreadListV2Status, StatusEntry>> = {
  approval: {
    label: "Approval",
    icon: "exclamationmark.shield",
    color: (theme) => theme.warningForeground,
  },
  input: { label: "Input", icon: "questionmark.bubble", color: (theme) => theme.input },
  request: { label: "Request", icon: "person.crop.circle", color: (theme) => theme.request },
  working: { label: null, icon: "circle.dashed", color: (theme) => theme.working },
  waiting: { label: null, icon: "circle.dashed.inset.filled", color: (theme) => theme.muted },
  failed: { label: "Failed", icon: "exclamationmark.circle", color: (theme) => theme.danger },
  limited: {
    label: "Limited",
    icon: "exclamationmark.circle",
    color: (theme) => theme.warningForeground,
  },
};
const DONE_STATUS: StatusEntry = {
  label: "Done",
  icon: "checkmark.circle",
  color: (theme) => theme.done,
};

function useSecondClock(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return nowMs;
}

function Duration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
  readonly color: string;
}) {
  const startedAtMs = Date.parse(props.startedAt ?? "");
  const nowMs = useSecondClock(Number.isFinite(startedAtMs));
  if (!Number.isFinite(startedAtMs)) return null;
  return (
    <Text fontSize={13} fontWeight="bold" color={props.color}>
      {formatWorkingDurationLabel(toServerClock(props.environmentId, nowMs) - startedAtMs)}
    </Text>
  );
}

/** apps/mobile's ThreadSearchMatchExcerpt: who wrote it, then the snippet with matches bold. */
function SearchMatchExcerpt(props: {
  readonly match: EnvironmentThreadSearchMatch;
  readonly query: string;
  readonly fontSize: number;
}) {
  const theme = useTheme();
  const isUser = props.match.source === "user";
  const parts = splitSearchText(
    props.match.snippet,
    findSearchTokenRanges(props.match.snippet, props.query),
  );
  return (
    <View layout={{ flexDirection: "row", overflow: "hidden" }}>
      <Text
        fontSize={props.fontSize}
        fontWeight="medium"
        color={isUser ? theme.secondary : theme.online}
        numberOfLines={1}
        layout={{ flexShrink: 0 }}
      >
        {isUser ? "You: " : "Agent: "}
      </Text>
      {parts.map((part) => (
        <Text
          key={part.start}
          fontSize={props.fontSize}
          fontWeight={part.highlighted ? "bold" : "regular"}
          color={part.highlighted ? theme.foreground : theme.muted}
          numberOfLines={1}
          layout={{ flexShrink: part.highlighted ? 0 : 1 }}
        >
          {part.text}
        </Text>
      ))}
    </View>
  );
}

type RowMenuAction = ThreadListMenuAction & {
  readonly subtitle?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly on?: boolean;
  readonly subactions?: ReadonlyArray<RowMenuAction>;
};

function toMenuEntry(action: ThreadListMenuGroup<RowMenuAction>): MenuEntry {
  const children = action.subactions?.map(toMenuEntry);
  return {
    id: action.id ?? action.title,
    title: action.title,
    ...(action.image === undefined ? {} : { systemImage: action.image }),
    ...("subtitle" in action && action.subtitle !== undefined ? { subtitle: action.subtitle } : {}),
    ...("destructive" in action && action.destructive === true ? { destructive: true } : {}),
    ...("disabled" in action && action.disabled === true ? { disabled: true } : {}),
    ...("on" in action && action.on === true ? { on: true } : {}),
    ...(children === undefined ? {} : { children }),
  };
}

function filterMenu(entries: ReadonlyArray<MenuEntry>, keep: (id: string) => boolean) {
  return entries.filter((entry) => keep(entry.id));
}

/** Whether this session may operate threads here, and whether the host has refused it. */
function useOperateScope(environmentId: EnvironmentId) {
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const canOperate = sessionHasScope(session, AuthOrchestrationOperateScope);
  return { canOperate, denied: AsyncResult.isSuccess(session) && !canOperate };
}

export function ThreadListRow(props: {
  readonly item: ThreadListV2ThreadListItem;
  readonly context: ThreadRowContext;
  /** A row listed for a message match opens at it. */
  readonly onOpen: (thread: EnvironmentThreadShell) => void;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { item, context } = props;
  const { thread, variant } = item.item;
  const snoozedRow = item.item.snoozed;
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: thread.environmentId,
      projectId: thread.projectId,
    }),
  );
  const { canOperate, denied } = useOperateScope(thread.environmentId);
  const canShareWithGuest = useCanShareWithGuest(thread.environmentId);
  const projectFromScratch = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      configs.get(thread.environmentId)?.environment.capabilities.threadProjectFromScratch === true,
  );
  // A No project thread that already has its own folder, on a server that can promote it.
  const canTurnIntoProject =
    thread.worktreePath !== null && projectFromScratch && project?.isScratch === true;
  // Until the host answers, only settle, snooze and their undo are offered: they can queue.
  const triageOnly = !denied && !canOperate;

  const rawStatus = resolveThreadListV2Status(thread);
  const status = resolveThreadListV2RowStatus(thread);
  const isUnread = status === "ready" && threadHasUnseenCompletion(thread);
  const showsWoke = status === "ready" && item.item.wokeAt !== null;
  const baseStatus = STATUS_BY_STATUS[status];
  const statusEntry =
    (status === "working" && baseStatus !== undefined && thread.goal?.status === "active"
      ? { ...baseStatus, label: "Goal" }
      : baseStatus) ?? (isUnread ? DONE_STATUS : undefined);
  const recede = status === "working" || status === "waiting";
  const regenerating = thread.titleRegeneration != null;

  // The snooze gate only changes at the queued-turn grace expiry, so wake just past it.
  const snoozeGateExpiryMs = context.snoozeSupported
    ? resolveThreadListV2SnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  const snoozeGateNow = new Date(
    useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1),
  ).toISOString();
  const swipeActions = resolveThreadListV2SwipeActions({
    variant,
    settlementSupported: context.settlementSupported,
    snoozeSupported: context.snoozeSupported,
    snoozable: canSnooze(thread, { now: snoozeGateNow }),
    snoozed: snoozedRow,
  });
  const snoozePresets = resolveThreadListV2SnoozePresets({
    secondary: swipeActions.secondary,
    now: item.snoozePresetMinute ?? snoozeGateNow,
    presets: context.snoozePresets,
  });
  const snoozeEntries: MenuEntry[] = [
    ...snoozePresets.map((preset) => ({
      id: `snooze:${preset.id}`,
      title: preset.label,
      subtitle: preset.whenLabel,
    })),
    { id: "snooze:custom", title: "Custom…" },
  ];

  const pr = threadPrBadge(thread);
  const providerDrivers = resolveThreadListV2ProviderDrivers(thread, context.providers);
  const { providerInstance } = context;
  const providerIconUrl = context.providers?.find(
    (provider) =>
      provider.instanceId ===
      (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
  )?.iconUrl;
  const providerNameLabel =
    providerInstance === null
      ? null
      : providerInstanceNameLabel({
          provider: providerInstance.driverKind,
          iconUrl: providerIconUrl,
          displayName: providerInstance.displayName,
          showBadge: providerInstance.showBadge,
        });

  const open = () => props.onOpen(thread);

  const handleAction = (id: string): void | Promise<boolean> => {
    switch (id) {
      case "new-thread-on-branch":
        beginNewChat();
        updateNewChat({
          environmentId: thread.environmentId,
          projectId: thread.projectId,
          workspaceMode: thread.worktreePath == null ? "local" : "worktree",
          baseBranch: thread.branch,
        });
        navigation.push("NewChat", undefined);
        return;
      case "copy-thread":
        copyText(
          threadChipCopyTarget(
            { environmentId: thread.environmentId, threadId: thread.id },
            thread.title,
          ).value,
        );
        return;
      case "copy-thread-id":
        copyText(thread.id);
        return;
      case "settle":
        return Actions.settleThread(thread);
      case "unsettle":
        return Actions.unsettleThread(thread);
      case "unsnooze":
        return Actions.unsnoozeThread(thread);
      case "archive":
        return Actions.archiveThread(thread);
      case "delete":
        return Actions.confirmDeleteThread(thread);
      case "pin":
        void Actions.pinThread(thread);
        return;
      case "unpin":
        void Actions.unpinThread(thread);
        return;
      case "auto-settle:enabled":
        void Actions.setThreadAutoSettle(thread, true);
        return;
      case "auto-settle:disabled":
        void Actions.setThreadAutoSettle(thread, false);
        return;
      case "move-up":
        void Actions.moveThread(thread, "up");
        return;
      case "move-down":
        void Actions.moveThread(thread, "down");
        return;
      case "rename":
        void Actions.renameThread(thread);
        return;
      case "regenerate-title":
        void Actions.regenerateThreadTitle(thread);
        return;
      case "mark-unread":
        Actions.markThreadUnread(thread);
        return;
      case "share-guest":
        navigation.push("ThreadGuestShare", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
        return;
      case "turn-into-project":
        void Actions.turnThreadIntoProject(thread);
        return;
      case "snooze:custom":
        return Actions.chooseCustomSnooze().then((snoozedUntil) =>
          snoozedUntil === undefined ? false : Actions.snoozeThread(thread, snoozedUntil),
        );
    }
    const selection = resolveThreadListV2SnoozeMenuSelection({
      event: id,
      displayedPresets: snoozePresets,
      now: new Date(),
      presets: context.snoozePresets,
    });
    if (selection._tag === "selected") {
      return Actions.snoozeThread(thread, selection.preset.snoozedUntil);
    }
    if (selection._tag === "expired") {
      alert("Could not snooze thread", "That snooze time has passed. Choose another time.");
      return Promise.resolve(false);
    }
  };

  const menu = threadRowMenu({
    thread,
    variant,
    snoozed: snoozedRow,
    context,
    regenerating,
    snoozeSecondary: swipeActions.secondary === "snooze",
    snoozeEntries,
    canMoveUp: item.canMoveUp,
    canMoveDown: item.canMoveDown,
    canShareWithGuest,
    canTurnIntoProject,
  });
  const menuItems = triageOnly ? filterMenu(menu, (id) => TRIAGE_ACTION_IDS.has(id)) : menu;

  const primary = PRIMARY_SWIPE[swipeActions.primary];
  const swipe: SwipeActionSpec[] = [
    {
      id: swipeActions.primary,
      title: primary.label,
      accessibilityLabel: primary.accessibilityLabel(thread.title),
      systemImage: primary.icon,
      tone: "primary",
    },
    ...(swipeActions.secondary === "snooze"
      ? [
          {
            id: "snooze",
            title: "Snooze",
            accessibilityLabel: `Choose when to snooze ${thread.title}`,
            systemImage: "clock",
            tone: "secondary" as const,
            menu: { title: "Snooze until", items: snoozeEntries },
          },
        ]
      : []),
  ];
  const canSwipe = canOperate || (triageOnly && TRIAGE_ACTION_IDS.has(swipeActions.primary));

  const projectTitle = project?.title ?? "";
  const body =
    variant === "card" ? (
      <View layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 10, paddingBottom: 10 }}>
        <View style={{ opacity: recede ? 0.55 : 1 }}>
          <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            {project === null ? null : (
              <View layout={{ height: TITLE_LINE_HEIGHT, justifyContent: "center" }}>
                <ProjectFavicon
                  environmentId={thread.environmentId}
                  projectTitle={projectTitle}
                  workspaceRoot={project.workspaceRoot}
                  faviconPath={project.faviconPath}
                  projectIcon={project.projectIcon}
                  size={PROJECT_ICON_SIZE}
                />
              </View>
            )}
            <View layout={{ flex: 1 }} style={{ opacity: regenerating ? 0.55 : 1 }}>
              <Text
                fontSize={16}
                lineHeight={TITLE_LINE_HEIGHT}
                fontWeight={recede ? "regular" : "medium"}
                color={theme.foreground}
                numberOfLines={2}
              >
                {thread.title}
              </Text>
            </View>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                minHeight: TITLE_LINE_HEIGHT,
              }}
            >
              {item.hasQueuedMessages ? (
                <Icon name="tray.and.arrow.up" size={12} color={theme.muted} />
              ) : null}
              {item.item.pinned ? <Icon name="pin" size={11} color={theme.muted} /> : null}
              {showsWoke ? (
                <Pressable
                  onPress={() => Actions.acknowledgeWoke(thread, item.item.wokeAt ?? "")}
                  layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Icon name="bell.badge" size={13} color={theme.warningForeground} />
                  <Text fontSize={13} fontWeight="bold" color={theme.warningForeground}>
                    Woke
                  </Text>
                </Pressable>
              ) : statusEntry !== undefined ? (
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Icon name={statusEntry.icon} size={13} color={statusEntry.color(theme)} />
                  {statusEntry.label === null ? null : (
                    <Text fontSize={13} fontWeight="bold" color={statusEntry.color(theme)}>
                      {statusEntry.label}
                    </Text>
                  )}
                  {status === "working" || status === "waiting" ? (
                    <Duration
                      environmentId={thread.environmentId}
                      startedAt={
                        status === "working"
                          ? resolveThreadWorkingStartedAt(thread)
                          : (thread.latestRun?.completedAt ?? null)
                      }
                      color={statusEntry.color(theme)}
                    />
                  ) : null}
                </View>
              ) : (
                <Text fontSize={13} color={theme.tertiary}>
                  {item.timeLabel}
                </Text>
              )}
            </View>
          </View>
          {context.searchMatch === undefined ? null : (
            <View layout={{ marginTop: 4, paddingLeft: project === null ? 0 : TITLE_INSET }}>
              <SearchMatchExcerpt
                match={context.searchMatch}
                query={context.searchQuery}
                fontSize={13}
              />
            </View>
          )}
          <View
            layout={{
              marginTop: 4,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingLeft: project === null ? 0 : TITLE_INSET,
            }}
          >
            {(rawStatus === "failed" || rawStatus === "limited") && thread.runtime?.lastError ? (
              <Text
                fontSize={13}
                color={status === "limited" ? theme.warningForeground : theme.danger}
                numberOfLines={1}
                layout={{ flex: 1 }}
              >
                {thread.runtime.lastError}
              </Text>
            ) : context.environmentLabel !== null ? (
              <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}>
                {context.machine === undefined ? null : (
                  <Icon
                    name={ENVIRONMENT_MACHINE_SYMBOLS[context.machine]}
                    size={13}
                    color={theme.tertiary}
                  />
                )}
                <Text
                  fontSize={13}
                  color={theme.tertiary}
                  numberOfLines={1}
                  layout={{ flexShrink: 1 }}
                >
                  {context.environmentLabel}
                </Text>
              </View>
            ) : (
              <View layout={{ flex: 1 }} />
            )}
            {pr === null ? null : (
              <Pressable
                onPress={() =>
                  pr.opensList
                    ? navigation.push("ThreadPullRequests", {
                        environmentId: thread.environmentId,
                        threadId: thread.id,
                      })
                    : navigation.push("PullRequest", {
                        environmentId: thread.environmentId,
                        projectId: thread.projectId,
                        host: pr.host,
                        repository: pr.repository,
                        number: pr.number,
                        title: pr.title,
                      })
                }
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  margin: -10,
                  padding: 10,
                }}
              >
                <Icon name={pr.icon} size={12} color={prColor(theme, pr)} />
                <Text fontSize={13} color={prColor(theme, pr)}>
                  {pr.label}
                </Text>
              </Pressable>
            )}
            {providerInstance === null ? null : (
              <View layout={{ flexDirection: "row", alignItems: "center" }}>
                {providerDrivers.slice(0, -1).map((driver, index) => (
                  <View
                    // Provider history can repeat a driver; these icons hold no state.
                    // oxlint-disable-next-line react/no-array-index-key
                    key={`${driver}:${index}`}
                    layout={{ marginRight: -4 }}
                    style={{ opacity: 0.3 }}
                  >
                    <ProviderIcon driver={driver} size={12} />
                  </View>
                ))}
                <ProviderInstanceIcon
                  driver={providerInstance.driverKind}
                  size={14}
                  iconUrl={providerIconUrl}
                  displayName={providerInstance.displayName}
                  accentColor={providerInstance.accentColor}
                  showBadge={providerInstance.showBadge}
                />
                {providerNameLabel === null ? null : (
                  <Text
                    fontSize={12}
                    color={theme.tertiary}
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    layout={{ marginLeft: 6, maxWidth: 140 }}
                  >
                    {providerNameLabel}
                  </Text>
                )}
              </View>
            )}
          </View>
        </View>
      </View>
    ) : (
      <View
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 20,
          paddingRight: 20,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        {project === null ? null : (
          <View style={{ opacity: 0.4 }}>
            <ProjectFavicon
              environmentId={thread.environmentId}
              projectTitle={projectTitle}
              workspaceRoot={project.workspaceRoot}
              faviconPath={project.faviconPath}
              projectIcon={project.projectIcon}
              size={PROJECT_ICON_SIZE}
            />
          </View>
        )}
        <View layout={{ flex: 1 }}>
          <View style={{ opacity: regenerating ? 0.55 : 1 }}>
            <Text
              fontSize={16}
              lineHeight={TITLE_LINE_HEIGHT}
              color={theme.muted}
              numberOfLines={1}
            >
              {thread.title}
            </Text>
          </View>
          {context.searchMatch === undefined ? null : (
            <SearchMatchExcerpt
              match={context.searchMatch}
              query={context.searchQuery}
              fontSize={13}
            />
          )}
        </View>
        {item.hasQueuedMessages ? (
          <Icon name="tray.and.arrow.up" size={12} color={theme.muted} />
        ) : null}
        <Text fontSize={14} color={snoozedRow ? theme.muted : theme.tertiary}>
          {snoozedRow && item.snoozeWakeLabelText !== undefined
            ? item.snoozeWakeLabelText
            : item.timeLabel}
        </Text>
      </View>
    );

  const row = (
    <Pressable
      onPress={() => {
        const release = warmThread({ environmentId: thread.environmentId, threadId: thread.id });
        open();
        // The thread screen's readers hold the subscription by then.
        setTimeout(release, 1000);
      }}
      style={{ background: theme.screen }}
    >
      {body}
      {variant === "card" && item.showTrailingDivider ? (
        <View layout={{ height: 1, marginLeft: 20 }} style={{ background: theme.borderSubtle }} />
      ) : null}
    </Pressable>
  );

  const withMenu = (
    <ContextMenu items={menuItems} onSelect={(id) => void handleAction(id)}>
      {row}
    </ContextMenu>
  );
  if (!canSwipe) return withMenu;
  return (
    <SwipeActions
      actions={swipe}
      compact={variant === "slim"}
      resetKey={`${thread.environmentId}:${thread.id}:${variant}:${snoozedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}`}
      background={theme.screen}
      onAction={handleAction}
    >
      {withMenu}
    </SwipeActions>
  );
}

const PRIMARY_SWIPE = {
  archive: {
    label: "Archive",
    icon: "archivebox",
    accessibilityLabel: (title: string) => `Archive ${title}`,
  },
  unsnooze: {
    label: "Wake",
    icon: "clock",
    accessibilityLabel: (title: string) => `Wake ${title} now`,
  },
  unsettle: {
    label: "Un-settle",
    icon: "arrow.uturn.backward",
    accessibilityLabel: (title: string) => `Un-settle ${title}`,
  },
  settle: {
    label: "Settle",
    icon: "checkmark",
    accessibilityLabel: (title: string) => `Settle ${title}`,
  },
} as const;

function prColor(theme: Theme, pr: NonNullable<ReturnType<typeof threadPrBadge>>) {
  if (pr.state === null || pr.isDraft) return theme.muted;
  return pr.state === "open" ? theme.online : pr.state === "closed" ? theme.closed : theme.merged;
}

const DELETE: RowMenuAction = { id: "delete", title: "Delete", image: "trash", destructive: true };
const ARCHIVE: RowMenuAction = { id: "archive", title: "Archive", image: "archivebox" };

/** apps/mobile's row menu, nested the way it nests it on iOS. */
function threadRowMenu(input: {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  readonly snoozed: boolean;
  readonly context: ThreadRowContext;
  readonly regenerating: boolean;
  readonly snoozeSecondary: boolean;
  readonly snoozeEntries: ReadonlyArray<MenuEntry>;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly canShareWithGuest: boolean;
  readonly canTurnIntoProject: boolean;
}): MenuEntry[] {
  const { thread, context } = input;
  const direct: RowMenuAction[] = [
    ...(thread.branch
      ? [{ id: "new-thread-on-branch", title: "New thread on branch", image: "square.and.pencil" }]
      : []),
    { id: "copy-thread", title: "Copy thread", image: "text.bubble" },
    { id: "copy-thread-id", title: "Copy thread ID", image: "doc.on.doc" },
    ...(input.canShareWithGuest
      ? [{ id: "share-guest", title: "Share with guest", image: "person.badge.plus" }]
      : []),
  ];
  const reorder: RowMenuAction[] = context.reorderSupported
    ? [
        { id: "move-up", title: "Move up", image: "arrow.up", disabled: !input.canMoveUp },
        { id: "move-down", title: "Move down", image: "arrow.down", disabled: !input.canMoveDown },
      ]
    : [];
  const pin: RowMenuAction[] = context.pinningSupported
    ? [
        thread.pinnedAt != null
          ? { id: "unpin", title: "Unpin", image: "pin.slash" }
          : { id: "pin", title: "Pin", image: "pin" },
      ]
    : [];
  const autoSettle: RowMenuAction[] = context.autoSettleOptOutSupported
    ? [
        {
          id: "auto-settle",
          title: "Auto-settle behavior",
          image: "timer",
          subactions: [
            {
              id: "auto-settle:enabled",
              title: "Follow settings",
              on: thread.autoSettleDisabledAt == null,
            },
            { id: "auto-settle:disabled", title: "Never", on: thread.autoSettleDisabledAt != null },
          ],
        },
      ]
    : [];
  const title: RowMenuAction[] = [
    { id: "rename", title: "Rename", image: "square.and.pencil" },
    ...(context.titleRegenerationSupported
      ? [
          {
            id: "regenerate-title",
            title: input.regenerating ? "Regenerating…" : "Regenerate title",
            image: "arrow.clockwise",
            disabled: input.regenerating,
          },
        ]
      : []),
    ...(thread.latestRun?.completedAt != null && threadRuntimeCanArchive(thread.runtime)
      ? [{ id: "mark-unread", title: "Mark unread", image: "envelope.badge" }]
      : []),
    ...(input.canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            title: "Turn into project",
            image: "folder.badge.plus",
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
        ]
      : []),
  ];
  const layout = (
    parts: Omit<Parameters<typeof layoutThreadListV2RowMenuActions<RowMenuAction>>[0], "nested">,
  ) => layoutThreadListV2RowMenuActions<RowMenuAction>({ nested: true, ...parts }).map(toMenuEntry);
  if (input.snoozed) {
    return layout({
      direct: [...direct, { id: "unsnooze", title: "Wake thread", image: "clock" }],
      reorder: [],
      pin: [],
      secondary: [...title, ...autoSettle, ARCHIVE, DELETE],
    });
  }
  if (!context.settlementSupported) {
    return layout({ direct: [...direct, ARCHIVE], reorder, pin, secondary: [...title, DELETE] });
  }
  if (input.variant === "slim") {
    return layout({
      direct: [...direct, { id: "unsettle", title: "Un-settle", image: "arrow.uturn.backward" }],
      reorder: [],
      pin,
      secondary: [...title, ...autoSettle, ARCHIVE, DELETE],
    });
  }
  const snooze = input.snoozeSecondary
    ? [{ id: "snooze", title: "Snooze", image: "clock" } satisfies RowMenuAction]
    : [];
  const entries = layout({
    direct: [...direct, { id: "settle", title: "Settle", image: "checkmark" }, ...snooze],
    reorder,
    pin,
    secondary: [...title, ...autoSettle, ARCHIVE, DELETE],
  });
  // The snooze submenu lists the same choices as the swipe's.
  return entries.map((entry) =>
    entry.id === "snooze" ? { ...entry, children: input.snoozeEntries } : entry,
  );
}
