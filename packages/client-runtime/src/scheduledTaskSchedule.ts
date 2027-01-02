// oxlint-disable effecttsgo/global-date -- A one-time run is a wall-clock time the user picked.
import {
  isWebhookDedupeTemplate,
  scheduledTaskEffectiveIntervalMs,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
  type ScheduledTaskWebhookSignature,
} from "@t3tools/contracts/scheduledTask";
import { type M, msg } from "gt-i18n";

import { toAsciiDecimal, toAsciiDigits } from "./asciiDigits.ts";
import {
  EMPTY_START_TIME,
  startTimeDraft,
  startTimeError,
  startTimeInput,
  type StartTimeDraft,
} from "./scheduledTaskStartTime.ts";
import {
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookDedupeDraft,
  webhookDedupeDraftChanged,
  type WebhookDedupeDraft,
  type WebhookFilterDraft,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
} from "./scheduledTaskWebhook.ts";

/** Every mode's fields, so switching modes keeps them. */
export type ScheduleDraft = WebhookDedupeDraft & {
  readonly mode: "fixed_time" | "once" | "interval" | "webhook";
  readonly timeOfDay: string;
  /** ISO time for a one-time run. Empty until the user picks the "Once" mode. */
  readonly runAt: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  readonly signature: ScheduledTaskWebhookSignature | null;
  /** The signature the form opened with. */
  readonly savedSignature: ScheduledTaskWebhookSignature | null;
  /** Write-only: empty keeps the secret stored on the server. */
  readonly signatureSecret: string;
  readonly maxDeliveryAgeMinutes: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  /** The filter rows the form opened with. */
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
} & StartTimeDraft;

export const DEFAULT_SCHEDULE: ScheduleDraft = {
  mode: "fixed_time",
  timeOfDay: "09:00",
  runAt: "",
  weekdays: [1, 2, 3, 4, 5],
  intervalMinutes: "15",
  ...EMPTY_START_TIME,
  signature: null,
  savedSignature: null,
  signatureSecret: "",
  maxDeliveryAgeMinutes: "",
  replayKey: "",
  coalesceKey: "",
  coalesceWindowSeconds: "",
  filters: [],
  savedFilters: [],
};

export function scheduleDraftForTask(task: Pick<ScheduledTask, "schedule">): ScheduleDraft {
  switch (task.schedule.type) {
    case "fixed_time":
      return {
        ...DEFAULT_SCHEDULE,
        timeOfDay: task.schedule.timeOfDay,
        weekdays: task.schedule.weekdays?.length
          ? [...new Set(task.schedule.weekdays)].sort((a, b) => a - b)
          : [0, 1, 2, 3, 4, 5, 6],
      };
    case "once":
      return { ...DEFAULT_SCHEDULE, mode: "once", runAt: task.schedule.runAt };
    case "interval":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "interval",
        intervalMinutes: String(scheduledTaskEffectiveIntervalMs(task.schedule.everyMs) / 60_000),
        ...startTimeDraft(task.schedule),
      };
    case "webhook":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "webhook",
        signature: task.schedule.signature,
        savedSignature: task.schedule.signature,
        ...webhookDedupeDraft(task.schedule.dedupe),
        maxDeliveryAgeMinutes:
          task.schedule.maxDeliveryAgeMinutes == null
            ? ""
            : String(task.schedule.maxDeliveryAgeMinutes),
        filters: webhookFilterDrafts(task.schedule.filters),
        savedFilters: webhookFilterDrafts(task.schedule.filters),
      };
  }
}

export function parseIntervalMinutes(value: string): number {
  return Number(toAsciiDecimal(value));
}

export const WEBHOOK_SIGNATURE_ENCODINGS = ["hex", "base64"] as const;

/** What turning the check on starts from: GitHub's scheme. */
export const DEFAULT_WEBHOOK_SIGNATURE: ScheduledTaskWebhookSignature = {
  header: "x-hub-signature-256",
  encoding: "hex",
  prefix: "sha256=",
};

function webhookSignatureEdited(draft: ScheduleDraft): boolean {
  const { signature, savedSignature } = draft;
  return (
    signature?.header !== savedSignature?.header ||
    signature?.encoding !== savedSignature?.encoding ||
    signature?.prefix !== savedSignature?.prefix
  );
}

