import {
  isListedThreadLineage,
  type BotSupervisionLaneSummary,
  type BotWatchdogHealthStatus,
  type BotWatchdogTargetSnapshot,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
  type ThreadId,
  type ThreadPullRequestLink,
  type WorkItemSource,
  type WorkItemSummary,
} from "@t3tools/contracts";

import { partitionBotLedgerItems } from "./botLedger.ts";
import { resolveBotSupervisionLaneState } from "./botInbox.ts";
import { scopedProjectKey } from "./environment/scoped.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { threadHandoffClosesComposer } from "./state/peerLinks.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import { isThreadWorking } from "./state/threadInbox.ts";

type BotProjectCandidate = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot"
> & {
  readonly isScratch?: boolean;
};

type BotProjectThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "archivedAt"
>;

const LEGACY_BOT_WORKSPACE_ROOT_PATTERN = /(?:^|[/\\])bot[/\\]?$/i;

export function isBotThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedAt">,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): boolean {
  if (thread.archivedAt !== null) return false;
  const settings = serverConfigs.get(thread.environmentId)?.settings;
  // A stored Bot thread or the internal `bot:` namespace stays hidden after Bot is turned off,
  // so leftover sessions cannot leak into the ordinary thread list.
  return settings?.botThreadId === thread.id || thread.id.startsWith("bot:");
}

export function collectBotProjectKeys(
  threads: readonly BotProjectThread[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const thread of threads) {
    if (isBotThread(thread, serverConfigs)) {
      keys.add(
        scopedProjectKey({ environmentId: thread.environmentId, projectId: thread.projectId }),
      );
    }
  }
  return keys;
}

export function isBotStandaloneProject(
  project: BotProjectCandidate,
  botProjectKeys: ReadonlySet<string>,
  nonBotProjectKeys?: ReadonlySet<string>,
): boolean {
  const key = scopedProjectKey({ environmentId: project.environmentId, projectId: project.id });
  // Bot shares the "No project" scratch container; it only disappears when Bot is the sole
  // resident and no ordinary thread keeps it alive.
  if (project.isScratch === true) {
    return botProjectKeys.has(key) && !(nonBotProjectKeys?.has(key) ?? false);
  }
  if (botProjectKeys.has(key) && !(nonBotProjectKeys?.has(key) ?? false)) {
    return true;
  }
  // A renamed fallback keeps its `.t3/bot` workspace root; the title no longer names it.
  return (
    LEGACY_BOT_WORKSPACE_ROOT_PATTERN.test(project.workspaceRoot) &&
    !(nonBotProjectKeys?.has(key) ?? false)
  );
}

export function filterNonBotProjects<P extends BotProjectCandidate>(
  projects: readonly P[],
  threads: readonly BotProjectThread[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): P[] {
  const botProjectKeys = collectBotProjectKeys(threads, serverConfigs);
  const nonBotProjectKeys = new Set<string>();
  for (const thread of threads) {
    if (thread.archivedAt === null && !isBotThread(thread, serverConfigs)) {
      nonBotProjectKeys.add(
        scopedProjectKey({ environmentId: thread.environmentId, projectId: thread.projectId }),
      );
    }
  }
  return projects.filter((project) => {
    const key = scopedProjectKey({ environmentId: project.environmentId, projectId: project.id });
    if (nonBotProjectKeys.has(key)) return true;
    return !isBotStandaloneProject(project, botProjectKeys, nonBotProjectKeys);
  });
}

/**
 * The fields that decide whether a thread can be handed to the Bot at all. Draft threads are not
 * `EnvironmentThreadShell`s, so callers must also require a server-backed thread.
 */
export type BotSupervisionThread = Pick<
  EnvironmentThreadShell,
  "id" | "archivedAt" | "lineage" | "handoff" | "settledOverride" | "settledAt"
>;

function isSettledThread(
  thread: Pick<EnvironmentThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  );
}

/**
 * Structural Bot supervision eligibility, independent of the target environment's Bot switch.
 * Used by the drop target so a Bot dragged in from another environment still shows its mismatch
 * or read-only state instead of silently disappearing, and by the action menus.
 */
