import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { resolveBackgroundThreadRunStatus } from "../backgroundThreadAnnouncement";
import {
  isSnoozedForNotification,
  type ThreadNotificationKind,
} from "../ThreadNotificationCoordinator.logic";
import { collectTvMissionActivity } from "./tvMissionActivity";

export interface TvTaskAlert {
  readonly key: string;
  readonly kind: ThreadNotificationKind;
  readonly thread: EnvironmentThreadShell;
}

interface MissionObservation {
  readonly worked: boolean;
  readonly activeHosts: ReadonlySet<EnvironmentId>;
  readonly approvals: ReadonlySet<string>;
}

export type TvTaskAlertMemory = ReadonlyMap<string, MissionObservation>;

export function nextTvTaskAlerts(
  previous: TvTaskAlertMemory,
  threads: readonly EnvironmentThreadShell[],
  liveHosts: ReadonlySet<EnvironmentId>,
  now: number,
) {
  const memory = new Map<string, MissionObservation>();
  const alerts: TvTaskAlert[] = [];
  for (const { shell, key, active, working, activeChildren } of collectTvMissionActivity(threads)) {
    if (!liveHosts.has(shell.environmentId)) continue;
    const before = previous.get(key);
    const approvals = new Set<string>();
    const activeHosts = new Set(activeChildren.map((child) => child.environmentId));
    let approval: EnvironmentThreadShell | null = null;
    for (const thread of [shell, ...activeChildren]) {
      if (!thread.hasPendingApprovals) continue;
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const requestId = thread.source.pendingRuntimeRequest?.id ?? thread.latestRun?.runId ?? "";
      const approvalKey = JSON.stringify([scopedThreadKey(ref), requestId]);
      approvals.add(approvalKey);
      if (before && !before.approvals.has(approvalKey) && liveHosts.has(thread.environmentId)) {
        approval ??= thread;
      }
    }
    memory.set(key, {
      worked: working || (active && before?.worked === true),
      activeHosts,
      approvals,
    });
    if (before === undefined) continue;
    if (approval && !isSnoozedForNotification(shell, null, now)) {
      alerts.push({ key, kind: "input", thread: approval });
    } else if (
      before.worked &&
      !active &&
      [...before.activeHosts].every((id) => liveHosts.has(id)) &&
      resolveBackgroundThreadRunStatus(shell) === "completed" &&
      !isSnoozedForNotification(
        shell,
        shell.latestRun?.completedAt ? Date.parse(shell.latestRun.completedAt) : null,
        now,
      )
    ) {
      alerts.push({ key, kind: "completion", thread: shell });
    }
  }
  return { memory, alerts };
}
