import {
  CommandId,
  type ControlPlaneSupervisorSweepResult,
  isProviderNativeSubagentThread,
  MessageId,
  type OrchestrationV2ThreadShell,
  ThreadId,
  type ThreadSupervisorMode,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  EMPTY_LEDGER_STATE,
  isAlertAction,
  planSweep,
  RUNAWAY_RUN_LIMIT,
  SUPERVISOR_NUDGE_TEXT,
  type SupervisorLedgerState,
  type SupervisorPlannedDecision,
  type SupervisorThreadFacts,
  type SupervisorThreadStatus,
} from "./ThreadSupervisorClassifier.ts";

const SWEEP_INTERVAL = "5 minutes";
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const EVENT_RETENTION_MS = 14 * 24 * 60 * 60_000;

export class ThreadSupervisorError extends Schema.TaggedError<ThreadSupervisorError>()(
  "ThreadSupervisorError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Thread supervisor failed during ${this.operation}.`;
  }
}

export class ThreadSupervisorService extends Context.Service<
  ThreadSupervisorService,
  {
    /** Plans a sweep. Unless `dryRun`, records it and acts as the configured mode allows. */
    readonly sweep: (input: {
      readonly dryRun: boolean;
    }) => Effect.Effect<ControlPlaneSupervisorSweepResult, ThreadSupervisorError>;
    readonly start: () => Effect.Effect<void>;
  }
>()("t3/supervisor/ThreadSupervisorService") {}

interface StateRow {
  readonly thread_id: string;
  readonly fingerprint: string;
  readonly human_marker: string | null;
  readonly nudged_run_id: string | null;
  readonly nudges_since_human: number;
  readonly alert_fingerprint: string | null;
}

interface RunRow {
  readonly requested_at: string;
  readonly status: string;
  readonly files_changed: number | null;
}

interface ThreadContext {
  readonly facts: SupervisorThreadFacts;
  readonly humanMarker: string | null;
  readonly surfacedElsewhere: boolean;
}

function effectiveStatus(shell: OrchestrationV2ThreadShell): SupervisorThreadStatus {
  if (shell.activityRunStatus != null) return shell.activityRunStatus;
  if (shell.status === "failed") return shell.status;
  return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    ? "waiting"
    : shell.status;
}

const isLive = (status: SupervisorThreadStatus) =>
  status === "preparing" ||
  status === "queued" ||
  status === "starting" ||
  status === "running" ||
  status === "waiting";

