import {
  cannotInheritWebhookSettings,
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  WEBHOOK_FILTER_OPS,
  webhookFilterDrafts,
  webhookDedupeDraft,
  webhookDedupeDraftChanged,
  webhookFilterDraftsChanged,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import {
  rebaseScheduledTaskFields,
  rebaseScheduledTaskSchedule,
  type RebasedDraft,
} from "@t3tools/client-runtime/scheduled-task-draft-rebase";
import {
  scheduledRunAtDraft,
  scheduleTimeZoneLabel,
  toDateTimeLocalValue,
} from "@t3tools/client-runtime/scheduled-task-time-zone";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskSendMode,
  ScheduledTaskThreadMode,
  scheduledTaskThreadMode,
  scheduledTaskEffectiveIntervalMs,
  isWebhookDedupeTemplate,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  type ScheduledTask,
  type ScheduledTaskRunStatus,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskUpsertSchedule,
  type ScheduledTaskWebhookFilter,
} from "@t3tools/contracts/scheduledTask";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";

import type { TimestampFormat } from "@t3tools/contracts/settings";

import type { ProjectItem } from "../../model.ts";
import type * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { DataModelOptionValue } from "./DataModelPicker.ts";
import { formatDateTimeTimestamp, formatTimeOfDay } from "../../lib/time.ts";
import { mSource, msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";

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

export const webhookFilterOpChoices = (resolve: M = mSource) =>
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
  /** The schedule type the form opened on; a new task has none. */
  savedScheduleType: Schema.optional(
    Schema.Literals(["interval", "fixed_time", "once", "webhook"]),
  ),
  intervalMinutes: Schema.String,
  timeOfDay: Schema.String,
  weekdays: Schema.Array(Schema.Number),
  runAt: Schema.String,
  /** The stored run time and how the form first showed it, sent back while the field is unedited. */
  savedRunAt: Schema.NullOr(Schema.Struct({ iso: Schema.String, local: Schema.String })),
  workspaceMode: WorkspaceMode,
  baseRef: Schema.String,
  startFromOrigin: Schema.Boolean,
  existingWorktreePath: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.String,
  savedThreadId: Schema.NullOr(ThreadId),
  threadMode: ScheduledTaskThreadMode,
  /** How a run reaches a thread that is still working: queued, or steering its turn. */
  sendMode: ScheduledTaskSendMode,
  /** The mode the form opened with: a save sends only an edited one. */
  savedSendMode: ScheduledTaskSendMode,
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
  /** The dedupe fields the form opened with: a save sends only edited ones. */
  savedReplayKey: Schema.String,
  savedCoalesceKey: Schema.String,
  savedCoalesceWindowSeconds: Schema.String,
  filters: Schema.Array(FilterDraft),
  savedFilters: Schema.Array(FilterDraft),
  gateScript: Schema.String,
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

/**
 * The model a new task starts on, as every client picks it: the project's default, then the
 * environment's, then the first model the picker lists. Without that environment's settings
 * yet, the project's own default.
 */
export function draftModelFor(
  project: ProjectItem | undefined,
  source: SettingsDataApi.DataScheduledTaskModelSource | null,
): Pick<TaskDraft, "modelInstanceId" | "model" | "modelOptions"> {
  if (
    source !== null &&
    (project === undefined || project.environmentId === source.environmentId)
  ) {
    const selection = scheduledTaskDefaultModel(
      source,
      project === undefined
        ? null
        : {
            id: project.id,
            defaultModelSelection:
              project.defaultProvider === null || project.defaultModel === null
                ? null
                : { instanceId: project.defaultProvider, model: project.defaultModel },
          },
    );
    return {
      modelInstanceId: selection?.instanceId ?? null,
      model: selection?.model ?? "",
      modelOptions: selection?.options ?? [],
    };
  }
  return {
    modelInstanceId: project?.defaultProvider ?? null,
    model: project?.defaultModel ?? "",
    modelOptions: [],
  };
}

export function newTaskDraft(
  project: ProjectItem | undefined,
  source: SettingsDataApi.DataScheduledTaskModelSource | null = null,
): TaskDraft {
  return {
    editingId: null,
    title: "",
    prompt: "",
    enabled: true,
    projectId: project?.id ?? null,
    scheduleMode: "fixed",
    intervalMinutes: "15",
    timeOfDay: "09:00",
    // apps/web starts a new task on weekdays.
    weekdays: [1, 2, 3, 4, 5],
    ...scheduledRunAtDraft(),
    workspaceMode: "worktree",
    baseRef: "",
    startFromOrigin: true,
    existingWorktreePath: "",
    threadId: null,
    threadTitle: "",
    savedThreadId: null,
    threadMode: "new_thread",
    sendMode: "queue",
    savedSendMode: "queue",
    ...draftModelFor(project, source),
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
    savedReplayKey: "",
    savedCoalesceKey: "",
    savedCoalesceWindowSeconds: "",
    filters: [],
    savedFilters: [],
    gateScript: "",
  };
}

/** The draft fields a saved workspace strategy fills. */
export const workspaceDraft = (strategy: ScheduledTask["workspaceStrategy"]) =>
  ({
    workspaceMode: strategy.type,
    baseRef: strategy.type === "worktree" ? strategy.baseRef : "",
    startFromOrigin: strategy.type === "worktree" ? (strategy.startFromOrigin ?? false) : true,
    existingWorktreePath: strategy.type === "existing_worktree" ? strategy.worktreePath : "",
  }) satisfies Partial<TaskDraft>;

export function taskToDraft(task: ScheduledTask, threadTitle = ""): TaskDraft {
  const schedule = task.schedule;
  const filters = webhookFilterDrafts(schedule.type === "webhook" ? schedule.filters : undefined);
  const dedupe = webhookDedupeDraft(schedule.type === "webhook" ? schedule.dedupe : undefined);
  const strategy = task.workspaceStrategy;
  const signature = schedule.type === "webhook" ? schedule.signature : null;
  return {
    editingId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    scheduleMode: schedule.type === "fixed_time" ? "fixed" : schedule.type,
    savedScheduleType: schedule.type,
    intervalMinutes:
      schedule.type === "interval"
        ? String(scheduledTaskEffectiveIntervalMs(schedule.everyMs) / 60_000)
        : "15",
    timeOfDay: schedule.type === "fixed_time" ? schedule.timeOfDay.padStart(5, "0") : "09:00",
    weekdays:
      schedule.type === "fixed_time" && schedule.weekdays && schedule.weekdays.length > 0
        ? [...schedule.weekdays]
        : [...ALL_WEEKDAYS],
    ...scheduledRunAtDraft(schedule.type === "once" ? schedule.runAt : undefined),
    ...workspaceDraft(strategy),
    threadId: task.threadId,
    threadTitle,
    savedThreadId: task.threadId,
    threadMode: scheduledTaskThreadMode(task),
    sendMode: task.sendMode,
    savedSendMode: task.sendMode,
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
    replayKey: dedupe.replayKey,
    coalesceKey: dedupe.coalesceKey,
    coalesceWindowSeconds: dedupe.coalesceWindowSeconds,
    savedReplayKey: dedupe.replayKey,
    savedCoalesceKey: dedupe.coalesceKey,
    savedCoalesceWindowSeconds: dedupe.coalesceWindowSeconds,
    filters,
    savedFilters: filters,
    gateScript: task.gateScript ?? "",
  };
}

/**
 * apps/web's rebaseTaskDraft: a live update of the task being edited. What the user changed stays,
 * the rest follows, and the fields a save compares against read the task as it is now.
 */
export function rebaseTaskDraft(
  session: RebasedDraft<TaskDraft>,
  task: ScheduledTask,
): RebasedDraft<TaskDraft> {
  const remote = taskToDraft(task);
  const { base, draft, kept } = rebaseScheduledTaskSchedule(
    "scheduleMode",
    [
      ["timeOfDay"],
      ["runAt", "savedRunAt"],
      ["weekdays"],
      ["intervalMinutes"],
      ["signatureEnabled", "signatureHeader", "signatureEncoding", "signaturePrefix"],
      ["maxDeliveryAgeMinutes"],
      ["replayKey", "savedReplayKey"],
      ["coalesceKey", "savedCoalesceKey"],
      ["coalesceWindowSeconds", "savedCoalesceWindowSeconds"],
      ["filters", "savedFilters"],
    ],
    rebaseScheduledTaskFields(
      {
        fields: [
          ["title"],
          ["prompt"],
          ["enabled"],
          ["runtimeMode"],
          ["interactionMode"],
          ["sendMode"],
          ["gateScript"],
          ["modelInstanceId", "model", "modelOptions"],
        ],
        destination: ["projectId", "threadId", "threadTitle", "threadMode"],
        workspace: ["workspaceMode", "baseRef", "startFromOrigin", "existingWorktreePath"],
      },
      session,
      remote,
    ),
    remote,
  );
  return {
    base,
    kept,
    draft: {
      ...draft,
      // A thread bound elsewhere during the edit is not the user's to drop.
      savedThreadId: base.threadId,
      savedSendMode: remote.sendMode,
      savedScheduleType: base.scheduleMode === "fixed" ? "fixed_time" : base.scheduleMode,
      hasStoredSecret: remote.hasStoredSecret,
    },
  };
}

export const defaultWebhookPrompt = DEFAULT_WEBHOOK_PROMPT;

/** Why a draft can't be saved, as apps/web's toast titles and describes it. */
export interface DraftProblem {
  readonly title: string;
  readonly description: string;
}

/** apps/web's scheduleDraftErrors: every problem with the draft's schedule, in its order. */
function scheduleProblems(draft: TaskDraft, resolve: M): ReadonlyArray<DraftProblem> {
  const invalidRunTime = (description: string) => [
    { title: resolve(msg("Invalid run time")), description },
  ];
  if (draft.scheduleMode === "once") {
    if (draft.savedRunAt?.local === draft.runAt) return [];
    const runAt = new Date(draft.runAt);
    if (Number.isNaN(runAt.getTime())) return invalidRunTime(resolve(msg("Pick a date and time.")));
    // A time skipped by a daylight saving change parses to a different clock time.
    if (toDateTimeLocalValue(runAt) !== draft.runAt)
      return invalidRunTime(resolve(msg("That time does not exist in your time zone.")));
    return [];
  }
  if (draft.scheduleMode === "fixed" && !/^([01]?\d|2[0-3]):([0-5]\d)$/.test(draft.timeOfDay))
    return invalidRunTime(resolve(msg("Pick a time.")));
  if (draft.scheduleMode !== "webhook") return [];
  if (parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes) === undefined)
    return [
      {
        title: resolve(msg("Invalid age limit")),
        description: resolve(
          msg`Enter whole minutes from 1 to ${{ max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }}, or leave it blank.`,
        ),
      },
    ];
  const problems: Array<DraftProblem> = [];
  for (const [description, value] of [
    [msg("Duplicate request key must contain a valid request placeholder."), draft.replayKey],
    [msg("Coalesce key must contain a valid request placeholder."), draft.coalesceKey],
  ] as const) {
    if (value.trim() && !isWebhookDedupeTemplate(value.trim()))
      problems.push({
        title: resolve(msg("Invalid webhook settings")),
        description: resolve(description),
      });
  }
  const window = draft.coalesceWindowSeconds.trim();
  if (window && (!Number.isInteger(Number(window)) || Number(window) < 10 || Number(window) > 3600))
    problems.push({
      title: resolve(msg("Invalid webhook settings")),
      description: resolve(msg("Coalesce window must be whole seconds from 10 to 3600.")),
    });
  return problems;
}

