import {
  latestExecutedRun,
  latestRootProviderFailure,
  latestRootProviderFailureItem,
  latestUnheldRun,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
  usageLimitNoticeResetAt,
} from "@t3tools/shared/orchestrationV2ThreadError";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES, type ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  latestProviderTurnForAttempt,
  ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
  SKILL_REQUIRES_NEW_TURN_CODE,
  OrchestrationV2DispatchCommandError,
  orchestrationV2RunWorkStartedAt,
  WORKSPACE_MISSING_ERROR_CODE,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentLabel,
  getProviderOptionStatedValue,
  resolveSelectableModel,
  withLegacyUltracodeEffort,
} from "@t3tools/shared/model";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadRunSummary,
  type ThreadRuntimeSummary,
  type ThreadStructure,
  type ThreadStructureRuntime,
  type ThreadStructureTurnItem,
} from "./models.ts";
import { commandDisplayText } from "../work-log/commandLabel.ts";
import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";
import { mSource, msg, plural, part, type Msg } from "gt-i18n";
import { markedTextEnglish } from "../errors/translatable.ts";
import type { M } from "gt-i18n";

const ACTIVITY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const INTERRUPTIBLE_RUN_STATUSES = new Set(["preparing", "starting", "running"]);
// Preparing runs show their workspace setup instead.
const PROVIDER_STARTING_RUN_STATUSES = new Set(["starting", "running"]);
const LIVE_PROVIDER_SESSION_STATUSES = new Set(["ready", "running", "waiting"]);

/** The startup a send to this instance waits on, or null when its session is live and idle. */
export function pendingProviderStartup(
  projection: Pick<ThreadStructure, "thread" | "providerSessions"> | null,
  instanceId: ProviderInstanceId,
): { readonly phase: string | undefined } | null {
  const session = projection?.providerSessions.findLast(
    (candidate) => candidate.providerInstanceId === instanceId,
  );
  const phase = projection === null ? undefined : startupPhaseFor(projection, session);
  return phase !== undefined || sessionNeedsLaunch(session) ? { phase } : null;
}

function sessionNeedsLaunch(session: Pick<OrchestrationV2ProviderSession, "status"> | undefined) {
  return session === undefined || !LIVE_PROVIDER_SESSION_STATUSES.has(session.status);
}

const EMPTY_EXTENSION_STATUSES: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]> =
  [];

/** Only the selected provider's current session can supply transient extension status. */
export function deriveProviderExtensionStatuses(
  projection:
    | (Pick<ThreadStructure, "thread"> & {
        readonly providerThreads: ReadonlyArray<
          Pick<
            ThreadStructure["providerThreads"][number],
            "id" | "providerSessionId" | "providerInstanceId"
          >
        >;
        readonly providerSessions: ReadonlyArray<
          Pick<
            OrchestrationV2ProviderSession,
            "id" | "providerInstanceId" | "status" | "extensionStatuses"
          >
        >;
      })
    | null,
) {
  if (projection === null) return EMPTY_EXTENSION_STATUSES;
  const instanceId = projection.thread.modelSelection.instanceId;
  const activeThread = projection.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  if (activeThread !== undefined && activeThread.providerInstanceId !== instanceId)
    return EMPTY_EXTENSION_STATUSES;
  const session = projection.providerSessions.findLast(
    (session) =>
      session.providerInstanceId === instanceId &&
      (activeThread === undefined || session.id === activeThread.providerSessionId),
  );
  return session === undefined || session.status === "stopped"
    ? EMPTY_EXTENSION_STATUSES
    : (session.extensionStatuses ?? EMPTY_EXTENSION_STATUSES);
}

function latestMatchingRun(
  projection: ThreadStructure,
  predicate: (run: OrchestrationV2ThreadProjection["runs"][number]) => boolean,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  return projection.runs.reduce<OrchestrationV2ThreadProjection["runs"][number] | null>(
    (latest, candidate) =>
      predicate(candidate) && (latest === null || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    null,
  );
}

// Phases a provider can report while it prepares a turn; an unknown one keeps the plain label.
function providerStartingPhase(phase: string | undefined, provider: string) {
  switch (phase) {
    case "plugins":
      return msg`Loading ${{ provider }} plugins`;
    case "mcp":
      return msg`Starting ${{ provider }} MCP servers`;
    case "hooks":
      return msg`Loading ${{ provider }} hooks`;
    case "skills":
      return msg`Loading ${{ provider }} rules and skills`;
    case "resume":
      return msg`Resuming ${{ provider }} session`;
    case "connecting":
      return msg`Connecting to ${{ provider }}`;
    default:
      return msg`Starting ${{ provider }}`;
  }
}

/** The instances a client knows, so a run names its provider before the provider session exists. */
export type ProviderDrivers = ReadonlyArray<
  Pick<ServerProvider, "instanceId" | "driver" | "displayName">
>;

/** A provider that has not produced output yet: its logo, and the step it reports. */
export function presentProviderStarting(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind | undefined;
  readonly displayName?: string | undefined;
  readonly phase?: string | undefined;
}): Pick<
  ThreadRunSummary,
  "providerStartingLabel" | "providerStartingLabelMsg" | "providerStarting"
> {
  const name =
    input.displayName?.trim() ||
    (input.driver === undefined ? undefined : PROVIDER_DISPLAY_NAMES[input.driver]);
  const label =
    name === undefined
      ? msg({ context: "a provider is launching" })`Starting`
      : providerStartingPhase(input.phase, name);
  return {
    providerStartingLabel: markedTextEnglish([label]),
    providerStartingLabelMsg: label,
    ...(input.driver === undefined
      ? {}
      : { providerStarting: { instanceId: input.instanceId, driver: input.driver } }),
  };
}

// A session shared by several threads names the one thread its phase describes.
function startupPhaseFor(
  projection: Pick<ThreadStructure, "thread">,
  session: OrchestrationV2ProviderSession | undefined,
) {
  return session?.startupPhaseThreadId === undefined ||
    session.startupPhaseThreadId === projection.thread.id
    ? session?.startupPhase
    : undefined;
}

