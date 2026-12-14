import {
  rankBotRouterInboxItems,
  resolveBotSupervisionLaneState,
  type BotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  DEFAULT_BOT_ICON,
  isListedThreadLineage,
  type BotIconId,
  type BotRouterInboxItem,
  type BotSupervisionLaneSummary,
  type BotWatchdogHealthStatus,
  type BotWatchdogTargetSnapshot,
  type EnvironmentId,
  type ServerSettings,
  type ThreadId,
  type WechatState,
} from "@t3tools/contracts";

import { scopedProjectKey } from "../../lib/scopedEntities";

/** A connected environment with Bot enabled, as the Bot page and bottom tab render it. */
export interface ActiveBotTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: ServerSettings;
}

export interface BotEnvironmentSnapshot {
  readonly present: boolean;
  readonly connectionState: string | null;
  readonly config:
    | {
        readonly environment: { readonly label: string };
        readonly settings: ServerSettings;
      }
    | undefined;
}

/**
 * Keeps an open Bot screen anchored to its displayed environment across reconnects, transient
 * config reloads, or another host coming online. Switches only on explicit selection changes or
 * when the pinned environment is removed or disables Bot while connected.
 */
export function reconcilePinnedBotTarget(input: {
  readonly pinned: ActiveBotTarget | null;
  readonly pinnedEnvironment: BotEnvironmentSnapshot | null;
  readonly activeTarget: ActiveBotTarget | null;
  readonly explicitTarget: ActiveBotTarget | null;
  readonly selectionChanged: boolean;
}): ActiveBotTarget | null {
  if (input.selectionChanged) {
    return input.explicitTarget ?? input.activeTarget;
  }
  if (input.pinned === null) {
    return input.activeTarget;
  }
  const snapshot = input.pinnedEnvironment;
  if (snapshot !== null) {
    if (!snapshot.present) {
      return input.activeTarget;
    }
    if (
      snapshot.connectionState === "connected" &&
      snapshot.config !== undefined &&
      snapshot.config.settings.botEnabled !== true
    ) {
      return input.activeTarget;
    }
    if (snapshot.config !== undefined && snapshot.config.settings.botEnabled === true) {
      if (
        snapshot.config.environment.label === input.pinned.label &&
        snapshot.config.settings === input.pinned.settings
      ) {
        return input.pinned;
      }
      return {
        environmentId: input.pinned.environmentId,
        label: snapshot.config.environment.label,
        settings: snapshot.config.settings,
      };
    }
  }
  return input.pinned;
}

export type BotSymbolName =
  | "cat"
  | "dog"
  | "hare"
  | "bird"
  | "pawprint"
  | "tortoise"
  | "fish"
  | "robot";

export const BOT_SYMBOL_BY_ICON: Readonly<Record<BotIconId, BotSymbolName>> = {
  cat: "cat",
  paw: "pawprint",
  dog: "dog",
  rabbit: "hare",
  bird: "bird",
  squirrel: "pawprint",
  turtle: "tortoise",
  fish: "fish",
  bot: "robot",
};

export function botSymbolName(icon: BotIconId | null | undefined): BotSymbolName {
  if (!icon) return BOT_SYMBOL_BY_ICON[DEFAULT_BOT_ICON];
  return BOT_SYMBOL_BY_ICON[icon] ?? BOT_SYMBOL_BY_ICON[DEFAULT_BOT_ICON];
}

/** Native iOS UITabBarItem requires a built-in SF Symbol name (custom Tabler "robot" has no SF Symbol). */
export function botNativeIosSfSymbol(icon: BotIconId | null | undefined): string {
  const symbol = botSymbolName(icon);
  return symbol === "robot" ? "cpu" : symbol;
}

export type MobileWechatStatus =
  | "paused"
  | "not-bound"
  | "connected"
  | "awaiting-activation"
  | "offline";

/** What the Bot app bar shows for WeChat: nothing, a pairing entry, or the connection state. */
export type MobileWechatHeader =
  | { readonly kind: "hidden" }
  | { readonly kind: "connect" }
  | { readonly kind: "status"; readonly status: MobileWechatStatus };

