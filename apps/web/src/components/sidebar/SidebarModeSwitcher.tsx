import { useAtomValue } from "@effect/atom-react";
import { useActiveBotRoute } from "../bots/botPresentation";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { botsEnvironment } from "~/state/bots";
import { environmentPresentations, environmentSummaries } from "~/state/presentation";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { teamRelayBotState } from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useUiStateStore } from "~/uiStateStore";
import { isRelayAdminRole } from "../comms/comms.logic";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { unreadOf } from "../teamRelay/teamRelayChat.logic";
import { usePingMutedCount } from "../teamRelay/usePingSidebar";
import { useSharedThreadRows } from "../sharedThread/useSharedThreadRows";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useExtensionModeLabel } from "../../extensions/ExtensionSidebar";
import { APP_SECTIONS, type AppSection } from "./mainAppLocation";

export interface SidebarModeSwitcherProps {
  readonly mode: AppSection;
  readonly openWorkspaceSections: ReadonlySet<AppSection>;
  readonly codeThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly botThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThreadKey: string | null;
  readonly onModeChange: (mode: AppSection) => void;
}

function ActiveWorkspaceBar() {
  return (
    <span
      aria-hidden
      data-active-workspace-indicator=""
      className="pointer-events-none absolute bottom-0.5 left-1/2 h-0.5 w-5 -translate-x-1/2 rounded-full bg-foreground/45"
    />
  );
}

export function CodeSwitcherBadge({
  threads,
  activeThreadKey,
  hidden,
}: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThreadKey: string | null;
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const { rows: sharedRows } = useSharedThreadRows();
  if (hidden) return null;

  let hasActivity = sharedRows.some((row) => row.unread);
  for (const shell of threads) {
    const key = scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id));
    if (key === activeThreadKey) continue;
    if (
      shell.hasPendingApprovals ||
      shell.hasPendingUserInput ||
      shell.pendingSubagentRequest === "approval" ||
      shell.pendingSubagentRequest === "user_input"
    ) {
      hasActivity = true;
      break;
    }
    const lastVisitedAt = resolveThreadLastVisitedAt(
      shell.lastVisitedAt,
      localLastVisitedAtById[key],
    );
    if (hasUnseenCompletion({ ...shell, lastVisitedAt })) {
      hasActivity = true;
      break;
    }
  }
  if (!hasActivity) return null;

  return (
    <span
      aria-label={gt`Agent threads have updates`}
      data-switcher-badge="code"
      className="size-1.5 shrink-0 rounded-full bg-info"
    />
  );
}

