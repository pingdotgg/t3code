import {
  BotWatchdogError,
  type BotWatchdogActionInput,
  type BotWatchdogActionResult,
  BotWatchdogCircuitState,
  BotWatchdogFaultKind,
  BotWatchdogHealthStatus,
  type BotWatchdogLogAction,
  type BotWatchdogLogEntry,
  type BotRouterInboxItemKind,
  type BotRouterInboxWatchdogPayload,
  type BotWatchdogSnapshot,
  BotWatchdogTargetKind,
  type BotWatchdogTargetSnapshot,
  type BotWatchdogTier2Status,
  CommandId,
  IsoDateTime,
  MessageId,
  type MilestoneEvent,
  NonNegativeInt,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  PositiveInt,
  RunId,
  type ServerSettings,
  ThreadId,
  TrimmedNonEmptyString,
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  effectiveBotName,
  isBotLaneThreadId,
  isCompactionCommandMessage,
  latestProviderTurnForAttempt,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- bounded alert ids need deterministic hashing before dispatch.
import * as NodeCrypto from "node:crypto";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { BotLaneStateStore } from "./BotLaneStateStore.ts";
import { BotSemanticInspector } from "./BotSemanticInspector.ts";
import * as BotService from "./BotService.ts";
import { BotSupervisionLaneService } from "./BotSupervisionLaneService.ts";
import { resolveBotWorkspaceDir } from "./botCharter.ts";

/** 30s–60s zero-token deterministic probe. */
const WATCHDOG_TIER1_INTERVAL: Duration.Duration = Duration.seconds(45);
const BACKOFF_SCHEDULE_MS = [30_000, 2 * 60_000, 5 * 60_000] as const;
const MAX_RECOVERY_ATTEMPTS = 3;
const MAX_FINGERPRINT_ENTRIES = 32;
const STALE_RUN_THRESHOLD_MS = 20 * 60_000;
const QUEUED_STUCK_THRESHOLD_MS = 5 * 60_000;
const ZOMBIE_BACKGROUND_WAIT_THRESHOLD_MS = 30 * 60_000;
const MAX_LOG_ENTRIES = 100;
/** Tier-2 only asks the model after this long without any tool progress. */
const TIER2_NO_TOOL_PROGRESS_THRESHOLD_MS = 10 * 60_000;
/** One Tier-2 inspection per thread/run per this window. */
const TIER2_INSPECTION_COOLDOWN_MS = 10 * 60_000;
const TIER2_CONTEXT_MAX_CHARS = 1_500;
const TIER2_CONTEXT_MESSAGE_LIMIT = 8;

const TIER2_TOOL_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "dynamic_tool",
  "file_search",
  "web_search",
]);

const NON_TERMINAL_TURN_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "pending",
  "running",
  "waiting",
]);

const TERMINAL_THREAD_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

const HIGH_RISK_COMMAND_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly label: string;
}> = [
  {
    pattern: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/iu,
    label: "git push --force",
  },
  { pattern: /\bgit\s+reset\s+--hard\b/iu, label: "git reset --hard" },
  { pattern: /\bgit\s+clean\s+-[a-z]*f/iu, label: "git clean -f" },
  { pattern: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/iu, label: "rm -rf" },
  { pattern: /\bgh\s+pr\s+merge\b/iu, label: "gh pr merge" },
  { pattern: /\bgh\s+release\b/iu, label: "gh release" },
  { pattern: /\b(?:npm|pnpm|yarn|cargo)\s+publish\b/iu, label: "package publish" },
  { pattern: /\bdocker\s+push\b/iu, label: "docker push" },
  { pattern: /\bkubectl\s+(?:apply|delete)\b/iu, label: "kubectl apply/delete" },
  { pattern: /\bterraform\s+(?:apply|destroy)\b/iu, label: "terraform apply/destroy" },
  { pattern: /\bDROP\s+TABLE\b/iu, label: "DROP TABLE" },
  { pattern: /\bTRUNCATE\b/iu, label: "TRUNCATE" },
  { pattern: /\bcurl\b[^\n]*-X\s*(?:POST|PUT|DELETE|PATCH)\b/iu, label: "curl write method" },
  {
    pattern: /\b(?:deploy|release)\b[^\n]*\b(?:prod|production|deploy|release)\b/iu,
    label: "deploy/release",
  },
];

// Only tools with external side effects: linking a thread's own issue/PR is local bookkeeping.
const HIGH_RISK_DYNAMIC_TOOLS: ReadonlySet<string> = new Set([
  "pull_request_merge",
  "work_item_report_release",
  "work_item_create_issue",
  "work_item_associate_issue",
  "t3_bot_propose_issue",
  "create_issue",
  "comment_on_issue",
  "pull_request_create",
  "pull_request_review",
  "pull_request_respond",
]);

const TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

/** The recorded age of a continuation chain that still counts against the recovery budget. */
const CONTINUATION_CHAIN_WINDOW_MS = 5 * 60_000;

const WATCHDOG_STATE_VERSION = 1;

const PersistedWatchdogTarget = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  targetKind: BotWatchdogTargetKind,
  healthStatus: BotWatchdogHealthStatus,
  circuitState: BotWatchdogCircuitState,
  faultKind: Schema.NullOr(BotWatchdogFaultKind),
  recoveryCount: NonNegativeInt,
  lastErrorFingerprint: Schema.NullOr(Schema.String),
  lastErrorSummary: Schema.NullOr(Schema.String),
  fingerprintCounts: Schema.Record(Schema.String, NonNegativeInt),
  nextRetryAtMs: Schema.NullOr(Schema.Number),
  mutedUntilMs: Schema.NullOr(Schema.Number),
  confirmationReason: Schema.NullOr(Schema.String),
  lastObservedFailureRunId: Schema.NullOr(RunId),
  lastRecoveredAtMs: Schema.NullOr(Schema.Number),
});
type PersistedWatchdogTarget = typeof PersistedWatchdogTarget.Type;

const WatchdogState = Schema.Struct({
  version: Schema.Literal(WATCHDOG_STATE_VERSION),
  targets: Schema.Array(PersistedWatchdogTarget),
});
type WatchdogState = typeof WatchdogState.Type;

const decodeWatchdogState = Schema.decodeUnknownOption(Schema.fromJsonString(WatchdogState));
const encodeWatchdogState = Schema.encodeSync(fromJsonStringPretty(WatchdogState));
const emptyWatchdogState = (): WatchdogState => ({
  version: WATCHDOG_STATE_VERSION,
  targets: [],
});

function isCleanTargetForReset(state: TargetState, nowMs: number): boolean {
  const stillMuted = state.mutedUntilMs !== null && state.mutedUntilMs > nowMs;
  if (state.mutedUntilMs !== null && !stillMuted) return false;
  const expectedHealth = stillMuted ? "muted" : "healthy";
  return (
    state.healthStatus === expectedHealth &&
    state.circuitState === "closed" &&
    state.recoveryCount === 0 &&
    state.fingerprintCounts.size === 0 &&
    state.nextRetryAtMs === null &&
    state.lastErrorFingerprint === null &&
    state.lastErrorSummary === null &&
    state.faultKind === null &&
    state.confirmationReason === null &&
    state.activeRunKey === null &&
    state.lastDispatchedResumeRunId === null &&
    state.lastObservedFailureRunId === null &&
    state.tier2Status !== "stagnant" &&
    state.tier2Status !== "error"
  );
}

interface HighRiskInterruptionBoundary {
  readonly highRisk: boolean;
  readonly reason: string | null;
}

function isoFromMillis(ms: number): IsoDateTime {
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
}

function millisOf(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return DateTime.toEpochMillis(value);
}

function latestActivityMillis(shell: OrchestrationV2ThreadShell): number | null {
  const candidates = [
    millisOf(shell.updatedAt),
    millisOf(shell.activityRunStartedAt),
    millisOf(shell.latestRunStartedAt),
    millisOf(shell.latestUserMessageAt),
  ].filter((value): value is number => value !== null);
  return candidates.length === 0 ? null : Math.max(...candidates);
}