/** The schedule a draft saves; call only once `scheduleProblems` found nothing. */
function scheduleFromDraft(
  draft: TaskDraft,
  filters: ReadonlyArray<ScheduledTaskWebhookFilter>,
  sendWebhookSettings: boolean,
): ScheduledTaskUpsertSchedule {
  switch (draft.scheduleMode) {
    case "once": {
      const saved = draft.savedRunAt;
      if (saved?.local === draft.runAt) return { type: "once", runAt: saved.iso };
      return { type: "once", runAt: new Date(draft.runAt).toISOString() };
    }
    case "interval":
      return { type: "interval", everyMs: Math.round(Number(draft.intervalMinutes) * 60_000) };
    case "webhook": {
      const replayKey = draft.replayKey.trim();
      const coalesceKey = draft.coalesceKey.trim();
      const windowText = draft.coalesceWindowSeconds.trim();
      return {
        type: "webhook",
        signature: draft.signatureEnabled
          ? {
              header: draft.signatureHeader.trim(),
              encoding: draft.signatureEncoding,
              prefix: draft.signaturePrefix,
            }
          : null,
        maxDeliveryAgeMinutes: parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes) ?? null,
        // Untouched dedupe settings are left out; the server keeps the stored ones.
        ...(sendWebhookSettings || webhookDedupeDraftChanged(draft)
          ? {
              dedupe: {
                ...(replayKey ? { replayKey } : {}),
                ...(coalesceKey ? { coalesceKey } : {}),
                ...(windowText ? { coalesceWindowSeconds: Number(windowText) } : {}),
              },
            }
          : {}),
        // Only edited filters are sent; the server keeps the stored ones otherwise.
        ...(sendWebhookSettings || webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
          ? { filters }
          : {}),
      };
    }
    case "fixed": {
      // No day picked runs every day, as all seven do.
      const everyDay = draft.weekdays.length === 0 || draft.weekdays.length === 7;
      return {
        type: "fixed_time",
        timeOfDay: draft.timeOfDay,
        ...(everyDay ? {} : { weekdays: draft.weekdays.toSorted() }),
      };
    }
  }
}

