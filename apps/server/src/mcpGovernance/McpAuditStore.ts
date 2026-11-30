// @effect-diagnostics nodeBuiltinImport:off -- pure synchronous audit UUID generation
import * as NodeCrypto from "node:crypto";

import {
  AgentProfileId,
  McpAuditOutcome,
  type McpAuditRecord,
  McpPolicyEffect,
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

export class McpAuditStoreError extends Schema.TaggedError<McpAuditStoreError>()(
  "McpAuditStoreError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `MCP audit store failed during ${this.operation}.`;
  }
}

export interface McpAuditAttemptInput {
  readonly auditId?: string;
  readonly attemptId: string;
  readonly occurredAt?: string;
  readonly threadId: ThreadId | null;
  readonly agentProfileId: AgentProfileId | null;
  readonly initiator: StretchInitiator;
  readonly toolName: string;
  readonly externalServer: boolean;
  readonly decision: McpPolicyEffect;
  readonly matchedRuleId: string | null;
  readonly outcome: McpAuditOutcome;
  readonly redactedArgsPreview: string;
  readonly reason: string | null;
}

export interface McpAuditQueryInput {
  readonly limit?: number;
  readonly cursorOccurredAt?: string;
  readonly threadId?: ThreadId;
  readonly toolName?: string;
  readonly outcome?: McpAuditOutcome;
}

const MAX_PREVIEW_CHARS = 1024;
const MAX_QUERY_LIMIT = 100;
const DEFAULT_QUERY_LIMIT = 50;
const DEFAULT_MAX_RETENTION_ROWS = 50_000;
const MAX_REDACT_DEPTH = 12;

const SENSITIVE_KEY_PATTERN = /secret|token|password|api.?key|auth|cookie|credential/i;
const TOOL_SENSITIVE_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  request_secret: new Set(["value"]),
};
const TOKEN_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|rk)[_-](?:live|test|proj|ant|org)?[_-]?[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\b(?:lin_api|hf|pypi)-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^:\s/]+:[^@\s]+@/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

function redactStringTokens(value: string): string {
  let out = value;
  for (const pattern of TOKEN_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function redactRecursive(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  extraSensitiveKeys?: ReadonlySet<string>,
): unknown {
  if (depth > MAX_REDACT_DEPTH) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactStringTokens(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);

  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, seen, depth + 1, extraSensitiveKeys));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key) || extraSensitiveKeys?.has(key.toLowerCase()) === true) {
      sanitized[key] = "[REDACTED]";
    } else {
      sanitized[key] = redactRecursive(entry, seen, depth + 1, extraSensitiveKeys);
    }
  }
  return sanitized;
}

export function redactArgsPreview(args: unknown, toolName?: string): string {
  const extraSensitiveKeys =
    toolName === undefined ? undefined : TOOL_SENSITIVE_FIELDS[toolName.trim()];
  const sanitized = redactRecursive(args, new WeakSet<object>(), 0, extraSensitiveKeys);
  const serialized = JSON.stringify(sanitized) ?? "null";
  if (serialized.length <= MAX_PREVIEW_CHARS) return serialized;
  return `${serialized.slice(0, MAX_PREVIEW_CHARS - 3)}...`;
}

// Re-redacts persisted previews on read so legacy rows written before tool-aware redaction cannot leak secrets.
export function redactStoredPreview(preview: string, toolName: string): string {
  const extraSensitiveKeys = TOOL_SENSITIVE_FIELDS[toolName.trim()];
  if (extraSensitiveKeys === undefined) {
    return redactStringTokens(preview);
  }
  try {
    const parsed: unknown = JSON.parse(preview);
    return redactArgsPreview(parsed, toolName);
  } catch {
    return "[REDACTED]";
  }
}

const McpAuditRow = Schema.Struct({
  audit_id: Schema.String,
  attempt_id: Schema.String,
  occurred_at: Schema.String,
  thread_id: Schema.NullOr(ThreadId),
  agent_profile_id: Schema.NullOr(AgentProfileId),
  initiator: StretchInitiator,
  tool_name: Schema.String,
  external_server: Schema.Number,
  decision: McpPolicyEffect,
  matched_rule_id: Schema.NullOr(Schema.String),
  outcome: McpAuditOutcome,
  redacted_args_preview: Schema.String,
  reason: Schema.NullOr(Schema.String),
});

const decodeAuditRows = Schema.decodeUnknownEffect(Schema.Array(McpAuditRow));

const rowToRecord = (row: typeof McpAuditRow.Type): McpAuditRecord => ({
  auditId: row.audit_id,
  attemptId: row.attempt_id,
  occurredAt: row.occurred_at,
  threadId: row.thread_id,
  agentProfileId: row.agent_profile_id,
  initiator: row.initiator,
  toolName: row.tool_name,
  externalServer: row.external_server !== 0,
  decision: row.decision,
  matchedRuleId: row.matched_rule_id,
  outcome: row.outcome,
  redactedArgsPreview: redactStoredPreview(row.redacted_args_preview, row.tool_name),
  reason: row.reason,
});