export function MessagingSwitcherBadge({ hidden }: { readonly hidden: boolean }) {
  const gt = useGT();
  const messages = useMessages();
  const environmentId = useTeamRelayChatEnvironmentId();
  const status = useEnvironmentQuery(
    environmentId === null ? null : teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const connected = environmentId !== null && status.data?.state === "connected";
  const overview = useEnvironmentQuery(
    connected ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
    messages,
  );
  const live = useEnvironmentQuery(
    connected
      ? teamRelayEnvironment.chatLive({ environmentId, input: { conversation: null } })
      : null,
  );
  const mutedCount = usePingMutedCount(environmentId);

  if (hidden || !connected || overview.data === null) return null;
  const pings = live.data?.pings ?? {};
  let totalUnread = 0;
  let hasUrgent = false;
  let hasDot = false;

  for (const channel of overview.data.channels) {
    // Shared threads count on the Threads tab, where they are listed.
    if (!channel.member || channel.archived || channel.kind === "t3_thread") continue;
    const key = `g:${channel.groupId}`;
    const unread = mutedCount(key, unreadOf(channel, pings[key], false));
    totalUnread += unread.count;
    if (unread.mentions > 0 || (channel.kind === "dm" && (unread.count > 0 || unread.dot))) {
      hasUrgent = true;
    }
    if (unread.dot) hasDot = true;
  }
  for (const peer of overview.data.confidentialPeers) {
    const key = `c:${peer.peer}`;
    const unread = mutedCount(
      key,
      unreadOf({ lastActivityAt: peer.lastActivityAt }, pings[key], false),
    );
    if (unread.dot) {
      hasDot = true;
      hasUrgent = true;
    }
  }

  if (totalUnread > 0) {
    const capped = totalUnread > 99 ? "99+" : String(totalUnread);
    return (
      <span
        data-switcher-badge="messaging"
        aria-label={gt`${{ count: totalUnread }} unread messages`}
        className={cn(
          "pointer-events-none absolute -top-2 -right-0.5 z-10 inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums shadow-xs @min-[280px]:static @min-[280px]:h-4 @min-[280px]:min-w-4 @min-[280px]:text-2xs @min-[280px]:shadow-none",
          hasUrgent
            ? "bg-primary text-primary-foreground"
            : "border border-sidebar-border bg-sidebar-row-selected text-sidebar-foreground @min-[280px]:border-transparent @min-[280px]:bg-sidebar-foreground/10",
        )}
      >
        {capped}
      </span>
    );
  }
  if (hasDot) {
    return (
      <span
        data-switcher-badge="messaging"
        aria-label={gt`Ping has new activity`}
        className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 shrink-0 rounded-full bg-primary @min-[280px]:static"
      />
    );
  }
  return null;
}

// Match the single owner conversation each bot row can open. Older chats,
// relay conversations and routine work also appear in the shell snapshot.
const emptyBotRows = Atom.make(new Map<string, string>());
const botRowByThread = Atom.make((get) => {
  const rows = new Map<string, string>();
  const configs = get(environmentPresentations.serverConfigsAtom);
  for (const environmentId of get(environmentSummaries.connectedEnvironmentIdsAtom)) {
    if (!configs.get(environmentId)?.settings.botsEnabled) continue;
    const result = get(botsEnvironment.list({ environmentId, input: {} }));
    for (const bot of AsyncResult.getOrElse(result, () => null)?.bots ?? []) {
      if (bot.latestThreadId !== undefined) {
        rows.set(scopedThreadKey(scopeThreadRef(environmentId, bot.latestThreadId)), bot.id);
      }
    }
  }
  return rows;
});

export function BotsSwitcherBadge({
  botThreads,
  activeThreadKey,
}: {
  readonly botThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThreadKey: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const status = useEnvironmentQuery(
    relayEnvironmentId === null
      ? null
      : teamRelayEnvironment.status({ environmentId: relayEnvironmentId, input: {} }),
    messages,
  );
  const isRelayAdmin =
    relayEnvironmentId !== null &&
    status.data?.state === "connected" &&
    isRelayAdminRole(status.data.identity?.orgRole ?? null);
  const relayBots = useEnvironmentQuery(
    isRelayAdmin
      ? teamRelayEnvironment.bots({ environmentId: relayEnvironmentId, input: {} })
      : null,
    messages,
  );

  // Avoid populating the shared bot list cache before any chat exists.
  const rows = useAtomValue(botThreads.length === 0 ? emptyBotRows : botRowByThread);
  const activeBot = useActiveBotRoute();
  let hasAttention = (relayBots.data ?? []).some(
    (bot) => bot.kind === "team" && teamRelayBotState(bot) === "pending",
  );
  let hasUnread = false;

  if (!hasAttention) {
    for (const shell of botThreads) {
      const key = scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id));
      const botId = rows.get(key);
      if (botId === undefined) continue;
      if (
        shell.hasPendingApprovals ||
        shell.hasPendingUserInput ||
        shell.pendingSubagentRequest === "approval" ||
        shell.pendingSubagentRequest === "user_input"
      ) {
        hasAttention = true;
        break;
      }
      if (
        hasUnread ||
        key === activeThreadKey ||
        (activeBot?.environmentId === shell.environmentId && activeBot.botId === botId)
      )
        continue;
      const lastVisitedAt = resolveThreadLastVisitedAt(
        shell.lastVisitedAt,
        localLastVisitedAtById[key],
      );
      hasUnread = hasUnseenCompletion({ ...shell, lastVisitedAt });
    }
  }

  if (!hasAttention && !hasUnread) return null;

  return (
    <span
      data-switcher-badge="bots"
      aria-label={hasAttention ? gt`Bots need attention` : gt`Bots have unread updates`}
      className={cn("size-1.5 shrink-0 rounded-full", hasAttention ? "bg-warning" : "bg-info")}
    />
  );
}

/**
 * Zone 2 on phones: Threads | Ping | Bots. Wide screens use the HubRail.
 * Clicking switches only the sidebar lens without navigating the main workspace or stealing focus.
 */
