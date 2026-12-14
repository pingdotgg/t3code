import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  HistoryBlockError,
  MAX_HISTORY_BLOCK_BYTES,
  MAX_HISTORY_BLOCK_ROWS,
  prepareHistoryBlock,
  publishHistoryBlock,
  readHistoryBlock,
  restoreHistoryBlock,
  type HistoryBlock,
  type HistoryBlockHandler,
  type HistoryRow,
} from "./HistoryBlocks.ts";
import { historyRunEligible } from "./HistoryRunEligibility.ts";

// v1 keeps even the nullable columns that current projection writers no longer populate.
const columns = [
  "node_id",
  "thread_id",
  "run_id",
  "parent_node_id",
  "root_node_id",
  "kind",
  "status",
  "provider_thread_id",
  "provider_turn_id",
  "runtime_request_id",
  "checkpoint_scope_id",
  "started_at",
  "completed_at",
  "payload_json",
] as const;

const encodeRows = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface NodeLookup {
  readonly node_id: string;
  readonly row_index: number;
  readonly started_at: string | null;
  readonly parent_node_id: string | null;
  readonly root_node_id: string;
}

function matches(block: HistoryBlock, lookup: NodeLookup, row: HistoryRow | undefined) {
  return (
    block.family === "nodes" &&
    block.runId !== null &&
    row?.length === columns.length &&
    row.every((value) => value === null || typeof value === "string") &&
    row[0] === lookup.node_id &&
    row[1] === block.threadId &&
    row[2] === block.runId &&
    row[3] === lookup.parent_node_id &&
    row[4] === lookup.root_node_id &&
    row[11] === lookup.started_at &&
    typeof row[13] === "string"
  );
}

export const verifyHistoryNodes: HistoryBlockHandler = Effect.fn("HistoryNodes.verify")(
  function* (sql, block) {
    const keys = yield* sql<NodeLookup & { ordinary: number }>`
      SELECT n.node_id, n.row_index, n.started_at, g.parent_node_id, g.root_node_id,
        EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes WHERE node_id = n.node_id) AS ordinary
      FROM history_nodes n JOIN history_node_groups g USING(block_id)
      WHERE n.block_id = ${block.blockId}
      ORDER BY n.row_index LIMIT ${block.rows.length + 1}
    `.pipe(Effect.provideService(SqlClient.SafeIntegers, false));
    if (
      keys.length !== block.rows.length ||
      !keys.every(
        (key, i) => !key.ordinary && key.row_index === i && matches(block, key, block.rows[i]),
      )
    ) {
      return yield* new HistoryBlockError({ reason: "identity" });
    }
  },
);

export const restoreHistoryNodes: HistoryBlockHandler = Effect.fn("HistoryNodes.restore")(
  function* (sql, block) {
    yield* verifyHistoryNodes(sql, block);
    yield* sql`DELETE FROM history_node_groups WHERE block_id = ${block.blockId}`;
    // Bind the original cells directly. Even a maximum-size block fits SQLite's variable limit.
    const placeholders = `(${columns.map(() => "?").join(",")})`;
    const inserted = yield* sql.unsafe(
      `INSERT INTO orchestration_v2_projection_nodes (${columns.join(",")})
       VALUES ${block.rows.map(() => placeholders).join(",")} RETURNING node_id`,
      block.rows.flat(),
    );
    if (inserted.length !== block.rows.length)
      return yield* new HistoryBlockError({ reason: "integrity" });
  },
);

export const restoreNodeForWrite = Effect.fn("HistoryNodes.restoreForWrite")(function* (
  sql: SqlClient.SqlClient,
  nodeId: string,
) {
  const [key] = yield* sql<{
    block_id: number;
  }>`SELECT block_id FROM history_nodes WHERE node_id = ${nodeId}`.pipe(
    Effect.provideService(SqlClient.SafeIntegers, false),
  );
  if (key) yield* restoreHistoryBlock(sql, "nodes", key.block_id, restoreHistoryNodes);
});

export type NodeRead =
  | { readonly node_id: string; readonly payload_json: string; readonly block_id: null }
  | (NodeLookup & {
      readonly payload_json: string | null;
      readonly block_id: number;
      readonly run_id: string;
      readonly thread_id: string;
    });

// Group offsets, not blocks. Even a full export releases each block before reading the next.
export const resolveNodeReads = Effect.fn("HistoryNodes.resolve")(function* (
  sql: SqlClient.SqlClient,
  rows: readonly NodeRead[],
) {
  const seen = new Set<string>();
  const groups = new Map<number, number[]>();
  const result: { payload_json: string }[] = [];
  for (const [i, row] of rows.entries()) {
    if (seen.has(row.node_id) || (row.block_id !== null && row.payload_json !== null)) {
      return yield* new HistoryBlockError({ reason: "identity" });
    }
    seen.add(row.node_id);
    if (row.block_id === null) result[i] = row;
    else {
      const offsets = groups.get(row.block_id);
      if (offsets) offsets.push(i);
      else groups.set(row.block_id, [i]);
    }
  }
  for (const [blockId, offsets] of groups) {
    const block = yield* readHistoryBlock(sql, "nodes", blockId);
    for (const i of offsets) {
      const lookup = rows[i]!;
      if (
        lookup.block_id === null ||
        lookup.thread_id !== block.threadId ||
        lookup.run_id !== block.runId
      ) {
        return yield* new HistoryBlockError({ reason: "identity" });
      }
      const row = block.rows[lookup.row_index];
      if (!matches(block, lookup, row) || typeof row?.[13] !== "string") {
        return yield* new HistoryBlockError({ reason: "identity" });
      }
      result[i] = { payload_json: row[13] };
    }
  }
  return result;
});

