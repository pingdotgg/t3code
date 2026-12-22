// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous SHA-256 actionHash and approval UUIDs
import * as NodeCrypto from "node:crypto";

import {
  AgentProfileId,
  type McpApprovalRecord,
  McpApprovalStatus,
  StretchInitiator,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpAuditStore from "./McpAuditStore.ts";
import {
  evaluateMcpApprovalDecision,
  evaluateMcpExecutionClaim,
} from "./McpApprovalStateMachine.ts";

const DEFAULT_APPROVAL_TTL_MS = 24 * 3600_000;

export class McpApprovalValidationError extends Schema.TaggedError<McpApprovalValidationError>()(
  "McpApprovalValidationError",
  {
    field: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid approval request field "${this.field}": ${this.reason}.`;
  }
}

export class McpApprovalNotFoundError extends Schema.TaggedError<McpApprovalNotFoundError>()(
  "McpApprovalNotFoundError",
  {
    approvalId: Schema.String,
  },
) {
  override get message(): string {
    return `MCP approval "${this.approvalId}" was not found.`;
  }
}

export class McpApprovalStateError extends Schema.TaggedError<McpApprovalStateError>()(
  "McpApprovalStateError",
  {
    approvalId: Schema.String,
    status: Schema.String,
    reason: Schema.Literals([
      "expired",
      "already_decided",
      "not_approved",
      "hash_mismatch",
      "scope_revoked",
      "already_executed",
      "invalid_stored_params",
    ]),
  },
) {
  override get message(): string {
    return `MCP approval "${this.approvalId}" cannot proceed (${this.reason}, status=${this.status}).`;
  }
}

export class McpApprovalPersistenceError extends Schema.TaggedError<McpApprovalPersistenceError>()(
  "McpApprovalPersistenceError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `MCP approval persistence failed during ${this.operation}.`;
  }
}

export type McpApprovalError =
  | McpApprovalValidationError
  | McpApprovalNotFoundError
  | McpApprovalStateError
  | McpApprovalPersistenceError
  | McpAuditStore.McpAuditStoreError;

export interface CreateApprovalRequestInput {
  readonly threadId: ThreadId | null;
  readonly agentProfileId: AgentProfileId | null;
  readonly initiator: StretchInitiator;
  readonly toolName: string;
  readonly scopeKey: string;
  readonly params: unknown;
  readonly why: string;
  readonly counterArgument: string;
  readonly matchedRuleId?: string | null;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

export interface DecideApprovalInput {
  readonly approvalId: string;
  readonly decision: "approve" | "deny";
  readonly note?: string | null;
  readonly nowMs?: number;
}

export interface ConsumeAndExecuteInput<A, E, R> {
  readonly approvalId: string;
  readonly expectedHash?: string;
  readonly verifyLiveScope: (approval: McpApprovalRecord) => Effect.Effect<boolean, E, R>;
  readonly executeStoredParams: (
    params: unknown,
    approval: McpApprovalRecord,
  ) => Effect.Effect<A, E, R>;
  readonly nowMs?: number;
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (seen.has(value)) {
    throw new Error("Cannot canonicalize circular structure.");
  }
  seen.add(value);

  if (Array.isArray(value)) {
    const out = value.map((item) => (item === undefined ? null : canonicalizeValue(item, seen)));
    seen.delete(value);
    return out;
  }

  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value).toSorted()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry, seen);
    }
  }
  seen.delete(value);
  return sorted;
}

function canonicalJson(value: unknown): string {
  const canonical = canonicalizeValue(value, new WeakSet<object>());
  return JSON.stringify(canonical) ?? "null";
}

export function computeActionHash(input: {
  readonly toolName: string;
  readonly scopeKey: string;
  readonly params: unknown;
}): string {
  const payload = canonicalJson({
    toolName: input.toolName,
    scopeKey: input.scopeKey,
    params: input.params,
  });
  return NodeCrypto.createHash("sha256").update(payload).digest("hex");
}

const McpApprovalRow = Schema.Struct({
  approval_id: Schema.String,
  thread_id: Schema.NullOr(ThreadId),
  agent_profile_id: Schema.NullOr(AgentProfileId),
  initiator: StretchInitiator,
  tool_name: Schema.String,
  scope_key: Schema.String,
  action_hash: Schema.String,
  canonical_params_json: Schema.String,
  redacted_args_preview: Schema.String,
  why: Schema.String,
  counter_argument: Schema.String,
  matched_rule_id: Schema.NullOr(Schema.String),
  status: McpApprovalStatus,
  created_at: Schema.String,
  expires_at: Schema.String,
  decided_at: Schema.NullOr(Schema.String),
  executed_at: Schema.NullOr(Schema.String),
  decision_note: Schema.NullOr(Schema.String),
});

const decodeApprovalRows = Schema.decodeUnknownEffect(Schema.Array(McpApprovalRow));
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isoAt = (millis: number): string => DateTime.formatIso(DateTime.makeUnsafe(millis));
const epochMsOfIso = (iso: string): number => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const rowToRecord = (row: typeof McpApprovalRow.Type): McpApprovalRecord => ({
  approvalId: row.approval_id,
  threadId: row.thread_id,
  agentProfileId: row.agent_profile_id,
  initiator: row.initiator,
  toolName: row.tool_name,
  scopeKey: row.scope_key,
  actionHash: row.action_hash,
  redactedArgsPreview: McpAuditStore.redactStoredPreview(row.redacted_args_preview, row.tool_name),
  why: row.why,
  counterArgument: row.counter_argument,
  matchedRuleId: row.matched_rule_id,
  status: row.status,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  decidedAt: row.decided_at,
  executedAt: row.executed_at,
  decisionNote: row.decision_note,
});

export class McpApprovalService extends Context.Service<
  McpApprovalService,
  {
    readonly createApprovalRequest: (
      input: CreateApprovalRequestInput,
    ) => Effect.Effect<McpApprovalRecord, McpApprovalValidationError | McpApprovalPersistenceError>;
    readonly getApproval: (
      approvalId: string,
    ) => Effect.Effect<McpApprovalRecord | null, McpApprovalPersistenceError>;
    readonly listPendingApprovals: (
      limit?: number,
      threadId?: ThreadId,
    ) => Effect.Effect<ReadonlyArray<McpApprovalRecord>, McpApprovalPersistenceError>;
    readonly decideApproval: (
      input: DecideApprovalInput,
    ) => Effect.Effect<
      McpApprovalRecord,
      McpApprovalNotFoundError | McpApprovalStateError | McpApprovalPersistenceError
    >;
    readonly consumeAndExecute: <A, E, R>(
      input: ConsumeAndExecuteInput<A, E, R>,
    ) => Effect.Effect<
      A,
      | E
      | McpApprovalNotFoundError
      | McpApprovalStateError
      | McpApprovalPersistenceError
      | McpAuditStore.McpAuditStoreError,
      R
    >;
  }
>()("t3/mcpGovernance/McpApprovalService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const auditStore = yield* McpAuditStore.McpAuditStore;

  const getApprovalRow = Effect.fn("McpApprovalService.getApprovalRow")(
    function* (approvalId: string) {
      const rawRows = yield* sql`
        SELECT
          approval_id,
          thread_id,
          agent_profile_id,
          initiator,
          tool_name,
          scope_key,
          action_hash,
          canonical_params_json,
          redacted_args_preview,
          why,
          counter_argument,
          matched_rule_id,
          status,
          created_at,
          expires_at,
          decided_at,
          executed_at,
          decision_note
        FROM mcp_approvals
        WHERE approval_id = ${approvalId}
        LIMIT 1
      `;
      const rows = yield* decodeApprovalRows(rawRows);
      return rows[0] ?? null;
    },
    Effect.mapError(
      (cause) => new McpApprovalPersistenceError({ operation: "getApproval", cause }),
    ),
  );

  const getApproval = Effect.fn("McpApprovalService.getApproval")(function* (approvalId: string) {
    const first = yield* getApprovalRow(approvalId);
    return first === null ? null : rowToRecord(first);
  });

  const listPendingApprovals = Effect.fn("McpApprovalService.listPendingApprovals")(
    function* (limit = 50, threadId?: ThreadId) {
      const effectiveLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      const nowIso = isoAt(yield* Clock.currentTimeMillis);
      const rawRows = yield* sql`
        SELECT
          approval_id,
          thread_id,
          agent_profile_id,
          initiator,
          tool_name,
          scope_key,
          action_hash,
          canonical_params_json,
          redacted_args_preview,
          why,
          counter_argument,
          matched_rule_id,
          status,
          created_at,
          expires_at,
          decided_at,
          executed_at,
          decision_note
        FROM mcp_approvals
        WHERE status = 'pending'
          AND expires_at > ${nowIso}
          AND (${threadId ?? null} IS NULL OR thread_id = ${threadId ?? null})
        ORDER BY created_at DESC
        LIMIT ${effectiveLimit}
      `;
      const rows = yield* decodeApprovalRows(rawRows);
      return rows.map(rowToRecord);
    },
    Effect.mapError(
      (cause) => new McpApprovalPersistenceError({ operation: "listPendingApprovals", cause }),
    ),
  );

  const createApprovalRequest = Effect.fn("McpApprovalService.createApprovalRequest")(function* (
    input: CreateApprovalRequestInput,
  ) {
    const why = input.why.trim();
    if (why.length === 0) {
      return yield* new McpApprovalValidationError({
        field: "why",
        reason: "must be non-empty",
      });
    }
    const counterArgument = input.counterArgument.trim();
    if (counterArgument.length === 0) {
      return yield* new McpApprovalValidationError({
        field: "counterArgument",
        reason: "must be non-empty (anti-anchoring counterbalance required)",
      });
    }
    const toolName = input.toolName.trim();
    if (toolName.length === 0) {
      return yield* new McpApprovalValidationError({
        field: "toolName",
        reason: "must be non-empty",
      });
    }
    const scopeKey = input.scopeKey.trim();
    if (scopeKey.length === 0) {
      return yield* new McpApprovalValidationError({
        field: "scopeKey",
        reason: "must be non-empty",
      });
    }

    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const ttlMs = input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    if (ttlMs <= 0) {
      return yield* new McpApprovalValidationError({
        field: "ttlMs",
        reason: "must be positive",
      });
    }

    const canonicalParamsJson = yield* Effect.try({
      try: () => canonicalJson(input.params),
      catch: () =>
        new McpApprovalValidationError({
          field: "params",
          reason: "must be JSON-serializable without cycles",
        }),
    });

    const parsedCanonicalParams = yield* decodeUnknownJson(canonicalParamsJson).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- The parser failure can carry approval parameter values.
          new McpApprovalValidationError({
            field: "params",
            reason: "must be valid JSON",
          }),
      ),
    );
    if (
      toolName === "request_secret" &&
      typeof parsedCanonicalParams === "object" &&
      parsedCanonicalParams !== null &&
      !Array.isArray(parsedCanonicalParams) &&
      Reflect.get(parsedCanonicalParams, "value") !== undefined
    ) {
      return yield* new McpApprovalValidationError({
        field: "params",
        reason:
          "request_secret with an inline credential value cannot be queued for approval replay; omit value to prompt interactively",
      });
    }
    const actionHash = computeActionHash({
      toolName,
      scopeKey,
      params: parsedCanonicalParams,
    });
    const redactedArgsPreview = McpAuditStore.redactArgsPreview(parsedCanonicalParams, toolName);
    const approvalId = NodeCrypto.randomUUID();
    const createdAt = isoAt(nowMs);
    const expiresAt = isoAt(nowMs + ttlMs);
    const matchedRuleId = input.matchedRuleId ?? null;

    yield* sql`
      INSERT INTO mcp_approvals (
        approval_id,
        thread_id,
        agent_profile_id,
        initiator,
        tool_name,
        scope_key,
        action_hash,
        canonical_params_json,
        redacted_args_preview,
        why,
        counter_argument,
        matched_rule_id,
        status,
        created_at,
        expires_at,
        decided_at,
        executed_at,
        decision_note
      ) VALUES (
        ${approvalId},
        ${input.threadId},
        ${input.agentProfileId},
        ${input.initiator},
        ${toolName},
        ${scopeKey},
        ${actionHash},
        ${canonicalParamsJson},
        ${redactedArgsPreview},
        ${why},
        ${counterArgument},
        ${matchedRuleId},
        'pending',
        ${createdAt},
        ${expiresAt},
        NULL,
        NULL,
        NULL
      )
    `.pipe(
      Effect.mapError(
        (cause) => new McpApprovalPersistenceError({ operation: "createApprovalRequest", cause }),
      ),
    );

    return {
      approvalId,
      threadId: input.threadId,
      agentProfileId: input.agentProfileId,
      initiator: input.initiator,
      toolName,
      scopeKey,
      actionHash,
      redactedArgsPreview,
      why,
      counterArgument,
      matchedRuleId,
      status: "pending",
      createdAt,
      expiresAt,
      decidedAt: null,
      executedAt: null,
      decisionNote: null,
    } satisfies McpApprovalRecord;
  });

  const decideApproval = Effect.fn("McpApprovalService.decideApproval")(function* (
    input: DecideApprovalInput,
  ) {
    const existing = yield* getApproval(input.approvalId);
    if (existing === null) {
      return yield* new McpApprovalNotFoundError({ approvalId: input.approvalId });
    }
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const decision = evaluateMcpApprovalDecision({
      status: existing.status,
      decision: input.decision,
      nowMs,
      expiresAtMs: epochMsOfIso(existing.expiresAt),
    });
    if (!decision.ok) {
      if (decision.expire) {
        yield* sql`
          UPDATE mcp_approvals
          SET status = 'expired'
          WHERE approval_id = ${input.approvalId}
            AND status = 'pending'
        `.pipe(
          Effect.mapError(
            (cause) =>
              new McpApprovalPersistenceError({ operation: "decideApproval.expire", cause }),
          ),
        );
      }
      return yield* new McpApprovalStateError({
        approvalId: input.approvalId,
        status: decision.expire ? "expired" : existing.status,
        reason: decision.reason,
      });
    }

    const nextStatus = decision.nextStatus;
    const decidedAt = isoAt(nowMs);
    const note = input.note ?? null;

    const updatedRaw = yield* sql`
      UPDATE mcp_approvals
      SET status = ${nextStatus},
          decided_at = ${decidedAt},
          decision_note = ${note}
      WHERE approval_id = ${input.approvalId}
        AND status = 'pending'
      RETURNING
        approval_id,
        thread_id,
        agent_profile_id,
        initiator,
        tool_name,
        scope_key,
        action_hash,
        canonical_params_json,
        redacted_args_preview,
        why,
        counter_argument,
        matched_rule_id,
        status,
        created_at,
        expires_at,
        decided_at,
        executed_at,
        decision_note
    `.pipe(
      Effect.mapError(
        (cause) => new McpApprovalPersistenceError({ operation: "decideApproval", cause }),
      ),
    );

    const updatedRows = yield* decodeApprovalRows(updatedRaw).pipe(
      Effect.mapError(
        (cause) => new McpApprovalPersistenceError({ operation: "decideApproval", cause }),
      ),
    );
    const updated = updatedRows[0];
    if (updated === undefined) {
      return yield* new McpApprovalStateError({
        approvalId: input.approvalId,
        status: "already_decided",
        reason: "already_decided",
      });
    }
    return rowToRecord(updated);
  });

  const markRefusedAtExecution = Effect.fn("McpApprovalService.markRefusedAtExecution")(function* (
    approvalId: string,
  ) {
    yield* sql`
      UPDATE mcp_approvals
      SET status = 'refused_at_execution'
      WHERE approval_id = ${approvalId}
        AND status = 'approved'
        AND executed_at IS NULL
    `.pipe(
      Effect.mapError(
        (cause) => new McpApprovalPersistenceError({ operation: "markRefusedAtExecution", cause }),
      ),
    );
  });

  const consumeAndExecute = Effect.fn("McpApprovalService.consumeAndExecute")(function* <A, E, R>(
    input: ConsumeAndExecuteInput<A, E, R>,
  ) {
    const rawRow = yield* getApprovalRow(input.approvalId);
    if (rawRow === null) {
      return yield* new McpApprovalNotFoundError({ approvalId: input.approvalId });
    }
    const row = rowToRecord(rawRow);
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const preClaim = evaluateMcpExecutionClaim({
      status: row.status,
      executedAt: row.executedAt,
      nowMs,
      expiresAtMs: epochMsOfIso(row.expiresAt),
      storedHashMatches: true,
      expectedHashMatches: true,
      scopeValid: true,
    });
    if (!preClaim.ok) {
      if (preClaim.nextStatus === "expired") {
        yield* sql`
          UPDATE mcp_approvals
          SET status = 'expired'
          WHERE approval_id = ${input.approvalId}
            AND status = 'approved'
            AND executed_at IS NULL
        `.pipe(
          Effect.mapError(
            (cause) =>
              new McpApprovalPersistenceError({ operation: "consumeAndExecute.expire", cause }),
          ),
        );
      }
      return yield* new McpApprovalStateError({
        approvalId: input.approvalId,
        status: preClaim.nextStatus ?? row.status,
        reason: preClaim.reason,
      });
    }

    const parsedParams = yield* decodeUnknownJson(rawRow.canonical_params_json).pipe(
      Effect.catch(() =>
        markRefusedAtExecution(input.approvalId).pipe(
          Effect.andThen(
            Effect.fail(
              // oxlint-disable-next-line t3code/require-error-cause -- The parser failure can carry stored approval parameter values.
              new McpApprovalStateError({
                approvalId: input.approvalId,
                status: "refused_at_execution",
                reason: "invalid_stored_params",
              }),
            ),
          ),
        ),
      ),
    );

    const recomputedHash = computeActionHash({
      toolName: row.toolName,
      scopeKey: row.scopeKey,
      params: parsedParams,
    });
    if (
      recomputedHash !== row.actionHash ||
      (input.expectedHash !== undefined && input.expectedHash !== recomputedHash)
    ) {
      yield* markRefusedAtExecution(input.approvalId);
      return yield* new McpApprovalStateError({
        approvalId: input.approvalId,
        status: "refused_at_execution",
        reason: "hash_mismatch",
      });
    }

    const scopeValid = yield* input.verifyLiveScope(row);
    if (!scopeValid) {
      yield* markRefusedAtExecution(input.approvalId);
      return yield* new McpApprovalStateError({
        approvalId: input.approvalId,
        status: "refused_at_execution",
        reason: "scope_revoked",
      });
    }

    const claimNowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    if (claimNowMs > epochMsOfIso(row.expiresAt)) {
      yield* sql`
        UPDATE mcp_approvals
        SET status = 'expired'
        WHERE approval_id = ${input.approvalId}
          AND status = 'approved'
          AND executed_at IS NULL
      `.pipe(
        Effect.mapError(
          (cause) =>
            new McpApprovalPersistenceError({ operation: "consumeAndExecute.expire", cause }),
        ),
      );
      return yield* new McpApprovalStateError({
        approvalId: input.approvalId,
        status: "expired",
        reason: "expired",
      });
    }

    // Atomic single-winner claim + audit-before-act in one SQLite transaction.
    // Losing concurrent fibers write zero audit rows; audit write failure rolls back claim.
    const isStateError = Schema.is(McpApprovalStateError);
    const isAuditError = Schema.is(McpAuditStore.McpAuditStoreError);
    const claimOutcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const txNowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
          const txExecutedAtIso = isoAt(txNowMs);
          if (txNowMs > epochMsOfIso(row.expiresAt)) {
            // Return without throwing inside the transaction so the expired status update commits.
            yield* sql`
              UPDATE mcp_approvals
              SET status = 'expired'
              WHERE approval_id = ${input.approvalId}
                AND status = 'approved'
                AND executed_at IS NULL
            `;
            return { expired: true as const };
          }
          const claimed = yield* sql<{ readonly approval_id: string }>`
            UPDATE mcp_approvals
            SET executed_at = ${txExecutedAtIso},
                status = 'executed'
            WHERE approval_id = ${input.approvalId}
              AND status = 'approved'
              AND executed_at IS NULL
              AND expires_at >= ${txExecutedAtIso}
            RETURNING approval_id
          `;
          if (claimed.length === 0) {
            return yield* new McpApprovalStateError({
              approvalId: input.approvalId,
              status: "executed",
              reason: "already_executed",
            });
          }
          yield* auditStore.recordAttempt({
            attemptId: row.approvalId,
            occurredAt: txExecutedAtIso,
            threadId: row.threadId,
            agentProfileId: row.agentProfileId,
            initiator: row.initiator,
            toolName: row.toolName,
            externalServer: false,
            decision: "ask",
            matchedRuleId: row.matchedRuleId,
            outcome: "executed",
            redactedArgsPreview: row.redactedArgsPreview,
            reason: "approval_consumed",
          });
          return { expired: false as const, executedAtIso: txExecutedAtIso };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isStateError(cause) || isAuditError(cause)
            ? cause
            : new McpApprovalPersistenceError({ operation: "consumeAndExecute.claim", cause }),
        ),
      );
    if (claimOutcome.expired) {
      return yield* new McpApprovalStateError({
        approvalId: input.approvalId,
        status: "expired",
        reason: "expired",
      });
    }

    return yield* input.executeStoredParams(parsedParams, {
      ...row,
      status: "executed",
      executedAt: claimOutcome.executedAtIso,
    });
  });

  return McpApprovalService.of({
    createApprovalRequest,
    getApproval,
    listPendingApprovals,
    decideApproval,
    consumeAndExecute,
  });
});

export const layer = Layer.effect(McpApprovalService, make);
