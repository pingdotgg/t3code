import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  WEBHOOK_FILTER_OPS,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ScheduledTaskId,
  ScheduledTaskThreadMode,
  scheduledTaskThreadMode,
  ThreadId,
  isWebhookDedupeTemplate,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  type ScheduledTask,
  type ScheduledTaskRunStatus,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { TimestampFormat } from "@t3tools/contracts/settings";

import type { ProjectItem } from "../../model.ts";
import { DataModelOptionValue } from "./DataModelPicker.ts";
import { formatDateTimeTimestamp, formatTimeOfDay } from "../../lib/time.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

// A port of apps/web's scheduledTasksSettings.logic.ts for the Effect UI form. The signing
// secret is not part of the draft: the component keeps it redacted and the save adds it last.

export const WebhookFilterOp = Schema.Literals([
  "equals",
  "notEquals",
  "in",
  "startsWith",
  "exists",
]);
export type WebhookFilterOp = typeof WebhookFilterOp.Type;

export const FilterDraft = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  op: WebhookFilterOp,
  value: Schema.String,
});
export type FilterDraft = typeof FilterDraft.Type;

export const webhookFilterOpChoices = (resolve: MFunctionType = mFallback) =>
  WEBHOOK_FILTER_OPS.map((entry) => ({ value: entry.op, label: resolve(entry.label) }));

export const newFilterDraft = (): FilterDraft => emptyWebhookFilterDraft();

export const ScheduleMode = Schema.Literals(["fixed", "once", "interval", "webhook"]);
export type ScheduleMode = typeof ScheduleMode.Type;
export const WorkspaceMode = Schema.Literals(["root", "worktree", "existing_worktree"]);
export type WorkspaceMode = typeof WorkspaceMode.Type;

export const TaskDraft = Schema.Struct({
  editingId: Schema.NullOr(ScheduledTaskId),
  title: Schema.String,
  prompt: Schema.String,
  enabled: Schema.Boolean,
  projectId: Schema.NullOr(ProjectId),
  scheduleMode: ScheduleMode,
  intervalMinutes: Schema.String,
  timeOfDay: Schema.String,
  weekdays: Schema.Array(Schema.Number),
  runAt: Schema.String,
  savedRunAt: Schema.String,
  workspaceMode: WorkspaceMode,
  baseRef: Schema.String,
  startFromOrigin: Schema.Boolean,
  existingWorktreePath: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.String,
  savedThreadId: Schema.NullOr(ThreadId),
  threadMode: ScheduledTaskThreadMode,
  modelInstanceId: Schema.NullOr(ProviderInstanceId),
  model: Schema.String,
  /** The model's own options, such as reasoning effort (apps/web's TraitsPicker). */
  modelOptions: Schema.Array(DataModelOptionValue),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  signatureEnabled: Schema.Boolean,
  signatureHeader: Schema.String,
  signatureEncoding: Schema.Literals(["hex", "base64"]),
  signaturePrefix: Schema.String,
  hasStoredSecret: Schema.Boolean,
  maxDeliveryAgeMinutes: Schema.String,
  replayKey: Schema.String,
  coalesceKey: Schema.String,
  coalesceWindowSeconds: Schema.String,
  filters: Schema.Array(FilterDraft),
  savedFilters: Schema.Array(FilterDraft),
});
export type TaskDraft = typeof TaskDraft.Type;

export const ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
/** Abbreviated weekday name in the UI language, 0 = Sunday. */
export function weekdayShortLabel(day: number, locale?: string): string {
  // 2024-01-07 was a Sunday.
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(2024, 0, 7 + day)),
  );
}

/** Formats a date as a `datetime-local` input value in the browser's time zone. */
export function toDateTimeLocalValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function newTaskDraft(project: ProjectItem | undefined): TaskDraft {
  return {
    editingId: null,
    title: "",
    prompt: "",
    enabled: true,
    projectId: project?.id ?? null,
    scheduleMode: "fixed",
    intervalMinutes: "60",
    timeOfDay: "09:00",
    weekdays: [...ALL_WEEKDAYS],
    runAt: "",
    savedRunAt: "",
    workspaceMode: "worktree",
    baseRef: "",
    startFromOrigin: true,
    existingWorktreePath: "",
    threadId: null,
    threadTitle: "",
    savedThreadId: null,
    threadMode: "new_thread",
    modelInstanceId: project?.defaultProvider ?? null,
    model: project?.defaultModel ?? "",
    modelOptions: [],
    runtimeMode: "full-access",
    interactionMode: "default",
    signatureEnabled: false,
    signatureHeader: "x-hub-signature-256",
    signatureEncoding: "hex",
    signaturePrefix: "sha256=",
    hasStoredSecret: false,
    maxDeliveryAgeMinutes: "",
    replayKey: "",
    coalesceKey: "",
    coalesceWindowSeconds: "",
    filters: [],
    savedFilters: [],
  };
}

