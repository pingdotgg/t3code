import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { messageRows, type KnowledgeMessage } from "../messages.ts";
import { extractLocalTerms, stripSecretNotes, stripToUserProse } from "./model.ts";
import * as Crystals from "./service.ts";

const MAX_TURNS_PER_RUN = 3;

export const extractForThread = Effect.fn("Crystal.extractForThread")(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const crystals = yield* Crystals.CrystalService;
  const models = yield* Crystals.CrystalModels;
  const settings = yield* crystals.config();
  const eligible = sql`
    ${messageRows(sql)} AND m.thread_id = ${threadId} AND m.role = 'user'
      AND json_extract(m.payload_json, '$.notification') IS NULL
      AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(m.payload_json, '$.linkedSender') IS NULL
      AND coalesce(json_extract(m.payload_json, '$.workflowScript'), 0) = 0
      AND coalesce(json_extract(m.payload_json, '$.idleCompaction'), 0) = 0
      AND (m.run_id IS NULL OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id = m.run_id AND r.completed_at IS NOT NULL
      ))
      AND NOT EXISTS (
        SELECT 1 FROM pipeline_crystal_processed_anchors a WHERE a.anchor_id = m.message_id
      )
    ORDER BY m.created_at DESC, m.message_id DESC
  `;

  const pending = yield* sql.withTransaction(
    Effect.gen(function* () {
      const newest = yield* sql<KnowledgeMessage>`${eligible} LIMIT ${MAX_TURNS_PER_RUN}`;
      if (newest.length === 0) return newest;
      yield* sql`
      INSERT OR IGNORE INTO pipeline_crystal_processed_anchors (anchor_id, thread_id)
      SELECT id, threadId FROM (${eligible} LIMIT -1 OFFSET ${MAX_TURNS_PER_RUN})
    `;
      return [...newest].reverse();
    }),
  );

  for (const message of pending) {
    const prose = stripToUserProse(message.text);
    const occurrence = { threadId, anchorId: message.id, day: message.createdAt.slice(0, 10) };
    const local = settings.passiveEnabled ? extractLocalTerms(prose) : [];
    const extra =
      settings.passiveEnabled && prose.length >= 4 && models.generateTerms
        ? yield* models.generateTerms(prose)
        : [];
    const missed = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [claimed] = yield* sql`
        INSERT OR IGNORE INTO pipeline_crystal_processed_anchors (anchor_id, thread_id)
        SELECT ${message.id}, ${threadId}
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NULL
        RETURNING anchor_id
      `;
        if (!claimed) return [];
        const seeds = yield* crystals.scanSeedsForTurn(stripSecretNotes(message.text), occurrence);
        const events = yield* crystals.recordTermOccurrences(
          [...local, ...extra.slice(0, 16)],
          occurrence,
        );
        for (const { type, ...attributes } of events) yield* Effect.logDebug(type, attributes);
        return seeds;
      }),
    );
    if (settings.semanticScanEnabled)
      yield* crystals.scanSeedsSemantically(missed, prose, occurrence);
  }
  yield* crystals.sweepIdleNuclei();
});