function providerStarting(
  run: OrchestrationV2ThreadProjection["runs"][number],
  session: OrchestrationV2ProviderSession | undefined,
  phase: string | undefined,
  providers: ProviderDrivers | undefined,
) {
  const provider = providers?.find((candidate) => candidate.instanceId === run.providerInstanceId);
  return presentProviderStarting({
    instanceId: run.providerInstanceId,
    driver: session?.driver ?? provider?.driver,
    displayName: provider?.displayName,
    phase,
  });
}

// A phase only describes a run that has not answered yet.
function runHasProviderOutput(projection: ThreadStructure, runId: RunId) {
  return projection.turnItems.some(
    (item) => item.runId === runId && item.providerTurnId !== null && item.type !== "user_message",
  );
}

function summarizeThreadRun(
  projection: ThreadStructure,
  run: OrchestrationV2ThreadProjection["runs"][number],
  providers?: ProviderDrivers,
): ThreadRunSummary {
  const turnStatus = ACTIVITY_RUN_STATUSES.has(run.status)
    ? latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status
    : undefined;
  const session = projection.providerSessions.findLast(
    (candidate) => candidate.providerInstanceId === run.providerInstanceId,
  );
  const phase = startupPhaseFor(projection, session);
  return {
    runId: run.id,
    status: run.status,
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
    assistantMessageId:
      projection.messages.findLast(
        (message) => message.runId === run.id && message.role === "assistant",
      )?.id ?? null,
    // A run counts as running before its provider opens, which can take minutes. A live
    // session reaches its turn at once unless it reports a slow step, and some providers
    // keep reporting that step after their turn opens, until the first output.
    ...(turnStatus === undefined
      ? PROVIDER_STARTING_RUN_STATUSES.has(run.status) &&
        (phase !== undefined || sessionNeedsLaunch(session))
        ? providerStarting(run, session, phase, providers)
        : {}
      : turnStatus === "pending" || turnStatus === "running"
        ? phase === undefined || runHasProviderOutput(projection, run.id)
          ? {}
          : providerStarting(run, session, phase, providers)
        : { turnEnded: true }),
    ...(run.sourcePlanRef === undefined ? {} : { sourcePlanRef: run.sourcePlanRef }),
  };
}

function presentedUsageLimitRun(
  projection: ThreadStructure,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  const providerSession = projection.providerSessions.findLast(
    (session) => session.providerInstanceId === projection.thread.providerInstanceId,
  );
  return usageLimitRunPresentedAsLatest(
    projection.runs,
    projection.turnItems,
    providerSession?.lastError ?? null,
  );
}

function presentedLatestRun(
  projection: ThreadStructure,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  return presentedUsageLimitRun(projection) ?? latestUnheldRun(projection.runs);
}

export function deriveLatestThreadRun(projection: ThreadStructure): ThreadRunSummary | null {
  const run = presentedLatestRun(projection);
  return run === null ? null : summarizeThreadRun(projection, run);
}

export function deriveThreadActivityRun(
  projection: ThreadStructure,
  providers?: ProviderDrivers,
): ThreadRunSummary | null {
  const run =
    latestMatchingRun(projection, (candidate) => ACTIVITY_RUN_STATUSES.has(candidate.status)) ??
    presentedLatestRun(projection);
  return run === null ? null : summarizeThreadRun(projection, run, providers);
}

/**
 * Provider-native subagent threads never get app runs: their work is a runless
 * root turn whose status follows the subagent.
 */
export function deriveRunlessWorkStartedAt(projection: ThreadStructure): string | null {
  const status = deriveProviderSubagentStatus(projection);
  return status !== null && isOrchestrationV2WorkActive(status.status) ? status.startedAt : null;
}

export interface ProviderSubagentStatus {
  readonly status: OrchestrationV2ExecutionNode["status"];
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export function deriveProviderSubagentStatus(
  projection: ThreadStructure,
): ProviderSubagentStatus | null {
  if (!isProviderNativeSubagentThread(projection.thread)) return null;
  const node = projection.nodes.findLast(
    (candidate) => candidate.kind === "root_turn" && candidate.runId === null,
  );
  if (node === undefined) return null;
  return {
    status: node.status,
    startedAt: node.startedAt === null ? null : DateTime.formatIso(node.startedAt),
    completedAt: node.completedAt === null ? null : DateTime.formatIso(node.completedAt),
  };
}

export function deriveReportedModelSelection(
  projection: Pick<ThreadStructure, "thread" | "providerThreads">,
): ModelSelection | null {
  const providerThread = projection.providerThreads.find(
    (candidate) =>
      candidate.id === projection.thread.activeProviderThreadId &&
      candidate.providerInstanceId === projection.thread.modelSelection.instanceId,
  );
  return providerThread?.nativeMetadata?.modelSelection ?? null;
}

export const REASONING_EFFORT_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
  "thinking",
];

export function formatModelSelectionEffort(
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel> = [],
  reportedSelection?: ModelSelection | null,
): string | null {
  const caps = models.find((model) => model.slug === selection.model)?.capabilities;
  if (!caps) return null;
  const options = withLegacyUltracodeEffort(caps.optionDescriptors, selection.options);
  const current = options ? { ...selection, options } : selection;
  const selectDescriptors = (caps.optionDescriptors ?? []).filter(
    (candidate) => candidate.type === "select",
  );
  const reasoningDescriptors = [
    ...selectDescriptors.filter((candidate) => candidate.role === "reasoning"),
    ...REASONING_EFFORT_OPTION_IDS.flatMap((id) => {
      const descriptor = selectDescriptors.find(
        (candidate) => candidate.id === id && candidate.role !== "reasoning",
      );
      return descriptor ? [descriptor] : [];
    }),
  ];
  for (const descriptor of reasoningDescriptors) {
    const value = getProviderOptionStatedValue(descriptor.id, current, reportedSelection);
    if (value === undefined && descriptor.id !== "variant") continue;
    if (typeof value === "boolean") continue;
    // Bypass picker normalization so an obsolete choice cannot become a catalog default.
    const label = getProviderOptionCurrentLabel(
      { ...descriptor, currentValue: value },
      current,
      reportedSelection,
    );
    if (label) return label;
  }
  return null;
}

