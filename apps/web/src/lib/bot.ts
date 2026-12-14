import {
  resolveBotSupervisionLaneState,
  type BotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  isListedThreadLineage,
  type BotSupervisionLaneSummary,
  type EnvironmentId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";

export interface BotEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
}

export interface BotStatusSummary {
  readonly botThread: EnvironmentThreadShell | null;
  readonly botNeedsInput: boolean;
  readonly botWorking: boolean;
  readonly pendingSupervisedCount: number;
  readonly workingSupervisedCount: number;
}

export type BotIndicatorState = "idle" | "working" | "attention";

const LEGACY_BOT_WORKSPACE_ROOT_PATTERN = /(?:^|[/\\])bot[/\\]?$/i;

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
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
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
  project: Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot"> & {
    readonly isScratch?: boolean;
  },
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

export function filterNonBotProjects<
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

/** A settled thread has ended its work; supervision would never observe anything again. */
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
function isBotSupervisionThreadEligible(thread: BotSupervisionThread): boolean {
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
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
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
    } else if (settings.botGlobalSupervision && settings.botExcludedThreadIds.includes(thread.id)) {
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

export const BOT_LANE_DOT_CLASS: Readonly<Record<BotSupervisionLaneState, string>> = {
  failed: "bg-destructive",
  attention: "bg-warning",
  running: "bg-success",
  idle: "bg-muted-foreground/50",
};

export function botLaneDotClass(lane: BotSupervisionLaneSummary): string {
  return BOT_LANE_DOT_CLASS[resolveBotSupervisionLaneState(lane)];
}
