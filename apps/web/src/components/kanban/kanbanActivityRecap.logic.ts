import type { KanbanActivityEntry, KanbanActivityKind } from "./kanbanStore";

export type ActivityRecap = {
  readonly since: string;
  readonly groups: ReadonlyArray<{
    readonly kind: Exclude<KanbanActivityKind, "moved">;
    readonly titles: ReadonlyArray<string>;
  }>;
};

const RECAP_KINDS = ["feedback", "failed", "needs-you", "done", "merged"] as const;

/**
 * What moved since the last visit on an earlier day, or since yesterday morning without one:
 * one line per kind of event with the work it was about, cards moved by hand left out.
 */
export function activityRecap(
  activity: ReadonlyArray<KanbanActivityEntry>,
  recapSince: string | null,
  now: number,
): ActivityRecap | null {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(0, 0, 0, 0);
  const since = recapSince ?? yesterday.toISOString();
  const recent = activity.filter((entry) => entry.at > since);
  const groups = RECAP_KINDS.flatMap((kind) => {
    const titles = [...new Set(recent.filter((entry) => entry.kind === kind).map((e) => e.title))];
    return titles.length === 0 ? [] : [{ kind, titles }];
  });
  return groups.length === 0 ? null : { since, groups };
}