/** A reported model the picker catalog does not know, such as `claude-opus-5[1m]`, keeps its raw effort. */
export function formatSubagentEffort(input: {
  readonly modelSlug: string | null;
  readonly modelSelection: ModelSelection | undefined;
  readonly provider: Pick<ServerProvider, "driver" | "models"> | undefined;
}): string | null {
  const { modelSlug, modelSelection: selection, provider } = input;
  if (!provider || !selection || !modelSlug) return null;
  const selectionSlug =
    resolveSelectableModel(provider.driver, selection.model, provider.models) ??
    selection.model.trim();
  if (selectionSlug !== modelSlug) return null;
  if (provider.models.some((model) => model.slug === modelSlug)) {
    return formatModelSelectionEffort({ ...selection, model: modelSlug }, provider.models);
  }
  return formatSelectedEffort(selection);
}

/** Show only an explicit effort. Keep its saved value when the catalog has no label for it. */
export function formatSelectedEffort(
  selection: ModelSelection | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> = [],
): string | null {
  const ids = [
    ...descriptors.flatMap((descriptor) =>
      descriptor.type === "select" && descriptor.role === "reasoning" ? [descriptor.id] : [],
    ),
    ...REASONING_EFFORT_OPTION_IDS,
  ];
  for (const id of ids) {
    const value = getModelSelectionStringOptionValue(selection, id);
    if (!value || value === DEFAULT_VARIANT_CHOICE_ID) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === id);
    return descriptor?.type === "select"
      ? (descriptor.options.find((option) => option.id === value)?.label ?? value)
      : value;
  }
  return null;
}

