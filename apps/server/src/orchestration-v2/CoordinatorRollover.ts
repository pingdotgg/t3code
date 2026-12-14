import {
  COORDINATOR_ROLLOVER_SEED_MAX_CHARS,
  COORDINATOR_ROLLOVER_SUMMARY_MAX_CHARS,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProviderDriverKind,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveCoordinatorRolloverSettings,
  resolveProjectProviderInstanceEnabled,
  type CoordinatorCacheState,
  type CoordinatorContextStatus,
  type CoordinatorRollingSummary,
  type CoordinatorRolloverReason,
  type CoordinatorRolloverSettings,
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ProjectMemoryEntry,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import type { CoordinatorSummaryMemoryCandidate } from "@t3tools/provider-core/server/textGeneration";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as DateTime from "effect/DateTime";

const CHARS_PER_TOKEN = 4;
const COORDINATOR_TITLE_PREFIX = "[coordinator]";
const HARD_AUTOCOMPACT_RATIO = 0.85;
const AUTO_SUMMARY_SOFT_THRESHOLD_RATIO = 0.75;
const AUTO_SUMMARY_MIN_NEW_TURNS = 3;
const MAX_SUMMARY_ITEMS = 10;
const MAX_TURN_SNIPPET_CHARS = 2_400;
const MAX_KANBAN_WORKERS = 16;

export interface CoordinatorRolloverRecords extends Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
  | "subagents"
> {}

export interface CoordinatorTurnPair {
  readonly runOrdinal: number;
  readonly userText: string;
  readonly assistantText: string;
}

export function isCoordinatorThread(
  thread: Pick<OrchestrationV2ThreadProjection["thread"], "title" | "modelSelection" | "lineage">,
  providerDisplayName?: string | null,
): boolean {
  if (thread.lineage.parentThreadId !== null) return false;
  return (
    thread.title.trim().toLowerCase().startsWith(COORDINATOR_TITLE_PREFIX) ||
    /coordinator/i.test(thread.modelSelection.instanceId) ||
    /coordinator/i.test(providerDisplayName ?? "")
  );
}

export function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / CHARS_PER_TOKEN));
}

export function resolveCoordinatorCacheTtlMs(
  driver: ProviderDriverKind | null | undefined,
  settings: CoordinatorRolloverSettings,
): number {
  const minutes =
    driver === "antigravity"
      ? settings.cacheTtlMinutes.antigravity
      : driver === "codex"
        ? settings.cacheTtlMinutes.codex
        : settings.cacheTtlMinutes.other;
  return Math.max(60_000, Math.round(minutes * 60_000));
}

function latestCompletedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined {
  let latest: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (run.status !== "completed" || run.completedAt === null) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
}

function activeProviderThreadOf(
  records: Pick<CoordinatorRolloverRecords, "thread" | "providerThreads">,
): OrchestrationV2ProviderThread | undefined {
  if (records.thread.activeProviderThreadId === null) return undefined;
  return records.providerThreads.find(
    (candidate) => candidate.id === records.thread.activeProviderThreadId,
  );
}

