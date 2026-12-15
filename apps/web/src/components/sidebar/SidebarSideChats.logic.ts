import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { hasUnseenRunFailure } from "@t3tools/client-runtime/state/thread-settled";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ThreadId } from "@t3tools/contracts";

import {
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";

export interface SidebarSideChatItem {
  readonly thread: EnvironmentThreadShell;
  readonly threadKey: string;
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isSelected: boolean;
  readonly isAttention: boolean;
}

export interface SidebarSideChatPartition {
  readonly visible: ReadonlyArray<SidebarSideChatItem>;
  readonly olderCount: number;
  readonly showDisclosure: boolean;
}

/**
 * Side chats start with `lastVisitedAt: null`, so a completion that lands before anyone opens
 * the side chat still counts as unread (unlike imported/older listed threads).
 */
export function hasUnseenSideChatCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun"> & {
    readonly lastVisitedAt?: string | null | undefined;
  },
): boolean {
  const run = thread.latestRun;
  if (!run?.completedAt) return false;
  if (run.status === "interrupted" || run.status === "cancelled") return false;
  const completedAt = Date.parse(run.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return true;
  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

/**
 * Checks underlying active/attention work independently of transient connection status so a
 * running side chat stays visible during brief disconnects or reconnects.
 */
function hasActiveSideChatWork(
  thread: EnvironmentThreadShell,
  lastVisitedAt: string | undefined,
): boolean {
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest !== null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    thread.remoteWorking
  ) {
    return true;
  }
  if (
    thread.runtime !== null &&
    (["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status) ||
      (thread.runtime.status === "idle" &&
        backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])))
  ) {
    return true;
  }
  if (thread.runtime?.status === "failed") {
    if (thread.runtime.lastErrorClass === "usage_limit") return true;
    if (thread.latestRun?.status !== "failed") return true;
    return hasUnseenRunFailure({ latestRun: thread.latestRun, lastVisitedAt });
  }
  return false;
}

function stableSideChatSortKey(thread: EnvironmentThreadShell): number {
  const timestamp = thread.latestRun?.requestedAt ?? thread.createdAt;
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function partitionSidebarSideChats(
  sideChats: ReadonlyArray<EnvironmentThreadShell>,
  options: {
    readonly localLastVisitedAtByKey: Readonly<Record<string, string>>;
    readonly routeThreadKey: string | null;
    readonly activeRightPanelThreadId: ThreadId | null;
    readonly allowOlderDisclosure: boolean;
    readonly expanded: boolean;
  },
): SidebarSideChatPartition {
  if (sideChats.length === 0) {
    return { visible: [], olderCount: 0, showDisclosure: false };
  }

  const ordered = [...sideChats]
    .filter((thread) => thread.archivedAt === null && thread.deletedAt === null)
    .toSorted(
      (left, right) =>
        stableSideChatSortKey(right) - stableSideChatSortKey(left) ||
        right.id.localeCompare(left.id),
    );

  const attentionOrSelected: SidebarSideChatItem[] = [];
  const older: SidebarSideChatItem[] = [];

  for (const thread of ordered) {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      options.localLastVisitedAtByKey[threadKey],
    );
    const withVisit = { ...thread, lastVisitedAt };
    const status = resolveThreadListRowStatus(withVisit);
    const isUnread =
      status === "ready" &&
      hasUnseenSideChatCompletion({ latestRun: thread.latestRun, lastVisitedAt });
    const isSelected =
      options.routeThreadKey === threadKey || options.activeRightPanelThreadId === thread.id;
    const isAttention = hasActiveSideChatWork(thread, lastVisitedAt);
    const item: SidebarSideChatItem = {
      thread,
      threadKey,
      status,
      isUnread,
      isSelected,
      isAttention,
    };
    if (isAttention || isUnread || isSelected) {
      attentionOrSelected.push(item);
    } else {
      older.push(item);
    }
  }

  const showDisclosure = options.allowOlderDisclosure && older.length > 0;
  const visible =
    showDisclosure && options.expanded ? [...attentionOrSelected, ...older] : attentionOrSelected;

  return {
    visible,
    olderCount: older.length,
    showDisclosure,
  };
}
