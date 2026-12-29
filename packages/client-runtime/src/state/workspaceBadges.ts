import { resolveThreadListRowStatus, type ThreadListRowStatusInput } from "./threadStatus.ts";

export function threadNeedsAttention(
  thread: ThreadListRowStatusInput & { readonly archivedAt: string | null },
) {
  if (thread.archivedAt !== null) return false;
  const status = resolveThreadListRowStatus(thread);
  return status === "approval" || status === "failed";
}

export function pingUnreadCount(
  channels: readonly {
    readonly unreadCount?: number | undefined;
    readonly mentionCount?: number | undefined;
  }[],
) {
  // A mention can already be included in the conversation's unread count.
  return channels.reduce(
    (total, channel) => total + Math.max(channel.unreadCount ?? 0, channel.mentionCount ?? 0),
    0,
  );
}

export function workspaceBadges<Place extends string>(
  visible: readonly Place[],
  counts: Partial<Record<Place, number>>,
) {
  const badges: Partial<Record<Place, number>> = {};
  let total = 0;
  for (const place of visible) {
    const count = counts[place] ?? 0;
    if (count > 0) {
      badges[place] = count;
      total += count;
    }
  }
  return { badges, total };
}
