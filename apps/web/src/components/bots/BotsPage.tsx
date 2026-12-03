import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  botAvatarOrDefault,
  CommandId,
  EnvironmentId,
  type Bot,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { DateTime } from "effect";
import { Atom } from "effect/reactivity";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  BotIcon,
  ChevronDownIcon,
  DownloadIcon,
  EllipsisIcon,
  PencilIcon,
  PlusIcon,
  SendHorizonalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { cn, randomUUID } from "../../lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { m } from "../../i18n/messages";
import { readEnvironmentScope } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { BotRunReportsGate } from "./BotRunReportsPanel";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Dialog, DialogPopup } from "../ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { BotProceduresGate } from "./BotProceduresPanel";
import { BotDeliverablesGate } from "./BotDeliverablesPanel";
import { BotEventConnectorGate } from "./BotEventConnectorPanel";
import { BotMemoryProposalsGate } from "./BotMemoryProposalsPanel";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { InFlightPanel } from "../in-flight/InFlightPanel";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { BotAvatar } from "./BotAvatar";
import { BotEditorDialog } from "./BotEditorDialog";
import { exportBotsToFile } from "./BotImportDialog";
import { BotProfileForm } from "./BotProfileForm";
import { BotExceptionsInboxGate } from "./BotExceptionsInboxPanel";
import {
  APPROVAL_MODE_RUNTIME_LABELS,
  botActivity,
  botAutomationCount,
  resolveActiveBotConversationId,
} from "./botPage.logic";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { TeamsPipelinesPage } from "./TeamsPipelinesPage";
import { useBotsEnvironment } from "./useBotsEnvironment";

const EMPTY_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>(
  Object.freeze([]),
).pipe(Atom.withLabel("bots-page-thread-shells:empty"));

const DENIED_PERMISSION_ATOM = Atom.make(false).pipe(
  Atom.withLabel("bots-page-upsert-permission:denied"),
);

const reportFailure = (title: string, error: unknown) => {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error),
    }),
  );
};

function useBotActions(environmentId: EnvironmentId, canOperate: boolean) {
  const gt = useGT();
  const setEnabled = useAtomCommand(serverEnvironment.setBotEnabled, {
    label: "bot enabled",
  });
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "automation enabled",
  });
  const deleteBot = useAtomCommand(serverEnvironment.deleteBot, { label: "bot delete" });
  const runNow = useAtomCommand(serverEnvironment.runBotNow, { label: "bot run now" });
  const exportBots = useAtomCommand(serverEnvironment.exportBots, { label: "bot export" });
  const [busy, setBusy] = useState<"toggle" | "run" | "delete" | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const requireOperate = () => {
    if (canOperate && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return true;
    reportFailure(gt("Not permitted"), gt("This session cannot change orchestration settings."));
    return false;
  };

  const toggle = async (bot: Bot) => {
    if (busy !== null || !requireOperate()) return;
    setBusy("toggle");
    const result = await setEnabled({
      environmentId,
      input: { id: bot.id, enabled: !bot.enabled },
    });
    setBusy(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not update bot"), squashAtomCommandFailure(result));
    }
  };

  const remove = async (bot: Bot, automationCount: number) => {
    if (busy !== null || !requireOperate()) return false;
    const message = `${gt('Delete "{name}"?', { name: bot.name })}\n${
      automationCount === 0
        ? gt("This cannot be undone.")
        : gt("Its {count} automations are deleted too. This cannot be undone.", {
            count: automationCount,
          })
    }`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return false;
    setBusy("delete");
    const result = await deleteBot({ environmentId, input: { id: bot.id } });
    setBusy(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not delete bot"), squashAtomCommandFailure(result));
      return false;
    }
    return result._tag === "Success";
  };

  const run = async (bot: Bot, text: string) => {
    const prompt = text.trim();
    if (busy !== null || !prompt) return null;
    if (!requireOperate()) return null;
    setBusy("run");
    const result = await runNow({
      environmentId,
      input: { id: bot.id, prompt, commandId: CommandId.make(randomUUID()) },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt("Could not run bot"), squashAtomCommandFailure(result));
      }
      return null;
    }
    return result.value.threadId;
  };

  const toggleTask = async (task: ScheduledTask) => {
    if (busyTaskId !== null || !requireOperate()) return;
    setBusyTaskId(task.id);
    const result = await setTaskEnabled({
      environmentId,
      input: { id: task.id, enabled: !task.enabled },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not update automation"), squashAtomCommandFailure(result));
    }
  };

  const exportOne = (bot: Bot) =>
    exportBotsToFile(
      (input) => exportBots({ environmentId, input }),
      [bot.id],
      (error) => reportFailure(gt("Export failed"), error),
    );

  return { busy, busyTaskId, toggle, remove, run, toggleTask, requireOperate, exportOne };
}

