import {
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  threadIssueKeysEqual,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type ThreadRecord = OrchestrationV2ThreadProjection["thread"];

/** apps/server thread.snooze: re-snoozing acknowledges the latest wake even at the same time. */
export const snoozedThreadRecord = (
  thread: ThreadRecord,
  snoozedUntil: DateTime.Utc | null,
  now: DateTime.Utc,
): ThreadRecord => ({
  ...thread,
  snoozedUntil,
  limitRecovery: thread.limitRecovery ? { ...thread.limitRecovery, snooze: false } : null,
  snoozedAt: now,
  updatedAt: now,
});

/** apps/server thread.unsnooze: a thread already awake keeps its last wake and its time. */
export const unsnoozedThreadRecord = (thread: ThreadRecord, now: DateTime.Utc): ThreadRecord => {
  const alreadyAwake = thread.snoozedUntil == null;
  return {
    ...thread,
    snoozedUntil: null,
    snoozedAt: null,
    lastSnoozeWakeAt: alreadyAwake ? thread.lastSnoozeWakeAt : now,
    updatedAt: alreadyAwake ? thread.updatedAt : now,
  };
};

/** apps/server thread.settle: settling again keeps the first settle time. */
export const settledThreadRecord = (
  thread: ThreadRecord,
  settledAt: DateTime.Utc | undefined,
  now: DateTime.Utc,
): ThreadRecord => {
  const wasPinned = thread.pinnedAt != null;
  const alreadySettled =
    thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
  return {
    ...thread,
    settledOverride: "settled",
    settledAt: alreadySettled ? thread.settledAt : (settledAt ?? now),
    // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
    limitRecovery: thread.limitRecovery
      ? { ...thread.limitRecovery, autoResume: false, snooze: false }
      : thread.limitRecovery,
    pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
    // A settled group origin keeps anchoring its group by its reopen time, unless a later
    // drag placed it instead: then the reopen time would lift the group above that drop.
    unsettledAt: thread.activeOrderKey == null ? (thread.unsettledAt ?? null) : null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    activeOrderAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    updatedAt:
      alreadySettled && thread.snoozedUntil == null && thread.snoozedAt == null
        ? thread.updatedAt
        : now,
  };
};

/**
 * apps/server thread.unsettle: `restoredUnsettledAt` puts back the reopen anchor an undo restores
 * (undefined: reopened now).
 */
export const unsettledThreadRecord = (
  thread: ThreadRecord,
  restoredUnsettledAt: DateTime.Utc | null | undefined,
  now: DateTime.Utc,
): ThreadRecord => {
  const alreadyPinnedActive = thread.settledOverride === "active";
  return {
    ...thread,
    settledOverride: "active",
    settledAt: null,
    unsettledAt: alreadyPinnedActive
      ? (thread.unsettledAt ?? null)
      : restoredUnsettledAt === undefined
        ? now
        : restoredUnsettledAt,
    updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
  };
};

/** A pull request link with `watch`, or with the watch it had kept as ended when there is none. */
export function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

/** apps/server thread.archive: an archived thread ends its guest link and its PR watches. */
export const archivedThreadRecord = (thread: ThreadRecord, now: DateTime.Utc): ThreadRecord => ({
  ...thread,
  archivedAt: now,
  titleRegeneration: null,
  guestShare: null,
  pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
  updatedAt: now,
});

/** apps/server thread.unarchive. */
export const unarchivedThreadRecord = (thread: ThreadRecord, now: DateTime.Utc): ThreadRecord => ({
  ...thread,
  archivedAt: null,
  updatedAt: now,
});

/** apps/server thread.issue.link and unlink: a link is added once and removed if there. */
export const issueLinkedThreadRecord = (
  thread: ThreadRecord,
  command: Extract<OrchestrationV2Command, { type: "thread.issue.link" | "thread.issue.unlink" }>,
  now: DateTime.Utc,
): ThreadRecord => {
  const links = thread.issues ?? [];
  const existing = links.find((link) => threadIssueKeysEqual(link, command));
  if (command.type === "thread.issue.unlink") {
    if (!existing) return thread;
    return {
      ...thread,
      issues: links.filter((link) => !threadIssueKeysEqual(link, command)),
      updatedAt: now,
    };
  }
  if (existing) return thread;
  return {
    ...thread,
    issues: [
      ...links,
      {
        tracker: command.tracker,
        host: command.host.trim().toLowerCase(),
        scope: command.scope.trim(),
        key: command.key.trim(),
        projectId: command.projectId,
        url: command.url,
        displayKey: command.displayKey,
        title: command.title,
        source: command.source,
        linkedAt: DateTime.formatIso(now),
      },
    ],
    updatedAt: now,
  };
};