function latestUsageTelemetry(
  providerThread: OrchestrationV2ProviderThread | undefined,
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
): {
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
  readonly autoCompactThreshold: number | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly promptCacheExpiresAt: string | null;
  readonly promptCacheTtlMs: number | null;
} {
  const threadTurns =
    providerThread === undefined
      ? []
      : providerTurns.filter((turn) => turn.providerThreadId === providerThread.id);
  const latestTokenUsage = threadTurns
    .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  const latestTurnUsage = threadTurns
    .filter(
      (turn) =>
        turn.turnTokenUsage !== undefined && turn.turnTokenUsage.usageStatus !== "unavailable",
    )
    .toSorted((left, right) => {
      const rightAt = right.completedAt ?? right.startedAt;
      const leftAt = left.completedAt ?? left.startedAt;
      return (
        (rightAt === null ? 0 : DateTime.toEpochMillis(rightAt)) -
        (leftAt === null ? 0 : DateTime.toEpochMillis(leftAt))
      );
    })[0]?.turnTokenUsage;

  const usedTokens =
    latestTokenUsage?.usedTokens ?? providerThread?.contextUsage?.usedTokens ?? null;
  const maxTokens = latestTokenUsage?.maxTokens ?? providerThread?.contextUsage?.maxTokens ?? null;
  const autoCompactThreshold =
    latestTokenUsage?.autoCompactThreshold ??
    providerThread?.contextUsage?.autoCompactThreshold ??
    null;
  const inputTokens =
    latestTokenUsage?.inputTokens ??
    latestTurnUsage?.inputTokens ??
    providerThread?.contextUsage?.inputTokens ??
    null;
  const cachedInputTokens =
    latestTokenUsage?.cachedInputTokens ??
    latestTurnUsage?.cachedInputTokens ??
    providerThread?.contextUsage?.cachedInputTokens ??
    null;

  return {
    usedTokens:
      usedTokens !== null && Number.isFinite(usedTokens)
        ? Math.max(0, Math.round(usedTokens))
        : null,
    maxTokens:
      maxTokens !== null && Number.isFinite(maxTokens) && maxTokens > 0
        ? Math.round(maxTokens)
        : null,
    autoCompactThreshold:
      autoCompactThreshold !== null &&
      Number.isFinite(autoCompactThreshold) &&
      autoCompactThreshold > 0
        ? Math.round(autoCompactThreshold)
        : null,
    inputTokens:
      inputTokens !== null && Number.isFinite(inputTokens)
        ? Math.max(0, Math.round(inputTokens))
        : null,
    cachedInputTokens:
      cachedInputTokens !== null && Number.isFinite(cachedInputTokens)
        ? Math.max(0, Math.round(cachedInputTokens))
        : null,
    promptCacheExpiresAt: latestTokenUsage?.promptCacheExpiresAt ?? null,
    promptCacheTtlMs:
      latestTokenUsage?.promptCacheTtlMs !== undefined &&
      Number.isFinite(latestTokenUsage.promptCacheTtlMs)
        ? Math.max(0, Math.round(latestTokenUsage.promptCacheTtlMs))
        : null,
  };
}

