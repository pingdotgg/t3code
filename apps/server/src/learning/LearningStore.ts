import {
  DreamRun,
  DreamRunId,
  type IsoDateTime,
  Learning,
  LearningContainsSecretError,
  type LearningEvidence,
  LearningId,
  type LearningKind,
  type LearningListInput,
  type LearningListResult,
  LearningNotFoundError,
  type LearningSetStatusInput,
  LearningStoreError,
  type LearningText,
  type LearningUpdateInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import { containsSecret } from "@t3tools/shared/secretText";
import * as LearningsDatabase from "./learningsDatabase.ts";

const MAX_EVIDENCE_PER_LEARNING = 20;
const ARCHIVE_AFTER_DAYS = 90;
const RANK_HALF_LIFE_DAYS = 30;
const MAX_QUERY_WORDS = 100;

type Evidence = readonly [LearningEvidence, ...LearningEvidence[]];

/** What a run wants changed. It skips a learning the user deleted while the run was going. */
export type LearningOperation =
  | {
      readonly type: "create";
      readonly kind: LearningKind;
      readonly text: LearningText;
      readonly projectId: ProjectId | null;
      readonly evidence: Evidence;
      /** The learning this one contradicts, which it replaces. */
      readonly supersedes: LearningId | null;
    }
  | {
      readonly type: "reinforce";
      readonly learningId: LearningId;
      readonly evidence: Evidence;
    }
  /** The user corrected what this active learning covered, so better text replaces it. */
  | {
      readonly type: "recur";
      readonly learningId: LearningId;
      readonly text: LearningText;
      readonly evidence: Evidence;
    };

type RunFacts = Pick<
  DreamRun,
  | "id"
  | "trigger"
  | "windowStart"
  | "windowEnd"
  | "startedAt"
  | "modelSelection"
  | "threadCount"
  | "estimatedInputTokens"
  | "rejectedCount"
  | "clippedCount"
  | "skippedThreadCount"
>;

export interface LearningDelivery {
  /** Exactly what the thread's prompt got. Empty when there was nothing to deliver. */
  readonly block: string;
  readonly learningIds: ReadonlyArray<LearningId>;
}

/** Another run already covered this window, so applying this one would learn from it twice. */
export class DreamWindowTakenError extends Schema.TaggedError<DreamWindowTakenError>()(
  "DreamWindowTakenError",
  { windowStart: Schema.String, windowEnd: Schema.String, coveredUntil: Schema.String },
) {
  override get message(): string {
    return `Threads are already reviewed until ${this.coveredUntil}.`;
  }
}

export class LearningStore extends Context.Service<
  LearningStore,
  {
    /** For the Learnings page and agents' searches. Without a `status` it covers every status. */
    readonly list: (
      input: LearningListInput,
    ) => Effect.Effect<LearningListResult, LearningStoreError>;
    readonly get: (
      id: LearningId,
    ) => Effect.Effect<Learning, LearningNotFoundError | LearningStoreError>;
    /** The user's own edit. */
    readonly update: (
      input: LearningUpdateInput,
    ) => Effect.Effect<
      Learning,
      LearningNotFoundError | LearningContainsSecretError | LearningStoreError
    >;
    /**
     * `active` also restores a superseded or archived learning. Restoring a superseded one
     * supersedes the learning that replaced it, so two that contradict are never both active.
     */
    readonly setStatus: (
      input: LearningSetStatusInput,
    ) => Effect.Effect<Learning, LearningNotFoundError | LearningStoreError>;
    /** Deleting a learning that is already gone succeeds. */
    readonly delete: (id: LearningId) => Effect.Effect<void, LearningStoreError>;

    /**
     * Applies a finished run, archives what has aged, and advances the window, all or nothing.
     * `windowStart` must be `coveredUntil`. Applying the same run id again returns the stored run.
     * An operation whose text holds a secret is dropped and counted as rejected.
     */
    readonly applyRun: (
      run: RunFacts & { readonly operations: ReadonlyArray<LearningOperation> },
    ) => Effect.Effect<DreamRun, DreamWindowTakenError | LearningStoreError>;
    /** Leaves the window where it was. `error` is shown to the user, so it must hold no secrets. */
    readonly recordFailedRun: (
      run: RunFacts & { readonly error: string },
    ) => Effect.Effect<DreamRun, LearningStoreError>;
    /** The end of the last successful run's window, or null before the first. */
    readonly coveredUntil: Effect.Effect<IsoDateTime | null, LearningStoreError>;
    /**
     * When the user turned Dreaming on or moved its time, which `changed` says just happened.
     * Stored so a server that was down still knows it missed the first run.
     */
    readonly scheduledSince: (changed: boolean) => Effect.Effect<IsoDateTime, LearningStoreError>;
    /** Newest first. */
    readonly recentRuns: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<DreamRun>, LearningStoreError>;

    /** Active learnings worth giving a new thread unprompted, best first. */
    readonly rankForThread: (input: {
      readonly projectId: ProjectId | null;
      readonly firstMessage: string;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<Learning>, LearningStoreError>;
    /** Keeps the first delivery to a thread and returns it, so its prompt never changes. */
    readonly recordDelivery: (
      input: LearningDelivery & { readonly threadId: ThreadId },
    ) => Effect.Effect<LearningDelivery, LearningStoreError>;
    readonly getDelivery: (
      threadId: ThreadId,
    ) => Effect.Effect<LearningDelivery | null, LearningStoreError>;
    /** Keeps learnings an agent searched for ranked and unarchived, as a delivery does. */
    readonly markUsed: (ids: ReadonlyArray<LearningId>) => Effect.Effect<void, LearningStoreError>;

    /** Emits now and after each change to stored learnings or runs. */
    readonly revisions: Stream.Stream<number>;
  }
>()("t3/learning/LearningStore") {}

const DomainError = Schema.Union([LearningNotFoundError, DreamWindowTakenError]);
type DomainError = typeof DomainError.Type;
const isDomainError = Schema.is(DomainError);

const LearningRow = Schema.Struct({
  ...Learning.fields,
  evidence: Schema.fromJsonString(Learning.fields.evidence),
});
const decodeLearnings = Schema.decodeUnknownEffect(Schema.Array(LearningRow));

const DreamRunRow = Schema.Struct({
  ...DreamRun.fields,
  modelSelection: Schema.fromJsonString(DreamRun.fields.modelSelection),
  changes: Schema.fromJsonString(DreamRun.fields.changes),
});
const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(DreamRunRow));
const encodeRun = Schema.encodeEffect(DreamRunRow);

const LearningIdsJson = Schema.fromJsonString(Schema.Array(LearningId));
const decodeLearningIds = Schema.decodeUnknownEffect(LearningIdsJson);
const encodeLearningIds = Schema.encodeEffect(LearningIdsJson);

/** Letters and digits only, so FTS5 syntax a user types is searched for, never run. */
const words = (text: string): ReadonlyArray<string> => [
  ...new Set(text.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu)),
];

// shortcut: English only, so in other languages function words can count as shared words. A
// document frequency cutoff would fit once there are enough learnings to measure one.
const FUNCTION_WORDS = new Set(
  "the and for you are not but can with this that from when have has was what your will into then them they its our all any use please should would could".split(
    " ",
  ),
);
const topicWords = (text: string) =>
  words(text)
    .filter((word) => word.length >= 3 && !FUNCTION_WORDS.has(word))
    .slice(0, MAX_QUERY_WORDS);

const textOf = (text: LearningText) => `${text.situation}\n${text.guidance}\n${text.reason}`;

const hasSecret = (operation: LearningOperation) =>
  containsSecret(
    [
      operation.type === "reinforce" ? "" : textOf(operation.text),
      ...operation.evidence.map((evidence) => evidence.quote),
    ].join("\n"),
  );

const MS_PER_DAY = Duration.toMillis(Duration.days(1));

/** Preference, then origin, then relevance. All but preferences lose rank as they go unused. */
const rankScore = (
  learning: Learning,
  input: {
    readonly projectId: ProjectId | null;
    readonly topic: ReadonlySet<string>;
    /** 0 to 1, where 1 is the best text match of all candidates. */
    readonly relevance: number;
    readonly nowMs: number;
  },
): number => {
  if (learning.kind === "preference") return 4 + input.relevance;
  const sameProject = learning.projectId !== null && learning.projectId === input.projectId;
  const shared = topicWords(textOf(learning)).filter((word) => input.topic.has(word)).length;
  // One word in common says little about a learning from somewhere else.
  if (!sameProject && shared < 2) return 0;
  const usedAt = Math.max(
    Date.parse(learning.updatedAt),
    learning.lastDeliveredAt === null ? 0 : Date.parse(learning.lastDeliveredAt),
  );
  const ageDays = Math.max(0, input.nowMs - usedAt) / MS_PER_DAY;
  return ((sameProject ? 2 : 0) + input.relevance) * 0.5 ** (ageDays / RANK_HALF_LIFE_DAYS);
};

const make = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const revision = yield* SubscriptionRef.make(DateTime.toEpochMillis(yield* DateTime.now));
  const layerDatabase = LearningsDatabase.layer(
    path.join(path.dirname(dbPath), "learnings.sqlite"),
  );

  // Opened on first use and kept out of the environment: a damaged file must not stop the server,
  // most servers never dream, and no other service may take this for the main database.
  const [openDatabase] = yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      const connection = yield* Scope.fork(scope);
      return yield* Layer.buildWithScope(layerDatabase, connection).pipe(
        Effect.map(Context.get(SqlClient.SqlClient)),
        Effect.onError((cause) => Scope.close(connection, Exit.failCause(cause))),
      );
    }).pipe(Effect.uninterruptible),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );

  const transact = <A, E>(
    operation: string,
    use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
  ): Effect.Effect<A, Extract<E, DomainError> | LearningStoreError> =>
    openDatabase.pipe(
      Effect.flatMap((sql) => sql.withTransaction(use(sql))),
      Effect.mapError((cause) =>
        isDomainError(cause)
          ? (cause as Extract<E, DomainError>)
          : new LearningStoreError({ operation, cause }),
      ),
    );
  /** Uninterrupted, so a cancelled request cannot commit without telling subscribers. */
  const change = <A, E>(
    operation: string,
    use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
  ) =>
    transact(operation, use).pipe(
      Effect.tap(() => SubscriptionRef.update(revision, (current) => current + 1)),
      Effect.uninterruptible,
    );
  const timestamp = Effect.map(DateTime.now, DateTime.formatIso);

  const selectLearnings = (sql: SqlClient.SqlClient, ids: ReadonlyArray<string>) =>
    sql`
      SELECT learning_id AS "id", kind, status, situation, guidance, reason,
        project_id AS "projectId", superseded_by AS "supersededBy",
        reinforced_count AS "reinforcedCount", recurrence_count AS "recurrenceCount",
        created_at AS "createdAt", updated_at AS "updatedAt",
        delivered_count AS "deliveredCount", last_delivered_at AS "lastDeliveredAt",
        (
          SELECT json_group_array(
            json_object('threadId', thread_id, 'sourceKind', source_kind, 'sourceId', source_id,
              'quote', quote, 'observedAt', observed_at)
            ORDER BY observed_at DESC, source_id
          )
          FROM learning_evidence WHERE learning_evidence.learning_id = learnings.learning_id
        ) AS "evidence"
      FROM learnings WHERE ${sql.in("learning_id", ids)}
    `.pipe(
      Effect.flatMap(decodeLearnings),
      Effect.map((found) => {
        const byId = new Map<string, Learning>(found.map((learning) => [learning.id, learning]));
        return ids.flatMap((id) => byId.get(id) ?? []);
      }),
    );

  const selectLearning = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: LearningId) {
    const [learning] = yield* selectLearnings(sql, [id]);
    return learning ?? (yield* new LearningNotFoundError({ learningId: id }));
  });

  const list = Effect.fn("LearningStore.list")((input: LearningListInput) =>
    transact("list learnings", (sql) =>
      Effect.gen(function* () {
        const query = words(input.query ?? "").slice(0, MAX_QUERY_WORDS);
        if (query.length === 0 && (input.query ?? "").trim() !== "") {
          return { learnings: [], total: 0 };
        }
        // shortcut: a run of Chinese or Japanese is one word here, so it matches only from its
        // start. A second index over letter pairs, as thread search has, would find the middle.
        const match = query.map((word) => `"${word}"*`).join(" ");
        const from =
          query.length === 0
            ? sql`learnings`
            : sql`learning_search JOIN learnings ON learnings.seq = learning_search.rowid`;
        const where = sql.and([
          ...(query.length === 0 ? [] : [sql`learning_search MATCH ${match}`]),
          ...(input.kind === undefined ? [] : [sql`kind = ${input.kind}`]),
          ...(input.status === undefined ? [] : [sql`status = ${input.status}`]),
          ...(input.projectId === undefined ? [] : [sql`project_id = ${input.projectId}`]),
        ]);
        const [counted] = yield* sql<{ total: number }>`
          SELECT COUNT(*) AS "total" FROM ${from} WHERE ${where}
        `;
        const rows = yield* sql<{ id: string }>`
          SELECT learning_id AS "id" FROM ${from} WHERE ${where}
          ORDER BY ${query.length === 0 ? sql`updated_at DESC, seq DESC` : sql`bm25(learning_search), seq DESC`}
          LIMIT ${input.limit ?? 50} OFFSET ${input.offset ?? 0}
        `;
        return {
          learnings: yield* selectLearnings(
            sql,
            rows.map((row) => row.id),
          ),
          total: counted?.total ?? 0,
        };
      }),
    ),
  );

  const get = Effect.fn("LearningStore.get")((id: LearningId) =>
    transact("read a learning", (sql) => selectLearning(sql, id)),
  );

  const update = Effect.fn("LearningStore.update")(function* ({
    id,
    ...text
  }: LearningUpdateInput) {
    if (containsSecret(textOf(text))) return yield* new LearningContainsSecretError({});
    const now = yield* timestamp;
    return yield* change("save a learning", (sql) =>
      sql`
        UPDATE learnings SET situation = ${text.situation}, guidance = ${text.guidance},
          reason = ${text.reason}, updated_at = ${now}
        WHERE learning_id = ${id}
      `.pipe(Effect.andThen(selectLearning(sql, id))),
    );
  });

  const setStatus = Effect.fn("LearningStore.setStatus")(function* ({
    id,
    status,
  }: LearningSetStatusInput) {
    const now = yield* timestamp;
    return yield* change("change a learning's status", (sql) =>
      Effect.gen(function* () {
        if (status === "active") {
          yield* sql`
            WITH RECURSIVE replacement (learning_id, superseded_by) AS (
              SELECT learning_id, superseded_by FROM learnings
                WHERE learning_id = (SELECT superseded_by FROM learnings WHERE learning_id = ${id})
              UNION
              SELECT next.learning_id, next.superseded_by
                FROM learnings AS next JOIN replacement ON next.learning_id = replacement.superseded_by
            )
            UPDATE learnings SET status = 'superseded', superseded_by = ${id}, updated_at = ${now}
            WHERE learning_id IN (SELECT learning_id FROM replacement WHERE superseded_by IS NULL)
          `;
        }
        yield* sql`
          UPDATE learnings SET status = ${status}, superseded_by = NULL, updated_at = ${now}
          WHERE learning_id = ${id} AND status <> ${status}
            ${status === "disabled" ? sql`AND status = 'active'` : sql``}
        `;
        return yield* selectLearning(sql, id);
      }),
    );
  });

  const remove = Effect.fn("LearningStore.delete")(function* (id: LearningId) {
    yield* change("delete a learning", (sql) =>
      Effect.gen(function* () {
        yield* sql`
          UPDATE learnings
          SET superseded_by = (SELECT superseded_by FROM learnings WHERE learning_id = ${id})
          WHERE superseded_by = ${id}
        `;
        yield* sql`DELETE FROM learnings WHERE learning_id = ${id}`;
      }),
    );
  });

  const runColumns = (sql: SqlClient.SqlClient) => sql`
    run_id AS "id", trigger_kind AS "trigger", status, window_start AS "windowStart",
    window_end AS "windowEnd", started_at AS "startedAt", finished_at AS "finishedAt",
    model_selection_json AS "modelSelection", thread_count AS "threadCount",
    estimated_input_tokens AS "estimatedInputTokens", changes_json AS "changes",
    rejected_count AS "rejectedCount", clipped_count AS "clippedCount",
    skipped_thread_count AS "skippedThreadCount", error
  `;

  const selectRun = (sql: SqlClient.SqlClient, id: DreamRunId) =>
    sql`SELECT ${runColumns(sql)} FROM dream_runs WHERE run_id = ${id}`.pipe(
      Effect.flatMap(decodeRuns),
      Effect.map(([run]) => run),
    );

  const insertRun = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, run: DreamRun) {
    const row = yield* encodeRun(run);
    // A run that failed and is then applied under the same id becomes the success it ended as.
    yield* sql`
      INSERT OR REPLACE INTO dream_runs (run_id, trigger_kind, status, window_start, window_end,
        started_at, finished_at, model_selection_json, thread_count, estimated_input_tokens,
        changes_json, rejected_count, clipped_count, skipped_thread_count, error)
      VALUES (${row.id}, ${row.trigger}, ${row.status}, ${row.windowStart}, ${row.windowEnd},
        ${row.startedAt}, ${row.finishedAt}, ${row.modelSelection}, ${row.threadCount},
        ${row.estimatedInputTokens}, ${row.changes}, ${row.rejectedCount}, ${row.clippedCount},
        ${row.skippedThreadCount}, ${row.error})
    `;
    return run;
  });

  const selectCoveredUntil = (sql: SqlClient.SqlClient) =>
    sql<{ end: string | null }>`
      SELECT MAX(window_end) AS "end" FROM dream_runs WHERE status = 'succeeded'
    `.pipe(Effect.map(([row]) => row?.end ?? null));

  const scheduledSince = Effect.fn("LearningStore.scheduledSince")(function* (changed: boolean) {
    const now = yield* timestamp;
    return yield* transact("save the schedule", (sql) =>
      sql<{ since: string }>`
        INSERT INTO dream_schedule (only_row, set_at) VALUES (1, ${now})
        ON CONFLICT (only_row) DO UPDATE SET set_at = ${changed ? sql`excluded.set_at` : sql`set_at`}
        RETURNING set_at AS "since"
      `.pipe(Effect.map(([row]) => row?.since ?? now)),
    );
  });

  const addEvidence = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    learningId: LearningId,
    evidence: Evidence,
  ) {
    for (const { threadId, sourceKind, sourceId, quote, observedAt } of evidence) {
      yield* sql`
        INSERT OR IGNORE INTO learning_evidence
          (learning_id, thread_id, source_kind, source_id, quote, observed_at)
        VALUES (${learningId}, ${threadId}, ${sourceKind}, ${sourceId}, ${quote}, ${observedAt})
      `;
    }
    yield* sql`
      DELETE FROM learning_evidence
      WHERE learning_id = ${learningId} AND (source_id, quote) NOT IN (
        SELECT source_id, quote FROM learning_evidence WHERE learning_id = ${learningId}
        ORDER BY observed_at DESC, source_id LIMIT ${MAX_EVIDENCE_PER_LEARNING}
      )
    `;
  });

  /** Returns what changed, which is nothing when the learning is gone or no longer applies. */
  const applyOperation = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    operation: LearningOperation,
    now: IsoDateTime,
  ) {
    switch (operation.type) {
      case "create": {
        const id = LearningId.make(`learning:${yield* random.uuidV4()}`);
        const { kind, text, projectId } = operation;
        yield* sql`
          INSERT INTO learnings (learning_id, kind, status, situation, guidance, reason, project_id,
            created_at, updated_at)
          VALUES (${id}, ${kind}, 'active', ${text.situation}, ${text.guidance}, ${text.reason},
            ${projectId}, ${now}, ${now})
        `;
        yield* addEvidence(sql, id, operation.evidence);
        const superseded = yield* sql<{ id: LearningId }>`
          UPDATE learnings SET status = 'superseded', superseded_by = ${id}, updated_at = ${now}
          WHERE learning_id = ${operation.supersedes} AND status IN ('active', 'archived')
          RETURNING learning_id AS "id"
        `;
        return [
          { learningId: id, change: "created" as const },
          ...superseded.map((row) => ({ learningId: row.id, change: "superseded" as const })),
        ];
      }
      case "reinforce": {
        // Seen again, so an archived learning is current after all. The user's own switch stays.
        const reinforced = yield* sql`
          UPDATE learnings SET reinforced_count = reinforced_count + 1, updated_at = ${now},
            status = CASE status WHEN 'archived' THEN 'active' ELSE status END
          WHERE learning_id = ${operation.learningId}
          RETURNING learning_id
        `;
        if (reinforced.length === 0) return [];
        yield* addEvidence(sql, operation.learningId, operation.evidence);
        return [{ learningId: operation.learningId, change: "reinforced" as const }];
      }
      case "recur": {
        const { situation, guidance, reason } = operation.text;
        const recurred = yield* sql`
          UPDATE learnings SET situation = ${situation}, guidance = ${guidance},
            reason = ${reason}, recurrence_count = recurrence_count + 1, updated_at = ${now}
          WHERE learning_id = ${operation.learningId} AND status = 'active'
          RETURNING learning_id
        `;
        if (recurred.length === 0) return [];
        yield* addEvidence(sql, operation.learningId, operation.evidence);
        return [{ learningId: operation.learningId, change: "recurred" as const }];
      }
    }
  });

  const applyRun = Effect.fn("LearningStore.applyRun")(function* ({
    operations,
    ...facts
  }: RunFacts & { readonly operations: ReadonlyArray<LearningOperation> }) {
    const nowDate = yield* DateTime.now;
    const now = DateTime.formatIso(nowDate);
    const unusedSince = DateTime.formatIso(
      DateTime.subtract(nowDate, { days: ARCHIVE_AFTER_DAYS }),
    );
    const accepted = operations.filter((operation) => !hasSecret(operation));
    return yield* change("save a run", (sql) =>
      Effect.gen(function* () {
        const existing = yield* selectRun(sql, facts.id);
        if (existing?.status === "succeeded") return existing;
        const { windowStart, windowEnd } = facts;
        const coveredUntil = yield* selectCoveredUntil(sql);
        if (coveredUntil !== null && (windowStart !== coveredUntil || windowEnd < coveredUntil)) {
          return yield* new DreamWindowTakenError({ windowStart, windowEnd, coveredUntil });
        }
        const changes = yield* Effect.forEach(accepted, (operation) =>
          applyOperation(sql, operation, now),
        );
        const archived = yield* sql<{ id: LearningId }>`
          UPDATE learnings SET status = 'archived'
          WHERE status = 'active' AND kind <> 'preference'
            AND MAX(updated_at, COALESCE(last_delivered_at, '')) < ${unusedSince}
          RETURNING learning_id AS "id"
        `;
        return yield* insertRun(sql, {
          ...facts,
          status: "succeeded",
          finishedAt: now,
          changes: [
            ...changes.flat(),
            ...archived.map((row) => ({ learningId: row.id, change: "archived" as const })),
          ],
          rejectedCount: facts.rejectedCount + operations.length - accepted.length,
          error: null,
        });
      }),
    );
  });

  const recordFailedRun = Effect.fn("LearningStore.recordFailedRun")(function* ({
    error,
    ...facts
  }: RunFacts & { readonly error: string }) {
    const now = yield* timestamp;
    return yield* change("save a run", (sql) =>
      Effect.gen(function* () {
        const existing = yield* selectRun(sql, facts.id);
        if (existing?.status === "succeeded") return existing;
        return yield* insertRun(sql, {
          ...facts,
          status: "failed",
          finishedAt: now,
          changes: [],
          error,
        });
      }),
    );
  });

  const recentRuns = Effect.fn("LearningStore.recentRuns")((limit: number) =>
    transact("list runs", (sql) =>
      sql`
        SELECT ${runColumns(sql)} FROM dream_runs ORDER BY finished_at DESC, rowid DESC
        LIMIT ${limit}
      `.pipe(Effect.flatMap(decodeRuns)),
    ),
  );

  const rankForThread = Effect.fn("LearningStore.rankForThread")(function* (input: {
    readonly projectId: ProjectId | null;
    readonly firstMessage: string;
    readonly limit: number;
  }) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const topic = topicWords(input.firstMessage);
    return yield* transact("rank learnings", (sql) =>
      Effect.gen(function* () {
        // bm25 is lower for better matches, and never above zero.
        const matches =
          topic.length === 0
            ? []
            : yield* sql<{ id: string; bm25: number }>`
                SELECT learning_id AS "id", bm25(learning_search) AS "bm25"
                FROM learning_search JOIN learnings ON learnings.seq = learning_search.rowid
                WHERE learning_search MATCH ${topic.map((word) => `"${word}"`).join(" OR ")}
                  AND status = 'active'
                ORDER BY bm25(learning_search) LIMIT 200
              `;
        const best = matches[0]?.bm25 ?? 0;
        const relevance = new Map(
          matches.map((row) => [row.id, best === 0 ? 0 : row.bm25 / best] as const),
        );
        const always = yield* sql<{ id: string }>`
          SELECT learning_id AS "id" FROM learnings
          WHERE status = 'active' AND (kind = 'preference' OR project_id = ${input.projectId})
          ORDER BY updated_at DESC LIMIT 500
        `;
        const candidates = yield* selectLearnings(sql, [
          ...new Set([...relevance.keys(), ...always.map((row) => row.id)]),
        ]);
        const topicSet = new Set(topic);
        return candidates
          .filter(({ kind, projectId }) => kind !== "project_fact" || projectId === input.projectId)
          .map((learning) => ({
            learning,
            score: rankScore(learning, {
              projectId: input.projectId,
              topic: topicSet,
              relevance: relevance.get(learning.id) ?? 0,
              nowMs,
            }),
          }))
          .filter(({ score }) => score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, input.limit)
          .map(({ learning }) => learning);
      }),
    );
  });

  const selectDelivery = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
  ) {
    const [row] = yield* sql<{ block: string; ids: string }>`
      SELECT block, learning_ids_json AS "ids" FROM learning_deliveries
      WHERE thread_id = ${threadId}
    `;
    return row === undefined
      ? null
      : { block: row.block, learningIds: yield* decodeLearningIds(row.ids) };
  });

  const recordDelivery = Effect.fn("LearningStore.recordDelivery")(function* ({
    threadId,
    block,
    learningIds,
  }: LearningDelivery & { readonly threadId: ThreadId }) {
    const now = yield* timestamp;
    return yield* transact("save a delivery", (sql) =>
      Effect.gen(function* () {
        const existing = yield* selectDelivery(sql, threadId);
        if (existing !== null) return existing;
        yield* sql`
          INSERT INTO learning_deliveries (thread_id, block, learning_ids_json, delivered_at)
          VALUES (${threadId}, ${block}, ${yield* encodeLearningIds(learningIds)}, ${now})
        `;
        yield* sql`
          UPDATE learnings SET delivered_count = delivered_count + 1, last_delivered_at = ${now}
          WHERE ${sql.in("learning_id", learningIds)}
        `;
        return { block, learningIds };
      }),
    );
  });

  const markUsed = Effect.fn("LearningStore.markUsed")(function* (ids: ReadonlyArray<LearningId>) {
    if (ids.length === 0) return;
    const now = yield* timestamp;
    yield* transact(
      "mark learnings as used",
      (sql) => sql`
        UPDATE learnings SET last_delivered_at = ${now} WHERE ${sql.in("learning_id", ids)}
      `,
    );
  });

  return LearningStore.of({
    list,
    get,
    update,
    setStatus,
    delete: remove,
    applyRun,
    recordFailedRun,
    coveredUntil: transact("read the last run", selectCoveredUntil).pipe(
      Effect.withSpan("LearningStore.coveredUntil"),
    ),
    scheduledSince,
    recentRuns,
    rankForThread,
    recordDelivery,
    getDelivery: Effect.fn("LearningStore.getDelivery")((threadId) =>
      transact("read a delivery", (sql) => selectDelivery(sql, threadId)),
    ),
    markUsed,
    revisions: SubscriptionRef.changes(revision),
  });
});

export const layer = Layer.effect(LearningStore, make);