/**
 * The upsert a draft saves, or why it can't be saved yet, checked in apps/web's order so the
 * same draft names the same problems.
 */
export function draftToUpsert(
  draft: TaskDraft,
  hasSecretDraft: boolean,
  resolve: M = mSource,
  /** Only where the task's environment saves gate scripts, as apps/web sends it. */
  gateScripts = false,
  /** Only where the task's environment takes thread modes, as apps/web sends it. */
  threadModes = false,
  /** The saved task's schedule type now, which another client may have changed. */
  liveScheduleType?: ScheduledTask["schedule"]["type"],
):
  | { readonly input: Omit<ScheduledTaskUpsertInput, "commandId"> }
  | { readonly problems: ReadonlyArray<DraftProblem> } {
  const problem = (title: string, description: string) => ({
    problems: [{ title, description }],
  });
  if (
    !draft.title.trim() ||
    !draft.prompt.trim() ||
    !draft.projectId ||
    !draft.model.trim() ||
    draft.modelInstanceId === null
  ) {
    return problem(
      resolve(msg("Scheduled task is incomplete")),
      resolve(msg("Add a title, prompt, project, and model.")),
    );
  }
  const sendWebhookSettings = cannotInheritWebhookSettings(
    draft.savedScheduleType,
    liveScheduleType,
  );
  // Untouched saved filters stay as stored, even ones the server would now reject.
  const parsed =
    draft.scheduleMode === "webhook" &&
    (sendWebhookSettings || webhookFilterDraftsChanged(draft.savedFilters, draft.filters))
      ? parseWebhookFilterDrafts(draft.filters, resolve)
      : null;
  if (parsed !== null && "error" in parsed)
    return problem(resolve(msg("Invalid filter")), parsed.error);
  const problems = scheduleProblems(draft, resolve);
  if (problems.length > 0) return { problems };
  if (
    draft.scheduleMode === "webhook" &&
    draft.signatureEnabled &&
    (!draft.signatureHeader.trim() || (!hasSecretDraft && !draft.hasStoredSecret))
  )
    return problem(
      resolve(msg("Signing secret is required")),
      resolve(msg("Enter the signature header and secret.")),
    );
  if (draft.scheduleMode === "interval") {
    const everyMs = Math.round(Number(draft.intervalMinutes) * 60_000);
    if (!Number.isSafeInteger(everyMs) || everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS)
      return problem(
        resolve(msg("Invalid interval")),
        resolve(msg("Enter an interval of at least one minute.")),
      );
  }
  if (draft.workspaceMode === "existing_worktree" && !draft.existingWorktreePath.trim()) {
    return problem(
      resolve(msg("Checkout path is required")),
      resolve(msg("Enter the path of the checkout to run in.")),
    );
  }
  const schedule = scheduleFromDraft(
    draft,
    parsed === null || "error" in parsed ? [] : parsed.filters,
    sendWebhookSettings,
  );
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
      ...(threadModes ? { threadMode: draft.threadMode } : {}),
      // Only an edited mode is sent, so a stale form keeps a mode changed elsewhere.
      ...(draft.sendMode === draft.savedSendMode ? {} : { sendMode: draft.sendMode }),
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
      ...(gateScripts ? { gateScript: draft.gateScript.trim() || null } : {}),
      creationSource: "web",
    },
  };
}

