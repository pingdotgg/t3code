import { IsoDateTime, MessageId, ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { messageMatcher, messageSearchTokens } from "@t3tools/shared/paletteSearch";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";

import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { hasCommandSearch } from "./commandSearchIndex.ts";
import { searchableSubagentThreadCondition } from "./messageSearchIndex.ts";

/** Below every message match: people remember what was written, not what an agent ran for it. */
const COMMAND_QUALITY = 0.1;
// The newest command nearly always passes. When it does not, the thread's next ones are read.
const NEXT_COMMANDS = 20;
// Each command read also reads its output, so a query the index matches but no command holds
// as typed must end.
const COMMAND_READ_LIMIT = 1000;

const RowidList = Schema.fromJsonString(Schema.Array(Schema.Number));
const decodeRowids = Schema.decodeSync(RowidList);

const CommandThreadRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  /** The thread that ran the commands: `threadId`, or a subagent below it. */
  holderId: ThreadId,
  newest: Schema.Number,
  rowids: Schema.String,
});

const CommandRow = Schema.Struct({
  rowid: Schema.Number,
  turnItemId: TurnItemId,
  runId: Schema.NullOr(RunId),
  holderId: ThreadId,
  text: Schema.String,
  ranAt: Schema.NullOr(IsoDateTime),
  messageId: Schema.NullOr(MessageId),
});

export interface CommandHit {
  readonly row: {
    readonly threadId: ThreadId;
    readonly subagentThreadId: ThreadId | null;
    readonly projectId: ProjectId;
    readonly source: "command";
    readonly turnItemId: TurnItemId;
    readonly runId: RunId | null;
    /** The last message before the command, which clients can open the thread at. */
    readonly messageId: MessageId | null;
    readonly messageCreatedAt: string | null;
  };
  readonly text: string;
  readonly quality: number;
  readonly offset: number;
  /** Not counted: the index also holds commands of rolled-back turns and withheld text. */
  readonly hits: 1;
  /** Only a message match can be in a link that shows other words. */
  readonly findQuery?: undefined;
}

const FIRST_WORD = /^([^\p{L}\p{N}]*[\p{L}\p{N}\p{M}]+)(?![\p{L}\p{N}\p{M}])(.*[\p{L}\p{N}].*)$/su;
const quoted = (text: string) => `"${text.replaceAll('"', '""')}"`;

/**
 * FTS5 splits each quoted word as it split the commands, so "check:changed" asks for two words in
 * a row, as an exact query does for all of its words. The last letters typed may start a longer
 * word, but none is found inside one: "port" would list every command with an import or an export.
 */
const commandIndexMatch = ({ words, exact }: ReturnType<typeof messageSearchTokens>) =>
  (exact ? [words.join(" ")] : words)
    .filter((phrase) => /[\p{L}\p{N}]/u.test(phrase))
    .map((phrase) => {
      const together = `${quoted(phrase)} *`;
      const [, first, rest] = FIRST_WORD.exec(phrase) ?? [];
      if (first === undefined || rest === undefined) return `(${together})`;
      // "timeline.tsx" in "MessagesTimeline.tsx": only the split column has its first word, and
      // only the plain one has the rest as typed. These hits can have the two apart, so commands
      // with the first word on its own are left out: "git status" would list every git command
      // with a status anywhere, and the real ones would be past the read limit.
      return `(${together} OR ((words : ${quoted(first)} AND text : ${quoted(rest)} *) NOT text : ${quoted(first)}))`;
    })
    .join(" AND ");

