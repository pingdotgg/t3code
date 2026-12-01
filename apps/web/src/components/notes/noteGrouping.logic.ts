import { groupNotesByRepository } from "../issue/noteSelection.logic";

export type NoteDayKind = "today" | "yesterday" | "earlier";

export interface NoteDay {
  readonly kind: NoteDayKind;
  readonly date: string;
}

export interface GroupableNote {
  readonly createdAt: string;
  readonly repository?: string | undefined;
  readonly state: { readonly category: "open" | "closed" };
}

export interface NoteRepositoryGroup<Row> {
  readonly repository: string | null;
  readonly rows: ReadonlyArray<Row>;
}

export interface NoteDayGroup<Row> {
  readonly day: NoteDay;
  readonly open: ReadonlyArray<NoteRepositoryGroup<Row>>;
  readonly done: ReadonlyArray<Row>;
}

function createDayKey(timeZone?: string) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (date: Date | number) => formatter.format(date).padStart(10, "0");
}

export function noteDayKey(createdAt: string, timeZone?: string): string {
  return createDayKey(timeZone)(Date.parse(createdAt));
}

export function groupNotesByDay<Row extends GroupableNote>(
  rows: ReadonlyArray<Row>,
  options: { readonly now: Date; readonly timeZone?: string },
): ReadonlyArray<NoteDayGroup<Row>> {
  if (rows.length === 0) return [];

  const dayKey = createDayKey(options.timeZone);
  const today = dayKey(options.now);
  // Use the already-local calendar date so a daylight-saving transition cannot shift yesterday.
  const previousDay = new Date(`${today}T00:00:00Z`);
  previousDay.setUTCDate(previousDay.getUTCDate() - 1);
  const yesterday = previousDay.toISOString().slice(0, 10);

  const byDay = new Map<string, Array<{ row: Row; timestamp: number }>>();
  for (const row of rows) {
    const timestamp = Date.parse(row.createdAt);
    const date = dayKey(timestamp);
    const dayRows = byDay.get(date);
    if (dayRows === undefined) byDay.set(date, [{ row, timestamp }]);
    else dayRows.push({ row, timestamp });
  }

  return [...byDay]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([date, dayRows]): NoteDayGroup<Row> => {
      const kind = date === today ? "today" : date === yesterday ? "yesterday" : "earlier";
      const open: Row[] = [];
      const done: Row[] = [];
      for (const { row } of dayRows.sort((left, right) => left.timestamp - right.timestamp)) {
        (row.state.category === "closed" ? done : open).push(row);
      }
      return { day: { kind, date }, open: groupNotesByRepository(open), done };
    });
}