export function isBotSupervisionThreadEligible(thread: BotSupervisionThread): boolean {
  // Leftover `bot:` sessions do not belong to the ordinary thread list.
  if (thread.id.startsWith("bot:")) return false;
  return (
    thread.archivedAt === null &&
    isListedThreadLineage(thread.lineage) &&
    !threadHandoffClosesComposer(thread.handoff) &&
    !isSettledThread(thread)
  );
}

export function isBotSupervisionEligible(
  thread: BotSupervisionThread,
  settings: Pick<ServerSettings, "botEnabled" | "botThreadId">,
): boolean {
  return (
    settings.botEnabled === true &&
    settings.botThreadId !== thread.id &&
    isBotSupervisionThreadEligible(thread)
  );
}

export function isThreadSupervisedByBot(
  threadId: ThreadId,
  settings: Pick<
    ServerSettings,
    "botGlobalSupervision" | "botExcludedThreadIds" | "botWatchedThreadIds"
  >,
): boolean {
  if (settings.botExcludedThreadIds.includes(threadId)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(threadId);
}

export function buildBotSupervisionPatch(
  settings: Pick<
    ServerSettings,
    "botGlobalSupervision" | "botExcludedThreadIds" | "botWatchedThreadIds"
  >,
  threadId: ThreadId,
  action: "pause" | "resume",
): Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds"> {
  if (action === "pause") {
    const botWatchedThreadIds = settings.botWatchedThreadIds.filter((id) => id !== threadId);
    const botExcludedThreadIds = settings.botExcludedThreadIds.includes(threadId)
      ? [...settings.botExcludedThreadIds]
      : [...settings.botExcludedThreadIds, threadId];
    return { botExcludedThreadIds, botWatchedThreadIds };
  }
  const botExcludedThreadIds = settings.botExcludedThreadIds.filter((id) => id !== threadId);
  const botWatchedThreadIds =
    !settings.botGlobalSupervision && !settings.botWatchedThreadIds.includes(threadId)
      ? [...settings.botWatchedThreadIds, threadId]
      : [...settings.botWatchedThreadIds];
  return { botExcludedThreadIds, botWatchedThreadIds };
}

export type BotSupervisionUpdateResult = AtomCommandResult<ServerSettings, unknown>;

export interface BotSupervisionUpdateDeps {
  /** The current server settings for the environment, used when no authoritative reply is cached. */
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly update: (
    environmentId: EnvironmentId,
    patch: Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds">,
  ) => Promise<BotSupervisionUpdateResult>;
}

export interface BotSupervisionUpdates {
  isInFlight(environmentId: EnvironmentId, threadId: ThreadId): boolean;
  update(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    action: "pause" | "resume",
  ): Promise<BotSupervisionUpdateResult | null>;
}

function threadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

/**
 * Serializes supervision updates per environment from the newest authoritative settings, so
 * quick writes cannot drop each other's change; a duplicate request for one thread is ignored.
 */
export function createBotSupervisionUpdates(deps: BotSupervisionUpdateDeps): BotSupervisionUpdates {
  const latestSettings = new Map<EnvironmentId, ServerSettings>();
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const inFlightThreadKeys = new Set<string>();

  return {
    isInFlight(environmentId: EnvironmentId, threadId: ThreadId): boolean {
      return inFlightThreadKeys.has(threadKey(environmentId, threadId));
    },
    update(
      environmentId: EnvironmentId,
      threadId: ThreadId,
      action: "pause" | "resume",
    ): Promise<BotSupervisionUpdateResult | null> {
      const key = threadKey(environmentId, threadId);
      if (inFlightThreadKeys.has(key)) return Promise.resolve(null);
      inFlightThreadKeys.add(key);

      const previous = queues.get(environmentId) ?? Promise.resolve();
      const next = previous
        .catch(() => {})
        .then(async (): Promise<BotSupervisionUpdateResult | null> => {
          const settings = latestSettings.get(environmentId) ?? deps.readSettings(environmentId);
          if (settings === null) return null;
          const result = await deps.update(
            environmentId,
            buildBotSupervisionPatch(settings, threadId, action),
          );
          if (result._tag === "Success") latestSettings.set(environmentId, result.value);
          return result;
        });
      queues.set(environmentId, next);
      return next.finally(() => {
        if (queues.get(environmentId) === next) {
          queues.delete(environmentId);
          // The queue drained, so the cached reply is no longer authoritative: a later write must
          // re-read live settings to pick up changes made outside this queue.
          latestSettings.delete(environmentId);
        }
        inFlightThreadKeys.delete(key);
      });
    },
  };
}