function estimateContextTokensSinceBoundary(
  records: Pick<CoordinatorRolloverRecords, "runs" | "turnItems">,
  providerThread: OrchestrationV2ProviderThread | undefined,
): number {
  const fromOrdinal = providerThread?.firstRunOrdinal ?? 1;
  const includedRunIds = new Set(
    records.runs
      .filter(
        (run) =>
          run.ordinal >= fromOrdinal &&
          run.status !== "rolled_back" &&
          (run.status !== "cancelled" || run.startedAt !== null),
      )
      .map((run) => run.id),
  );
  let chars = 0;
  for (const item of records.turnItems) {
    if (item.runId !== null && !includedRunIds.has(item.runId)) continue;
    if (item.type === "user_message" || item.type === "assistant_message") {
      chars += item.text.length;
    } else if (item.type === "command_execution") {
      chars += item.input.length + Math.min(item.output?.length ?? 0, 2_000);
    } else if (item.type === "subagent") {
      chars += (item.result ?? item.progress ?? item.prompt).length;
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Checks whether the provider process itself still owns running background commands or native
 * subagents (excluding T3 `app_owned` delegated child threads, which live on their own threads
 * and safely wake the Coordinator after session rollover).
 */
export function hasBlockingNativeBackgroundWork(
  records: Pick<
    CoordinatorRolloverRecords,
    "thread" | "runs" | "providerThreads" | "turnItems" | "runtimeRequests" | "contextTransfers"
  >,
): boolean {
  if (records.runtimeRequests.some((request) => request.status === "pending")) return true;
  if (
    records.contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === records.thread.id &&
        transfer.status === "pending",
    )
  ) {
    return true;
  }
  const latestRun = records.runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<OrchestrationV2Run | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun === null) return false;
  return (
    derivePendingBackgroundWork({
      latestRun,
      runs: records.runs,
      providerThreads: records.providerThreads,
      turnItems: records.turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: records.thread.activeProviderThreadId,
    }).length > 0
  );
}

export function shouldAutoRefreshRollingSummary(input: {
  readonly status: Pick<
    CoordinatorContextStatus,
    "isCoordinator" | "usedTokens" | "rolloverRecommended" | "effectiveSettings"
  >;
  readonly existingSummary: CoordinatorRollingSummary | null;
  readonly newTurnCount: number;
}): boolean {
  if (
    !input.status.isCoordinator ||
    !input.status.effectiveSettings.enabled ||
    input.newTurnCount <= 0
  ) {
    return false;
  }
  if (input.status.rolloverRecommended) return true;
  if (input.status.usedTokens === null) return false;
  const triggerTokens = Math.floor(
    input.status.effectiveSettings.softThresholdTokens * AUTO_SUMMARY_SOFT_THRESHOLD_RATIO,
  );
  if (input.status.usedTokens < triggerTokens) return false;
  return input.existingSummary === null || input.newTurnCount >= AUTO_SUMMARY_MIN_NEW_TURNS;
}

export function evaluateCoordinatorContextStatus(input: {
  readonly records: CoordinatorRolloverRecords;
  readonly settings: Pick<
    ServerSettings,
    "coordinatorRollover" | "projectSettingsOverrides" | "providerInstances"
  >;
  readonly rollingSummary: CoordinatorRollingSummary | null;
  readonly nowMs: number;
  readonly estimatedSeedTokens?: number | null | undefined;
}): CoordinatorContextStatus {
  const { records, rollingSummary, nowMs } = input;
  const providerDisplayName =
    input.settings.providerInstances[records.thread.modelSelection.instanceId]?.displayName;
  const isCoordinator = isCoordinatorThread(records.thread, providerDisplayName);
  const effectiveSettings = resolveCoordinatorRolloverSettings(
    input.settings,
    records.thread.projectId,
  );
  const providerThread = activeProviderThreadOf(records);
  const driver =
    providerThread?.driver ??
    input.settings.providerInstances[records.thread.modelSelection.instanceId]?.driver ??
    null;

  const telemetry = latestUsageTelemetry(providerThread, records.providerTurns);
  const latestDone = latestCompletedRun(records.runs);
  const hasConversationOnActiveThread =
    providerThread !== undefined &&
    latestDone !== undefined &&
    latestDone.providerThreadId === providerThread.id;

  let usedTokens = telemetry.usedTokens;
  let tokenUsageEstimated = false;
  if (usedTokens === null && hasConversationOnActiveThread) {
    usedTokens = estimateContextTokensSinceBoundary(records, providerThread);
    tokenUsageEstimated = true;
  }

  const maxTokens = telemetry.maxTokens;
  const usedRatio =
    usedTokens !== null && maxTokens !== null && maxTokens > 0
      ? Math.min(1, usedTokens / maxTokens)
      : null;

  const cacheHitRatio =
    telemetry.inputTokens !== null &&
    telemetry.inputTokens > 0 &&
    telemetry.cachedInputTokens !== null
      ? Math.min(1, Math.max(0, telemetry.cachedInputTokens / telemetry.inputTokens))
      : null;

  const lastTurnCompletedAt =
    latestDone?.completedAt != null ? DateTime.formatIso(latestDone.completedAt) : null;
  const lastTurnCompletedMs =
    latestDone?.completedAt != null ? DateTime.toEpochMillis(latestDone.completedAt) : null;

  let cacheTtlMs: number | null = null;
  let cacheExpiresAt: string | null = null;
  let cacheState: CoordinatorCacheState = "unknown";

  if (driver === "claudeAgent" && telemetry.promptCacheExpiresAt !== null) {
    const expiresMs = Date.parse(telemetry.promptCacheExpiresAt);
    if (Number.isFinite(expiresMs)) {
      cacheExpiresAt = telemetry.promptCacheExpiresAt;
      cacheTtlMs = telemetry.promptCacheTtlMs;
      cacheState = nowMs >= expiresMs ? "cold" : "warm";
    }
  } else if (lastTurnCompletedMs !== null && hasConversationOnActiveThread) {
    cacheTtlMs = resolveCoordinatorCacheTtlMs(driver, effectiveSettings);
    const expiresMs = lastTurnCompletedMs + cacheTtlMs;
    cacheExpiresAt = DateTime.formatIso(DateTime.makeUnsafe(expiresMs));
    cacheState = nowMs >= expiresMs ? "cold" : "warm";
  }

  const blockedByBackgroundWork = hasBlockingNativeBackgroundWork(records);
  const pendingManualRollover = rollingSummary?.pendingManualRollover ?? false;

  let rolloverReason: CoordinatorRolloverReason | null = null;
  if (isCoordinator && !blockedByBackgroundWork && hasConversationOnActiveThread) {
    if (pendingManualRollover) {
      rolloverReason = "manual";
    } else if (effectiveSettings.enabled && usedTokens !== null) {
      const hardByWindow =
        maxTokens !== null &&
        usedTokens >= Math.floor(maxTokens * effectiveSettings.hardThresholdRatio);
      const hardByProviderAutoCompact =
        telemetry.autoCompactThreshold !== null &&
        usedTokens >= Math.floor(telemetry.autoCompactThreshold * HARD_AUTOCOMPACT_RATIO);
      if (hardByWindow || hardByProviderAutoCompact) {
        rolloverReason = "hard_limit";
      } else if (cacheState === "cold" && usedTokens >= effectiveSettings.softThresholdTokens) {
        rolloverReason = "cold_cache_threshold";
      }
    }
  }

  return {
    threadId: records.thread.id,
    projectId: records.thread.projectId,
    isCoordinator,
    driver,
    usedTokens: usedTokens === null ? null : NonNegativeInt.make(usedTokens),
    maxTokens: maxTokens === null ? null : PositiveInt.make(maxTokens),
    usedRatio,
    tokenUsageEstimated,
    cachedInputTokens:
      telemetry.cachedInputTokens === null
        ? null
        : NonNegativeInt.make(telemetry.cachedInputTokens),
    inputTokens: telemetry.inputTokens === null ? null : NonNegativeInt.make(telemetry.inputTokens),
    cacheHitRatio,
    cacheState,
    cacheExpiresAt: cacheExpiresAt === null ? null : IsoDateTime.make(cacheExpiresAt),
    cacheTtlMs: cacheTtlMs === null ? null : NonNegativeInt.make(cacheTtlMs),
    lastTurnCompletedAt:
      lastTurnCompletedAt === null ? null : IsoDateTime.make(lastTurnCompletedAt),
    hasRollingSummary: rollingSummary !== null && rollingSummary.summaryText.trim().length > 0,
    summaryUpdatedAt: rollingSummary?.updatedAt ?? null,
    summarySource: rollingSummary?.source ?? null,
    lastSummarizedRunOrdinal: NonNegativeInt.make(rollingSummary?.lastSummarizedRunOrdinal ?? 0),
    pendingManualRollover,
    blockedByBackgroundWork,
    rolloverRecommended: rolloverReason !== null,
    rolloverReason,
    estimatedSeedTokens:
      input.estimatedSeedTokens != null
        ? NonNegativeInt.make(Math.max(0, Math.round(input.estimatedSeedTokens)))
        : null,
    effectiveSettings,
  };
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function extractCompletedTurnPairs(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: { readonly afterRunOrdinal?: number | undefined },
): ReadonlyArray<CoordinatorTurnPair> {
  const afterOrdinal = options?.afterRunOrdinal ?? 0;
  const completedRuns = runs
    .filter((run) => run.status === "completed" && run.ordinal > afterOrdinal)
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const itemsByRun = new Map<string, Array<OrchestrationV2TurnItem>>();
  for (const item of turnItems) {
    if (item.runId === null) continue;
    const list = itemsByRun.get(item.runId) ?? [];
    list.push(item);
    itemsByRun.set(item.runId, list);
  }
  const pairs: Array<CoordinatorTurnPair> = [];
  for (const run of completedRuns) {
    const items = (itemsByRun.get(run.id) ?? []).toSorted((a, b) => a.ordinal - b.ordinal);
    const userText = items
      .filter(
        (item): item is Extract<OrchestrationV2TurnItem, { type: "user_message" }> =>
          item.type === "user_message",
      )
      .map((item) => item.text.trim())
      .filter((text) => text.length > 0 && !text.startsWith("/"))
      .join("\n\n");
    const assistantText = items
      .filter(
        (item): item is Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> =>
          item.type === "assistant_message" && item.phase !== "commentary",
      )
      .map((item) => item.text.trim())
      .filter((text) => text.length > 0)
      .join("\n\n");
    if (userText.length === 0 && assistantText.length === 0) continue;
    pairs.push({
      runOrdinal: run.ordinal,
      userText: clipText(userText, MAX_TURN_SNIPPET_CHARS),
      assistantText: clipText(assistantText, MAX_TURN_SNIPPET_CHARS),
    });
  }
  return pairs;
}

export function buildCoordinatorSummaryPrompt(input: {
  readonly previousSummary: CoordinatorRollingSummary | null;
  readonly newTurns: ReadonlyArray<CoordinatorTurnPair>;
  readonly existingMemoryTitles: ReadonlyArray<string>;
}): string {
  const prev = input.previousSummary;
  const previousSection =
    prev === null
      ? "(none: first summary for this Coordinator thread)"
      : [
          `Summary: ${prev.summaryText}`,
          `Open items: ${prev.openItems.join("; ") || "(none)"}`,
          `Key decisions: ${prev.keyDecisions.join("; ") || "(none)"}`,
          `User preferences: ${prev.userPreferences.join("; ") || "(none)"}`,
        ].join("\n");
  const turnsSection = input.newTurns
    .map(
      (turn) =>
        `### Run #${turn.runOrdinal}\nUser: ${turn.userText || "(none)"}\nCoordinator: ${turn.assistantText || "(none)"}`,
    )
    .join("\n\n");
  const existingMemoriesSection =
    input.existingMemoryTitles.length === 0
      ? "(none)"
      : input.existingMemoryTitles.slice(0, 30).join("; ");

  return [
    "You maintain a compact rolling handoff summary for a long-lived Project Coordinator thread.",
    "Update the previous summary incrementally using the new turns below.",
    "Rules:",
    "- Write in the user's primary language (usually concise Chinese or English matching the conversation).",
    "- Keep summaryText concise (under 1200 chars), focusing on current project goal, progress, and active workstreams.",
    "- openItems: active unfinished tasks, blockers, or pending follow-ups (remove resolved items).",
    "- keyDecisions: important architecture/product/workflow decisions made so far.",
    "- userPreferences: durable user preferences on style, tooling, testing, or communication.",
    "- memoryCandidates: ONLY durable long-term decisions, conventions, or user preferences that should persist in shared project memory across sessions. NEVER put transient todos, one-off status updates, or items already covered by existing project memory titles.",
    "",
    `Existing project memory titles: ${existingMemoriesSection}`,
    "",
    "Previous rolling summary:",
    previousSection,
    "",
    "New turns since previous summary:",
    turnsSection,
  ].join("\n");
}

function dedupeStrings(items: ReadonlyArray<string>, maxItems = MAX_SUMMARY_ITEMS): Array<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of items) {
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (cleaned.length === 0) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clipText(cleaned, 240));
    if (result.length >= maxItems) break;
  }
  return result;
}