export function mobileWechatHeader(input: {
  readonly wechatEnabled: boolean;
  readonly canMutateWechat: boolean;
  readonly boundToBot: boolean;
  readonly state:
    | Pick<WechatState, "botId" | "enabled" | "activated" | "status">
    | null
    | undefined;
}): MobileWechatHeader {
  if (!input.wechatEnabled || !input.canMutateWechat) return { kind: "hidden" };
  const state = input.state;
  if (!state?.botId) return { kind: "connect" };
  if (!state.enabled) return { kind: "status", status: "paused" };
  if (!input.boundToBot) return { kind: "status", status: "not-bound" };
  if (state.status === "connected" && state.activated) {
    return { kind: "status", status: "connected" };
  }
  if (!state.activated) return { kind: "status", status: "awaiting-activation" };
  return { kind: "status", status: "offline" };
}

// oxlint-disable-next-line t3code/no-em-dash-copy -- A dash is the conventional empty-value placeholder, not prose.
const EMPTY_VALUE = "—";

/** Compact token counts for the mobile Router summary: `18.4k / 200k`, or the empty placeholder. */
export function formatMobileTokenUsage(
  used: number | null | undefined,
  total: number | null | undefined,
): string {
  const format = (value: number | null | undefined): string => {
    if (value === null || value === undefined || !Number.isFinite(value) || value < 0)
      return EMPTY_VALUE;
    if (value < 1_000) return String(Math.round(value));
    if (value < 1_000_000) {
      const scaled = value / 1_000;
      const text = scaled.toFixed(scaled >= 100 ? 0 : 1);
      return `${text.endsWith(".0") ? text.slice(0, -2) : text}k`;
    }
    const scaled = value / 1_000_000;
    const text = scaled.toFixed(scaled >= 100 ? 0 : 1);
    return `${text.endsWith(".0") ? text.slice(0, -2) : text}M`;
  };
  if (total === null || total === undefined || total <= 0) {
    return used === null || used === undefined ? EMPTY_VALUE : format(used);
  }
  return `${format(used ?? 0)} / ${format(total)}`;
}

export function mobileContextUsagePercent(
  used: number | null | undefined,
  total: number | null | undefined,
): number {
  if (used === null || used === undefined || total === null || total === undefined || total <= 0) {
    return 0;
  }
  const percent = (used / total) * 100;
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

export interface MobileLaneContractSummary {
  readonly title: string | null;
  readonly branch: string | null;
  readonly goal: string | null;
  readonly userConstraints: string | null;
  readonly watchdogState: string | null;
}

function mobileSection(sections: ReadonlyMap<string, string>, name: string): string | null {
  const body = sections.get(name)?.trim();
  return body === undefined || body.length === 0 || body === "(none)" || body === "- (none)"
    ? null
    : body;
}

/** Reads the summary fields of a `lanes/<id>.md` contract on the phone. */
export function parseMobileLaneContract(
  content: string | null | undefined,
): MobileLaneContractSummary {
  if (content === null || content === undefined) {
    return { title: null, branch: null, goal: null, userConstraints: null, watchdogState: null };
  }
  const sections = new Map<string, string>();
  let current: string | null = null;
  const preamble: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      current = heading[1]!.trim().toLowerCase();
      sections.set(current, "");
      continue;
    }
    if (current === null) preamble.push(line);
    else sections.set(current, `${sections.get(current) ?? ""}${line}\n`);
  }
  const title = /^#\s+Bot Lane:\s*(.+?)\s*$/m.exec(content)?.[1]?.trim() || null;
  const branch =
    preamble
      .map((line) => /^[-*]\s+Branch:\s*(.*)$/i.exec(line)?.[1]?.trim())
      .find((value) => value !== undefined && value.length > 0 && value !== "(none)") ?? null;
  return {
    title,
    branch,
    goal: mobileSection(sections, "goal"),
    userConstraints: mobileSection(sections, "user constraints"),
    watchdogState: mobileSection(sections, "watchdog state"),
  };
}

