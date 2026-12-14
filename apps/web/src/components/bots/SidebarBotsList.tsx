import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  isSubagentShellActive,
  normalizeSubagentStatus,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { formatModelSlugName } from "@t3tools/shared/model";
import {
  teamRelayBotState,
  teamRelayConversationKey,
  type Bot,
  type BotId,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type TeamRelayBot,
} from "@t3tools/contracts";
import { Link, useMatches, useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleDashedIcon,
  CircleIcon,
  GitForkIcon,
  MessageCircleQuestionIcon,
  PlusIcon,
  ShieldQuestionIcon,
  SquarePenIcon,
  UsersIcon,
} from "lucide-react";
import type { CSSProperties } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { getClientSettings } from "~/hooks/useSettings";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { shouldShowInstanceBadge } from "~/providerInstances";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { botsEnvironment } from "~/state/bots";
import {
  useDescendantSubagentShells,
  useHiddenThreadKeys,
  useQuietThreadShell,
} from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTime } from "~/timestampFormat";
import { useAtomCommand } from "~/state/use-atom-command";
import { useUiStateStore } from "~/uiStateStore";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import {
  handleSplitAltClick,
  handleSplitAuxClick,
  handleSplitKeyDown,
  openTargetBeside,
  showSplitContextMenu,
} from "../split/openInSplit";
import { splitDragSourceProps } from "../split/useSplitDrag";
import type { PaneTarget } from "../split/paneTargets";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SidebarSearchRow } from "../sidebar/SidebarSearchRow";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { sidebarCardHeightRem, type SidebarProviderEntry } from "../sidebar/SidebarThreadRow";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import {
  BotAvatar,
  botPreviewText,
  buildBotRouteParams,
  type BotSpriteState,
} from "./botPresentation";

export function SidebarBotsHeader({
  searchQuery,
  onSearchQueryChange,
  onNewBot,
  onSearchEnter,
}: {
  readonly searchQuery: string;
  readonly onSearchQueryChange: (value: string) => void;
  readonly onNewBot: () => void;
  readonly onSearchEnter?: (options?: { readonly split?: "right" | "bottom" }) => void;
}) {
  const gt = useGT();
  return (
    <SidebarSearchRow
      value={searchQuery}
      onChange={onSearchQueryChange}
      onKeyDown={(event) => {
        if (event.key === "Enter" && onSearchEnter) {
          event.preventDefault();
          onSearchEnter(event.altKey ? { split: event.shiftKey ? "bottom" : "right" } : undefined);
        }
      }}
      placeholder={gt({ context: "search bots placeholder" })`Search bots`}
      ariaLabel={gt`Search bots`}
      clearAriaLabel={gt`Clear bot search`}
      actions={
        <SidebarHeaderIconButton label={gt`New bot`} onClick={onNewBot}>
          <SquarePenIcon />
        </SidebarHeaderIconButton>
      }
    />
  );
}

/** Grok-Bot-inspired bot list rendered inside T3 Code's native sidebar. */
export function SidebarBotsList({
  environmentIds,
  environmentLabelById,
  environmentMachineById,
  providerEntriesByEnvironment,
  searchQuery,
  onNewBot,
}: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, SidebarProviderEntry>
  >;
  readonly searchQuery: string;
  readonly onNewBot: () => void;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const activeRoute = useMatches({
    select: (matches) => {
      for (let index = matches.length - 1; index >= 0; index -= 1) {
        const params = matches[index]?.params as
          | { readonly environmentId?: string; readonly botId?: string }
          | undefined;
        if (params?.environmentId && params.botId) {
          return {
            environmentId: params.environmentId as EnvironmentId,
            botId: params.botId as BotId,
          };
        }
      }
      return null;
    },
  });
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const showEnvironmentLabels = environmentIds.length > 1;
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <div className="flex flex-1 flex-col gap-3">
      {environmentIds.map((environmentId) => (
        <EnvironmentBotsList
          key={environmentId}
          environmentId={environmentId}
          environmentLabel={environmentLabelById.get(environmentId) ?? null}
          showEnvironmentHeader={showEnvironmentLabels}
          environmentMachine={environmentMachineById.get(environmentId) ?? "server"}
          providerEntryByInstanceId={
            providerEntriesByEnvironment.get(environmentId) ?? EMPTY_PROVIDER_ENTRIES
          }
          activeBotId={activeRoute?.environmentId === environmentId ? activeRoute.botId : null}
          searchQuery={searchQuery}
          onSelect={closeMobile}
          onNewBot={onNewBot}
        />
      ))}
      {relayEnvironmentId !== null ? (
        <OrgRelayBotsSection
          environmentId={relayEnvironmentId}
          searchQuery={searchQuery}
          onSelect={closeMobile}
        />
      ) : null}
    </div>
  );
}

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

