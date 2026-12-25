import {
  BoundaryPolicyMode,
  BoundaryPolicyRule,
  BoundaryPolicyRuleId,
  BoundaryPolicyScope,
  BoundaryTargetKind,
  DecisionItem,
  DecisionItemId,
  DecisionKind,
  type DecisionResolution,
  DecisionStatus,
  Sha256Hex,
} from "@t3tools/contracts/decisionQueue";
import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export class DecisionQueueStorageError extends Schema.TaggedError<DecisionQueueStorageError>()(
  "DecisionQueueStorageError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} in the T4 decision queue store.`;
  }
}

export class DecisionQueueDecodeError extends Schema.TaggedError<DecisionQueueDecodeError>()(
  "DecisionQueueDecodeError",
  {
    entity: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Stored ${this.entity} record is malformed.`;
  }
}

export type DecisionQueueStoreError = DecisionQueueStorageError | DecisionQueueDecodeError;

const PolicyRowSchema = Schema.Struct({
  id: BoundaryPolicyRuleId,
  scope: BoundaryPolicyScope,
  company_id: Schema.NullOr(TrimmedNonEmptyString),
  target_kind: BoundaryTargetKind,
  target_id: TrimmedNonEmptyString,
  mode: BoundaryPolicyMode,
  allow_file_sharing: Schema.Number,
  updated_at: IsoDateTime,
});

const DecisionRowSchema = Schema.Struct({
  id: DecisionItemId,
  kind: DecisionKind,
  status: DecisionStatus,
  company_id: Schema.NullOr(TrimmedNonEmptyString),
  actor_agent: TrimmedNonEmptyString,
  source_thread_id: Schema.NullOr(ThreadId),
  target_kind: BoundaryTargetKind,
  target_id: TrimmedNonEmptyString,
  target_label: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  proposed_action: TrimmedNonEmptyString,
  payload_preview: Schema.String,
  payload_hash: Sha256Hex,
  private_content: Schema.NullOr(Schema.String),
  decision_note: Schema.NullOr(Schema.String),
  decided_by: Schema.NullOr(TrimmedNonEmptyString),
  created_at: IsoDateTime,
  decided_at: Schema.NullOr(IsoDateTime),
  executed_at: Schema.NullOr(IsoDateTime),
});

const decodePolicyRow = Schema.decodeUnknownEffect(PolicyRowSchema);
const decodeDecisionRow = Schema.decodeUnknownEffect(DecisionRowSchema);

const toPolicyRule = (row: typeof PolicyRowSchema.Type): BoundaryPolicyRule => ({
  id: row.id,
  scope: row.scope,
  companyId: row.company_id,
  targetKind: row.target_kind,
  targetId: row.target_id,
  mode: row.mode,
  allowFileSharing: row.allow_file_sharing !== 0,
  updatedAt: row.updated_at,
});

const toDecisionItem = (row: typeof DecisionRowSchema.Type): DecisionItem => ({
  id: row.id,
  kind: row.kind,
  status: row.status,
  companyId: row.company_id,
  actorAgent: row.actor_agent,
  sourceThreadId: row.source_thread_id,
  targetKind: row.target_kind,
  targetId: row.target_id,
  targetLabel: row.target_label,
  summary: row.summary,
  proposedAction: row.proposed_action,
  payloadPreview: row.payload_preview,
  payloadHash: row.payload_hash,
  ...(row.private_content === null ? {} : { privateContent: row.private_content }),
  decisionNote: row.decision_note,
  decidedBy: row.decided_by,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
  executedAt: row.executed_at,
});

const companyKeyOf = (companyId: string | null): string => companyId ?? "";

const mapSqlError = (operation: string) => (cause: unknown) =>
  new DecisionQueueStorageError({ operation, cause });

const decodePolicy = (raw: unknown) =>
  decodePolicyRow(raw).pipe(
    Effect.map(toPolicyRule),
    Effect.mapError(
      (cause) => new DecisionQueueDecodeError({ entity: "BoundaryPolicyRule", cause }),
    ),
  );

const decodeDecision = (raw: unknown) =>
  decodeDecisionRow(raw).pipe(
    Effect.map(toDecisionItem),
    Effect.mapError((cause) => new DecisionQueueDecodeError({ entity: "DecisionItem", cause })),
  );

export class DecisionQueueStore extends Context.Service<
  DecisionQueueStore,
  {
    readonly upsertPolicy: (
      rule: BoundaryPolicyRule,
    ) => Effect.Effect<BoundaryPolicyRule, DecisionQueueStoreError>;
    readonly findPolicyById: (
      id: BoundaryPolicyRuleId,
    ) => Effect.Effect<Option.Option<BoundaryPolicyRule>, DecisionQueueStoreError>;
    readonly findMatchingPolicy: (input: {
      readonly scope: BoundaryPolicyScope;
      readonly companyId: string | null;
      readonly targetKind: BoundaryTargetKind;
      readonly targetId: string;
    }) => Effect.Effect<Option.Option<BoundaryPolicyRule>, DecisionQueueStoreError>;
    readonly listPolicies: (filter?: {
      readonly scope?: BoundaryPolicyScope | undefined;
      readonly companyId?: string | null | undefined;
      readonly targetKind?: BoundaryTargetKind | undefined;
    }) => Effect.Effect<ReadonlyArray<BoundaryPolicyRule>, DecisionQueueStoreError>;
    readonly revokePolicyAndQuarantine: (input: {
      readonly rule: BoundaryPolicyRule;
      readonly reason: string;
      readonly now: IsoDateTime;
    }) => Effect.Effect<
      { readonly rule: BoundaryPolicyRule; readonly quarantinedCount: number },
      DecisionQueueStoreError
    >;
    readonly insertDecisionIdempotent: (input: {
      readonly item: DecisionItem;
      readonly idempotencyKey: string | null;
    }) => Effect.Effect<
      { readonly item: DecisionItem; readonly inserted: boolean },
      DecisionQueueStoreError
    >;
    readonly findDecisionById: (
      decisionId: DecisionItemId,
    ) => Effect.Effect<Option.Option<DecisionItem>, DecisionQueueStoreError>;
    readonly listDecisions: (filter: {
      readonly companyId?: string | null | undefined;
      readonly actorAgent?: string | undefined;
      readonly kind?: DecisionKind | undefined;
      readonly status?: DecisionStatus | undefined;
      readonly statuses?: ReadonlyArray<DecisionStatus> | undefined;
      readonly sourceThreadId?: ThreadId | undefined;
      readonly excludeQuarantined: boolean;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<DecisionItem>, DecisionQueueStoreError>;
    readonly resolvePendingDecision: (input: {
      readonly decisionId: DecisionItemId;
      readonly resolution: DecisionResolution;
      readonly decidedBy: string;
      readonly decisionNote: string | null;
      readonly decidedAt: IsoDateTime;
      readonly expectedPayloadHash?: string | undefined;
    }) => Effect.Effect<Option.Option<DecisionItem>, DecisionQueueStoreError>;
    readonly claimApprovedExecution: (input: {
      readonly decisionId: DecisionItemId;
      readonly expectedPayloadHash: string;
      readonly executedAt: IsoDateTime;
    }) => Effect.Effect<Option.Option<DecisionItem>, DecisionQueueStoreError>;
    readonly setDecisionNote: (input: {
      readonly decisionId: DecisionItemId;
      readonly note: string;
    }) => Effect.Effect<void, DecisionQueueStoreError>;
  }
>()("t3/t4/policy/DecisionQueueStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Self-contained DDL bootstrap so T4 policy tables never collide with upstream T3 migrations.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_boundary_policies (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK (scope IN ('personal', 'company')),
      company_id TEXT,
      company_key TEXT NOT NULL,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('agent-reply', 'website', 'channel', 'connector', 'file-transfer', 'release')),
      target_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('off', 'read-only', 'ask-before-changes', 'owner-review', 'full-access')),
      allow_file_sharing INTEGER NOT NULL DEFAULT 0 CHECK (allow_file_sharing IN (0, 1)),
      updated_at TEXT NOT NULL,
      UNIQUE (scope, company_key, target_kind, target_id)
    )
  `.pipe(Effect.mapError(mapSqlError("bootstrap t4_boundary_policies")));

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_boundary_policies_lookup
      ON t4_boundary_policies (scope, company_key, target_kind, target_id)
  `.pipe(Effect.mapError(mapSqlError("bootstrap t4_boundary_policies index")));

  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_decision_queue (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('agent-reply-review', 'website-action', 'channel-send', 'connector-mutation', 'file-transfer', 'release-approval')),
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'quarantined', 'expired', 'executed')),
      company_id TEXT,
      actor_agent TEXT NOT NULL,
      source_thread_id TEXT,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('agent-reply', 'website', 'channel', 'connector', 'file-transfer', 'release')),
      target_id TEXT NOT NULL,
      target_label TEXT NOT NULL,
      summary TEXT NOT NULL,
      proposed_action TEXT NOT NULL,
      payload_preview TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      private_content TEXT,
      idempotency_key TEXT,
      decision_note TEXT,
      decided_by TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      executed_at TEXT
    )
  `.pipe(Effect.mapError(mapSqlError("bootstrap t4_decision_queue")));

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_decision_queue_status_created
      ON t4_decision_queue (status, created_at DESC)
  `.pipe(Effect.mapError(mapSqlError("bootstrap t4_decision_queue status index")));

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_decision_queue_company_target
      ON t4_decision_queue (company_id, target_kind, target_id, status)
  `.pipe(Effect.mapError(mapSqlError("bootstrap t4_decision_queue target index")));

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_t4_decision_queue_idempotency
      ON t4_decision_queue (idempotency_key)
      WHERE idempotency_key IS NOT NULL
  `.pipe(Effect.mapError(mapSqlError("bootstrap t4_decision_queue idempotency index")));

  const upsertPolicyRow = Effect.fn("DecisionQueueStore.upsertPolicyRow")(function* (
    rule: BoundaryPolicyRule,
  ) {
    const rows = yield* sql`
      INSERT INTO t4_boundary_policies (
        id,
        scope,
        company_id,
        company_key,
        target_kind,
        target_id,
        mode,
        allow_file_sharing,
        updated_at
      )
      VALUES (
        ${rule.id},
        ${rule.scope},
        ${rule.companyId},
        ${companyKeyOf(rule.companyId)},
        ${rule.targetKind},
        ${rule.targetId},
        ${rule.mode},
        ${rule.allowFileSharing ? 1 : 0},
        ${rule.updatedAt}
      )
      ON CONFLICT (scope, company_key, target_kind, target_id) DO UPDATE SET
        mode = excluded.mode,
        allow_file_sharing = excluded.allow_file_sharing,
        updated_at = excluded.updated_at
      RETURNING
        id,
        scope,
        company_id,
        target_kind,
        target_id,
        mode,
        allow_file_sharing,
        updated_at
    `.pipe(Effect.mapError(mapSqlError("upsert boundary policy")));
    return yield* decodePolicy(rows[0]);
  });

  const findPolicyById: DecisionQueueStore["Service"]["findPolicyById"] = Effect.fn(
    "DecisionQueueStore.findPolicyById",
  )(function* (id) {
    const rows = yield* sql`
      SELECT
        id,
        scope,
        company_id,
        target_kind,
        target_id,
        mode,
        allow_file_sharing,
        updated_at
      FROM t4_boundary_policies
      WHERE id = ${id}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("find boundary policy by id")));
    if (rows.length === 0) return Option.none();
    return Option.some(yield* decodePolicy(rows[0]));
  });

  const findMatchingPolicy: DecisionQueueStore["Service"]["findMatchingPolicy"] = Effect.fn(
    "DecisionQueueStore.findMatchingPolicy",
  )(function* ({ scope, companyId, targetKind, targetId }) {
    const companyKey = companyKeyOf(companyId);
    const rows = yield* sql`
      SELECT
        id,
        scope,
        company_id,
        target_kind,
        target_id,
        mode,
        allow_file_sharing,
        updated_at
      FROM t4_boundary_policies
      WHERE scope = ${scope}
        AND company_key = ${companyKey}
        AND target_kind = ${targetKind}
        AND target_id IN (${targetId}, '*')
      ORDER BY CASE WHEN target_id = ${targetId} THEN 0 ELSE 1 END ASC
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("find matching boundary policy")));
    if (rows.length === 0) return Option.none();
    return Option.some(yield* decodePolicy(rows[0]));
  });

  const listPolicies: DecisionQueueStore["Service"]["listPolicies"] = Effect.fn(
    "DecisionQueueStore.listPolicies",
  )(function* (filter) {
    const conditions: Array<Statement.Fragment> = [];
    if (filter?.scope !== undefined) {
      conditions.push(sql`scope = ${filter.scope}`);
    }
    if (filter?.companyId !== undefined) {
      conditions.push(
        filter.companyId === null ? sql`company_id IS NULL` : sql`company_id = ${filter.companyId}`,
      );
    }
    if (filter?.targetKind !== undefined) {
      conditions.push(sql`target_kind = ${filter.targetKind}`);
    }
    const whereClause = conditions.length > 0 ? sql`WHERE ${sql.and(conditions)}` : sql``;
    const rows = yield* sql`
      SELECT
        id,
        scope,
        company_id,
        target_kind,
        target_id,
        mode,
        allow_file_sharing,
        updated_at
      FROM t4_boundary_policies
      ${whereClause}
      ORDER BY updated_at DESC, id ASC
    `.pipe(Effect.mapError(mapSqlError("list boundary policies")));
    return yield* Effect.forEach(rows, decodePolicy);
  });

  const revokePolicyAndQuarantine: DecisionQueueStore["Service"]["revokePolicyAndQuarantine"] =
    Effect.fn("DecisionQueueStore.revokePolicyAndQuarantine")(function* ({ rule, reason, now }) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const revokedRule = yield* upsertPolicyRow({
              ...rule,
              mode: "off",
              allowFileSharing: false,
              updatedAt: now,
            });
            const scopeClause =
              revokedRule.scope === "personal"
                ? sql`company_id IS NULL`
                : sql`company_id = ${revokedRule.companyId}`;
            const targetClause =
              revokedRule.targetId === "*" ? sql`1 = 1` : sql`target_id = ${revokedRule.targetId}`;
            const quarantinedRows = yield* sql`
              UPDATE t4_decision_queue
              SET
                status = 'quarantined',
                decision_note = ${reason},
                decided_at = ${now}
              WHERE status = 'pending'
                AND ${scopeClause}
                AND target_kind = ${revokedRule.targetKind}
                AND ${targetClause}
              RETURNING id
            `.pipe(Effect.mapError(mapSqlError("quarantine pending decisions")));
            return {
              rule: revokedRule,
              quarantinedCount: quarantinedRows.length,
            };
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(
                new DecisionQueueStorageError({
                  operation: "revoke policy and quarantine pending decisions",
                  cause,
                }),
              ),
          }),
        );
    });

  const insertDecisionIdempotent: DecisionQueueStore["Service"]["insertDecisionIdempotent"] =
    Effect.fn("DecisionQueueStore.insertDecisionIdempotent")(function* ({ item, idempotencyKey }) {
      const insertedRows = yield* sql`
        INSERT INTO t4_decision_queue (
          id,
          kind,
          status,
          company_id,
          actor_agent,
          source_thread_id,
          target_kind,
          target_id,
          target_label,
          summary,
          proposed_action,
          payload_preview,
          payload_hash,
          private_content,
          idempotency_key,
          decision_note,
          decided_by,
          created_at,
          decided_at,
          executed_at
        )
        VALUES (
          ${item.id},
          ${item.kind},
          ${item.status},
          ${item.companyId},
          ${item.actorAgent},
          ${item.sourceThreadId},
          ${item.targetKind},
          ${item.targetId},
          ${item.targetLabel},
          ${item.summary},
          ${item.proposedAction},
          ${item.payloadPreview},
          ${item.payloadHash},
          ${item.privateContent ?? null},
          ${idempotencyKey},
          ${item.decisionNote},
          ${item.decidedBy},
          ${item.createdAt},
          ${item.decidedAt},
          ${item.executedAt}
        )
        ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
        RETURNING
          id,
          kind,
          status,
          company_id,
          actor_agent,
          source_thread_id,
          target_kind,
          target_id,
          target_label,
          summary,
          proposed_action,
          payload_preview,
          payload_hash,
          private_content,
          decision_note,
          decided_by,
          created_at,
          decided_at,
          executed_at
      `.pipe(Effect.mapError(mapSqlError("insert decision")));

      if (insertedRows.length > 0) {
        return { item: yield* decodeDecision(insertedRows[0]), inserted: true };
      }

      if (idempotencyKey === null) {
        return yield* new DecisionQueueStorageError({
          operation: "insert decision",
          cause: new Error("Decision insert returned no row without an idempotency key."),
        });
      }

      const existingRows = yield* sql`
        SELECT
          id,
          kind,
          status,
          company_id,
          actor_agent,
          source_thread_id,
          target_kind,
          target_id,
          target_label,
          summary,
          proposed_action,
          payload_preview,
          payload_hash,
          private_content,
          decision_note,
          decided_by,
          created_at,
          decided_at,
          executed_at
        FROM t4_decision_queue
        WHERE idempotency_key = ${idempotencyKey}
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError("find existing decision by idempotency key")));

      if (existingRows.length === 0) {
        return yield* new DecisionQueueStorageError({
          operation: "find existing decision by idempotency key",
          cause: new Error("Idempotent decision row disappeared after conflict."),
        });
      }

      return { item: yield* decodeDecision(existingRows[0]), inserted: false };
    });

  const findDecisionById: DecisionQueueStore["Service"]["findDecisionById"] = Effect.fn(
    "DecisionQueueStore.findDecisionById",
  )(function* (decisionId) {
    const rows = yield* sql`
      SELECT
        id,
        kind,
        status,
        company_id,
        actor_agent,
        source_thread_id,
        target_kind,
        target_id,
        target_label,
        summary,
        proposed_action,
        payload_preview,
        payload_hash,
        private_content,
        decision_note,
        decided_by,
        created_at,
        decided_at,
        executed_at
      FROM t4_decision_queue
      WHERE id = ${decisionId}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("find decision by id")));
    if (rows.length === 0) return Option.none();
    return Option.some(yield* decodeDecision(rows[0]));
  });

  const listDecisions: DecisionQueueStore["Service"]["listDecisions"] = Effect.fn(
    "DecisionQueueStore.listDecisions",
  )(function* (filter) {
    const conditions: Array<Statement.Fragment> = [];
    if (filter.companyId !== undefined) {
      conditions.push(
        filter.companyId === null ? sql`company_id IS NULL` : sql`company_id = ${filter.companyId}`,
      );
    }
    if (filter.actorAgent !== undefined) {
      conditions.push(sql`actor_agent = ${filter.actorAgent}`);
    }
    if (filter.kind !== undefined) {
      conditions.push(sql`kind = ${filter.kind}`);
    }
    if (filter.status !== undefined) {
      conditions.push(sql`status = ${filter.status}`);
    }
    if (filter.statuses !== undefined && filter.statuses.length > 0) {
      conditions.push(sql`${sql.in("status", filter.statuses)}`);
    }
    if (filter.sourceThreadId !== undefined) {
      conditions.push(sql`source_thread_id = ${filter.sourceThreadId}`);
    }
    if (filter.excludeQuarantined) {
      conditions.push(sql`status != 'quarantined'`);
    }
    const whereClause = conditions.length > 0 ? sql`WHERE ${sql.and(conditions)}` : sql``;
    const rows = yield* sql`
      SELECT
        id,
        kind,
        status,
        company_id,
        actor_agent,
        source_thread_id,
        target_kind,
        target_id,
        target_label,
        summary,
        proposed_action,
        payload_preview,
        payload_hash,
        private_content,
        decision_note,
        decided_by,
        created_at,
        decided_at,
        executed_at
      FROM t4_decision_queue
      ${whereClause}
      ORDER BY created_at DESC, id DESC
      LIMIT ${filter.limit}
    `.pipe(Effect.mapError(mapSqlError("list decisions")));
    return yield* Effect.forEach(rows, decodeDecision);
  });

  const resolvePendingDecision: DecisionQueueStore["Service"]["resolvePendingDecision"] = Effect.fn(
    "DecisionQueueStore.resolvePendingDecision",
  )(function* ({
    decisionId,
    resolution,
    decidedBy,
    decisionNote,
    decidedAt,
    expectedPayloadHash,
  }) {
    const hashCondition =
      expectedPayloadHash === undefined ? sql`1 = 1` : sql`payload_hash = ${expectedPayloadHash}`;
    const rows = yield* sql`
      UPDATE t4_decision_queue
      SET
        status = ${resolution},
        decided_by = ${decidedBy},
        decision_note = ${decisionNote},
        decided_at = ${decidedAt}
      WHERE id = ${decisionId}
        AND status = 'pending'
        AND ${hashCondition}
      RETURNING
        id,
        kind,
        status,
        company_id,
        actor_agent,
        source_thread_id,
        target_kind,
        target_id,
        target_label,
        summary,
        proposed_action,
        payload_preview,
        payload_hash,
        private_content,
        decision_note,
        decided_by,
        created_at,
        decided_at,
        executed_at
    `.pipe(Effect.mapError(mapSqlError("resolve pending decision")));
    if (rows.length === 0) return Option.none();
    return Option.some(yield* decodeDecision(rows[0]));
  });

  const claimApprovedExecution: DecisionQueueStore["Service"]["claimApprovedExecution"] = Effect.fn(
    "DecisionQueueStore.claimApprovedExecution",
  )(function* ({ decisionId, expectedPayloadHash, executedAt }) {
    const rows = yield* sql`
      UPDATE t4_decision_queue
      SET
        status = 'executed',
        executed_at = ${executedAt}
      WHERE id = ${decisionId}
        AND status = 'approved'
        AND executed_at IS NULL
        AND payload_hash = ${expectedPayloadHash}
      RETURNING
        id,
        kind,
        status,
        company_id,
        actor_agent,
        source_thread_id,
        target_kind,
        target_id,
        target_label,
        summary,
        proposed_action,
        payload_preview,
        payload_hash,
        private_content,
        decision_note,
        decided_by,
        created_at,
        decided_at,
        executed_at
    `.pipe(Effect.mapError(mapSqlError("claim approved decision execution")));
    if (rows.length === 0) return Option.none();
    return Option.some(yield* decodeDecision(rows[0]));
  });

  const setDecisionNote: DecisionQueueStore["Service"]["setDecisionNote"] = Effect.fn(
    "DecisionQueueStore.setDecisionNote",
  )(function* ({ decisionId, note }) {
    yield* sql`UPDATE t4_decision_queue SET decision_note = ${note} WHERE id = ${decisionId}`.pipe(
      Effect.mapError(mapSqlError("note what became of a decision")),
    );
  });

  return DecisionQueueStore.of({
    upsertPolicy: upsertPolicyRow,
    findPolicyById,
    findMatchingPolicy,
    listPolicies,
    revokePolicyAndQuarantine,
    insertDecisionIdempotent,
    findDecisionById,
    listDecisions,
    resolvePendingDecision,
    claimApprovedExecution,
    setDecisionNote,
  });
});

export const layer = Layer.effect(DecisionQueueStore, make);