export interface BotStatusSummary {
  readonly botThread: EnvironmentThreadShell | null;
  readonly botNeedsInput: boolean;
  readonly botWorking: boolean;
  readonly pendingSupervisedCount: number;
  readonly workingSupervisedCount: number;
}

export type BotIndicatorState = "idle" | "working" | "attention";

export function summarizeBotStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly threads: readonly EnvironmentThreadShell[];
}): BotStatusSummary {
  const { environmentId, settings, threads } = input;
  let botThread: EnvironmentThreadShell | null = null;
  let pendingSupervisedCount = 0;
  let workingSupervisedCount = 0;

  for (const thread of threads) {
    if (
      thread.environmentId !== environmentId ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null
    ) {
      continue;
    }
    if (settings.botThreadId !== null && thread.id === settings.botThreadId) {
      botThread = thread;
      continue;
    }
    if (
      !isBotSupervisionEligible(thread, settings) ||
      !isThreadSupervisedByBot(thread.id, settings)
    ) {
      continue;
    }
    if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
      pendingSupervisedCount += 1;
    } else if (isThreadWorking(thread)) {
      workingSupervisedCount += 1;
    }
  }

  return {
    botThread,
    botNeedsInput: Boolean(
      botThread && (botThread.hasPendingApprovals || botThread.hasPendingUserInput),
    ),
    botWorking: Boolean(botThread && isThreadWorking(botThread)),
    pendingSupervisedCount,
    workingSupervisedCount,
  };
}

export type BotEnvironmentSwitcherTone = "danger" | "attention" | "working" | "idle";

export interface BotEnvironmentSwitcherStatus {
  readonly tone: BotEnvironmentSwitcherTone;
  readonly pendingCount: number;
}

/**
 * Compact status dot and pending count for one environment in the Bot switcher, derived from
 * already-loaded thread shells plus optional overview totals for the open environment.
 */
export function resolveBotEnvironmentSwitcherStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly connected?: boolean;
  readonly overviewPendingCount?: number;
  readonly overviewHasDanger?: boolean;
}): BotEnvironmentSwitcherStatus {
  if (input.connected === false) {
    return { tone: "idle", pendingCount: 0 };
  }
  const summary = summarizeBotStatus({
    environmentId: input.environmentId,
    settings: input.settings,
    threads: input.threads,
  });
  let hasFailed = false;
  for (const thread of input.threads) {
    if (
      thread.environmentId !== input.environmentId ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null
    ) {
      continue;
    }
    const liveStatus = thread.source.activityRunStatus ?? thread.source.status;
    if (input.settings.botThreadId !== null && thread.id === input.settings.botThreadId) {
      if (liveStatus === "failed") hasFailed = true;
      continue;
    }
    if (
      isBotSupervisionEligible(thread, input.settings) &&
      isThreadSupervisedByBot(thread.id, input.settings) &&
      liveStatus === "failed"
    ) {
      hasFailed = true;
    }
  }
  const threadPending = summary.pendingSupervisedCount + (summary.botNeedsInput ? 1 : 0);
  const pendingCount =
    input.overviewPendingCount !== undefined
      ? Math.max(input.overviewPendingCount, threadPending)
      : threadPending;
  const hasDanger = input.overviewHasDanger === true || hasFailed;
  const tone: BotEnvironmentSwitcherTone = hasDanger
    ? "danger"
    : pendingCount > 0
      ? "attention"
      : summary.botWorking || summary.workingSupervisedCount > 0
        ? "working"
        : "idle";
  return { tone, pendingCount };
}