/** Threads whose agents ran a matching command, for the threads no message match was found in. */
export const makeCommandSearch = <E>(
  sql: SqlClient.SqlClient,
  /** Runs one short read; the search takes several, so it never holds the reader throughout. */
  read: <A, E2, R>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E, R>,
) => {
  const readCommands = SqlSchema.findAll({
    Request: RowidList,
    Result: CommandRow,
    execute: (rowids) => sql`
      SELECT
        items.rowid,
        items.turn_item_id AS "turnItemId",
        items.run_id AS "runId",
        items.thread_id AS "holderId",
        json_extract(items.payload_json, '$.input') AS text,
        coalesce(json_extract(items.payload_json, '$.startedAt'), items.updated_at) AS "ranAt",
        (
          SELECT json_extract(messages.payload_json, '$.messageId')
          FROM orchestration_v2_projection_turn_items AS messages
          WHERE messages.thread_id = items.thread_id
            AND messages.ordinal < items.ordinal
            AND messages.type IN ('user_message', 'assistant_message')
            AND messages.inline_work_output >= 0
          ORDER BY messages.ordinal DESC
          LIMIT 1
        ) AS "messageId"
      FROM json_each(${rowids}) AS wanted
      CROSS JOIN orchestration_v2_projection_turn_items AS items ON items.rowid = wanted.value
      LEFT JOIN orchestration_v2_projection_runs AS runs ON runs.run_id = items.run_id
      WHERE items.type = 'command_execution'
        AND json_valid(items.payload_json)
        AND runs.status IS NOT 'rolled_back'
    `,
  });

  return Effect.fn("CommandSearch.collect")(function* (input: {
    readonly query: string;
    readonly limit: number;
    /** Selects thread_id and project_id of the threads the search may list. */
    readonly listedThreads: Statement.Fragment;
  }) {
    const best = new Map<ThreadId, CommandHit>();
    const tokens = messageSearchTokens(input.query);
    const indexMatch = commandIndexMatch(tokens);
    if (indexMatch === "") return { best, hasMore: false };
    const threads = SqlSchema.findAll({
      Request: Schema.String,
      Result: CommandThreadRow,
      execute: (match) => sql`
        WITH RECURSIVE hits AS MATERIALIZED (
          SELECT
            items.thread_rowid,
            max(items.item_rowid) AS newest,
            json_group_array(items.item_rowid) AS rowids
          FROM orchestration_v2_command_search
          CROSS JOIN orchestration_v2_command_search_items AS items
            ON items.item_rowid = orchestration_v2_command_search.rowid
          WHERE orchestration_v2_command_search MATCH ${match}
          GROUP BY items.thread_rowid
        ),
        holders AS MATERIALIZED (
          SELECT threads.thread_id, hits.newest, hits.rowids
          FROM hits
          CROSS JOIN orchestration_v2_projection_threads AS threads
            ON threads.rowid = hits.thread_rowid
        ),
        -- Up from each subagent to the first thread that is not one. UNION drops repeats, so a
        -- lineage that loops still ends.
        lineage(holder_id, thread_id) AS MATERIALIZED (
          SELECT thread_id, thread_id FROM holders
          UNION
          SELECT
            lineage.holder_id,
            json_extract(threads.payload_json, '$.lineage.parentThreadId')
          FROM lineage
          INNER JOIN orchestration_v2_projection_threads AS threads
            ON threads.thread_id = lineage.thread_id
          WHERE ${searchableSubagentThreadCondition(sql, "threads")}
        )
        SELECT
          listed.thread_id AS "threadId",
          listed.project_id AS "projectId",
          holders.thread_id AS "holderId",
          holders.newest,
          holders.rowids
        FROM (
          ${input.listedThreads}
          AND threads.thread_id IN (SELECT thread_id FROM lineage)
        ) AS listed
        INNER JOIN lineage ON lineage.thread_id = listed.thread_id
        INNER JOIN holders ON holders.thread_id = lineage.holder_id
      `,
    });
    const rows = yield* read(
      Effect.gen(function* () {
        return (yield* hasCommandSearch(sql)) ? yield* threads(indexMatch) : [];
      }),
    );
    const byThread = Map.groupBy(rows, (row) => row.threadId);
    // The thread's own commands first: opening it shows them. Then its subagents', newest first.
    const pending = Array.from(byThread, ([threadId, holders]) => ({
      threadId,
      holders: holders.toSorted(
        (left, right) =>
          Number(right.holderId === threadId) - Number(left.holderId === threadId) ||
          right.newest - left.newest,
      ),
      newest: holders.reduce((newest, row) => Math.max(newest, row.newest), 0),
      unread: null as Array<number> | null,
    })).sort((left, right) => right.newest - left.newest);
    const matchCommand = messageMatcher(input.query);
    let reads = 0;
    while (pending.length > 0 && best.size <= input.limit) {
      if (reads >= COMMAND_READ_LIMIT) return { best, hasMore: true };
      const batch = pending.splice(0, input.limit + 1 - best.size);
      const wanted = batch.map((thread) => {
        const isFirst = thread.unread === null;
        thread.unread ??= thread.holders.flatMap(({ rowids }) =>
          decodeRowids(rowids).toSorted((left, right) => right - left),
        );
        return thread.unread.splice(0, isFirst ? 1 : NEXT_COMMANDS);
      });
      const rowids = wanted.flat();
      const commands = new Map((yield* read(readCommands(rowids))).map((row) => [row.rowid, row]));
      reads += rowids.length;
      const unmatched = batch.filter((thread, index) => {
        for (const rowid of wanted[index]!) {
          const row = commands.get(rowid);
          const holder = thread.holders.find(({ holderId }) => holderId === row?.holderId);
          if (row === undefined || holder === undefined) continue;
          const text = withoutWebhookUrlToken(row.text);
          const match = matchCommand(text);
          if (match === null) continue;
          best.set(thread.threadId, {
            row: {
              threadId: thread.threadId,
              subagentThreadId: row.holderId === thread.threadId ? null : row.holderId,
              projectId: holder.projectId,
              source: "command",
              turnItemId: row.turnItemId,
              runId: row.runId,
              messageId: row.messageId,
              messageCreatedAt: row.ranAt,
            },
            text,
            quality: COMMAND_QUALITY,
            offset: match.offset,
            hits: 1,
          });
          return false;
        }
        return thread.unread!.length > 0;
      });
      pending.unshift(...unmatched);
    }
    return { best, hasMore: false };
  });
};
