import type { BotNestedThreadOrigin } from "@t3tools/client-runtime/state/bots";
import type {
  BotActivityStatus,
  BotAvatar,
  BotSummary,
  ScheduledTaskSchedule,
} from "@t3tools/contracts";
import { getLocale, mSource, msg } from "gt-react";

import { type MessageResolver } from "../../i18n/messages";
import { weekdayShortLabel } from "../settings/scheduledTasksSettings.logic";

const BOT_WORKSPACE_TABS = [
  "threads",
  "memory",
  "playbooks",
  "routines",
  "apps",
  "handoffs",
  "settings",
] as const;

export type BotWorkspaceTab = (typeof BOT_WORKSPACE_TABS)[number];

export function parseBotWorkspaceTab(raw: unknown): BotWorkspaceTab {
  if (typeof raw === "string") {
    for (const tab of BOT_WORKSPACE_TABS) {
      if (tab === raw) return tab;
    }
  }
  return "threads";
}

export const HATCH_BOT_DEFAULTS = {
  name: "Hatch",
  handle: "hatch",
  title: msg("Bot Builder"),
  description: msg("Guides you through hatching, configuring, and refining new bots."),
  rolePrompt:
    "You are Hatch, the bot builder for mncode. Help the user design focused, reliable bots with clear roles, project assignments, playbooks, routines, and connected apps. Ask concise clarifying questions, then propose and create the bot using your bot factory tools.",
  avatar: {
    kind: "emoji" as const,
    value: "🐣",
    color: "#f59e0b",
  },
  canCreateBots: true,
  template: "hatch" as const,
} as const;

/** Finds an existing Hatch bot (preferring active non-archived template match, then handle match). */
export function resolveHatchBot<
  T extends Pick<BotSummary, "id" | "handle" | "template" | "archivedAt">,
>(bots: ReadonlyArray<T>): T | null {
  const activeTemplate = bots.find((bot) => bot.template === "hatch" && bot.archivedAt === null);
  if (activeTemplate) return activeTemplate;
  const activeHandle = bots.find(
    (bot) => bot.handle.toLowerCase() === "hatch" && bot.archivedAt === null,
  );
  if (activeHandle) return activeHandle;
  const archivedTemplate = bots.find((bot) => bot.template === "hatch");
  if (archivedTemplate) return archivedTemplate;
  return bots.find((bot) => bot.handle.toLowerCase() === "hatch") ?? null;
}

export function sanitizeBotHandleInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 32);
}

export function sanitizeBotSlugInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 64);
}

export function resolveBotMonogram(name: string, handle: string): string {
  const words = name
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  }
  const source = words[0] ?? handle.replace(/^@+/, "");
  return source.slice(0, 2).toUpperCase() || "BT";
}

export const BOT_AVATAR_COLOR_PRESETS = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#f97316",
  "#84cc16",
  "#64748b",
] as const;

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const ROUTINE_TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export function resolveSafeAvatarColor(color: string | null | undefined): string {
  if (typeof color === "string" && HEX_COLOR_PATTERN.test(color.trim())) {
    return color.trim();
  }
  return BOT_AVATAR_COLOR_PRESETS[0];
}

export function isValidRoutineTimeOfDay(value: string): boolean {
  return ROUTINE_TIME_OF_DAY_PATTERN.test(value.trim());
}

export function parseOptionalNonEmptyId<T extends string>(
  raw: string | undefined,
  make: (value: string) => T,
): T | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return make(trimmed);
}

export function buildBotAvatar(input: {
  readonly emoji: string;
  readonly name: string;
  readonly handle: string;
  readonly color: string;
}): BotAvatar {
  const trimmedEmoji = input.emoji.trim();
  const safeColor = resolveSafeAvatarColor(input.color);
  if (trimmedEmoji.length > 0) {
    return {
      kind: "emoji",
      value: trimmedEmoji.slice(0, 16),
      color: safeColor,
    };
  }
  return {
    kind: "monogram",
    value: resolveBotMonogram(input.name, input.handle),
    color: safeColor,
  };
}

export type BotStatusBadgeVariant = "secondary" | "info" | "warning" | "error";

export function botActivityBadgeVariant(activity: BotActivityStatus): BotStatusBadgeVariant {
  switch (activity) {
    case "working":
      return "info";
    case "needs_approval":
    case "needs_input":
      return "warning";
    case "error":
      return "error";
    case "idle":
      return "secondary";
  }
}

export function botActivityDotClassName(activity: BotActivityStatus): string {
  switch (activity) {
    case "working":
      return "bg-info";
    case "needs_approval":
    case "needs_input":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    case "idle":
      return "bg-muted-foreground/45";
  }
}

export interface MemoryWriteConflictInfo {
  readonly isConflict: boolean;
  readonly message: string;
}

/**
 * Inspects an RPC error or message from `bots.memory.write` / `bots.playbooks.save`
 * to detect SHA-256 optimistic concurrency conflicts.
 */
