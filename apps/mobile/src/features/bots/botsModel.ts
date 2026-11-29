import { filterOutBotOwnedSidebarThreads } from "@t3tools/client-runtime/state/bots";
import {
  BOT_HANDLE_PATTERN,
  BotId,
  EnvironmentId,
  type BotActivityStatus,
  type BotRoutineSummary,
  type BotSummary,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface BotDetailRouteParams {
  readonly environmentId?: string | ReadonlyArray<string>;
  readonly botId?: string | ReadonlyArray<string>;
}

export interface BotEditorRouteParams {
  readonly environmentId?: string | ReadonlyArray<string>;
  readonly botId?: string | ReadonlyArray<string>;
}

const BOT_ROUTINE_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function firstRouteParam(value: string | ReadonlyArray<string> | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseBotDetailRouteParams(params: BotDetailRouteParams | undefined): {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
} | null {
  const environmentId = firstRouteParam(params?.environmentId);
  const botId = firstRouteParam(params?.botId);
  if (environmentId === null || botId === null) return null;
  return {
    environmentId: EnvironmentId.make(environmentId),
    botId: BotId.make(botId),
  };
}

export function parseBotEditorRouteParams(params: BotEditorRouteParams | undefined): {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId | null;
  readonly hasInvalidBotId: boolean;
} | null {
  const environmentId = firstRouteParam(params?.environmentId);
  if (environmentId === null) return null;
  const hasBotIdParam = params?.botId !== undefined;
  const botId = firstRouteParam(params?.botId);
  if (hasBotIdParam && botId === null) {
    return {
      environmentId: EnvironmentId.make(environmentId),
      botId: null,
      hasInvalidBotId: true,
    };
  }
  return {
    environmentId: EnvironmentId.make(environmentId),
    botId: botId !== null ? BotId.make(botId) : null,
    hasInvalidBotId: false,
  };
}

export function isValidBotRoutineTime(value: string): boolean {
  return BOT_ROUTINE_TIME_PATTERN.test(value.trim());
}

export type BotListFilter = "active" | "archived";

export type BotDetailSection =
  | "threads"
  | "memory"
  | "playbooks"
  | "routines"
  | "apps"
  | "handoffs"
  | "settings";

export const BOT_DETAIL_SECTIONS: ReadonlyArray<{
  readonly id: BotDetailSection;
  readonly label: string;
}> = [
  { id: "threads", label: msg("Threads") },
  { id: "memory", label: msg("Memory") },
  { id: "playbooks", label: msg("Playbooks") },
  { id: "routines", label: msg("Routines") },
  { id: "apps", label: msg("Apps") },
  { id: "handoffs", label: msg("Handoffs") },
  { id: "settings", label: msg("Settings") },
];

export type BotDisplayStatus = BotActivityStatus | "archived";

export const BOT_STATUS_LABELS: Readonly<Record<BotDisplayStatus, string>> = {
  idle: msg("Idle", { $context: "bot status when waiting" }),
  working: msg("Working", { $context: "bot status when running a turn" }),
  needs_approval: msg("Needs approval", { $context: "bot status awaiting approval" }),
  needs_input: msg("Needs input", { $context: "bot status awaiting user input" }),
  error: msg("Error", { $context: "bot status after an error" }),
  archived: msg("Archived", { $context: "bot status when archived" }),
};

export const BOT_STATUS_DOT_CLASSES: Readonly<Record<BotDisplayStatus, string>> = {
  idle: "bg-foreground-muted",
  working: "bg-primary",
  needs_approval: "bg-warning",
  needs_input: "bg-warning",
  error: "bg-danger",
  archived: "bg-foreground-tertiary",
};

export const BOT_RUNTIME_MODE_OPTIONS: ReadonlyArray<{
  readonly value: "default" | RuntimeMode;
  readonly label: string;
}> = [
  { value: "default", label: msg("Server default") },
  { value: "full-access", label: msg("Full access") },
  { value: "approval-required", label: msg("Approval") },
];

export function resolveBotDisplayStatus(
  bot: Pick<BotSummary, "activity" | "archivedAt">,
): BotDisplayStatus {
  return bot.archivedAt !== null ? "archived" : bot.activity;
}

export function scopedBotKey(environmentId: EnvironmentId | string, botId: BotId | string): string {
  return `${String(environmentId)}:${String(botId)}`;
}

export function selectedBotKey(state: {
  readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
  readonly index: number;
}): string | null {
  const active = state.routes[state.index];
  if (!active || active.name !== "BotDetail") return null;
  const parsed = parseBotDetailRouteParams(active.params as BotDetailRouteParams | undefined);
  return parsed ? scopedBotKey(parsed.environmentId, parsed.botId) : null;
}

export function filterBotsList(
  bots: ReadonlyArray<BotSummary>,
  options: {
    readonly filter: BotListFilter;
    readonly query: string;
  },
): ReadonlyArray<BotSummary> {
  const normalizedQuery = options.query.trim().toLowerCase().replace(/^@+/, "");
  return bots.filter((bot) => {
    const isArchived = bot.archivedAt !== null;
    if (options.filter === "active" && isArchived) return false;
    if (options.filter === "archived" && !isArchived) return false;
    if (normalizedQuery.length === 0) return true;
    return (
      bot.name.toLowerCase().includes(normalizedQuery) ||
      bot.handle.toLowerCase().includes(normalizedQuery) ||
      (bot.title?.toLowerCase().includes(normalizedQuery) ?? false) ||
      (bot.description?.toLowerCase().includes(normalizedQuery) ?? false)
    );
  });
}

export function findHatchBot(bots: ReadonlyArray<BotSummary>): BotSummary | null {
  return (
    bots.find(
      (bot) =>
        bot.archivedAt === null &&
        (bot.template === "hatch" || bot.handle.toLowerCase() === "hatch"),
    ) ?? null
  );
}

export function suggestBotHandle(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (slug.length === 0) return "";
  return /^[a-z0-9]/.test(slug) ? slug : `b-${slug}`.slice(0, 32);
}

export function isValidBotHandle(handle: string): boolean {
  return BOT_HANDLE_PATTERN.test(handle.trim().toLowerCase());
}

export function isProtectedBotMemoryFile(relativePath: string): boolean {
  const normalized = relativePath.trim().toUpperCase();
  return normalized === "IDENTITY.MD" || normalized === "MEMORY.MD";
}

export function normalizeTopicFilePath(rawName: string): string {
  const trimmed = rawName
    .trim()
    .toLowerCase()
    .replace(/^topics\//, "")
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return trimmed.length > 0 ? `topics/${trimmed}.md` : "";
}

export function normalizePlaybookSlug(rawSlug: string): string {
  return rawSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function botAvatarInitials(bot: Pick<BotSummary, "name" | "handle" | "avatar">): string {
  if (bot.avatar.kind === "monogram" && bot.avatar.value.trim().length > 0) {
    return bot.avatar.value.trim().slice(0, 2).toUpperCase();
  }
  const words = bot.name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  }
  const source = bot.name.trim() || bot.handle.trim();
  return source.slice(0, 2).toUpperCase() || "B";
}

const AVATAR_COLOR_SWATCHES = [
  "#3B82F6",
  "#10B981",
  "#F59E0B",
  "#EF4444",
  "#06B6D4",
  "#EC4899",
  "#14B8A6",
] as const;

export function botAvatarTintHex(bot: Pick<BotSummary, "id" | "handle" | "avatar">): string {
  const explicit = bot.avatar.color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(explicit)) return explicit;
  let hash = 0;
  const seed = `${bot.handle}:${bot.id}`;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_COLOR_SWATCHES[Math.abs(hash) % AVATAR_COLOR_SWATCHES.length]!;
}

export function formatBotRoutineSchedule(
  routine: BotRoutineSummary,
  resolve: MessageResolver,
): string {
  const { schedule } = routine.task;
  switch (schedule.type) {
    case "webhook":
      return resolve(msg("On webhook"));
    case "once": {
      const date = new Date(schedule.runAt);
      return Number.isNaN(date.getTime())
        ? resolve(msg("Once"))
        : resolve(
            msg("Once · {when}", {
              when: date.toLocaleString([], {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              }),
            }),
          );
    }
    case "interval": {
      const minutes = Math.max(1, Math.round(schedule.everyMs / 60_000));
      if (minutes < 60) {
        return resolve(msg("Every {minutes}m", { minutes: String(minutes) }));
      }
      const hours = Math.round(minutes / 60);
      return resolve(msg("Every {hours}h", { hours: String(hours) }));
    }
    case "fixed_time":
      return resolve(msg("Daily at {time}", { time: schedule.timeOfDay }));
  }
}

export function isBotConflictError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && (error as { readonly code?: unknown }).code === "conflict") return true;
  if (error instanceof Error && error.message.toLowerCase().includes("conflict")) {
    return true;
  }
  return false;
}