/** Runs the user did not start, newest first, and how many of the latest changed no files. */
export function progressFromRuns(
  runs: ReadonlyArray<RunRow>,
  humanMarker: string | null,
): { readonly runsSinceHuman: number; readonly noProgressStreak: number } {
  const markerMs = humanMarker === null ? Number.NEGATIVE_INFINITY : Date.parse(humanMarker);
  const since = runs.filter((run) => Date.parse(run.requested_at) > markerMs);
  // The first run after the user's message is the user's own turn.
  const agentRuns = humanMarker === null ? since : since.slice(0, Math.max(0, since.length - 1));
  let noProgressStreak = 0;
  for (const run of agentRuns) {
    if (run.status !== "completed" || run.files_changed !== 0) break;
    noProgressStreak += 1;
  }
  return { runsSinceHuman: agentRuns.length, noProgressStreak };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const scope = yield* Effect.scope;
  // A manual sweep and the timer never interleave, so a nudge is never sent twice.
  const sweepLock = yield* Semaphore.make(1);

  const fail = (operation: string) => (cause: unknown) =>
    new ThreadSupervisorError({ operation, cause });

  const loadRuns = (threadId: ThreadId) =>
    sql<RunRow>`
      SELECT
        r.requested_at AS requested_at,
        r.status AS status,
        (
          SELECT CASE
            WHEN json_valid(c.payload_json) THEN COALESCE(
              json_extract(c.payload_json, '$.filesTotal.count'),
              json_array_length(c.payload_json, '$.files')
            )
            ELSE NULL
          END
          FROM orchestration_v2_projection_checkpoints AS c
          WHERE c.thread_id = r.thread_id AND c.run_id = r.run_id
          ORDER BY c.ordinal_within_scope DESC
          LIMIT 1
        ) AS files_changed
      FROM orchestration_v2_projection_runs AS r
      WHERE r.thread_id = ${threadId}
      ORDER BY r.ordinal DESC
      LIMIT ${RUNAWAY_RUN_LIMIT + 1}
    `.pipe(Effect.mapError(fail("loadRuns")));

  const loadLivingThreadIds = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed(new Set<string>())
      : sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE thread_id IN (SELECT value FROM json_each(${encodeIds(ids)}))
            AND archived_at IS NULL AND deleted_at IS NULL
        `.pipe(
          Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
          Effect.mapError(fail("loadParents")),
        );

  const loadScheduledThreadIds = sql<{ readonly thread_id: string }>`
    SELECT DISTINCT thread_id FROM scheduled_tasks WHERE enabled = 1 AND thread_id IS NOT NULL
  `.pipe(
    Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
    Effect.mapError(fail("loadScheduledThreads")),
  );

  const gather = Effect.fn("ThreadSupervisorService.gather")(function* (nowMs: number) {
    const snapshot = yield* threads
      .getShellSnapshot({ location: "active", unsettledOnly: true })
      .pipe(Effect.mapError(fail("getShellSnapshot")));
    const shells = snapshot.threads.filter((shell) => shell.archivedAt === null);
    const projectShells = yield* projects.listShells().pipe(Effect.mapError(fail("listProjects")));
    const roots = new Map(projectShells.map((project) => [project.id, project.workspaceRoot]));
    const parentIds = shells.flatMap((shell) =>
      shell.lineage.relationshipToParent === "subagent" && shell.lineage.parentThreadId !== null
        ? [shell.lineage.parentThreadId]
        : [],
    );
    const livingParents = yield* loadLivingThreadIds(parentIds);
    const scheduled = yield* loadScheduledThreadIds;

    const contexts: Array<ThreadContext> = [];
    for (const shell of shells) {
      const status = effectiveStatus(shell);
      const isSubagent = shell.lineage.relationshipToParent === "subagent";
      const humanMarkerAt = shell.latestUserAuthoredMessageAt ?? shell.latestUserMessageAt;
      const humanMarker = humanMarkerAt == null ? null : DateTime.formatIso(humanMarkerAt);
      // Recurring scheduled work is expected to run without the user, so it never counts as a loop.
      const progress =
        isSubagent || isLive(status) || scheduled.has(shell.id)
          ? { runsSinceHuman: 0, noProgressStreak: 0 }
          : progressFromRuns(yield* loadRuns(shell.id), humanMarker);
      const root = shell.worktreePath ?? roots.get(shell.projectId) ?? `project:${shell.projectId}`;
      contexts.push({
        humanMarker,
        surfacedElsewhere: shell.pendingRuntimeRequest !== null,
        facts: {
          threadId: shell.id,
          projectId: shell.projectId,
          title: shell.title,
          status,
          latestRunId: shell.latestRunId,
          isSubagent,
          parentPresent:
            !isSubagent ||
            shell.lineage.parentThreadId === null ||
            livingParents.has(shell.lineage.parentThreadId),
          readOnly: isProviderNativeSubagentThread(shell),
          pendingRequestId: shell.pendingRuntimeRequest?.id ?? null,
          hasActionablePlan: shell.hasActionableProposedPlan,
          snoozed: isSnoozed(shell, nowMs),
          usageLimited: shell.usageLimitResetAt != null || shell.limitRecovery != null,
          busyWithChildren:
            shell.blockedOnThreadWait === true ||
            backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
            (shell.runningSubagentCount ?? 0) > 0,
          lastMessage:
            shell.latestVisibleMessage === null
              ? null
              : { role: shell.latestVisibleMessage.role, text: shell.latestVisibleMessage.text },
          cwd: normalizeProjectPathForComparison(root),
          updatedAtMs: DateTime.toEpochMillis(shell.updatedAt),
          ...progress,
        },
      });
    }
    return contexts;
  });

  const loadLedger = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed(new Map<string, StateRow>())
      : sql<StateRow>`
          SELECT thread_id, fingerprint, human_marker, nudged_run_id, nudges_since_human,
            alert_fingerprint
          FROM thread_supervisor_state
          WHERE thread_id IN (SELECT value FROM json_each(${encodeIds(ids)}))
        `.pipe(
          Effect.map((rows) => new Map(rows.map((row) => [row.thread_id, row]))),
          Effect.mapError(fail("loadLedger")),
        );

  // A new message from the user resets the nudge budget.
  const ledgerStateFor = (row: StateRow | undefined, humanMarker: string | null) =>
    row === undefined
      ? EMPTY_LEDGER_STATE
      : ({
          nudgedRunId: row.nudged_run_id,
          nudgesSinceHuman: row.human_marker === humanMarker ? row.nudges_since_human : 0,
          alertFingerprint: row.alert_fingerprint,
        } satisfies SupervisorLedgerState);

  // Re-read right before sending: the user may have written, or the run may have moved on.
  const stillStoppedAt = (threadId: ThreadId, runId: string | null) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.latestRunId === runId &&
          shell.pendingRuntimeRequest === null &&
          !isLive(effectiveStatus(shell)),
      ),
      Effect.orElseSucceed(() => false),
    );

  const nudge = Effect.fn("ThreadSupervisorService.nudge")(function* (
    decision: SupervisorPlannedDecision,
  ) {
    if (!(yield* stillStoppedAt(decision.threadId, decision.latestRunId))) return false;
    const key = `thread-supervisor:${decision.threadId}:${decision.latestRunId ?? "none"}`;
    return yield* threads
      .sendToThread({
        projectId: decision.projectId,
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        threadId: decision.threadId,
        text: SUPERVISOR_NUDGE_TEXT,
        attachments: [],
        mode: "queue",
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("thread-supervisor.nudge-failed", {
            threadId: decision.threadId,
            cause: Cause.pretty(cause).slice(0, 300),
          }).pipe(Effect.as(false)),
        ),
      );
  });

  const markUnread = Effect.fn("ThreadSupervisorService.markUnread")(function* (
    decision: SupervisorPlannedDecision,
  ) {
    yield* threads
      .dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make(`thread-supervisor-unread:${decision.fingerprint}`),
        threadId: decision.threadId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread-supervisor.mark-unread-failed", {
            threadId: decision.threadId,
            cause: Cause.pretty(cause).slice(0, 300),
          }),
        ),
      );
  });

  const record = Effect.fn("ThreadSupervisorService.record")(function* (input: {
    readonly mode: ThreadSupervisorMode;
    readonly nowIso: string;
    readonly decision: SupervisorPlannedDecision;
    readonly context: ThreadContext;
    readonly previous: StateRow | undefined;
    readonly ledger: SupervisorLedgerState;
    readonly nudged: boolean;
  }) {
    const { decision, context, previous, ledger } = input;
    const alertOpen = isAlertAction(decision.action) && !context.surfacedElsewhere ? 1 : 0;
    const alertFingerprint = isAlertAction(decision.action)
      ? decision.fingerprint
      : ledger.alertFingerprint;
    const nudgedRunId = input.nudged ? decision.latestRunId : ledger.nudgedRunId;
    const nudgesSinceHuman = ledger.nudgesSinceHuman + (input.nudged ? 1 : 0);
    yield* sql`
      INSERT INTO thread_supervisor_state (
        thread_id, classification, action, reason, fingerprint, latest_run_id, human_marker,
        nudged_run_id, nudges_since_human, alert_fingerprint, alert_open, updated_at
      ) VALUES (
        ${decision.threadId}, ${decision.classification}, ${decision.action}, ${decision.reason},
        ${decision.fingerprint}, ${decision.latestRunId}, ${context.humanMarker}, ${nudgedRunId},
        ${nudgesSinceHuman}, ${alertFingerprint}, ${alertOpen}, ${input.nowIso}
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        classification = excluded.classification,
        action = excluded.action,
        reason = excluded.reason,
        fingerprint = excluded.fingerprint,
        latest_run_id = excluded.latest_run_id,
        human_marker = excluded.human_marker,
        nudged_run_id = excluded.nudged_run_id,
        nudges_since_human = excluded.nudges_since_human,
        alert_fingerprint = excluded.alert_fingerprint,
        alert_open = excluded.alert_open,
        updated_at = excluded.updated_at
    `;
    if (previous?.fingerprint !== decision.fingerprint || input.nudged) {
      yield* sql`
        INSERT INTO thread_supervisor_events (
          thread_id, mode, classification, action, applied, reason, latest_run_id, created_at
        ) VALUES (
          ${decision.threadId}, ${input.mode}, ${decision.classification}, ${decision.action},
          ${input.nudged || (input.mode === "active" && decision.notify) ? 1 : 0},
          ${decision.reason}, ${decision.latestRunId}, ${input.nowIso}
        )
      `;
    }
  });

  const runSweep = Effect.fn("ThreadSupervisorService.runSweep")(function* (dryRun: boolean) {
    const mode = (yield* serverSettings.getSettings.pipe(Effect.mapError(fail("getSettings"))))
      .threadSupervisorMode;
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const contexts = yield* gather(nowMs);
    const byId = new Map(contexts.map((context) => [context.facts.threadId, context]));
    const rows = yield* loadLedger(contexts.map((context) => context.facts.threadId));
    const ledger = new Map(
      contexts.map((context) => [
        context.facts.threadId,
        ledgerStateFor(rows.get(context.facts.threadId), context.humanMarker),
      ]),
    );
    const decisions = planSweep({
      threads: contexts.map((context) => context.facts),
      ledger,
      nowMs,
    });

    let nudged = 0;
    let flagged = 0;
    if (!dryRun && mode !== "off") {
      for (const decision of decisions) {
        const context = byId.get(decision.threadId)!;
        let sent = false;
        if (mode === "active") {
          if (decision.action === "NUDGE") sent = yield* nudge(decision);
          if (decision.notify) yield* markUnread(decision);
        }
        if (sent) nudged += 1;
        if (decision.notify) flagged += 1;
        yield* record({
          mode,
          nowIso,
          decision,
          context,
          previous: rows.get(decision.threadId),
          ledger: ledger.get(decision.threadId) ?? EMPTY_LEDGER_STATE,
          nudged: sent,
        }).pipe(Effect.mapError(fail("record")));
      }
      // Settled, archived and deleted threads leave the sweep; their alerts close with them.
      yield* sql`
        UPDATE thread_supervisor_state SET alert_open = 0
        WHERE alert_open = 1
          AND thread_id NOT IN (SELECT value FROM json_each(${encodeIds([...byId.keys()])}))
      `.pipe(Effect.mapError(fail("closeAlerts")));
      yield* sql`
        DELETE FROM thread_supervisor_events
        WHERE created_at < ${DateTime.formatIso(DateTime.makeUnsafe(nowMs - EVENT_RETENTION_MS))}
      `.pipe(Effect.mapError(fail("pruneEvents")));
    }

    return {
      mode,
      dryRun: dryRun || mode === "off",
      sweptAt: nowIso,
      decisions: decisions.map(
        ({ fingerprint: _fingerprint, latestRunId: _latestRunId, ...decision }) => decision,
      ),
      nudged,
      flagged,
    } satisfies ControlPlaneSupervisorSweepResult;
  });

  const sweep: ThreadSupervisorService["Service"]["sweep"] = (input) =>
    sweepLock.withPermit(runSweep(input.dryRun));

  const start = Effect.fn("ThreadSupervisorService.start")(function* () {
    const tick = serverSettings.getSettings.pipe(
      Effect.flatMap((settings) =>
        settings.threadSupervisorMode === "off" ? Effect.void : sweep({ dryRun: false }),
      ),
    );
    yield* forkParked(
      tick.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("thread-supervisor.sweep-failed", {
                cause: Cause.pretty(cause).slice(0, 300),
              }),
        ),
        Effect.delay(SWEEP_INTERVAL),
        Effect.repeat(Schedule.forever),
        Effect.asVoid,
      ),
    ).pipe(Effect.provideService(Scope.Scope, scope));
  });

  return ThreadSupervisorService.of({ sweep, start });
});

export const layer = Layer.effect(ThreadSupervisorService, make);