export function taskToDraft(task: ScheduledTask, threadTitle = ""): TaskDraft {
  const schedule = task.schedule;
  const filters = webhookFilterDrafts(schedule.type === "webhook" ? schedule.filters : undefined);
  const dedupe = schedule.type === "webhook" ? schedule.dedupe : undefined;
  const strategy = task.workspaceStrategy;
  const signature = schedule.type === "webhook" ? schedule.signature : null;
  return {
    editingId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    scheduleMode: schedule.type === "fixed_time" ? "fixed" : schedule.type,
    intervalMinutes:
      schedule.type === "interval" ? String(Math.max(1, schedule.everyMs / 60_000)) : "60",
    timeOfDay: schedule.type === "fixed_time" ? schedule.timeOfDay.padStart(5, "0") : "09:00",
    weekdays:
      schedule.type === "fixed_time" && schedule.weekdays && schedule.weekdays.length > 0
        ? [...schedule.weekdays]
        : [...ALL_WEEKDAYS],
    runAt: schedule.type === "once" ? toDateTimeLocalValue(new Date(schedule.runAt)) : "",
    savedRunAt: schedule.type === "once" ? schedule.runAt : "",
    workspaceMode: strategy.type,
    baseRef: strategy.type === "worktree" ? strategy.baseRef : "",
    startFromOrigin: strategy.type === "worktree" ? (strategy.startFromOrigin ?? false) : true,
    existingWorktreePath: strategy.type === "existing_worktree" ? strategy.worktreePath : "",
    threadId: task.threadId,
    threadTitle,
    savedThreadId: task.threadId,
    threadMode: scheduledTaskThreadMode(task),
    modelInstanceId: task.modelSelection.instanceId,
    model: task.modelSelection.model,
    modelOptions: (task.modelSelection.options ?? []).map(({ id, value }) => ({ id, value })),
    runtimeMode: task.runtimeMode,
    interactionMode: task.interactionMode,
    signatureEnabled: signature !== null,
    signatureHeader: signature?.header ?? "x-hub-signature-256",
    signatureEncoding: signature?.encoding ?? "hex",
    signaturePrefix: signature?.prefix ?? "sha256=",
    hasStoredSecret: task.webhook?.hasSecret ?? false,
    maxDeliveryAgeMinutes:
      schedule.type === "webhook" && schedule.maxDeliveryAgeMinutes != null
        ? String(schedule.maxDeliveryAgeMinutes)
        : "",
    replayKey: dedupe?.replayKey ?? "",
    coalesceKey: dedupe?.coalesceKey ?? "",
    coalesceWindowSeconds:
      dedupe?.coalesceWindowSeconds === undefined ? "" : String(dedupe.coalesceWindowSeconds),
    filters,
    savedFilters: filters,
  };
}

export const defaultWebhookPrompt = DEFAULT_WEBHOOK_PROMPT;

function webhookScheduleFromDraft(
  draft: TaskDraft,
  hasSecretDraft: boolean,
  resolve: MFunctionType,
): ScheduledTaskUpsertSchedule | string {
  const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
  if (maxDeliveryAgeMinutes === undefined)
    return resolve(
      msg("Enter whole minutes from 1 to {max}, or leave it blank.", {
        max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
      }),
    );
  if (
    draft.signatureEnabled &&
    (!draft.signatureHeader.trim() || (!hasSecretDraft && !draft.hasStoredSecret))
  )
    return resolve(msg("Enter the signature header and secret."));
  const replayKey = draft.replayKey.trim();
  const coalesceKey = draft.coalesceKey.trim();
  if (replayKey && !isWebhookDedupeTemplate(replayKey))
    return resolve(msg("Duplicate request key must contain a valid request placeholder."));
  if (coalesceKey && !isWebhookDedupeTemplate(coalesceKey))
    return resolve(msg("Coalesce key must contain a valid request placeholder."));
  const windowText = draft.coalesceWindowSeconds.trim();
  const coalesceWindowSeconds = windowText ? Number(windowText) : undefined;
  if (
    coalesceWindowSeconds !== undefined &&
    (!Number.isInteger(coalesceWindowSeconds) ||
      coalesceWindowSeconds < 10 ||
      coalesceWindowSeconds > 3600)
  )
    return resolve(msg("Coalesce window must be whole seconds from 10 to 3600."));
  const parsed = parseWebhookFilterDrafts(draft.filters, resolve);
  if ("error" in parsed) return parsed.error;
  return {
    type: "webhook",
    signature: draft.signatureEnabled
      ? {
          header: draft.signatureHeader.trim(),
          encoding: draft.signatureEncoding,
          prefix: draft.signaturePrefix,
        }
      : null,
    maxDeliveryAgeMinutes,
    dedupe: {
      ...(replayKey ? { replayKey } : {}),
      ...(coalesceKey ? { coalesceKey } : {}),
      ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
    },
    // Only edited filters are sent; the server keeps the stored ones otherwise.
    ...(webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
      ? { filters: parsed.filters }
      : {}),
  };
}