const SUBAGENT_STATUS_LABELS: Record<OrchestrationV2ExecutionNode["status"], string> = {
  idle: msg("Idle"),
  pending: msg("Working"),
  running: msg("Working"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  interrupted: msg("Interrupted"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Cancelled"),
};

export function formatProviderSubagentStatus(
  status: ProviderSubagentStatus | null,
  nowMs: number,
  resolve: M = mSource,
): string {
  if (status === null) return resolve(msg("Starting"));
  const label = resolve(SUBAGENT_STATUS_LABELS[status.status]);
  const live = isOrchestrationV2WorkActive(status.status);
  if (!live && status.status !== "completed") return label;
  const start = status.startedAt === null ? Number.NaN : Date.parse(status.startedAt);
  const end = live
    ? nowMs
    : status.completedAt === null
      ? Number.NaN
      : Date.parse(status.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return label;
  const elapsed = formatDuration(
    Math.max(1_000, Math.floor((end - start) / 1_000) * 1_000),
    resolve,
  );
  return live
    ? resolve(msg`${{ label }} ${{ elapsed }}`)
    : resolve(msg`${{ label }} in ${{ elapsed }}`);
}

/** The run a manual continuation resumes; the server holds the queue until it does. */
export function deriveResumableRunId(
  projection: Pick<
    ThreadStructure,
    "runs" | "turnItems" | "attempts" | "providerTurns" | "providerThreads" | "providerSessions"
  >,
  runtime: Pick<ThreadStructureRuntime, "lastErrorClass"> | null,
): RunId | null {
  const run = latestExecutedRun(projection.runs);
  const failure = latestRootProviderFailure(run, projection.turnItems);
  const resumable =
    run?.status === "interrupted" ||
    (run?.status === "failed" &&
      ((runtime?.lastErrorClass === "usage_limit" && failure?.class === "usage_limit") ||
        // The provider never saw the message; once the folder is restored or moved, resend it.
        failure?.code === WORKSPACE_MISSING_ERROR_CODE));
  if (!resumable) return null;
  // Without native resume the server can only resend a message the provider never received.
  if (
    runProviderSession(projection, run)?.capabilities.turns.supportsNativeResume === false &&
    unsentManualContinuationSource({ manualContinuationOfRunId: run.id }, projection) === undefined
  ) {
    return null;
  }
  return run.id;
}

function runProviderSession(
  projection: Pick<ThreadStructure, "providerThreads" | "providerSessions">,
  run: ThreadStructure["runs"][number],
) {
  const sessionId = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  )?.providerSessionId;
  return sessionId == null
    ? projection.providerSessions.findLast(
        (session) => session.providerInstanceId === run.providerInstanceId,
      )
    : projection.providerSessions.find((session) => session.id === sessionId);
}

/**
 * Whether Resume can start: the run's continuation, else the held queue. The server refuses that
 * continuation while any request is pending, so the queue must not be released in its place.
 */
export function canResumeThread(
  projection: Pick<ThreadStructure, "runtimeRequests">,
  resumableRunId: RunId | null,
  queueHeld: boolean,
): boolean {
  if (resumableRunId === null) return queueHeld;
  return !projection.runtimeRequests.some((request) => request.status === "pending");
}

export function deriveThreadRuntime(
  projection: ThreadStructure & Pick<OrchestrationV2ThreadProjection, "updatedAt">,
): ThreadRuntimeSummary | null {
  const runtime = deriveThreadStructureRuntime(projection);
  return runtime === null
    ? null
    : { ...runtime, updatedAt: DateTime.formatIso(projection.updatedAt) };
}

/** The runtime summary a thread's structure determines: all of it but `updatedAt`. */
export function deriveThreadStructureRuntime(
  projection: ThreadStructure,
): ThreadStructureRuntime | null {
  const providerSession = projection.providerSessions.findLast(
    (session) => session.providerInstanceId === projection.thread.providerInstanceId,
  );
  const sessionError = providerSession?.lastError ?? null;
  const usageLimitedRun = usageLimitRunPresentedAsLatest(
    projection.runs,
    projection.turnItems,
    sessionError,
  );
  const latestRunProjection = usageLimitedRun ?? latestUnheldRun(projection.runs);
  const liveActivityRun = latestMatchingRun(projection, (run) =>
    ACTIVITY_RUN_STATUSES.has(run.status),
  );
  const backgroundWorkHoldsRun = backgroundWorkHoldsCompletion(
    derivePendingBackgroundWork({
      latestRun: latestRunProjection,
      providerThreads: projection.providerThreads,
      turnItems: projection.turnItems,
      activeProviderThreadId: projection.thread.activeProviderThreadId,
      runs: projection.runs,
      pullRequests: projection.thread.pullRequests,
    }),
  );
  // A pull request watch can hold a thread that never ran.
  if (latestRunProjection === null && !backgroundWorkHoldsRun) return null;
  const activeRunId =
    latestMatchingRun(projection, (run) => INTERRUPTIBLE_RUN_STATUSES.has(run.status))?.id ?? null;
  const failureItem = latestRootProviderFailureItem(latestRunProjection, projection.turnItems);
  const activityStatus = (liveActivityRun ?? latestRunProjection)?.status ?? "idle";
  return {
    status: usageLimitedRun
      ? "failed"
      : backgroundWorkHoldsRun && latestRunProjection?.status !== "failed"
        ? "idle"
        : activityStatus,
    activeRunId,
    activityStartedAt:
      liveActivityRun === null
        ? null
        : DateTime.formatIso(orchestrationV2RunWorkStartedAt(liveActivityRun)),
    providerInstanceId: projection.thread.providerInstanceId,
    providerName: providerSession?.driver ?? null,
    ...threadErrorSummary(failureItem?.failure ?? null, sessionError),
    lastErrorSource: threadErrorSource(failureItem, sessionError, projection),
  };
}

const isoOrEmpty = (at: DateTime.Utc | null) => (at === null ? "" : DateTime.formatIso(at));

/**
 * A session error belongs to the latest ended run, as that run's failure when the text matches.
 * Session timestamps are not used: providers rewrite them on unrelated updates.
 */
function threadErrorSource(
  failureItem: ReturnType<typeof latestRootProviderFailureItem>,
  sessionError: string | null,
  projection: Pick<ThreadStructure, "runs" | "turnItems">,
): string | null {
  const itemSource = (item: NonNullable<typeof failureItem>) =>
    `${item.id}@${isoOrEmpty(item.completedAt)}`;
  if (
    failureItem !== null &&
    (sessionError === null || sessionError === failureItem.failure.message)
  ) {
    return itemSource(failureItem);
  }
  if (sessionError === null) return null;
  let ended: ThreadStructure["runs"][number] | null = null;
  for (const run of projection.runs) {
    if (run.status !== "failed" && run.status !== "completed") continue;
    if (ended === null || run.ordinal > ended.ordinal) ended = run;
  }
  if (ended === null) return null;
  const endedFailure =
    failureItem?.runId === ended.id
      ? failureItem
      : latestRootProviderFailureItem(ended, projection.turnItems);
  return endedFailure?.failure.message === sessionError
    ? itemSource(endedFailure)
    : `${ended.id}@${isoOrEmpty(ended.completedAt)}`;
}

export interface UsageLimitNoticeRows {
  readonly itemIds: ReadonlySet<ThreadStructureTurnItem["id"]>;
  /** Hidden only when its text reads as the provider's limit message; see PROVIDER_LIMIT_NOTICE. */
  readonly providerNoticeItemId: ThreadStructureTurnItem["id"] | null;
}

// Claude Code's own limit messages, such as "You've hit your 5-hour limit · resets 7:10am".
const PROVIDER_LIMIT_NOTICE =
  /^(?:You[’']ve hit your (?:(?:5-hour|session|weekly|usage) )?limit|You[’']re out of extra usage|Claude AI usage limit reached)(?: · resets (?:[1-9]|1[0-2])(?::[0-5]\d)?(?:am|pm)(?: \([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*\))?)?\.?$/i;

/**
 * The timeline rows that repeat a usage-limit pause while its recovery notice shows: the run's
 * limit failure, Claude's pause notices, and the provider's own limit message. They return to
 * history once another run executes.
 */
export function deriveUsageLimitNoticeRows(
  projection: ThreadStructure,
): UsageLimitNoticeRows | null {
  const runtime = deriveThreadStructureRuntime(projection);
  if (runtime?.status !== "failed" || runtime.lastErrorClass !== "usage_limit") {
    return null;
  }
  const run = presentedLatestRun(projection);
  if (run === null) return null;
  const failure = latestRootProviderFailure(run, projection.turnItems);
  const itemIds = new Set<ThreadStructureTurnItem["id"]>();
  let failedProviderTurnId: ThreadStructureTurnItem["providerTurnId"] = null;
  for (const item of projection.turnItems) {
    if (item.runId !== run.id) continue;
    if (
      item.type === "error" &&
      item.status === "failed" &&
      item.nodeId === run.rootNodeId &&
      item.failure.class === "usage_limit"
    ) {
      itemIds.add(item.id);
      if (item.failure === failure) failedProviderTurnId = item.providerTurnId;
    }
  }
  let providerNotice: ThreadStructureTurnItem | null = null;
  if (failedProviderTurnId !== null) {
    for (const item of projection.turnItems) {
      if (item.runId !== run.id || item.providerTurnId !== failedProviderTurnId) continue;
      if (
        item.type === "system_notice" &&
        item.nodeId === run.rootNodeId &&
        item.parentItemId === null &&
        item.nativeItemRef?.driver === "claudeAgent" &&
        item.nativeItemRef.nativeId?.startsWith(`usage-limit:${failedProviderTurnId}:`) === true
      ) {
        itemIds.add(item.id);
      }
      if (
        item.type === "assistant_message" &&
        item.parentItemId === null &&
        (providerNotice === null || item.ordinal > providerNotice.ordinal)
      ) {
        providerNotice = item;
      }
    }
  }
  return { itemIds, providerNoticeItemId: providerNotice?.id ?? null };
}

export function withoutUsageLimitNoticeRows<
  Row extends OrchestrationV2ThreadProjection["visibleTurnItems"][number],
>(rows: ReadonlyArray<Row>, notice: UsageLimitNoticeRows | null): ReadonlyArray<Row> {
  if (notice === null) return rows;
  const hidden = ({ item }: Row) =>
    notice.itemIds.has(item.id) ||
    (item.id === notice.providerNoticeItemId &&
      item.type === "assistant_message" &&
      PROVIDER_LIMIT_NOTICE.test(item.text.trim()));
  return rows.some(hidden) ? rows.filter((row) => !hidden(row)) : rows;
}

/** Whether a usage-limit recovery holds the thread's snooze, so its notice offers Wake now. */
export function limitRecoveryOwnsSnooze(input: {
  readonly runId: RunId | null | undefined;
  readonly resetAt: string | null | undefined;
  readonly recovery: OrchestrationV2LimitRecovery | null | undefined;
  readonly snoozedUntil: string | null | undefined;
}): boolean {
  const { runId, resetAt, recovery, snoozedUntil } = input;
  return (
    recovery?.snooze === true &&
    runId != null &&
    recovery.runId === runId &&
    resetAt != null &&
    recovery.resetAt === resetAt &&
    snoozedUntil != null &&
    Date.parse(snoozedUntil) === Date.parse(resetAt)
  );
}

export function threadLimitNoticeResetAt(thread: EnvironmentThreadShell, nowMs: number) {
  return usageLimitNoticeResetAt({
    runId: thread.latestRun?.runId,
    resetAt: thread.runtime?.usageLimitResetAt,
    stoppedAtMs: Date.parse(
      thread.latestRun?.completedAt ?? thread.latestRun?.requestedAt ?? thread.updatedAt,
    ),
    recovery: thread.limitRecovery,
    snoozedUntilMs: thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : null,
    nowMs,
  });
}

export function threadLimitRecoveryOwnsSnooze(
  thread: EnvironmentThreadShell,
  nowMs: number,
): boolean {
  return (
    thread.runtime?.status === "failed" &&
    thread.runtime.lastErrorClass === "usage_limit" &&
    limitRecoveryOwnsSnooze({
      runId: thread.latestRun?.runId,
      resetAt: threadLimitNoticeResetAt(thread, nowMs),
      recovery: thread.limitRecovery,
      snoozedUntil: thread.snoozedUntil,
    })
  );
}

export function threadRuntimeHasInterruptibleRun(
  runtime: ThreadStructureRuntime | null | undefined,
): boolean {
  return (
    threadRuntimeIsActive(runtime) &&
    runtime?.activeRunId !== null &&
    runtime?.activeRunId !== undefined
  );
}

type BackgroundWorkKind = OrchestrationV2PendingBackgroundTask["kind"];

const BACKGROUND_WORK_KINDS: Record<
  BackgroundWorkKind,
  {
    readonly order: number;
    readonly singular: string;
    readonly count: (values: { count: number }) => string | Msg;
  }
> = {
  subagent: {
    order: 0,
    singular: msg("subagent"),
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} subagent`,
          other: part`${{ count }} subagents`,
        },
      )}`,
  },
  command: {
    order: 1,
    singular: msg("command"),
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} command`,
          other: part`${{ count }} commands`,
        },
      )}`,
  },
  monitor: {
    order: 2,
    singular: msg("monitor"),
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} monitor`,
          other: part`${{ count }} monitors`,
        },
      )}`,
  },
  background_task: {
    order: 3,
    singular: msg("background task"),
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} background task`,
          other: part`${{ count }} background tasks`,
        },
      )}`,
  },
};