export function deterministicCoordinatorSummary(input: {
  readonly previousSummary: CoordinatorRollingSummary | null;
  readonly newTurns: ReadonlyArray<CoordinatorTurnPair>;
}): {
  readonly summaryText: string;
  readonly openItems: ReadonlyArray<string>;
  readonly keyDecisions: ReadonlyArray<string>;
  readonly userPreferences: ReadonlyArray<string>;
  readonly memoryCandidates: ReadonlyArray<CoordinatorSummaryMemoryCandidate>;
} {
  const bullets = input.newTurns.map((turn) => {
    const u = clipText(turn.userText.replace(/\s+/g, " "), 140);
    const a = clipText(turn.assistantText.replace(/\s+/g, " "), 180);
    return `- Run #${turn.runOrdinal}: User: ${u || "(empty)"} -> Coordinator: ${a || "(empty)"}`;
  });
  const combined = [
    ...(input.previousSummary?.summaryText ? [input.previousSummary.summaryText] : []),
    ...bullets,
  ].join("\n");
  const summaryText =
    combined.length <= COORDINATOR_ROLLOVER_SUMMARY_MAX_CHARS
      ? combined
      : combined.slice(combined.length - COORDINATOR_ROLLOVER_SUMMARY_MAX_CHARS).trimStart();
  return {
    summaryText,
    openItems: input.previousSummary?.openItems ?? [],
    keyDecisions: input.previousSummary?.keyDecisions ?? [],
    userPreferences: input.previousSummary?.userPreferences ?? [],
    memoryCandidates: [],
  };
}

function normalizeForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, " ")
    .trim();
}

export function deduplicateMemoryCandidates(
  candidates: ReadonlyArray<CoordinatorSummaryMemoryCandidate>,
  existingMemories: ReadonlyArray<Pick<ProjectMemoryEntry, "status" | "title" | "content">>,
): ReadonlyArray<CoordinatorSummaryMemoryCandidate> {
  const existingTitles = new Set<string>();
  const existingContents = new Set<string>();
  for (const memory of existingMemories) {
    if (memory.status !== "active") continue;
    existingTitles.add(normalizeForMatch(memory.title));
    existingContents.add(normalizeForMatch(memory.content));
  }
  const accepted: Array<CoordinatorSummaryMemoryCandidate> = [];
  for (const candidate of candidates) {
    const title = candidate.title.replace(/\s+/g, " ").trim().slice(0, 160);
    const content = candidate.content.replace(/\s+/g, " ").trim().slice(0, 2_000);
    if (title.length < 3 || content.length < 8) continue;
    const normTitle = normalizeForMatch(title);
    const normContent = normalizeForMatch(content);
    if (existingTitles.has(normTitle) || existingContents.has(normContent)) continue;
    existingTitles.add(normTitle);
    existingContents.add(normContent);
    accepted.push({ category: candidate.category, title, content });
    if (accepted.length >= 4) break;
  }
  return accepted;
}