export function detectMemoryWriteConflict(error: unknown): MemoryWriteConflictInfo {
  if (error !== null && typeof error === "object") {
    const maybeCode = (error as { readonly code?: unknown }).code;
    const maybeMessage = (error as { readonly message?: unknown }).message;
    const message = typeof maybeMessage === "string" ? maybeMessage : String(error);
    if (maybeCode === "conflict" || /conflict|sha256|sha-256|modified|concurrent/i.test(message)) {
      return { isConflict: true, message };
    }
    return { isConflict: false, message };
  }
  const message = typeof error === "string" ? error : "";
  return {
    isConflict: /conflict|sha256|sha-256|modified|concurrent/i.test(message),
    message,
  };
}

export function botThreadOriginLabel(
  origin: BotNestedThreadOrigin,
  resolve: MessageResolver = mSource,
): string {
  switch (origin) {
    case "main":
      return resolve(msg({ context: "bot thread origin badge" })`Main`);
    case "managed":
      return resolve(msg({ context: "bot thread origin badge" })`Managed`);
    case "routine":
      return resolve(msg({ context: "bot thread origin badge" })`Routine`);
    case "handoff":
      return resolve(msg({ context: "bot thread origin badge" })`Handoff`);
    case "descendant":
      return resolve(msg({ context: "bot thread origin badge" })`Nested`);
  }
}

export function formatRoutineScheduleSummary(
  schedule: ScheduledTaskSchedule,
  resolve: MessageResolver = mSource,
  locale: string = getLocale(),
): string {
  switch (schedule.type) {
    case "interval": {
      const minutes = Math.max(1, Math.round(schedule.everyMs / 60_000));
      if (minutes % 60 === 0) {
        const hours = minutes / 60;
        return hours === 1 ? resolve(msg("Every hour")) : resolve(msg`Every ${{ hours }}h`);
      }
      return minutes === 1 ? resolve(msg("Every minute")) : resolve(msg`Every ${{ minutes }}m`);
    }
    case "fixed_time": {
      if (schedule.weekdays && schedule.weekdays.length > 0 && schedule.weekdays.length < 7) {
        return resolve(
          msg`At ${{ time: schedule.timeOfDay }} (${{
            days: schedule.weekdays
              .map((day) => (day >= 0 && day <= 6 ? weekdayShortLabel(day, locale) : String(day)))
              .join(", "),
          }})`,
        );
      }
      return resolve(msg`At ${{ time: schedule.timeOfDay }} daily`);
    }
    case "once":
      return resolve(msg`Once at ${{ runAt: schedule.runAt }}`);
    case "webhook":
      return schedule.signature
        ? resolve(msg`Webhook (${{ header: schedule.signature.header }})`)
        : resolve(msg("Webhook trigger"));
  }
}

export function totalBotAttentionCount(
  bot: Pick<BotSummary, "pendingApprovalsCount" | "pendingQuestionsCount" | "unreadCount">,
): number {
  // unreadCount already counts pending approvals and questions; avoid double-counting.
  return Math.max(bot.unreadCount, bot.pendingApprovalsCount + bot.pendingQuestionsCount);
}

export interface BotInboxQuestionOption {
  readonly id?: string;
  readonly label: string;
  readonly description: string;
}

export interface BotInboxQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly required: boolean;
  readonly options: ReadonlyArray<BotInboxQuestionOption>;
}

/** Parses structured `user_input` question metadata from `BotInboxItem.payloadJson`. */
export function parseBotInboxQuestions(
  payloadJson: string | null,
): ReadonlyArray<BotInboxQuestion> {
  if (payloadJson === null || payloadJson.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const record = parsed as Record<string, unknown>;
  if (record.kind !== "user_input" || !Array.isArray(record.questions)) return [];
  const questions: Array<BotInboxQuestion> = [];
  for (const entry of record.questions) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.id !== "string" || raw.id.trim().length === 0) continue;
    if (typeof raw.question !== "string" || raw.question.trim().length === 0) continue;
    const options: Array<BotInboxQuestionOption> = [];
    if (Array.isArray(raw.options)) {
      for (const opt of raw.options) {
        if (typeof opt !== "object" || opt === null) continue;
        const optRecord = opt as Record<string, unknown>;
        if (typeof optRecord.label !== "string" || optRecord.label.trim().length === 0) continue;
        options.push({
          ...(typeof optRecord.id === "string" && optRecord.id.length > 0
            ? { id: optRecord.id }
            : {}),
          label: optRecord.label,
          description: typeof optRecord.description === "string" ? optRecord.description : "",
        });
      }
    }
    questions.push({
      id: raw.id,
      header: typeof raw.header === "string" ? raw.header : "",
      question: raw.question,
      multiSelect: raw.multiSelect === true,
      required: raw.required !== false,
      options,
    });
  }
  return questions;
}