export interface RunStopPresentation {
  /** `unresponsive`: the provider did not confirm the stop in time, so Force stop is offered. */
  readonly state: "stopping" | "unresponsive";
  readonly runId: ThreadStructure["runs"][number]["id"];
  readonly requestedAt: string;
  /** The run already ended; the Stop targeted its background work. */
  readonly background: boolean;
}

/**
 * A Stop the provider has not finished yet. It stays `stopping` while the agent winds down,
 * since some providers confirm the request before the turn actually ends. On a run that
 * already ended, only an unanswered Stop of its background work counts.
 */
export function presentRunStop(
  projection: Pick<ThreadStructure, "runs" | "turnItems">,
): RunStopPresentation | null {
  let active: ThreadStructure["runs"][number] | null = null;
  let latest: ThreadStructure["runs"][number] | null = null;
  for (const candidate of projection.runs) {
    // Queued follow-ups never ran, so they hold no Stop of their own.
    if (candidate.status !== "queued" && candidate.ordinal > (latest?.ordinal ?? -1))
      latest = candidate;
    if (
      INTERRUPTIBLE_RUN_STATUSES.has(candidate.status) &&
      candidate.ordinal > (active?.ordinal ?? -1)
    )
      active = candidate;
  }
  const run = active ?? latest;
  if (run === null) return null;
  let request:
    | Extract<ThreadStructure["turnItems"][number], { type: "run_interrupt_request" }>
    | undefined;
  for (const item of projection.turnItems) {
    if (item.runId !== run.id || item.status === "cancelled") continue;
    if (item.type === "run_interrupt_result") return null;
    if (item.type === "run_interrupt_request") request = item;
  }
  if (request === undefined || (active === null && request.unresponsiveAt === undefined))
    return null;
  return {
    state: request.unresponsiveAt === undefined ? "stopping" : "unresponsive",
    runId: run.id,
    requestedAt: DateTime.formatIso(request.startedAt ?? request.updatedAt),
    background: active === null,
  };
}

export interface PendingBackgroundWorkItem {
  readonly taskId: string;
  readonly kind: BackgroundWorkKind;
  readonly label: string;
  readonly childThreadId: ThreadId | undefined;
  /** Only the user can finish it, such as unlocking a phone; listed first. */
  readonly needsUserAction: boolean;
}

