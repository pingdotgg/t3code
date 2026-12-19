// oxlint-disable effecttsgo/node-builtin-import -- synchronous UUIDs for contract, episode, and decision identifiers
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  MessageId,
  type ContinuityAllowedAction,
  type ContinuityCauseMetric,
  type ContinuityContract,
  type ContinuityContractStatus,
  type ContinuityDecisionOutcome,
  type ContinuityDecisionRecord,
  type ContinuityDestination,
  type ContinuityFeedbackVerdict,
  type ContinuityOwnerKind,
  type ContinuityPrimaryCause,
  type ContinuityReasonCode,
  type ContinuitySnapshotResult,
  type ContinuityThreadItem,
  type ContinuityUnboundAlert,
  type ControlPlaneContinuityAdmitOnceInput,
  type ControlPlaneContinuityAdmitOnceResult,
  type ControlPlaneContinuityAuditListInput,
  type ControlPlaneContinuityAuditListResult,
  type ControlPlaneContinuityContractRevokeInput,
  type ControlPlaneContinuityContractUpsertInput,
  type ControlPlaneContinuityEvaluateInput,
  type ControlPlaneContinuityEvaluateResult,
  type ControlPlaneContinuityFeedbackInput,
  type ControlPlaneContinuityMcpStatusInput,
  type ControlPlaneContinuityMcpStatusResult,
  type ControlPlaneContinuitySnapshotInput,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type RunId,
  type ServerSettings as ServerSettingsContract,
  type ThreadContinuityConfig,
  type ThreadId,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as AttentionProjectionService from "../attention/AttentionProjectionService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { turnTokenCounts } from "../usage/turnTokenCounts.ts";
import { createOverrideRateTable, priceUsage, type RateTable } from "../usage/usagePricing.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import {
  CONTINUITY_POLICY_VERSION,
  buildCausalKey,
  buildScopedContinuationPrompt,
  evaluateThreadContinuity,
  isGitPathWithinAllowedPaths,
  normalizeScopePath,
} from "./ContinuityPolicy.ts";
import * as WorkspaceIsolation from "./WorkspaceIsolation.ts";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
const REPEAT_TOOL_LOOP_THRESHOLD = 4;
const MAX_AUDIT_LIMIT = 200;
const DEFAULT_AUDIT_LIMIT = 50;
const EMPTY_RATE_TABLE: RateTable = new Map();
// Conservative upper-bound USD/token ceiling used when no user price override matches the model.
const CEILING_INPUT_USD_PER_TOKEN = 15 / 1_000_000;
const CEILING_CACHED_INPUT_USD_PER_TOKEN = 1.5 / 1_000_000;
const CEILING_CACHE_WRITE_USD_PER_TOKEN = 18.75 / 1_000_000;
const CEILING_OUTPUT_USD_PER_TOKEN = 75 / 1_000_000;
const PRECONDITION_REJECTION_TAGS = new Set([
  "OrchestratorDispatchError",
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandIdConflictError",
  "OrchestratorSubagentThreadReadOnlyError",
  "OrchestratorThreadMovedError",
  "OrchestratorThreadAboveModeLimitError",
  "OrchestratorProviderSelectionBusyError",
  "OrchestratorRuntimeModeAboveCeilingError",
  "OrchestratorSteerBlockedByQuestionError",
  "ThreadManagementProviderInstanceDisabledError",
]);
const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);
const ACTIVE_PROVIDER_TURN_STATUSES = new Set(["pending", "starting", "running", "waiting"]);

const encodeStringArray = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeStringArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const ALL_CAUSES: ReadonlyArray<ContinuityPrimaryCause> = [
  "legitimate_wait",
  "technical_failure",
  "premature_return",
  "human_decision",
  "repetition_or_collision",
  "intentional_stop_or_complete",
  "indeterminate",
];

const RECEIPT_REUSE_OUTCOMES = new Set<ContinuityDecisionOutcome>([
  "pilot_admitted",
  "pilot_completed",
  "pilot_failed",
  "pilot_stopped_by_user",
  "pilot_budget_exceeded",
  "pilot_uncertain",
  "manual_admitted",
]);

export class ThreadContinuityError extends Schema.TaggedError<ThreadContinuityError>()(
  "ThreadContinuityError",
  {
    code: Schema.Literals(["invalid_request", "not_found", "policy_denied", "internal_error"]),
    operation: Schema.String,
    messageText: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.messageText;
  }
}

export class ThreadContinuityService extends Context.Service<
  ThreadContinuityService,
  {
    readonly getSnapshot: (
      input?: ControlPlaneContinuitySnapshotInput,
    ) => Effect.Effect<ContinuitySnapshotResult, ThreadContinuityError>;
    readonly evaluateAll: (
      input?: ControlPlaneContinuityEvaluateInput,
    ) => Effect.Effect<ControlPlaneContinuityEvaluateResult, ThreadContinuityError>;
    readonly upsertContract: (
      input: ControlPlaneContinuityContractUpsertInput,
    ) => Effect.Effect<ContinuityContract, ThreadContinuityError>;
    readonly revokeContract: (
      input: ControlPlaneContinuityContractRevokeInput,
    ) => Effect.Effect<ContinuityContract, ThreadContinuityError>;
    readonly admitOnce: (
      input: ControlPlaneContinuityAdmitOnceInput,
    ) => Effect.Effect<ControlPlaneContinuityAdmitOnceResult, ThreadContinuityError>;
    readonly listAudit: (
      input?: ControlPlaneContinuityAuditListInput,
    ) => Effect.Effect<ControlPlaneContinuityAuditListResult, ThreadContinuityError>;
    readonly recordFeedback: (
      input: ControlPlaneContinuityFeedbackInput,
    ) => Effect.Effect<ContinuityDecisionRecord, ThreadContinuityError>;
    readonly handleStopEvent: (
      threadId: ThreadId,
      runId: RunId | null,
      options?: { readonly terminal?: boolean },
    ) => Effect.Effect<void, ThreadContinuityError>;
    readonly handleRunTerminal: (
      threadId: ThreadId,
      runId: RunId,
      status: string,
    ) => Effect.Effect<void, ThreadContinuityError>;
    readonly enforceActiveTimeouts: () => Effect.Effect<number, ThreadContinuityError>;
    readonly getMcpStatus: (
      input?: ControlPlaneContinuityMcpStatusInput,
    ) => Effect.Effect<ControlPlaneContinuityMcpStatusResult, ThreadContinuityError>;
  }
>()("t3/continuity/ThreadContinuityService") {}

