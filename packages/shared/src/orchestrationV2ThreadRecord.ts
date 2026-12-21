import type {
  OrchestrationV2ThreadProjection,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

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