export interface PendingBackgroundWorkPresentation {
  readonly title: string;
  readonly items: ReadonlyArray<PendingBackgroundWorkItem>;
  readonly waiting: boolean;
}

function joinWithAnd(parts: ReadonlyArray<string>, resolve: M): string {
  if (parts.length <= 1) return parts.join("");
  const items = parts
    .slice(0, -1)
    .reduceRight((rest, first) =>
      resolve(
        msg({ context: "an item followed by the rest of a list" })`${{ first }}, ${{ rest }}`,
      ),
    );
  return resolve(msg`${{ items }} and ${{ last: parts.at(-1)! }}`);
}

export function compactBackgroundWorkLabels<Label>(
  items: ReadonlyArray<{
    readonly taskId: string;
    readonly kind: BackgroundWorkKind;
    readonly label: Label;
  }>,
  resolve: M = mSource,
) {
  if (items.length < 2) return items;

  const watches = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== "monitor" || !isPullRequestWatchTask(item)) continue;
    const reference = /#\d+$/u.exec(item.taskId)?.[0];
    if (reference !== undefined) watches.set(item.taskId, reference);
  }
  if (watches.size < 2) return items;

  const numbers = [...watches.values()];
  const references =
    new Set(numbers).size === numbers.length
      ? numbers
      : [...watches.keys()].map((taskId) => taskId.slice(taskId.indexOf(":") + 1));
  const list = joinWithAnd(references, resolve);
  const label = resolve(msg`Watching pull requests ${{ references: list }}`);
  const first = watches.keys().next().value;
  return items.flatMap<{ readonly taskId: string; readonly label: Label | string }>((item) => {
    if (item.taskId === first) return [{ taskId: item.taskId, label }];
    return watches.has(item.taskId) ? [] : [item];
  });
}

// The Claude adapter forces a stuck query closed after 10 seconds.
export const BACKGROUND_WORK_STOP_RETRY_AFTER_MS = 10_000;

export interface BackgroundWorkStopRequest {
  readonly threadKey: string;
  readonly taskIds: ReadonlyArray<string>;
  readonly retryAt: number | null;
}

/** Acceptance does not end the tasks, so an accepted Stop stays pending while they are listed. */
export function isBackgroundWorkStopPending(
  request: BackgroundWorkStopRequest | null,
  threadKey: string,
  tasks: ReadonlyArray<Pick<OrchestrationV2PendingBackgroundTask, "taskId">>,
  retryExpired: boolean,
): boolean {
  if (request === null || request.threadKey !== threadKey || retryExpired) return false;
  return request.retryAt === null || tasks.some((task) => request.taskIds.includes(task.taskId));
}

// Excludes `waiting`: that is post-terminal checkpoint drain, so its agent turn is over.
const LIVE_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running"]);

/**
 * The shell's background work, or null while only the loaded detail can tell: the shell tracks
 * work outside the history window but suppresses the roster during a live run.
 */
export function shellPendingBackgroundTasks(
  shell: Pick<EnvironmentThreadShell, "pendingBackgroundTasks" | "runtime"> | null,
) {
  return shell !== null && shell.runtime?.activeRunId == null && shell.runtime?.status !== "queued"
    ? shell.pendingBackgroundTasks
    : null;
}

/**
 * Background work the provider still runs after an earlier run ended. It
 * stays listed while a later run is live; that live run's own items are its
 * foreground work, so they never count as background. The provider roster is
 * not run-tied, so it drops entries naming a live run's item by native id.
 */
export function deriveThreadPendingBackgroundTasks(
  projection: ThreadStructure | null,
  shell: Pick<EnvironmentThreadShell, "pendingBackgroundTasks" | "runtime"> | null = null,
) {
  const tracked = shellPendingBackgroundTasks(shell);
  if (tracked !== null) return tracked;
  if (projection === null) return [];
  const sessionError =
    projection.providerSessions.findLast(
      (session) => session.providerInstanceId === projection.thread.providerInstanceId,
    )?.lastError ?? null;
  const liveRunIds = new Set(
    projection.runs.filter((run) => LIVE_RUN_STATUSES.has(run.status)).map((run) => run.id),
  );
  const foregroundTaskIds = new Set<string>();
  for (const item of projection.turnItems) {
    if (item.runId === null || !liveRunIds.has(item.runId)) continue;
    if (item.nativeItemRef?.nativeId) foregroundTaskIds.add(item.nativeItemRef.nativeId);
  }
  const latestRun =
    usageLimitRunPresentedAsLatest(projection.runs, projection.turnItems, sessionError) ??
    latestUnheldRun(projection.runs.filter((run) => !liveRunIds.has(run.id)));
  return derivePendingBackgroundWork({
    latestRun,
    providerThreads: projection.providerThreads.map((thread) => ({
      ...thread,
      pendingBackgroundTasks: thread.pendingBackgroundTasks?.filter(
        (task) => !foregroundTaskIds.has(task.taskId),
      ),
    })),
    turnItems: projection.turnItems.filter(
      (item) => item.runId === null || !liveRunIds.has(item.runId),
    ),
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    hasActiveRun: false,
    runs: projection.runs,
    pullRequests: projection.thread.pullRequests,
  });
}

const noBackgroundWorkItems = (): ThreadStructure["turnItems"] => [];

// Each client's activity line and details choose their last match differently, so this keeps
// every row any of them can match, in projection order.
export function makeBackgroundWorkTurnItemsSelector(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) {
  if (tasks.length === 0) return noBackgroundWorkItems;
  const itemKeys = new Set<string>();
  const subagentIds = new Set<string>();
  for (const task of tasks) {
    itemKeys.add(task.nativeItemId ?? task.taskId);
    if (task.itemId !== undefined) itemKeys.add(task.itemId);
    else subagentIds.add(task.taskId);
  }

  let previous: ThreadStructure["turnItems"] | undefined;
  let matches: ThreadStructure["turnItems"] = [];
  return (structure: ThreadStructure | null) => {
    const items = structure?.turnItems;
    if (items !== previous) {
      previous = items;
      matches =
        items?.filter(
          (item) =>
            itemKeys.has(item.id) ||
            (item.nativeItemRef?.nativeId != null && itemKeys.has(item.nativeItemRef.nativeId)) ||
            (item.type === "subagent" && subagentIds.has(item.subagentId)),
        ) ?? [];
    }
    return matches;
  };
}