export class McpAuditStore extends Context.Service<
  McpAuditStore,
  {
    readonly recordAttempt: (
      record: McpAuditAttemptInput,
    ) => Effect.Effect<McpAuditRecord, McpAuditStoreError>;
    readonly queryAudit: (
      input?: McpAuditQueryInput,
    ) => Effect.Effect<ReadonlyArray<McpAuditRecord>, McpAuditStoreError>;
    readonly pruneOlderThan: (
      cutoffIso: string,
      maxRows?: number,
    ) => Effect.Effect<number, McpAuditStoreError>;
  }
>()("t3/mcpGovernance/McpAuditStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Audit-before-act: DB write errors propagate so callers abort execution when auditing fails.
  const recordAttempt = Effect.fn("McpAuditStore.recordAttempt")(function* (
    input: McpAuditAttemptInput,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const record: McpAuditRecord = {
      auditId: input.auditId ?? NodeCrypto.randomUUID(),
      attemptId: input.attemptId,
      occurredAt: input.occurredAt ?? DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      threadId: input.threadId,
      agentProfileId: input.agentProfileId,
      initiator: input.initiator,
      toolName: input.toolName,
      externalServer: input.externalServer,
      decision: input.decision,
      matchedRuleId: input.matchedRuleId,
      outcome: input.outcome,
      redactedArgsPreview: input.redactedArgsPreview,
      reason: input.reason,
    };

    yield* sql`
      INSERT INTO mcp_audit (
        audit_id,
        attempt_id,
        occurred_at,
        thread_id,
        agent_profile_id,
        initiator,
        tool_name,
        external_server,
        decision,
        matched_rule_id,
        outcome,
        redacted_args_preview,
        reason
      ) VALUES (
        ${record.auditId},
        ${record.attemptId},
        ${record.occurredAt},
        ${record.threadId},
        ${record.agentProfileId},
        ${record.initiator},
        ${record.toolName},
        ${record.externalServer ? 1 : 0},
        ${record.decision},
        ${record.matchedRuleId},
        ${record.outcome},
        ${record.redactedArgsPreview},
        ${record.reason}
      )
    `.pipe(
      Effect.mapError((cause) => new McpAuditStoreError({ operation: "recordAttempt", cause })),
    );

    return record;
  });

  const queryAudit = Effect.fn("McpAuditStore.queryAudit")(
    function* (input: McpAuditQueryInput = {}) {
      const limit = Math.max(
        1,
        Math.min(MAX_QUERY_LIMIT, Math.floor(input.limit ?? DEFAULT_QUERY_LIMIT)),
      );
      const cursorOccurredAt = input.cursorOccurredAt ?? null;
      const threadId = input.threadId ?? null;
      const toolName = input.toolName ?? null;
      const outcome = input.outcome ?? null;

      const rawRows = yield* sql`
        SELECT
          audit_id,
          attempt_id,
          occurred_at,
          thread_id,
          agent_profile_id,
          initiator,
          tool_name,
          external_server,
          decision,
          matched_rule_id,
          outcome,
          redacted_args_preview,
          reason
        FROM mcp_audit
        WHERE (${cursorOccurredAt} IS NULL OR occurred_at < ${cursorOccurredAt})
          AND (${threadId} IS NULL OR thread_id = ${threadId})
          AND (${toolName} IS NULL OR tool_name = ${toolName})
          AND (${outcome} IS NULL OR outcome = ${outcome})
        ORDER BY occurred_at DESC, audit_id DESC
        LIMIT ${limit}
      `;

      const rows = yield* decodeAuditRows(rawRows);
      return rows.map(rowToRecord);
    },
    Effect.mapError((cause) => new McpAuditStoreError({ operation: "queryAudit", cause })),
  );

  const pruneOlderThan = Effect.fn("McpAuditStore.pruneOlderThan")(
    function* (cutoffIso: string, maxRows = DEFAULT_MAX_RETENTION_ROWS) {
      const effectiveMaxRows = Math.max(0, Math.floor(maxRows));

      const deletedByAge = yield* sql<{ readonly audit_id: string }>`
        DELETE FROM mcp_audit
        WHERE occurred_at < ${cutoffIso}
        RETURNING audit_id
      `;

      const deletedByCap = yield* sql<{ readonly audit_id: string }>`
        DELETE FROM mcp_audit
        WHERE audit_id NOT IN (
          SELECT audit_id FROM mcp_audit
          ORDER BY occurred_at DESC, audit_id DESC
          LIMIT ${effectiveMaxRows}
        )
        RETURNING audit_id
      `;

      return deletedByAge.length + deletedByCap.length;
    },
    Effect.mapError((cause) => new McpAuditStoreError({ operation: "pruneOlderThan", cause })),
  );

  return McpAuditStore.of({
    recordAttempt,
    queryAudit,
    pruneOlderThan,
  });
});

export const layer = Layer.effect(McpAuditStore, make);
