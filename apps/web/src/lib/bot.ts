import {
  resolveBotSupervisionLaneState,
  type BotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import {
  buildBotSupervisionPatch,
  collectBotProjectKeys,
  filterNonBotProjects,
  isBotStandaloneProject,
  isBotSupervisionEligible,
  isBotThread,
  isThreadSupervisedByBot,
  summarizeBotStatus,
  type BotIndicatorState,
  type BotStatusSummary,
  type BotSupervisionThread,
  type BotSupervisionUpdateDeps,
  type BotSupervisionUpdateResult,
  type BotSupervisionUpdates,
  type LaneContractSummary,
  type WatchdogTone,
} from "@t3tools/client-runtime/bot";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  type BotSupervisionLaneSummary,
  type EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";

export {
  buildBotSupervisionPatch,
  collectBotProjectKeys,
  filterNonBotProjects,
  isBotStandaloneProject,
  isBotSupervisionEligible,
  isBotThread,
  isThreadSupervisedByBot,
  summarizeBotStatus,
  type BotIndicatorState,
  type BotStatusSummary,
  type BotSupervisionThread,
  type BotSupervisionUpdateDeps,
  type BotSupervisionUpdateResult,
  type BotSupervisionUpdates,
  type LaneContractSummary,
  type WatchdogTone,
};

export interface BotEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
}

export function listBotTargets(input: {
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>;
}): BotEnvironmentTarget[] {
  const targets: BotEnvironmentTarget[] = [];
  for (const environmentId of input.connectedEnvironmentIds) {
    const settings = input.serverConfigs.get(environmentId)?.settings;
    if (settings?.botEnabled === true) {
      targets.push({ environmentId, settings });
    }
  }
  return targets;
}

export function resolveBotTarget(input: {
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly strictPreferred?: boolean;
}): BotEnvironmentTarget | null {
  const { connectedEnvironmentIds, serverConfigs, preferredEnvironmentId, strictPreferred } = input;
  const resolveEnvironment = (environmentId: EnvironmentId): BotEnvironmentTarget | null => {
    if (!connectedEnvironmentIds.includes(environmentId)) return null;
    const settings = serverConfigs.get(environmentId)?.settings;
    if (settings?.botEnabled !== true) return null;
    return { environmentId, settings };
  };

  if (strictPreferred && preferredEnvironmentId !== null) {
    return resolveEnvironment(preferredEnvironmentId);
  }
  if (preferredEnvironmentId !== null) {
    const preferred = resolveEnvironment(preferredEnvironmentId);
    if (preferred !== null) return preferred;
  }
  for (const environmentId of connectedEnvironmentIds) {
    const candidate = resolveEnvironment(environmentId);
    if (candidate !== null) return candidate;
  }
  return null;
}

export interface BotSupervisedThreadsView {
  readonly supervised: ReadonlyArray<EnvironmentThreadShell>;
  readonly paused: ReadonlyArray<EnvironmentThreadShell>;
}

function supervisedPriorityTier(thread: EnvironmentThreadShell): number {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return 0;
  if (isThreadWorking(thread)) return 1;
  if (thread.source.status === "failed") return 2;
  if (thread.pullRequests.some((pr) => pr.watch != null)) return 3;
  return 4;
}

export function selectBotSupervisedThreads(input: {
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
  readonly delegatedUnderParent?: ReadonlySet<string>;
}): BotSupervisedThreadsView {
  const { environmentId, settings, threads, delegatedUnderParent } = input;
  const supervised: EnvironmentThreadShell[] = [];
  const paused: EnvironmentThreadShell[] = [];
  // Only list what the ordinary thread lists show: not archived, not nested under a listed
  // parent, and not a departed handoff copy whose continuation is also listed. Do not scope by
  // environment here: a cross-environment handoff continuation lives elsewhere, so filtering it
  // out first would hide the local departed copy's continuation and leave the copy listed.
  const visibleThreads = filterVisibleThreadListThreads(threads, { delegatedUnderParent });

  for (const thread of visibleThreads) {
    if (thread.environmentId !== environmentId) continue;
    // Eligibility already excludes settled threads through `isSettledThread`, the same helper the
    // action menus use, so both paths agree on what supervision may observe.
    if (!isBotSupervisionEligible(thread, settings)) continue;
    if (isThreadSupervisedByBot(thread.id, settings)) {
      supervised.push(thread);
    } else if (settings.botExcludedThreadIds.includes(thread.id)) {
      paused.push(thread);
    }
  }

  const byUpdatedDesc = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
    Date.parse(right.updatedAt) - Date.parse(left.updatedAt);

  supervised.sort(
    (left, right) =>
      supervisedPriorityTier(left) - supervisedPriorityTier(right) || byUpdatedDesc(left, right),
  );
  paused.sort(byUpdatedDesc);

  return { supervised, paused };
}

export function resolveBotIndicatorState(status: BotStatusSummary): BotIndicatorState {
  if (status.botNeedsInput || status.pendingSupervisedCount > 0) return "attention";
  if (status.botWorking || status.workingSupervisedCount > 0) return "working";
  return "idle";
}

const BOT_LANE_DOT_CLASS: Readonly<Record<BotSupervisionLaneState, string>> = {
  failed: "bg-destructive",
  attention: "bg-warning",
  running: "bg-success",
  idle: "bg-muted-foreground/50",
};

export function botLaneDotClass(lane: BotSupervisionLaneSummary): string {
  return BOT_LANE_DOT_CLASS[resolveBotSupervisionLaneState(lane)];
}