export function presentPendingBackgroundWork(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  resolve: M = mSource,
): PendingBackgroundWorkPresentation | null {
  if (tasks.length === 0) return null;
  const waiting = backgroundWorkHoldsCompletion(tasks);
  const items = tasks
    .map((task): PendingBackgroundWorkItem => {
      const description = task.description?.trim();
      const label =
        description === undefined
          ? undefined
          : task.kind === "subagent"
            ? formatSubagentDisplayTitle(description).trim()
            : task.kind === "command" || task.kind === "monitor"
              ? commandDisplayText(description)
              : description;
      return {
        taskId: task.taskId,
        kind: task.kind,
        label:
          label === undefined || label.length === 0
            ? resolve(BACKGROUND_WORK_KINDS[task.kind].singular)
            : label,
        childThreadId: task.kind === "subagent" ? task.childThreadId : undefined,
        needsUserAction: task.needsUserAction === true,
      };
    })
    // `map` returned a new array; Hermes has no `toSorted`.
    .sort(
      (left, right) =>
        Number(right.needsUserAction) - Number(left.needsUserAction) ||
        BACKGROUND_WORK_KINDS[left.kind].order - BACKGROUND_WORK_KINDS[right.kind].order,
    );
  const [only] = items;
  if (items.length === 1 && only !== undefined) {
    const noun = resolve(BACKGROUND_WORK_KINDS[only.kind].singular);
    const named = only.label !== noun;
    const title = named
      ? waiting
        ? resolve(msg`Waiting · ${{ label: only.label }}`)
        : resolve(msg`Running · ${{ label: only.label }}`)
      : backgroundWorkSingleTitle(only.kind, waiting, resolve);
    return { title, items, waiting };
  }
  const counts = new Map<BackgroundWorkKind, number>();
  for (const item of items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const groups = joinWithAnd(
    Array.from(counts, ([kind, count]) => resolve(BACKGROUND_WORK_KINDS[kind].count({ count }))),
    resolve,
  );
  return {
    title: waiting ? resolve(msg`Waiting on ${{ groups }}`) : resolve(msg`Running ${{ groups }}`),
    items,
    waiting,
  };
}

/**
 * Awaited work only the user can finish, such as unlocking a phone, apart from the thread's own
 * background work. The thread reads as Input because of `userAction`, so it is shown on its own.
 */
export function splitPendingBackgroundWork(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  resolve: M = mSource,
) {
  const forUser = presentPendingBackgroundWork(
    tasks.filter((task) => task.needsUserAction === true),
    resolve,
  );
  return {
    userAction:
      forUser === null
        ? null
        : {
            ...forUser,
            title: resolve(
              msg`Waiting on you · ${{
                tasks: joinWithAnd(
                  forUser.items.map((item) => item.label),
                  resolve,
                ),
              }}`,
            ),
          },
    background: presentPendingBackgroundWork(
      tasks.filter((task) => task.needsUserAction !== true),
      resolve,
    ),
  };
}

export interface BackgroundWorkPillPresentation {
  readonly waiting: boolean;
  readonly count: number;
  readonly accessibilityLabel: string;
  readonly startedAtMs: number | null;
}

type BackgroundWorkTurnItemCandidate = Pick<ThreadStructureTurnItem, "id" | "type"> & {
  readonly nativeItemRef?: { readonly nativeId: string | null } | null;
  readonly subagentId?: string;
};

/** Finds the latest turn item matching a pending background task, by item id, native id, or subagent id. */
export function findBackgroundWorkTurnItem<Item extends BackgroundWorkTurnItemCandidate>(
  task: Pick<OrchestrationV2PendingBackgroundTask, "taskId" | "itemId" | "nativeItemId">,
  turnItems: ReadonlyArray<Item>,
): Item | undefined {
  const itemKey = task.nativeItemId ?? task.taskId;
  return turnItems.findLast((candidate) =>
    task.itemId === undefined
      ? candidate.id === itemKey ||
        candidate.nativeItemRef?.nativeId === itemKey ||
        (candidate.type === "subagent" && candidate.subagentId === task.taskId)
      : candidate.id === task.itemId,
  );
}

/**
 * Compact status pill for non-user-action background work while the full background bar is
 * collapsed on mobile. Shows live elapsed time only for a single task, matching web's activity row.
 */
export function presentBackgroundWorkPill(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  turnItems: ReadonlyArray<
    BackgroundWorkTurnItemCandidate & Pick<ThreadStructureTurnItem, "startedAt">
  >,
  resolve: M = mSource,
): BackgroundWorkPillPresentation | null {
  const backgroundTasks = tasks.filter((task) => task.needsUserAction !== true);
  const presentation = presentPendingBackgroundWork(backgroundTasks, resolve);
  if (presentation === null) return null;
  const only = backgroundTasks.length === 1 ? backgroundTasks[0] : undefined;
  const onlyItem = only === undefined ? undefined : findBackgroundWorkTurnItem(only, turnItems);
  const startedAtMs =
    onlyItem?.startedAt == null ? null : DateTime.toEpochMillis(onlyItem.startedAt);
  return {
    waiting: presentation.waiting,
    count: presentation.items.length,
    accessibilityLabel: presentation.title,
    startedAtMs,
  };
}

export function formatBackgroundWorkPillText(
  pill: BackgroundWorkPillPresentation,
  nowMs: number,
  resolve: M = mSource,
  locale?: string,
): string {
  if (pill.startedAtMs !== null) {
    const duration = formatLiveDuration(Math.max(0, nowMs - pill.startedAtMs), resolve, locale);
    return pill.waiting
      ? resolve(msg`Waiting · ${{ duration }}`)
      : resolve(msg`Running · ${{ duration }}`);
  }
  if (pill.count > 1) {
    const count = pill.count;
    return pill.waiting
      ? resolve(msg`Waiting · ${{ count }}`)
      : resolve(msg`Running · ${{ count }}`);
  }
  return pill.waiting ? resolve(msg("Waiting")) : resolve(msg("Running"));
}

const isDispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);

