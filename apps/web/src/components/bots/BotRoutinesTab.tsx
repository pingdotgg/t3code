import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  isWebhookSignatureIncomplete,
  webhookSignatureDraft,
  webhookSignatureInput,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import type {
  BotRoutineSummary,
  BotWithLiveState,
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ScheduledTaskUpsertSchedule,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  CheckIcon,
  ClockIcon,
  CopyIcon,
  PlayIcon,
  PlusIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { toastManager } from "../ui/toast";
import { weekdayShortLabel } from "../settings/scheduledTasksSettings.logic";
import { formatRoutineScheduleSummary, isValidRoutineTimeOfDay } from "./botUiHelpers";

type RoutineTriggerKind = "interval" | "fixed_time" | "once" | "webhook";
const NO_PLAYBOOK_VALUE = "__none__";
const WEEKDAY_INDICES = [0, 1, 2, 3, 4, 5, 6] as const;

export function BotRoutinesTab({
  environmentId,
  bot,
  onSelectThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly onSelectThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolveMessages = useMessages();
  const routinesQuery = useEnvironmentQuery(
    botsEnvironment.routinesList({ environmentId, input: { botId: bot.id } }),
  );
  const playbooksQuery = useEnvironmentQuery(
    botsEnvironment.playbooksList({ environmentId, input: { botId: bot.id } }),
  );
  const upsertRoutine = useAtomCommand(botsEnvironment.routinesUpsert, { reportFailure: false });
  const deleteRoutine = useAtomCommand(botsEnvironment.routinesDelete, { reportFailure: false });
  const runTestRoutine = useAtomCommand(botsEnvironment.routinesRunTest, { reportFailure: false });
  const canUpsertRoutine = useAtomValue(
    botsEnvironment.routinesUpsert.permissionAtom(environmentId),
  );
  const canCreateRoutine = canUpsertRoutine && bot.archivedAt === null;
  const canDeleteRoutine = useAtomValue(
    botsEnvironment.routinesDelete.permissionAtom(environmentId),
  );
  const canRunTestRoutine =
    useAtomValue(botsEnvironment.routinesRunTest.permissionAtom(environmentId)) &&
    bot.archivedAt === null;
  const allProjects = useProjects();

  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);
  const assignedProjects =
    bot.assignedProjectIds.length > 0
      ? envProjects.filter((project) => bot.assignedProjectIds.includes(project.id))
      : envProjects;
  const selectableProjects = assignedProjects.length > 0 ? assignedProjects : envProjects;

  const routines = routinesQuery.data?.routines ?? [];
  const playbooks = playbooksQuery.data?.playbooks ?? [];

  const [formOpen, setFormOpen] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<ScheduledTaskId | null>(null);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [projectId, setProjectId] = useState<string>("");
  const [playbookSlug, setPlaybookSlug] = useState<string>(NO_PLAYBOOK_VALUE);
  const [triggerKind, setTriggerKind] = useState<RoutineTriggerKind>("interval");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [fixedTimeWeekdays, setFixedTimeWeekdays] = useState<ReadonlyArray<number> | undefined>(
    undefined,
  );
  const [onceRunAt, setOnceRunAt] = useState("");
  const [webhookSignature, setWebhookSignature] = useState(() => webhookSignatureDraft(null));
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<ScheduledTaskId | null>(null);
  const [copiedWebhookId, setCopiedWebhookId] = useState<ScheduledTaskId | null>(null);

  const toggleWeekday = (day: number) => {
    setFixedTimeWeekdays((current) => {
      const list = current ?? [];
      const next = list.includes(day)
        ? list.filter((entry) => entry !== day)
        : [...list, day].toSorted((a, b) => a - b);
      return next.length === 0 || next.length === 7 ? undefined : next;
    });
  };

  const handleCopyWebhookUrl = async (taskId: ScheduledTaskId, url: string) => {
    try {
      await writeTextToClipboard(url);
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not copy webhook URL`,
      });
      return;
    }
    setCopiedWebhookId(taskId);
    toastManager.add({
      type: "success",
      title: gt`Webhook URL copied`,
    });
  };

  const effectiveProjectId =
    projectId && selectableProjects.some((project) => project.id === projectId)
      ? projectId
      : (selectableProjects[0]?.id ?? "");

  const editingTask = routinesQuery.data?.routines.find(
    (routine) => routine.scheduledTaskId === editingTaskId,
  )?.task;

  const closeForm = () => {
    setFormOpen(false);
    setWebhookSignature((current) => ({ ...current, signatureSecret: "" }));
  };

  const openNewForm = () => {
    setFormOpen(true);
    setEditingTaskId(null);
    setTitle("");
    setPrompt("");
    setProjectId(selectableProjects[0]?.id ?? "");
    setPlaybookSlug(NO_PLAYBOOK_VALUE);
    setTriggerKind("interval");
    setIntervalMinutes("60");
    setTimeOfDay("09:00");
    setFixedTimeWeekdays(undefined);
    setOnceRunAt("");
    setWebhookSignature(webhookSignatureDraft(null));
  };

  const openEditForm = (routine: BotRoutineSummary) => {
    setFormOpen(true);
    setEditingTaskId(routine.scheduledTaskId);
    setTitle(routine.task.title);
    setPrompt(routine.task.prompt);
    setProjectId(routine.task.projectId);
    setPlaybookSlug(routine.playbookSlug ?? NO_PLAYBOOK_VALUE);
    setTriggerKind(routine.task.schedule.type);
    setFixedTimeWeekdays(undefined);
    setWebhookSignature((current) => ({ ...current, signatureSecret: "" }));
    if (routine.task.schedule.type === "interval") {
      setIntervalMinutes(String(Math.max(1, Math.round(routine.task.schedule.everyMs / 60_000))));
    } else if (routine.task.schedule.type === "fixed_time") {
      setTimeOfDay(routine.task.schedule.timeOfDay);
      setFixedTimeWeekdays(routine.task.schedule.weekdays);
    } else if (routine.task.schedule.type === "once") {
      setOnceRunAt(routine.task.schedule.runAt);
    } else if (routine.task.schedule.type === "webhook") {
      setWebhookSignature(webhookSignatureDraft(routine.task.schedule.signature));
    }
  };

  const buildSchedule = (): ScheduledTaskUpsertSchedule | null => {
    if (triggerKind === "interval") {
      const minutes = Number(intervalMinutes);
      if (!Number.isFinite(minutes) || minutes < 1) return null;
      return { type: "interval", everyMs: Math.round(minutes) * 60_000 };
    }
    if (triggerKind === "fixed_time") {
      if (!isValidRoutineTimeOfDay(timeOfDay)) return null;
      return {
        type: "fixed_time",
        timeOfDay: timeOfDay.trim(),
        ...(fixedTimeWeekdays && fixedTimeWeekdays.length > 0
          ? { weekdays: [...fixedTimeWeekdays] }
          : {}),
      };
    }
    if (triggerKind === "once") {
      if (onceRunAt.trim().length === 0) return null;
      return { type: "once", runAt: onceRunAt.trim() };
    }
    return {
      type: "webhook",
      signature: webhookSignatureInput(webhookSignature, editingTask?.schedule),
    };
  };

  const handleSave = async () => {
    if (saving || !canUpsertRoutine || (editingTaskId === null && bot.archivedAt !== null)) return;
    if (
      title.trim().length === 0 ||
      prompt.trim().length === 0 ||
      effectiveProjectId.length === 0
    ) {
      toastManager.add({
        type: "error",
        title: gt`Fill in title, project, and prompt`,
      });
      return;
    }
    const schedule = buildSchedule();
    if (schedule === null) {
      toastManager.add({
        type: "error",
        title: gt`Invalid schedule configuration`,
      });
      return;
    }

    if (isWebhookSignatureIncomplete(schedule, editingTask)) {
      toastManager.add({
        type: "error",
        title: gt`Signing secret is required`,
        description: gt`Enter the signature header and secret.`,
      });
      return;
    }

    setSaving(true);
    const result = await upsertRoutine({
      environmentId,
      input: {
        botId: bot.id,
        ...(editingTaskId !== null ? { scheduledTaskId: editingTaskId } : {}),
        title: title.trim(),
        prompt: prompt.trim(),
        projectId: effectiveProjectId as ProjectId,
        schedule,
        enabled: true,
        playbookSlug: playbookSlug === NO_PLAYBOOK_VALUE ? null : playbookSlug,
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to save routine`,
        description: failure instanceof Error ? failure.message : gt`Save failed.`,
      });
      return;
    }
    setWebhookSignature((current) => ({ ...current, signatureSecret: "" }));
    setFormOpen(false);
    toastManager.add({ type: "success", title: gt`Routine saved` });
  };

  const handleToggleEnabled = async (routine: BotRoutineSummary, enabled: boolean) => {
    const schedule: ScheduledTaskUpsertSchedule =
      routine.task.schedule.type === "interval"
        ? { type: "interval", everyMs: Math.max(60_000, routine.task.schedule.everyMs) }
        : routine.task.schedule.type === "fixed_time"
          ? {
              type: "fixed_time",
              timeOfDay: routine.task.schedule.timeOfDay,
              ...(routine.task.schedule.weekdays
                ? { weekdays: routine.task.schedule.weekdays }
                : {}),
            }
          : routine.task.schedule.type === "once"
            ? { type: "once", runAt: routine.task.schedule.runAt }
            : {
                type: "webhook",
                ...(routine.task.schedule.signature
                  ? { signature: routine.task.schedule.signature }
                  : {}),
              };

    const result = await upsertRoutine({
      environmentId,
      input: {
        botId: bot.id,
        scheduledTaskId: routine.scheduledTaskId,
        title: routine.task.title,
        prompt: routine.task.prompt,
        projectId: routine.task.projectId,
        schedule,
        enabled,
        playbookSlug: routine.playbookSlug,
      },
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to update routine`,
        description: failure instanceof Error ? failure.message : gt`Update failed.`,
      });
    }
  };

  const handleDelete = async (scheduledTaskId: ScheduledTaskId) => {
    const result = await deleteRoutine({
      environmentId,
      input: { botId: bot.id, scheduledTaskId },
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to delete routine`,
        description: failure instanceof Error ? failure.message : gt`Delete failed.`,
      });
      return;
    }
    toastManager.add({ type: "success", title: gt`Routine deleted` });
  };

  const handleRunTest = async (routine: BotRoutineSummary) => {
    if (testingId !== null) return;
    setTestingId(routine.scheduledTaskId);
    const result = await runTestRoutine({
      environmentId,
      input: { botId: bot.id, scheduledTaskId: routine.scheduledTaskId },
    });
    setTestingId(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Routine test failed`,
        description: failure instanceof Error ? failure.message : gt`Dispatch failed.`,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Routine test dispatched`,
    });
    if (result.value.threadId !== null) {
      onSelectThread(result.value.threadId);
    }
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          <T>Routines</T>
        </span>
        <Button
          variant="outline"
          size="xs"
          disabled={selectableProjects.length === 0 || !canCreateRoutine}
          onClick={openNewForm}
        >
          <PlusIcon />
          <T>New routine</T>
        </Button>
      </div>

      {formOpen ? (
        <div className="space-y-2.5 rounded-xl border bg-muted/20 p-3">
          <Input
            size="sm"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={gt`Routine title (e.g. Morning PR triage)`}
          />

          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>
                <T>Project</T>
              </Label>
              <Select
                value={effectiveProjectId}
                onValueChange={(value) => {
                  if (value !== null) setProjectId(value);
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {selectableProjects.find((project) => project.id === effectiveProjectId)
                      ?.title ?? effectiveProjectId}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {selectableProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1">
              <Label>
                <T>Trigger</T>
              </Label>
              <Select
                value={triggerKind}
                onValueChange={(value) => {
                  if (value !== null) setTriggerKind(value as RoutineTriggerKind);
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {triggerKind === "interval" ? (
                      <T>Interval</T>
                    ) : triggerKind === "fixed_time" ? (
                      <T>Fixed time</T>
                    ) : triggerKind === "once" ? (
                      <T>Once</T>
                    ) : (
                      <T>Webhook</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="interval">
                    <T>Interval</T>
                  </SelectItem>
                  <SelectItem value="fixed_time">
                    <T>Fixed time</T>
                  </SelectItem>
                  <SelectItem value="once">
                    <T>Once</T>
                  </SelectItem>
                  <SelectItem value="webhook">
                    <T>Webhook</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
          </div>

          {triggerKind === "interval" ? (
            <div className="space-y-1">
              <Label>
                <T>Every N minutes</T>
              </Label>
              <Input
                size="sm"
                type="number"
                min={1}
                value={intervalMinutes}
                onChange={(event) => setIntervalMinutes(event.target.value)}
              />
            </div>
          ) : triggerKind === "fixed_time" ? (
            <div className="space-y-2">
              <div className="space-y-1">
                <Label>
                  <T>Time of day (HH:MM)</T>
                </Label>
                <Input
                  size="sm"
                  value={timeOfDay}
                  onChange={(event) => setTimeOfDay(event.target.value)}
                  placeholder="09:00"
                />
              </div>
              <fieldset className="space-y-1">
                <legend className="text-xs font-medium text-foreground">
                  <T>Days of week (optional; leave empty for daily)</T>
                </legend>
                <div className="flex flex-wrap gap-1">
                  {WEEKDAY_INDICES.map((day) => {
                    const selected = fixedTimeWeekdays?.includes(day) === true;
                    return (
                      <Button
                        key={day}
                        type="button"
                        size="xs"
                        variant={selected ? "default" : "outline"}
                        aria-pressed={selected}
                        onClick={() => toggleWeekday(day)}
                      >
                        {weekdayShortLabel(day, locale)}
                      </Button>
                    );
                  })}
                </div>
              </fieldset>
            </div>
          ) : triggerKind === "once" ? (
            <div className="space-y-1">
              <Label>
                <T>Run at (ISO-8601 with offset)</T>
              </Label>
              <Input
                size="sm"
                value={onceRunAt}
                onChange={(event) => setOnceRunAt(event.target.value)}
                placeholder="2026-12-01T14:00:00Z"
              />
            </div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                size="sm"
                aria-label={gt`Signature header`}
                value={webhookSignature.signature.header}
                onChange={(event) => {
                  const header = event.target.value;
                  setWebhookSignature((current) => ({
                    ...current,
                    signature: { ...current.signature, header },
                  }));
                }}
                placeholder={gt`Signature header`}
              />
              <Input
                size="sm"
                type="password"
                autoComplete="off"
                aria-label={gt`Signing secret`}
                value={webhookSignature.signatureSecret}
                onChange={(event) => {
                  const signatureSecret = event.target.value;
                  setWebhookSignature((current) => ({ ...current, signatureSecret }));
                }}
                placeholder={
                  editingTask?.schedule.type === "webhook" && editingTask.webhook?.hasSecret
                    ? gt`Unchanged`
                    : gt`Signing secret`
                }
              />
            </div>
          )}

          {playbooks.length > 0 ? (
            <div className="space-y-1">
              <Label>
                <T>Playbook (optional)</T>
              </Label>
              <Select
                value={playbookSlug}
                onValueChange={(value) => {
                  if (value !== null) setPlaybookSlug(value);
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {playbooks.find((playbook) => playbook.slug === playbookSlug)?.title ?? (
                      <T>None</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NO_PLAYBOOK_VALUE}>
                    <T>None</T>
                  </SelectItem>
                  {playbooks.map((playbook) => (
                    <SelectItem key={playbook.slug} value={playbook.slug}>
                      {playbook.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          <Textarea
            rows={3}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={gt`Prompt to run when this routine triggers...`}
          />

          <div className="flex justify-end gap-2">
            <Button variant="outline" size="xs" onClick={closeForm}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              disabled={
                saving || !canUpsertRoutine || (editingTaskId === null && bot.archivedAt !== null)
              }
              onClick={() => void handleSave()}
            >
              <SaveIcon />
              {saving ? <T>Saving...</T> : <T>Save routine</T>}
            </Button>
          </div>
        </div>
      ) : null}

      {routines.length === 0 ? (
        <p className="py-4 text-xs text-muted-foreground">
          <T>No routines configured. Add a scheduled or webhook routine to automate this bot.</T>
        </p>
      ) : (
        <ul className="space-y-2">
          {routines.map((routine) => (
            <li
              key={routine.scheduledTaskId}
              className="list-none space-y-2 rounded-lg border p-3 text-xs [content-visibility:auto] [contain-intrinsic-block-size:auto_96px]"
            >
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => openEditForm(routine)}
                  className="min-w-0 flex-1 cursor-pointer text-left"
                >
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{routine.task.title}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge size="sm" variant="secondary">
                      {formatRoutineScheduleSummary(routine.task.schedule, resolveMessages, locale)}
                    </Badge>
                    {routine.playbookSlug ? (
                      <Badge size="sm" variant="outline">
                        {routine.playbookSlug}
                      </Badge>
                    ) : null}
                  </div>
                </button>
                <Switch
                  size="sm"
                  checked={routine.task.enabled}
                  disabled={!canUpsertRoutine}
                  aria-label={gt`Toggle routine enabled`}
                  onCheckedChange={(checked) => void handleToggleEnabled(routine, checked)}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={testingId !== null || !canRunTestRoutine}
                    onClick={() => void handleRunTest(routine)}
                  >
                    <PlayIcon />
                    {testingId === routine.scheduledTaskId ? <T>Running...</T> : <T>Run test</T>}
                  </Button>
                  {routine.task.webhook?.url ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        void handleCopyWebhookUrl(
                          routine.scheduledTaskId,
                          routine.task.webhook!.url!,
                        )
                      }
                    >
                      {copiedWebhookId === routine.scheduledTaskId ? <CheckIcon /> : <CopyIcon />}
                      {copiedWebhookId === routine.scheduledTaskId ? (
                        <T>Copied</T>
                      ) : (
                        <T>Copy webhook URL</T>
                      )}
                    </Button>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="ghost-destructive"
                  size="icon-xs"
                  disabled={!canDeleteRoutine}
                  aria-label={gt`Delete routine`}
                  onClick={() => void handleDelete(routine.scheduledTaskId)}
                >
                  <Trash2Icon />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