function formatKanbanSnapshot(subagents: ReadonlyArray<OrchestrationV2Subagent>): string {
  if (subagents.length === 0) return "";
  const sorted = [...subagents]
    .toSorted((left, right) => {
      const activeRank = (s: OrchestrationV2Subagent["status"]) =>
        s === "running" || s === "waiting" || s === "pending" ? 0 : 1;
      const rankDiff = activeRank(left.status) - activeRank(right.status);
      if (rankDiff !== 0) return rankDiff;
      const leftAt = left.completedAt ?? left.startedAt;
      const rightAt = right.completedAt ?? right.startedAt;
      return (
        (rightAt ? DateTime.toEpochMillis(rightAt) : 0) -
        (leftAt ? DateTime.toEpochMillis(leftAt) : 0)
      );
    })
    .slice(0, MAX_KANBAN_WORKERS);
  const lines = sorted.map((task) => {
    const title = clipText(
      task.title?.trim() ||
        task.remoteChild?.title?.trim() ||
        task.prompt.split("\n")[0] ||
        "Worker",
      80,
    );
    const childId = task.childThreadId ?? task.remoteChild?.threadId ?? null;
    const envPart = task.remoteChild ? ` env=${task.remoteChild.environmentId}` : "";
    const threadPart = childId ? ` threadId=${childId}` : "";
    const detail = task.result ?? task.progress;
    const detailPart = detail ? `: ${clipText(detail.replace(/\s+/g, " "), 120)}` : "";
    return `- [${task.status}] ${title}${threadPart}${envPart}${detailPart}`;
  });
  return `### Active & recent worker board\n${lines.join("\n")}`;
}

export function buildCoordinatorRolloverSeed(input: {
  readonly threadId: ThreadId;
  readonly rollingSummary: CoordinatorRollingSummary | null;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly recentTurns: ReadonlyArray<CoordinatorTurnPair>;
  readonly recentTurnsToKeep: number;
}): string {
  const sections: Array<string> = [
    "Fresh Coordinator session rollover. Shared project instructions and memories appear above; below is the rolling handoff state and recent turns from this same T3 thread.",
  ];

  const summary = input.rollingSummary;
  if (summary !== null) {
    const summaryParts: Array<string> = [];
    if (summary.summaryText.trim().length > 0) {
      summaryParts.push(summary.summaryText.trim());
    }
    if (summary.openItems.length > 0) {
      summaryParts.push(`Open items:\n${summary.openItems.map((item) => `- ${item}`).join("\n")}`);
    }
    if (summary.keyDecisions.length > 0) {
      summaryParts.push(
        `Key decisions:\n${summary.keyDecisions.map((item) => `- ${item}`).join("\n")}`,
      );
    }
    if (summary.userPreferences.length > 0) {
      summaryParts.push(
        `User preferences:\n${summary.userPreferences.map((item) => `- ${item}`).join("\n")}`,
      );
    }
    if (summaryParts.length > 0) {
      sections.push(`### Rolling handoff summary\n${summaryParts.join("\n\n")}`);
    }
  }

  const kanbanBlock = formatKanbanSnapshot(input.subagents);
  if (kanbanBlock.length > 0) {
    sections.push(kanbanBlock);
  }

  const keptTurns = input.recentTurns.slice(-Math.max(1, input.recentTurnsToKeep));
  const recallLine = `### Older history recall\nEarlier turns remain in this same T3 thread. To look up past details on demand, call t3_thread_read({ threadId: "${input.threadId}", query: "<keywords>" }) (or paginate with beforePosition).`;

  const fixedOverhead =
    "<coordinator_handoff>\n\n</coordinator_handoff>".length +
    sections.join("\n\n").length +
    recallLine.length +
    64;
  let remainingTurnChars = Math.max(0, COORDINATOR_ROLLOVER_SEED_MAX_CHARS - fixedOverhead);
  const renderedTurns: Array<string> = [];
  for (let idx = keptTurns.length - 1; idx >= 0; idx -= 1) {
    const turn = keptTurns[idx]!;
    const block = [
      `[Turn #${turn.runOrdinal}]`,
      ...(turn.userText ? [`User: ${turn.userText}`] : []),
      ...(turn.assistantText ? [`Coordinator: ${turn.assistantText}`] : []),
    ].join("\n");
    if (block.length + 2 > remainingTurnChars && renderedTurns.length > 0) break;
    const clippedBlock =
      block.length > remainingTurnChars ? clipText(block, remainingTurnChars) : block;
    if (clippedBlock.length > 0) {
      renderedTurns.unshift(clippedBlock);
      remainingTurnChars = Math.max(0, remainingTurnChars - clippedBlock.length - 2);
    }
  }
  if (renderedTurns.length > 0) {
    sections.push(`### Recent turns (verbatim)\n${renderedTurns.join("\n\n")}`);
  }

  sections.push(recallLine);
  return `<coordinator_handoff>\n${sections.join("\n\n")}\n</coordinator_handoff>`;
}