export function queuedSkillRestart(
  error: unknown,
  activeRun: OrchestrationV2ThreadProjection["runs"][number] | null | undefined,
  resolve: M,
) {
  if (
    !isDispatchCommandError(error) ||
    error.code !== SKILL_REQUIRES_NEW_TURN_CODE ||
    !activeRun?.activeAttemptId
  ) {
    return null;
  }
  return {
    input: { targetRunId: activeRun.id, restartForSkillAttemptId: activeRun.activeAttemptId },
    title: resolve(msg("Skill cannot be steered without a new turn")),
    message: resolve(msg("This provider doesn't allow sending skills in a steer.")),
    confirmText: resolve(msg("Stop turn and send")),
    cancelText: resolve(msg("Keep queued")),
  };
}

/** Whether the server rejected a command until the thread's background work is stopped. */
export function isBackgroundWorkRefusal(error: unknown): boolean {
  return (
    isDispatchCommandError(error) && error.code === ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE
  );
}

/** The latest run when background work refused it, which only Stop or the work's end clears. */
export function backgroundWorkRefusedRunId(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "runtime"> | null,
): RunId | null {
  return thread?.runtime?.status === "failed" &&
    thread.runtime.lastErrorCode === ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE
    ? (thread.latestRun?.runId ?? null)
    : null;
}

function backgroundWorkSingleTitle(kind: BackgroundWorkKind, waiting: boolean, resolve: M): string {
  switch (kind) {
    case "subagent":
      return waiting ? resolve(msg("Waiting on a subagent")) : resolve(msg("Running a subagent"));
    case "command":
      return waiting ? resolve(msg("Waiting on a command")) : resolve(msg("Running a command"));
    case "monitor":
      return waiting ? resolve(msg("Waiting on a monitor")) : resolve(msg("Running a monitor"));
    case "background_task":
      return waiting
        ? resolve(msg("Waiting on a background task"))
        : resolve(msg("Running a background task"));
  }
}

export interface ProviderGoalPresentation {
  readonly title: string;
  readonly objective: string;
  readonly usage: string | null;
}

/**
 * The goal controls to offer. The server rejects every Antigravity goal control and Claude
 * resume. Resume would stop unrelated work, so it waits for the thread to go idle.
 */
export function providerGoalControls(input: {
  readonly goal: OrchestrationV2ProviderGoal;
  /** The thread's provider driver; unset until its provider is known. */
  readonly driver: ProviderDriverKind | null | undefined;
  readonly busy: boolean;
}) {
  const { driver, goal } = input;
  const canClear = driver !== "antigravity";
  return {
    canClear,
    canResume:
      canClear &&
      driver !== "claudeAgent" &&
      !input.busy &&
      goal.status !== "active" &&
      goal.status !== "complete",
  };
}

const PROVIDER_GOAL_TITLES: Record<OrchestrationV2ProviderGoal["status"], string> = {
  active: msg("Pursuing goal"),
  paused: msg("Goal paused"),
  blocked: msg("Goal blocked"),
  usage_limited: msg("Goal hit a usage limit"),
  budget_limited: msg("Goal reached its token budget"),
  complete: msg("Goal complete"),
};

const goalMillionFormats = new Map<string | undefined, Intl.NumberFormat>();

function formatGoalTokens(tokens: number, locale: string | undefined): string {
  if (tokens < 1_000) return `${tokens}`;
  const thousands = Math.round(tokens / 1_000);
  if (thousands < 1_000) return `${thousands}k`;
  let format = goalMillionFormats.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false });
    goalMillionFormats.set(locale, format);
  }
  return `${format.format(tokens / 1_000_000)}m`;
}

/** `locale` is the app's formatting locale; `undefined` follows the host's, like `Intl`. */
export function presentProviderGoal(
  goal: OrchestrationV2ProviderGoal,
  working: boolean,
  resolve: M = mSource,
  locale: string | undefined,
): ProviderGoalPresentation {
  const usage: Array<string> = [];
  if (goal.tokensUsed !== undefined && goal.tokensUsed > 0) {
    usage.push(
      goal.tokenBudget == null
        ? resolve(msg`${{ used: formatGoalTokens(goal.tokensUsed, locale) }} tokens`)
        : resolve(
            msg`${{ used: formatGoalTokens(goal.tokensUsed, locale) }} / ${{ budget: formatGoalTokens(goal.tokenBudget, locale) }} tokens`,
          ),
    );
  }
  if (goal.timeUsedSeconds !== undefined && goal.timeUsedSeconds >= 60) {
    usage.push(formatDuration(goal.timeUsedSeconds * 1_000, resolve));
  }
  if (goal.checks !== undefined && goal.checks > 0) {
    usage.push(
      resolve(
        msg`${plural(
          { count: goal.checks },
          {
            one: part`${{ count: goal.checks }} check`,
            other: part`${{ count: goal.checks }} checks`,
          },
        )}`,
      ),
    );
  }
  return {
    title:
      goal.status === "active" && !working
        ? resolve(msg("Goal set"))
        : resolve(PROVIDER_GOAL_TITLES[goal.status]),
    objective: goal.objective,
    usage: usage.length === 0 ? null : usage.join(" · "),
  };
}

export function notificationChildThreadId(
  source: OrchestrationV2NotificationSource,
): ThreadId | undefined {
  switch (source.kind) {
    case "subagent":
    case "delegated_task":
      return source.childThreadId;
    case "command":
    case "monitor":
    case "background_task":
    case "system":
      return undefined;
    default:
      source satisfies never;
      return undefined;
  }
}