export interface LaneContractSummary {
  readonly title: string | null;
  readonly branch: string | null;
  readonly goal: string | null;
  readonly userConstraints: string | null;
  readonly watchdogState: string | null;
}

const SECTION_HEADING = /^##\s+(.+?)\s*$/;
const BULLET_FIELD = /^[-*]\s+([^:]+):\s*(.*)$/;

function readSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = SECTION_HEADING.exec(line);
    if (heading !== null) {
      current = [];
      sections.set(heading[1]!.trim().toLowerCase(), current);
      continue;
    }
    current?.push(line);
  }
  return sections;
}

function sectionText(lines: readonly string[] | undefined): string | null {
  if (lines === undefined) return null;
  const body = lines.join("\n").trim();
  return body.length === 0 || body === "(none)" || body === "- (none)" ? null : body;
}

function bulletField(lines: readonly string[], field: string): string | null {
  const normalized = field.toLowerCase();
  for (const line of lines) {
    const match = BULLET_FIELD.exec(line);
    if (match === null) continue;
    if (match[1]!.trim().toLowerCase() !== normalized) continue;
    const value = match[2]!.trim();
    return value.length === 0 || value === "(none)" ? null : value;
  }
  return null;
}

/**
 * Reads the summary fields of a `lanes/<id>.md` contract without importing a Markdown parser:
 * the server writes `# Bot Lane`, a bullet preamble, then `## Goal` / `## User Constraints` /
 * `## Watchdog State` sections.
 */
