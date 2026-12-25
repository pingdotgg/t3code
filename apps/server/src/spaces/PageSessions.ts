import { ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SpacesSql from "./SpacesSql.ts";

/** Pages one chat message can mark as referenced. */
export const PAGE_REFERENCES_MAX = 8;

const REASON_BITS = [
  ["referenced", 1],
  ["asked", 2],
  ["comment", 4],
  ["edited", 8],
] as const satisfies readonly (readonly [C.SpacePageSessionReason, number])[];

const bitOf = (reason: C.SpacePageSessionReason) =>
  REASON_BITS.find(([name]) => name === reason)?.[1] ?? 0;

const reasonsOf = (bits: number) =>
  REASON_BITS.filter(([, bit]) => (bits & bit) !== 0).map(([name]) => name);

interface SessionRow {
  readonly page_id: string;
  readonly thread_id: string;
  readonly reasons: number;
  readonly last_at_ms: number;
}

/** Records that a thread used a page; a no-op when the page row is gone. */
export const note = Effect.fn("SpacesPageSessions.note")(function* (
  pageId: string,
  threadId: string,
  reason: C.SpacePageSessionReason,
  nowMs: number,
) {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`INSERT INTO spaces_page_sessions (page_id, thread_id, reasons, last_at_ms)
    SELECT ${pageId}, ${threadId}, ${bitOf(reason)}, ${nowMs}
    WHERE EXISTS (SELECT 1 FROM spaces_pages WHERE page_id = ${pageId})
    ON CONFLICT (page_id, thread_id) DO UPDATE SET
      reasons = reasons | excluded.reasons,
      last_at_ms = MAX(last_at_ms, excluded.last_at_ms)`;
  yield* sql`DELETE FROM spaces_page_sessions WHERE page_id = ${pageId} AND rowid NOT IN (
    SELECT rowid FROM spaces_page_sessions WHERE page_id = ${pageId}
    ORDER BY last_at_ms DESC, thread_id LIMIT ${C.SPACE_PAGE_SESSIONS_MAX})`;
});

export const list = Effect.fn("SpacesPageSessions.list")(function* (
  input: C.SpacePageSessionsInput,
) {
  const sql = yield* SpacesSql.SpacesSql;
  const rows =
    "pageId" in input
      ? yield* sql<SessionRow>`SELECT page_id, thread_id, reasons, last_at_ms FROM spaces_page_sessions
          WHERE page_id = ${input.pageId} ORDER BY last_at_ms DESC, thread_id LIMIT ${C.SPACE_PAGE_SESSIONS_MAX}`
      : yield* sql<SessionRow>`SELECT page_id, thread_id, reasons, last_at_ms FROM spaces_page_sessions
          WHERE thread_id = ${input.threadId} ORDER BY last_at_ms DESC, page_id LIMIT ${C.SPACE_PAGE_SESSIONS_MAX}`;
  const result: C.SpacePageSessionsResult = {
    items: rows.map((row) => ({
      pageId: C.SpacePageId.make(row.page_id),
      threadId: ThreadId.make(row.thread_id),
      reasons: reasonsOf(row.reasons),
      lastAt: DateTime.formatIso(DateTime.makeUnsafe(row.last_at_ms)),
    })),
  };
  return result;
});