export function formatRolloverNoticeSummary(input: {
  readonly reason: CoordinatorRolloverReason;
  readonly beforeTokenCount: number | undefined;
  readonly afterTokenCount: number | undefined;
}): string {
  const reasonLabel =
    input.reason === "cold_cache_threshold"
      ? "cold cache"
      : input.reason === "hard_limit"
        ? "context limit"
        : "manual rollover";
  const fmt = (n: number) => (n >= 1_000 ? `${Math.round(n / 100) / 10}k` : `${n}`);
  if (input.beforeTokenCount !== undefined && input.afterTokenCount !== undefined) {
    return `Started fresh Coordinator session (${reasonLabel}, ${fmt(input.beforeTokenCount)} → ~${fmt(input.afterTokenCount)} tokens)`;
  }
  if (input.afterTokenCount !== undefined) {
    return `Started fresh Coordinator session (${reasonLabel}, ~${fmt(input.afterTokenCount)} seed tokens)`;
  }
  return `Started fresh Coordinator session (${reasonLabel})`;
}

const CHEAP_MODEL_PREFERENCE_PATTERNS: ReadonlyArray<RegExp> = [
  /flash[-_]?lite/i,
  /haiku/i,
  /luna/i,
  /mini/i,
  /flash/i,
  /nano/i,
  /small/i,
];

function pickCheapestModelFromProvider(
  provider: ServerProvider,
  hiddenModels?: ReadonlyArray<string>,
  options?: { readonly allowHiddenFallback?: boolean },
): string | null {
  const hidden =
    hiddenModels === undefined || hiddenModels.length === 0 ? null : new Set(hiddenModels);
  const allTextGenModels = provider.models.filter(
    (model) => model.supportsTextGeneration !== false,
  );
  const visibleModels =
    hidden === null
      ? allTextGenModels
      : allTextGenModels.filter((model) => !hidden.has(model.slug));
  if (visibleModels.length === 0 && options?.allowHiddenFallback !== true) {
    return null;
  }
  const candidates = visibleModels.length > 0 ? visibleModels : allTextGenModels;
  for (const pattern of CHEAP_MODEL_PREFERENCE_PATTERNS) {
    const match = candidates.find((model) => pattern.test(model.slug) || pattern.test(model.name));
    if (match !== undefined) return match.slug;
  }
  const providerDefault = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[provider.driver];
  if (
    providerDefault !== undefined &&
    (options?.allowHiddenFallback === true || hidden === null || !hidden.has(providerDefault)) &&
    candidates.some((model) => model.slug === providerDefault)
  ) {
    return providerDefault;
  }
  return (
    candidates[0]?.slug ??
    (options?.allowHiddenFallback === true
      ? (providerDefault ??
        DEFAULT_MODEL_BY_PROVIDER[provider.driver] ??
        DEFAULT_TEXT_GENERATION_MODEL)
      : null)
  );
}