export function parseLaneContract(content: string | null | undefined): LaneContractSummary {
  if (content === null || content === undefined) {
    return { title: null, branch: null, goal: null, userConstraints: null, watchdogState: null };
  }
  const heading = /^#\s+Bot Lane:\s*(.+?)\s*$/m.exec(content);
  const preamble = content.split(/^##\s+/m)[0] ?? "";
  const sections = readSections(content);
  return {
    title: heading?.[1]?.trim() || null,
    branch: bulletField(preamble.split(/\r?\n/), "Branch"),
    goal: sectionText(sections.get("goal")),
    userConstraints: sectionText(sections.get("user constraints")),
    watchdogState: sectionText(sections.get("watchdog state")),
  };
}

const LEADING_LIST_MARKER = /^[-*]\s+/;

/**
 * First non-empty line of a contract section as a one-line preview. Markdown list markers are
 * dropped so `## Goal` written as `- Initial prompt: …` reads like a sentence, not a bullet.
 */
export function contractLinePreview(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  for (const line of value.split(/\r?\n/)) {
    const text = line.replace(LEADING_LIST_MARKER, "").trim();
    if (text.length > 0) return text;
  }
  return null;
}

export type WatchdogTone = "healthy" | "attention" | "danger" | "muted";

/** The Bot's own self-check target counts toward attention and open-circuit totals. */
export function withBotTarget(
  botTarget: BotWatchdogTargetSnapshot | null | undefined,
  targets: readonly BotWatchdogTargetSnapshot[],
): readonly BotWatchdogTargetSnapshot[] {
  return botTarget !== null && botTarget !== undefined ? [botTarget, ...targets] : targets;
}

/** Health states collapse into four tones so the UI can paint one dot and one label each. */
export function watchdogTone(status: BotWatchdogHealthStatus | null | undefined): WatchdogTone {
  switch (status) {
    case "circuit_open":
    case "stalled":
      return "danger";
    case "degraded":
    case "awaiting_confirmation":
      return "attention";
    case "muted":
      return "muted";
    case "healthy":
    case "awaiting_input":
    default:
      return "healthy";
  }
}

/** Lower ranks draw attention first; the order is fixed so lists never reshuffle unexpectedly. */
export function watchdogHealthRank(status: BotWatchdogHealthStatus): number {
  switch (status) {
    case "circuit_open":
      return 0;
    case "awaiting_confirmation":
      return 1;
    case "stalled":
      return 2;
    case "degraded":
      return 3;
    case "awaiting_input":
      return 4;
    case "muted":
      return 5;
    case "healthy":
      return 6;
  }
}

export function formatRecoveryCount(recoveryCount: number, maxRecoveryAttempts: number): string {
  return `${recoveryCount}/${maxRecoveryAttempts}`;
}

/** The Bot itself first, then every target by urgency, then by title for a stable order. */
export function rankWatchdogTargets(
  targets: readonly BotWatchdogTargetSnapshot[],
): BotWatchdogTargetSnapshot[] {
  return [...targets].sort((left, right) => {
    if (left.targetKind !== right.targetKind) {
      if (left.targetKind === "bot_router") return -1;
      if (right.targetKind === "bot_router") return 1;
    }
    const rankDelta =
      watchdogHealthRank(left.healthStatus) - watchdogHealthRank(right.healthStatus);
    if (rankDelta !== 0) return rankDelta;
    return left.title.localeCompare(right.title);
  });
}

/** Count of targets that need a person: stalled, degraded, waiting for confirmation, or open. */
export function countWatchdogAttention(targets: readonly BotWatchdogTargetSnapshot[]): number {
  return targets.filter((target) => {
    const tone = watchdogTone(target.healthStatus);
    return tone === "danger" || tone === "attention";
  }).length;
}

export function countOpenCircuits(targets: readonly BotWatchdogTargetSnapshot[]): number {
  return targets.filter((target) => target.circuitState === "open").length;
}

export type BotMissionFleetRowStatus = "danger" | "attention" | "running" | "ready" | "muted";

export interface BotMissionFleetRow {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  /** True when the project is the shared scratch container; surfaces localize its title. */
  readonly projectIsScratch?: boolean;
  readonly branch: string | null;
  readonly status: BotMissionFleetRowStatus;
  readonly lane: BotSupervisionLaneSummary | null;
  readonly laneExists: boolean;
  readonly lastEventSummary: string | null;
  readonly lastEventAt: string | null;
  readonly watchdog: BotWatchdogTargetSnapshot | null;
  readonly circuitOpen: boolean;
  readonly muted: boolean;
  readonly faultSummary: string | null;
  readonly delivery: WorkItemSummary | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly canExpand: boolean;
}

export interface BotMissionFleetModel {
  readonly activeRows: ReadonlyArray<BotMissionFleetRow>;
  readonly pausedRows: ReadonlyArray<
    Pick<EnvironmentThreadShell, "id" | "title" | "projectId"> & {
      readonly projectTitle: string | null;
      readonly projectIsScratch?: boolean;
    }
  >;
  readonly unlinkedDeliveries: ReadonlyArray<WorkItemSummary>;
  readonly todos: ReadonlyArray<WorkItemSummary>;
  readonly summary: {
    readonly total: number;
    readonly running: number;
    readonly attention: number;
    readonly danger: number;
    readonly muted: number;
  };
}

const FLEET_STATUS_RANK: Readonly<Record<BotMissionFleetRowStatus, number>> = {
  danger: 0,
  attention: 1,
  running: 2,
  ready: 3,
  muted: 4,
};

function updatedAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function normalizeIssueUrl(url: string | undefined): string | null {
  if (url === undefined) return null;
  const trimmed = url.trim().replace(/\/+$/, "").toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function workItemThreadIds(item: WorkItemSummary): ReadonlyArray<ThreadId> {
  const sources = (item as { readonly sources?: ReadonlyArray<WorkItemSource> }).sources;
  if (!Array.isArray(sources)) return [];
  return sources.map((source) => source.threadId);
}

function threadIssueMatchKeys(
  thread: Pick<EnvironmentThreadShell, "issues">,
): ReadonlyArray<string> {
  const issues = thread.issues;
  if (!Array.isArray(issues) || issues.length === 0) return [];
  const keys: string[] = [];
  for (const issue of issues) {
    const normalizedUrl = normalizeIssueUrl(issue.url);
    if (normalizedUrl !== null) keys.push(`url:${normalizedUrl}`);
    keys.push(`ref:${issue.tracker}:${issue.key.trim().toLowerCase()}`);
  }
  return keys;
}

function workItemIssueMatchKeys(item: WorkItemSummary): ReadonlyArray<string> {
  if (item.issue === undefined) return [];
  const keys: string[] = [];
  const normalizedUrl = normalizeIssueUrl(item.issue.url);
  if (normalizedUrl !== null) keys.push(`url:${normalizedUrl}`);
  keys.push(`ref:${item.issue.provider}:${item.issue.id.trim().toLowerCase()}`);
  return keys;
}

function watchdogFaultSummary(watchdog: BotWatchdogTargetSnapshot | null): string | null {
  if (watchdog === null) return null;
  const tone = watchdogTone(watchdog.healthStatus);
  if (tone !== "danger" && tone !== "attention") return null;
  return watchdog.lastErrorSummary ?? watchdog.confirmationReason ?? watchdog.tier2Summary ?? null;
}

function resolveFleetRowStatus(input: {
  readonly thread: EnvironmentThreadShell;
  readonly lane: BotSupervisionLaneSummary | null;
  readonly watchdog: BotWatchdogTargetSnapshot | null;
  readonly circuitOpen: boolean;
  readonly muted: boolean;
}): BotMissionFleetRowStatus {
  const { thread, lane, watchdog, circuitOpen, muted } = input;
  const watchdogStatus = watchdog?.healthStatus;
  const laneState = lane === null ? null : resolveBotSupervisionLaneState(lane);
  if (
    circuitOpen ||
    (watchdogStatus !== undefined && watchdogTone(watchdogStatus) === "danger") ||
    laneState === "failed" ||
    thread.source.status === "failed"
  ) {
    return "danger";
  }
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    laneState === "attention" ||
    (watchdogStatus !== undefined && watchdogTone(watchdogStatus) === "attention")
  ) {
    return "attention";
  }
  if (muted) return "muted";
  if (laneState === "running" || isThreadWorking(thread)) return "running";
  return "ready";
}

export function buildBotMissionFleet(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: Pick<
    ServerSettings,
    | "botEnabled"
    | "botThreadId"
    | "botGlobalSupervision"
    | "botExcludedThreadIds"
    | "botWatchedThreadIds"
  >;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly projects: readonly (Pick<EnvironmentProject, "environmentId" | "id" | "title"> & {
    readonly isScratch?: boolean;
  })[];
  readonly lanes: readonly BotSupervisionLaneSummary[];
  readonly watchdogTargets: readonly BotWatchdogTargetSnapshot[];
  readonly workItems: readonly (WorkItemSummary & {
    readonly sources?: ReadonlyArray<WorkItemSource>;
  })[];
  readonly nowMs: number;
}): BotMissionFleetModel {
  const { environmentId, settings, threads, projects, lanes, watchdogTargets, workItems, nowMs } =
    input;

  const projectTitleById = new Map<ProjectId, string>();
  const scratchProjectIds = new Set<ProjectId>();
  for (const project of projects) {
    if (project.environmentId !== environmentId) continue;
    projectTitleById.set(project.id, project.title);
    if (project.isScratch === true) scratchProjectIds.add(project.id);
  }

  const laneByTargetId = new Map<ThreadId, BotSupervisionLaneSummary>();
  for (const lane of lanes) {
    if (!laneByTargetId.has(lane.targetThreadId)) laneByTargetId.set(lane.targetThreadId, lane);
  }
  const watchdogByThreadId = new Map<ThreadId, BotWatchdogTargetSnapshot>();
  for (const target of watchdogTargets) {
    if (!watchdogByThreadId.has(target.threadId)) watchdogByThreadId.set(target.threadId, target);
  }

  const ledger = partitionBotLedgerItems(workItems, { nowMs, includeHistory: false });
  const deliveryByThreadId = new Map<ThreadId, WorkItemSummary>();
  const deliveryByIssueKey = new Map<string, WorkItemSummary>();
  for (const { item } of ledger.activeDeliveries) {
    for (const threadId of workItemThreadIds(item)) {
      if (!deliveryByThreadId.has(threadId)) deliveryByThreadId.set(threadId, item);
    }
    for (const key of workItemIssueMatchKeys(item)) {
      if (!deliveryByIssueKey.has(key)) deliveryByIssueKey.set(key, item);
    }
  }
  const linkedDeliveryIds = new Set<WorkItemSummary["id"]>();

  const activeEntries: Array<{
    readonly row: BotMissionFleetRow;
    readonly updatedAt: string;
  }> = [];
  const pausedEntries: Array<{
    readonly row: BotMissionFleetModel["pausedRows"][number];
    readonly updatedAt: string;
  }> = [];

  for (const thread of threads) {
    if (thread.environmentId !== environmentId) continue;
    if (!isBotSupervisionEligible(thread, settings)) continue;
    const projectTitle = projectTitleById.get(thread.projectId) ?? null;
    const projectIsScratch = scratchProjectIds.has(thread.projectId);
    if (isThreadSupervisedByBot(thread.id, settings)) {
      const lane = laneByTargetId.get(thread.id) ?? null;
      const watchdog = watchdogByThreadId.get(thread.id) ?? null;
      const circuitOpen = watchdog?.circuitState === "open";
      const muted = watchdog?.healthStatus === "muted";
      const faultSummary = watchdogFaultSummary(watchdog);
      const laneExists = lane?.laneExists ?? false;
      const lastEventSummary = lane?.lastEventSummary ?? null;
      let delivery = deliveryByThreadId.get(thread.id) ?? null;
      if (delivery === null) {
        for (const key of threadIssueMatchKeys(thread)) {
          const matched = deliveryByIssueKey.get(key);
          if (matched !== undefined) {
            delivery = matched;
            break;
          }
        }
      }
      if (delivery !== null) linkedDeliveryIds.add(delivery.id);
      activeEntries.push({
        updatedAt: thread.updatedAt,
        row: {
          threadId: thread.id,
          title: thread.title,
          projectId: thread.projectId,
          projectTitle,
          projectIsScratch,
          branch: thread.branch,
          status: resolveFleetRowStatus({ thread, lane, watchdog, circuitOpen, muted }),
          lane,
          laneExists,
          lastEventSummary,
          lastEventAt: lane?.lastEventAt ?? null,
          watchdog,
          circuitOpen,
          muted,
          faultSummary,
          delivery,
          pullRequests: thread.pullRequests,
          canExpand:
            circuitOpen ||
            laneExists ||
            faultSummary !== null ||
            lastEventSummary !== null ||
            muted,
        },
      });
      continue;
    }
    if (settings.botExcludedThreadIds.includes(thread.id)) {
      pausedEntries.push({
        updatedAt: thread.updatedAt,
        row: {
          id: thread.id,
          title: thread.title,
          projectId: thread.projectId,
          projectTitle,
          projectIsScratch,
        },
      });
    }
  }

  activeEntries.sort(
    (left, right) =>
      FLEET_STATUS_RANK[left.row.status] - FLEET_STATUS_RANK[right.row.status] ||
      updatedAtMs(right.updatedAt) - updatedAtMs(left.updatedAt) ||
      left.row.title.localeCompare(right.row.title),
  );
  pausedEntries.sort(
    (left, right) =>
      updatedAtMs(right.updatedAt) - updatedAtMs(left.updatedAt) ||
      left.row.title.localeCompare(right.row.title),
  );

  const activeRows = activeEntries.map((entry) => entry.row);
  const unlinkedDeliveries = ledger.activeDeliveries
    .map((entry) => entry.item)
    .filter((item) => !linkedDeliveryIds.has(item.id));

  let running = 0;
  let attention = 0;
  let danger = 0;
  let mutedCount = 0;
  for (const row of activeRows) {
    switch (row.status) {
      case "danger":
        danger += 1;
        break;
      case "attention":
        attention += 1;
        break;
      case "running":
        running += 1;
        break;
      case "muted":
        mutedCount += 1;
        break;
      case "ready":
        break;
    }
  }

  return {
    activeRows,
    pausedRows: pausedEntries.map((entry) => entry.row),
    unlinkedDeliveries,
    todos: ledger.todos,
    summary: { total: activeRows.length, running, attention, danger, muted: mutedCount },
  };
}