export function filterSidebarThreadsExcludingBots<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly parentThreadId?: ThreadId | null;
  },
>(
  threads: ReadonlyArray<T>,
  botThreadIdsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>>,
): ReadonlyArray<T> {
  if (threads.length === 0 || botThreadIdsByEnvironment.size === 0) return threads;
  const byEnvironment = new Map<EnvironmentId, T[]>();
  for (const thread of threads) {
    const botThreadIds = botThreadIdsByEnvironment.get(thread.environmentId);
    if (!botThreadIds || botThreadIds.size === 0) continue;
    const bucket = byEnvironment.get(thread.environmentId);
    if (bucket) {
      bucket.push(thread);
    } else {
      byEnvironment.set(thread.environmentId, [thread]);
    }
  }
  if (byEnvironment.size === 0) return threads;

  const excludedByEnvironment = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
  let excludedCount = 0;
  for (const [environmentId, envThreads] of byEnvironment) {
    const botThreadIds = botThreadIdsByEnvironment.get(environmentId);
    if (!botThreadIds || botThreadIds.size === 0) continue;
    const kept = filterOutBotOwnedSidebarThreads(envThreads, botThreadIds);
    if (kept.length === envThreads.length) continue;
    const keptIds = new Set(kept.map((thread) => thread.id));
    const excluded = new Set<ThreadId>();
    for (const thread of envThreads) {
      if (!keptIds.has(thread.id)) {
        excluded.add(thread.id);
        excludedCount += 1;
      }
    }
    if (excluded.size > 0) {
      excludedByEnvironment.set(environmentId, excluded);
    }
  }
  if (excludedCount === 0) return threads;

  return threads.filter(
    (thread) => !excludedByEnvironment.get(thread.environmentId)?.has(thread.id),
  );
}