export type MobileWatchdogTone = "healthy" | "attention" | "danger" | "muted";

/** The Bot's own self-check target counts toward attention and open-circuit totals. */
export function withMobileBotTarget(
  botTarget: BotWatchdogTargetSnapshot | null | undefined,
  targets: readonly BotWatchdogTargetSnapshot[],
): readonly BotWatchdogTargetSnapshot[] {
  return botTarget !== null && botTarget !== undefined ? [botTarget, ...targets] : targets;
}

const MOBILE_LEADING_LIST_MARKER = /^[-*]\s+/;

/** First non-empty contract line without a leading Markdown list marker. */
export function mobileContractLinePreview(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  for (const line of value.split(/\r?\n/)) {
    const text = line.replace(MOBILE_LEADING_LIST_MARKER, "").trim();
    if (text.length > 0) return text;
  }
  return null;
}

export function mobileWatchdogTone(
  status: BotWatchdogHealthStatus | null | undefined,
): MobileWatchdogTone {
  switch (status) {
    case "circuit_open":
    case "stalled":
      return "danger";
    case "degraded":
    case "awaiting_confirmation":
      return "attention";
    case "muted":
      return "muted";
    default:
      return "healthy";
  }
}

function mobileWatchdogRank(status: BotWatchdogHealthStatus): number {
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

/** The Bot itself first, then urgent targets, then titles. */
export function rankMobileWatchdogTargets(
  targets: readonly BotWatchdogTargetSnapshot[],
): BotWatchdogTargetSnapshot[] {
  return [...targets].sort((left, right) => {
    if (left.targetKind !== right.targetKind) {
      if (left.targetKind === "bot_router") return -1;
      if (right.targetKind === "bot_router") return 1;
    }
    const delta = mobileWatchdogRank(left.healthStatus) - mobileWatchdogRank(right.healthStatus);
    return delta !== 0 ? delta : left.title.localeCompare(right.title);
  });
}

export function countMobileWatchdogAttention(
  targets: readonly BotWatchdogTargetSnapshot[],
): number {
  return targets.filter((target) => {
    const tone = mobileWatchdogTone(target.healthStatus);
    return tone === "danger" || tone === "attention";
  }).length;
}

export function countMobileOpenCircuits(targets: readonly BotWatchdogTargetSnapshot[]): number {
  return targets.filter((target) => target.circuitState === "open").length;
}

export function rankMobileInboxItems(items: readonly BotRouterInboxItem[]): BotRouterInboxItem[] {
  return rankBotRouterInboxItems(items);
}

export interface MobileBotStatus {
  readonly botThread: EnvironmentThreadShell | null;
  readonly botNeedsInput: boolean;
  readonly botWorking: boolean;
  readonly pendingSupervisedCount: number;
  readonly workingSupervisedCount: number;
}

export function isMobileBotThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedAt">,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): boolean {
  if (thread.archivedAt !== null) return false;
  const settings = serverConfigs.get(thread.environmentId)?.settings;
  // Keep the bot's own thread hidden even after the switch is turned off; otherwise the internal
  // `bot:` thread leaks into the normal phone thread list.
  return settings?.botThreadId === thread.id || thread.id.startsWith("bot:");
}

/** The fields that decide whether a thread can be handed to the Bot at all. */
export type MobileBotSupervisionThread = Pick<
  EnvironmentThreadShell,
  "id" | "archivedAt" | "lineage" | "handoff" | "settledOverride" | "settledAt"
>;

/** A settled thread has ended its work; supervision would never observe anything again. */
function isMobileSettledThread(
  thread: Pick<EnvironmentThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  );
}

/**
 * Structural eligibility, independent of the environment's Bot switch, so lists and the header
 * agree with the web client about `bot:` leftovers, unlisted lineages, moved copies and ended
 * threads.
 */
export function isMobileBotSupervisionThreadEligible(thread: MobileBotSupervisionThread): boolean {
  if (thread.id.startsWith("bot:")) return false;
  return (
    thread.archivedAt === null &&
    isListedThreadLineage(thread.lineage) &&
    !threadHandoffClosesComposer(thread.handoff) &&
    !isMobileSettledThread(thread)
  );
}

