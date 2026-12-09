import type { IssueEvent } from "@t3tools/contracts";

export type IssueChangeFieldKey = "state" | "assignee" | "label";

/** One row of a run of changes: a field moving between values, links, or an event's own sentence. */
export type IssueChangeLine =
  | {
      readonly kind: "field";
      readonly field: string | IssueChangeFieldKey;
      readonly named: boolean;
      readonly from: string | null;
      readonly to: string | null;
    }
  | {
      readonly kind: "link";
      readonly added: boolean;
      readonly field: string;
      readonly targets: string[];
    }
  | { readonly kind: "sentence"; readonly event: IssueEvent };

const STATE_KINDS: ReadonlySet<IssueEvent["kind"]> = new Set([
  "closed",
  "reopened",
  "state-changed",
]);

/**
 * A run's events as rows, one per field: an unassign followed by an assign reads as one move,
 * and links of one kind share a row. Events that fit no field keep their sentence.
 */
export function issueChangeLines(
  events: ReadonlyArray<IssueEvent>,
): ReadonlyArray<IssueChangeLine> {
  const lines: IssueChangeLine[] = [];
  const links = new Map<string, Extract<IssueChangeLine, { kind: "link" }>>();
  const keyed = (field: IssueChangeFieldKey, from: string | null, to: string | null) =>
    lines.push({ kind: "field", field, named: false, from, to });
  for (const event of events) {
    const { kind, detail } = event;
    if (kind === "edited" && event.changes !== undefined && event.changes.length > 0) {
      for (const change of event.changes) {
        const target = change.value ?? change.previous;
        if (change.link) {
          if (target === undefined) continue;
          const added = change.value !== undefined;
          const key = `${added ? "+" : "-"}${change.field.toLowerCase()}`;
          let group = links.get(key);
          if (group === undefined) {
            group = { kind: "link", added, field: change.field, targets: [] };
            links.set(key, group);
            lines.push(group);
          }
          if (!group.targets.includes(target)) group.targets.push(target);
          continue;
        }
        lines.push({
          kind: "field",
          field: change.field,
          named: true,
          from: change.previous ?? null,
          to: change.value ?? null,
        });
      }
    } else if (STATE_KINDS.has(kind) && event.previous !== undefined && detail !== null) {
      keyed("state", event.previous, detail);
    } else if (kind === "unassigned" && detail !== null) {
      keyed("assignee", detail, null);
    } else if (kind === "assigned" && detail !== null) {
      const last = lines.at(-1);
      if (last?.kind === "field" && last.field === "assignee" && !last.named && last.to === null) {
        lines[lines.length - 1] = { ...last, to: detail };
      } else keyed("assignee", null, detail);
    } else if (kind === "labeled" && detail !== null) {
      keyed("label", null, detail);
    } else if (kind === "unlabeled" && detail !== null) {
      keyed("label", detail, null);
    } else lines.push({ kind: "sentence", event });
  }
  return lines;
}

const isIteration = (field: string) => /^iteration(\s+path)?$/i.test(field);

/**
 * The sprint each run of changes happened in, read from the iteration changes themselves: a run
 * before the first one is in the sprint that change left, and every later run is in the last one
 * set. Null where the history never mentions an iteration.
 */
export function sprintOfRuns(
  runs: ReadonlyArray<ReadonlyArray<IssueEvent>>,
): ReadonlyArray<string | null> {
  const moves = runs.map((events) =>
    events.flatMap((event) =>
      (event.changes ?? []).filter((change) => !change.link && isIteration(change.field)),
    ),
  );
  let current: string | null =
    moves.flat().find((change) => change.previous !== undefined)?.previous ?? null;
  return moves.map((changes) => {
    for (const change of changes) current = change.value ?? current;
    return current;
  });
}

const day = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

/** "24 Nov – 7 Dec" for the named sprint among the teams' schedules, null where none has dates. */
export function sprintDates(
  schedules: ReadonlyArray<{
    readonly name: string;
    readonly startDate?: string | undefined;
    readonly finishDate?: string | undefined;
  }>,
  name: string,
): string | null {
  const found = schedules.find(
    (sprint) =>
      sprint.name.toLowerCase() === name.toLowerCase() &&
      sprint.startDate !== undefined &&
      sprint.finishDate !== undefined,
  );
  return found?.startDate === undefined || found.finishDate === undefined
    ? null
    : `${day(found.startDate)} – ${day(found.finishDate)}`;
}