export function scheduleLabel(
  schedule: ScheduledTaskSchedule,
  timestampFormat: TimestampFormat,
  timeZone: string | null,
  runAt: string | null,
  resolve: M = mSource,
  locale?: string,
): string {
  if (schedule.type === "webhook") return resolve(msg("On webhook"));
  if (schedule.type === "once") {
    return resolve(
      msg`Once, ${{ time: formatDateTimeTimestamp(schedule.runAt, timestampFormat) }}`,
    );
  }
  if (schedule.type === "interval") {
    const everyMs = scheduledTaskEffectiveIntervalMs(schedule.everyMs);
    const minutes = everyMs / 60_000;
    return Number.isInteger(minutes)
      ? resolve(msg`Every ${{ minutes }} min`)
      : resolve(msg`Every ${{ seconds: Math.round(everyMs / 1000) }} sec`);
  }
  const weekdays = schedule.weekdays ?? [];
  const time = formatTimeOfDay(schedule.timeOfDay, timestampFormat);
  const zone = scheduleTimeZoneLabel(timeZone ?? undefined, runAt);
  if (weekdays.length === 0) {
    return zone === undefined
      ? resolve(msg`Daily at ${{ time }}`)
      : resolve(msg`Daily at ${{ time }} ${{ zone }}`);
  }
  if (weekdays.length === 5 && weekdays.every((day) => day >= 1 && day <= 5)) {
    return zone === undefined
      ? resolve(msg`Weekdays at ${{ time }}`)
      : resolve(msg`Weekdays at ${{ time }} ${{ zone }}`);
  }
  const days = weekdays
    .map((day) => (day >= 0 && day <= 6 ? weekdayShortLabel(day, locale) : ""))
    .join(", ");
  return zone === undefined
    ? resolve(msg`${{ days }} at ${{ time }}`)
    : resolve(msg`${{ days }} at ${{ time }} ${{ zone }}`);
}