function EnvironmentBotsList({
  environmentId,
  environmentLabel,
  showEnvironmentHeader,
  environmentMachine,
  providerEntryByInstanceId,
  activeBotId,
  searchQuery,
  onSelect,
  onNewBot,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly showEnvironmentHeader: boolean;
  readonly environmentMachine: EnvironmentMachineKind;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly activeBotId: BotId | null;
  readonly searchQuery: string;
  readonly onSelect: () => void;
  readonly onNewBot: () => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(botsEnvironment.list({ environmentId, input: {} }));
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const bots = query.data?.bots ?? [];
  // One live subscription per environment, shared by every row, for routines running now.
  const tasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const runningRoutineTitleByBotId = new Map<BotId, string>();
  if (AsyncResult.isSuccess(tasksResult)) {
    for (const task of tasksResult.value.tasks) {
      if (task.botId !== undefined && task.lastRunStatus === "running") {
        runningRoutineTitleByBotId.set(task.botId, task.title);
      }
    }
  }
  const filtered =
    normalizedQuery === ""
      ? bots
      : bots.filter(
          (bot) =>
            bot.name.toLowerCase().includes(normalizedQuery) ||
            bot.instructions.toLowerCase().includes(normalizedQuery) ||
            bot.modelSelection.model.toLowerCase().includes(normalizedQuery),
        );

  return (
    <div className="flex flex-col gap-0.5">
      {showEnvironmentHeader && environmentLabel ? (
        <p className="px-2 pt-1 pb-0.5 text-2xs font-medium tracking-wide text-sidebar-muted-foreground uppercase">
          {environmentLabel}
        </p>
      ) : null}
      {query.data === null && query.isPending ? (
        <div className="grid gap-1.5 px-2 py-1">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : query.data === null ? (
        <p className="px-2 py-3 text-xs text-sidebar-muted-foreground">
          {query.error ?? gt`Could not load bots`}
        </p>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
          <span>{normalizedQuery === "" ? <T>No bots yet</T> : <T>No matching bots</T>}</span>
          {normalizedQuery === "" ? (
            <button
              type="button"
              onClick={onNewBot}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            >
              <PlusIcon className="-mx-0.5 size-3" />
              <T>New bot</T>
            </button>
          ) : null}
        </div>
      ) : (
        <ul className="flex flex-col gap-0.5" role="list" aria-label={gt`Bots`}>
          {filtered.map((bot) => (
            <SidebarBotRow
              key={bot.id}
              environmentId={environmentId}
              bot={bot}
              runningRoutineTitle={runningRoutineTitleByBotId.get(bot.id) ?? null}
              environmentLabel={environmentLabel ?? environmentId}
              environmentMachine={environmentMachine}
              providerEntryByInstanceId={providerEntryByInstanceId}
              isActive={activeBotId === bot.id}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function SidebarBotRow({
  environmentId,
  bot,
  runningRoutineTitle,
  environmentLabel,
  environmentMachine,
  providerEntryByInstanceId,
  isActive,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly runningRoutineTitle: string | null;
  readonly environmentLabel: string;
  readonly environmentMachine: EnvironmentMachineKind;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly isActive: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const threadRef =
    bot.latestThreadId === undefined ? null : scopeThreadRef(environmentId, bot.latestThreadId);
  const threadShell = useQuietThreadShell(threadRef);
  const descendantSubagents = useDescendantSubagentShells(threadRef);
  const hiddenThreadKeys = useHiddenThreadKeys();
  const activeRightPanelSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, threadRef),
  );
  const threadKey = threadRef === null ? null : scopedThreadKey(threadRef);
  const botKey = `${environmentId}:${bot.id}`;
  const localLastVisitedAt = useUiStateStore((store) =>
    threadKey === null ? undefined : store.threadLastVisitedAtById[threadKey],
  );
  const lastVisitedAt =
    threadShell === null
      ? undefined
      : resolveThreadLastVisitedAt(threadShell.lastVisitedAt, localLastVisitedAt);
  const subagentsExpanded = useUiStateStore(
    (store) => store.botSubagentsExpandedByKey[botKey] ?? true,
  );
  const setBotSubagentsExpanded = useUiStateStore((store) => store.setBotSubagentsExpanded);
  const working = threadShell !== null && isThreadWorking(threadShell);
  const unread =
    threadShell !== null && !isActive && hasUnseenCompletion({ ...threadShell, lastVisitedAt });
  const activityTimestamp =
    (threadShell === null ? null : resolveThreadActivityTimestamp(threadShell)) ?? bot.updatedAt;

  const delegatedChildren = descendantSubagents
    .filter(
      (child) =>
        child.deletedAt === null &&
        child.archivedAt === null &&
        !hiddenThreadKeys.has(scopedThreadKey(scopeThreadRef(environmentId, child.id))),
    )
    .toSorted((left, right) => {
      const leftActive = isSubagentShellActive(left);
      const rightActive = isSubagentShellActive(right);
      if (leftActive !== rightActive) return leftActive ? -1 : 1;
      return DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
    });
  const activeDelegatedCount = delegatedChildren.filter((child) =>
    isSubagentShellActive(child),
  ).length;
  const subagentsNeedAttention = delegatedChildren.some((child) => subagentRequest(child) !== null);
  const visibleDelegatedChildren = delegatedChildren.slice(
    0,
    Math.max(activeDelegatedCount, MAX_VISIBLE_BOT_SUBAGENTS),
  );
  const hiddenDelegatedCount = delegatedChildren.length - visibleDelegatedChildren.length;
  const activeSubagentThreadId =
    isActive && activeRightPanelSurface?.kind === "thread"
      ? activeRightPanelSurface.threadId
      : null;
  const hasDelegatedChildren = threadRef !== null && delegatedChildren.length > 0;

  const startingLabel = threadShell?.latestRun?.providerStartingLabelMsg;
  const goalObjective = threadShell?.goal?.objective.trim() ?? "";
  const lastError = threadShell?.runtime?.lastError ?? null;
  const threadTitle = threadShell?.title.trim() ?? "";
  // The server keeps a bot thread's title on what the bot is doing (BotActivity).
  const activityTitle =
    threadTitle !== "" && threadTitle !== bot.name && threadTitle !== "New thread"
      ? threadTitle
      : null;
  const activity = threadShell?.hasPendingApprovals
    ? gt`Waiting for approval`
    : threadShell?.hasPendingUserInput
      ? gt`Waiting for input`
      : startingLabel !== undefined
        ? messages(startingLabel)
        : goalObjective !== ""
          ? goalObjective
          : runningRoutineTitle !== null
            ? runningRoutineTitle
            : !working && lastError !== null
              ? threadShell?.runtime?.lastErrorClass === "usage_limit"
                ? gt`Usage limit reached`
                : gt`Error occurred`
              : activityTitle !== null
                ? activityTitle
                : working
                  ? gt({ context: "bot activity" })`Working…`
                  : botPreviewText(bot);

  const avatarState: BotSpriteState = !bot.enabled
    ? "off"
    : working || runningRoutineTitle !== null
      ? "working"
      : unread || threadShell?.hasPendingApprovals || threadShell?.hasPendingUserInput
        ? "ready"
        : "idle";

  const status = !bot.enabled ? (
    <span>
      <T>Off</T>
    </span>
  ) : threadShell?.hasPendingApprovals ? (
    <span className="inline-flex items-center gap-1 font-medium text-warning-foreground">
      <ShieldQuestionIcon aria-hidden className="size-4 shrink-0" />
      {gt({ context: "bot status: needs approval" })`Approval`}
    </span>
  ) : threadShell?.hasPendingUserInput ? (
    <span className="inline-flex items-center gap-1 font-medium text-warning-foreground">
      <MessageCircleQuestionIcon aria-hidden className="size-4 shrink-0" />
      {gt({ context: "bot status: needs user input" })`Input`}
    </span>
  ) : working || runningRoutineTitle !== null ? (
    <span className="inline-flex items-center gap-1 font-medium text-info-foreground">
      <CircleDashedIcon aria-hidden className="size-4 shrink-0" />
      {gt({ context: "bot status" })`Working`}
    </span>
  ) : unread ? (
    <>
      <span className="inline-flex items-center gap-1 font-medium text-info-foreground">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-info" />
        <T context="bot status: unread message ready">Ready</T>
      </span>
      <BotRelativeTime timestamp={activityTimestamp} />
    </>
  ) : (
    <BotRelativeTime timestamp={activityTimestamp} />
  );

  const providerEntry = providerEntryByInstanceId.get(bot.modelSelection.instanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === bot.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : formatModelSlugName(bot.modelSelection.model);
  const modelTooltip =
    showInstanceBadge && providerEntry
      ? `${modelLabel} · ${providerEntry.displayName}`
      : modelLabel;

  const splitTarget: PaneTarget = {
    kind: "bot-hub",
    scope: "local",
    environmentId,
    botId: bot.id,
  };

  return (
    <SidebarMenuItem>
      <div
        className={cn(
          "group/sidebar-row relative w-full overflow-hidden rounded-md",
          isActive
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : unread
              ? "bg-info/8 text-sidebar-foreground ring-1 ring-inset ring-info/25 hover:bg-info/12"
              : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
      >
        <Link
          to="/bots/$environmentId/$botId"
          params={buildBotRouteParams(environmentId, bot.id)}
          data-sidebar-row={`bot:${environmentId}:${bot.id}`}
          {...splitDragSourceProps({ kind: "target", target: splitTarget, title: bot.name })}
          onClick={(event) => {
            if (handleSplitAltClick(event, splitTarget, bot.name)) return;
            onSelect();
          }}
          onAuxClick={(event) => {
            handleSplitAuxClick(event, splitTarget, bot.name);
          }}
          onKeyDown={(event) => {
            handleSplitKeyDown(event, splitTarget, bot.name);
          }}
          onContextMenu={(event) => {
            void showSplitContextMenu(event, splitTarget, bot.name);
          }}
          className="block w-full text-left outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div
            className="h-(--sidebar-card-height) px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)"
            style={{ "--sidebar-card-height": BOT_CARD_HEIGHT } as CSSProperties}
          >
            <div className="flex h-5 min-w-0 items-center gap-1.5">
              <BotAvatar
                seed={bot.id}
                bot={bot}
                provider={providerEntry?.driverKind}
                state={avatarState}
                size="xs"
              />
              <span
                className={cn(
                  "truncate text-xs",
                  unread
                    ? "font-semibold text-sidebar-foreground"
                    : "font-medium text-secondary-label",
                )}
              >
                {bot.name}
              </span>
              {bot.kind === "team" ? (
                <UsersIcon aria-label={gt`Team bot`} className="size-3 shrink-0 text-icon-muted" />
              ) : null}
              <span className="ml-auto flex h-5 shrink-0 items-center gap-1.5 text-xs tabular-nums text-secondary-label">
                {status}
              </span>
            </div>
            <div className="mt-1 flex h-5 min-w-0 items-center gap-1.5 overflow-hidden">
              <span
                className={cn(
                  "truncate text-sm",
                  !bot.enabled
                    ? "font-medium text-sidebar-muted-foreground"
                    : unread
                      ? "font-semibold text-sidebar-foreground"
                      : "font-medium text-sidebar-foreground",
                )}
              >
                {activity}
              </span>
            </div>
            <div className="mt-0.5 flex h-4 min-w-0 items-center gap-1.5 text-xs text-secondary-label">
              <EnvironmentMachineIcon
                aria-hidden
                kind={environmentMachine}
                className="size-3.5 shrink-0 text-icon-muted"
              />
              <span className={cn("truncate", hasDelegatedChildren && "pr-12")}>
                {environmentLabel}
              </span>
              {providerEntry !== null ? (
                <SharedTooltipTrigger
                  render={<span className="ms-auto inline-flex shrink-0 items-center" />}
                  label={modelTooltip}
                  side="top"
                >
                  <ProviderInstanceIcon
                    driverKind={providerEntry.driverKind}
                    displayName={providerEntry.displayName}
                    accentColor={providerEntry.accentColor}
                    acpRegistryAgentId={providerEntry.acpRegistryAgentId}
                    acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                    showBadge={showInstanceBadge}
                    size="compact"
                    iconClassName="opacity-60"
                  />
                </SharedTooltipTrigger>
              ) : null}
            </div>
          </div>
        </Link>
        {hasDelegatedChildren ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                aria-expanded={subagentsExpanded}
                aria-label={
                  subagentsExpanded
                    ? gt`Hide subagents for ${{ name: bot.name }}`
                    : gt`Show subagents for ${{ name: bot.name }}`
                }
                onClick={() => setBotSubagentsExpanded(botKey, !subagentsExpanded)}
                className={cn(
                  "absolute bottom-(--sidebar-content-inset) z-10 inline-flex h-4 cursor-pointer items-center gap-0.5 rounded px-1 text-2xs tabular-nums text-secondary-label transition-colors hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  unread ? "hover:bg-info/16" : "hover:bg-sidebar-row-active",
                  providerEntry !== null
                    ? "right-[calc(var(--sidebar-row-content-inset)+1.35rem)]"
                    : "right-(--sidebar-row-content-inset)",
                )}
              >
                {subagentsNeedAttention ? (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                ) : activeDelegatedCount > 0 ? (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
                ) : null}
                <GitForkIcon aria-hidden className="size-3 shrink-0" />
                <span>{delegatedChildren.length}</span>
                <ChevronDownIcon
                  aria-hidden
                  className={cn(
                    "size-3 shrink-0 transition-transform",
                    !subagentsExpanded && "-rotate-90",
                  )}
                />
              </button>
            }
            label={subagentsExpanded ? gt`Hide subagents` : gt`Show subagents`}
            side="top"
          />
        ) : null}
      </div>
      {hasDelegatedChildren && subagentsExpanded && visibleDelegatedChildren.length > 0 ? (
        <ul
          aria-label={gt`Delegated tasks for ${{ name: bot.name }}`}
          className="mt-0.5 ml-3.5 flex flex-col gap-0.5 border-l border-sidebar-border/70 pl-2"
        >
          {visibleDelegatedChildren.map((child) => (
            <SidebarBotSubagentRow
              key={child.id}
              environmentId={environmentId}
              botId={bot.id}
              parentThreadRef={threadRef}
              child={child}
              providerEntryByInstanceId={providerEntryByInstanceId}
              isBotActive={isActive}
              isSelected={activeSubagentThreadId === child.id}
              onSelect={onSelect}
            />
          ))}
          {hiddenDelegatedCount > 0 ? (
            <li className="list-none">
              <button
                type="button"
                onClick={() => {
                  onSelect();
                  useRightPanelStore.getState().open(threadRef, "subagents");
                  if (!isActive) {
                    void navigate({
                      to: "/bots/$environmentId/$botId",
                      params: buildBotRouteParams(environmentId, bot.id),
                    });
                  }
                }}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-2xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <GitForkIcon aria-hidden className="size-3 shrink-0" />
                <T>
                  +<Var>{hiddenDelegatedCount}</Var> more
                </T>
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </SidebarMenuItem>
  );
}

const MAX_VISIBLE_BOT_SUBAGENTS = 4;

function SidebarBotSubagentRow({
  environmentId,
  botId,
  parentThreadRef,
  child,
  providerEntryByInstanceId,
  isBotActive,
  isSelected,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly parentThreadRef: ScopedThreadRef;
  readonly child: OrchestrationV2ThreadShell;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly isBotActive: boolean;
  readonly isSelected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const sideThreadTrigger = useSideThreadTrigger();
  const active = isSubagentShellActive(child);
  const pendingRequest = subagentRequest(child);
  const status = normalizeSubagentStatus(
    child.activityRunStatus ?? (child.status === "queued" ? "pending" : child.status),
  );
  const title = child.title.trim() || gt`Subagent`;

  const providerEntry = providerEntryByInstanceId.get(child.providerInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === child.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : formatModelSlugName(child.modelSelection.model);
  const modelTooltip =
    showInstanceBadge && providerEntry
      ? `${modelLabel} · ${providerEntry.displayName}`
      : modelLabel;

  const openChild = (intent: SideThreadOpenIntent) => {
    onSelect();
    const target = resolveSideThreadOpenTarget({
      preference: getClientSettings().sideThreadOpenTarget,
      intent,
      panelAvailable: true,
    });
    if (target === "main") {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, child.id)),
      });
      return;
    }
    useRightPanelStore.getState().openThread(parentThreadRef, child.id);
    if (!isBotActive) {
      void navigate({
        to: "/bots/$environmentId/$botId",
        params: buildBotRouteParams(environmentId, botId),
      });
    }
  };

  const triggerProps = sideThreadTrigger(openChild);

  const statusIcon =
    pendingRequest === "approval" ? (
      <ShieldQuestionIcon
        aria-label={gt({ context: "subagent status" })`Waiting for approval`}
        className="size-3 shrink-0 text-warning-foreground"
      />
    ) : pendingRequest === "user_input" ? (
      <MessageCircleQuestionIcon
        aria-label={gt({ context: "subagent status" })`Waiting for input`}
        className="size-3 shrink-0 text-warning-foreground"
      />
    ) : active ? (
      <CircleDashedIcon
        aria-label={gt({ context: "subagent status" })`Running`}
        className="size-3 shrink-0 text-info-foreground"
      />
    ) : status === "failed" ? (
      <AlertCircleIcon
        aria-label={gt({ context: "subagent status" })`Failed`}
        className="size-3 shrink-0 text-destructive"
      />
    ) : status === "completed" ? (
      <CheckCircle2Icon
        aria-label={gt({ context: "subagent status" })`Done`}
        className="size-3 shrink-0 text-success"
      />
    ) : (
      <CircleIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
    );

  return (
    <li className="list-none">
      <button
        type="button"
        {...triggerProps}
        className={cn(
          "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isSelected
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        {statusIcon}
        <span className="min-w-0 flex-1 truncate text-xs">{title}</span>
        {providerEntry !== null ? (
          <SharedTooltipTrigger
            render={<span className="ms-auto inline-flex shrink-0 items-center" />}
            label={modelTooltip}
            side="top"
          >
            <ProviderInstanceIcon
              driverKind={providerEntry.driverKind}
              displayName={providerEntry.displayName}
              accentColor={providerEntry.accentColor}
              acpRegistryAgentId={providerEntry.acpRegistryAgentId}
              acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
              showBadge={showInstanceBadge}
              size="compact"
              iconClassName="opacity-60"
            />
          </SharedTooltipTrigger>
        ) : null}
      </button>
    </li>
  );
}

const BOT_CARD_HEIGHT = `${sidebarCardHeightRem({
  middleFolds: false,
  bottomFolds: false,
  titleLine: "middle",
  reservesWrappedTitle: false,
})}rem`;

// Subscribes to the minute tick itself, so only the label re-renders each minute.
function BotRelativeTime({ timestamp }: { readonly timestamp: string }) {
  const nowMinute = useNowMinute();
  const messages = useMessages();
  const parts = formatRelativeTime(timestamp, Date.parse(`${nowMinute}:00.000Z`), messages);
  if (parts === null) return null;
  return parts.suffix === null ? messages(msg({ context: "relative time" })`now`) : parts.value;
}

function OrgRelayBotsSection({
  environmentId,
  searchQuery,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly searchQuery: string;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const status = useEnvironmentQuery(
    teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const isConnected = status.data?.state === "connected";
  const relayBots = useEnvironmentQuery(
    isConnected ? teamRelayEnvironment.bots({ environmentId, input: {} }) : null,
    messages,
  );
  const canMessage = useAtomValue(teamRelayEnvironment.chatAction.permissionAtom(environmentId));
  const chatAction = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "start a Team Relay DM with a bot",
  });

  if (!isConnected) return null;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const liveTeamBots = (relayBots.data ?? []).filter(
    (bot) =>
      bot.kind === "team" &&
      teamRelayBotState(bot) === "live" &&
      (normalizedQuery === "" || bot.name.toLowerCase().includes(normalizedQuery)),
  );
  if (liveTeamBots.length === 0) return null;

  const openDm = async (bot: TeamRelayBot, beside = false) => {
    if (!canMessage) return;
    onSelect();
    const result = await chatAction({
      environmentId,
      input: { _tag: "startDm", people: [bot.pubkey] },
    });
    if (result._tag !== "Success") return;
    const groupId = result.value.groupId;
    if (groupId) {
      const conversationKey = teamRelayConversationKey({ _tag: "group", groupId });
      if (beside) {
        openTargetBeside({ kind: "messaging-chat", environmentId, conversationKey });
        return;
      }
      void navigate({
        to: "/messaging/chat",
        search: { c: conversationKey },
      });
    }
  };

  return (
    <div className="flex flex-col gap-0.5 border-t border-sidebar-border/60 pt-2">
      <div className="flex items-center justify-between px-2 pb-0.5">
        <span className="text-2xs font-medium tracking-wide text-sidebar-muted-foreground uppercase">
          <T>Org team bots</T>
        </span>
      </div>
      <ul className="flex flex-col gap-0.5" role="list" aria-label={gt`Org team bots`}>
        {liveTeamBots.map((bot) => (
          <li key={bot.pubkey} className="list-none">
            <button
              type="button"
              data-sidebar-row={`org-bot:${bot.pubkey}`}
              disabled={!canMessage}
              {...splitDragSourceProps({
                kind: "target",
                target: { kind: "bot-org", tab: "bots" },
                title: bot.name,
              })}
              onClick={(event) => {
                if (event.altKey) {
                  event.preventDefault();
                  void openDm(bot, true);
                  return;
                }
                void openDm(bot);
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  void openDm(bot, true);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && event.altKey && !event.metaKey && !event.ctrlKey) {
                  event.preventDefault();
                  event.stopPropagation();
                  void openDm(bot, true);
                }
              }}
              onContextMenu={(event) => {
                void showSplitContextMenu(event, { kind: "bot-org", tab: "bots" }, bot.name);
              }}
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sidebar-foreground transition-colors hover:bg-sidebar-row-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <BotAvatar seed={bot.pubkey} size="xs" />
              <span className="min-w-0 flex-1 truncate text-xs font-medium">{bot.name}</span>
              <UsersIcon aria-hidden className="size-3 shrink-0 text-sidebar-muted-foreground" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
