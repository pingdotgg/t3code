import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ExternalLinkIcon,
  MessageSquarePlusIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PencilIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import {
  botsEnvironment,
  useBotEditorDialogStore,
  useBotsEnvironmentIds,
  usePrimaryBotsEnvironmentId,
} from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatView from "../ChatView";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BotAvatar } from "./BotAvatar";
import { BotInboxStrip } from "./BotInboxStrip";
import {
  botActivityBadgeVariant,
  parseBotWorkspaceTab,
  parseOptionalNonEmptyId,
  type BotWorkspaceTab,
} from "./botUiHelpers";
import { BotWorkspaceRightPanel } from "./BotWorkspaceRightPanel";

export interface BotWorkspaceSearch {
  readonly env?: string;
  readonly tab?: BotWorkspaceTab;
  readonly thread?: string;
}

export function BotWorkspaceView() {
  const gt = useGT();
  const navigate = useNavigate();
  const { botId: rawBotId } = useParams({ from: "/_chat/bots/$botId" });
  const search = useSearch({ from: "/_chat/bots/$botId" });
  const primaryBotsEnvId = usePrimaryBotsEnvironmentId();
  const botsEnvIds = useBotsEnvironmentIds();
  const openEditDialog = useBotEditorDialogStore((store) => store.openEdit);

  const requestedEnvId = parseOptionalNonEmptyId(search.env, EnvironmentId.make);
  const environmentId =
    requestedEnvId !== null && botsEnvIds.includes(requestedEnvId)
      ? requestedEnvId
      : primaryBotsEnvId;

  const botId = parseOptionalNonEmptyId(rawBotId, BotId.make);
  const activeTab = parseBotWorkspaceTab(search.tab);
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [startingThread, setStartingThread] = useState(false);

  const canUpdateBot = useAtomValue(botsEnvironment.update.permissionAtom(environmentId));
  const canArchiveBot = useAtomValue(botsEnvironment.archive.permissionAtom(environmentId));
  const canRestoreBot = useAtomValue(botsEnvironment.restore.permissionAtom(environmentId));
  const canEnsureMainThread = useAtomValue(
    botsEnvironment.ensureMainThread.permissionAtom(environmentId),
  );

  const botQuery = useEnvironmentQuery(
    environmentId === null || botId === null
      ? null
      : botsEnvironment.get({ environmentId, input: { botId } }),
  );
  const ensureMainThread = useAtomCommand(botsEnvironment.ensureMainThread, {
    reportFailure: false,
  });
  const archiveBot = useAtomCommand(botsEnvironment.archive, { reportFailure: false });
  const restoreBot = useAtomCommand(botsEnvironment.restore, { reportFailure: false });

  const bot = botQuery.data?.bot ?? null;
  const allProjects = useProjects();
  const defaultProjectId =
    bot?.assignedProjectIds[0] ??
    (environmentId !== null
      ? allProjects.find((project) => project.environmentId === environmentId)?.id
      : undefined);
  const requestedThreadId = parseOptionalNonEmptyId(search.thread, ThreadId.make);
  const activeThreadId = requestedThreadId ?? bot?.mainThreadId ?? null;

  const updateSearch = (patch: Partial<BotWorkspaceSearch>) => {
    if (botId === null) return;
    void navigate({
      to: "/bots/$botId",
      params: { botId },
      search: {
        ...(environmentId !== null ? { env: environmentId } : {}),
        tab: patch.tab ?? activeTab,
        ...(patch.thread !== undefined
          ? { thread: patch.thread }
          : activeThreadId !== null
            ? { thread: activeThreadId }
            : {}),
      },
      replace: true,
    });
  };

  const handleStartMainThread = async () => {
    if (
      environmentId === null ||
      botId === null ||
      !canEnsureMainThread ||
      bot?.archivedAt !== null ||
      startingThread
    ) {
      return;
    }
    setStartingThread(true);
    const result = await ensureMainThread({
      environmentId,
      input: {
        botId,
        ...(defaultProjectId !== undefined ? { projectId: defaultProjectId } : {}),
      },
    });
    setStartingThread(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to start conversation"),
        description: failure instanceof Error ? failure.message : gt("Request failed."),
      });
      return;
    }
    updateSearch({ thread: result.value.threadId });
  };

  const handleToggleArchive = async () => {
    if (environmentId === null || bot === null) return;
    const result =
      bot.archivedAt === null
        ? await archiveBot({ environmentId, input: { botId: bot.id } })
        : await restoreBot({ environmentId, input: { botId: bot.id } });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to update archive state"),
        description: failure instanceof Error ? failure.message : gt("Update failed."),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: bot.archivedAt === null ? gt("Bot archived") : gt("Bot restored"),
    });
  };

  if (environmentId === null) {
    return (
      <SidebarInset className="flex h-dvh flex-col overflow-hidden">
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Bots unavailable</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Connect an environment with Bots enabled to open this workspace.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/bots" />} size="sm" variant="outline">
              <T>Back to Bots</T>
            </Button>
          </EmptyContent>
        </Empty>
      </SidebarInset>
    );
  }

  if (botId === null || bot === null) {
    return (
      <SidebarInset className="flex h-dvh flex-col overflow-hidden">
        <WorkspacePageHeader electron={isElectron}>
          <Button
            render={<Link to="/bots" search={{ env: environmentId }} />}
            variant="ghost-muted"
            size="xs"
          >
            <ArrowLeftIcon />
            <T>Bots</T>
          </Button>
        </WorkspacePageHeader>
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              {botId !== null && botQuery.isPending ? <T>Loading bot...</T> : <T>Bot not found</T>}
            </EmptyTitle>
            {botQuery.error ? <EmptyDescription>{botQuery.error}</EmptyDescription> : null}
          </EmptyHeader>
          {botId === null || !botQuery.isPending ? (
            <EmptyContent>
              <Button render={<Link to="/bots" search={{ env: environmentId }} />} size="sm">
                <T>All Bots</T>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      </SidebarInset>
    );
  }

  const botInstanceKey = `${environmentId}:${bot.id}`;
  const canToggleArchive = bot.archivedAt === null ? canArchiveBot : canRestoreBot;

  return (
    <SidebarInset className="flex h-svh min-h-0 flex-col overflow-hidden md:h-dvh">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b">
        <div className="flex min-w-0 items-center gap-2.5 [-webkit-app-region:no-drag]">
          <Button
            render={<Link to="/bots" search={{ env: environmentId }} />}
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt("All bots")}
          >
            <ArrowLeftIcon />
          </Button>
          <BotAvatar
            avatar={bot.avatar}
            name={bot.name}
            handle={bot.handle}
            activity={bot.activity}
            size="sm"
            showStatusDot
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h1 className="truncate text-sm font-semibold text-foreground">{bot.name}</h1>
              <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                @{bot.handle}
              </span>
              <Badge size="sm" variant={botActivityBadgeVariant(bot.activity)}>
                {bot.activity.replaceAll("_", " ")}
              </Badge>
              {bot.archivedAt !== null ? (
                <Badge size="sm" variant="outline">
                  <T>Archived</T>
                </Badge>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          {activeThreadId !== null ? (
            <Button
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams({ environmentId, threadId: activeThreadId })}
                />
              }
              variant="ghost-muted"
              size="xs"
            >
              <ExternalLinkIcon />
              <span className="hidden sm:inline">
                <T>Open thread</T>
              </span>
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="xs"
            disabled={!canUpdateBot}
            onClick={() => openEditDialog(environmentId, bot.id)}
          >
            <PencilIcon />
            <span className="hidden sm:inline">
              <T>Edit</T>
            </span>
          </Button>
          <Button
            variant="ghost-muted"
            size="icon-xs"
            disabled={!canToggleArchive}
            aria-label={bot.archivedAt === null ? gt("Archive bot") : gt("Restore bot")}
            onClick={() => void handleToggleArchive()}
          >
            {bot.archivedAt === null ? <ArchiveIcon /> : <RotateCcwIcon />}
          </Button>
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={rightPanelOpen ? gt("Hide bot panel") : gt("Show bot panel")}
            onClick={() => setRightPanelOpen((open) => !open)}
          >
            {rightPanelOpen ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
          </Button>
        </div>
      </WorkspacePageHeader>

      <BotInboxStrip
        key={botInstanceKey}
        environmentId={environmentId}
        botId={bot.id}
        onOpenThread={(threadId) => updateSearch({ thread: threadId })}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {activeThreadId !== null ? (
            <ChatView
              key={`${environmentId}:${activeThreadId}`}
              environmentId={environmentId}
              threadId={activeThreadId}
              routeKind="server"
              reserveTitleBarControlInset={false}
              showWorkspaceTitlebarControls={false}
            />
          ) : (
            <Empty className="flex-1">
              <EmptyHeader>
                <EmptyTitle>
                  <T>Start chatting with this bot</T>
                </EmptyTitle>
                <EmptyDescription>
                  {bot.description || (
                    <T>Create the bot's main conversation thread to give it instructions.</T>
                  )}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  disabled={startingThread || !canEnsureMainThread || bot.archivedAt !== null}
                  onClick={() => void handleStartMainThread()}
                >
                  <MessageSquarePlusIcon />
                  {startingThread ? <T>Starting...</T> : <T>Start main conversation</T>}
                </Button>
              </EmptyContent>
            </Empty>
          )}
        </div>

        {rightPanelOpen ? (
          <BotWorkspaceRightPanel
            key={botInstanceKey}
            environmentId={environmentId}
            bot={bot}
            activeTab={activeTab}
            onSelectTab={(tab) => updateSearch({ tab })}
            activeThreadId={activeThreadId}
            onSelectThread={(threadId) => updateSearch({ thread: threadId })}
          />
        ) : null}
      </div>
    </SidebarInset>
  );
}