function BotAutomations(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: Bot["id"];
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly timeZone: string | undefined;
  readonly canOperate: boolean;
  readonly busyTaskId: string | null;
  readonly toggleTask: (task: ScheduledTask) => void;
}) {
  const { environmentId, botId, tasks, timeZone, canOperate, busyTaskId, toggleTask } = props;
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (tasks.length === 0 && !canOperate) return null;
  return (
    <div className="mt-3 border-t border-border/50 pt-2">
      <p className="mb-1.5 text-2xs font-semibold text-muted-foreground">
        <T>Automations</T>
      </p>
      <ul className="space-y-1">
        {tasks.map((task) => (
          <li key={task.id} className="flex items-center gap-2 text-2xs">
            <Switch
              checked={task.enabled}
              disabled={busyTaskId !== null || !canOperate}
              aria-label={gt("Enable {title}", { title: task.title })}
              onCheckedChange={() => void toggleTask(task)}
            />
            <Link
              to="/settings/scheduled-tasks"
              search={{ environmentId, taskId: task.id }}
              className="min-w-0 flex-1 truncate rounded-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              {task.title}
            </Link>
            <span className="shrink-0 text-muted-foreground">
              {task.blockedByBot ??
                task.blockedByPolicy ??
                scheduleLabel(
                  task.schedule,
                  timestampFormat,
                  timeZone,
                  task.nextRunAt,
                  messages,
                  locale,
                )}
            </span>
          </li>
        ))}
      </ul>
      {canOperate ? (
        <Link
          to="/settings/scheduled-tasks"
          search={{ environmentId, botId }}
          className="mt-1.5 inline-flex items-center gap-1 rounded-sm text-2xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <PlusIcon className="size-3" aria-hidden />
          <T>Add automation</T>
        </Link>
      ) : null}
    </div>
  );
}

function BotCard(props: { readonly bot: Bot; readonly onOpen: () => void }) {
  const { bot, onOpen } = props;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex h-full w-full flex-col items-start gap-2 rounded-xl border border-border/60 bg-card/40 px-4 py-3 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <BotAvatar bot={bot} size={56} glow className="shrink-0" />
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{bot.name}</span>
          {bot.role ? (
            <span
              className="truncate text-2xs font-semibold"
              style={{ color: botAvatarOrDefault(bot).color }}
            >
              {bot.role}
            </span>
          ) : null}
        </span>
        {bot.description ? (
          <span className="line-clamp-2 text-2xs text-muted-foreground">{bot.description}</span>
        ) : null}
        <span className="mt-auto text-2xs text-muted-foreground">{bot.modelSelection.model}</span>
      </button>
    </li>
  );
}