interface ContractRow {
  readonly contract_id: string;
  readonly thread_id: string;
  readonly revision: number;
  readonly objective: string;
  readonly exit_criteria: string;
  readonly next_step: string;
  readonly allowed_action: ContinuityAllowedAction;
  readonly allowed_paths_json: string;
  readonly require_isolated_worktree: number;
  readonly base_head_sha: string | null;
  readonly base_status_digest: string | null;
  readonly max_auto_resumes: number;
  readonly max_extra_minutes: number;
  readonly max_cost_usd: number | null;
  readonly attempts_used: number;
  readonly revocation_generation: number;
  readonly status: ContinuityContractStatus;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface DecisionRow {
  readonly decision_id: string;
  readonly episode_id: string;
  readonly thread_id: string;
  readonly contract_id: string | null;
  readonly contract_revision: number | null;
  readonly observed_run_id: string | null;
  readonly causal_key: string;
  readonly policy_version: string;
  readonly mode: "shadow" | "pilot";
  readonly destination: ContinuityDestination;
  readonly primary_cause: ContinuityPrimaryCause;
  readonly primary_reason: ContinuityReasonCode;
  readonly secondary_reasons_json: string;
  readonly owner_kind: ContinuityOwnerKind;
  readonly outcome: ContinuityDecisionOutcome;
  readonly admitted_run_id: string | null;
  readonly attempt_number: number | null;
  readonly explanation: string;
  readonly feedback_verdict: ContinuityFeedbackVerdict | null;
  readonly feedback_note: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface LatestRunRow {
  readonly thread_id: string;
  readonly run_id: string;
  readonly status: string;
}

interface TurnItemFlagRow {
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly type: string;
  readonly status: string;
  readonly payload_json: string;
}

interface EpisodeRow {
  readonly episode_id: string;
  readonly thread_id: string;
  readonly primary_cause: ContinuityPrimaryCause;
  readonly mechanical_interventions: number;
  readonly stalled_seconds: number;
  readonly opened_at: string;
  readonly resolved_at: string | null;
}

function parseStringArray(json: string): ReadonlyArray<string> {
  return Option.getOrElse(decodeStringArray(json), () => []);
}

function toContract(row: ContractRow): ContinuityContract {
  return {
    contractId: row.contract_id,
    threadId: row.thread_id as ThreadId,
    revision: row.revision,
    objective: row.objective,
    exitCriteria: row.exit_criteria,
    nextStep: row.next_step,
    allowedAction: row.allowed_action,
    allowedPaths: parseStringArray(row.allowed_paths_json),
    requireIsolatedWorktree: row.require_isolated_worktree === 1,
    baseHeadSha: row.base_head_sha,
    baseStatusDigest: row.base_status_digest,
    maxAutoResumes: row.max_auto_resumes,
    maxExtraMinutes: row.max_extra_minutes,
    maxCostUsd: row.max_cost_usd,
    attemptsUsed: row.attempts_used,
    revocationGeneration: row.revocation_generation,
    status: row.status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toDecisionRecord(
  row: DecisionRow,
  titles: ReadonlyMap<ThreadId, string>,
): ContinuityDecisionRecord {
  return {
    decisionId: row.decision_id,
    episodeId: row.episode_id,
    threadId: row.thread_id as ThreadId,
    threadTitle: titles.get(row.thread_id as ThreadId) ?? null,
    contractId: row.contract_id,
    contractRevision: row.contract_revision,
    observedRunId: row.observed_run_id as RunId | null,
    causalKey: row.causal_key,
    policyVersion: row.policy_version,
    mode: row.mode,
    destination: row.destination,
    primaryCause: row.primary_cause,
    primaryReason: row.primary_reason,
    secondaryReasons: parseStringArray(
      row.secondary_reasons_json,
    ) as ReadonlyArray<ContinuityReasonCode>,
    ownerKind: row.owner_kind,
    outcome: row.outcome,
    admittedRunId: row.admitted_run_id as RunId | null,
    attemptNumber: row.attempt_number,
    explanation: row.explanation,
    feedbackVerdict: row.feedback_verdict,
    feedbackNote: row.feedback_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function shadowOutcomeForDestination(
  destination: ContinuityDestination,
  primaryReason: ContinuityReasonCode,
): ContinuityDecisionOutcome {
  if (destination === "can_resume") return "shadow_eligible";
  if (destination === "needs_you") return "shadow_needs_you";
  if (destination === "closed") return "shadow_closed";
  if (
    primaryReason === "manual_stop" ||
    primaryReason === "contract_revoked" ||
    primaryReason === "contract_paused"
  ) {
    return "shadow_vetoed";
  }
  return "shadow_waiting";
}

function normalizeToolSignature(type: string, payloadJson: string): string | null {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    if (type === "command_execution") {
      if (parsed.monitor === true) return null;
      const input =
        typeof parsed.input === "string" ? parsed.input.replace(/\s+/g, " ").trim() : "";
      if (input.length === 0) return null;
      return `cmd:${input.slice(0, 200)}`;
    }
    if (type === "dynamic_tool") {
      const toolName = typeof parsed.toolName === "string" ? parsed.toolName.trim() : "unknown";
      return `tool:${toolName}:${JSON.stringify(parsed.input ?? null).slice(0, 200)}`;
    }
    return null;
  } catch {
    return null;
  }
}

function hasRepeatLoop(
  items: ReadonlyArray<{ readonly type: string; readonly payload_json: string }>,
): boolean {
  let lastSig: string | null = null;
  let streak = 0;
  for (const item of items) {
    const sig = normalizeToolSignature(item.type, item.payload_json);
    if (sig === null) continue;
    if (sig === lastSig) {
      streak += 1;
      if (streak >= REPEAT_TOOL_LOOP_THRESHOLD) return true;
    } else {
      lastSig = sig;
      streak = 1;
    }
  }
  return false;
}

function destinationSortRank(destination: ContinuityDestination): number {
  switch (destination) {
    case "needs_you":
      return 0;
    case "can_resume":
      return 1;
    case "waiting":
      return 2;
    case "running":
      return 3;
    case "closed":
      return 4;
  }
}

function isRootListedThread(shell: OrchestrationV2ThreadShell): boolean {
  return (
    shell.deletedAt === null &&
    shell.lineage.relationshipToParent !== "subagent" &&
    shell.delegatedFrom === undefined
  );
}

function mapSqlError(operation: string) {
  return (cause: unknown) =>
    new ThreadContinuityError({
      code: "internal_error",
      operation,
      messageText: `Thread continuity database operation failed during ${operation}.`,
      cause,
    });
}

function validateContractCost(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value) || value <= 0) return Number.NaN;
  return value;
}

function normalizeAllowedPaths(
  paths: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | null {
  if (!paths) return [];
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const clean = normalizeScopePath(trimmed);
    if (clean === null) return null;
    if (seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

function extractCreatedRunId(
  storedEvents: ReadonlyArray<{
    readonly event?: { readonly type?: string; readonly payload?: { readonly id?: string } };
  }>,
): RunId | null {
  for (const entry of storedEvents) {
    if (entry.event?.type === "run.created" && typeof entry.event.payload?.id === "string") {
      return entry.event.payload.id as RunId;
    }
  }
  return null;
}

function resolveProviderDriver(
  shell: OrchestrationV2ThreadShell,
  providerInstances: ServerSettingsContract["providerInstances"],
): string | null {
  const configured = providerInstances[shell.providerInstanceId];
  if (configured !== undefined) return configured.driver;
  return shell.providerInstanceId;
}

function normalizeCwdKey(cwd: string | null): string | null {
  if (cwd === null) return null;
  const trimmed = cwd.trim().replace(/[/\\]+$/, "");
  return trimmed.length === 0 ? null : trimmed;
}

function estimateProviderTurnCostUsd(
  payloadJson: string,
  overrideRates: RateTable,
  options: { readonly isTerminal: boolean },
): number | null {
  try {
    const parsed = JSON.parse(payloadJson) as {
      readonly model?: unknown;
      readonly turnTokenUsage?: TurnTokenUsage;
      readonly tokenUsage?: { readonly usedTokens?: unknown };
    };
    if (parsed.turnTokenUsage !== undefined) {
      if (parsed.turnTokenUsage.localCommand === true) return 0;
      if (parsed.turnTokenUsage.usageStatus === "unavailable") {
        if (options.isTerminal) {
          return null;
        }
        if (parsed.turnTokenUsage.hasSubagents === true) {
          return 0;
        }
        const fallbackTokens = parsed.tokenUsage?.usedTokens;
        if (
          typeof fallbackTokens === "number" &&
          Number.isFinite(fallbackTokens) &&
          fallbackTokens > 0
        ) {
          return fallbackTokens * CEILING_INPUT_USD_PER_TOKEN;
        }
        return 0;
      }
      if (parsed.turnTokenUsage.usageStatus === "partial" && options.isTerminal) {
        return null;
      }
      if (
        parsed.turnTokenUsage.hasSubagents === true &&
        parsed.turnTokenUsage.otherUsage === undefined &&
        options.isTerminal
      ) {
        return null;
      }
      const otherCostUsd =
        parsed.turnTokenUsage.otherUsage === undefined
          ? 0
          : parsed.turnTokenUsage.otherUsage.inputTokens * CEILING_INPUT_USD_PER_TOKEN +
            parsed.turnTokenUsage.otherUsage.outputTokens * CEILING_OUTPUT_USD_PER_TOKEN;
      const counts = turnTokenCounts(parsed.turnTokenUsage);
      const model = typeof parsed.model === "string" ? parsed.model : "";
      if (model.length > 0 && overrideRates.size > 0) {
        const priced = priceUsage(
          EMPTY_RATE_TABLE,
          {
            model,
            totals: {
              uncachedInputTokens: counts.uncachedInputTokens,
              cachedInputTokens: counts.cachedInputTokens,
              cacheCreationTokens: counts.cacheCreationTokens,
              outputTokens: counts.outputTokens,
              reasoningTokens: counts.reasoningTokens,
            },
            cacheCreation1hTokens: 0,
            speed: "standard",
            modelCalls: 1,
            reportedCostUsd: null,
          },
          overrideRates,
        );
        if (priced.costSource !== "unpriced") {
          return priced.costUsd + otherCostUsd;
        }
      }
      return (
        counts.uncachedInputTokens * CEILING_INPUT_USD_PER_TOKEN +
        counts.cachedInputTokens * CEILING_CACHED_INPUT_USD_PER_TOKEN +
        counts.cacheCreationTokens * CEILING_CACHE_WRITE_USD_PER_TOKEN +
        counts.outputTokens * CEILING_OUTPUT_USD_PER_TOKEN +
        otherCostUsd
      );
    }
    if (options.isTerminal) {
      return null;
    }
    const usedTokens = parsed.tokenUsage?.usedTokens;
    if (typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens > 0) {
      return usedTokens * CEILING_INPUT_USD_PER_TOKEN;
    }
    return 0;
  } catch {
    return null;
  }
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const workspaceIsolation = yield* WorkspaceIsolation.make;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const attentionOpt = yield* Effect.serviceOption(
    AttentionProjectionService.AttentionProjectionService,
  );
  const admissionSemaphore = yield* Semaphore.make(1);
  const interruptRetries = new Map<string, number>();
  const admissionIgnoredBaselines = new Map<string, ReadonlyMap<string, string>>();

  const loadContractsByThread = (onlyThreadId?: ThreadId) =>
    (onlyThreadId !== undefined
      ? sql<ContractRow>`
          SELECT * FROM thread_continuity_contracts WHERE thread_id = ${onlyThreadId}
        `
      : sql<ContractRow>`
          SELECT * FROM thread_continuity_contracts
        `
    ).pipe(
      Effect.map((rows) => {
        const map = new Map<ThreadId, ContinuityContract>();
        for (const row of rows) {
          map.set(row.thread_id as ThreadId, toContract(row));
        }
        return map;
      }),
      Effect.mapError(mapSqlError("loadContractsByThread")),
    );

  const loadLastDecisionsByThread = (onlyThreadId?: ThreadId) =>
    (onlyThreadId !== undefined
      ? sql<DecisionRow>`
          SELECT *
          FROM thread_continuity_decisions
          WHERE thread_id = ${onlyThreadId}
          ORDER BY updated_at DESC, rowid DESC
          LIMIT 1
        `
      : sql<DecisionRow>`
          SELECT d.*
          FROM thread_continuity_decisions AS d
          INNER JOIN (
            SELECT thread_id, MAX(rowid) AS max_rowid
            FROM thread_continuity_decisions
            GROUP BY thread_id
          ) AS latest
            ON latest.thread_id = d.thread_id
           AND latest.max_rowid = d.rowid
          ORDER BY d.updated_at DESC, d.rowid DESC
        `
    ).pipe(
      Effect.map((rows) => {
        const map = new Map<ThreadId, DecisionRow>();
        for (const row of rows) {
          const key = row.thread_id as ThreadId;
          if (!map.has(key)) map.set(key, row);
        }
        return map;
      }),
      Effect.mapError(mapSqlError("loadLastDecisionsByThread")),
    );

  const loadUncertainThreads = (onlyThreadId?: ThreadId) =>
    (onlyThreadId !== undefined
      ? sql<{ readonly thread_id: string }>`
          SELECT DISTINCT d.thread_id
          FROM thread_continuity_decisions AS d
          INNER JOIN thread_continuity_contracts AS c
            ON c.thread_id = d.thread_id
           AND c.revision = d.contract_revision
          WHERE d.thread_id = ${onlyThreadId}
            AND d.outcome = 'pilot_uncertain'
        `
      : sql<{ readonly thread_id: string }>`
          SELECT DISTINCT d.thread_id
          FROM thread_continuity_decisions AS d
          INNER JOIN thread_continuity_contracts AS c
            ON c.thread_id = d.thread_id
           AND c.revision = d.contract_revision
          WHERE d.outcome = 'pilot_uncertain'
        `
    ).pipe(
      Effect.map((rows) => new Set(rows.map((row) => row.thread_id as ThreadId))),
      Effect.mapError(mapSqlError("loadUncertainThreads")),
    );

  const loadLatestAssistantMessages = Effect.fn(
    "ThreadContinuityService.loadLatestAssistantMessages",
  )(function* (
    targets: ReadonlyArray<{ readonly threadId: ThreadId; readonly latestRunId: RunId | null }>,
  ) {
    const result = new Map<
      ThreadId,
      { readonly text: string | null; readonly readable: boolean; readonly hasMessage: boolean }
    >();
    for (const target of targets) {
      if (target.latestRunId === null) {
        result.set(target.threadId, { text: null, readable: true, hasMessage: false });
        continue;
      }
      const rows = yield* sql<{ readonly text: string | null }>`
        SELECT json_extract(payload_json, '$.text') AS text
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${target.threadId}
          AND run_id = ${target.latestRunId}
          AND role = 'assistant'
        ORDER BY created_at DESC, message_id DESC
        LIMIT 1
      `.pipe(Effect.result);
      if (rows._tag === "Failure") {
        result.set(target.threadId, { text: null, readable: false, hasMessage: false });
      } else {
        const text = rows.success[0]?.text;
        const normalizedText = typeof text === "string" ? text : null;
        result.set(target.threadId, {
          text: normalizedText,
          readable: true,
          hasMessage: normalizedText !== null && normalizedText.trim().length > 0,
        });
      }
    }
    return result;
  });

  const computeContractSpendUsd = Effect.fn("ThreadContinuityService.computeContractSpendUsd")(
    function* (
      threadId: ThreadId,
      rootThreadId: ThreadId,
      contract: ContinuityContract,
      currentSettings: ServerSettingsContract,
    ) {
      const overrideRates = createOverrideRateTable(currentSettings.usagePriceOverrides);
      const rows = yield* sql<{
        readonly status: string;
        readonly payload_json: string;
        readonly run_id: string | null;
      }>`
        SELECT pt.status, pt.payload_json, r.run_id
        FROM orchestration_v2_projection_provider_turns AS pt
        LEFT JOIN orchestration_v2_projection_run_attempts AS ra
          ON ra.attempt_id = pt.run_attempt_id
        LEFT JOIN orchestration_v2_projection_runs AS r
          ON r.run_id = ra.run_id
        WHERE (
          pt.thread_id = ${threadId}
          OR pt.thread_id IN (
            SELECT thread_id
            FROM orchestration_v2_projection_threads
            WHERE json_valid(payload_json)
              AND (
                json_extract(payload_json, '$.lineage.rootThreadId') = ${rootThreadId}
                OR json_extract(payload_json, '$.lineage.parentThreadId') = ${threadId}
              )
          )
        )
        AND (
          (r.requested_at IS NOT NULL AND r.requested_at >= ${contract.createdAt})
          OR (
            r.run_id IS NOT NULL
            AND r.run_id IN (
              SELECT admitted_run_id
              FROM thread_continuity_decisions
              WHERE contract_id = ${contract.contractId}
                AND contract_revision = ${contract.revision}
                AND admitted_run_id IS NOT NULL
            )
          )
          OR (
            r.run_id IS NULL
            AND (
              (pt.started_at IS NULL AND pt.completed_at IS NULL)
              OR (pt.started_at IS NOT NULL AND pt.started_at >= ${contract.createdAt})
              OR (pt.completed_at IS NOT NULL AND pt.completed_at >= ${contract.createdAt})
            )
          )
        )
      `.pipe(Effect.result);
      if (rows._tag === "Failure") {
        return { costUsd: null, readable: false as const };
      }
      let total = 0;
      for (const row of rows.success) {
        if (row.run_id === null) {
          return { costUsd: null, readable: false as const };
        }
        const turnCost = estimateProviderTurnCostUsd(row.payload_json, overrideRates, {
          isTerminal: !ACTIVE_PROVIDER_TURN_STATUSES.has(row.status),
        });
        if (turnCost === null) {
          return { costUsd: null, readable: false as const };
        }
        total += turnCost;
      }
      return { costUsd: total, readable: true as const };
    },
  );

  const loadSignalIndexes = Effect.fn("ThreadContinuityService.loadSignalIndexes")(
    function* (input: {
      readonly onlyThreadId?: ThreadId;
      readonly onlyRootThreadId?: ThreadId;
      readonly toolLoopThreadIds: ReadonlyArray<ThreadId>;
    }) {
      const { onlyThreadId, onlyRootThreadId, toolLoopThreadIds } = input;
      const latestRuns =
        onlyThreadId !== undefined
          ? yield* sql<LatestRunRow>`
              SELECT run_id, thread_id, status
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${onlyThreadId}
              ORDER BY ordinal DESC
              LIMIT 1
            `.pipe(Effect.mapError(mapSqlError("loadLatestRuns")))
          : yield* sql<LatestRunRow>`
              SELECT r.thread_id, r.run_id, r.status
              FROM orchestration_v2_projection_runs AS r
              INNER JOIN (
                SELECT thread_id, MAX(ordinal) AS max_ordinal
                FROM orchestration_v2_projection_runs
                GROUP BY thread_id
              ) AS latest
                ON latest.thread_id = r.thread_id
               AND latest.max_ordinal = r.ordinal
            `.pipe(Effect.mapError(mapSqlError("loadLatestRuns")));
      const latestRunByThread = new Map<ThreadId, LatestRunRow>();
      for (const row of latestRuns) {
        latestRunByThread.set(row.thread_id as ThreadId, row);
      }

      const queuedRows =
        onlyThreadId !== undefined
          ? yield* sql<{ readonly thread_id: string }>`
              SELECT DISTINCT thread_id
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${onlyThreadId}
                AND status = 'queued'
            `.pipe(Effect.mapError(mapSqlError("loadQueuedRuns")))
          : yield* sql<{ readonly thread_id: string }>`
              SELECT DISTINCT thread_id
              FROM orchestration_v2_projection_runs
              WHERE status = 'queued'
            `.pipe(Effect.mapError(mapSqlError("loadQueuedRuns")));
      const queuedThreads = new Set(queuedRows.map((row) => row.thread_id as ThreadId));

      const pendingSecrets =
        onlyThreadId !== undefined
          ? yield* sql<{ readonly thread_id: string }>`
              SELECT DISTINCT thread_id
              FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${onlyThreadId}
                AND type = 'secret_request'
                AND status IN ('pending', 'running', 'waiting')
            `.pipe(Effect.mapError(mapSqlError("loadPendingSecrets")))
          : yield* sql<{ readonly thread_id: string }>`
              SELECT DISTINCT thread_id
              FROM orchestration_v2_projection_turn_items
              WHERE type = 'secret_request'
                AND status IN ('pending', 'running', 'waiting')
            `.pipe(Effect.mapError(mapSqlError("loadPendingSecrets")));
      const secretThreads = new Set(pendingSecrets.map((row) => row.thread_id as ThreadId));

      const interruptItems =
        onlyThreadId !== undefined
          ? yield* sql<{ readonly thread_id: string; readonly run_id: string | null }>`
              SELECT thread_id, run_id
              FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${onlyThreadId}
                AND type = 'run_interrupt_request'
                AND status = 'completed'
            `.pipe(Effect.mapError(mapSqlError("loadInterruptItems")))
          : yield* sql<{ readonly thread_id: string; readonly run_id: string | null }>`
              SELECT thread_id, run_id
              FROM orchestration_v2_projection_turn_items
              WHERE type = 'run_interrupt_request'
                AND status = 'completed'
            `.pipe(Effect.mapError(mapSqlError("loadInterruptItems")));
      const stoppedRunsByThread = new Map<ThreadId, Set<string>>();
      for (const row of interruptItems) {
        if (row.run_id === null) continue;
        const tid = row.thread_id as ThreadId;
        let set = stoppedRunsByThread.get(tid);
        if (set === undefined) {
          set = new Set();
          stoppedRunsByThread.set(tid, set);
        }
        set.add(row.run_id);
      }

      const mcpApprovalResult =
        onlyThreadId !== undefined
          ? yield* sql<{ readonly thread_id: string | null }>`
              SELECT DISTINCT thread_id
              FROM mcp_approvals
              WHERE status = 'pending'
                AND thread_id = ${onlyThreadId}
            `.pipe(Effect.result)
          : yield* sql<{ readonly thread_id: string | null }>`
              SELECT DISTINCT thread_id
              FROM mcp_approvals
              WHERE status = 'pending'
                AND thread_id IS NOT NULL
            `.pipe(Effect.result);
      const mcpApprovalsReadable = mcpApprovalResult._tag === "Success";
      const mcpApprovalThreads = new Set(
        mcpApprovalsReadable
          ? mcpApprovalResult.success.flatMap((row) =>
              row.thread_id === null ? [] : [row.thread_id as ThreadId],
            )
          : [],
      );

      const pausedStretchResult =
        onlyRootThreadId !== undefined
          ? yield* sql<{ readonly root_thread_id: string }>`
              SELECT DISTINCT root_thread_id
              FROM orchestration_v2_stretch_budgets
              WHERE root_thread_id = ${onlyRootThreadId}
                AND paused_at IS NOT NULL
                AND pause_token IS NOT NULL
            `.pipe(Effect.result)
          : yield* sql<{ readonly root_thread_id: string }>`
              SELECT DISTINCT root_thread_id
              FROM orchestration_v2_stretch_budgets
              WHERE paused_at IS NOT NULL
                AND pause_token IS NOT NULL
            `.pipe(Effect.result);
      const stretchBudgetsReadable = pausedStretchResult._tag === "Success";
      const pausedStretchRoots = new Set(
        stretchBudgetsReadable
          ? pausedStretchResult.success.map((row) => row.root_thread_id as ThreadId)
          : [],
      );

      const toolItemsByThread = new Map<ThreadId, Array<TurnItemFlagRow>>();
      if (toolLoopThreadIds.length > 0) {
        const recentTools = yield* sql<TurnItemFlagRow>`
          SELECT ti.thread_id, ti.run_id, ti.type, ti.status, ti.payload_json
          FROM orchestration_v2_projection_turn_items AS ti
          INNER JOIN (
            SELECT thread_id, MAX(ordinal) AS max_ordinal
            FROM orchestration_v2_projection_runs
            WHERE thread_id IN (SELECT value FROM json_each(${encodeStringArray([...toolLoopThreadIds])}))
            GROUP BY thread_id
          ) AS lr
            ON lr.thread_id = ti.thread_id
          INNER JOIN orchestration_v2_projection_runs AS r
            ON r.thread_id = lr.thread_id
           AND r.ordinal = lr.max_ordinal
           AND r.run_id = ti.run_id
          WHERE ti.type IN ('command_execution', 'dynamic_tool')
            AND ti.status IN ('completed', 'failed')
          ORDER BY ti.thread_id ASC, ti.ordinal ASC
        `.pipe(Effect.mapError(mapSqlError("loadRecentTools")));
        for (const row of recentTools) {
          const tid = row.thread_id as ThreadId;
          let list = toolItemsByThread.get(tid);
          if (list === undefined) {
            list = [];
            toolItemsByThread.set(tid, list);
          }
          list.push(row);
        }
      }

      return {
        latestRunByThread,
        queuedThreads,
        secretThreads,
        stoppedRunsByThread,
        mcpApprovalThreads,
        mcpApprovalsReadable,
        pausedStretchRoots,
        stretchBudgetsReadable,
        toolItemsByThread,
      };
    },
  );

  const computeCauseMetrics = Effect.fn("ThreadContinuityService.computeCauseMetrics")(function* (
    nowMs: number,
  ) {
    const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs - SEVEN_DAYS_MS));
    const episodes = yield* sql<EpisodeRow>`
        SELECT
          episode_id,
          thread_id,
          primary_cause,
          mechanical_interventions,
          stalled_seconds,
          opened_at,
          resolved_at
        FROM thread_continuity_episodes
        WHERE opened_at >= ${cutoffIso}
      `.pipe(Effect.mapError(mapSqlError("computeCauseMetrics.episodes")));

    const decisionCounts = yield* sql<{
      readonly primary_cause: ContinuityPrimaryCause;
      readonly outcome: ContinuityDecisionOutcome;
      readonly cnt: number;
    }>`
        SELECT primary_cause, outcome, COUNT(*) AS cnt
        FROM thread_continuity_decisions
        WHERE created_at >= ${cutoffIso}
        GROUP BY primary_cause, outcome
      `.pipe(Effect.mapError(mapSqlError("computeCauseMetrics.decisions")));

    const metrics = new Map<
      ContinuityPrimaryCause,
      {
        episodes: number;
        mechanicalInterventions: number;
        stalledSeconds: number;
        predictedResumes: number;
        admittedResumes: number;
      }
    >();
    for (const cause of ALL_CAUSES) {
      metrics.set(cause, {
        episodes: 0,
        mechanicalInterventions: 0,
        stalledSeconds: 0,
        predictedResumes: 0,
        admittedResumes: 0,
      });
    }

    let openEpisodes = 0;
    let indeterminateEpisodes = 0;
    for (const episode of episodes) {
      const bucket = metrics.get(episode.primary_cause);
      if (bucket !== undefined) {
        bucket.episodes += 1;
        bucket.mechanicalInterventions += episode.mechanical_interventions;
        const elapsed =
          episode.resolved_at === null
            ? Math.max(0, Math.round((nowMs - Date.parse(episode.opened_at)) / 1_000))
            : episode.stalled_seconds;
        bucket.stalledSeconds += Number.isFinite(elapsed) ? elapsed : 0;
      }
      if (episode.resolved_at === null) openEpisodes += 1;
      if (episode.primary_cause === "indeterminate") indeterminateEpisodes += 1;
    }

    for (const row of decisionCounts) {
      const bucket = metrics.get(row.primary_cause);
      if (bucket === undefined) continue;
      if (row.outcome === "shadow_eligible") bucket.predictedResumes += row.cnt;
      if (row.outcome === "pilot_admitted" || row.outcome === "pilot_completed") {
        bucket.admittedResumes += row.cnt;
      }
    }

    const list: Array<ContinuityCauseMetric> = ALL_CAUSES.map((cause) => {
      const bucket = metrics.get(cause)!;
      return {
        cause,
        episodes: bucket.episodes,
        mechanicalInterventions: bucket.mechanicalInterventions,
        stalledMinutes: Math.round((bucket.stalledSeconds / 60) * 10) / 10,
        predictedResumes: bucket.predictedResumes,
        admittedResumes: bucket.admittedResumes,
      };
    });

    return { causeMetrics: list, openEpisodes, indeterminateEpisodes };
  });

  const loadUnboundAlerts = Effect.fn("ThreadContinuityService.loadUnboundAlerts")(function* () {
    if (Option.isNone(attentionOpt)) return [] as ReadonlyArray<ContinuityUnboundAlert>;
    const items = yield* attentionOpt.value
      .listAttentionItems({ limit: 50 })
      .pipe(Effect.orElseSucceed(() => []));
    return items
      .filter((item) => item.threadId === null)
      .map((item) => ({
        id: item.id,
        kind: item.kind,
        title: item.title,
        detail: item.detail,
        severity: item.severity,
        createdAt: item.createdAt,
      }));
  });

  const buildLiveSnapshot = Effect.fn("ThreadContinuityService.buildLiveSnapshot")(
    function* (options?: {
      readonly includeClosed?: boolean;
      readonly onlyThreadId?: ThreadId;
      readonly forceInspectWorkspace?: boolean;
    }) {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const nowIso = DateTime.formatIso(now);
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ThreadContinuityError({
              code: "internal_error",
              operation: "buildLiveSnapshot.settings",
              messageText: "Failed to load server settings for continuity snapshot.",
              cause,
            }),
        ),
      );
      const config: ThreadContinuityConfig = currentSettings.threadContinuity;
      const projectSnap = yield* projects.snapshot.pipe(
        Effect.mapError(
          (cause) =>
            new ThreadContinuityError({
              code: "internal_error",
              operation: "buildLiveSnapshot.projects",
              messageText: "Failed to load project list for continuity snapshot.",
              cause,
            }),
        ),
      );
      const projectById = new Map<ProjectId, (typeof projectSnap.projects)[number]>();
      for (const project of projectSnap.projects) {
        projectById.set(project.id, project);
      }

      const activeSnapshot = yield* projections.getShellSnapshot({ location: "active" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadContinuityError({
              code: "internal_error",
              operation: "buildLiveSnapshot.shells",
              messageText: "Failed to read orchestration thread snapshot.",
              cause,
            }),
        ),
      );
      const onlyThreadId = options?.onlyThreadId;
      const contractsByThread = yield* loadContractsByThread(onlyThreadId);
      const lastDecisionByThread = yield* loadLastDecisionsByThread(onlyThreadId);
      const uncertainThreads = yield* loadUncertainThreads(onlyThreadId);
      const activeLeases = yield* workspaceIsolation
        .listActiveLeases()
        .pipe(Effect.mapError(mapSqlError("buildLiveSnapshot.leases")));
      const activePilotCount = activeLeases.size;

      const allThreads = activeSnapshot.threads;
      const childCountByRoot = new Map<ThreadId, number>();
      for (const shell of allThreads) {
        if (
          shell.lineage.relationshipToParent === "subagent" ||
          shell.delegatedFrom !== undefined
        ) {
          const root = shell.lineage.rootThreadId ?? shell.lineage.parentThreadId;
          if (root !== null) {
            childCountByRoot.set(root, (childCountByRoot.get(root) ?? 0) + 1);
          }
        }
      }

      const rootThreads = allThreads.filter((shell) => {
        if (!isRootListedThread(shell)) return false;
        if (onlyThreadId !== undefined && shell.id !== onlyThreadId) return false;
        return true;
      });
      const onlyRootThreadId =
        onlyThreadId !== undefined ? rootThreads[0]?.lineage.rootThreadId : undefined;

      const candidateThreadIds: Array<ThreadId> = [];
      const assistantCheckThreadIds: Array<ThreadId> = [];
      for (const shell of rootThreads) {
        const contract = contractsByThread.get(shell.id) ?? null;
        if (
          options?.forceInspectWorkspace === true ||
          (contract !== null && contract.status === "active")
        ) {
          candidateThreadIds.push(shell.id);
        }
        if (
          shell.archivedAt === null &&
          shell.deletedAt === null &&
          shell.settledOverride !== "settled" &&
          shell.activeRunId === null &&
          shell.pendingRuntimeRequest === null
        ) {
          assistantCheckThreadIds.push(shell.id);
        }
      }

      const signals = yield* loadSignalIndexes({
        ...(onlyThreadId === undefined ? {} : { onlyThreadId }),
        ...(onlyRootThreadId === undefined ? {} : { onlyRootThreadId }),
        toolLoopThreadIds: candidateThreadIds,
      });
      const latestAssistantByThread = yield* loadLatestAssistantMessages(
        assistantCheckThreadIds.map((threadId) => {
          const shell = rootThreads.find((entry) => entry.id === threadId);
          const latestRunRow = signals.latestRunByThread.get(threadId);
          const latestRunId =
            shell?.latestRunId ?? (latestRunRow?.run_id as RunId | undefined) ?? null;
          return { threadId, latestRunId };
        }),
      );

      const effectiveCwdByThread = new Map<ThreadId, string | null>();
      const normalizedCwdGroups = new Map<string, Array<ThreadId>>();
      for (const shell of allThreads) {
        if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
        const project = projectById.get(shell.projectId);
        const effectiveCwd = shell.worktreePath ?? project?.workspaceRoot ?? null;
        effectiveCwdByThread.set(shell.id, effectiveCwd);
        if (!isRootListedThread(shell)) continue;
        const cwdKey = normalizeCwdKey(effectiveCwd);
        if (cwdKey !== null) {
          let group = normalizedCwdGroups.get(cwdKey);
          if (group === undefined) {
            group = [];
            normalizedCwdGroups.set(cwdKey, group);
          }
          group.push(shell.id);
        }
      }

      // Only spawn Git processes for threads with an active contract or explicit admission/upsert inspection.
      const peerRoots = new Map<ThreadId, string>();
      const inspectedThreadSet = new Set(candidateThreadIds);
      for (const shell of rootThreads) {
        if (!inspectedThreadSet.has(shell.id)) continue;
        const effectiveCwd = effectiveCwdByThread.get(shell.id) ?? null;
        const root = yield* workspaceIsolation.resolveCanonicalRoot(effectiveCwd);
        if (root !== null) peerRoots.set(shell.id, root);
      }

      if (peerRoots.size > 0) {
        for (const shell of allThreads) {
          if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
          if (peerRoots.has(shell.id)) continue;
          if (!isRootListedThread(shell)) continue;
          const cwd = effectiveCwdByThread.get(shell.id) ?? null;
          if (cwd === null) continue;
          const root = yield* workspaceIsolation.resolveCanonicalRoot(cwd);
          if (root !== null) peerRoots.set(shell.id, root);
        }
      }

      const items: Array<ContinuityThreadItem> = [];
      for (const shell of rootThreads) {
        const project = projectById.get(shell.projectId);
        const contract = contractsByThread.get(shell.id) ?? null;
        const latestRunRow = signals.latestRunByThread.get(shell.id);
        const latestRunId =
          shell.latestRunId ?? (latestRunRow?.run_id as RunId | undefined) ?? null;
        const latestRunStatus = latestRunRow?.status ?? null;
        const lastDecision = lastDecisionByThread.get(shell.id) ?? null;
        const effectiveCwd = effectiveCwdByThread.get(shell.id) ?? null;
        const inspectFull = inspectedThreadSet.has(shell.id);
        let workspace: ContinuityThreadItem["workspace"] = null;
        let hasOutOfScopeDirtyPaths = false;
        let workspaceCapped = false;
        let hasEscapingSymlink = false;
        if (inspectFull) {
          const inspected = yield* workspaceIsolation.inspectWorkspaceWithPaths({
            threadId: shell.id,
            effectiveCwd,
            peerRoots,
            activeLeases,
            ...(contract?.baseHeadSha === undefined ? {} : { baseHeadSha: contract.baseHeadSha }),
          });
          // The agent may also write to these folders, but leases and scope checks cover only the cwd.
          const reachesOtherFolders = yield* workspaceFolders
            .forThread({ projectId: shell.projectId, worktreePath: shell.worktreePath })
            .pipe(
              Effect.map((reachable) => reachable.extraRoots.length > 0),
              Effect.orElseSucceed(() => true),
            );
          workspace = {
            ...inspected.info,
            isIsolatedWorktree: inspected.info.isIsolatedWorktree && !reachesOtherFolders,
          };
          workspaceCapped = inspected.capped;
          hasEscapingSymlink = inspected.hasEscapingSymlink;
          hasOutOfScopeDirtyPaths =
            contract !== null &&
            contract.allowedAction === "edit_and_verify" &&
            contract.allowedPaths.length > 0 &&
            inspected.dirtyPaths.some(
              (filePath) => !isGitPathWithinAllowedPaths(filePath, contract.allowedPaths),
            );
        } else {
          const cwdKey = normalizeCwdKey(effectiveCwd);
          const peers = cwdKey === null ? [] : (normalizedCwdGroups.get(cwdKey) ?? []);
          const sharedWithThreadIds = peers.filter((peerId) => peerId !== shell.id);
          if (sharedWithThreadIds.length > 0) {
            workspace = {
              effectiveCwd,
              canonicalRoot: null,
              isIsolatedWorktree: false,
              headSha: null,
              statusDigest: null,
              dirtyFileCount: 0,
              sharedWithThreadIds,
              leaseHeldByThreadId: null,
            };
          }
        }
        const stopRequestedOnLatestRun =
          latestRunId !== null &&
          (signals.stoppedRunsByThread.get(shell.id)?.has(latestRunId) ?? false);
        const toolItems = signals.toolItemsByThread.get(shell.id) ?? [];
        const dbAssistant = latestAssistantByThread.get(shell.id);
        const visibleAssistantText =
          shell.latestVisibleMessage?.role === "assistant" &&
          shell.latestVisibleMessage.text.trim().length > 0
            ? shell.latestVisibleMessage.text
            : null;
        // Defense-in-depth: veto on shell.latestVisibleMessage too, but require latestRunId's DB message for readability.
        const assistantText =
          [dbAssistant?.text ?? "", visibleAssistantText ?? ""]
            .filter((part) => part.trim().length > 0)
            .join("\n\n") || null;
        const requiresAssistantMessage =
          contract !== null && contract.status === "active" && latestRunId !== null;
        const assistantReadable =
          dbAssistant === undefined
            ? !requiresAssistantMessage
            : dbAssistant.readable && (!requiresAssistantMessage || dbAssistant.hasMessage);
        const spend =
          contract !== null && contract.status === "active"
            ? yield* computeContractSpendUsd(
                shell.id,
                shell.lineage.rootThreadId,
                contract,
                currentSettings,
              )
            : { costUsd: null, readable: true as const };
        const stateComplete =
          assistantReadable &&
          spend.readable &&
          signals.mcpApprovalsReadable &&
          signals.stretchBudgetsReadable;
        const providerDriver = resolveProviderDriver(shell, currentSettings.providerInstances);

        const evaluated = evaluateThreadContinuity({
          shell,
          latestRunStatus,
          hasQueuedRun: signals.queuedThreads.has(shell.id),
          hasPendingSecretRequest: signals.secretThreads.has(shell.id),
          hasPendingMcpApproval: signals.mcpApprovalThreads.has(shell.id),
          hasPausedStretchBudget: signals.pausedStretchRoots.has(shell.lineage.rootThreadId),
          stopRequestedOnLatestRun,
          repeatLoopDetected: hasRepeatLoop(toolItems),
          assistantText,
          providerDriver,
          contract,
          workspace,
          config,
          activePilotCount,
          connected: true,
          stateComplete,
          hasUncertainPriorDecision: uncertainThreads.has(shell.id),
          nowMs,
          estimatedContractCostUsd: spend.costUsd,
          hasOutOfScopeDirtyPaths,
          workspaceCapped,
          hasEscapingSymlink,
        });

        if (options?.includeClosed === false && evaluated.destination === "closed") {
          continue;
        }

        const lastActivityDate =
          shell.latestRunCompletedAt ?? shell.latestRunRequestedAt ?? shell.updatedAt;
        items.push({
          threadId: shell.id,
          rootThreadId: shell.lineage.rootThreadId,
          projectId: shell.projectId,
          projectName: project?.title ?? null,
          title: shell.title,
          branch: shell.branch,
          worktreePath: shell.worktreePath,
          providerInstanceId: shell.providerInstanceId,
          providerDriver,
          latestRunId,
          latestRunStatus,
          lastActivityAt: DateTime.formatIso(lastActivityDate),
          destination: evaluated.destination,
          primaryCause: evaluated.primaryCause,
          primaryReason: evaluated.primaryReason,
          secondaryReasons: [...evaluated.secondaryReasons],
          ownerKind: evaluated.ownerKind,
          explanation: evaluated.explanation,
          nextStepLabel: evaluated.nextStepLabel,
          canAutoAdmitInPilot: evaluated.canAutoAdmitInPilot,
          pilotBlockReason: evaluated.pilotBlockReason,
          providerPilotSupported: evaluated.providerPilotSupported,
          contract,
          workspace,
          lastDecisionId: lastDecision?.decision_id ?? null,
          lastDecisionOutcome: lastDecision?.outcome ?? null,
          lastFeedbackVerdict: lastDecision?.feedback_verdict ?? null,
          childCount: childCountByRoot.get(shell.lineage.rootThreadId) ?? 0,
          pullRequestCount: (shell.pullRequests ?? []).length,
        });
      }

      items.sort((left, right) => {
        const rankDiff =
          destinationSortRank(left.destination) - destinationSortRank(right.destination);
        if (rankDiff !== 0) return rankDiff;
        const leftMs = Date.parse(left.lastActivityAt);
        const rightMs = Date.parse(right.lastActivityAt);
        if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
          // Oldest decisions surface first inside needs_you; newest first elsewhere.
          return left.destination === "needs_you" ? leftMs - rightMs : rightMs - leftMs;
        }
        return left.threadId.localeCompare(right.threadId);
      });

      const unboundAlerts = onlyThreadId !== undefined ? [] : yield* loadUnboundAlerts();
      const metrics =
        onlyThreadId !== undefined
          ? { causeMetrics: [], openEpisodes: 0, indeterminateEpisodes: 0 }
          : yield* computeCauseMetrics(nowMs);

      return {
        policyVersion: CONTINUITY_POLICY_VERSION,
        config,
        reconciledAt: nowIso,
        partialCoverage: false,
        partialCoverageReason: null,
        activePilotCount,
        items,
        unboundAlerts,
        causeMetrics: metrics.causeMetrics,
        openEpisodes: metrics.openEpisodes,
        indeterminateEpisodes: metrics.indeterminateEpisodes,
      } satisfies ContinuitySnapshotResult;
    },
  );

  const upsertEpisodeAndRecordDecision = Effect.fn(
    "ThreadContinuityService.upsertEpisodeAndRecordDecision",
  )(function* (input: {
    readonly item: ContinuityThreadItem;
    readonly mode: "shadow" | "pilot";
    readonly outcome: ContinuityDecisionOutcome;
    readonly nowIso: string;
    readonly admittedRunId?: RunId | null;
    readonly attemptNumber?: number | null;
    readonly explanation?: string;
    readonly reasonOverride?: ContinuityReasonCode;
  }) {
    const { item } = input;
    const primaryReason = input.reasonOverride ?? item.primaryReason;
    const causalKey = buildCausalKey({
      threadId: item.threadId,
      contractId: item.contract?.contractId ?? null,
      contractRevision: item.contract?.revision ?? null,
      observedRunId: item.latestRunId,
      primaryReason,
    });

    const existing = yield* sql<{
      readonly decision_id: string;
      readonly outcome: ContinuityDecisionOutcome;
    }>`
      SELECT decision_id, outcome
      FROM thread_continuity_decisions
      WHERE causal_key = ${causalKey}
    `.pipe(Effect.mapError(mapSqlError("recordDecision.findExisting")));

    if (existing.length > 0 && RECEIPT_REUSE_OUTCOMES.has(existing[0]!.outcome)) {
      return { decisionId: existing[0]!.decision_id, created: false as const };
    }
    if (existing.length > 0 && input.mode === "shadow" && input.outcome === existing[0]!.outcome) {
      return { decisionId: existing[0]!.decision_id, created: false as const };
    }

    const openEpisodeRows = yield* sql<{ readonly episode_id: string; readonly opened_at: string }>`
      SELECT episode_id, opened_at
      FROM thread_continuity_episodes
      WHERE thread_id = ${item.threadId}
        AND resolved_at IS NULL
      ORDER BY opened_at DESC
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("recordDecision.findEpisode")));

    let episodeId: string;
    if (item.destination === "closed") {
      if (openEpisodeRows.length > 0) {
        episodeId = openEpisodeRows[0]!.episode_id;
        const stalled = Math.max(
          0,
          Math.round(
            (Date.parse(input.nowIso) - Date.parse(openEpisodeRows[0]!.opened_at)) / 1_000,
          ),
        );
        yield* sql`
          UPDATE thread_continuity_episodes
          SET resolved_at = ${input.nowIso},
              stalled_seconds = ${Number.isFinite(stalled) ? stalled : 0},
              resolution_kind = ${primaryReason}
          WHERE episode_id = ${episodeId}
        `.pipe(Effect.mapError(mapSqlError("recordDecision.closeEpisode")));
      } else if (existing.length > 0) {
        return { decisionId: existing[0]!.decision_id, created: false as const };
      } else {
        return { decisionId: null, created: false as const };
      }
    } else if (item.contract === null && primaryReason === "missing_contract") {
      return { decisionId: existing[0]?.decision_id ?? null, created: false as const };
    } else if (openEpisodeRows.length > 0) {
      episodeId = openEpisodeRows[0]!.episode_id;
    } else {
      episodeId = `ep:${NodeCrypto.randomUUID()}`;
      yield* sql`
        INSERT INTO thread_continuity_episodes (
          episode_id,
          thread_id,
          root_thread_id,
          contract_id,
          contract_revision,
          first_observed_run_id,
          primary_cause,
          owner_kind,
          next_action_kind,
          mechanical_interventions,
          stalled_seconds,
          opened_at,
          resolved_at,
          resolution_kind
        ) VALUES (
          ${episodeId},
          ${item.threadId},
          ${item.rootThreadId},
          ${item.contract?.contractId ?? null},
          ${item.contract?.revision ?? null},
          ${item.latestRunId},
          ${item.primaryCause},
          ${item.ownerKind},
          ${item.contract?.allowedAction ?? null},
          0,
          0,
          ${input.nowIso},
          NULL,
          NULL
        )
      `.pipe(Effect.mapError(mapSqlError("recordDecision.insertEpisode")));
    }

    if (existing.length > 0) {
      const decisionId = existing[0]!.decision_id;
      yield* sql`
        UPDATE thread_continuity_decisions
        SET outcome = ${input.outcome},
            mode = ${input.mode},
            destination = ${item.destination},
            primary_cause = ${item.primaryCause},
            primary_reason = ${primaryReason},
            secondary_reasons_json = ${encodeStringArray([...item.secondaryReasons])},
            owner_kind = ${item.ownerKind},
            admitted_run_id = COALESCE(${input.admittedRunId ?? null}, admitted_run_id),
            attempt_number = COALESCE(${input.attemptNumber ?? null}, attempt_number),
            explanation = ${input.explanation ?? item.explanation},
            updated_at = ${input.nowIso}
        WHERE decision_id = ${decisionId}
      `.pipe(Effect.mapError(mapSqlError("recordDecision.updateDecision")));
      return { decisionId, created: false as const };
    }

    const decisionId = `dec:${NodeCrypto.randomUUID()}`;
    yield* sql`
      INSERT INTO thread_continuity_decisions (
        decision_id,
        episode_id,
        thread_id,
        contract_id,
        contract_revision,
        observed_run_id,
        causal_key,
        policy_version,
        mode,
        destination,
        primary_cause,
        primary_reason,
        secondary_reasons_json,
        owner_kind,
        outcome,
        admitted_run_id,
        attempt_number,
        explanation,
        feedback_verdict,
        feedback_note,
        created_at,
        updated_at
      ) VALUES (
        ${decisionId},
        ${episodeId},
        ${item.threadId},
        ${item.contract?.contractId ?? null},
        ${item.contract?.revision ?? null},
        ${item.latestRunId},
        ${causalKey},
        ${CONTINUITY_POLICY_VERSION},
        ${input.mode},
        ${item.destination},
        ${item.primaryCause},
        ${primaryReason},
        ${encodeStringArray([...item.secondaryReasons])},
        ${item.ownerKind},
        ${input.outcome},
        ${input.admittedRunId ?? null},
        ${input.attemptNumber ?? null},
        ${input.explanation ?? item.explanation},
        NULL,
        NULL,
        ${input.nowIso},
        ${input.nowIso}
      )
    `.pipe(Effect.mapError(mapSqlError("recordDecision.insertDecision")));
    return { decisionId, created: true as const };
  });

  const admitOnceUnlocked = Effect.fn("ThreadContinuityService.admitOnceUnlocked")(function* (
    input: ControlPlaneContinuityAdmitOnceInput,
  ) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    const snapshot = yield* buildLiveSnapshot({
      includeClosed: true,
      onlyThreadId: input.threadId,
      forceInspectWorkspace: true,
    });
    const item = snapshot.items.find((entry) => entry.threadId === input.threadId);
    if (item === undefined) {
      return yield* new ThreadContinuityError({
        code: "not_found",
        operation: "admitOnce",
        messageText: "Thread not found or not eligible for continuity tracking.",
      });
    }

    if (item.latestRunId !== input.expectedRunId) {
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: snapshot.config.mode,
        outcome: "pilot_refused_at_admission",
        reasonOverride: "newer_run_started",
        explanation:
          "A newer run started since this thread was evaluated. Refused without queuing.",
        nowIso,
      });
      return {
        accepted: false,
        outcome: "pilot_refused_at_admission",
        reason: "newer_run_started",
        explanation:
          "A newer run started since this thread was evaluated. Refused without queuing.",
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    const causalKey = buildCausalKey({
      threadId: item.threadId,
      contractId: item.contract?.contractId ?? null,
      contractRevision: item.contract?.revision ?? null,
      observedRunId: item.latestRunId,
      primaryReason: item.primaryReason,
    });
    const existingRows =
      item.contract !== null && item.latestRunId !== null
        ? yield* sql<DecisionRow>`
            SELECT * FROM thread_continuity_decisions
            WHERE thread_id = ${item.threadId}
              AND contract_id = ${item.contract.contractId}
              AND contract_revision = ${item.contract.revision}
              AND observed_run_id = ${item.latestRunId}
              AND outcome IN (
                'pilot_admitted',
                'pilot_completed',
                'pilot_failed',
                'pilot_stopped_by_user',
                'pilot_budget_exceeded',
                'pilot_uncertain',
                'manual_admitted'
              )
            ORDER BY updated_at DESC, rowid DESC
            LIMIT 1
          `.pipe(Effect.mapError(mapSqlError("admitOnce.findReceiptByRun")))
        : yield* sql<DecisionRow>`
            SELECT * FROM thread_continuity_decisions WHERE causal_key = ${causalKey}
          `.pipe(Effect.mapError(mapSqlError("admitOnce.findReceipt")));
    const existingReceipt = existingRows[0];
    if (existingReceipt !== undefined && RECEIPT_REUSE_OUTCOMES.has(existingReceipt.outcome)) {
      return {
        accepted:
          existingReceipt.outcome === "pilot_admitted" ||
          existingReceipt.outcome === "pilot_completed" ||
          existingReceipt.outcome === "manual_admitted",
        outcome: existingReceipt.outcome,
        reason: existingReceipt.primary_reason,
        explanation: existingReceipt.explanation,
        decisionId: existingReceipt.decision_id,
        admittedRunId: existingReceipt.admitted_run_id as RunId | null,
        reusedReceipt: true,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    if (item.destination !== "can_resume" || item.contract === null) {
      const outcome = shadowOutcomeForDestination(item.destination, item.primaryReason);
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: snapshot.config.mode,
        outcome,
        nowIso,
      });
      return {
        accepted: false,
        outcome,
        reason: item.primaryReason,
        explanation: item.explanation,
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    if (input.dryRun === true || !item.canAutoAdmitInPilot) {
      const outcome =
        input.dryRun === true || snapshot.config.mode === "shadow"
          ? "shadow_eligible"
          : "pilot_refused_at_admission";
      const reason = item.pilotBlockReason ?? item.primaryReason;
      const explanation =
        snapshot.config.mode === "shadow"
          ? "Shadow mode predicted one eligible resume. No turn was dispatched."
          : item.pilotBlockReason === "cost_cap_required"
            ? "Set a cost cap before enabling pilot admission."
            : item.pilotBlockReason === "provider_unsupported_for_pilot"
              ? "This provider adapter or runtime mode lacks verified sandbox confinement for pilot auto-resumes."
              : item.pilotBlockReason === "write_not_authorized"
                ? "Isolated worktree edits are disabled in continuity settings."
                : item.pilotBlockReason === "environment_slot_busy"
                  ? "Another continuity resume already occupies this environment slot."
                  : item.explanation;
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: snapshot.config.mode,
        outcome,
        reasonOverride: reason,
        explanation,
        nowIso,
      });
      return {
        accepted: false,
        outcome,
        reason,
        explanation,
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    const contract = item.contract;
    if (item.latestRunId === null) {
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: "pilot",
        outcome: "pilot_refused_at_admission",
        reasonOverride: "incomplete_state",
        explanation: "Thread has no completed run to guard continuation.",
        nowIso,
      });
      return {
        accepted: false,
        outcome: "pilot_refused_at_admission",
        reason: "incomplete_state",
        explanation: "Thread has no completed run to guard continuation.",
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    const canonicalRoot = item.workspace?.canonicalRoot ?? null;
    if (canonicalRoot === null) {
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: "pilot",
        outcome: "pilot_refused_at_admission",
        reasonOverride: "incomplete_state",
        explanation: "Checkout canonical root could not be verified.",
        nowIso,
      });
      return {
        accepted: false,
        outcome: "pilot_refused_at_admission",
        reason: "incomplete_state",
        explanation: "Checkout canonical root could not be verified.",
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    const preAdmissionWt = yield* workspaceIsolation.inspectWorkingTreePaths(
      item.workspace?.effectiveCwd ?? null,
      { baseHeadSha: contract.baseHeadSha },
    );
    if (preAdmissionWt === null || preAdmissionWt.capped || preAdmissionWt.hasEscapingSymlink) {
      const reason: ContinuityReasonCode =
        preAdmissionWt?.hasEscapingSymlink === true ? "write_not_authorized" : "incomplete_state";
      const explanation =
        preAdmissionWt === null
          ? "Working-tree scope could not be verified before admission."
          : preAdmissionWt.hasEscapingSymlink
            ? "Working tree contains a symlink targeting a path outside the worktree."
            : "Working tree exceeds the 256-file continuity scope verification limit.";
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: "pilot",
        outcome: "pilot_refused_at_admission",
        reasonOverride: reason,
        explanation,
        nowIso,
      });
      return {
        accepted: false,
        outcome: "pilot_refused_at_admission",
        reason,
        explanation,
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    const effectiveMaxMinutes = Math.min(
      contract.maxExtraMinutes,
      snapshot.config.maxExtraMinutesPerAttempt,
    );
    const expiresAtIso = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs + effectiveMaxMinutes * 60_000),
    );

    // Reserve workspace lease and conditionally increment attempts_used inside one transaction.
    const reservation = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const leaseResult = yield* workspaceIsolation.acquireWorkspaceLease({
            canonicalRoot,
            threadId: item.threadId,
            contractId: contract.contractId,
            maxExtraMinutes: effectiveMaxMinutes,
            nowIso,
            expiresAtIso,
          });
          if (!leaseResult.acquired) {
            return { reserved: false as const, reason: "shared_or_unisolated_checkout" as const };
          }
          const currentRows = yield* sql<{
            readonly status: ContinuityContractStatus;
            readonly revision: number;
            readonly revocation_generation: number;
            readonly attempts_used: number;
          }>`
            SELECT status, revision, revocation_generation, attempts_used
            FROM thread_continuity_contracts
            WHERE contract_id = ${contract.contractId}
          `;
          const currentRow = currentRows[0];
          if (currentRow === undefined || currentRow.status === "revoked") {
            yield* workspaceIsolation.releaseWorkspaceLease({
              canonicalRoot,
              generation: leaseResult.generation,
              nowIso,
            });
            return { reserved: false as const, reason: "contract_revoked" as const };
          }
          if (currentRow.status === "paused") {
            yield* workspaceIsolation.releaseWorkspaceLease({
              canonicalRoot,
              generation: leaseResult.generation,
              nowIso,
            });
            return { reserved: false as const, reason: "contract_paused" as const };
          }
          if (
            currentRow.status !== "active" ||
            currentRow.revision !== contract.revision ||
            currentRow.revocation_generation !== contract.revocationGeneration
          ) {
            yield* workspaceIsolation.releaseWorkspaceLease({
              canonicalRoot,
              generation: leaseResult.generation,
              nowIso,
            });
            return { reserved: false as const, reason: "newer_run_started" as const };
          }
          const cap = Math.min(contract.maxAutoResumes, snapshot.config.maxAutoResumesPerObjective);
          if (currentRow.attempts_used >= cap) {
            yield* workspaceIsolation.releaseWorkspaceLease({
              canonicalRoot,
              generation: leaseResult.generation,
              nowIso,
            });
            return { reserved: false as const, reason: "attempt_limit_reached" as const };
          }
          yield* sql`
            UPDATE thread_continuity_contracts
            SET attempts_used = attempts_used + 1,
                updated_at = ${nowIso}
            WHERE contract_id = ${contract.contractId}
              AND status = 'active'
              AND revision = ${contract.revision}
              AND revocation_generation = ${contract.revocationGeneration}
              AND attempts_used < ${cap}
          `;
          const changedRows = yield* sql<{ readonly changed: number }>`
            SELECT changes() AS changed
          `;
          if ((changedRows[0]?.changed ?? 0) !== 1) {
            yield* workspaceIsolation.releaseWorkspaceLease({
              canonicalRoot,
              generation: leaseResult.generation,
              nowIso,
            });
            return { reserved: false as const, reason: "attempt_limit_reached" as const };
          }
          return {
            reserved: true as const,
            generation: leaseResult.generation,
            attemptNumber: currentRow.attempts_used + 1,
          };
        }),
      )
      .pipe(Effect.mapError(mapSqlError("admitOnce.reserve")));

    if (!reservation.reserved) {
      const reason = reservation.reason;
      const explanation =
        reason === "attempt_limit_reached"
          ? "Automatic resume limit already consumed for this objective."
          : reason === "contract_revoked"
            ? "Continuity contract was revoked before admission."
            : reason === "contract_paused"
              ? "Continuity contract was paused before admission."
              : reason === "newer_run_started"
                ? "Continuity contract changed before admission completed."
                : "Another thread acquired a lease on the same canonical checkout.";
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: "pilot",
        outcome: "pilot_refused_at_admission",
        reasonOverride: reason,
        explanation,
        nowIso,
      });
      return {
        accepted: false,
        outcome: "pilot_refused_at_admission",
        reason,
        explanation,
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    const nonce = NodeCrypto.randomUUID().slice(0, 8);
    const commandId = CommandId.make(
      `continuity:${item.threadId}:${contract.contractId}:r${contract.revision}:a${reservation.attemptNumber}:${item.latestRunId}:${nonce}`,
    );
    const messageId = MessageId.make(commandId);
    const promptText = buildScopedContinuationPrompt(contract);

    const dispatchResult = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId,
        threadId: item.threadId,
        messageId,
        text: promptText,
        attachments: [],
        continuityContinuationOfRunId: item.latestRunId,
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.result);

    if (dispatchResult._tag === "Failure") {
      const failure = dispatchResult.failure as {
        readonly _tag?: string;
        readonly cause?: unknown;
      };
      const isPreconditionRejection =
        failure._tag !== undefined && PRECONDITION_REJECTION_TAGS.has(failure._tag);
      if (isPreconditionRejection) {
        yield* workspaceIsolation
          .releaseWorkspaceLease({
            canonicalRoot,
            generation: reservation.generation,
            nowIso,
          })
          .pipe(Effect.ignore);
        clearLeaseMemory(canonicalRoot, reservation.generation);
        yield* sql`
          UPDATE thread_continuity_contracts
          SET attempts_used = MAX(0, attempts_used - 1),
              updated_at = ${nowIso}
          WHERE contract_id = ${contract.contractId}
        `.pipe(Effect.ignore);
        const recorded = yield* upsertEpisodeAndRecordDecision({
          item,
          mode: "pilot",
          outcome: "pilot_refused_at_admission",
          reasonOverride: "newer_run_started",
          explanation: "Server admission guard rejected dispatch because thread state changed.",
          nowIso,
        });
        return {
          accepted: false,
          outcome: "pilot_refused_at_admission",
          reason: "newer_run_started",
          explanation: "Server admission guard rejected dispatch because thread state changed.",
          decisionId: recorded.decisionId,
          admittedRunId: null,
          reusedReceipt: false,
        } satisfies ControlPlaneContinuityAdmitOnceResult;
      }

      // Uncertain provider outcome: keep both attempts_used and the lease until expiry/terminal
      // reconciliation so no second thread races into the same checkout.
      const recorded = yield* upsertEpisodeAndRecordDecision({
        item,
        mode: "pilot",
        outcome: "pilot_uncertain",
        reasonOverride: "incomplete_state",
        explanation:
          "Dispatch outcome is uncertain after reservation. Reconcile manually before retrying.",
        attemptNumber: reservation.attemptNumber,
        nowIso,
      });
      return {
        accepted: false,
        outcome: "pilot_uncertain",
        reason: "incomplete_state",
        explanation:
          "Dispatch outcome is uncertain after reservation. Reconcile manually before retrying.",
        decisionId: recorded.decisionId,
        admittedRunId: null,
        reusedReceipt: false,
      } satisfies ControlPlaneContinuityAdmitOnceResult;
    }

    const leaseKey = `${canonicalRoot}:${reservation.generation}`;
    admissionIgnoredBaselines.set(leaseKey, preAdmissionWt.ignoredSnapshot);

    const admittedRunId = extractCreatedRunId(
      dispatchResult.success.storedEvents as ReadonlyArray<{
        readonly event?: { readonly type?: string; readonly payload?: { readonly id?: string } };
      }>,
    );
    if (admittedRunId !== null) {
      let bindResult = yield* workspaceIsolation
        .bindLeaseRunId({
          canonicalRoot,
          generation: reservation.generation,
          admittedRunId,
        })
        .pipe(Effect.result);
      if (bindResult._tag === "Failure") {
        bindResult = yield* workspaceIsolation
          .bindLeaseRunId({
            canonicalRoot,
            generation: reservation.generation,
            admittedRunId,
          })
          .pipe(Effect.result);
      }
      if (bindResult._tag === "Failure") {
        yield* Effect.logWarning("continuity.bind-lease-run-id-failed", {
          threadId: item.threadId,
          admittedRunId,
          cause: bindResult.failure,
        });
        const recorded = yield* upsertEpisodeAndRecordDecision({
          item,
          mode: "pilot",
          outcome: "pilot_uncertain",
          reasonOverride: "incomplete_state",
          admittedRunId,
          attemptNumber: reservation.attemptNumber,
          explanation:
            "Admitted run started, but binding its run ID to the workspace lease failed. Timeout sweep will recover it.",
          nowIso,
        });
        return {
          accepted: false,
          outcome: "pilot_uncertain",
          reason: "incomplete_state",
          explanation:
            "Admitted run started, but binding its run ID to the workspace lease failed. Timeout sweep will recover it.",
          decisionId: recorded.decisionId,
          admittedRunId,
          reusedReceipt: false,
        } satisfies ControlPlaneContinuityAdmitOnceResult;
      }
    }

    const recorded = yield* upsertEpisodeAndRecordDecision({
      item,
      mode: "pilot",
      outcome: "pilot_admitted",
      admittedRunId,
      attemptNumber: reservation.attemptNumber,
      explanation: `Pilot admitted attempt ${reservation.attemptNumber} for contract rev ${contract.revision}.`,
      nowIso,
    });
    return {
      accepted: true,
      outcome: "pilot_admitted",
      reason: "eligible_for_resume",
      explanation: `Pilot admitted attempt ${reservation.attemptNumber} for contract rev ${contract.revision}.`,
      decisionId: recorded.decisionId,
      admittedRunId,
      reusedReceipt: false,
    } satisfies ControlPlaneContinuityAdmitOnceResult;
  });

  const getSnapshot: ThreadContinuityService["Service"]["getSnapshot"] = Effect.fn(
    "ThreadContinuityService.getSnapshot",
  )(function* (input) {
    return yield* buildLiveSnapshot({
      includeClosed: input?.includeClosed ?? true,
      ...(input?.threadId === undefined ? {} : { onlyThreadId: input.threadId }),
    });
  });

  const evaluateAll: ThreadContinuityService["Service"]["evaluateAll"] = Effect.fn(
    "ThreadContinuityService.evaluateAll",
  )(function* (input) {
    return yield* admissionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const dryRun = input?.dryRun ?? true;
        const snapshot = yield* buildLiveSnapshot({
          includeClosed: true,
          ...(input?.threadId === undefined ? {} : { onlyThreadId: input.threadId }),
        });
        const nowIso = snapshot.reconciledAt;
        let eligibleCount = 0;
        let admittedCount = 0;
        let recordedDecisions = 0;

        for (const item of snapshot.items) {
          if (item.destination === "can_resume") {
            eligibleCount += 1;
            if (!dryRun && item.canAutoAdmitInPilot && snapshot.config.mode === "pilot") {
              const admitted = yield* admitOnceUnlocked({
                threadId: item.threadId,
                expectedRunId: item.latestRunId,
                dryRun: false,
              });
              if (admitted.accepted && !admitted.reusedReceipt) {
                admittedCount += 1;
                recordedDecisions += 1;
              }
              continue;
            }
          }

          if (item.destination === "running") continue;
          if (item.contract === null && item.primaryReason === "missing_contract") continue;
          const outcome = shadowOutcomeForDestination(item.destination, item.primaryReason);
          const recorded = yield* upsertEpisodeAndRecordDecision({
            item,
            mode: snapshot.config.mode,
            outcome,
            nowIso,
          });
          if (recorded.created) recordedDecisions += 1;
        }

        return {
          evaluatedCount: snapshot.items.length,
          eligibleCount,
          admittedCount,
          recordedDecisions,
          mode: snapshot.config.mode,
          dryRun,
          reconciledAt: nowIso,
        } satisfies ControlPlaneContinuityEvaluateResult;
      }),
    );
  });

  const upsertContract: ThreadContinuityService["Service"]["upsertContract"] = Effect.fn(
    "ThreadContinuityService.upsertContract",
  )(function* (input) {
    return yield* admissionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const validatedCost = validateContractCost(input.maxCostUsd);
        if (validatedCost !== null && Number.isNaN(validatedCost)) {
          return yield* new ThreadContinuityError({
            code: "invalid_request",
            operation: "upsertContract",
            messageText: "maxCostUsd must be a positive finite number when provided.",
          });
        }

        const shell = yield* threads
          .getThreadShell(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null) {
          return yield* new ThreadContinuityError({
            code: "not_found",
            operation: "upsertContract",
            messageText: "Thread not found.",
          });
        }

        const projectSnap = yield* projects.snapshot.pipe(
          Effect.orElseSucceed(() => ({ projects: [] })),
        );
        const project = projectSnap.projects.find((entry) => entry.id === shell.projectId);
        const effectiveCwd = shell.worktreePath ?? project?.workspaceRoot ?? null;
        const inspected = yield* workspaceIsolation.inspectWorkspaceWithPaths({
          threadId: shell.id,
          effectiveCwd,
          peerRoots: new Map(),
          activeLeases: new Map(),
        });
        const workspace = inspected.info;
        if (
          workspace.headSha === null ||
          workspace.statusDigest === null ||
          inspected.capped ||
          inspected.hasEscapingSymlink
        ) {
          return yield* new ThreadContinuityError({
            code: "invalid_request",
            operation: "upsertContract",
            messageText:
              "Cannot save continuity contract without a readable Git HEAD and working-tree baseline (<= 256 dirty files, no escaping symlinks).",
          });
        }

        const allowedPaths = normalizeAllowedPaths(input.allowedPaths);
        if (allowedPaths === null) {
          return yield* new ThreadContinuityError({
            code: "invalid_request",
            operation: "upsertContract",
            messageText:
              "allowedPaths must contain repository-relative paths without '..' segments.",
          });
        }
        // Edit-and-verify contracts always enforce isolated Git worktrees server-side.
        const requireIsolatedWorktree =
          input.allowedAction === "edit_and_verify"
            ? true
            : (input.requireIsolatedWorktree ?? false);
        const maxAutoResumes = input.maxAutoResumes ?? 1;
        const maxExtraMinutes = input.maxExtraMinutes ?? 10;
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const existingRows = yield* sql<ContractRow>`
                SELECT * FROM thread_continuity_contracts WHERE thread_id = ${input.threadId}
              `;
              const existing = existingRows[0];
              const contractId = existing?.contract_id ?? `cc:${NodeCrypto.randomUUID()}`;
              const nextRevision = (existing?.revision ?? 0) + 1;
              const createdAt = existing?.created_at ?? nowIso;

              yield* sql`
                INSERT INTO thread_continuity_contracts (
                  contract_id,
                  thread_id,
                  revision,
                  objective,
                  exit_criteria,
                  next_step,
                  allowed_action,
                  allowed_paths_json,
                  require_isolated_worktree,
                  base_head_sha,
                  base_status_digest,
                  max_auto_resumes,
                  max_extra_minutes,
                  max_cost_usd,
                  attempts_used,
                  revocation_generation,
                  status,
                  expires_at,
                  created_at,
                  updated_at
                ) VALUES (
                  ${contractId},
                  ${input.threadId},
                  ${nextRevision},
                  ${input.objective},
                  ${input.exitCriteria},
                  ${input.nextStep},
                  ${input.allowedAction},
                  ${encodeStringArray([...allowedPaths])},
                  ${requireIsolatedWorktree ? 1 : 0},
                  ${workspace.headSha},
                  ${workspace.statusDigest},
                  ${maxAutoResumes},
                  ${maxExtraMinutes},
                  ${validatedCost},
                  0,
                  ${existing?.revocation_generation ?? 0},
                  'active',
                  ${input.expiresAt ?? null},
                  ${createdAt},
                  ${nowIso}
                )
                ON CONFLICT(thread_id) DO UPDATE SET
                  revision = excluded.revision,
                  objective = excluded.objective,
                  exit_criteria = excluded.exit_criteria,
                  next_step = excluded.next_step,
                  allowed_action = excluded.allowed_action,
                  allowed_paths_json = excluded.allowed_paths_json,
                  require_isolated_worktree = excluded.require_isolated_worktree,
                  base_head_sha = excluded.base_head_sha,
                  base_status_digest = excluded.base_status_digest,
                  max_auto_resumes = excluded.max_auto_resumes,
                  max_extra_minutes = excluded.max_extra_minutes,
                  max_cost_usd = excluded.max_cost_usd,
                  attempts_used = 0,
                  status = 'active',
                  expires_at = excluded.expires_at,
                  updated_at = excluded.updated_at
              `;

              const updatedRows = yield* sql<ContractRow>`
                SELECT * FROM thread_continuity_contracts WHERE thread_id = ${input.threadId}
              `;
              return toContract(updatedRows[0]!);
            }),
          )
          .pipe(Effect.mapError(mapSqlError("upsertContract")));
      }),
    );
  });

  const revokeContract: ThreadContinuityService["Service"]["revokeContract"] = Effect.fn(
    "ThreadContinuityService.revokeContract",
  )(function* (input) {
    const nextStatus: ContinuityContractStatus = input.status ?? "revoked";
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const outcome = yield* admissionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const existingRows = yield* sql<ContractRow>`
                SELECT * FROM thread_continuity_contracts WHERE thread_id = ${input.threadId}
              `;
              const existing = existingRows[0];
              if (existing === undefined) {
                return { kind: "not_found" as const };
              }
              if (nextStatus === "active") {
                if (existing.status !== "paused") {
                  return { kind: "cannot_resume" as const, currentStatus: existing.status };
                }
                yield* sql`
                  UPDATE thread_continuity_contracts
                  SET status = 'active',
                      updated_at = ${nowIso}
                  WHERE thread_id = ${input.threadId}
                    AND status = 'paused'
                `;
                const refreshed = yield* sql<ContractRow>`
                  SELECT * FROM thread_continuity_contracts WHERE thread_id = ${input.threadId}
                `;
                return {
                  kind: "updated" as const,
                  contract: toContract(refreshed[0]!),
                  boundLeases: [] as ReadonlyArray<WorkspaceIsolation.LeaseRow>,
                };
              }

              yield* sql`
                UPDATE thread_continuity_contracts
                SET status = ${nextStatus},
                    revocation_generation = revocation_generation + 1,
                    updated_at = ${nowIso}
                WHERE thread_id = ${input.threadId}
              `;
              // Release only unbound leases; keep bound run leases active so timeout/terminal sweep still tracks them.
              const boundLeases = yield* sql<WorkspaceIsolation.LeaseRow>`
                SELECT *
                FROM thread_continuity_workspace_leases
                WHERE thread_id = ${input.threadId}
                  AND released_at IS NULL
                  AND admitted_run_id IS NOT NULL
              `;
              yield* sql`
                UPDATE thread_continuity_workspace_leases
                SET released_at = ${nowIso}
                WHERE thread_id = ${input.threadId}
                  AND released_at IS NULL
                  AND admitted_run_id IS NULL
              `;
              const refreshed = yield* sql<ContractRow>`
                SELECT * FROM thread_continuity_contracts WHERE thread_id = ${input.threadId}
              `;
              return {
                kind: "updated" as const,
                contract: toContract(refreshed[0]!),
                boundLeases,
              };
            }),
          )
          .pipe(Effect.mapError(mapSqlError("revokeContract")));

        if (result.kind === "updated" && result.boundLeases.length > 0) {
          const shell = yield* threads
            .getThreadShell(input.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell !== null) {
            for (const lease of result.boundLeases) {
              const runId = lease.admitted_run_id as RunId | null;
              if (runId === null) continue;
              yield* threads
                .interruptThread({
                  projectId: shell.projectId,
                  commandId: CommandId.make(
                    `continuity-revoke:${lease.canonical_root}:${lease.generation}:${NodeCrypto.randomUUID().slice(0, 8)}`,
                  ),
                  threadId: input.threadId,
                  runId,
                  reason: `Continuity contract ${nextStatus}.`,
                })
                .pipe(Effect.ignore);
            }
          }
        }
        return result;
      }),
    );

    if (outcome.kind === "not_found") {
      return yield* new ThreadContinuityError({
        code: "not_found",
        operation: "revokeContract",
        messageText: "No continuity contract exists for this thread.",
      });
    }
    if (outcome.kind === "cannot_resume") {
      return yield* new ThreadContinuityError({
        code: "invalid_request",
        operation: "revokeContract",
        messageText: `Only paused contracts can be resumed (current status: ${outcome.currentStatus}).`,
      });
    }
    return outcome.contract;
  });

  const admitOnce: ThreadContinuityService["Service"]["admitOnce"] = Effect.fn(
    "ThreadContinuityService.admitOnce",
  )(function* (input) {
    return yield* admissionSemaphore.withPermits(1)(admitOnceUnlocked(input));
  });

  const listAudit: ThreadContinuityService["Service"]["listAudit"] = Effect.fn(
    "ThreadContinuityService.listAudit",
  )(function* (input) {
    const rawLimit = input?.limit ?? DEFAULT_AUDIT_LIMIT;
    const limit = Math.max(1, Math.min(MAX_AUDIT_LIMIT, Math.trunc(rawLimit)));
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);

    const rows =
      input?.threadId !== undefined
        ? yield* sql<DecisionRow>`
            SELECT * FROM thread_continuity_decisions
            WHERE thread_id = ${input.threadId}
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ${limit}
          `.pipe(Effect.mapError(mapSqlError("listAudit.byThread")))
        : yield* sql<DecisionRow>`
            SELECT * FROM thread_continuity_decisions
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ${limit}
          `.pipe(Effect.mapError(mapSqlError("listAudit.all")));

    const snapshot = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(
        Effect.orElseSucceed(() => ({ threads: [] as ReadonlyArray<OrchestrationV2ThreadShell> })),
      );
    const titles = new Map<ThreadId, string>();
    for (const shell of snapshot.threads) {
      titles.set(shell.id, shell.title);
    }

    const metrics = yield* computeCauseMetrics(nowMs);
    return {
      decisions: rows.map((row) => toDecisionRecord(row, titles)),
      causeMetrics: metrics.causeMetrics,
      openEpisodes: metrics.openEpisodes,
      indeterminateEpisodes: metrics.indeterminateEpisodes,
    } satisfies ControlPlaneContinuityAuditListResult;
  });

  const recordFeedback: ThreadContinuityService["Service"]["recordFeedback"] = Effect.fn(
    "ThreadContinuityService.recordFeedback",
  )(function* (input) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updatedRow = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* sql<DecisionRow>`
            SELECT * FROM thread_continuity_decisions WHERE decision_id = ${input.decisionId}
          `;
          if (existing.length === 0) return null;
          yield* sql`
            UPDATE thread_continuity_decisions
            SET feedback_verdict = ${input.verdict},
                feedback_note = ${input.note ?? null},
                updated_at = ${nowIso}
            WHERE decision_id = ${input.decisionId}
          `;
          const refreshed = yield* sql<DecisionRow>`
            SELECT * FROM thread_continuity_decisions WHERE decision_id = ${input.decisionId}
          `;
          return refreshed[0]!;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("recordFeedback")));

    if (updatedRow === null) {
      return yield* new ThreadContinuityError({
        code: "not_found",
        operation: "recordFeedback",
        messageText: "Continuity decision record not found.",
      });
    }
    const shell = yield* threads
      .getThreadShell(updatedRow.thread_id as ThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const titles = new Map<ThreadId, string>();
    if (shell !== null) titles.set(shell.id, shell.title);
    return toDecisionRecord(updatedRow, titles);
  });

  const detectContractScopeViolation = Effect.fn(
    "ThreadContinuityService.detectContractScopeViolation",
  )(function* (contract: ContinuityContract, effectiveCwd: string | null, leaseKey: string) {
    const wt = yield* workspaceIsolation.inspectWorkingTreePaths(effectiveCwd, {
      baseHeadSha: contract.baseHeadSha,
    });
    if (wt === null) {
      return "Continuity working-tree scope could not be verified.";
    }
    if (wt.capped) {
      return "Working tree exceeds the 256-file continuity scope verification limit.";
    }
    if (wt.hasEscapingSymlink) {
      return "Continuity pilot run created a symlink escaping the worktree.";
    }
    if (contract.allowedAction === "verify_only") {
      if (
        contract.baseHeadSha === null ||
        contract.baseStatusDigest === null ||
        wt.headSha !== contract.baseHeadSha ||
        wt.statusDigest !== contract.baseStatusDigest
      ) {
        return "Continuity verify-only contract modified workspace files.";
      }
      return null;
    }
    if (contract.allowedPaths.length > 0) {
      const outOfScope = wt.dirtyPaths.find(
        (filePath) => !isGitPathWithinAllowedPaths(filePath, contract.allowedPaths),
      );
      if (outOfScope !== undefined) {
        return "Continuity pilot run modified files outside contract allowedPaths.";
      }
      const baseline = admissionIgnoredBaselines.get(leaseKey);
      if (baseline === undefined) {
        return "Continuity could not verify gitignored files after a server restart.";
      }
      for (const ignoredPath of new Set([...baseline.keys(), ...wt.ignoredSnapshot.keys()])) {
        if (baseline.get(ignoredPath) === wt.ignoredSnapshot.get(ignoredPath)) continue;
        const cleanIgnored = ignoredPath.endsWith("/") ? ignoredPath.slice(0, -1) : ignoredPath;
        if (!isGitPathWithinAllowedPaths(cleanIgnored, contract.allowedPaths)) {
          return "Continuity pilot run changed gitignored files outside contract allowedPaths.";
        }
      }
    }
    return null;
  });

  const clearLeaseMemory = (canonicalRoot: string, generation: number): void => {
    const key = `${canonicalRoot}:${generation}`;
    interruptRetries.delete(key);
    admissionIgnoredBaselines.delete(key);
  };

  const finalizeTerminalLeaseRunUnlocked = Effect.fn(
    "ThreadContinuityService.finalizeTerminalLeaseRunUnlocked",
  )(function* (threadId: ThreadId, runId: RunId, status: string, nowIso: string) {
    let scopeViolation: string | null = null;
    if (status === "completed") {
      const boundLeases = yield* sql<WorkspaceIsolation.LeaseRow>`
        SELECT *
        FROM thread_continuity_workspace_leases
        WHERE thread_id = ${threadId}
          AND admitted_run_id = ${runId}
          AND released_at IS NULL
      `.pipe(Effect.mapError(mapSqlError("finalizeTerminalLeaseRun.lease")));
      const lease = boundLeases[0];
      if (lease !== undefined) {
        const contractRows = yield* sql<ContractRow>`
          SELECT * FROM thread_continuity_contracts WHERE contract_id = ${lease.contract_id}
        `.pipe(Effect.mapError(mapSqlError("finalizeTerminalLeaseRun.contract")));
        const contract = contractRows[0] === undefined ? null : toContract(contractRows[0]);
        if (contract !== null) {
          const shell = yield* threads
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const projectSnap = yield* projects.snapshot.pipe(
            Effect.orElseSucceed(() => ({ projects: [] })),
          );
          const project =
            shell === null
              ? undefined
              : projectSnap.projects.find((entry) => entry.id === shell.projectId);
          const effectiveCwd = shell?.worktreePath ?? project?.workspaceRoot ?? null;
          scopeViolation = yield* detectContractScopeViolation(
            contract,
            effectiveCwd,
            `${lease.canonical_root}:${lease.generation}`,
          );
        }
      }
    }

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const releasedLeases = yield* sql<
            Pick<WorkspaceIsolation.LeaseRow, "canonical_root" | "generation">
          >`
            SELECT canonical_root, generation
            FROM thread_continuity_workspace_leases
            WHERE thread_id = ${threadId}
              AND admitted_run_id = ${runId}
              AND released_at IS NULL
          `;
          yield* sql`
            UPDATE thread_continuity_workspace_leases
            SET released_at = ${nowIso}
            WHERE thread_id = ${threadId}
              AND admitted_run_id = ${runId}
              AND released_at IS NULL
          `;
          for (const lease of releasedLeases) {
            clearLeaseMemory(lease.canonical_root, lease.generation);
          }
          if (status === "completed") {
            if (scopeViolation !== null) {
              yield* sql`
                UPDATE thread_continuity_contracts
                SET status = CASE WHEN status = 'active' THEN 'paused' ELSE status END,
                    revocation_generation = revocation_generation + 1,
                    updated_at = ${nowIso}
                WHERE thread_id = ${threadId}
              `;
              yield* sql`
                UPDATE thread_continuity_decisions
                SET outcome = 'pilot_budget_exceeded',
                    explanation = 'Pilot run modified files outside contract scope. Contract paused for review.',
                    updated_at = ${nowIso}
                WHERE thread_id = ${threadId}
                  AND admitted_run_id = ${runId}
                  AND outcome = 'pilot_admitted'
              `;
            } else {
              yield* sql`
                UPDATE thread_continuity_decisions
                SET outcome = 'pilot_completed',
                    explanation = 'Pilot-admitted run completed.',
                    updated_at = ${nowIso}
                WHERE thread_id = ${threadId}
                  AND admitted_run_id = ${runId}
                  AND outcome = 'pilot_admitted'
              `;
            }
          } else if (status === "failed" || status === "rolled_back") {
            yield* sql`
              UPDATE thread_continuity_decisions
              SET outcome = 'pilot_failed',
                  explanation = 'Pilot-admitted run failed.',
                  updated_at = ${nowIso}
              WHERE thread_id = ${threadId}
                AND admitted_run_id = ${runId}
                AND outcome = 'pilot_admitted'
            `;
          } else if (status === "interrupted" || status === "cancelled") {
            yield* sql`
              UPDATE thread_continuity_decisions
              SET outcome = 'pilot_stopped_by_user',
                  explanation = 'User stopped execution. Edited files remain preserved.',
                  updated_at = ${nowIso}
              WHERE thread_id = ${threadId}
                AND admitted_run_id = ${runId}
                AND outcome = 'pilot_admitted'
            `;
          }
        }),
      )
      .pipe(Effect.mapError(mapSqlError("finalizeTerminalLeaseRun")));
  });

  const handleStopEvent: ThreadContinuityService["Service"]["handleStopEvent"] = Effect.fn(
    "ThreadContinuityService.handleStopEvent",
  )(function* (threadId, runId, options) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const isTerminal = options?.terminal === true;
    yield* admissionSemaphore.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const releasedLeases = isTerminal
              ? runId !== null
                ? yield* sql<Pick<WorkspaceIsolation.LeaseRow, "canonical_root" | "generation">>`
                    SELECT canonical_root, generation
                    FROM thread_continuity_workspace_leases
                    WHERE thread_id = ${threadId}
                      AND released_at IS NULL
                      AND (admitted_run_id IS NULL OR admitted_run_id = ${runId})
                  `
                : yield* sql<Pick<WorkspaceIsolation.LeaseRow, "canonical_root" | "generation">>`
                    SELECT canonical_root, generation
                    FROM thread_continuity_workspace_leases
                    WHERE thread_id = ${threadId}
                      AND released_at IS NULL
                      AND admitted_run_id IS NULL
                  `
              : yield* sql<Pick<WorkspaceIsolation.LeaseRow, "canonical_root" | "generation">>`
                  SELECT canonical_root, generation
                  FROM thread_continuity_workspace_leases
                  WHERE thread_id = ${threadId}
                    AND released_at IS NULL
                    AND admitted_run_id IS NULL
                `;
            if (isTerminal && runId !== null) {
              yield* sql`
                UPDATE thread_continuity_workspace_leases
                SET released_at = ${nowIso}
                WHERE thread_id = ${threadId}
                  AND released_at IS NULL
                  AND (admitted_run_id IS NULL OR admitted_run_id = ${runId})
              `;
            } else {
              // Keep bound leases active until run termination so timeout sweeps can still retry interrupts.
              yield* sql`
                UPDATE thread_continuity_workspace_leases
                SET released_at = ${nowIso}
                WHERE thread_id = ${threadId}
                  AND released_at IS NULL
                  AND admitted_run_id IS NULL
              `;
            }
            for (const lease of releasedLeases) {
              clearLeaseMemory(lease.canonical_root, lease.generation);
            }
            yield* sql`
              UPDATE thread_continuity_contracts
              SET status = CASE WHEN status = 'active' THEN 'paused' ELSE status END,
                  revocation_generation = revocation_generation + 1,
                  updated_at = ${nowIso}
              WHERE thread_id = ${threadId}
            `;
            if (runId !== null) {
              yield* sql`
                UPDATE thread_continuity_decisions
                SET outcome = 'pilot_stopped_by_user',
                    explanation = 'User stopped execution. Edited files remain preserved.',
                    updated_at = ${nowIso}
                WHERE thread_id = ${threadId}
                  AND admitted_run_id = ${runId}
                  AND outcome = 'pilot_admitted'
              `;
            }
          }),
        )
        .pipe(Effect.mapError(mapSqlError("handleStopEvent"))),
    );
  });

  const handleRunTerminal: ThreadContinuityService["Service"]["handleRunTerminal"] = Effect.fn(
    "ThreadContinuityService.handleRunTerminal",
  )(function* (threadId, runId, status) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* admissionSemaphore.withPermits(1)(
      finalizeTerminalLeaseRunUnlocked(threadId, runId, status, nowIso),
    );
  });

  const enforceActiveTimeouts: ThreadContinuityService["Service"]["enforceActiveTimeouts"] =
    Effect.fn("ThreadContinuityService.enforceActiveTimeouts")(function* () {
      return yield* admissionSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const activeLeases = yield* sql<WorkspaceIsolation.LeaseRow>`
            SELECT *
            FROM thread_continuity_workspace_leases
            WHERE released_at IS NULL
          `.pipe(Effect.mapError(mapSqlError("enforceActiveTimeouts.list")));
          if (activeLeases.length === 0) return 0;

          const currentSettings = yield* settings.getSettings.pipe(
            Effect.orElseSucceed(() => null),
          );
          const projectSnap = yield* projects.snapshot.pipe(
            Effect.orElseSucceed(() => ({ projects: [] })),
          );
          let interrupted = 0;

          for (const lease of activeLeases) {
            const threadId = lease.thread_id as ThreadId;
            let runId = lease.admitted_run_id as RunId | null;
            const leaseKey = `${lease.canonical_root}:${lease.generation}`;

            // Recover admitted_run_id from the decision row if bindLeaseRunId failed at admission (never shell.activeRunId).
            if (runId === null) {
              const recoveredRows = yield* sql<{ readonly admitted_run_id: string | null }>`
                SELECT admitted_run_id
                FROM thread_continuity_decisions
                WHERE thread_id = ${threadId}
                  AND contract_id = ${lease.contract_id}
                  AND admitted_run_id IS NOT NULL
                  AND created_at >= ${lease.acquired_at}
                ORDER BY rowid DESC
                LIMIT 1
              `.pipe(Effect.orElseSucceed(() => []));
              const recoveredRunId = recoveredRows[0]?.admitted_run_id as RunId | null | undefined;
              if (recoveredRunId != null) {
                runId = recoveredRunId;
                yield* workspaceIsolation
                  .bindLeaseRunId({
                    canonicalRoot: lease.canonical_root,
                    generation: lease.generation,
                    admittedRunId: recoveredRunId,
                  })
                  .pipe(Effect.ignore);
              }
            }

            if (runId !== null) {
              const runRows = yield* sql<{ readonly status: string }>`
                SELECT status
                FROM orchestration_v2_projection_runs
                WHERE run_id = ${runId}
                LIMIT 1
              `.pipe(Effect.orElseSucceed(() => []));
              const runStatus = runRows[0]?.status ?? null;
              if (runStatus !== null && TERMINAL_RUN_STATUSES.has(runStatus)) {
                yield* finalizeTerminalLeaseRunUnlocked(threadId, runId, runStatus, nowIso);
                continue;
              }
            }

            let exceededReason: string | null =
              lease.expires_at <= nowIso ? "Continuity extra-time budget exceeded." : null;
            let pauseContractForViolation = false;
            const contractRows = yield* sql<ContractRow>`
              SELECT * FROM thread_continuity_contracts WHERE contract_id = ${lease.contract_id}
            `.pipe(Effect.orElseSucceed(() => []));
            const contract = contractRows[0] === undefined ? null : toContract(contractRows[0]);
            const shell = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.orElseSucceed(() => null));

            if (exceededReason === null && currentSettings !== null && contract !== null) {
              const cap =
                contract.maxCostUsd !== null &&
                currentSettings.threadContinuity.maxCostUsdPerObjective !== null
                  ? Math.min(
                      contract.maxCostUsd,
                      currentSettings.threadContinuity.maxCostUsdPerObjective,
                    )
                  : (contract.maxCostUsd ??
                    currentSettings.threadContinuity.maxCostUsdPerObjective);
              if (cap !== null) {
                const spend = yield* computeContractSpendUsd(
                  threadId,
                  shell?.lineage.rootThreadId ?? threadId,
                  contract,
                  currentSettings,
                );
                if (!spend.readable || (spend.costUsd !== null && spend.costUsd >= cap)) {
                  exceededReason = !spend.readable
                    ? "Continuity cost usage could not be verified."
                    : "Continuity cost cap exceeded.";
                }
              }
            }

            if (exceededReason === null && runId !== null && contract !== null) {
              const project =
                shell === null
                  ? undefined
                  : projectSnap.projects.find((entry) => entry.id === shell.projectId);
              const effectiveCwd = shell?.worktreePath ?? project?.workspaceRoot ?? null;
              const violation = yield* detectContractScopeViolation(
                contract,
                effectiveCwd,
                leaseKey,
              );
              if (violation !== null) {
                exceededReason = violation;
                pauseContractForViolation = true;
              }
            }

            if (exceededReason === null) continue;

            // Never fall back to shell.activeRunId for an unbound lease so a user-started run cannot be stopped.
            if (runId === null) {
              yield* workspaceIsolation
                .releaseWorkspaceLease({
                  canonicalRoot: lease.canonical_root,
                  generation: lease.generation,
                  nowIso,
                })
                .pipe(Effect.ignore);
              clearLeaseMemory(lease.canonical_root, lease.generation);
              continue;
            }

            const attemptsSoFar = interruptRetries.get(leaseKey) ?? 0;
            if (attemptsSoFar > 5) {
              continue;
            }
            if (attemptsSoFar === 5) {
              interruptRetries.set(leaseKey, 6);
              yield* sql`
                UPDATE thread_continuity_contracts
                SET status = CASE WHEN status = 'active' THEN 'paused' ELSE status END,
                    revocation_generation = revocation_generation + 1,
                    updated_at = ${nowIso}
                WHERE contract_id = ${lease.contract_id}
              `.pipe(Effect.ignore);
              yield* sql`
                UPDATE thread_continuity_decisions
                SET outcome = 'pilot_budget_exceeded',
                    explanation = 'Escalated to force-stop after repeated interrupt timeouts; manual verification required if still running.',
                    updated_at = ${nowIso}
                WHERE thread_id = ${threadId}
                  AND admitted_run_id = ${runId}
                  AND outcome IN ('pilot_admitted', 'pilot_budget_exceeded')
              `.pipe(Effect.ignore);
              if (typeof threads.forceStopThread === "function") {
                yield* threads.forceStopThread({ threadId, runId }).pipe(Effect.ignore);
              }
              interrupted += 1;
              continue;
            }
            interruptRetries.set(leaseKey, attemptsSoFar + 1);

            if (pauseContractForViolation) {
              yield* sql`
                UPDATE thread_continuity_contracts
                SET status = CASE WHEN status = 'active' THEN 'paused' ELSE status END,
                    revocation_generation = revocation_generation + 1,
                    updated_at = ${nowIso}
                WHERE contract_id = ${lease.contract_id}
              `.pipe(Effect.ignore);
            }

            // Record budget outcome before interrupting so handleStopEvent cannot overwrite it.
            yield* sql`
              UPDATE thread_continuity_decisions
              SET outcome = 'pilot_budget_exceeded',
                  explanation = ${exceededReason},
                  updated_at = ${nowIso}
              WHERE thread_id = ${threadId}
                AND admitted_run_id = ${runId}
                AND outcome = 'pilot_admitted'
            `.pipe(Effect.ignore);

            if (shell !== null) {
              yield* threads
                .interruptThread({
                  projectId: shell.projectId,
                  commandId: CommandId.make(
                    `continuity-timeout:${lease.canonical_root}:${lease.generation}:${NodeCrypto.randomUUID().slice(0, 8)}`,
                  ),
                  threadId,
                  runId,
                  reason: exceededReason,
                })
                .pipe(Effect.ignore);
            }
            // Keep the lease until the run reaches a terminal status so subsequent sweeps retry interrupt if needed.
            interrupted += 1;
          }
          return interrupted;
        }),
      );
    });

  const getMcpStatus: ThreadContinuityService["Service"]["getMcpStatus"] = Effect.fn(
    "ThreadContinuityService.getMcpStatus",
  )(function* (input) {
    const snapshot = yield* buildLiveSnapshot({
      includeClosed: true,
      ...(input?.threadId === undefined ? {} : { onlyThreadId: input.threadId }),
    });
    const counts = {
      canResume: 0,
      needsYou: 0,
      waiting: 0,
      running: 0,
      closed: 0,
    };
    for (const item of snapshot.items) {
      if (item.destination === "can_resume") counts.canResume += 1;
      else if (item.destination === "needs_you") counts.needsYou += 1;
      else if (item.destination === "waiting") counts.waiting += 1;
      else if (item.destination === "running") counts.running += 1;
      else counts.closed += 1;
    }
    return {
      mode: snapshot.config.mode,
      paused: snapshot.config.paused,
      activePilotCount: snapshot.activePilotCount,
      partialCoverage: snapshot.partialCoverage,
      reconciledAt: snapshot.reconciledAt,
      counts,
      items: snapshot.items.map((item) => ({
        threadId: item.threadId,
        destination: item.destination,
        primaryCause: item.primaryCause,
        primaryReason: item.primaryReason,
        ownerKind: item.ownerKind,
        hasActiveContract: item.contract?.status === "active",
        canAutoAdmitInPilot: item.canAutoAdmitInPilot,
        pilotBlockReason: item.pilotBlockReason,
      })),
    } satisfies ControlPlaneContinuityMcpStatusResult;
  });

  return ThreadContinuityService.of({
    getSnapshot,
    evaluateAll,
    upsertContract,
    revokeContract,
    admitOnce,
    listAudit,
    recordFeedback,
    handleStopEvent,
    handleRunTerminal,
    enforceActiveTimeouts,
    getMcpStatus,
  });
});

export const layer = Layer.effect(ThreadContinuityService, make);