/** Whether a save would turn the check on, or change it, without the header or a secret it needs. */
export function webhookSignatureIncomplete(
  draft: ScheduleDraft,
  hasStoredSecret: boolean,
): boolean {
  if (draft.mode !== "webhook" || draft.signature === null) return false;
  if (!webhookSignatureEdited(draft)) return false;
  return (
    draft.signature.header.trim() === "" ||
    (draft.signatureSecret.trim() === "" && !hasStoredSecret)
  );
}

/** The signature page's row in the task form: whether the check is on, by which header, or what it lacks. */
export function webhookSignatureSummary(
  draft: ScheduleDraft,
  hasStoredSecret: boolean,
  resolve: M,
): string {
  if (draft.signature === null) return resolve(msg("Off"));
  const header = draft.signature.header.trim();
  if (header === "") return resolve(msg("Header needed"));
  if (webhookSignatureIncomplete(draft, hasStoredSecret)) return resolve(msg("Secret needed"));
  return resolve(msg`On · ${{ header }}`);
}

/** The schedule to save, or null when the draft is not a valid schedule. */
export function scheduleFromDraft(
  draft: ScheduleDraft,
  sendWebhookSettings = false,
  /** The signature on the server now, kept when this form did not change it. */
  storedSignature: ScheduledTaskWebhookSignature | null = draft.savedSignature,
): ScheduledTaskUpsertSchedule | null {
  if (draft.mode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    if (maxDeliveryAgeMinutes === undefined) return null;
    const replayKey = draft.replayKey.trim();
    const coalesceKey = draft.coalesceKey.trim();
    if ([replayKey, coalesceKey].some((key) => key && !isWebhookDedupeTemplate(key))) return null;
    const coalesceWindowSeconds = draft.coalesceWindowSeconds?.trim()
      ? Number(toAsciiDigits(draft.coalesceWindowSeconds))
      : undefined;
    if (
      coalesceWindowSeconds !== undefined &&
      (!Number.isInteger(coalesceWindowSeconds) ||
        coalesceWindowSeconds < 10 ||
        coalesceWindowSeconds > 3600)
    )
      return null;
    const sendFilters =
      sendWebhookSettings || webhookFilterDraftsChanged(draft.savedFilters, draft.filters);
    const parsedFilters = sendFilters ? parseWebhookFilterDrafts(draft.filters) : null;
    if (parsedFilters !== null && !("filters" in parsedFilters)) return null;
    const secret = draft.signatureSecret.trim();
    // A new secret alone keeps the scheme another client may have changed meanwhile.
    const signature = webhookSignatureEdited(draft)
      ? draft.signature
      : secret
        ? (storedSignature ?? draft.signature)
        : storedSignature;
    return {
      type: "webhook",
      signature:
        signature === null
          ? null
          : {
              header: signature.header.trim(),
              encoding: signature.encoding,
              prefix: signature.prefix,
              // Without one the server keeps the stored secret.
              ...(secret ? { secret } : {}),
            },
      maxDeliveryAgeMinutes,
      ...(sendWebhookSettings || webhookDedupeDraftChanged(draft)
        ? {
            dedupe: {
              ...(replayKey ? { replayKey } : {}),
              ...(coalesceKey ? { coalesceKey } : {}),
              ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
            },
          }
        : {}),
      // Only edited filters are sent; the server keeps the stored ones otherwise.
      ...(parsedFilters !== null ? { filters: parsedFilters.filters } : {}),
    };
  }
  if (draft.mode === "once") {
    const runAt = new Date(draft.runAt);
    return Number.isNaN(runAt.getTime()) ? null : { type: "once", runAt: runAt.toISOString() };
  }
  if (draft.mode === "interval") {
    const minutes = parseIntervalMinutes(draft.intervalMinutes);
    const everyMs = Math.round(minutes * 60_000);
    if (!(minutes >= 1) || !Number.isSafeInteger(everyMs)) return null;
    if (startTimeError(draft.startTime, everyMs) !== null) return null;
    return { type: "interval", everyMs, ...startTimeInput(draft) };
  }
  const weekdays = [...new Set(draft.weekdays)].sort((a, b) => a - b);
  if (
    !/^([01]?\d|2[0-3]):[0-5]\d$/.test(draft.timeOfDay) ||
    weekdays.length === 0 ||
    weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  ) {
    return null;
  }
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(weekdays.length === 7 ? {} : { weekdays }),
  };
}
