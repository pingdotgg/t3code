import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Where one repository or tracker scope carries on when a merged page was cut inside its slice.
 * Hosts resume only from their own cursors, some of them opaque, so the slice is read again and
 * the rows already sent are dropped.
 */
export interface ListResumePoint {
  /** The host cursor the slice starts from; undefined for the first slice. */
  readonly cursor: string | undefined;
  readonly sent: ReadonlyArray<string>;
}

export interface ListSlice<Row> {
  readonly key: string;
  readonly from: ListResumePoint;
  readonly rows: ReadonlyArray<Row>;
  readonly nextCursor: string | null;
}

const RESUME_PREFIX = "resume:";
const ResumeJson = Schema.fromJsonString(
  Schema.Tuple([Schema.NullOr(Schema.String), Schema.Array(Schema.String)]),
);
const encodeResume = Schema.encodeSync(ResumeJson);
const decodeResume = Schema.decodeUnknownOption(ResumeJson);

function resumeCursor(cursor: string | undefined, sent: ReadonlyArray<string>): string {
  return `${RESUME_PREFIX}${encodeResume([cursor ?? null, sent])}`;
}

/** Retries a first slice that could not be read. */
export const FIRST_SLICE_CURSOR = resumeCursor(undefined, []);

/** Anything else is a host's own cursor, as every cursor was before pages were cut. */
export function parseResumePoint(raw: string | undefined): ListResumePoint {
  if (raw?.startsWith(RESUME_PREFIX)) {
    const decoded = decodeResume(raw.slice(RESUME_PREFIX.length));
    if (Option.isSome(decoded)) {
      return { cursor: decoded.value[0] ?? undefined, sent: decoded.value[1] };
    }
  }
  return { cursor: raw, sent: [] };
}

export function mergeListSlices<Row>(
  slices: ReadonlyArray<ListSlice<Row>>,
  options: {
    readonly limit: number | undefined;
    readonly idOf: (row: Row) => string;
    readonly compare: (left: Row, right: Row) => number;
  },
): { readonly rows: ReadonlyArray<Row>; readonly nextCursors: Record<string, string> } {
  const unsent = slices.flatMap((slice) => {
    const sent = new Set(slice.from.sent);
    return slice.rows.flatMap((row) => (sent.has(options.idOf(row)) ? [] : [{ slice, row }]));
  });
  unsent.sort((left, right) => options.compare(left.row, right.row));
  const page = unsent.slice(0, options.limit);
  const cut = new Set(unsent.slice(page.length).map(({ slice }) => slice));
  const nextCursors: Record<string, string> = {};
  for (const slice of slices) {
    if (cut.has(slice)) {
      nextCursors[slice.key] = resumeCursor(slice.from.cursor, [
        ...slice.from.sent,
        ...page.flatMap((entry) => (entry.slice === slice ? [options.idOf(entry.row)] : [])),
      ]);
    } else if (slice.nextCursor !== null) {
      // Newer rows can push a sent one out of this slice and into the next.
      const read = new Set(slice.rows.map(options.idOf));
      const pushedOut = slice.from.sent.filter((id) => !read.has(id));
      nextCursors[slice.key] =
        pushedOut.length === 0 ? slice.nextCursor : resumeCursor(slice.nextCursor, pushedOut);
    }
  }
  return { rows: page.map(({ row }) => row), nextCursors };
}