function scheduleFromDraft(
  draft: TaskDraft,
  hasSecretDraft: boolean,
  resolve: MFunctionType,
): ScheduledTaskUpsertSchedule | string {
  switch (draft.scheduleMode) {
    case "once": {
      const runAt = new Date(draft.runAt);
      if (Number.isNaN(runAt.getTime())) return resolve(msg("Pick a date and time."));
      if (toDateTimeLocalValue(runAt) !== draft.runAt)
        return resolve(msg("That time does not exist in your time zone."));
      const saved = draft.savedRunAt ? new Date(draft.savedRunAt) : null;
      return {
        type: "once",
        runAt:
          saved !== null && toDateTimeLocalValue(saved) === draft.runAt
            ? draft.savedRunAt
            : runAt.toISOString(),
      };
    }
    case "interval": {
      const everyMs = Math.round(Number(draft.intervalMinutes) * 60_000);
      if (!Number.isSafeInteger(everyMs) || everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS)
        return resolve(msg("Enter an interval of at least one minute."));
      return { type: "interval", everyMs };
    }
    case "webhook":
      return webhookScheduleFromDraft(draft, hasSecretDraft, resolve);
    case "fixed": {
      if (!/^([01]?\d|2[0-3]):([0-5]\d)$/.test(draft.timeOfDay))
        return resolve(msg("Pick a time."));
      if (draft.weekdays.length === 0) return resolve(msg("Pick at least one day."));
      const everyDay = draft.weekdays.length === 7;
      return {
        type: "fixed_time",
        timeOfDay: draft.timeOfDay,
        ...(everyDay ? {} : { weekdays: draft.weekdays.toSorted() }),
      };
    }
  }
}

/** The upsert a draft saves, or the reason it can't be saved yet. */
export function draftToUpsert(
  draft: TaskDraft,
  hasSecretDraft: boolean,
  resolve: MFunctionType = mFallback,
): { readonly input: Omit<ScheduledTaskUpsertInput, "commandId"> } | { readonly error: string } {
  if (!draft.title.trim() || !draft.prompt.trim() || !draft.projectId || !draft.model.trim()) {
    return { error: resolve(msg("Add a title, prompt, project, and model.")) };
  }
  if (draft.modelInstanceId === null)
    return { error: resolve(msg("Choose a provider for the model.")) };
  if (draft.workspaceMode === "existing_worktree" && !draft.existingWorktreePath.trim()) {
    return { error: resolve(msg("Enter the path of the checkout to run in.")) };
  }
  const schedule = scheduleFromDraft(draft, hasSecretDraft, resolve);
  if (typeof schedule === "string") return { error: schedule };
  const modelSelection: ModelSelection = {
    instanceId: draft.modelInstanceId,
    model: draft.model.trim(),
    ...(draft.modelOptions.length > 0 ? { options: draft.modelOptions } : {}),
  };
  return {
    input: {
      ...(draft.editingId ? { id: draft.editingId, requireExisting: true } : {}),
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      enabled: draft.enabled,
      schedule,
      projectId: draft.projectId,
      threadId: draft.threadId,
      ...(draft.threadId === null && draft.savedThreadId !== null ? { unbindThread: true } : {}),
      ...(draft.threadId ? { threadMode: draft.threadMode } : {}),
      workspaceStrategy:
        draft.workspaceMode === "root"
          ? { type: "root" }
          : draft.workspaceMode === "existing_worktree"
            ? { type: "existing_worktree", worktreePath: draft.existingWorktreePath.trim() }
            : {
                type: "worktree",
                baseRef: scheduledTaskWorktreeBaseRef(draft.baseRef, []),
                startFromOrigin: draft.startFromOrigin,
              },
      modelSelection,
      runtimeMode: draft.runtimeMode,
      interactionMode: draft.interactionMode,
      creationSource: "web",
    },
  };
}