export const nodeReadColumns = (sql: SqlClient.SqlClient) => sql`
  NULL AS payload_json, n.block_id, n.row_index, n.node_id, n.started_at, g.parent_node_id,
  g.root_node_id, b.thread_id, b.run_id
`;

export const readNodeForComparison = Effect.fn("HistoryNodes.compare")(function* (
  sql: SqlClient.SqlClient,
  nodeId: string,
) {
  const rows = yield* sql<NodeRead>`
    SELECT payload_json, NULL AS block_id, NULL AS row_index, node_id, started_at, parent_node_id, root_node_id, thread_id, run_id
    FROM orchestration_v2_projection_nodes WHERE node_id = ${nodeId}
    UNION ALL
    SELECT ${nodeReadColumns(sql)}
    FROM history_nodes n LEFT JOIN history_node_groups g USING(block_id)
    LEFT JOIN history_blocks b USING(block_id)
    WHERE n.node_id = ${nodeId}
  `;
  return (yield* resolveNodeReads(sql, rows))[0]?.payload_json;
});

type Run = { readonly thread_id: string; readonly run_id: string };
type NodeRow = Record<(typeof columns)[number], string | null> & {
  readonly node_id: string;
  readonly root_node_id: string;
};

// Nodes have no updated_at. A thread touch is the upper bound on its latest projection write.
const eligible = (sql: SqlClient.SqlClient, cutoff: string) => sql`
  ${historyRunEligible(sql, cutoff)}
  AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads
    WHERE thread_id = run.thread_id AND julianday(updated_at) <= julianday(${cutoff})
  )
  AND octet_length(run.thread_id) <= 4096 AND octet_length(run.run_id) <= 4096
  AND instr(run.thread_id, char(0)) = 0
`;

const eligibleLeaf = (sql: SqlClient.SqlClient, run: Run, cutoff: string) => sql`
  thread_id = ${run.thread_id} AND run_id = ${run.run_id}
    AND kind IN ('tool_call','reasoning','assistant_message')
    AND status IN ('completed','interrupted','failed','cancelled','rolled_back')
    AND julianday(completed_at) <= julianday(${cutoff})
    AND node_id <> root_node_id
    AND octet_length(payload_json) < ${MAX_HISTORY_BLOCK_BYTES}
    AND CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.id') = node_id
      AND json_extract(payload_json, '$.threadId') = thread_id
      AND json_extract(payload_json, '$.runId') = run_id
      AND json_extract(payload_json, '$.rootNodeId') = root_node_id
      AND json_extract(payload_json, '$.parentNodeId') IS parent_node_id
      AND json_extract(payload_json, '$.status') = status
      AND json_extract(payload_json, '$.kind') = kind
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
        WHERE turn.provider_turn_id = json_extract(node.payload_json, '$.providerTurnId')
          AND turn.status IN ('pending','starting','running','waiting')
      )
    END
    AND node_id NOT IN (
      SELECT parent_node_id FROM orchestration_v2_projection_nodes
      WHERE thread_id = ${run.thread_id} AND run_id = ${run.run_id} AND parent_node_id IS NOT NULL
      UNION ALL
      SELECT parent_node_id FROM orchestration_v2_projection_nodes INDEXED BY orchestration_v2_projection_nodes_live_idx
      WHERE thread_id = ${run.thread_id} AND status IN ('pending','starting','running','waiting')
        AND parent_node_id IS NOT NULL
      UNION ALL
      SELECT parent_node_id FROM history_blocks JOIN history_node_groups USING(block_id)
      WHERE thread_id = ${run.thread_id} AND family = 'nodes' AND run_id = ${run.run_id}
        AND parent_node_id IS NOT NULL
    )
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads WHERE owner_node_id = node.node_id)
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents WHERE parent_node_id = node.node_id)
    AND ${sql.and(columns.map((name) => sql`typeof(${sql(name)}) IN ('text','null')`))}
`;

