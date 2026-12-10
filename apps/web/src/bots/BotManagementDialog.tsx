import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotId, BotSchedule, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import { useId, useState } from "react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Switch } from "../components/ui/switch";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
import { BotActivityView } from "./BotActivityView";
import { BotAvatar } from "./BotAvatar";
import { BotHome } from "./BotHome";
import { BotRunList } from "./BotRunList";
import { BotSettingsForm } from "./BotSettingsForm";
import { NewBotForm } from "./NewBotForm";
import { botsMessages, runStatusMessages } from "./messages";
import {
  botDialog,
  botEnvironment,
  closeBotDialog,
  openBotDialog,
  useOpenBotConversation,
} from "./state";

export { openBotDialog } from "./state";

const emptyBots: readonly Bot[] = [];

const tabs = [
  ["runs", botsMessages.runs],
  ["schedule", botsMessages.schedule],
  ["home", botsMessages.home],
  ["settings", botsMessages.settings],
] as const;

export function BotManagementDialog() {
  const m = useMessages();
  const state = useAtomValue(botDialog);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const environmentId = state?.environmentId ?? primaryEnvironmentId;
  const view = state?.view;
  const title =
    view === "activity"
      ? botsMessages.activity
      : view === "conversation"
        ? botsMessages.conversation
        : view === "new"
          ? botsMessages.newBot
          : botsMessages.name;
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) closeBotDialog();
      }}
    >
      <DialogPopup
        className={
          view === "manage" || view === "conversation" || view === "activity"
            ? "sm:max-w-3xl"
            : undefined
        }
      >
        <DialogHeader>
          <DialogTitle>{m(title)}</DialogTitle>
          {view === "activity" && (
            <DialogDescription>{m(botsMessages.activityDescription)}</DialogDescription>
          )}
        </DialogHeader>
        {environmentId && state && (state.view === "manage" || state.view === "conversation") && (
          <DialogPanel>
            <ManageBots
              key={`${state.botId}:${state.tab}:${environmentId}`}
              environmentId={environmentId}
              initialBotId={state.botId}
              initialTab={state.tab}
            />
          </DialogPanel>
        )}
        {environmentId && state?.view === "new" && (
          <NewBotForm
            key={state.templateId}
            environmentId={environmentId}
            initialTemplateId={state.templateId}
            onCancel={() => openBotDialog("manage")}
            onCreate={(bot) => openBotDialog("manage", { botId: bot.id })}
          />
        )}
        {environmentId && view === "activity" && (
          <DialogPanel>
            <BotActivityView key={environmentId} environmentId={environmentId} />
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ManageBots({
  environmentId,
  initialBotId,
  initialTab,
}: {
  environmentId: EnvironmentId;
  initialBotId: BotId | undefined;
  initialTab: "home" | undefined;
}) {
  const m = useMessages();
  const query = useAtomValue(botEnvironment.list({ environmentId, input: {} }));
  const bots = AsyncResult.getOrElse(query, () => emptyBots);
  const [botId, setBotId] = useState(initialBotId);
  const selected = bots.find((bot) => bot.id === botId) ?? bots[0];
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
      <aside
        className="flex min-w-0 flex-col items-stretch gap-1 sm:border-e sm:pe-3"
        aria-label={m(botsMessages.name)}
      >
        {bots.map((bot) => (
          <Button
            key={bot.id}
            size="sm"
            variant={bot.id === selected?.id ? "secondary" : "ghost"}
            className="w-full justify-start"
            onClick={() => setBotId(bot.id)}
          >
            <BotAvatar avatar={bot.avatar} />
            <span className="truncate">{bot.name}</span>
          </Button>
        ))}
        <Button
          size="sm"
          variant="outline"
          disabled={!canCreate}
          onClick={() => openBotDialog("new")}
        >
          {m(botsMessages.newBot)}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => openBotDialog("activity", { environmentId })}
        >
          {m(botsMessages.activity)}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          render={<Link to="/settings/bots" onClick={closeBotDialog} />}
        >
          {m(botsMessages.templates)}
        </Button>
      </aside>
      {selected ? (
        <BotDetails
          key={selected.id}
          bot={selected}
          environmentId={environmentId}
          initialTab={initialTab}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          {m(
            query._tag === "Failure"
              ? botsMessages.loadFailed
              : query._tag === "Initial"
                ? botsMessages.loading
                : botsMessages.empty,
          )}
        </p>
      )}
    </div>
  );
}