export const RUN_STATUS_LABELS: Record<ScheduledTaskRunStatus, Marked> = {
  never: msg("Never run"),
  running: msg({ context: "scheduled task run status" })`Running`,
  succeeded: msg("Succeeded"),
  failed: msg({ context: "scheduled task run status" })`Failed`,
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

const WEBHOOK_DELIVERY_LABELS: Record<string, Marked> = {
  dispatch_failed: msg("Run failed"),
  duplicate: msg({ context: "webhook delivery outcome" })`Duplicate`,
  coalesced: msg("Coalesced"),
  filtered: msg({ context: "webhook delivery outcome" })`Filtered`,
  rejected_signature: msg("Bad signature"),
  disabled: msg("Task paused"),
  rate_limited: msg("Rate limited"),
  expired: msg("Too old"),
};

export function webhookDeliveryLabel(
  delivery: { readonly outcome: string; readonly pendingWindow?: boolean | undefined },
  resolve: M = mSource,
): string {
  if (delivery.outcome === "accepted") {
    return delivery.pendingWindow
      ? resolve(msg("Opened window"))
      : resolve(msg({ context: "webhook delivery outcome" })`Ran`);
  }
  const label = WEBHOOK_DELIVERY_LABELS[delivery.outcome];
  return label ? resolve(label) : delivery.outcome.replaceAll("_", " ");
}