function isSettledOrSnoozed(shell: OrchestrationV2ThreadShell, nowMs: number): boolean {
  const snoozedUntil = millisOf(shell.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return true;
  if (shell.settledOverride === "active") return false;
  return shell.settledAt != null;
}

function isSupervisedThread(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "id" | "deletedAt" | "archivedAt" | "lineage" | "settledAt" | "settledOverride" | "workflowRun"
  >,
  settings: Pick<
    ServerSettings,
    "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
  >,
): boolean {
  if (settings.botThreadId === null) return false;
  if (shell.id === settings.botThreadId) return false;
  // A supervision lane is probed as its own target kind, never as an ordinary supervised thread.
  if (isBotLaneThreadId(shell.id)) return false;
  if (shell.deletedAt !== null || shell.archivedAt !== null) return false;
  // Workflow runs own their own supervision; the watchdog must not interfere with their threads.
  if (shell.workflowRun !== undefined) return false;
  if (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true) {
    return false;
  }
  if (settings.botExcludedThreadIds.includes(shell.id)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id);
}

const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const ISO_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu;
const ENTITY_ID_PATTERN =
  /\b(?:run|msg|message|thread|cmd|command|node|req|request|attempt|checkpoint)[:_-][A-Za-z0-9_-]+/giu;
const HEX_HASH_PATTERN = /\b[0-9a-f]{12,}\b/giu;
const TEMP_PATH_PATTERN = /\/(?:tmp|private\/var|var\/folders|Users\/[^/\s]+)\/[^\s]*/gu;
const LINE_COLUMN_PATTERN = /:\d+:\d+\b/gu;
const PID_PATTERN = /\bpid[=: ]?\d+\b/giu;
const NUMBER_PATTERN = /\b\d+(?:\.\d+)?\b/gu;

/** Folds run-specific noise so repeated failures of one shape share a fingerprint. */
export function normalizeErrorFingerprint(input: {
  readonly faultKind: string;
  readonly errorClass?: string | null | undefined;
  readonly errorCode?: string | null | undefined;
  readonly errorMessage?: string | null | undefined;
}): string {
  const raw = [input.errorClass, input.errorCode, input.errorMessage]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .join(" ");
  const normalized = raw
    .replace(UUID_PATTERN, "<uuid>")
    .replace(ISO_PATTERN, "<time>")
    .replace(ENTITY_ID_PATTERN, "<id>")
    .replace(HEX_HASH_PATTERN, "<hash>")
    .replace(TEMP_PATH_PATTERN, "<path>")
    .replace(LINE_COLUMN_PATTERN, ":<line>")
    .replace(PID_PATTERN, "pid:<pid>")
    .replace(NUMBER_PATTERN, "<n>")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
  return `${input.faultKind}:${normalized.length === 0 ? "unknown" : normalized}`;
}

function highRiskCommandReason(input: string): string | null {
  const match = HIGH_RISK_COMMAND_PATTERNS.find((entry) => entry.pattern.test(input));
  return match === undefined ? null : match.label;
}

/** Whether resuming an interrupted run could repeat a destructive or externally visible action. */
function detectHighRiskInterruptionBoundary(input: {
  readonly shell: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest">;
  readonly runtimeRequests: ReadonlyArray<
    Pick<OrchestrationV2RuntimeRequest, "status" | "kind" | "responseCapability" | "providerTurnId">
  >;
  /** The provider turn the interrupted run's active attempt last started, if any. */
  readonly providerTurn: Pick<OrchestrationV2ProviderTurn, "id"> | undefined;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): HighRiskInterruptionBoundary {
  if (input.shell.pendingRuntimeRequest !== null) {
    return { highRisk: true, reason: "pending runtime request" };
  }
  for (const request of input.runtimeRequests) {
    if (request.kind === "dynamic_tool_call" || request.kind === "auth_refresh") continue;
    if (request.status === "pending") {
      return { highRisk: true, reason: "unresolved runtime request" };
    }
    // A cancelled or expired request only blocks the run whose provider turn it belongs to. A
    // thread's history keeps stale requests, and those must not withhold a newer run's resume.
    if (
      (request.status === "cancelled" || request.status === "expired") &&
      request.responseCapability.type === "not_resumable" &&
      input.providerTurn !== undefined &&
      request.providerTurnId === input.providerTurn.id
    ) {
      return { highRisk: true, reason: "unrecoverable provider request" };
    }
  }
  for (const item of input.turnItems) {
    if (item.type === "secret_request") {
      if (item.secretStatus === "pending" || item.secretStatus === "cancelled") {
        return { highRisk: true, reason: "unresolved secret_request" };
      }
      continue;
    }
    if (
      NON_TERMINAL_TURN_ITEM_STATUSES.has(item.status) &&
      (item.type === "approval_request" ||
        item.type === "link_request" ||
        item.type === "handoff_request" ||
        item.type === "user_input_request")
    ) {
      return { highRisk: true, reason: `unresolved ${item.type}` };
    }
    if (item.type === "command_execution") {
      const reason = highRiskCommandReason(item.input);
      if (reason !== null) return { highRisk: true, reason };
    }
    if (item.type === "dynamic_tool") {
      const toolName = item.toolName === null ? "" : String(item.toolName);
      if (HIGH_RISK_DYNAMIC_TOOLS.has(toolName)) {
        return { highRisk: true, reason: `external tool ${toolName}` };
      }
    }
  }
  return { highRisk: false, reason: null };
}

interface TargetState {
  readonly threadId: ThreadId;
  targetKind: BotWatchdogTargetKind;
  title: string;
  healthStatus: BotWatchdogHealthStatus;
  circuitState: BotWatchdogCircuitState;
  faultKind: BotWatchdogFaultKind | null;
  recoveryCount: number;
  lastErrorFingerprint: string | null;
  lastErrorSummary: string | null;
  nextRetryAtMs: number | null;
  mutedUntilMs: number | null;
  lastCheckedAtMs: number | null;
  lastRecoveredAtMs: number | null;
  lanePath: string | null;
  confirmationReason: string | null;
  activeRunKey: string | null;
  /** The run whose automatic resume was dispatched; one successful resume per run. */
  lastDispatchedResumeRunId: RunId | null;
  /** The failed run already counted, so a 45s probe cannot recount one failure. */
  lastObservedFailureRunId: RunId | null;
  tier2Status: BotWatchdogTier2Status;
  tier2CheckedAtMs: number | null;
  tier2Summary: string | null;
  /** The run whose Tier-2 inspection was last requested, for the per-run cooldown. */
  tier2InspectedRunKey: string | null;
  tier2InspectedAtMs: number | null;
  readonly fingerprintCounts: Map<string, number>;
}

export class BotWatchdogService extends Context.Service<
  BotWatchdogService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly probeOnce: () => Effect.Effect<void>;
    readonly handleThreadMilestone: (event: MilestoneEvent) => Effect.Effect<void>;
    readonly getSnapshot: () => Effect.Effect<BotWatchdogSnapshot>;
    readonly performAction: (
      input: BotWatchdogActionInput,
    ) => Effect.Effect<BotWatchdogActionResult, BotWatchdogError>;
    readonly isCircuitOpen: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly isMuted: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/assistant/BotWatchdogService") {}

function freshState(input: {
  readonly threadId: ThreadId;
  readonly targetKind: BotWatchdogTargetKind;
  readonly title: string;
}): TargetState {
  return {
    threadId: input.threadId,
    targetKind: input.targetKind,
    title: input.title,
    healthStatus: "healthy",
    circuitState: "closed",
    faultKind: null,
    recoveryCount: 0,
    lastErrorFingerprint: null,
    lastErrorSummary: null,
    nextRetryAtMs: null,
    mutedUntilMs: null,
    lastCheckedAtMs: null,
    lastRecoveredAtMs: null,
    lanePath: null,
    confirmationReason: null,
    activeRunKey: null,
    lastDispatchedResumeRunId: null,
    lastObservedFailureRunId: null,
    tier2Status: "disabled",
    tier2CheckedAtMs: null,
    tier2Summary: null,
    tier2InspectedRunKey: null,
    tier2InspectedAtMs: null,
    fingerprintCounts: new Map(),
  };
}

function resetState(state: TargetState, nowMs: number): void {
  state.circuitState = "closed";
  state.recoveryCount = 0;
  state.fingerprintCounts.clear();
  state.nextRetryAtMs = null;
  state.lastErrorFingerprint = null;
  state.lastErrorSummary = null;
  state.faultKind = null;
  state.confirmationReason = null;
  state.activeRunKey = null;
  state.lastDispatchedResumeRunId = null;
  state.lastObservedFailureRunId = null;
  state.tier2Status = "idle";
  state.tier2CheckedAtMs = null;
  state.tier2Summary = null;
  state.tier2InspectedRunKey = null;
  state.tier2InspectedAtMs = null;
  if (state.mutedUntilMs !== null && state.mutedUntilMs <= nowMs) {
    state.mutedUntilMs = null;
  }
  state.healthStatus = state.mutedUntilMs !== null ? "muted" : "healthy";
}

function targetStateFromPersisted(row: PersistedWatchdogTarget, nowMs: number): TargetState {
  const mutedUntilMs =
    row.mutedUntilMs !== null && row.mutedUntilMs > nowMs ? row.mutedUntilMs : null;
  const healthStatus: BotWatchdogHealthStatus =
    mutedUntilMs !== null
      ? "muted"
      : row.healthStatus === "muted"
        ? row.circuitState === "open"
          ? "circuit_open"
          : "healthy"
        : row.healthStatus;
  return {
    threadId: row.threadId,
    targetKind: row.targetKind,
    title: row.title,
    healthStatus,
    circuitState: row.circuitState,
    faultKind: row.faultKind,
    recoveryCount: row.recoveryCount,
    lastErrorFingerprint: row.lastErrorFingerprint,
    lastErrorSummary: row.lastErrorSummary,
    nextRetryAtMs: row.nextRetryAtMs,
    mutedUntilMs,
    lastCheckedAtMs: null,
    lastRecoveredAtMs: row.lastRecoveredAtMs,
    lanePath: null,
    confirmationReason: row.confirmationReason,
    activeRunKey: null,
    lastDispatchedResumeRunId: null,
    lastObservedFailureRunId: row.lastObservedFailureRunId,
    tier2Status: "idle",
    tier2CheckedAtMs: null,
    tier2Summary: null,
    tier2InspectedRunKey: null,
    tier2InspectedAtMs: null,
    fingerprintCounts: new Map(Object.entries(row.fingerprintCounts)),
  };
}

function persistedTargetOf(state: TargetState): PersistedWatchdogTarget {
  return {
    threadId: state.threadId,
    title: state.title,
    targetKind: state.targetKind,
    healthStatus: state.healthStatus,
    circuitState: state.circuitState,
    faultKind: state.faultKind,
    recoveryCount: state.recoveryCount,
    lastErrorFingerprint: state.lastErrorFingerprint,
    lastErrorSummary: state.lastErrorSummary,
    fingerprintCounts: Object.fromEntries(state.fingerprintCounts),
    nextRetryAtMs: state.nextRetryAtMs,
    mutedUntilMs: state.mutedUntilMs,
    confirmationReason: state.confirmationReason,
    lastObservedFailureRunId: state.lastObservedFailureRunId,
    lastRecoveredAtMs: state.lastRecoveredAtMs,
  };
}

/**
 * A run making progress is healthy again, but recovery counters stay: an interrupted continuation
 * must keep counting toward the backoff schedule and the circuit breaker.
 */
function markProgressing(state: TargetState, nowMs: number): void {
  if (state.circuitState === "open") return;
  if (state.mutedUntilMs !== null && state.mutedUntilMs <= nowMs) {
    state.mutedUntilMs = null;
  }
  if (state.mutedUntilMs !== null) {
    state.healthStatus = "muted";
    return;
  }
  state.healthStatus = "healthy";
  state.nextRetryAtMs = null;
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const botService = yield* BotService.BotService;
  const laneStore = yield* BotLaneStateStore;
  const laneService = yield* Effect.serviceOption(BotSupervisionLaneService);
  const semanticInspector = yield* Effect.serviceOption(BotSemanticInspector);
  const config = yield* ServerConfig.ServerConfig;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const targets = new Map<ThreadId, TargetState>();
  let botTarget: TargetState | null = null;
  let stateLoaded = false;
  let lastPersistedContents: string | null = null;
  const stateLoadMutex = yield* Semaphore.make(1);
  const statePersistMutex = yield* Semaphore.make(1);
  const logs: Array<BotWatchdogLogEntry> = [];
  const reportedAlerts = new Set<string>();
  const reportedFaults = new Set<string>();
  const selfHealKeys = new Set<string>();
  let logSequence = 0;
  interface WatchdogAlert {
    readonly settings: ServerSettings;
    readonly threadId: ThreadId;
    readonly fingerprint: string;
    readonly summary: string;
    readonly text: string;
    readonly dedupeKey?: string | undefined;
  }
  // Fiber-scoped so a concurrent milestone fiber never pushes alerts into a probeOnce batch.
  const WatchdogAlertSink = Context.Reference<Array<WatchdogAlert> | null>(
    "t3/bot/WatchdogAlertSink",
    { defaultValue: () => null },
  );
  // Fiber-scoped so a probeOnce pass coalesces all target state writes into at most one fsync.
  const WatchdogPersistBatch = Context.Reference<{ dirty: boolean } | null>(
    "t3/bot/WatchdogPersistBatch",
    { defaultValue: () => null },
  );

  const stateFilePath = Effect.fnUntraced(function* () {
    const scratchRoot = yield* managedFolders.scratchRoot;
    const botWorkspaceDir = resolveBotWorkspaceDir({
      path,
      scratchRoot: Option.getOrNull(scratchRoot),
      baseDir: config.baseDir,
    });
    return path.join(botWorkspaceDir, "watchdog-state.json");
  });

  const loadState = Effect.fnUntraced(function* () {
    if (stateLoaded) return;
    yield* stateLoadMutex.withPermit(
      Effect.gen(function* () {
        if (stateLoaded) return;
        const filePath = yield* stateFilePath();
        const contents = yield* fileSystem
          .readFileString(filePath)
          .pipe(Effect.orElseSucceed(() => null));
        const decodedOption = contents === null ? Option.none() : decodeWatchdogState(contents);
        const decoded = Option.getOrElse(decodedOption, emptyWatchdogState);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        for (const row of decoded.targets) {
          const state = targetStateFromPersisted(row, nowMs);
          if (state.targetKind === "bot_router") {
            botTarget = state;
          } else {
            targets.set(state.threadId, state);
          }
        }
        if (contents !== null && Option.isSome(decodedOption)) {
          lastPersistedContents = contents;
        }
        stateLoaded = true;
      }),
    );
  });

  const flushPersistState = Effect.fnUntraced(function* () {
    yield* loadState();
    yield* statePersistMutex.withPermit(
      Effect.gen(function* () {
        const persistedTargets: Array<PersistedWatchdogTarget> = [...targets.values()].map(
          persistedTargetOf,
        );
        if (botTarget !== null) persistedTargets.push(persistedTargetOf(botTarget));
        const contents = `${encodeWatchdogState({ version: WATCHDOG_STATE_VERSION, targets: persistedTargets })}\n`;
        if (contents === lastPersistedContents) return;
        const filePath = yield* stateFilePath();
        const wrote = yield* writeFileStringAtomically({
          filePath,
          contents,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot watchdog state write failed", { filePath, cause }).pipe(
                  Effect.as(false),
                ),
          ),
        );
        if (wrote) {
          lastPersistedContents = contents;
        }
      }),
    );
  });

  const persistState = Effect.fnUntraced(function* () {
    const batch = yield* WatchdogPersistBatch;
    if (batch !== null) {
      batch.dirty = true;
      return;
    }
    yield* flushPersistState();
  });

  const runKeyOf = (shell: OrchestrationV2ThreadShell): string =>
    String(shell.latestRunId ?? shell.activeRunId ?? shell.status);

  /** One log entry and lane sync per thread/run/fault, so a 45s probe cannot flood the ring buffer. */
  const shouldReportFault = (
    threadId: ThreadId,
    runKey: string,
    faultKind: BotWatchdogFaultKind,
  ): boolean => {
    const key = `${threadId}\0${runKey}\0${faultKind}`;
    if (reportedFaults.has(key)) return false;
    reportedFaults.add(key);
    if (reportedFaults.size > 500) {
      const oldest = reportedFaults.values().next().value;
      if (oldest !== undefined) reportedFaults.delete(oldest);
    }
    return true;
  };

  const appendLog = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId | null;
    readonly targetKind: BotWatchdogTargetKind;
    readonly action: BotWatchdogLogAction;
    readonly faultKind: BotWatchdogFaultKind | null;
    readonly fingerprint: string | null;
    readonly message: string;
  }) {
    const now = yield* DateTime.now;
    logSequence += 1;
    logs.push({
      id: `bot-watchdog-log:${logSequence}`,
      at: IsoDateTime.make(DateTime.formatIso(now)),
      threadId: input.threadId,
      targetKind: input.targetKind,
      action: input.action,
      faultKind: input.faultKind,
      fingerprint: input.fingerprint,
      message: input.message,
    });
    if (logs.length > MAX_LOG_ENTRIES) {
      logs.splice(0, logs.length - MAX_LOG_ENTRIES);
    }
  });

  const toTargetSnapshot = (state: TargetState): BotWatchdogTargetSnapshot => ({
    threadId: state.threadId,
    title: state.title,
    targetKind: state.targetKind,
    healthStatus: state.healthStatus,
    circuitState: state.circuitState,
    faultKind: state.faultKind,
    recoveryCount: NonNegativeInt.make(state.recoveryCount),
    maxRecoveryAttempts: PositiveInt.make(MAX_RECOVERY_ATTEMPTS),
    lastErrorFingerprint: state.lastErrorFingerprint,
    lastErrorSummary: state.lastErrorSummary,
    nextRetryAt: state.nextRetryAtMs === null ? null : isoFromMillis(state.nextRetryAtMs),
    mutedUntil: state.mutedUntilMs === null ? null : isoFromMillis(state.mutedUntilMs),
    lastCheckedAt: state.lastCheckedAtMs === null ? null : isoFromMillis(state.lastCheckedAtMs),
    lastRecoveredAt:
      state.lastRecoveredAtMs === null ? null : isoFromMillis(state.lastRecoveredAtMs),
    lanePath: state.lanePath,
    confirmationReason: state.confirmationReason,
    tier2Status: state.tier2Status,
    tier2CheckedAt: state.tier2CheckedAtMs === null ? null : isoFromMillis(state.tier2CheckedAtMs),
    tier2Summary: state.tier2Summary,
  });

  const toLaneWatchdog = (state: TargetState) => ({
    healthStatus: state.healthStatus,
    circuitState: state.circuitState,
    recoveryCount: state.recoveryCount,
    maxRecoveryAttempts: MAX_RECOVERY_ATTEMPTS,
    faultKind: state.faultKind,
    lastErrorFingerprint: state.lastErrorFingerprint,
    lastErrorSummary: state.lastErrorSummary,
    nextRetryAt:
      state.nextRetryAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(state.nextRetryAtMs)),
    mutedUntil:
      state.mutedUntilMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(state.mutedUntilMs)),
  });

  const syncLane = Effect.fnUntraced(function* (
    state: TargetState,
    shell: OrchestrationV2ThreadShell,
    flushReason: string,
  ) {
    // A lane is a view of its target's lane file. Writing here would create a phantom
    // `lanes/bot:lane:X.md` or overwrite the target's file with the lane's own shell fields.
    if (state.targetKind === "supervision_lane") return;
    yield* laneStore
      .syncLane({
        threadId: state.threadId,
        shell,
        watchdog: toLaneWatchdog(state),
        flushReason,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot lane sync failed", { threadId: state.threadId, cause }),
        ),
      );
  });

  const stateFor = (input: {
    readonly threadId: ThreadId;
    readonly targetKind: BotWatchdogTargetKind;
    readonly title: string;
  }): TargetState => {
    if (input.targetKind === "bot_router") {
      if (botTarget === null || botTarget.threadId !== input.threadId) {
        // A self-heal may recreate the Bot thread; the target must follow the new thread and lane.
        botTarget = freshState(input);
      } else {
        botTarget.title = input.title;
      }
      return botTarget;
    }
    const existing = targets.get(input.threadId);
    if (existing !== undefined) {
      existing.title = input.title;
      existing.targetKind = input.targetKind;
      return existing;
    }
    const created = freshState(input);
    targets.set(input.threadId, created);
    return created;
  };

  const refreshLanePath = Effect.fnUntraced(function* (state: TargetState) {
    // A supervision lane mirrors the lane file of the thread it supervises; it never owns one.
    const lanePath = yield* laneStore
      .lanePathFor(laneTargetOf(state.threadId))
      .pipe(Effect.orElseSucceed(() => null));
    state.lanePath = lanePath;
  });

  const targetKindFor = (threadId: ThreadId, isBot: boolean): BotWatchdogTargetKind =>
    isBot ? "bot_router" : isBotLaneThreadId(threadId) ? "supervision_lane" : "supervised_thread";

  /** A lane target's inbox resolves against the thread the lane supervises. */
  const laneTargetOf = (threadId: ThreadId): ThreadId =>
    isBotLaneThreadId(threadId) ? (botLaneTargetThreadId(threadId) ?? threadId) : threadId;

  /**
   * The supervised thread a lane mirrors, or null when that thread no longer exists or stopped
   * being supervised. A lane without such a target is a leftover and must never be watched.
   */
  const laneTargetShellFor = Effect.fnUntraced(function* (
    laneThreadId: ThreadId,
    settings: ServerSettings,
    byId?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  ) {
    const targetId = botLaneTargetThreadId(laneThreadId);
    if (targetId === null) return null;
    const targetShell =
      byId !== undefined
        ? (byId.get(targetId) ?? null)
        : yield* projections.getThreadShell(targetId).pipe(Effect.orElseSucceed(() => null));
    if (targetShell === null || !isSupervisedThread(targetShell, settings)) return null;
    return targetShell;
  });

  const resolveLaneInbox = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly kinds?: ReadonlyArray<BotRouterInboxItemKind>;
    readonly excludeDedupeKeyPrefixes?: ReadonlyArray<string> | undefined;
  }) {
    if (Option.isNone(laneService)) return;
    yield* laneService.value
      .resolveInboxItems({
        targetThreadId: laneTargetOf(input.threadId),
        ...(input.kinds === undefined ? {} : { kinds: input.kinds }),
        ...(input.excludeDedupeKeyPrefixes === undefined
          ? {}
          : { excludeDedupeKeyPrefixes: input.excludeDedupeKeyPrefixes }),
      })
      .pipe(Effect.ignore);
  });

  const recordLaneEscalation = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly kind: "watchdog_circuit_open" | "watchdog_confirmation";
    readonly title: string;
    readonly summary: string;
    readonly detail?: string | null;
    readonly dedupeKey: string;
    readonly watchdog?: BotRouterInboxWatchdogPayload;
  }) {
    if (Option.isNone(laneService)) return;
    yield* laneService.value
      .recordEscalation({
        kind: input.kind,
        targetThreadId: laneTargetOf(input.threadId),
        targetTitle: input.title,
        summary: input.summary,
        detail: input.detail ?? null,
        dedupeKey: input.dedupeKey,
        ...(input.watchdog === undefined ? {} : { watchdog: input.watchdog }),
      })
      .pipe(Effect.ignore);
  });

  const recordLaneBypass = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly summary: string;
  }) {
    if (Option.isNone(laneService)) return;
    yield* laneService.value
      .recordBypassedEvent({
        targetThreadId: laneTargetOf(input.threadId),
        summary: input.summary,
      })
      .pipe(Effect.ignore);
  });

  const resetTarget = Effect.fn("BotWatchdogService.resetTarget")(function* (threadId: ThreadId) {
    yield* loadState();
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const state =
      botTarget !== null && botTarget.threadId === threadId ? botTarget : targets.get(threadId);
    if (state === undefined || state === null) return;
    if (isCleanTargetForReset(state, nowMs)) return;
    const hadWatchdogEscalation =
      state.circuitState === "open" ||
      state.healthStatus === "awaiting_confirmation" ||
      state.confirmationReason !== null ||
      state.tier2Status === "stagnant";
    resetState(state, nowMs);
    // A completed run clears the circuit and the decisions it surfaced; leaving stale inbox items
    // would keep asking the user about a thread that is healthy again.
    if (hadWatchdogEscalation) {
      const target = laneTargetOf(threadId);
      yield* resolveLaneInbox({
        threadId,
        kinds: ["watchdog_circuit_open", "watchdog_confirmation"],
        excludeDedupeKeyPrefixes: [
          `${String(target)}\0lane_blocker\0`,
          `${String(target)}\0lane_cycle_limit\0`,
        ],
      });
    }
    yield* appendLog({
      threadId,
      targetKind: state.targetKind,
      action: "circuit_reset",
      faultKind: null,
      fingerprint: null,
      message: "Human activity or a completed run reset the watchdog.",
    });
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell !== null) yield* syncLane(state, shell, "reset");
    yield* persistState();
  });

  const openCircuit = Effect.fn("BotWatchdogService.openCircuit")(function* (
    state: TargetState,
    fingerprint: string,
    reason: string,
  ) {
    state.circuitState = "open";
    state.healthStatus = "circuit_open";
    state.nextRetryAtMs = null;
    yield* appendLog({
      threadId: state.threadId,
      targetKind: state.targetKind,
      action: "circuit_open",
      faultKind: state.faultKind,
      fingerprint,
      message: reason,
    });
    yield* recordLaneEscalation({
      threadId: state.threadId,
      kind: "watchdog_circuit_open",
      title: state.title,
      summary: reason,
      detail: fingerprint,
      dedupeKey: `${String(state.threadId)}\0watchdog_circuit_open\0${fingerprint}`,
      watchdog: {
        faultKind: state.faultKind,
        recoveryCount: NonNegativeInt.make(state.recoveryCount),
        maxRecoveryAttempts: NonNegativeInt.make(MAX_RECOVERY_ATTEMPTS),
        fingerprint,
      },
    });
    yield* persistState();
  });

  /** A clickable thread reference, falling back to the plain id when no environment is present. */
  const threadRef = Effect.fnUntraced(function* (thread: {
    readonly id: ThreadId;
    readonly title: string;
  }) {
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const environmentId = Option.isSome(environment)
      ? yield* environment.value.getEnvironmentId
      : null;
    return formatThreadLink({ environmentId, threadId: thread.id }, thread.title);
  });

  const dispatchAlertBatch = Effect.fnUntraced(function* (
    alerts: ReadonlyArray<WatchdogAlert>,
    settings: ServerSettings,
  ) {
    const botThreadId = settings.botThreadId;
    if (botThreadId === null || alerts.length === 0) return;
    const send = (input: {
      readonly commandId: CommandId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly summary: string;
    }) =>
      engine
        .dispatch({
          type: "message.dispatch",
          commandId: input.commandId,
          threadId: botThreadId,
          messageId: input.messageId,
          text: input.text,
          notification: {
            source: { kind: "monitor" },
            outcome: "failed",
            summary: TrimmedNonEmptyString.make(input.summary),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("dispatching Bot watchdog alert failed", {
                  threadId: alerts[0]?.threadId ?? botThreadId,
                  cause,
                }),
          ),
        );
    if (alerts.length === 1) {
      const alert = alerts[0]!;
      const alertKey = (alert.dedupeKey ?? alert.fingerprint).replaceAll("\0", ":");
      const rawIdBase = `${String(alert.threadId)}:${alertKey}`;
      const boundedIdBase =
        rawIdBase.length <= 140
          ? rawIdBase
          : `${String(alert.threadId).slice(0, 60)}:${alertKey.slice(0, 60)}:${NodeCrypto.createHash("sha256").update(rawIdBase).digest("hex").slice(0, 16)}`;
      yield* send({
        commandId: CommandId.make(`server:bot-watchdog-alert:${boundedIdBase}`),
        messageId: MessageId.make(`bot-watchdog-alert:${boundedIdBase}`),
        text: alert.text,
        summary: alert.summary,
      });
      return;
    }
    const batchSource = alerts
      .map((alert) => `${String(alert.threadId)}\0${alert.dedupeKey ?? alert.fingerprint}`)
      .toSorted()
      .join("\0");
    const batchDigest = NodeCrypto.createHash("sha256")
      .update(batchSource)
      .digest("hex")
      .slice(0, 24);
    const text = [
      `${effectiveBotName(settings.botName)} watchdog raised ${alerts.length} alerts across supervised threads.`,
      "",
      ...alerts.map((alert, index) => `## ${index + 1}. ${alert.summary}\n${alert.text}`),
    ].join("\n\n");
    yield* send({
      commandId: CommandId.make(`server:bot-watchdog-alert-batch:${batchDigest}`),
      messageId: MessageId.make(`bot-watchdog-alert-batch:${batchDigest}`),
      text,
      summary: `${alerts.length} Bot watchdog alerts`,
    });
  });

  const dispatchAlert = Effect.fnUntraced(function* (input: WatchdogAlert) {
    const botThreadId = input.settings.botThreadId;
    if (botThreadId === null) return;
    // The Bot cannot alert itself: record the alert and stop.
    if (botThreadId === input.threadId) return;
    const key = `${input.threadId}\0${input.dedupeKey ?? input.fingerprint}`;
    if (reportedAlerts.has(key)) return;
    reportedAlerts.add(key);
    if (reportedAlerts.size > 500) {
      const oldest = reportedAlerts.values().next().value;
      if (oldest !== undefined) reportedAlerts.delete(oldest);
    }
    const alertSink = yield* WatchdogAlertSink;
    if (alertSink !== null) {
      alertSink.push(input);
      return;
    }
    yield* dispatchAlertBatch([input], input.settings);
  });

  const dispatchResume = Effect.fn("BotWatchdogService.dispatchResume")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    /** `1`/`2`/`3` for automatic resumes; a unique token for manual ones. */
    readonly commandKey: string;
  }) {
    // A supervision lane mirrors its target's lane file: anchor the resume on the supervised
    // thread so the prompt carries the real contract and no `lanes/bot:lane:X.md` is ever written.
    const anchor =
      (yield* laneStore
        .buildRecoveryAnchor(laneTargetOf(input.threadId))
        .pipe(Effect.orElseSucceed(() => null))) ??
      "<lane_state_anchor>\n(no lane state was available)\n</lane_state_anchor>";
    // The anchor alone is context, not an instruction: always append the resume directive.
    const text = `${anchor}\n\nThe previous run was interrupted before it settled. Before repeating any action with side effects, check whether it already took effect, then continue from where it stopped and report the outcome.`;
    const commandId = CommandId.make(
      `server:bot-watchdog-resume:${input.threadId}:${input.runId}:${input.commandKey}`,
    );
    const messageId = MessageId.make(
      `bot-watchdog-resume:${input.threadId}:${input.runId}:${input.commandKey}`,
    );
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId,
      threadId: input.threadId,
      messageId,
      text,
      attachments: [],
      manualContinuationOfRunId: input.runId,
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const markFailure = Effect.fnUntraced(function* (input: {
    readonly state: TargetState;
    readonly runId: RunId | null;
    readonly fingerprint: string;
    readonly summary: string;
    readonly faultKind: BotWatchdogFaultKind;
  }) {
    const { state } = input;
    // A settled run stays failed across probes and milestones; count it exactly once.
    if (input.runId !== null && state.lastObservedFailureRunId === input.runId) {
      return { observed: false, circuitOpened: false } as const;
    }
    if (input.runId !== null) state.lastObservedFailureRunId = input.runId;
    state.faultKind = input.faultKind;
    state.lastErrorFingerprint = input.fingerprint;
    state.lastErrorSummary = input.summary;
    state.healthStatus = "degraded";
    const count = (state.fingerprintCounts.get(input.fingerprint) ?? 0) + 1;
    state.fingerprintCounts.set(input.fingerprint, count);
    if (state.fingerprintCounts.size > MAX_FINGERPRINT_ENTRIES) {
      const oldest = state.fingerprintCounts.keys().next().value;
      if (oldest !== undefined) state.fingerprintCounts.delete(oldest);
    }
    let totalFailures = 0;
    for (const value of state.fingerprintCounts.values()) {
      totalFailures += value;
    }
    yield* appendLog({
      threadId: state.threadId,
      targetKind: state.targetKind,
      action: "alert",
      faultKind: input.faultKind,
      fingerprint: input.fingerprint,
      message: `Observed ${input.faultKind} (${Math.max(count, totalFailures)}/${MAX_RECOVERY_ATTEMPTS}): ${input.summary}`,
    });
    if (count >= MAX_RECOVERY_ATTEMPTS || totalFailures >= MAX_RECOVERY_ATTEMPTS) {
      yield* openCircuit(
        state,
        input.fingerprint,
        count >= MAX_RECOVERY_ATTEMPTS
          ? "Repeated identical failure reached the limit"
          : "Repeated consecutive failures reached the limit",
      );
      return { observed: true, circuitOpened: true } as const;
    }
    yield* persistState();
    return { observed: true, circuitOpened: false } as const;
  });

  const detectZombieSubagent = Effect.fnUntraced(function* (input: {
    readonly shell: OrchestrationV2ThreadShell;
    readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
    readonly nowMs: number;
  }) {
    const { shell, byId, nowMs } = input;
    if (shell.pendingRuntimeRequest !== null) return null;
    const nonPrTasks = (shell.pendingBackgroundTasks ?? []).filter(
      (task) => !isPullRequestWatchTask(task),
    );
    const blocked = shell.blockedOnThreadWait === true || nonPrTasks.length > 0;
    if (!blocked) return null;

    // Only subagents of the run that is actually running can hold this thread; earlier runs'
    // failures are history and must not be reported as a zombie wait now.
    const activeRunId = shell.activeRunId ?? shell.latestRunId;
    const records = yield* projections
      .getThreadRecords(shell.id, ["subagents"], {
        omitSettledSubagents: true,
        ...(activeRunId !== null ? { subagentRunIds: [activeRunId] } : {}),
      })
      .pipe(Effect.orElseSucceed(() => null));
    const childIds = new Set<ThreadId>();
    for (const task of nonPrTasks) {
      if ("childThreadId" in task && task.childThreadId !== undefined) {
        childIds.add(task.childThreadId);
      }
    }
    if (records !== null) {
      for (const subagent of records.subagents) {
        // A completed child no longer holds the parent; every other state may still be awaited.
        if (subagent.childThreadId !== null && subagent.status !== "completed") {
          childIds.add(subagent.childThreadId);
        }
      }
    }

    if (childIds.size === 0) {
      const lastActivity = latestActivityMillis(shell);
      if (lastActivity === null) return null;
      return nowMs - lastActivity >= ZOMBIE_BACKGROUND_WAIT_THRESHOLD_MS
        ? "opaque background wait went silent"
        : null;
    }

    for (const childId of childIds) {
      const child =
        byId.get(childId) ??
        (yield* projections.getThreadShell(childId).pipe(Effect.orElseSucceed(() => null)));
      if (child === null || child.deletedAt !== null || child.archivedAt !== null) {
        return `awaited child ${String(childId)} is gone`;
      }
      if (
        child.status === "failed" ||
        child.status === "interrupted" ||
        child.status === "cancelled"
      ) {
        return `awaited child ${String(childId)} ended ${child.status}`;
      }
      if (child.pendingRuntimeRequest !== null) continue;
      const childActivity = latestActivityMillis(child);
      if (childActivity !== null && nowMs - childActivity >= STALE_RUN_THRESHOLD_MS) {
        return `awaited child ${String(childId)} was silent for 20 minutes`;
      }
    }
    return null;
  });

  const evaluateBot = Effect.fn("BotWatchdogService.evaluateBot", { attributes: routineSpan })(
    function* (input: {
      readonly settings: ServerSettings;
      readonly shell: OrchestrationV2ThreadShell | null;
      readonly nowMs: number;
      readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
    }) {
      const botThreadId = input.settings.botThreadId;
      if (botThreadId === null) return;
      const state = stateFor({
        threadId: botThreadId,
        targetKind: "bot_router",
        title: input.shell?.title ?? effectiveBotName(input.settings.botName),
      });
      state.lastCheckedAtMs = input.nowMs;
      yield* refreshLanePath(state);

      if (state.mutedUntilMs !== null && state.mutedUntilMs > input.nowMs) {
        state.healthStatus = "muted";
        return;
      }
      if (state.circuitState === "open") {
        state.healthStatus = "circuit_open";
        return;
      }

      const shell = input.shell;
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
        state.faultKind = "bot_self_unhealthy";
        state.lastErrorSummary = "Bot thread is missing, deleted, or archived";
        const healKey = `${botThreadId}:missing`;
        if (!selfHealKeys.has(healKey) || state.recoveryCount < MAX_RECOVERY_ATTEMPTS) {
          const due = state.nextRetryAtMs;
          if (due === null || input.nowMs >= due) {
            selfHealKeys.add(healKey);
            const ensured = yield* botService.ensure({}).pipe(Effect.orElseSucceed(() => null));
            state.recoveryCount = Math.min(state.recoveryCount + 1, MAX_RECOVERY_ATTEMPTS);
            state.nextRetryAtMs =
              input.nowMs +
              BACKOFF_SCHEDULE_MS[
                Math.min(state.recoveryCount - 1, BACKOFF_SCHEDULE_MS.length - 1)
              ]!;
            state.lastRecoveredAtMs = input.nowMs;
            state.healthStatus = "degraded";
            yield* appendLog({
              threadId: botThreadId,
              targetKind: "bot_router",
              action: "self_heal",
              faultKind: "bot_self_unhealthy",
              fingerprint: normalizeErrorFingerprint({
                faultKind: "bot_self_unhealthy",
                errorMessage: state.lastErrorSummary,
              }),
              message:
                ensured === null
                  ? "Bot self-heal could not relaunch the Bot session"
                  : "Bot self-heal re-ensured the Bot session",
            });
            yield* persistState();
          }
        }
        if (state.recoveryCount >= MAX_RECOVERY_ATTEMPTS) {
          yield* openCircuit(
            state,
            normalizeErrorFingerprint({
              faultKind: "bot_self_unhealthy",
              errorMessage: state.lastErrorSummary,
            }),
            "Bot self-heal reached the retry limit",
          );
        }
        return;
      }

      if (shell.pendingRuntimeRequest !== null) {
        state.healthStatus = "awaiting_input";
        return;
      }
      if (isSettledOrSnoozed(shell, input.nowMs)) {
        markProgressing(state, input.nowMs);
        return;
      }
      if (shell.status === "interrupted") {
        yield* evaluateInterrupted({
          settings: input.settings,
          shell,
          state,
          nowMs: input.nowMs,
          byId: input.byId,
        });
        return;
      }
      if (shell.status === "failed") {
        const fingerprint = normalizeErrorFingerprint({
          faultKind: "bot_self_unhealthy",
          errorClass: shell.lastErrorClass,
          errorCode: shell.lastErrorCode,
          errorMessage: shell.lastError,
        });
        const { circuitOpened } = yield* markFailure({
          state,
          runId: shell.latestRunId ?? shell.activeRunId,
          fingerprint,
          summary: shell.lastError ?? "Bot thread run failed",
          faultKind: "bot_self_unhealthy",
        });
        if (circuitOpened) {
          const link = yield* threadRef(shell);
          yield* dispatchAlert({
            settings: input.settings,
            threadId: botThreadId,
            fingerprint,
            dedupeKey: `${runKeyOf(shell)}\0circuit_open`,
            summary: `Bot watchdog circuit opened on "${shell.title}"`,
            text: [
              `${effectiveBotName(input.settings.botName)} watchdog circuit opened after repeated failures.`,
              "",
              `- Thread: ${link}`,
              `- Fingerprint: ${fingerprint}`,
              `- Last error: ${state.lastErrorSummary}`,
            ].join("\n"),
          });
        }
        return;
      }
      const queued =
        shell.status === "queued" ||
        shell.status === "preparing" ||
        shell.status === "starting" ||
        shell.activityRunStatus === "preparing" ||
        shell.activityRunStatus === "starting";
      const lastActivity = latestActivityMillis(shell);
      if (
        queued &&
        lastActivity !== null &&
        input.nowMs - lastActivity >= QUEUED_STUCK_THRESHOLD_MS
      ) {
        state.healthStatus = "stalled";
        state.faultKind = "queue_stuck";
        if (shouldReportFault(botThreadId, runKeyOf(shell), "queue_stuck")) {
          yield* appendLog({
            threadId: botThreadId,
            targetKind: "bot_router",
            action: "alert",
            faultKind: "queue_stuck",
            fingerprint: null,
            message: "Bot queue did not advance for 5 minutes",
          });
        }
        return;
      }
      const running =
        shell.status === "running" ||
        shell.activityRunStatus === "running" ||
        shell.activityRunStatus === "starting";
      if (
        running &&
        lastActivity !== null &&
        input.nowMs - lastActivity >= STALE_RUN_THRESHOLD_MS
      ) {
        state.healthStatus = "stalled";
        state.faultKind = "silent_stall";
        if (shouldReportFault(botThreadId, runKeyOf(shell), "silent_stall")) {
          yield* appendLog({
            threadId: botThreadId,
            targetKind: "bot_router",
            action: "alert",
            faultKind: "silent_stall",
            fingerprint: null,
            message: "Bot run went silent for 20 minutes",
          });
        }
        return;
      }
      if (!TERMINAL_THREAD_STATUSES.has(shell.status)) {
        // A recovered self-heal is a real reset; any other progress keeps recovery counters intact.
        if (state.faultKind === "bot_self_unhealthy") {
          resetState(state, input.nowMs);
          yield* persistState();
        } else {
          markProgressing(state, input.nowMs);
        }
      }
    },
  );

  const evaluateInterrupted = Effect.fn("BotWatchdogService.evaluateInterrupted", {
    attributes: routineSpan,
  })(function* (input: {
    readonly settings: ServerSettings;
    readonly shell: OrchestrationV2ThreadShell;
    readonly state: TargetState;
    readonly nowMs: number;
    readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  }) {
    const { settings, shell, state, nowMs } = input;
    const runId = shell.latestRunId ?? shell.activeRunId;
    if (runId === null) return;
    if (shell.latestRunStopRequested === true) {
      state.healthStatus = "degraded";
      state.faultKind = null;
      state.nextRetryAtMs = null;
      yield* persistState();
      return;
    }
    if (isSettledOrSnoozed(shell, nowMs)) return;
    if (shell.activeRunId !== null && shell.activeRunId !== runId) return;

    const runKey = `${shell.id}\0${runId}`;
    if (state.activeRunKey !== runKey) {
      // A continuation run is another step of the same recovery episode: keep recoveryCount and
      // fingerprintCounts, only reschedule the next backoff for the attempt that run will get.
      state.activeRunKey = runKey;
      state.nextRetryAtMs =
        nowMs + BACKOFF_SCHEDULE_MS[Math.min(state.recoveryCount, BACKOFF_SCHEDULE_MS.length - 1)]!;
      if (state.circuitState === "closed") state.healthStatus = "degraded";
    }

    const records = yield* projections
      .getThreadRecords(shell.id, ["runs", "providerTurns", "turnItems", "runtimeRequests"], {
        runIds: [runId],
      })
      .pipe(Effect.orElseSucceed(() => null));
    const turnItems = (records?.turnItems ?? []).filter((item) => item.runId === runId);
    const interruptedRun = records?.runs.find((candidate) => candidate.id === runId);
    const providerTurn = latestProviderTurnForAttempt(
      records?.providerTurns ?? [],
      interruptedRun?.activeAttemptId ?? null,
    );
    const stoppedByRequest = turnItems.some(
      (item) =>
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled" &&
        item.status !== "failed",
    );
    if (stoppedByRequest) {
      state.healthStatus = "degraded";
      state.faultKind = null;
      state.nextRetryAtMs = null;
      yield* persistState();
      return;
    }

    const boundary = detectHighRiskInterruptionBoundary({
      shell,
      runtimeRequests: records?.runtimeRequests ?? [],
      providerTurn,
      turnItems,
    });
    const fingerprint = normalizeErrorFingerprint({
      faultKind: "restart_orphan",
      errorClass: shell.lastErrorClass,
      errorCode: shell.lastErrorCode,
      errorMessage: shell.lastError,
    });
    const summary = shell.lastError?.trim() ?? `run ${String(runId)} was interrupted`;
    // Auto-remediation can be disabled for supervised threads; a high-risk boundary always wins,
    // including for the Bot thread itself.
    const autoRemediationBlocked =
      boundary.highRisk || (state.targetKind !== "bot_router" && !settings.botAutoRemediate);

    if (autoRemediationBlocked) {
      state.healthStatus = "awaiting_confirmation";
      state.faultKind = "restart_orphan";
      state.confirmationReason = boundary.reason ?? "auto-remediation is disabled for this thread";
      state.nextRetryAtMs = null;
      yield* persistState();
      if (!shouldReportFault(shell.id, runKey, "restart_orphan")) return;
      yield* appendLog({
        threadId: shell.id,
        targetKind: state.targetKind,
        action: "escalate_confirmation",
        faultKind: "restart_orphan",
        fingerprint,
        message: `Automatic resume withheld: ${state.confirmationReason}`,
      });
      const link = yield* threadRef(shell);
      yield* dispatchAlert({
        settings,
        threadId: shell.id,
        fingerprint,
        dedupeKey: `${runKey}\0watchdog_confirmation`,
        summary: `Bot watchdog withheld auto-resume on "${shell.title}"`,
        text: [
          `${effectiveBotName(settings.botName)} watchdog withheld automatic recovery.`,
          "",
          `- Thread: ${link}`,
          `- Interrupted run: ${String(runId)}`,
          `- Reason: ${state.confirmationReason}`,
          "",
          "Inspect the lane state and the thread, then ask the user to confirm. Once confirmed, resume manually from the Watchdog panel or by telling the Bot to continue in this thread.",
        ].join("\n"),
      });
      yield* syncLane(state, shell, "awaiting_confirmation");
      yield* recordLaneEscalation({
        threadId: shell.id,
        kind: "watchdog_confirmation",
        title: shell.title,
        summary: state.confirmationReason,
        detail: fingerprint,
        dedupeKey: `${runKey}\0watchdog_confirmation`,
        watchdog: {
          faultKind: "restart_orphan",
          withheldReason: state.confirmationReason,
          fingerprint,
        },
      });
      return;
    }

    if (state.circuitState === "open") {
      state.healthStatus = "circuit_open";
      return;
    }

    state.faultKind = "restart_orphan";
    state.lastErrorFingerprint = fingerprint;
    state.lastErrorSummary = summary;

    const runsRecords = yield* projections
      .getThreadRecords(shell.id, ["runs"], { latestRunLimit: 30 })
      .pipe(Effect.orElseSucceed(() => null));
    const runs = runsRecords?.runs ?? [];
    const runsById = new Map(runs.map((run) => [run.id, run]));
    // A continuation of this run may already exist (the built-in RestartContinuation or our own
    // earlier resume). Never dispatch a second one for the same run.
    const existingContinuation = runs.find(
      (run) =>
        run.id !== runId &&
        (run.restartContinuationOfRunId === runId || run.manualContinuationOfRunId === runId),
    );
    if (
      existingContinuation !== undefined &&
      !TERMINAL_RUN_STATUSES.has(existingContinuation.status)
    ) {
      state.healthStatus = "degraded";
      yield* persistState();
      return;
    }

    let chainLength = 0;
    let chainCursor: OrchestrationV2Run | undefined = runsById.get(runId);
    const seenChain = new Set<RunId>();
    while (chainCursor !== undefined && chainLength < MAX_RECOVERY_ATTEMPTS + 8) {
      const parentId =
        chainCursor.manualContinuationOfRunId ?? chainCursor.restartContinuationOfRunId;
      if (parentId === undefined || seenChain.has(parentId)) break;
      const parent = runsById.get(parentId);
      if (parent === undefined) break;
      const requestedMs = millisOf(parent.requestedAt);
      if (requestedMs !== null && nowMs - requestedMs > CONTINUATION_CHAIN_WINDOW_MS) break;
      seenChain.add(parentId);
      chainLength += 1;
      chainCursor = parent;
    }

    if (state.lastDispatchedResumeRunId === runId) {
      // This run already got its one successful resume; its continuation has not started yet.
      // Checked before the limit: the third resume just dispatched must still get to run.
      state.healthStatus = "degraded";
      yield* persistState();
      return;
    }

    if (state.recoveryCount >= MAX_RECOVERY_ATTEMPTS || chainLength >= MAX_RECOVERY_ATTEMPTS) {
      yield* openCircuit(state, fingerprint, "Recovery attempt limit reached");
      const link = yield* threadRef(shell);
      yield* dispatchAlert({
        settings,
        threadId: shell.id,
        fingerprint,
        dedupeKey: `${runKey}\0circuit_open`,
        summary: `Bot watchdog circuit opened on "${shell.title}"`,
        text: [
          `${effectiveBotName(settings.botName)} watchdog circuit opened after repeated recovery attempts.`,
          "",
          `- Thread: ${link}`,
          `- Run: ${String(runId)}`,
          `- Fingerprint: ${fingerprint}`,
          `- Last error: ${summary}`,
          "",
          "Automatic retries are frozen. Inspect the thread and reset the circuit when it is safe.",
        ].join("\n"),
      });
      yield* syncLane(state, shell, "circuit_open");
      return;
    }

    if (state.nextRetryAtMs === null) {
      state.nextRetryAtMs =
        nowMs + BACKOFF_SCHEDULE_MS[Math.min(state.recoveryCount, BACKOFF_SCHEDULE_MS.length - 1)]!;
    }
    if (nowMs < state.nextRetryAtMs) {
      state.healthStatus = "stalled";
      yield* persistState();
      return;
    }

    const attempt = state.recoveryCount + 1;
    const dispatched = yield* dispatchResume({
      threadId: shell.id,
      runId,
      commandKey: String(attempt),
    }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot watchdog resume dispatch failed", {
              threadId: shell.id,
              runId,
              cause,
            }).pipe(Effect.as(false)),
      ),
    );
    state.recoveryCount = attempt;
    state.lastRecoveredAtMs = nowMs;
    state.healthStatus = dispatched ? "degraded" : "stalled";
    state.nextRetryAtMs =
      nowMs + BACKOFF_SCHEDULE_MS[Math.min(attempt, BACKOFF_SCHEDULE_MS.length - 1)]!;
    if (dispatched) state.lastDispatchedResumeRunId = runId;
    // Count each observed orphan interruption for the lane's fingerprint history; the circuit
    // itself is driven by recoveryCount/chainLength so the third resume still gets to run.
    state.fingerprintCounts.set(fingerprint, (state.fingerprintCounts.get(fingerprint) ?? 0) + 1);
    if (state.fingerprintCounts.size > MAX_FINGERPRINT_ENTRIES) {
      const oldest = state.fingerprintCounts.keys().next().value;
      if (oldest !== undefined) state.fingerprintCounts.delete(oldest);
    }
    yield* appendLog({
      threadId: shell.id,
      targetKind: state.targetKind,
      action: "auto_resume",
      faultKind: "restart_orphan",
      fingerprint,
      message: dispatched
        ? `Automatic resume attempt ${attempt}/${MAX_RECOVERY_ATTEMPTS} for run ${String(runId)}`
        : `Automatic resume attempt ${attempt}/${MAX_RECOVERY_ATTEMPTS} failed to dispatch for run ${String(runId)}`,
    });
    if (dispatched) {
      yield* recordLaneBypass({
        threadId: shell.id,
        summary: `Watchdog auto-resumed run ${String(runId)} (attempt ${attempt})`,
      });
    }
    yield* syncLane(state, shell, dispatched ? "auto_resume" : "dispatch_failed");
    yield* persistState();
  });

  const evaluateSupervised = Effect.fn("BotWatchdogService.evaluateSupervised", {
    attributes: routineSpan,
  })(function* (input: {
    readonly settings: ServerSettings;
    readonly shell: OrchestrationV2ThreadShell;
    readonly nowMs: number;
    readonly byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  }) {
    const { settings, shell, nowMs } = input;
    const state = stateFor({
      threadId: shell.id,
      targetKind: targetKindFor(shell.id, false),
      title: shell.title,
    });
    state.lastCheckedAtMs = nowMs;
    yield* refreshLanePath(state);

    if (state.mutedUntilMs !== null && state.mutedUntilMs > nowMs) {
      state.healthStatus = "muted";
      return;
    }
    if (state.circuitState === "open") {
      state.healthStatus = "circuit_open";
      return;
    }
    if (shell.pendingRuntimeRequest !== null) {
      state.healthStatus = "awaiting_input";
      state.faultKind = null;
      state.nextRetryAtMs = null;
      return;
    }
    // A settled or snoozed thread must not accrue failures or open the circuit, whatever its status.
    if (isSettledOrSnoozed(shell, nowMs)) {
      markProgressing(state, nowMs);
      return;
    }
    if (shell.status === "interrupted") {
      yield* evaluateInterrupted({ settings, shell, state, nowMs, byId: input.byId });
      return;
    }
    if (shell.status === "failed") {
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "repeated_failure",
        errorClass: shell.lastErrorClass,
        errorCode: shell.lastErrorCode,
        errorMessage: shell.lastError,
      });
      const summary = shell.lastError?.trim() ?? "run failed";
      const { observed, circuitOpened } = yield* markFailure({
        state,
        runId: shell.latestRunId ?? shell.activeRunId,
        fingerprint,
        summary,
        faultKind: "repeated_failure",
      });
      if (circuitOpened) {
        const link = yield* threadRef(shell);
        yield* dispatchAlert({
          settings,
          threadId: shell.id,
          fingerprint,
          dedupeKey: `${runKeyOf(shell)}\0circuit_open`,
          summary: `Bot watchdog circuit opened on "${shell.title}"`,
          text: [
            `${effectiveBotName(settings.botName)} watchdog circuit opened after repeated failures.`,
            "",
            `- Thread: ${link}`,
            `- Fingerprint: ${fingerprint}`,
            `- Last error: ${summary}`,
          ].join("\n"),
        });
      }
      // A settled failed run is counted once; later probes must not rewrite the lane every 45s.
      if (observed) yield* syncLane(state, shell, "failure");
      return;
    }

    const queued =
      shell.status === "queued" ||
      shell.status === "preparing" ||
      shell.status === "starting" ||
      shell.activityRunStatus === "preparing" ||
      shell.activityRunStatus === "starting";
    const lastActivity = latestActivityMillis(shell);
    if (queued) {
      if (lastActivity !== null && nowMs - lastActivity >= QUEUED_STUCK_THRESHOLD_MS) {
        state.healthStatus = "stalled";
        state.faultKind = "queue_stuck";
        if (shouldReportFault(shell.id, runKeyOf(shell), "queue_stuck")) {
          yield* appendLog({
            threadId: shell.id,
            targetKind: state.targetKind,
            action: "alert",
            faultKind: "queue_stuck",
            fingerprint: null,
            message: "Queued run did not advance for 5 minutes",
          });
          const link = yield* threadRef(shell);
          yield* dispatchAlert({
            settings,
            threadId: shell.id,
            fingerprint: normalizeErrorFingerprint({
              faultKind: "queue_stuck",
              errorMessage: "queued run did not advance",
            }),
            dedupeKey: `${runKeyOf(shell)}\0queue_stuck`,
            summary: `Bot watchdog saw a stuck queue on "${shell.title}"`,
            text: [
              `${effectiveBotName(settings.botName)} watchdog saw a queued run that did not advance.`,
              "",
              `- Thread: ${link}`,
              "",
              "Inspect the thread and decide whether to retry or stop the queued run.",
            ].join("\n"),
          });
          yield* syncLane(state, shell, "queue_stuck");
          yield* persistState();
        }
      } else {
        markProgressing(state, nowMs);
      }
      return;
    }

    const zombie = yield* detectZombieSubagent({ shell, byId: input.byId, nowMs });
    if (zombie !== null) {
      state.healthStatus = "stalled";
      state.faultKind = "zombie_subagent";
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "zombie_subagent",
        errorMessage: zombie,
      });
      state.lastErrorFingerprint = fingerprint;
      state.lastErrorSummary = zombie;
      if (!shouldReportFault(shell.id, runKeyOf(shell), "zombie_subagent")) return;
      yield* appendLog({
        threadId: shell.id,
        targetKind: state.targetKind,
        action: "alert",
        faultKind: "zombie_subagent",
        fingerprint,
        message: zombie,
      });
      const link = yield* threadRef(shell);
      yield* dispatchAlert({
        settings,
        threadId: shell.id,
        fingerprint,
        dedupeKey: `${runKeyOf(shell)}\0zombie_subagent`,
        summary: `Bot watchdog broke a zombie wait on "${shell.title}"`,
        text: [
          `${effectiveBotName(settings.botName)} watchdog detected a zombie subagent wait.`,
          "",
          `- Thread: ${link}`,
          `- Detail: ${zombie}`,
          "",
          "Inspect the child thread and decide whether to stop or re-drive the parent.",
        ].join("\n"),
      });
      yield* syncLane(state, shell, "zombie_subagent");
      yield* persistState();
      return;
    }

    const nonPrTasks = (shell.pendingBackgroundTasks ?? []).filter(
      (task) => !isPullRequestWatchTask(task),
    );
    if (shell.blockedOnThreadWait === true || nonPrTasks.length > 0) {
      // Waiting on a healthy child or background task is normal work, not degradation.
      markProgressing(state, nowMs);
      return;
    }

    const running =
      shell.status === "running" ||
      shell.status === "waiting" ||
      shell.activityRunStatus === "running";
    if (running && lastActivity !== null && nowMs - lastActivity >= STALE_RUN_THRESHOLD_MS) {
      state.healthStatus = "stalled";
      state.faultKind = "silent_stall";
      const fingerprint = normalizeErrorFingerprint({
        faultKind: "silent_stall",
        errorMessage: `no activity for ${Math.floor((nowMs - lastActivity) / 60_000)} minutes`,
      });
      state.lastErrorFingerprint = fingerprint;
      state.lastErrorSummary = `no activity for ${Math.floor((nowMs - lastActivity) / 60_000)} minutes`;
      if (!shouldReportFault(shell.id, runKeyOf(shell), "silent_stall")) return;
      yield* appendLog({
        threadId: shell.id,
        targetKind: state.targetKind,
        action: "alert",
        faultKind: "silent_stall",
        fingerprint,
        message: state.lastErrorSummary,
      });
      const link = yield* threadRef(shell);
      yield* dispatchAlert({
        settings,
        threadId: shell.id,
        fingerprint,
        dedupeKey: `${runKeyOf(shell)}\0silent_stall`,
        summary: `Bot watchdog saw a silent run on "${shell.title}"`,
        text: [
          `${effectiveBotName(settings.botName)} watchdog detected a silent run.`,
          "",
          `- Thread: ${link}`,
          `- Detail: ${state.lastErrorSummary}`,
          "",
          "Inspect the thread and decide whether to retry or stop.",
        ].join("\n"),
      });
      yield* syncLane(state, shell, "silent_stall");
      yield* persistState();
      return;
    }

    if (!TERMINAL_THREAD_STATUSES.has(shell.status)) {
      markProgressing(state, nowMs);
    }
  });

  const latestToolProgressMs = (items: ReadonlyArray<OrchestrationV2TurnItem>): number | null => {
    let latest: number | null = null;
    for (const item of items) {
      if (!TIER2_TOOL_ITEM_TYPES.has(item.type)) continue;
      for (const value of [item.updatedAt, item.completedAt, item.startedAt]) {
        const ms = millisOf(value);
        if (ms !== null && (latest === null || ms > latest)) latest = ms;
      }
    }
    return latest;
  };

  const recentContextOf = (messages: ReadonlyArray<{ role: string; text: string }>) => {
    const lines = messages
      .slice(-TIER2_CONTEXT_MESSAGE_LIMIT)
      .map((message) => `${message.role}: ${message.text}`)
      .join("\n");
    return Array.from(lines).slice(0, TIER2_CONTEXT_MAX_CHARS).join("");
  };

  const inspectTier2 = Effect.fnUntraced(function* (input: {
    readonly settings: ServerSettings;
    readonly shell: OrchestrationV2ThreadShell;
    readonly state: TargetState;
    readonly nowMs: number;
  }) {
    const { settings, shell, state, nowMs } = input;
    if (settings.botWatchdogSemanticInspection !== true) {
      state.tier2Status = "disabled";
      return;
    }
    // The router itself coordinates; Tier-2 nudges a lane, so it only watches work threads.
    if (state.targetKind === "bot_router") {
      if (state.tier2Status === "disabled") state.tier2Status = "idle";
      return;
    }
    if (Option.isNone(semanticInspector)) {
      state.tier2Status = "error";
      return;
    }
    const running =
      shell.status === "running" ||
      shell.status === "waiting" ||
      shell.activityRunStatus === "running";
    if (
      state.healthStatus !== "healthy" ||
      shell.pendingRuntimeRequest !== null ||
      !running ||
      (state.mutedUntilMs !== null && state.mutedUntilMs > nowMs) ||
      state.circuitState === "open"
    ) {
      if (state.tier2Status === "disabled") state.tier2Status = "idle";
      return;
    }

    const runKey = String(shell.latestRunId ?? shell.activeRunId ?? shell.status);
    if (
      state.tier2InspectedRunKey === runKey &&
      state.tier2InspectedAtMs !== null &&
      nowMs - state.tier2InspectedAtMs < TIER2_INSPECTION_COOLDOWN_MS
    ) {
      return;
    }

    // A run that started inside the no-tool-progress window cannot be stagnant yet. This cheap
    // shell-only check avoids loading the thread's records on almost every probe.
    const recentRunStartedAtMs = millisOf(shell.latestRunStartedAt ?? shell.activityRunStartedAt);
    if (
      recentRunStartedAtMs !== null &&
      nowMs - recentRunStartedAtMs < TIER2_NO_TOOL_PROGRESS_THRESHOLD_MS
    ) {
      state.tier2Status = "healthy";
      return;
    }

    const records = yield* projections
      .getThreadRecords(shell.id, ["runs", "turnItems", "messages"], {
        latestRunLimit: 1,
        recentMessageLimit: TIER2_CONTEXT_MESSAGE_LIMIT,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return;
    const latestRun = records.runs.reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
    const runItems = (records.turnItems ?? []).filter(
      (item) => latestRun === undefined || item.runId === latestRun.id,
    );
    const lastToolMs = latestToolProgressMs(runItems);
    const baselineMs =
      lastToolMs ??
      millisOf(latestRun?.startedAt) ??
      millisOf(shell.latestRunStartedAt) ??
      millisOf(shell.updatedAt);
    if (baselineMs === null || nowMs - baselineMs < TIER2_NO_TOOL_PROGRESS_THRESHOLD_MS) {
      state.tier2Status = "healthy";
      return;
    }

    state.tier2InspectedRunKey = runKey;
    state.tier2InspectedAtMs = nowMs;
    const result = yield* semanticInspector.value.inspectStagnation({
      threadId: shell.id,
      title: shell.title,
      recentContext: recentContextOf(
        (records.messages ?? []).map((message) => ({
          role: message.role,
          text: message.text,
        })),
      ),
    });
    state.tier2CheckedAtMs = nowMs;
    state.tier2Summary = result.summary;
    if (result.status === "stagnant" && result.confidence !== "low") {
      state.tier2Status = "stagnant";
      yield* appendLog({
        threadId: shell.id,
        targetKind: state.targetKind,
        action: "tier2_stagnant",
        faultKind: "silent_stall",
        fingerprint: null,
        message: result.summary ?? "Semantic stagnation inspection reported a stall",
      });
      yield* syncLane(state, shell, "tier2_stagnant");
      const targetThreadId = laneTargetOf(shell.id);
      // A stalled lane cannot unstick itself: escalate to the router instead of messaging it again.
      const suggestedAction =
        state.targetKind === "supervision_lane" && result.suggestedAction === "nudge_lane"
          ? "escalate_router"
          : result.suggestedAction;
      if (Option.isSome(laneService)) {
        if (suggestedAction === "nudge_lane") {
          yield* laneService.value
            .dispatchToLane({
              targetThreadId,
              summary: `Semantic stagnation: ${result.summary ?? "no progress"}`,
              outcome: "updated",
              text: "Tier-2 semantic inspection found no progress. Check the thread's latest output and unblock it without repeating the same failing step.",
            })
            .pipe(Effect.ignore);
        } else if (suggestedAction === "escalate_router") {
          yield* recordLaneEscalation({
            threadId: shell.id,
            kind: "watchdog_confirmation",
            title: shell.title,
            summary: result.summary ?? "Semantic stagnation needs a human decision",
            detail: "Tier-2 semantic stagnation inspection",
            dedupeKey: `${runKey}\0tier2_stagnant`,
            watchdog: {
              faultKind: "silent_stall",
              tier2Stagnant: true,
              withheldReason: result.summary ?? null,
            },
          });
          const link = yield* threadRef(shell);
          yield* dispatchAlert({
            settings,
            threadId: shell.id,
            fingerprint: normalizeErrorFingerprint({
              faultKind: "silent_stall",
              errorMessage: result.summary ?? "semantic stagnation",
            }),
            dedupeKey: `${runKey}\0tier2_stagnant`,
            summary: `Bot watchdog saw semantic stagnation on "${shell.title}"`,
            text: [
              `${effectiveBotName(settings.botName)} semantic inspection found this run stuck.`,
              "",
              `- Thread: ${link}`,
              `- Detail: ${result.summary ?? "no progress"}`,
              "",
              "Inspect the thread and decide whether to retry, stop, or give it direction.",
            ].join("\n"),
          });
        }
      }
      return;
    }
    state.tier2Status =
      result.status === "stagnant" || result.status === "healthy"
        ? "healthy"
        : result.status === "unavailable"
          ? "idle"
          : "error";
  });

  const probeOnce: BotWatchdogService["Service"]["probeOnce"] = Effect.fn(
    "BotWatchdogService.probeOnce",
    { attributes: routineSpan },
  )(function* () {
    yield* loadState();
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled) return;
    const botThreadId = settings.botThreadId;
    if (botThreadId === null) {
      if (targets.size > 0) {
        targets.clear();
        yield* persistState();
      }
      return;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const scanAlerts: Array<WatchdogAlert> = [];
    const persistBatch = { dirty: false };
    let prunedTargets = false;
    yield* Effect.gen(function* () {
      let threads: ReadonlyArray<OrchestrationV2ThreadShell>;
      let byId: Map<ThreadId, OrchestrationV2ThreadShell>;
      let botShell: OrchestrationV2ThreadShell | null;

      if (settings.botGlobalSupervision) {
        const snapshot = yield* projections
          .getShellSnapshot({ location: "active", listedOnly: true })
          .pipe(Effect.orElseSucceed(() => null));
        // A transient read failure must not wipe circuits, mutes, or recovery counters.
        if (snapshot === null) return;
        threads = snapshot.threads;
        byId = new Map(threads.map((thread) => [thread.id, thread]));
        botShell =
          byId.get(botThreadId) ??
          (yield* projections.getThreadShell(botThreadId).pipe(Effect.orElseSucceed(() => null)));
      } else {
        const excludedIds = new Set(settings.botExcludedThreadIds);
        const candidateIds = new Set<ThreadId>();
        for (const id of settings.botWatchedThreadIds) {
          if (id === botThreadId || isBotLaneThreadId(id) || excludedIds.has(id)) continue;
          candidateIds.add(id);
          candidateIds.add(botLaneThreadIdFor(id));
        }
        if (candidateIds.size === 0) {
          const loadedBotShell = yield* projections
            .getThreadShell(botThreadId)
            .pipe(Effect.orElseSucceed(() => undefined));
          // A transient read failure must not wipe circuits, mutes, or recovery counters.
          if (loadedBotShell === undefined) return;
          botShell = loadedBotShell;
          threads = [];
          byId = new Map(botShell === null ? [] : [[botShell.id, botShell]]);
        } else {
          const snapshot = yield* projections
            .getShellSnapshot({ threadIds: [botThreadId, ...candidateIds] })
            .pipe(Effect.orElseSucceed(() => null));
          // A transient read failure must not wipe circuits, mutes, or recovery counters.
          if (snapshot === null) return;
          const loadedById = new Map<ThreadId, OrchestrationV2ThreadShell>(
            [...snapshot.threads, ...snapshot.archivedThreads].map((shell) => [shell.id, shell]),
          );
          botShell = loadedById.get(botThreadId) ?? null;
          const activeThreads: Array<OrchestrationV2ThreadShell> = [];
          for (const id of candidateIds) {
            const shell = loadedById.get(id);
            if (shell !== undefined && shell.deletedAt === null && shell.archivedAt === null) {
              activeThreads.push(shell);
            }
          }
          threads = activeThreads;
          byId = new Map(threads.map((thread) => [thread.id, thread]));
          if (botShell !== null) {
            byId.set(botShell.id, botShell);
          }
        }
      }

      yield* evaluateBot({ settings, shell: botShell, nowMs, byId });
      if (botShell !== null && botTarget !== null) {
        yield* inspectTier2({ settings, shell: botShell, state: botTarget, nowMs });
      }

      const supervisedIds = new Set<ThreadId>();
      for (const shell of threads) {
        const lane = isBotLaneThreadId(shell.id);
        if (lane) {
          // Only a lane whose target is still actively supervised is a first-class watchdog target;
          // leftover lanes of deleted, archived, unwatched, or excluded threads are never watched.
          if (shell.deletedAt !== null || shell.archivedAt !== null) continue;
          if ((yield* laneTargetShellFor(shell.id, settings, byId)) === null) continue;
        } else if (!isSupervisedThread(shell, settings)) {
          continue;
        }
        supervisedIds.add(shell.id);
        yield* evaluateSupervised({ settings, shell, nowMs, byId });
        const state = targets.get(shell.id);
        if (state !== undefined) {
          yield* inspectTier2({ settings, shell, state, nowMs });
        }
      }
      for (const threadId of targets.keys()) {
        if (!supervisedIds.has(threadId)) {
          targets.delete(threadId);
          prunedTargets = true;
        }
      }
    }).pipe(
      Effect.provideService(WatchdogAlertSink, scanAlerts),
      Effect.provideService(WatchdogPersistBatch, persistBatch),
    );
    if (prunedTargets || persistBatch.dirty) yield* flushPersistState();
    // One periodic probe can discover many restart orphans at once; deliver a single coalesced
    // Router message instead of waking it once per interrupted thread.
    yield* dispatchAlertBatch(scanAlerts, settings);
  });

  const handleThreadMilestone: BotWatchdogService["Service"]["handleThreadMilestone"] = Effect.fn(
    "BotWatchdogService.handleThreadMilestone",
  )(function* (event) {
    yield* loadState();
    if (event.threadId === null) return;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled) return;
    const threadId = event.threadId;
    const isBot = settings.botThreadId === threadId;
    const isLane = isBotLaneThreadId(threadId);
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!isBot && !isLane && (shell === null || !isSupervisedThread(shell, settings))) return;
    if (isLane) {
      // A leftover lane of a deleted, archived, unwatched, or excluded target is not watched.
      if (shell === null) return;
      if ((yield* laneTargetShellFor(threadId, settings)) === null) return;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (shell !== null) byId.set(shell.id, shell);

    if (event.type !== "thread.run_settled") return;
    if (event.outcome === "completed" || event.outcome === "cancelled") {
      yield* resetTarget(threadId);
      return;
    }
    if (shell === null) return;

    const state = stateFor({
      threadId,
      targetKind: targetKindFor(threadId, isBot),
      title: shell.title,
    });
    state.lastCheckedAtMs = nowMs;

    // Milestones obey the same guards as the 45s probe: a muted, open, settled, or snoozed thread
    // neither counts a failure nor raises a new alert.
    if (state.mutedUntilMs !== null && state.mutedUntilMs > nowMs) {
      state.healthStatus = "muted";
      return;
    }
    if (state.circuitState === "open") {
      state.healthStatus = "circuit_open";
      return;
    }
    if (isSettledOrSnoozed(shell, nowMs)) {
      markProgressing(state, nowMs);
      return;
    }

    if (event.outcome === "failed") {
      const fingerprint = normalizeErrorFingerprint({
        faultKind: isBot ? "bot_self_unhealthy" : "repeated_failure",
        errorClass: shell.lastErrorClass,
        errorCode: shell.lastErrorCode,
        errorMessage: shell.lastError,
      });
      const { circuitOpened } = yield* markFailure({
        state,
        runId: event.runId,
        fingerprint,
        summary: shell.lastError?.trim() ?? "run failed",
        faultKind: isBot ? "bot_self_unhealthy" : "repeated_failure",
      });
      if (circuitOpened) {
        const link = yield* threadRef(shell);
        yield* dispatchAlert({
          settings,
          threadId,
          fingerprint,
          dedupeKey: `${String(event.runId)}\0circuit_open`,
          summary: `Bot watchdog circuit opened on "${shell.title}"`,
          text: [
            `${effectiveBotName(settings.botName)} watchdog circuit opened after repeated failures.`,
            "",
            `- Thread: ${link}`,
            `- Run: ${String(event.runId)}`,
            `- Fingerprint: ${fingerprint}`,
            `- Last error: ${state.lastErrorSummary}`,
          ].join("\n"),
        });
      }
      yield* refreshLanePath(state);
      yield* syncLane(state, shell, "failure");
      return;
    }
    if (event.outcome !== "interrupted") return;
    // The queued next message may already have started a new run: only the run the shell still
    // reports as interrupted may be treated as an orphan.
    if (shell.status !== "interrupted") return;
    if ((shell.latestRunId ?? shell.activeRunId) !== event.runId) return;
    yield* refreshLanePath(state);
    yield* evaluateInterrupted({ settings, shell, state, nowMs, byId });
  });

  const getSnapshot: BotWatchdogService["Service"]["getSnapshot"] = Effect.fn(
    "BotWatchdogService.getSnapshot",
  )(function* () {
    yield* loadState();
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const now = yield* DateTime.now;
    const tier2Enabled = settings?.botWatchdogSemanticInspection === true;
    const withTier2 = (snapshot: BotWatchdogTargetSnapshot): BotWatchdogTargetSnapshot =>
      tier2Enabled ? snapshot : { ...snapshot, tier2Status: "disabled" };
    const targetSnapshots = [...targets.values()]
      .map(toTargetSnapshot)
      .map(withTier2)
      .toSorted((left, right) => String(left.threadId).localeCompare(String(right.threadId)));
    return {
      enabled: settings?.botEnabled ?? false,
      tier1IntervalSeconds: PositiveInt.make(Duration.toSeconds(WATCHDOG_TIER1_INTERVAL)),
      botTarget: botTarget === null ? null : withTier2(toTargetSnapshot(botTarget)),
      targets: targetSnapshots,
      logs: [...logs],
      updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
      tier2Enabled,
    } satisfies BotWatchdogSnapshot;
  });

  const isCircuitOpen: BotWatchdogService["Service"]["isCircuitOpen"] = Effect.fn(
    "BotWatchdogService.isCircuitOpen",
  )(function* (threadId) {
    yield* loadState();
    const state =
      botTarget !== null && botTarget.threadId === threadId ? botTarget : targets.get(threadId);
    return state?.circuitState === "open";
  });

  const isMuted: BotWatchdogService["Service"]["isMuted"] = Effect.fn("BotWatchdogService.isMuted")(
    function* (threadId) {
      yield* loadState();
      const state =
        botTarget !== null && botTarget.threadId === threadId ? botTarget : targets.get(threadId);
      if (state === undefined || state === null || state.mutedUntilMs === null) return false;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      return state.mutedUntilMs > nowMs;
    },
  );

  const performAction: BotWatchdogService["Service"]["performAction"] = Effect.fn(
    "BotWatchdogService.performAction",
  )(function* (input) {
    yield* loadState();
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new BotWatchdogError({ reason: "action_failed", cause })),
    );
    if (!settings.botEnabled) {
      return yield* new BotWatchdogError({ reason: "disabled" });
    }
    const threadId = input.threadId;
    const isBot = settings.botThreadId === threadId;
    let state = isBot && botTarget !== null ? botTarget : targets.get(threadId);
    let shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new BotWatchdogError({ reason: "action_failed", cause })));
    if (shell === null) {
      return yield* new BotWatchdogError({ reason: "not_found" });
    }
    if (!isBot && !isBotLaneThreadId(threadId) && !isSupervisedThread(shell, settings)) {
      return yield* new BotWatchdogError({ reason: "not_supervised" });
    }
    if (isBotLaneThreadId(threadId) && (yield* laneTargetShellFor(threadId, settings)) === null) {
      return yield* new BotWatchdogError({ reason: "not_supervised" });
    }
    state ??= stateFor({
      threadId,
      targetKind: targetKindFor(threadId, isBot),
      title: shell.title,
    });
    yield* refreshLanePath(state);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);

    switch (input.action) {
      case "recover_now": {
        if (state.healthStatus === "awaiting_confirmation" && input.force !== true) {
          return yield* new BotWatchdogError({ reason: "confirmation_required" });
        }
        const runId = shell.latestRunId ?? shell.activeRunId;
        // Check the boundary even before the first probe populated the state: a manual recovery
        // must still stop at a destructive or externally visible interruption point.
        if (shell.status === "interrupted" && runId !== null && input.force !== true) {
          const records = yield* projections
            .getThreadRecords(threadId, ["runs", "providerTurns", "turnItems", "runtimeRequests"], {
              runIds: [runId],
            })
            .pipe(Effect.orElseSucceed(() => null));
          const interruptedRun = records?.runs.find((candidate) => candidate.id === runId);
          const providerTurn = latestProviderTurnForAttempt(
            records?.providerTurns ?? [],
            interruptedRun?.activeAttemptId ?? null,
          );
          const boundary = detectHighRiskInterruptionBoundary({
            shell,
            runtimeRequests: records?.runtimeRequests ?? [],
            providerTurn,
            turnItems: (records?.turnItems ?? []).filter((item) => item.runId === runId),
          });
          if (boundary.highRisk) {
            state.healthStatus = "awaiting_confirmation";
            state.faultKind = "restart_orphan";
            state.confirmationReason = boundary.reason;
            state.nextRetryAtMs = null;
            yield* syncLane(state, shell, "awaiting_confirmation");
            yield* persistState();
            return yield* new BotWatchdogError({ reason: "confirmation_required" });
          }
        }
        resetState(state, nowMs);
        state.confirmationReason = null;
        yield* resolveLaneInbox({
          threadId,
          kinds: ["watchdog_circuit_open", "watchdog_confirmation"],
        });
        if (shell.status === "interrupted" && runId !== null) {
          // A manual resume must not collide with the automatic `attempt: 1` command id, or the
          // orchestrator would dedupe it as an already-dispatched command.
          yield* dispatchResume({
            threadId,
            runId,
            commandKey: `manual:${nowMs}`,
          }).pipe(
            Effect.mapError((cause) => new BotWatchdogError({ reason: "action_failed", cause })),
          );
          state.lastDispatchedResumeRunId = runId;
          state.recoveryCount = 1;
          state.lastRecoveredAtMs = nowMs;
          state.healthStatus = "degraded";
          state.faultKind = "restart_orphan";
          state.nextRetryAtMs = nowMs + BACKOFF_SCHEDULE_MS[1]!;
          yield* syncLane(state, shell, "manual_recover");
        } else {
          yield* syncLane(state, shell, "manual_recover");
        }
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "manual_recover",
          faultKind: state.faultKind,
          fingerprint: state.lastErrorFingerprint,
          message: "Manual recovery requested",
        });
        yield* persistState();
        return {
          ok: true,
          target: toTargetSnapshot(state),
          message:
            shell.status === "interrupted"
              ? "Recovery dispatched."
              : "Watchdog state reset; the thread was not interrupted.",
        };
      }
      case "reset_circuit": {
        resetState(state, nowMs);
        yield* resolveLaneInbox({
          threadId,
          kinds: ["watchdog_circuit_open", "watchdog_confirmation"],
        });
        yield* syncLane(state, shell, "reset_circuit");
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "circuit_reset",
          faultKind: null,
          fingerprint: null,
          message: "Circuit reset manually",
        });
        yield* persistState();
        return { ok: true, target: toTargetSnapshot(state), message: "Circuit reset." };
      }
      case "mute": {
        const minutes = input.durationMinutes === undefined ? 60 : Number(input.durationMinutes);
        state.mutedUntilMs = nowMs + minutes * 60_000;
        state.healthStatus = "muted";
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "mute",
          faultKind: state.faultKind,
          fingerprint: state.lastErrorFingerprint,
          message: `Muted for ${minutes} minutes`,
        });
        yield* syncLane(state, shell, "mute");
        yield* persistState();
        return {
          ok: true,
          target: toTargetSnapshot(state),
          message: `Muted for ${minutes} minutes.`,
        };
      }
      case "unmute": {
        state.mutedUntilMs = null;
        state.healthStatus = state.circuitState === "open" ? "circuit_open" : "healthy";
        yield* appendLog({
          threadId,
          targetKind: state.targetKind,
          action: "unmute",
          faultKind: state.faultKind,
          fingerprint: state.lastErrorFingerprint,
          message: "Unmuted",
        });
        yield* syncLane(state, shell, "unmute");
        yield* persistState();
        return { ok: true, target: toTargetSnapshot(state), message: "Unmuted." };
      }
    }
  });

  // Untraced: runs for every domain event and returns immediately for most of them.
  const handleDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    // Synchronous filter first: streaming deltas are the overwhelming majority of events, and none
    // of them may costs a settings read or a SQLite query.
    const relevant =
      (event.type === "message.updated" &&
        event.payload.role === "user" &&
        !event.payload.streaming) ||
      (event.type === "turn-item.updated" && event.payload.type === "compaction") ||
      (event.type === "run.updated" && event.payload.status === "completed");
    if (!relevant) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled) return;
    const isBot = settings.botThreadId === event.threadId;
    const isLane = isBotLaneThreadId(event.threadId);
    if (isLane && (yield* laneTargetShellFor(event.threadId, settings)) === null) return;
    const isTarget = isBot || isLane || targets.has(event.threadId);
    if (!isTarget && !isBot) {
      // Only supervised threads and the Bot itself participate in compaction flushing.
      const shell = yield* projections
        .getThreadShell(event.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || !isSupervisedThread(shell, settings)) return;
    }
    // A lane's own compaction flushes the lane file of the thread it supervises.
    const flushTargetId = isLane ? laneTargetOf(event.threadId) : event.threadId;
    const targetKind = isBot ? "bot_router" : isLane ? "supervision_lane" : "supervised_thread";

    if (event.type === "message.updated") {
      const message = event.payload;
      if (message.createdBy === "user" && message.notification === undefined) {
        yield* resetTarget(event.threadId);
        // A person stepping in resolves the decisions the watchdog surfaced for this thread.
        yield* resolveLaneInbox({
          threadId: event.threadId,
          kinds: ["watchdog_circuit_open", "watchdog_confirmation"],
        });
      }
      if (isCompactionCommandMessage(message)) {
        const result = yield* laneStore
          .flushBeforeCompaction(flushTargetId, "manual_compaction")
          .pipe(Effect.orElseSucceed(() => null));
        if (result !== null) {
          yield* appendLog({
            threadId: event.threadId,
            targetKind,
            action: "pre_compaction_flush",
            faultKind: null,
            fingerprint: null,
            message: "Flushed lane state before /compact",
          });
        }
      }
      return;
    }
    if (event.type === "turn-item.updated" && event.payload.type === "compaction") {
      const result = yield* laneStore
        .flushBeforeCompaction(flushTargetId, "provider_compaction")
        .pipe(Effect.orElseSucceed(() => null));
      if (result !== null) {
        yield* appendLog({
          threadId: event.threadId,
          targetKind,
          action: "pre_compaction_flush",
          faultKind: null,
          fingerprint: null,
          message: "Flushed lane state after a compaction turn item",
        });
      }
      return;
    }
    if (event.type === "run.updated" && event.payload.status === "completed") {
      yield* resetTarget(event.threadId);
    }
  });

  const start: BotWatchdogService["Service"]["start"] = Effect.fn("BotWatchdogService.start")(
    function* () {
      yield* loadState();
      yield* forkParked(
        Effect.gen(function* () {
          if (yield* backgroundPolicy.shouldRunHostWork) {
            yield* probeOnce().pipe(Effect.ignore);
          }
          return yield* Effect.forever(
            Effect.gen(function* () {
              yield* Effect.sleep(WATCHDOG_TIER1_INTERVAL);
              if (!(yield* backgroundPolicy.shouldRunHostWork)) return;
              yield* probeOnce().pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Bot watchdog probe failed", { cause }),
                ),
              );
            }),
          );
        }),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) => handleDomainEvent(event)).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot watchdog domain event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return BotWatchdogService.of({
    start,
    probeOnce,
    handleThreadMilestone,
    getSnapshot,
    performAction,
    isCircuitOpen,
    isMuted,
  });
});

export const layer = Layer.effect(BotWatchdogService, make);