const candidates = (sql: SqlClient.SqlClient, run: Run, cutoff: string) => {
  const bytes = sql.join(
    " + ",
    false,
  )(
    columns.map(
      (name) => sql`CASE WHEN ${sql(name)} IS NULL THEN 1 ELSE 5 + octet_length(${sql(name)}) END`,
    ),
  );
  // A page follows time order. Random IDs can scatter a short window across an entire run.
  return sql<NodeRow>`
    WITH leaves AS (
      SELECT node_id, parent_node_id, root_node_id, started_at, 1 + ${bytes} AS bytes
      FROM orchestration_v2_projection_nodes AS node
      WHERE ${eligibleLeaf(sql, run, cutoff)}
    ), bounded AS (
      SELECT node_id, SUM(bytes) OVER (ORDER BY parent_node_id, root_node_id, started_at, node_id) AS total
      FROM leaves WHERE bytes <= ${MAX_HISTORY_BLOCK_BYTES}
      ORDER BY parent_node_id, root_node_id, started_at, node_id LIMIT ${MAX_HISTORY_BLOCK_ROWS}
    )
    SELECT node.* FROM bounded CROSS JOIN orchestration_v2_projection_nodes node USING(node_id)
    WHERE total <= ${MAX_HISTORY_BLOCK_BYTES} ORDER BY total
  `;
};

// Compare SQLite TEXT in SQLite. This also catches a NUL truncation or invalid UTF-8 replacement
// at the driver boundary before the ordinary copy is retired.
const exactCopies = (sql: SqlClient.SqlClient, run: Run, cutoff: string, encoded: string) => sql`
  SELECT node.node_id FROM json_each(${encoded}) AS source
  CROSS JOIN orchestration_v2_projection_nodes node ON node.node_id = json_extract(source.value, '$[0]')
  WHERE ${eligibleLeaf(sql, run, cutoff)}
    AND ${sql.and(columns.map((name, i) => sql`node.${sql(name)} IS json_extract(source.value, ${`$[${i}]`})`))}
`;

export const packNodesStep = Effect.fn("HistoryNodes.packStep")(function* (
  sql: SqlClient.SqlClient,
  cutoff: string,
  cursor: string | null,
  saveProgress: (next: string | null) => Effect.Effect<void, SqlError.SqlError>,
) {
  const [run] = yield* sql<Run & { eligible: number }>`
    SELECT thread_id, run_id, (${eligible(sql, cutoff)}) AS eligible
    FROM orchestration_v2_projection_runs AS run
    WHERE run.run_id IS NOT NULL AND instr(run.run_id,char(0)) = 0
      ${cursor === null ? sql`` : sql`AND run.run_id > ${cursor}`}
    ORDER BY run.run_id LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  const page = run?.eligible
    ? yield* candidates(sql, run, cutoff).pipe(NodeSqliteClient.readOnly)
    : [];
  const first = page[0];
  if (!run || !first) {
    yield* sql.withTransaction(saveProgress(run?.run_id ?? null));
    return { done: !run, inputBytes: 0, packedRows: 0 };
  }

  const rows = page
    .filter(
      (n) => n.parent_node_id === first.parent_node_id && n.root_node_id === first.root_node_id,
    )
    .map((n) => columns.map((c) => n[c]));
  const block = yield* prepareHistoryBlock(
    { family: "nodes", threadId: run.thread_id, runId: run.run_id },
    rows,
  ).pipe(
    Effect.catchTags({
      HistoryBlockError: (error) =>
        error.reason === "limit" ? Effect.undefined : Effect.fail(error),
    }),
  );
  if (!block) {
    yield* sql.withTransaction(saveProgress(run.run_id));
    return { done: false, inputBytes: 0, packedRows: 0 };
  }
  const encoded = encodeRows(rows);
  const packedRows = yield* sql.withTransaction(
    Effect.gen(function* () {
      // Keep the thread guard, but seek by run ID. Walking a large thread here stalls the writer.
      const [current] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs run
      WHERE run.run_id = ${run.run_id} AND +run.thread_id = ${run.thread_id} AND ${eligible(sql, cutoff)}
    `;
      if (!current || (yield* exactCopies(sql, run, cutoff, encoded)).length !== rows.length) {
        yield* saveProgress(run.run_id);
        return 0;
      }
      const blockId = yield* publishHistoryBlock(sql, block);
      yield* sql`INSERT INTO history_node_groups (block_id,parent_node_id,root_node_id)
      VALUES (${blockId},${first.parent_node_id},${first.root_node_id})`;
      yield* sql`INSERT INTO history_nodes (block_id,row_index,node_id,started_at)
      SELECT ${blockId}, key, json_extract(value,'$[0]'),json_extract(value,'$[11]')
      FROM json_each(${encoded})`;
      const deleted = yield* sql`DELETE FROM orchestration_v2_projection_nodes
      WHERE node_id IN (SELECT node_id FROM history_nodes WHERE block_id = ${blockId}) RETURNING node_id`;
      if (deleted.length !== rows.length)
        return yield* new HistoryBlockError({ reason: "integrity" });
      yield* verifyHistoryNodes(sql, { ...block, blockId });
      // The next call sees the remaining siblings, including a second block of a large run.
      yield* saveProgress(cursor);
      return rows.length;
    }),
  );
  // The maintenance budget counts the input we encoded even if a concurrent write won.
  return { done: false, inputBytes: block.rawBytes, packedRows };
});