export function scheduleLabel(
  schedule: ScheduledTaskSchedule,
  timestampFormat: TimestampFormat,
  timeZone: string | null,
  runAt: string | null,
  resolve: MFunctionType = mFallback,
  locale?: string,
): string {
  if (schedule.type === "webhook") return resolve(msg("On webhook"));
  if (schedule.type === "once") {
    return resolve(
      msg("Once, {time}", { time: formatDateTimeTimestamp(schedule.runAt, timestampFormat) }),
    );
  }
  if (schedule.type === "interval") {
    const minutes = schedule.everyMs / 60_000;
    return Number.isInteger(minutes)
      ? resolve(msg("Every {minutes} min", { minutes }))
      : resolve(msg("Every {seconds} sec", { seconds: Math.round(schedule.everyMs / 1000) }));
  }
  const weekdays = schedule.weekdays ?? [];
  const time = formatTimeOfDay(schedule.timeOfDay, timestampFormat);
  const zone = scheduleTimeZoneLabel(timeZone ?? undefined, runAt);
  if (weekdays.length === 0) {
    return zone === undefined
      ? resolve(msg("Daily at {time}", { time }))
      : resolve(msg("Daily at {time} {zone}", { time, zone }));
  }
  if (weekdays.length === 5 && weekdays.every((day) => day >= 1 && day <= 5)) {
    return zone === undefined
      ? resolve(msg("Weekdays at {time}", { time }))
      : resolve(msg("Weekdays at {time} {zone}", { time, zone }));
  }
  const days = weekdays
    .map((day) => (day >= 0 && day <= 6 ? weekdayShortLabel(day, locale) : ""))
    .join(", ");
  return zone === undefined
    ? resolve(msg("{days} at {time}", { days, time }))
    : resolve(msg("{days} at {time} {zone}", { days, time, zone }));
}

export const RUN_STATUS_LABELS: Record<ScheduledTaskRunStatus, string> = {
  never: msg("Never run"),
  running: msg("Running", { $context: "scheduled task run status" }),
  succeeded: msg("Succeeded"),
  failed: msg("Failed", { $context: "scheduled task run status" }),
};

export const RUN_STATUS_VARIANTS = {
  never: "outline",
  running: "info",
  succeeded: "success",
  failed: "error",
} as const satisfies Record<ScheduledTaskRunStatus, string>;

/** apps/web's deliveryOutcomeVariant; a delivery still waiting on its window reads as coalesced. */
export function webhookDeliveryVariant(delivery: {
  readonly outcome: string;
  readonly pendingWindow?: boolean | undefined;
}) {
  const outcome = delivery.pendingWindow ? "coalesced" : delivery.outcome;
  if (outcome === "accepted") return "success";
  if (
    outcome === "duplicate" ||
    outcome === "coalesced" ||
    outcome === "disabled" ||
    outcome === "rate_limited" ||
    outcome === "expired"
  ) {
    return "warning";
  }
  if (outcome === "dispatch_failed" || outcome === "rejected_signature") return "error";
  return "outline";
}

const WEBHOOK_DELIVERY_LABELS: Record<string, string> = {
  dispatch_failed: msg("Run failed"),
  duplicate: msg("Duplicate", { $context: "webhook delivery outcome" }),
  coalesced: msg("Coalesced"),
  filtered: msg("Filtered", { $context: "webhook delivery outcome" }),
  rejected_signature: msg("Bad signature"),
  disabled: msg("Task paused"),
  rate_limited: msg("Rate limited"),
  expired: msg("Too old"),
};

export function webhookDeliveryLabel(
  delivery: { readonly outcome: string; readonly pendingWindow?: boolean | undefined },
  resolve: MFunctionType = mFallback,
): string {
  if (delivery.outcome === "accepted") {
    return delivery.pendingWindow
      ? resolve(msg("Opened window"))
      : resolve(msg("Ran", { $context: "webhook delivery outcome" }));
  }
  const label = WEBHOOK_DELIVERY_LABELS[delivery.outcome];
  return label ? resolve(label) : delivery.outcome.replaceAll("_", " ");
}