/** Explicit override first, then configured text generator, then cheapest available provider model. */
export function selectCheapestSummaryModel(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: OrchestrationV2ThreadProjection["thread"]["projectId"];
  readonly effectiveSettings: CoordinatorRolloverSettings;
}): ModelSelection | null {
  const explicit = input.effectiveSettings.summaryModelSelection;
  if (explicit !== null) {
    const generator = input.settings.textGenerators[explicit.instanceId];
    if (generator?.enabled) return explicit;
    const provider = input.providers.find(
      (candidate) => candidate.instanceId === explicit.instanceId,
    );
    if (
      provider?.enabled === true &&
      isProviderAvailable(provider) &&
      isProviderTextGenerationCapable(provider) &&
      resolveProjectProviderInstanceEnabled(input.settings, input.projectId, explicit.instanceId)
    ) {
      return explicit;
    }
  }

  const configuredTextGen = input.settings.textGenerationModelSelection;
  if (input.settings.textGenerators[configuredTextGen.instanceId]?.enabled) {
    return configuredTextGen;
  }

  const usableProviders = input.providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      provider.status !== "error" &&
      isProviderAvailable(provider) &&
      isProviderTextGenerationCapable(provider) &&
      resolveProjectProviderInstanceEnabled(input.settings, input.projectId, provider.instanceId),
  );

  const driverPriority: ReadonlyArray<ProviderDriverKind> = [
    ProviderDriverKind.make("claudeAgent"),
    ProviderDriverKind.make("codex"),
    ProviderDriverKind.make("antigravity"),
    ProviderDriverKind.make("opencode"),
    ProviderDriverKind.make("cursor"),
    ProviderDriverKind.make("pi"),
    ProviderDriverKind.make("muse"),
  ];
  for (const driver of driverPriority) {
    const candidates = usableProviders.filter((provider) => provider.driver === driver);
    for (const candidate of candidates) {
      const hiddenModels =
        input.settings.providerModelPreferences?.[candidate.instanceId]?.hiddenModels;
      const model = pickCheapestModelFromProvider(candidate, hiddenModels);
      if (model !== null) {
        return { instanceId: candidate.instanceId, model };
      }
    }
  }

  const visibleFallback = fallbackTextGenerationModelSelection(
    input.settings.providerInstances,
    (instanceId, _driver, model) => {
      const provider = usableProviders.find((candidate) => candidate.instanceId === instanceId);
      if (provider === undefined) return false;
      const hidden = input.settings.providerModelPreferences?.[instanceId]?.hiddenModels;
      if (hidden?.includes(model)) return false;
      return (
        provider.models.find((entry) => entry.slug === model)?.supportsTextGeneration !== false
      );
    },
    { defaultModelSelection: input.settings.defaultModelSelection },
  );
  if (visibleFallback !== null) return visibleFallback;

  for (const driver of driverPriority) {
    const candidates = usableProviders.filter((provider) => provider.driver === driver);
    for (const candidate of candidates) {
      const hiddenModels =
        input.settings.providerModelPreferences?.[candidate.instanceId]?.hiddenModels;
      const model = pickCheapestModelFromProvider(candidate, hiddenModels, {
        allowHiddenFallback: true,
      });
      if (model !== null) {
        return { instanceId: candidate.instanceId, model };
      }
    }
  }

  return fallbackTextGenerationModelSelection(
    input.settings.providerInstances,
    (instanceId, _driver, model) => {
      const provider = usableProviders.find((candidate) => candidate.instanceId === instanceId);
      return (
        provider !== undefined &&
        provider.models.find((entry) => entry.slug === model)?.supportsTextGeneration !== false
      );
    },
    { defaultModelSelection: input.settings.defaultModelSelection },
  );
}

export function normalizeGeneratedSummary(input: {
  readonly summaryText: string;
  readonly openItems: ReadonlyArray<string>;
  readonly keyDecisions: ReadonlyArray<string>;
  readonly userPreferences: ReadonlyArray<string>;
}): {
  readonly summaryText: string;
  readonly openItems: ReadonlyArray<string>;
  readonly keyDecisions: ReadonlyArray<string>;
  readonly userPreferences: ReadonlyArray<string>;
} {
  return {
    summaryText: clipText(input.summaryText, COORDINATOR_ROLLOVER_SUMMARY_MAX_CHARS),
    openItems: dedupeStrings(input.openItems),
    keyDecisions: dedupeStrings(input.keyDecisions),
    userPreferences: dedupeStrings(input.userPreferences),
  };
}
