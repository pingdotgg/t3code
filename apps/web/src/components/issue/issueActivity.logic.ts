import type { IssueComment, IssueEvent, IssueEventChange } from "@t3tools/contracts";

/**
 * A comment, or a run of changes by one person: a tracker that records several changes as one
 * revision, or as revisions moments apart, reads as one row rather than one row per field.
 * `at` is when the run began and `until` when it ended, the same for a single moment.
 */
export type IssueTimelineItem =
  | { readonly kind: "comment"; readonly at: string; readonly comment: IssueComment }
  | {
      readonly kind: "events";
      readonly at: string;
      readonly until: string;
      readonly events: ReadonlyArray<IssueEvent>;
    };

export type IssueActivityFilter = "all" | "comments" | "changes";

/** Changes by one person this close together, with no comment between, share a row. */
export const ACTIVITY_BURST_MS = 2 * 60 * 1000;

const actorOf = (event: IssueEvent) => event.actor?.login ?? null;

/**
 * One run's `edited` events as one, where the first of them was: a field changed twice reads
 * from its first value to its last, and is left out when it ended where it began.
 */
function mergeEdits(events: ReadonlyArray<IssueEvent>): ReadonlyArray<IssueEvent> {
  const edits = events.filter((event) => event.kind === "edited");
  if (edits.length < 2) return events;
  const changes: IssueEventChange[] = [];
  for (const change of edits.flatMap((event) => event.changes ?? [])) {
    const at = change.link
      ? -1
      : changes.findIndex((seen) => !seen.link && seen.field === change.field);
    if (at < 0) {
      changes.push(change);
      continue;
    }
    const first = changes[at]!;
    const { value } = change;
    changes[at] = {
      field: first.field,
      ...(first.previous === undefined ? {} : { previous: first.previous }),
      ...(value === undefined ? {} : { value }),
    };
  }
  const kept = changes.filter(
    (change) => change.link || change.previous !== change.value || change.previous === undefined,
  );
  const merged: IssueEvent = { ...edits[0]!, changes: kept };
  return events.flatMap((event) =>
    event.kind !== "edited" ? [event] : event === edits[0] && kept.length > 0 ? [merged] : [],
  );
}

/** Comments and changes in the order they happened, narrowed to the kind the filter keeps. */
export function issueActivity(
  comments: ReadonlyArray<IssueComment>,
  events: ReadonlyArray<IssueEvent>,
  filter: IssueActivityFilter,
): ReadonlyArray<IssueTimelineItem> {
  const sorted = [
    ...(filter === "changes"
      ? []
      : comments.map((c): IssueTimelineItem => ({ kind: "comment", at: c.createdAt, comment: c }))),
    ...(filter === "comments"
      ? []
      : events.map((e): IssueTimelineItem => ({
          kind: "events",
          at: e.createdAt,
          until: e.createdAt,
          events: [e],
        }))),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const merged: IssueTimelineItem[] = [];
  for (const item of sorted) {
    const last = merged.at(-1);
    if (
      item.kind === "events" &&
      last?.kind === "events" &&
      actorOf(last.events[0]!) === actorOf(item.events[0]!) &&
      Date.parse(item.at) - Date.parse(last.until) <= ACTIVITY_BURST_MS
    ) {
      merged[merged.length - 1] = {
        ...last,
        until: item.until,
        events: [...last.events, ...item.events],
      };
    } else {
      merged.push(item);
    }
  }
  // A run whose changes all undid each other has nothing left to show.
  return merged.flatMap((item): IssueTimelineItem[] => {
    if (item.kind === "comment") return [item];
    const events = mergeEdits(item.events);
    return events.length === 0 ? [] : [{ ...item, events }];
  });
}