export function SidebarModeSwitcher({
  mode,
  openWorkspaceSections,
  codeThreads,
  botThreads,
  activeThreadKey,
  onModeChange,
}: SidebarModeSwitcherProps) {
  const gt = useGT();
  const openInWorkspaceLabel = gt`Open in a pane`;

  const handleValueChange = (next: ReadonlyArray<string>) => {
    const nextMode = APP_SECTIONS.find((section) => section === next[0]);
    if (nextMode !== undefined && nextMode !== mode) {
      onModeChange(nextMode);
    }
  };

  // Prevent mouse clicks from stealing focus from an active composer or terminal.
  const preserveMainFocus = (event: React.MouseEvent) => {
    event.preventDefault();
  };

  const showCodeBar = openWorkspaceSections.has("code") && mode !== "code";
  const showMessagingBar = openWorkspaceSections.has("messaging") && mode !== "messaging";
  const showBotsBar = openWorkspaceSections.has("bots") && mode !== "bots";
  const showExtensionBar = openWorkspaceSections.has("extension") && mode !== "extension";
  const extensionMode = useExtensionModeLabel();

  return (
    <div
      data-sidebar-zone="switcher"
      className="@container flex h-8 shrink-0 items-center px-(--sidebar-row-content-inset)"
    >
      {/* Fixed order for every focus, so positions match Mod+Alt+1/2/3. */}
      <ToggleGroup
        aria-label={gt`Workspace section`}
        className="w-full"
        size="segmented-sm"
        value={[mode]}
        onValueChange={handleValueChange}
      >
        <Tooltip disabled={!showCodeBar}>
          <TooltipTrigger
            // Keep the toggle slot the group styles and tests rely on.
            data-slot="toggle"
            render={
              <Toggle
                value="code"
                className="min-w-0 flex-1"
                onMouseDown={preserveMainFocus}
                aria-description={showCodeBar ? openInWorkspaceLabel : undefined}
                data-open-in-workspace={openWorkspaceSections.has("code") ? "true" : undefined}
              >
                <span className="truncate">
                  <T>Threads</T>
                </span>
                <CodeSwitcherBadge
                  threads={codeThreads}
                  activeThreadKey={activeThreadKey}
                  hidden={mode === "code"}
                />
                {showCodeBar ? <ActiveWorkspaceBar /> : null}
              </Toggle>
            }
          />
          <TooltipPopup side="bottom">{openInWorkspaceLabel}</TooltipPopup>
        </Tooltip>
        <Tooltip disabled={!showMessagingBar}>
          <TooltipTrigger
            // Keep the toggle slot the group styles and tests rely on.
            data-slot="toggle"
            render={
              <Toggle
                value="messaging"
                className="min-w-0 flex-1"
                onMouseDown={preserveMainFocus}
                aria-description={showMessagingBar ? openInWorkspaceLabel : undefined}
                data-open-in-workspace={openWorkspaceSections.has("messaging") ? "true" : undefined}
              >
                <span className="truncate">
                  <T>Ping</T>
                </span>
                <MessagingSwitcherBadge hidden={mode === "messaging"} />
                {showMessagingBar ? <ActiveWorkspaceBar /> : null}
              </Toggle>
            }
          />
          <TooltipPopup side="bottom">{openInWorkspaceLabel}</TooltipPopup>
        </Tooltip>
        <Tooltip disabled={!showBotsBar}>
          <TooltipTrigger
            // Keep the toggle slot the group styles and tests rely on.
            data-slot="toggle"
            render={
              <Toggle
                value="bots"
                className="min-w-0 flex-1"
                onMouseDown={preserveMainFocus}
                aria-description={showBotsBar ? openInWorkspaceLabel : undefined}
                data-open-in-workspace={openWorkspaceSections.has("bots") ? "true" : undefined}
              >
                <span className="truncate">
                  <T>Bots</T>
                </span>
                <BotsSwitcherBadge botThreads={botThreads} activeThreadKey={activeThreadKey} />
                {showBotsBar ? <ActiveWorkspaceBar /> : null}
              </Toggle>
            }
          />
          <TooltipPopup side="bottom">{openInWorkspaceLabel}</TooltipPopup>
        </Tooltip>
        {extensionMode === null ? null : (
          <Tooltip disabled={!showExtensionBar}>
            <TooltipTrigger
              // Keep the toggle slot the group styles and tests rely on.
              data-slot="toggle"
              render={
                <Toggle
                  value="extension"
                  className="min-w-0 flex-1"
                  onMouseDown={preserveMainFocus}
                  aria-description={showExtensionBar ? openInWorkspaceLabel : undefined}
                  data-open-in-workspace={
                    openWorkspaceSections.has("extension") ? "true" : undefined
                  }
                >
                  <span className="truncate">{extensionMode}</span>
                  {showExtensionBar ? <ActiveWorkspaceBar /> : null}
                </Toggle>
              }
            />
            <TooltipPopup side="bottom">{openInWorkspaceLabel}</TooltipPopup>
          </Tooltip>
        )}
      </ToggleGroup>
    </div>
  );
}
