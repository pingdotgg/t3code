import {
  buildBotSupervisionPatch,
  contractLinePreview,
  countOpenCircuits,
  countWatchdogAttention,
  filterNonBotProjects,
  isBotSupervisionEligible,
  isBotSupervisionThreadEligible,
  isBotThread,
  isThreadSupervisedByBot,
  parseLaneContract,
  rankWatchdogTargets,
  summarizeBotStatus,
  watchdogTone,
  withBotTarget,
  type BotStatusSummary,
  type BotSupervisionThread,
  type LaneContractSummary,
  type WatchdogTone,
} from "@t3tools/client-runtime/bot";
import {
  rankBotRouterInboxItems,
  resolveBotSupervisionLaneState,
  type BotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_BOT_ICON,
  type BotIconId,
  type BotRouterInboxItem,
  type BotSupervisionLaneSummary,
  type EnvironmentId,
  type ServerSettings,
  type WechatState,
} from "@t3tools/contracts";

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

/** Compact age for cards and health checks: `45s`, `2m`, `3h`, `4d`. */
export function formatMobileCompactAge(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (iso === null || iso === undefined || iso === "") return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  const seconds = Math.max(0, Math.floor((nowMs - parsed) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export type MobileLaneContractSummary = LaneContractSummary;
export const parseMobileLaneContract = parseLaneContract;

export const mobileContractLinePreview = contractLinePreview;
export const withMobileBotTarget = withBotTarget;

export type MobileWatchdogTone = WatchdogTone;
export const mobileWatchdogTone = watchdogTone;

export const rankMobileWatchdogTargets = rankWatchdogTargets;
export const countMobileWatchdogAttention = countWatchdogAttention;
export const countMobileOpenCircuits = countOpenCircuits;

export function rankMobileInboxItems(items: readonly BotRouterInboxItem[]): BotRouterInboxItem[] {
  return rankBotRouterInboxItems(items);
}

export type MobileBotStatus = BotStatusSummary;
export const summarizeMobileBotStatus = summarizeBotStatus;

export type MobileBotSupervisionThread = BotSupervisionThread;
export const isMobileBotSupervisionThreadEligible = isBotSupervisionThreadEligible;
export const isMobileBotSupervisionEligible = isBotSupervisionEligible;
export const isMobileThreadSupervisedByBot = isThreadSupervisedByBot;
export const buildMobileBotSupervisionPatch = buildBotSupervisionPatch;
export const isMobileBotThread = isBotThread;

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
  return filterNonBotProjects(projects, threads, serverConfigs);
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