function BotDetail(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly conversations: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly activeThreadId: ThreadId | null;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly timeZone: string | undefined;
  readonly canOperate: boolean;
  readonly profileOpen: boolean;
  readonly onEdit: () => void;
  readonly onOpenProfile: () => void;
  readonly onToggleProfile: () => void;
  readonly onSelectConversation: (threadId: ThreadId) => void;
  readonly onStartNewConversation: () => void;
  readonly onDeleted: () => void;
}) {
  const {
    environmentId,
    bot,
    shells,
    conversations,
    activeThreadId,
    tasks,
    timeZone,
    canOperate,
    profileOpen,
    onEdit,
    onOpenProfile,
    onToggleProfile,
    onSelectConversation,
    onStartNewConversation,
    onDeleted,
  } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const { busy, busyTaskId, toggle, remove, run, toggleTask, exportOne } = useBotActions(
    environmentId,
    canOperate,
  );
  const [prompt, setPrompt] = useState("");
  const [automationsOpen, setAutomationsOpen] = useState(false);
  const [pendingThreadId, setPendingThreadId] = useState<ThreadId | null>(null);
  const automations = tasks.filter((task) => task.botId === bot.id);
  const automationCount = botAutomationCount(tasks, bot.id);
  const activity = botActivity(bot, shells);
  const activeThreadRef =
    activeThreadId === null ? null : scopeThreadRef(environmentId, activeThreadId);
  const activeShell = useQuietThreadShell(activeThreadRef);
  const snapshotLoaded = useEnvironmentShellHasSnapshot(environmentId);
  const activeConversation =
    activeThreadId === null
      ? null
      : (conversations.find((shell) => shell.id === activeThreadId) ?? null);
  const waitingForCreatedShell = pendingThreadId === activeThreadId && activeShell === null;

  const openFullConversation = () => {
    if (activeThreadRef === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(activeThreadRef),
    });
  };
  const panel: SideChatParentPanel | null =
    activeThreadRef === null
      ? null
      : {
          hostRef: activeThreadRef,
          openToolDiff: openFullConversation,
          runShellCommand: openFullConversation,
        };

  const send = async () => {
    const threadId = await run(bot, prompt);
    if (threadId === null) return;
    setPrompt("");
    setPendingThreadId(threadId);
    onSelectConversation(threadId);
  };

  const conversationLabel =
    activeConversation?.title ??
    (activeThreadId === null ? gt("New conversation") : gt("Loading conversation…"));

  return (
    <div className={cn("flex flex-col", activeThreadId === null ? "min-h-full" : "min-h-0 flex-1")}>
      <div className="flex items-center gap-2.5 border-b border-border/50 pb-3">
        <BotAvatar
          bot={bot}
          size={28}
          {...(activity.running ? { state: "working" as const, animated: true } : {})}
        />
        <span className="truncate text-sm font-semibold">{bot.name}</span>
        {bot.role ? (
          <span
            className="truncate rounded-md px-1.5 py-0.5 text-2xs font-semibold"
            style={{
              color: botAvatarOrDefault(bot).color,
              backgroundColor: `${botAvatarOrDefault(bot).color}1f`,
            }}
          >
            {bot.role}
          </span>
        ) : null}
        <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
          {bot.modelSelection.model}
        </span>
        <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
          {m(APPROVAL_MODE_RUNTIME_LABELS[bot.approvalMode])}
        </span>
        <span className="flex-1" />
        {canOperate ? (
          <>
            <Button
              size="sm"
              variant={profileOpen ? "secondary" : "outline"}
              aria-pressed={profileOpen}
              className="hidden lg:inline-flex"
              onClick={onToggleProfile}
            >
              <T>Profile</T>
            </Button>
            <Button size="sm" variant="outline" className="lg:hidden" onClick={onEdit}>
              <T>Profile</T>
            </Button>
            <Switch
              checked={bot.enabled}
              onCheckedChange={() => void toggle(bot)}
              disabled={busy !== null}
              aria-label={gt("Enable {name}", { name: bot.name })}
            />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt("Bot actions")}
                    disabled={busy !== null}
                  />
                }
              >
                <EllipsisIcon className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onClick={onOpenProfile}>
                  <PencilIcon className="size-3.5" />
                  <T>Edit profile</T>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void exportOne(bot)}>
                  <DownloadIcon className="size-3.5" />
                  <T>Export bot</T>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    void remove(bot, automationCount).then((deleted) => {
                      if (deleted) onDeleted();
                    });
                  }}
                >
                  <Trash2Icon className="size-3.5" />
                  <T>Delete</T>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-border/50 py-2">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size="compact"
                variant="outline"
                className="max-w-72"
                aria-label={gt("Choose bot conversation")}
              />
            }
          >
            <span className="truncate">{conversationLabel}</span>
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
              {conversations.length}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" width="content" className="w-80">
            {conversations.length === 0 ? (
              <DropdownMenuItem disabled>
                <T>No conversations yet</T>
              </DropdownMenuItem>
            ) : (
              conversations.map((shell) => (
                <DropdownMenuItem
                  key={shell.id}
                  className="items-start"
                  onClick={() => onSelectConversation(shell.id)}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-xs font-medium">{shell.title}</span>
                    <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                      <span>{shell.status}</span>
                      <span aria-hidden>·</span>
                      <span>
                        {formatRelativeTimeLabel(
                          new Date(DateTime.toEpochMillis(shell.updatedAt)).toISOString(),
                        )}
                      </span>
                    </span>
                  </span>
                </DropdownMenuItem>
              ))
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button size="compact" variant="outline" onClick={onStartNewConversation}>
          <PlusIcon className="size-3.5" />
          <T>New conversation</T>
        </Button>
        {activeThreadId !== null && (automations.length > 0 || canOperate) ? (
          <Button
            size="compact"
            variant={automationsOpen ? "secondary" : "ghost"}
            aria-expanded={automationsOpen}
            onClick={() => setAutomationsOpen((open) => !open)}
          >
            <T>Automations</T>
          </Button>
        ) : null}
      </div>

      {activeThreadId !== null && automationsOpen ? (
        <div className="border-b border-border/50 px-1 pb-2">
          <BotAutomations
            environmentId={environmentId}
            botId={bot.id}
            tasks={automations}
            timeZone={timeZone}
            canOperate={canOperate}
            busyTaskId={busyTaskId}
            toggleTask={toggleTask}
          />
        </div>
      ) : null}

      {activeThreadId !== null ? (
        activeShell === null ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center">
            <p className="text-xs text-muted-foreground" role="status">
              {snapshotLoaded && !waitingForCreatedShell
                ? gt("This conversation is no longer there.")
                : gt("Loading conversation…")}
            </p>
            {snapshotLoaded && !waitingForCreatedShell ? (
              <Button size="compact" variant="outline" onClick={onStartNewConversation}>
                <T>Start a new conversation</T>
              </Button>
            ) : null}
          </div>
        ) : (
          <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <BackgroundThreadContext value={false}>
              <ComposerHandleContext value={null}>
                <ChatView
                  environmentId={environmentId}
                  threadId={activeThreadId}
                  routeKind="server"
                  {...(panel === null ? {} : { embedded: panel })}
                />
              </ComposerHandleContext>
            </BackgroundThreadContext>
          </div>
        )
      ) : (
        <div className="flex-1 py-3">
          <p className="mb-1.5 text-2xs font-semibold text-muted-foreground">
            <T>Conversations</T>
          </p>
          {conversations.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border/60 px-3 py-6 text-center text-2xs text-muted-foreground">
              <T>No conversations yet. Send a message to start one.</T>
            </p>
          ) : (
            <ul className="space-y-px">
              {conversations.map((shell) => (
                <li key={shell.id}>
                  <button
                    type="button"
                    onClick={() => onSelectConversation(shell.id)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <span className="min-w-0 flex-1 truncate text-xs">{shell.title}</span>
                    <span className="shrink-0 text-2xs text-muted-foreground">{shell.status}</span>
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      {formatRelativeTimeLabel(
                        new Date(DateTime.toEpochMillis(shell.updatedAt)).toISOString(),
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <BotAutomations
            environmentId={environmentId}
            botId={bot.id}
            tasks={automations}
            timeZone={timeZone}
            canOperate={canOperate}
            busyTaskId={busyTaskId}
            toggleTask={toggleTask}
          />
        </div>
      )}

      {canOperate && activeThreadId === null ? (
        <div className="sticky bottom-0 border-t border-border/50 bg-background pb-3 pt-2">
          {!bot.enabled ? (
            <p className="pb-1.5 text-2xs text-muted-foreground">
              <T>Enable this bot to send it a message.</T>
            </p>
          ) : null}
          <div className="flex items-end gap-2">
            <Textarea
              value={prompt}
              placeholder={gt("Message {name}…", { name: bot.name })}
              className="max-h-40 min-h-9 flex-1"
              disabled={busy !== null || !bot.enabled}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <Button
              size="icon-sm"
              aria-label={gt("Send")}
              disabled={busy !== null || !bot.enabled || !prompt.trim()}
              onClick={() => void send()}
            >
              <SendHorizonalIcon className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function BotsPage() {
  const search = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const gt = useGT();
  const messages = useMessages();
  const { connected, environmentId } = useBotsEnvironment(search.env);

  const botsQuery = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.botsLive({ environmentId, input: {} }),
    messages,
  );
  const tasksQuery = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    messages,
  );
  const shells = useAtomValue(
    environmentId === null
      ? EMPTY_THREAD_SHELLS_ATOM
      : environmentThreadShells.environmentThreadsAtom(environmentId),
  );
  const canOperate = useAtomValue(
    environmentId === null
      ? DENIED_PERMISSION_ATOM
      : serverEnvironment.upsertBot.permissionAtom(environmentId),
  );
  const inFlightPanelEnabled = useClientSettings((settings) => settings.inFlightPanelEnabled);
  const projects = useProjects();
  const [editProfile, setEditProfile] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const tasks = tasksQuery.data?.tasks ?? [];
  const bots = botsQuery.data?.bots ?? [];
  const selected =
    search.bot === undefined ? null : (bots.find((bot) => bot.id === search.bot) ?? null);
  const selectedConversations =
    selected === null
      ? []
      : shells
          .filter(
            (shell) =>
              shell.archivedAt === null &&
              shell.deletedAt === null &&
              (shell.tags ?? []).includes(selected.threadTag),
          )
          .toSorted(
            (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
          );
  const activeThreadId = resolveActiveBotConversationId({
    requestedThreadId: search.thread,
    newChat: search.newChat === true,
    conversations: selectedConversations,
  });
  const showProfileAside = selected !== null && environmentId !== null && profileOpen;
  const createOpen = search.create === true;

  if (search.teams === true) {
    return <TeamsPipelinesPage connected={connected} environmentId={environmentId} />;
  }

  const environmentSearch = search.env === undefined ? {} : { env: search.env };
  const navigateSearch = (patch: { bot?: string; create?: true }) =>
    void navigate({
      to: "/bots",
      search: { ...environmentSearch, ...patch },
      replace: true,
    });
  const selectConversation = (botId: Bot["id"], threadId: ThreadId) =>
    void navigate({
      to: "/bots",
      search: { ...environmentSearch, bot: botId, thread: threadId },
      replace: true,
    });
  const startNewConversation = (botId: Bot["id"]) =>
    void navigate({
      to: "/bots",
      search: { ...environmentSearch, bot: botId, newChat: true },
      replace: true,
    });
  const openProfile = () => {
    if (window.matchMedia("(min-width: 1024px)").matches) setProfileOpen(true);
    else setEditProfile(true);
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1">
        <div
          className={cn(
            "scrollbar-gutter-both flex min-h-0 min-w-0 flex-1 flex-col",
            selected !== null && activeThreadId !== null ? "overflow-hidden" : "overflow-y-auto",
          )}
        >
          <WorkspacePageHeader
            electron={isElectron}
            reserveNativeControls={isElectron && !showProfileAside}
            className={cn(
              isElectron && showProfileAside && "wco:max-lg:pr-(--workspace-native-controls-inset)",
            )}
          >
            <WorkspaceBreadcrumb ariaLabel={gt("Bots breadcrumb")}>
              <WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbText>
                  <T>Bots</T>
                </WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            <span className="flex-1" />
            {canOperate && environmentId !== null ? (
              <Button size="sm" onClick={() => navigateSearch({ create: true })}>
                <PlusIcon className="size-3.5" />
                <T>New bot</T>
              </Button>
            ) : null}
          </WorkspacePageHeader>
          {selected === null && environmentId !== null ? (
            <BotRunReportsGate environmentId={environmentId} />
          ) : null}
          <div
            className={cn(
              "w-full flex-1 px-4 pb-4",
              selected === null && "mx-auto max-w-4xl",
              selected !== null && "flex min-h-0 flex-col",
            )}
          >
            {inFlightPanelEnabled && environmentId !== null ? (
              <div className="mb-3 shrink-0">
                <InFlightPanel
                  environments={[
                    {
                      environmentId,
                      label:
                        connected.find((environment) => environment.environmentId === environmentId)
                          ?.label ?? environmentId,
                      projects: projects
                        .filter((project) => project.environmentId === environmentId)
                        .map((project) => ({ id: project.id, title: project.title })),
                      bots,
                      threads: shells,
                      workflowSnapshot: null,
                      scheduledTasks: tasks,
                    },
                  ]}
                />
              </div>
            ) : null}
            <div className="mb-4 flex items-center justify-between gap-3">
              {connected.length > 1 && environmentId !== null ? (
                <Select
                  value={environmentId}
                  onValueChange={(value) =>
                    void navigate({
                      to: "/bots",
                      search: { env: value as string },
                      replace: true,
                    })
                  }
                >
                  <SelectTrigger className="w-56">
                    <SelectValue>
                      {connected.find((environment) => environment.environmentId === environmentId)
                        ?.label ?? environmentId}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {connected.map((environment) => (
                      <SelectItem
                        key={environment.environmentId}
                        value={environment.environmentId}
                        label={environment.label}
                      >
                        {environment.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : (
                <span />
              )}
            </div>

            {selected === null && environmentId !== null ? (
              <>
                <BotProceduresGate environmentId={environmentId} shells={shells} />
                <BotDeliverablesGate environmentId={environmentId} />
                <BotEventConnectorGate environmentId={environmentId} bots={bots} />
                <BotMemoryProposalsGate environmentId={environmentId} />
              </>
            ) : null}

            {botsQuery.error !== null ? (
              <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {botsQuery.error}
              </p>
            ) : null}

            {(botsQuery.data?.loadErrors.length ?? 0) > 0 ? (
              <div className="mb-4 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
                <p className="font-medium">
                  <T>Some bot folders could not be read</T>
                </p>
                <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                  {botsQuery.data?.loadErrors.map((error) => (
                    <li key={error.folder}>
                      <span className="font-mono text-2xs">{error.folder}</span>: {error.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {selected === null && environmentId !== null ? (
              <BotExceptionsInboxGate
                environmentId={environmentId}
                bots={bots}
                tasks={tasks}
                shells={shells}
                canOperate={canOperate}
              />
            ) : null}

            {selected !== null && environmentId !== null ? (
              <BotDetail
                key={selected.id}
                environmentId={environmentId}
                bot={selected}
                shells={shells}
                conversations={selectedConversations}
                activeThreadId={activeThreadId}
                tasks={tasks}
                timeZone={tasksQuery.data?.timeZone}
                canOperate={canOperate}
                profileOpen={profileOpen}
                onEdit={() => setEditProfile(true)}
                onOpenProfile={openProfile}
                onToggleProfile={() => setProfileOpen((open) => !open)}
                onSelectConversation={(threadId) => selectConversation(selected.id, threadId)}
                onStartNewConversation={() => startNewConversation(selected.id)}
                onDeleted={() => navigateSearch({})}
              />
            ) : (
              <>
                {botsQuery.data !== null && bots.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border/60 px-6 py-14 text-center">
                    <BotIcon className="size-8 text-muted-foreground/60" aria-hidden />
                    <p className="text-sm font-medium">
                      <T>No bots yet</T>
                    </p>
                    <p className="max-w-sm text-sm text-muted-foreground">
                      <T>
                        A bot is a saved profile that runs as ordinary threads with its own project,
                        model, permissions, and standing instructions.
                      </T>
                    </p>
                  </div>
                ) : (
                  <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                    {bots.map((bot) => (
                      <BotCard
                        key={bot.id}
                        bot={bot}
                        onOpen={() => navigateSearch({ bot: bot.id })}
                      />
                    ))}
                    {canOperate ? (
                      <li>
                        <button
                          type="button"
                          onClick={() => navigateSearch({ create: true })}
                          className="flex h-full min-h-32 w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-border/60 px-4 py-3 text-muted-foreground transition-colors hover:border-brand/50 hover:bg-accent/40 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <PlusIcon className="size-5" />
                          <span className="text-2xs font-medium">
                            <T>New bot</T>
                          </span>
                        </button>
                      </li>
                    ) : null}
                  </ul>
                )}
              </>
            )}
          </div>
        </div>

        {showProfileAside ? (
          <aside className="hidden w-[340px] shrink-0 flex-col border-l border-border/60 lg:flex">
            <div
              className={cn(
                "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] items-center justify-between border-b border-border/50 pl-4 pr-2",
                isElectron && "drag-region wco:pr-(--workspace-native-controls-inset)",
              )}
            >
              <span className="text-xs font-semibold">
                <T>Bot profile</T>
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Close bot profile")}
                onClick={() => setProfileOpen(false)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
              <BotProfileForm
                key={selected.id}
                environmentId={environmentId}
                bot={selected}
                variant="panel"
              />
            </div>
          </aside>
        ) : null}
      </div>

      <Dialog open={createOpen} onOpenChange={(open) => !open && navigateSearch({})}>
        <DialogPopup className={cn("sm:max-w-lg")}>
          {createOpen && environmentId !== null ? (
            <BotEditorDialog
              environmentId={environmentId}
              bot={null}
              onClose={() => navigateSearch({})}
              onSaved={(bot) => navigateSearch({ bot: bot.id })}
            />
          ) : null}
        </DialogPopup>
      </Dialog>

      <Dialog open={editProfile} onOpenChange={setEditProfile}>
        <DialogPopup className={cn("sm:max-w-lg")}>
          {editProfile && selected !== null && environmentId !== null ? (
            <BotEditorDialog
              environmentId={environmentId}
              bot={selected}
              onClose={() => setEditProfile(false)}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
    </SidebarInset>
  );
}