function BotDetails({
  bot,
  environmentId,
  initialTab,
}: {
  bot: Bot;
  environmentId: EnvironmentId;
  initialTab: "home" | undefined;
}) {
  const m = useMessages();
  const locale = useLocale();
  const canToggle = useAtomValue(botEnvironment.setEnabled.permissionAtom(environmentId));
  const canRemove = useAtomValue(botEnvironment.remove.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const canRun = useAtomValue(botEnvironment.runNow.permissionAtom(environmentId));
  const runNow = useAtomCommand(botEnvironment.runNow, { reportFailure: false });
  const [tab, setTab] = useState<(typeof tabs)[number][0]>(initialTab ?? "runs");
  const [runPending, setRunPending] = useState(false);
  const [runError, setRunError] = useState<"busy" | "failed" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const conversation = useOpenBotConversation(environmentId);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<"enabled" | "failed" | null>(null);
  const enabled = bot.status === "enabled";
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    const result = await setEnabled({ environmentId, input: { botId: bot.id, enabled: next } });
    setBusy(false);
    if (result._tag === "Failure") setError("failed");
  };

  return (
    <section className="grid min-w-0 content-start gap-4">
      <header className="flex flex-wrap items-center gap-3">
        <BotAvatar avatar={bot.avatar} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-medium">{bot.name}</h3>
          <p className="truncate text-xs text-muted-foreground">{bot.modelSelection.model}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!conversation.canOpen || opening}
          onClick={async () => {
            setOpening(true);
            await conversation.open(bot.id, closeBotDialog);
            setOpening(false);
          }}
        >
          {m(botsMessages.openConversationButton)}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!canRun || runPending}
          onClick={async () => {
            setRunPending(true);
            setRunError(null);
            const result = await runNow({ environmentId, input: { botId: bot.id } });
            setRunPending(false);
            setTab("runs");
            if (result._tag === "Failure") {
              const failure = Cause.findErrorOption(result.cause);
              setRunError(
                Option.isSome(failure) && failure.value._tag === "BotBusyError" ? "busy" : "failed",
              );
            }
          }}
        >
          {m(botsMessages.runNow)}
        </Button>
        <label className="flex items-center gap-2 text-sm">
          <Switch
            aria-label={m(botsMessages.enabled)}
            checked={enabled}
            disabled={!canToggle || busy}
            onCheckedChange={(next) => void toggle(next)}
          />
          {m(enabled ? botsMessages.enabled : botsMessages.disabled)}
        </label>
        <Menu>
          <MenuTrigger
            render={
              <Button variant="ghost" size="icon-xs" aria-label={m(botsMessages.botActions)} />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              variant="destructive"
              disabled={!canRemove || busy}
              onClick={() => {
                setError(enabled ? "enabled" : null);
                if (!enabled) setConfirm(true);
              }}
            >
              {m(botsMessages.deleteBot)}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </header>
      <div data-bot-management-tabs className="flex flex-wrap gap-1">
        {tabs.map(([id, label]) => (
          <Button
            key={id}
            data-bot-tab={id}
            size="xs"
            variant={id === tab ? "secondary" : "ghost"}
            aria-pressed={id === tab}
            onClick={() => setTab(id)}
          >
            {m(label)}
          </Button>
        ))}
      </div>
      {runError && (
        <p role="alert" className="text-sm text-destructive">
          {m(runError === "busy" ? botsMessages.runBusy : botsMessages.runFailed)}
        </p>
      )}
      {tab === "runs" ? (
        <BotRunList bot={bot} environmentId={environmentId} />
      ) : tab === "schedule" ? (
        bot.schedules.length > 0 ? (
          <ul className="divide-y divide-border">
            {bot.schedules.map((schedule) => (
              <ScheduleRow
                key={schedule.id}
                botId={bot.id}
                botEnabled={enabled}
                environmentId={environmentId}
                formatter={formatter}
                schedule={schedule}
              />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{m(botsMessages.none)}</p>
        )
      ) : tab === "home" ? (
        <BotHome bot={bot} environmentId={environmentId} />
      ) : (
        <BotSettingsForm bot={bot} environmentId={environmentId} onNavigate={closeBotDialog} />
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {m(error === "enabled" ? botsMessages.disableBeforeDelete : botsMessages.saveFailed)}
        </p>
      )}
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {m(botsMessages.deleteBot)} · {bot.name}
            </AlertDialogTitle>
            <AlertDialogDescription>{m(botsMessages.deleteConfirmation)}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {m(botsMessages.cancel)}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canRemove || busy}
              onClick={async () => {
                setBusy(true);
                const result = await remove({ environmentId, input: { botId: bot.id } });
                setBusy(false);
                setConfirm(false);
                if (result._tag === "Failure") {
                  setError("failed");
                }
              }}
            >
              {m(botsMessages.deleteBot)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}

function ScheduleRow({
  botId,
  botEnabled,
  environmentId,
  formatter,
  schedule,
}: {
  botId: BotId;
  botEnabled: boolean;
  environmentId: EnvironmentId;
  formatter: Intl.DateTimeFormat;
  schedule: BotSchedule;
}) {
  const m = useMessages();
  const promptId = useId();
  const canToggle = useAtomValue(botEnvironment.setScheduleEnabled.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(botEnvironment.setScheduleEnabled, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const toggle = async (enabled: boolean) => {
    setPending(true);
    setFailed(false);
    const result = await setEnabled({
      environmentId,
      input: { botId, scheduleId: schedule.id, enabled },
    });
    setPending(false);
    setFailed(result._tag === "Failure");
  };

  return (
    <li className="grid gap-1 py-2 text-sm">
      <div className="flex items-start justify-between gap-3">
        <span id={promptId} className="min-w-0 wrap-break-word">
          {schedule.prompt}
        </span>
        <Switch
          aria-labelledby={promptId}
          checked={schedule.enabled}
          disabled={!canToggle || pending}
          onCheckedChange={(enabled) => void toggle(enabled)}
        />
      </div>
      <span className="font-mono text-xs text-muted-foreground">
        {schedule.cron} · {m(schedule.enabled ? botsMessages.enabled : botsMessages.disabled)}
      </span>
      {botEnabled && schedule.enabled && schedule.nextDueAt && (
        <span className="text-xs">
          {m(botsMessages.nextDue)} ·{" "}
          <time dateTime={schedule.nextDueAt}>
            {formatter.format(new Date(schedule.nextDueAt))}
          </time>
        </span>
      )}
      <span className="text-xs">
        {m(botsMessages.scheduleLastResult)} ·{" "}
        {schedule.lastResult == null
          ? m(botsMessages.none)
          : schedule.lastResult.status === "skipped"
            ? m(botsMessages.scheduleSkippedBusy)
            : m(runStatusMessages[schedule.lastResult.status])}
      </span>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {m(botsMessages.scheduleSaveFailed)}
        </p>
      )}
    </li>
  );
}