export function isMobileBotSupervisionEligible(
  thread: MobileBotSupervisionThread,
  settings: Pick<ServerSettings, "botEnabled" | "botThreadId">,
): boolean {
  return (
    settings.botEnabled === true &&
    settings.botThreadId !== thread.id &&
    isMobileBotSupervisionThreadEligible(thread)
  );
}

export function isMobileThreadSupervisedByBot(
  threadId: ThreadId,
  settings: Pick<
    ServerSettings,
    "botGlobalSupervision" | "botExcludedThreadIds" | "botWatchedThreadIds"
  >,
): boolean {
  if (settings.botExcludedThreadIds.includes(threadId)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(threadId);
}

export function buildMobileBotSupervisionPatch(
  settings: Pick<
    ServerSettings,
    "botGlobalSupervision" | "botExcludedThreadIds" | "botWatchedThreadIds"
  >,
  threadId: ThreadId,
  action: "pause" | "resume",
): Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds"> {
  if (action === "pause") {
    const botWatchedThreadIds = settings.botWatchedThreadIds.filter((id) => id !== threadId);
    const botExcludedThreadIds = settings.botGlobalSupervision
      ? settings.botExcludedThreadIds.includes(threadId)
        ? [...settings.botExcludedThreadIds]
        : [...settings.botExcludedThreadIds, threadId]
      : [...settings.botExcludedThreadIds];
    return { botExcludedThreadIds, botWatchedThreadIds };
  }
  const botExcludedThreadIds = settings.botExcludedThreadIds.filter((id) => id !== threadId);
  const botWatchedThreadIds = settings.botWatchedThreadIds.includes(threadId)
    ? [...settings.botWatchedThreadIds]
    : [...settings.botWatchedThreadIds, threadId];
  return { botExcludedThreadIds, botWatchedThreadIds };
}

/** The workspace directory the server gives a project that exists only to host the bot. */
const BOT_WORKSPACE_ROOT = /(?:^|[/\\])bot[/\\]?$/i;

export function filterMobileNonBotProjects<
  P extends Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot"> & {
    readonly isScratch?: boolean;
  },
>(
  projects: readonly P[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): P[] {
  const botProjectKeys = new Set<string>();
  const nonBotProjectKeys = new Set<string>();
  for (const thread of threads) {
    if (isMobileBotThread(thread, serverConfigs)) {
      botProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    } else if (thread.archivedAt === null) {
      nonBotProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    }
  }
  return projects.filter((project) => {
    const key = scopedProjectKey(project.environmentId, project.id);
    if (nonBotProjectKeys.has(key)) return true;
    if (botProjectKeys.has(key)) return false;
    // The bot's fallback project can outlive its thread snapshot; hide it by path as well.
    return !BOT_WORKSPACE_ROOT.test(project.workspaceRoot);
  });
}

export function summarizeMobileBotStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly threads: readonly EnvironmentThreadShell[];
}): MobileBotStatus {
  const { environmentId, settings, threads } = input;
  let botThread: EnvironmentThreadShell | null = null;
  let pendingSupervisedCount = 0;
  let workingSupervisedCount = 0;

  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    if (settings.botThreadId !== null && thread.id === settings.botThreadId) {
      botThread = thread;
      continue;
    }
    if (
      !isMobileBotSupervisionThreadEligible(thread) ||
      settings.botExcludedThreadIds.includes(thread.id)
    ) {
      continue;
    }
    const supervised =
      settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id);
    if (!supervised) continue;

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

export const BOT_LANE_DOT_CLASS: Readonly<Record<BotSupervisionLaneState, string>> = {
  failed: "bg-danger-foreground",
  attention: "bg-warning-foreground",
  running: "bg-adaptive-emerald-600-400",
  idle: "bg-foreground-muted/50",
};

export function botLaneDotClass(lane: BotSupervisionLaneSummary): string {
  return BOT_LANE_DOT_CLASS[resolveBotSupervisionLaneState(lane)];
}
