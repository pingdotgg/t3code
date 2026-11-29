import { useAtomValue } from "@effect/atom-react";
import { groupBotNestedThreads } from "@t3tools/client-runtime/state/bots";
import type { BotSummary, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EggIcon,
  MessageSquareIcon,
  PlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import {
  botsEnvironment,
  SIDEBAR_BOT_THREADS_LIMIT,
  useBotEditorDialogStore,
  useBotSummaries,
  usePrimaryBotsEnvironmentId,
} from "../../state/bots";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";
import { BotAvatar } from "../bots/BotAvatar";
import { botThreadOriginLabel, totalBotAttentionCount } from "../bots/botUiHelpers";
import { useHatchBotAction } from "../bots/useHatchBotAction";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarGroup, useSidebar } from "../ui/sidebar";
import { toastManager } from "../ui/toast";

export function SidebarBotModeTree() {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const setSidebarMode = useUiStateStore((store) => store.setSidebarMode);
  const openCreateDialog = useBotEditorDialogStore((store) => store.openCreate);
  const environmentId = usePrimaryBotsEnvironmentId();
  const [showArchived, setShowArchived] = useState(false);
  const [expandedBotIds, setExpandedBotIds] = useState<Readonly<Record<string, boolean>>>({});

  const summaries = useBotSummaries(environmentId, showArchived);
  const canCreateBot = useAtomValue(botsEnvironment.create.permissionAtom(environmentId));
  const canRestoreBot = useAtomValue(botsEnvironment.restore.permissionAtom(environmentId));
  const { hatchBot, isHatching } = useHatchBotAction();
  const restoreBot = useAtomCommand(botsEnvironment.restore, { reportFailure: false });

  const visibleBots = showArchived
    ? summaries.filter((bot) => bot.archivedAt !== null)
    : summaries.filter((bot) => bot.archivedAt === null);

  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  const toggleExpanded = (botId: string) => {
    setExpandedBotIds((current) => ({ ...current, [botId]: !current[botId] }));
  };

  const handleBackToProjects = () => {
    setSidebarMode("projects");
  };

  const handleOpenBot = (bot: BotSummary) => {
    if (environmentId === null) return;
    closeMobile();
    void navigate({
      to: "/bots/$botId",
      params: { botId: bot.id },
      search: {
        env: environmentId,
        ...(bot.mainThreadId ? { thread: bot.mainThreadId } : {}),
      },
    });
  };

  const handleOpenBotThread = (bot: BotSummary, threadId: ThreadId) => {
    if (environmentId === null) return;
    closeMobile();
    void navigate({
      to: "/bots/$botId",
      params: { botId: bot.id },
      search: { env: environmentId, thread: threadId },
    });
  };

  const handleRestore = async (bot: BotSummary) => {
    if (environmentId === null) return;
    const result = await restoreBot({ environmentId, input: { botId: bot.id } });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Restored @{handle}", { handle: bot.handle }),
      });
    }
  };

  return (
    <SidebarGroup className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <div className="flex items-center justify-between gap-1 px-1">
          <Button variant="ghost-muted" size="xs" onClick={handleBackToProjects}>
            <ArrowLeftIcon />
            <T>Projects</T>
          </Button>
          <div className="flex items-center gap-1">
            <Button
              variant={showArchived ? "secondary" : "ghost-muted"}
              size="icon-xs"
              aria-label={showArchived ? gt("Show active bots") : gt("Show archived bots")}
              aria-pressed={showArchived}
              onClick={() => setShowArchived((value) => !value)}
            >
              <ArchiveIcon />
            </Button>
            {environmentId !== null ? (
              <Button
                variant="ghost-muted"
                size="icon-xs"
                disabled={!canCreateBot}
                aria-label={gt("New Bot")}
                onClick={() => openCreateDialog(environmentId)}
              >
                <PlusIcon />
              </Button>
            ) : null}
          </div>
        </div>

        {environmentId !== null ? (
          <div className="grid grid-cols-2 gap-1.5 px-1">
            <Button
              variant="secondary"
              size="xs"
              disabled={isHatching || !canCreateBot}
              onClick={() => {
                closeMobile();
                void hatchBot(environmentId);
              }}
            >
              <EggIcon />
              <T>Hatch</T>
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={!canCreateBot}
              onClick={() => {
                closeMobile();
                openCreateDialog(environmentId);
              }}
            >
              <PlusIcon />
              <T>New Bot</T>
            </Button>
          </div>
        ) : null}

        {environmentId === null ? (
          <p className="px-2 py-4 text-xs text-muted-foreground">
            <T>Connect an environment with Bots enabled to view your bots.</T>
          </p>
        ) : visibleBots.length === 0 ? (
          <div className="px-2 py-6 text-center">
            <p className="text-xs text-muted-foreground">
              {showArchived ? <T>No archived bots.</T> : <T>No bots yet. Hatch your first bot.</T>}
            </p>
          </div>
        ) : (
          <ul className="space-y-1 px-0.5">
            {visibleBots.map((bot) => {
              const isActive = pathname === `/bots/${bot.id}`;
              const isExpanded = expandedBotIds[bot.id] === true;
              const attention = totalBotAttentionCount(bot);
              return (
                <li
                  key={bot.id}
                  className="list-none [content-visibility:auto] [contain-intrinsic-block-size:auto_52px]"
                >
                  <div
                    className={cn(
                      "group flex items-center gap-1 rounded-md px-1 py-1 text-sm transition-colors",
                      isActive ? "bg-accent text-accent-foreground" : "hover:bg-sidebar-row-hover",
                    )}
                  >
                    <button
                      type="button"
                      aria-label={
                        isExpanded ? gt("Collapse bot threads") : gt("Expand bot threads")
                      }
                      aria-expanded={isExpanded}
                      onClick={() => toggleExpanded(bot.id)}
                      className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground hover:text-foreground"
                    >
                      {isExpanded ? (
                        <ChevronDownIcon className="size-3.5" />
                      ) : (
                        <ChevronRightIcon className="size-3.5" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleOpenBot(bot)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                    >
                      <BotAvatar
                        avatar={bot.avatar}
                        name={bot.name}
                        handle={bot.handle}
                        activity={bot.activity}
                        size="sm"
                        showStatusDot
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium leading-tight">
                          {bot.name}
                        </span>
                        <span className="block truncate text-2xs text-muted-foreground">
                          @{bot.handle}
                        </span>
                      </span>
                    </button>

                    {bot.archivedAt !== null ? (
                      <Button
                        variant="ghost-muted"
                        size="icon-micro"
                        disabled={!canRestoreBot}
                        aria-label={gt("Restore bot")}
                        onClick={() => void handleRestore(bot)}
                      >
                        <RotateCcwIcon />
                      </Button>
                    ) : attention > 0 ? (
                      <Badge
                        size="sm"
                        variant={
                          bot.pendingApprovalsCount + bot.pendingQuestionsCount > 0
                            ? "warning"
                            : "secondary"
                        }
                      >
                        {attention}
                      </Badge>
                    ) : null}
                  </div>

                  {isExpanded ? (
                    <SidebarBotNestedThreads
                      environmentId={environmentId}
                      bot={bot}
                      onSelectThread={(threadId) => handleOpenBotThread(bot, threadId)}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </SidebarGroup>
  );
}

function SidebarBotNestedThreads({
  environmentId,
  bot,
  onSelectThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotSummary;
  readonly onSelectThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolveMessages = useMessages();
  const threadsQuery = useEnvironmentQuery(
    botsEnvironment.threadsList({
      environmentId,
      input: { botId: bot.id, limit: SIDEBAR_BOT_THREADS_LIMIT },
    }),
  );
  const allShells = useQuietThreadShells();
  const envThreads = allShells.filter((shell) => shell.environmentId === environmentId);

  const grouped = groupBotNestedThreads(bot, threadsQuery.data?.threads ?? [], envThreads);

  if (threadsQuery.isPending && grouped.flatNestedThreads.length === 0) {
    return (
      <p className="py-1 pl-8 text-2xs text-muted-foreground">
        <T>Loading threads...</T>
      </p>
    );
  }

  if (grouped.flatNestedThreads.length === 0) {
    return (
      <p className="py-1 pl-8 text-2xs text-muted-foreground">
        <T>No nested threads</T>
      </p>
    );
  }

  return (
    <ul className="mt-0.5 space-y-0.5 pl-6">
      {grouped.flatNestedThreads.map((entry) => {
        const title = entry.thread?.title || gt("Untitled thread");
        return (
          <li
            key={entry.threadId}
            className="list-none [content-visibility:auto] [contain-intrinsic-block-size:auto_28px]"
            style={{ paddingLeft: `${Math.min(entry.depth - 1, 3) * 10}px` }}
          >
            <button
              type="button"
              onClick={() => onSelectThread(entry.threadId)}
              className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground"
            >
              <MessageSquareIcon className="size-3 shrink-0 opacity-70" />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {entry.origin !== "descendant" ? (
                <span className="shrink-0 text-3xs uppercase opacity-60">
                  {botThreadOriginLabel(entry.origin, resolveMessages)}
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
