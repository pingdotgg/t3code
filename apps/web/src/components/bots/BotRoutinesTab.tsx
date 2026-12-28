import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import type { Bot, BotRoutinesOverview, RoutineHealth } from "@t3tools/contracts/bots";
import type { BotSkillName } from "@t3tools/contracts/botSkills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask, ScheduledTaskOutput } from "@t3tools/contracts/scheduledTask";
import { Link } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, msg, useGT, useLocale, useMessages } from "gt-react";
import {
  CopyIcon,
  ExternalLinkIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { botsEnvironment } from "~/state/bots";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { routinePauseText, spendText } from "../comms/comms.logic";
import { RoutineImportSectionBody } from "../comms/CommsRoutineImport";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { BotConfirmDialog } from "./BotConfirmDialog";
import { BotRoutineEditor } from "./BotRoutineEditor";

const HEALTH_LABELS = {
  ok: msg({ context: "routine health" })`OK`,
  degraded: msg({ context: "routine health" })`Degraded`,
  failing: msg({ context: "routine health" })`Failing`,
  auth_failed: msg({
    context: "routine health: a connector refused the bot's credentials",
  })`Sign-in failed`,
} as const satisfies Record<RoutineHealth, unknown>;

const HEALTH_VARIANTS = {
  ok: "success",
  degraded: "warning",
  failing: "error",
  auth_failed: "error",
} as const satisfies Record<RoutineHealth, string>;

function RoutineHealthBadge({ health }: { readonly health: RoutineHealth }) {
  const m = useMessages();
  return <Badge variant={HEALTH_VARIANTS[health]}>{m(HEALTH_LABELS[health])}</Badge>;
}

const parseUsd = (text: string): number | null | undefined => {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed.replace(/^\$/, ""));
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

const usdDraft = (value: number | null) => (value === null ? "" : String(value));

function outputLabel(
  outputs: ReadonlyArray<ScheduledTaskOutput> | undefined,
  gt: ReturnType<typeof useGT>,
): string | null {
  const first = outputs?.[0];
  if (!first || first.type === "none") return null;
  if (first.type === "slack_post") {
    return first.thread === "trigger"
      ? gt`Posts to Slack thread`
      : gt`Posts to Slack ${{ channel: first.channel ?? "" }}`;
  }
  if (first.type === "pr_comment") {
    return first.repo
      ? gt`Comments on ${{ repo: first.repo }}#${{ pr: first.pr ?? 0 }}`
      : gt`Comments on triggering PR`;
  }
  return gt`Posts to Team Relay`;
}

/** Dedicated Routines tab for a single bot: live routines CRUD, health, spend, limits and import. */
export function BotRoutinesTab({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const overview = useEnvironmentQuery(
    botsEnvironment.routines({ environmentId, input: { botId: bot.id } }),
  );
  const skillsQuery = useEnvironmentQuery(
    botsEnvironment.skills({ environmentId, input: { botId: bot.id } }),
  );
  const tasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const tasksData = AsyncResult.isSuccess(tasksResult) ? tasksResult.value : null;
  const botTasks = (tasksData?.tasks ?? []).filter((task) => task.botId === bot.id);
  const availableSkills: ReadonlyArray<BotSkillName> = (skillsQuery.data?.skills ?? [])
    .filter((skill) => skill.acceptedVersion !== null)
    .map((skill) => skill.name);

  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "toggle bot routine",
    reportFailure: false,
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "run bot routine now",
    reportFailure: false,
  });
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "delete bot routine",
    reportFailure: false,
  });
  const { copyToClipboard } = useCopyToClipboard();

  const [editing, setEditing] = useState<ScheduledTask | "new" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);

  const summaryById = new Map(
    (overview.data?.routines ?? []).map((summary) => [summary.taskId, summary] as const),
  );

  const [pendingDelete, setPendingDelete] = useState<ScheduledTask | null>(null);
  const [deleting, setDeleting] = useState(false);

  const toggleTask = async (task: ScheduledTask, enabled: boolean) => {
    setActionError(null);
    const result = await setTaskEnabled({ environmentId, input: { id: task.id, enabled } });
    if (result._tag !== "Success") {
      setActionError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not update the routine.`,
      );
    } else {
      overview.refresh();
    }
  };

  const runNow = async (task: ScheduledTask) => {
    setActionError(null);
    const result = await runTaskNow({ environmentId, input: { id: task.id } });
    if (result._tag !== "Success") {
      setActionError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not run the routine.`,
      );
    } else {
      overview.refresh();
    }
  };

  const removeTask = async (task: ScheduledTask) => {
    setActionError(null);
    setDeleting(true);
    const result = await deleteTask({ environmentId, input: { id: task.id } });
    setDeleting(false);
    setPendingDelete(null);
    if (result._tag !== "Success") {
      setActionError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not delete the routine.`,
      );
    } else {
      overview.refresh();
    }
  };

  const copyWebhook = (task: ScheduledTask) => {
    if (!task.webhook) return;
    const resolved = webhookAddress(task.webhook, httpBaseUrl, messages);
    if (!resolved.copyable) return;
    copyToClipboard(resolved.address, undefined);
    setCopiedTaskId(task.id);
  };

  const data = overview.data;

  return (
    <div className="grid gap-8">
      <SettingsSection
        id="bot-routines-list"
        title={gt`Routines`}
        description={
          data
            ? [
                spendText(data.spentTodayUsd, data.limits.dailyBudgetUsd, messages),
                gt`${{ count: data.routines.length }} of ${{ cap: data.routineCap }} routines`,
                data.pause === null ? null : routinePauseText(data.pause, messages),
              ]
                .filter((part) => part !== null)
                .join(" · ")
            : gt`Scheduled and event-triggered tasks this bot runs on its own.`
        }
        headerAction={
          <div className="flex items-center gap-2">
            {data ? <RoutineHealthBadge health={data.health} /> : null}
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate || editing !== null}
              onClick={() => setEditing("new")}
            >
              <PlusIcon className="size-3.5" />
              <T>New routine</T>
            </Button>
          </div>
        }
      >
        {actionError ? (
          <p role="alert" className="px-3 py-2 text-sm text-destructive sm:px-4">
            {actionError}
          </p>
        ) : null}

        {editing !== null ? (
          <div className="px-3 py-3 sm:px-4">
            <BotRoutineEditor
              key={editing === "new" ? "new" : editing.id}
              environmentId={environmentId}
              bot={bot}
              task={editing === "new" ? null : editing}
              availableSkills={availableSkills}
              onClose={() => setEditing(null)}
              onSaved={() => overview.refresh()}
            />
          </div>
        ) : null}

        {tasksData === null && overview.isPending ? (
          <div className="grid gap-2 px-4 py-3">
            <Skeleton className="h-10 w-full" />
          </div>
        ) : botTasks.length === 0 ? (
          <SettingsRow
            title={gt`No routines yet`}
            description={gt`Create a schedule, Slack, GitHub, or Gmail routine, or import existing ones below.`}
          />
        ) : (
          botTasks.map((task) => {
            const summary = summaryById.get(task.id);
            const scheduleText = scheduleLabel(
              task.schedule,
              timestampFormat,
              task.timeZone ?? tasksData?.timeZone,
              task.nextRunAt,
              messages,
              locale,
            );
            const outText = outputLabel(task.outputs, gt);
            const resolvedWebhook = task.webhook
              ? webhookAddress(task.webhook, httpBaseUrl, messages)
              : null;
            const webhookUrl = resolvedWebhook?.copyable ? resolvedWebhook.address : null;
            const metaParts = [
              scheduleText,
              outText,
              summary ? spendText(summary.spentTodayUsd, null, messages) : null,
              summary?.lastRun
                ? gt`last run $${{ cost: summary.lastRun.costUsd.toFixed(2) }}`
                : null,
              summary?.pause ? routinePauseText(summary.pause, messages) : null,
              task.lastRunError ? task.lastRunError : null,
            ].filter((part) => part !== null);

            return (
              <SettingsRow
                key={task.id}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{task.title}</span>
                    {summary ? <RoutineHealthBadge health={summary.health} /> : null}
                    {!task.enabled ? (
                      <Badge variant="outline">{gt({ context: "routine state" })`Paused`}</Badge>
                    ) : null}
                  </span>
                }
                description={metaParts.join(" · ")}
                control={
                  <div className="flex items-center gap-1">
                    <Switch
                      checked={task.enabled}
                      disabled={!canOperate}
                      onCheckedChange={(checked) => void toggleTask(task, Boolean(checked))}
                      aria-label={gt`Enable ${{ title: task.title }}`}
                    />
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={!canOperate}
                      aria-label={gt`Run ${{ title: task.title }} now`}
                      onClick={() => void runNow(task)}
                    >
                      <PlayIcon className="size-3.5" />
                    </Button>
                    {webhookUrl ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={
                          copiedTaskId === task.id
                            ? gt`Webhook URL copied`
                            : gt`Copy webhook URL for ${{ title: task.title }}`
                        }
                        onClick={() => copyWebhook(task)}
                      >
                        <CopyIcon className="size-3.5" />
                      </Button>
                    ) : null}
                    {task.threadId ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Open thread for ${{ title: task.title }}`}
                        render={
                          <Link
                            to="/$environmentId/$threadId"
                            params={buildThreadRouteParams(
                              scopeThreadRef(environmentId, task.threadId),
                            )}
                          />
                        }
                      >
                        <ExternalLinkIcon className="size-3.5" />
                      </Button>
                    ) : null}
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={!canOperate}
                      aria-label={gt`Edit ${{ title: task.title }}`}
                      onClick={() => setEditing(task)}
                    >
                      <PencilIcon className="size-3.5" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={!canOperate}
                      aria-label={gt`Delete ${{ title: task.title }}`}
                      onClick={() => setPendingDelete(task)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                }
              />
            );
          })
        )}

        {data && data.alerts.length > 0 ? (
          <div className="border-t border-border/60 px-3 py-3 sm:px-4">
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">
              <T>Recent alerts</T>
            </p>
            <ul className="grid gap-1 text-sm" aria-label={gt`Alerts`}>
              {data.alerts.slice(0, 5).map((alert) => (
                <li key={alert.id} className="text-warning-foreground">
                  {alert.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </SettingsSection>

      {data ? (
        <BotRoutineLimitsSection
          key={`${data.botId}:${data.limits.dailyBudgetUsd}:${data.limits.runCostCapUsd}:${data.ownerDailyBudgetUsd}:${data.limits.routineCapOverride}`}
          environmentId={environmentId}
          overview={data}
        />
      ) : null}

      <RoutineImportSectionBody environmentId={environmentId} />
      <BotConfirmDialog
        open={pendingDelete !== null}
        busy={deleting}
        title={gt`Delete routine "${{ title: pendingDelete?.title ?? "" }}"?`}
        description={gt`This cannot be undone.`}
        confirmLabel={<T>Delete routine</T>}
        onConfirm={() => {
          if (pendingDelete !== null) void removeTask(pendingDelete);
        }}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      />
    </div>
  );
}

function BotRoutineLimitsSection({
  environmentId,
  overview,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: BotRoutinesOverview;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useAtomValue(botsEnvironment.setRoutineLimits.permissionAtom(environmentId));
  const canAdmin = useAtomValue(botsEnvironment.setRoutineCap.permissionAtom(environmentId));
  const setLimits = useAtomCommand(botsEnvironment.setRoutineLimits, {
    label: "set bot routine limits",
    reportFailure: false,
  });
  const setCap = useAtomCommand(botsEnvironment.setRoutineCap, {
    label: "set bot routine cap",
    reportFailure: false,
  });
  const [draft, setDraft] = useState(() => ({
    daily: usdDraft(overview.limits.dailyBudgetUsd),
    run: usdDraft(overview.limits.runCostCapUsd),
    owner: usdDraft(overview.ownerDailyBudgetUsd),
    cap:
      overview.limits.routineCapOverride === null ? "" : String(overview.limits.routineCapOverride),
  }));
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const report = (result: { readonly _tag: string }) => {
    if (result._tag === "Success") return true;
    setFailure(botFailure(squashAtomCommandFailure(result as never)) ?? gt`The request failed.`);
    return false;
  };

  const save = async () => {
    setFailure(null);
    setSaved(false);
    const daily = parseUsd(draft.daily);
    const run = parseUsd(draft.run);
    const owner = parseUsd(draft.owner);
    if (daily === undefined || run === undefined || owner === undefined) {
      setFailure(gt`Enter amounts in US dollars, or leave a field empty for no limit.`);
      return;
    }
    const ok = report(
      await setLimits({
        environmentId,
        input: {
          botId: overview.botId,
          dailyBudgetUsd: daily,
          runCostCapUsd: run,
          ownerDailyBudgetUsd: owner,
        },
      }),
    );
    if (!ok) return;
    if (canAdmin) {
      const cap = draft.cap.trim() === "" ? null : Number(draft.cap);
      if (cap !== null && (!Number.isInteger(cap) || cap < 0)) {
        setFailure(gt`The routine limit must be a whole number.`);
        return;
      }
      if (cap !== overview.limits.routineCapOverride) {
        const capOk = report(
          await setCap({
            environmentId,
            input: { botId: overview.botId, routineCapOverride: cap },
          }),
        );
        if (!capOk) return;
      }
    }
    setSaved(true);
  };

  const field = (
    key: keyof typeof draft,
    label: string,
    placeholder: string,
    disabled: boolean,
  ) => (
    <div className="grid gap-1">
      <Label htmlFor={`hub-${overview.botId}-${key}`}>{label}</Label>
      <Input
        id={`hub-${overview.botId}-${key}`}
        inputMode="decimal"
        value={draft[key]}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => {
          setSaved(false);
          setDraft((current) => ({ ...current, [key]: event.target.value }));
        }}
      />
    </div>
  );

  return (
    <SettingsSection
      id="bot-routine-limits"
      title={gt`Budgets and limits`}
      description={gt`${{ spend: spendText(overview.ownerSpentTodayUsd, overview.ownerDailyBudgetUsd, messages) }} across all of the owner's bots today.`}
    >
      <div className="grid gap-3 px-3 py-3 sm:px-4">
        <div className="grid items-end gap-3 sm:grid-cols-4">
          {field("daily", gt`Bot daily budget (USD)`, gt`No limit`, !canOperate)}
          {field("run", gt`Cost cap per run (USD)`, gt`No limit`, !canOperate)}
          {field("owner", gt`Owner daily budget (USD)`, gt`No limit`, !canOperate)}
          {field("cap", gt`Routine limit (Admin)`, String(overview.routineCap), !canAdmin)}
        </div>
        {failure ? (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" disabled={!canOperate} onClick={() => void save()}>
            <T>Save limits</T>
          </Button>
          {saved ? (
            <span className="text-xs text-muted-foreground">
              <T>Saved</T>
            </span>
          ) : null}
        </div>
      </div>
    </SettingsSection>
  );
}
