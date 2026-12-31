import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The longest cursor the list contracts accept. */
const MAX_CURSOR_LENGTH = 4_096;
const RESUME_PREFIX = "resume:";
const ResumePoint = Schema.Struct({
  /** The host cursor the slice starts from; absent for the first slice. */
  cursor: Schema.optional(Schema.String),
  sent: Schema.Array(Schema.String),
  /** A row of the slice that comes after every sent one, and when it was updated. */
  last: Schema.optional(Schema.String),
});
type ResumePoint = typeof ResumePoint.Type;
const ResumeJson = Schema.fromJsonString(ResumePoint);
const encodeResume = Schema.encodeSync(ResumeJson);
const resumeCursor = (point: ResumePoint) => `${RESUME_PREFIX}${encodeResume(point)}`;
const decodeResume = Schema.decodeUnknownOption(ResumeJson);

/** Anything without the prefix is a host's own cursor. Null when a resume point is unreadable. */
export function parseResumePoint(raw: string | undefined): ResumePoint | null {
  if (!raw?.startsWith(RESUME_PREFIX)) return { cursor: raw, sent: [] };
  return Option.getOrNull(decodeResume(raw.slice(RESUME_PREFIX.length)));
}

export interface ListSlice<Row> {
  readonly key: string;
  readonly from: ResumePoint;
  readonly rows: ReadonlyArray<Row>;
  readonly nextCursor: string | null;
}

/**
 * Hosts resume only from their own cursors, some of them opaque. A slice the limit cuts is
 * therefore read again for the next page, without the rows already sent.
 */
export function mergeListSlices<Row extends { readonly updatedAt: string }>(
  slices: ReadonlyArray<ListSlice<Row>>,
  options: {
    readonly limit: number | undefined;
    readonly idOf: (row: Row) => string;
    readonly compare: (left: Row, right: Row) => number;
  },
) {
  const unsent = slices.flatMap((slice) => {
    const sent = new Set(slice.from.sent);
    return slice.rows.flatMap((row) => (sent.has(options.idOf(row)) ? [] : [{ slice, row }]));
  });
  unsent.sort((left, right) => options.compare(left.row, right.row));
  const page = unsent.slice(0, options.limit);
  const cut = new Set(unsent.slice(page.length).map(({ slice }) => slice));
  const nextCursors: Record<string, string> = {};
  /** Slices with more rows but no cursor short enough to reach them. */
  const ended: string[] = [];
  for (const slice of slices) {
    const { cursor, sent, last } = slice.from;
    const read = new Set(slice.rows.map(options.idOf));
    const marks = slice.rows.map((row) => `${options.idOf(row)} ${row.updatedAt}`);
    // Newer rows push sent ones out of the slice, but only after `last`. While that one is still
    // here, unchanged, a sent row that is missing has left the list.
    const kept =
      last !== undefined && marks.includes(last) ? sent.filter((id) => read.has(id)) : sent;
    const pushedOut = kept.filter((id) => !read.has(id));
    let next = slice.nextCursor;
    if (cut.has(slice)) {
      const added = page.flatMap((entry) =>
        entry.slice === slice ? [options.idOf(entry.row)] : [],
      );
      next = resumeCursor({
        cursor,
        sent: [...kept, ...added],
        last: pushedOut.length === 0 ? marks.at(-1) : last,
      });
    } else if (next !== null && pushedOut.length > 0) {
      next = resumeCursor({ cursor: next, sent: pushedOut });
    }
    if (next === null) continue;
    if (next.length > MAX_CURSOR_LENGTH) ended.push(slice.key);
    else nextCursors[slice.key] = next;
  }
  return { rows: page.map(({ row }) => row), nextCursors, ended };
}

/** Tells an agent that a repository in `ended` has more rows, and which inputs can reach them. */
export function endedNote(input: {
  readonly name: string;
  readonly rows: "PRs" | "issues";
  /** The result field that continues other repositories, or null when nothing continues. */
  readonly cursorField: string | null;
  readonly searches: boolean;
  readonly query: string | undefined;
  readonly state: string | undefined;
  readonly limit: number | undefined;
}) {
  const ways = [
    ...(input.searches ? [input.query === undefined ? "query" : "a narrower query"] : []),
    ...(input.state === "all" ? ["a narrower state"] : []),
    ...(input.limit === 100 ? [] : ["a higher limit (up to 100)"]),
  ];
  const unreached =
    input.cursorField === null ? "" : `, but ${input.cursorField} does not continue there`;
  const next = ways.length === 0 ? "" : ` To see more, start a new list with ${ways.join(" or ")}.`;
  return `${input.name} has more ${input.rows}${unreached}.${next}`;
}
