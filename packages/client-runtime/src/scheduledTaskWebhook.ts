import {
  DEFAULT_WEBHOOK_SIGNATURE,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  ScheduledTaskUpsertWebhookFilter,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskWebhookFilterOp,
  type ScheduledTaskWebhookSignature,
  type ScheduledTask,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const DEFAULT_WEBHOOK_PROMPT = "Handle this webhook:\n{{body}}";

/** Blank means "no limit"; undefined means the input is not a valid limit, which blocks saving. */
export function parseMaxDeliveryAge(value: string): number | null | undefined {
  if (value.trim() === "") return null;
  const minutes = Number(value.trim());
  return Number.isInteger(minutes) && minutes > 0 && minutes <= MAX_WEBHOOK_DELIVERY_AGE_MINUTES
    ? minutes
    : undefined;
}

export interface WebhookSignatureDraft {
  readonly signature: ScheduledTaskWebhookSignature;
  readonly savedSignature: ScheduledTaskWebhookSignature;
  /** Write-only: empty keeps the secret already stored on the server. */
  readonly signatureSecret: string;
}

export function webhookSignatureDraft(
  signature: ScheduledTaskWebhookSignature | null,
): WebhookSignatureDraft {
  const saved = signature ?? DEFAULT_WEBHOOK_SIGNATURE;
  return { signature: saved, savedSignature: saved, signatureSecret: "" };
}

/** What to save. A signature the form left alone follows the task, which may have moved on. */
export function webhookSignatureInput(
  draft: WebhookSignatureDraft,
  live?: ScheduledTaskSchedule | undefined,
) {
  const { signature, savedSignature } = draft;
  const untouched =
    signature.header === savedSignature.header &&
    signature.encoding === savedSignature.encoding &&
    signature.prefix === savedSignature.prefix;
  const current =
    untouched && live?.type === "webhook" && live.signature !== null ? live.signature : signature;
  const secret = draft.signatureSecret.trim();
  return { ...current, header: current.header.trim(), ...(secret ? { secret } : {}) };
}

/** Whether a webhook is about to be saved without the header or secret that lets it run. */
export function isWebhookSignatureIncomplete(
  schedule: ScheduledTaskUpsertSchedule,
  live: Pick<ScheduledTask, "schedule" | "webhook"> | null | undefined,
): boolean {
  if (schedule.type !== "webhook") return false;
  const stored = live?.schedule.type === "webhook" && live.webhook?.hasSecret === true;
  return !schedule.signature?.header || !(schedule.signature.secret || stored);
}

export interface WebhookDedupeDraft {
  readonly replayKey: string;
  readonly coalesceKey: string;
  readonly coalesceWindowSeconds: string;
  readonly savedReplayKey?: string;
  readonly savedCoalesceKey?: string;
  readonly savedCoalesceWindowSeconds?: string;
}

export function webhookDedupeDraft(
  dedupe: Extract<ScheduledTaskSchedule, { type: "webhook" }>["dedupe"],
): WebhookDedupeDraft {
  const replayKey = dedupe?.replayKey ?? "";
  const coalesceKey = dedupe?.coalesceKey ?? "";
  const coalesceWindowSeconds = String(dedupe?.coalesceWindowSeconds ?? "");
  return {
    replayKey,
    coalesceKey,
    coalesceWindowSeconds,
    savedReplayKey: replayKey,
    savedCoalesceKey: coalesceKey,
    savedCoalesceWindowSeconds: coalesceWindowSeconds,
  };
}

export function webhookDedupeDraftChanged(draft: WebhookDedupeDraft): boolean {
  return (
    draft.replayKey !== (draft.savedReplayKey ?? "") ||
    draft.coalesceKey !== (draft.savedCoalesceKey ?? "") ||
    draft.coalesceWindowSeconds !== (draft.savedCoalesceWindowSeconds ?? "")
  );
}

/**
 * One editable filter row. `in` takes a comma-separated list, which is
 * lossless because list values can't contain commas; `exists` ignores the value.
 */
export interface WebhookFilterDraft {
  /** Stable row identity for the form; never sent to the server. */
  readonly id: string;
  readonly path: string;
  readonly op: ScheduledTaskWebhookFilterOp;
  readonly value: string;
}

export const WEBHOOK_FILTER_OPS: ReadonlyArray<{
  readonly op: ScheduledTaskWebhookFilterOp;
  readonly label: string;
}> = [
  { op: "equals", label: msg("equals") },
  { op: "notEquals", label: msg("does not equal") },
  { op: "in", label: msg("is one of") },
  { op: "startsWith", label: msg("starts with") },
  { op: "exists", label: msg("exists") },
];

let lastWebhookFilterDraftId = 0;
const nextWebhookFilterDraftId = () => `filter-${++lastWebhookFilterDraftId}`;

export function emptyWebhookFilterDraft(): WebhookFilterDraft {
  return { id: nextWebhookFilterDraftId(), path: "", op: "equals", value: "" };
}

/** By id, so a removed row's identity never passes to the row after it. */
export function removeWebhookFilterDraft(
  drafts: ReadonlyArray<WebhookFilterDraft>,
  id: string,
): ReadonlyArray<WebhookFilterDraft> {
  return drafts.filter((draft) => draft.id !== id);
}

export function webhookFilterDrafts(
  filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined,
): ReadonlyArray<WebhookFilterDraft> {
  return (filters ?? []).map((filter) => ({
    id: nextWebhookFilterDraftId(),
    path: filter.path,
    op: filter.op,
    value:
      filter.op === "exists" ? "" : filter.op === "in" ? filter.value.join(", ") : filter.value,
  }));
}

const decodeFilter = Schema.decodeUnknownOption(ScheduledTaskUpsertWebhookFilter);

/**
 * Checks each row with the server's own schema, so a draft that parses here
 * also saves. The error names the first row that would not.
 */
export function parseWebhookFilterDrafts(
  drafts: ReadonlyArray<WebhookFilterDraft>,
  resolve: M = mSource,
): { readonly filters: ReadonlyArray<ScheduledTaskWebhookFilter> } | { readonly error: string } {
  if (drafts.length > MAX_WEBHOOK_FILTERS) {
    return { error: resolve(msg`Use at most ${{ max: MAX_WEBHOOK_FILTERS }} filters.`) };
  }
  const filters: ScheduledTaskWebhookFilter[] = [];
  for (const [index, draft] of drafts.entries()) {
    const path = draft.path.trim();
    const filter = decodeFilter(
      draft.op === "exists"
        ? { path, op: draft.op }
        : draft.op === "in"
          ? {
              path,
              op: draft.op,
              value: draft.value
                .split(",")
                .map((item) => item.trim())
                .filter((item) => item !== ""),
            }
          : { path, op: draft.op, value: draft.value },
    );
    if (Option.isNone(filter)) {
      return {
        error:
          draft.op === "exists"
            ? resolve(
                msg`Filter ${{ number: index + 1 }} needs a path under body, headers or query.`,
              )
            : draft.op === "in"
              ? resolve(
                  msg`Filter ${{ number: index + 1 }} needs a path under body, headers or query, and at least one value.`,
                )
              : resolve(
                  msg`Filter ${{ number: index + 1 }} needs a path under body, headers or query, and a value.`,
                ),
      };
    }
    filters.push(filter.value);
  }
  return { filters };
}

/**
 * Whether a form's filter rows differ from the ones it opened with. A save
 * leaves `filters` out unless they did, so editing only the title can't
 * overwrite filters another device changed in the meantime.
 */
export function webhookFilterDraftsChanged(
  saved: ReadonlyArray<WebhookFilterDraft>,
  current: ReadonlyArray<WebhookFilterDraft>,
): boolean {
  return (
    saved.length !== current.length ||
    saved.some(
      (filter, index) =>
        filter.path !== current[index]?.path ||
        filter.op !== current[index]?.op ||
        (filter.op !== "exists" && filter.value !== current[index]?.value),
    )
  );
}

/**
 * A save leaves untouched filters and dedupe out for the server to keep, which it can only do
 * while the task is still the webhook the form opened on. Once the schedule type changed on
 * either side, nothing stored is the form's to inherit, so the save sends both whole, blanks
 * included.
 */
export function cannotInheritWebhookSettings(
  openedType: ScheduledTaskSchedule["type"] | undefined,
  liveType: ScheduledTaskSchedule["type"] | undefined,
): boolean {
  return liveType !== undefined && !(openedType === "webhook" && liveType === "webhook");
}
