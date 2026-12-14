import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2TerminalRunStatus,
  type AutoRouteDecision,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  bindWorkflowParticipant,
  ProviderWorkflowRounds,
  waivableWorkflowParticipants,
  workflowTargetRank,
} from "@t3tools/contracts/providerWorkflow";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { attributableNativeTurn } from "./AutoQuotaHistory.ts";
import { quotaEvidenceKey, quotaRouteKey } from "./AutoQuotaShadow.ts";
import { releasesWorkflowParticipant } from "./workflowRefusal.ts";

interface Sample {
  readonly request_key: string;
  readonly project_key: string;
  readonly work_class: AutoRouteDecision["workClass"];
  readonly event_cursor: number;
  readonly observed_ms: number;
  readonly requested_ms?: number | null;
  readonly actual_route: string | null;
  readonly proposed_route: string | null;
  readonly rotation_route: string | null;
  readonly inventory: AutoRouteDecision["inventory"] | null;
  readonly reason: AutoRouteDecision["reason"] | null;
  readonly reset_ms: number | null;
  readonly requested_rounds: number | null;
  readonly funding_evidence: "known" | "unknown";
}

interface Outcome {
  readonly run_id: string;
  readonly project_id: string;
  readonly thread_id: string;
  readonly status: OrchestrationV2RunStatus;
  readonly failure: string | null;
}

interface Attempt {
  readonly run_id: string;
  readonly ordinal: number;
  readonly reason: string | null;
  readonly account: string;
  readonly dispatched: string | null;
  readonly native_start: string | null;
  readonly timed_start: string | null;
  readonly refused: string | null;
  readonly replacement: string | null;
}

const routeKey = (json: string | null) => quotaRouteKey(Option.getOrNull(decodeSelection(json)));

function dispatchEvidence(sample: Sample, attempts: readonly Attempt[]) {
  let expected = sample.actual_route;
  let rebound = false;
  let ordinal = 0;
  for (const attempt of attempts) {
    if (++ordinal !== attempt.ordinal || !expected) break;
    if (attempt.native_start !== null) {
      if (attempt.refused !== null || (ordinal > 1 && attempt.reason !== "retry")) break;
      const route = routeKey(attempt.dispatched);
      const dispatched = Option.getOrNull(decodeSelection(attempt.dispatched));
      if (!route || dispatched?.instanceId !== attempt.account) break;
      return {
        kind: "started" as const,
        route,
        matches: route === expected,
        rebound,
        timedStart: attempt.timed_start,
      };
    }
    if (routeKey(attempt.refused) !== expected) break;
    if (attempt.replacement === null) return { kind: "refused" as const };
    expected = routeKey(attempt.replacement);
    rebound = true;
  }
  return { kind: "unknown" as const };
}

export interface Participant {
  readonly owner: string;
  readonly task: string;
  readonly run: string;
  readonly participant: string;
  readonly rounds: string | null;
  readonly driver: ProviderDriverKind;
  readonly selection: string | null;
  readonly role: string | null;
  readonly remote: EnvironmentId | null;
  readonly status: string;
  readonly in_flight: number;
}

const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeRounds = Schema.decodeUnknownOption(Schema.fromJsonString(ProviderWorkflowRounds));

export function completedRounds(rounds: ProviderWorkflowRounds, tasks: readonly Participant[]) {
  const completed = Map.groupBy(
    tasks
      .filter((t) => t.status === "completed")
      .map((task) => ({
        ...task,
        pick: Option.getOrUndefined(decodeSelection(task.selection)),
      })),
    (task) => task.participant,
  );
  const referenced = new Set(
    rounds.flatMap((r) =>
      r.participants.flatMap((p) => p.targets?.flatMap((t) => t.differentDriverFrom ?? []) ?? []),
    ),
  );
  const waivable = waivableWorkflowParticipants(
    rounds,
    tasks.filter((t) => releasesWorkflowParticipant(t.status)).map((t) => t.participant),
  );
  let states = [{ assigned: new Map<string, ProviderDriverKind>(), count: 0 }];
  let uncertain = false;
  for (const round of rounds) {
    let progress = states.map((state) => ({
      ...state,
      drivers: new Set<ProviderDriverKind>(),
      missing: false,
    }));
    for (const seat of round.participants) {
      const next: typeof progress = [];
      const results = completed.get(seat.id) ?? [];
      for (const state of progress) {
        const choices = new Set<ProviderDriverKind>();
        const bound = bindWorkflowParticipant(seat, state.assigned, waivable);
        for (const result of results) {
          if (seat.role && seat.role !== result.role) continue;
          if (!result.pick) {
            uncertain = true;
            continue;
          }
          if (
            workflowTargetRank(
              bound,
              result.driver,
              result.pick,
              state.assigned,
              result.remote ?? undefined,
            ) !== null
          )
            choices.add(result.driver);
        }
        if (!choices.size) next.push({ ...state, missing: state.missing || !seat.maySkip });
        for (const driver of choices) {
          const assigned = referenced.has(seat.id)
            ? new Map(state.assigned).set(seat.id, driver)
            : state.assigned;
          next.push({ ...state, assigned, drivers: new Set([...state.drivers, driver]) });
          if (!referenced.has(seat.id) && !round.minimumDistinctDrivers) break;
        }
        // Ambiguous successful retries can produce many assignments. Incomplete searches report unknown.
        if (next.length >= 256 && (progress.length > 1 || choices.size > 1)) {
          uncertain = true;
          break;
        }
      }
      progress = next;
    }
    states = progress.map(({ assigned, count, drivers, missing }) => ({
      assigned,
      count: count + Number(!missing && drivers.size >= (round.minimumDistinctDrivers ?? 0)),
    }));
  }
  return { count: Math.max(...states.map((state) => state.count)), uncertain };
}

function compareWithRotation(samples: readonly Sample[]) {
  const comparable = samples.filter(
    (s) => s.funding_evidence === "known" && s.rotation_route !== null && s.proposed_route !== null,
  );
  return {
    comparable: comparable.length,
    different: comparable.filter((s) => s.rotation_route !== s.proposed_route).length,
  };
}

const readReport = Effect.fn("AutoQuotaShadow.report")(function* (sinceMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const [table] =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_quota_shadow'`;
  // Older 'shadow' rows record launches classic Auto routed, so only quota-aware launches count.
  const samples = table
    ? yield* sql<Sample>`SELECT * FROM auto_quota_shadow WHERE observed_ms >= ${sinceMs} AND mode = 'canary' ORDER BY observed_ms, rowid`
    : [];
  const requests = new Map(samples.map((sample) => [sample.request_key, sample]));
  const runs = new Map<string, Set<Sample>>();
  const tasks = new Map<string, Set<Sample>>();
  const link = (keys: Map<string, Set<Sample>>, id: string, request: Sample) => {
    const linked = keys.get(id) ?? new Set<Sample>();
    linked.add(request);
    keys.set(id, linked);
  };
  let cursor = samples.reduce((earliest, s) => Math.min(earliest, s.event_cursor), Infinity);
  while (Number.isFinite(cursor)) {
    // Keep request identifiers out of the journal. Only scan events committed after the first sampled decision.
    const page = yield* sql<{
      sequence: number;
      command_id: string;
      event_type: string;
      subject: string | null;
    }>`
      SELECT sequence, command_id, event_type,
        COALESCE(CASE event_type WHEN 'run.created' THEN json_extract(metadata_json,'$.runId') ELSE json_extract(metadata_json,'$.nodeId') END, json_extract(payload_json,'$.id')) AS subject
      FROM orchestration_events WHERE application_event_version=2 AND aggregate_kind='thread' AND sequence > ${cursor} AND command_id IS NOT NULL
        AND (event_type = 'run.created' OR (event_type = 'subagent.updated' AND json_extract(payload_json,'$.replacedByTaskId') IS NULL)) ORDER BY sequence LIMIT 512`;
    for (const e of page) {
      const sample = requests.get(quotaEvidenceKey("request", e.command_id));
      if (sample && e.sequence > sample.event_cursor && e.subject)
        link(e.event_type === "run.created" ? runs : tasks, e.subject, sample);
    }
    if (page.length < 512) break;
    cursor = page[page.length - 1]!.sequence;
  }
  const runIds = encodeIds([...runs.keys()]);
  const results = !runs.size
    ? []
    : yield* sql<Outcome>`
    SELECT r.run_id, r.thread_id, t.project_id, r.status,
      (SELECT json_extract(i.payload_json,'$.failure.class') FROM orchestration_v2_projection_turn_items i
       WHERE i.thread_id=r.thread_id AND i.run_id=r.run_id AND i.node_id IS json_extract(r.payload_json,'$.rootNodeId')
         AND i.type='error' AND i.status='failed' ORDER BY i.updated_at DESC,i.ordinal DESC,i.turn_item_id DESC LIMIT 1) AS failure
    FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
    WHERE r.run_id IN (SELECT value FROM json_each(${runIds}))`;
  const outcomes = new Map<Sample, Outcome[]>();
  for (const run of results) {
    for (const sample of runs.get(run.run_id) ?? []) {
      // A delegated task may run in another project. Its own command is the authoritative link.
      if (
        sample.work_class !== "delegated" &&
        quotaEvidenceKey("project", run.project_id) !== sample.project_key
      )
        continue;
      const rr = outcomes.get(sample) ?? [];
      rr.push(run);
      outcomes.set(sample, rr);
    }
  }
  const attempts = results.length
    ? yield* sql<Attempt>`
      SELECT a.run_id, a.attempt_ordinal AS ordinal, a.provider_instance_id AS account,
        json_extract(a.payload_json,'$.reason') AS reason,
        CASE WHEN COUNT(p.provider_turn_id) > 0 THEN (
          SELECT json_extract(e.payload_json,'$.modelSelection')
          FROM orchestration_events e
          WHERE e.aggregate_kind='thread' AND e.stream_id=a.thread_id
            AND e.application_event_version=2 AND e.event_type='run.updated'
            AND json_extract(e.payload_json,'$.id')=a.run_id
            AND json_extract(e.payload_json,'$.activeAttemptId')=a.attempt_id
            AND json_extract(e.payload_json,'$.providerThreadId')=a.provider_thread_id
            AND json_extract(e.payload_json,'$.providerInstanceId')=a.provider_instance_id
            AND json_extract(e.payload_json,'$.status')='running'
            AND json_extract(e.payload_json,'$.startedAt')=json_extract(a.payload_json,'$.startedAt')
          ORDER BY e.sequence LIMIT 1
        ) END AS dispatched,
        MIN(p.started_at) AS native_start,
        CASE WHEN MIN(p.started_at) = MIN(CASE
          WHEN json_extract(p.payload_json,'$.nativeTurnRef.strength')='strong' THEN p.started_at END)
          THEN MIN(p.started_at) END AS timed_start,
        COALESCE(json_extract(rebind.payload_json,'$.autoRouteRefusals[#-1].selection'),
          CASE WHEN a.status='failed' AND r.status='failed'
            AND a.attempt_id=json_extract(r.payload_json,'$.activeAttemptId')
            AND a.provider_instance_id=json_extract(r.payload_json,'$.autoRouteRefusals[#-1].selection.instanceId')
            THEN json_extract(r.payload_json,'$.autoRouteRefusals[#-1].selection') END) AS refused,
        json_extract(rebind.payload_json,'$.autoRoute.selection') AS replacement
      FROM orchestration_v2_projection_run_attempts a
      JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id AND r.thread_id=a.thread_id
      LEFT JOIN orchestration_v2_projection_provider_turns p ON p.run_attempt_id=a.attempt_id
        AND ${attributableNativeTurn(sql)}
      LEFT JOIN orchestration_events rebind ON rebind.command_id='auto-refusal:'||a.attempt_id
        AND rebind.application_event_version=2 AND rebind.aggregate_kind='thread'
        AND rebind.stream_id=a.thread_id AND rebind.event_type='run.updated'
        AND json_extract(rebind.payload_json,'$.id')=a.run_id AND a.status='superseded'
        AND a.provider_instance_id=json_extract(rebind.payload_json,'$.autoRouteRefusals[#-1].selection.instanceId')
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts next
          WHERE next.attempt_id=json_extract(rebind.payload_json,'$.activeAttemptId')
            AND next.thread_id=a.thread_id AND next.run_id=a.run_id
            AND next.attempt_ordinal=a.attempt_ordinal+1
            AND next.provider_instance_id=json_extract(rebind.payload_json,'$.autoRoute.selection.instanceId')
        )
      WHERE a.run_id IN (SELECT value FROM json_each(${runIds}))
      GROUP BY a.attempt_id ORDER BY a.run_id, a.attempt_ordinal`
    : [];
  const runAttempts = Map.groupBy(attempts, (attempt) => attempt.run_id);
  const dispatches = new Map(
    [...outcomes].flatMap(([sample, rows]) =>
      rows.length === 1
        ? [[sample, dispatchEvidence(sample, runAttempts.get(rows[0]!.run_id) ?? [])] as const]
        : [],
    ),
  );
  const members =
    !runs.size && !tasks.size
      ? []
      : yield* sql<Participant>`
    WITH touched AS (
      SELECT s.thread_id, COALESCE(CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json, '$.workflowParticipation.declaredBy') END, s.subagent_id) AS owner
      FROM orchestration_v2_projection_subagents s
      WHERE s.thread_id IN (SELECT value FROM json_each(${encodeIds(results.map((r) => r.thread_id))}))
        AND s.run_id IN (SELECT value FROM json_each(${runIds}))
        AND CASE WHEN json_valid(s.payload_json) THEN json_type(s.payload_json, '$.workflowParticipation') END = 'object'
      UNION
      SELECT s.thread_id, COALESCE(CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json, '$.workflowParticipation.declaredBy') END, s.subagent_id)
      FROM orchestration_v2_projection_subagents s WHERE s.subagent_id IN (SELECT value FROM json_each(${encodeIds([...tasks.keys()])}))
        AND CASE WHEN json_valid(s.payload_json) THEN json_type(s.payload_json, '$.workflowParticipation') END = 'object'
    )
    SELECT touched.owner, s.subagent_id AS task, s.run_id AS run, s.driver, s.status,
      json_extract(s.payload_json,'$.workflowParticipation.participant') AS participant,
      CASE WHEN json_valid(root.payload_json) THEN json_extract(root.payload_json,'$.workflowParticipation.rounds') END AS rounds,
      json_extract(s.payload_json,'$.modelSelection') AS selection, json_extract(s.payload_json,'$.workflowRole') AS role,
      json_extract(s.payload_json,'$.remoteChild.environmentId') AS remote,
      (s.status IN ('pending','running','waiting','idle') OR s.completion_delivery_state IN ('pending','claimed')
        OR parent.status IN ('queued','preparing','starting','running','waiting')
        OR observer.status IN ('queued','preparing','starting','running','waiting')) AS in_flight
    FROM touched JOIN orchestration_v2_projection_subagents root ON root.thread_id=touched.thread_id AND root.subagent_id=touched.owner
    JOIN orchestration_v2_projection_subagents s ON s.thread_id=touched.thread_id AND
      COALESCE(CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json, '$.workflowParticipation.declaredBy') END, s.subagent_id)=touched.owner
    LEFT JOIN orchestration_v2_projection_runs parent ON parent.run_id=s.run_id
    LEFT JOIN orchestration_v2_projection_runs observer ON observer.run_id=COALESCE(
      json_extract(s.payload_json,'$.completionDelivery.observedByRunId'),json_extract(s.payload_json,'$.terminalResultObservation.runId'))
    WHERE CASE WHEN json_valid(s.payload_json) THEN json_type(s.payload_json, '$.workflowParticipation') END = 'object' ORDER BY touched.owner,s.updated_at,s.subagent_id`;
  const panels: Array<{
    requests: Set<Sample>;
    required: number;
    completed: number;
    status: "full" | "partial" | "pending" | "noStart" | "unknown";
  }> = [];
  const declared = new Set<Sample>();
  for (const [owner, group] of Map.groupBy(members, (m) => m.owner)) {
    const requests = new Set(
      group.flatMap((m) => [...(tasks.get(m.task) ?? []), ...(runs.get(m.run) ?? [])]),
    );
    const plan = Option.getOrUndefined(decodeRounds(group[0]?.rounds));
    if (!plan) continue;
    for (const original of tasks.get(owner) ?? []) declared.add(original);
    const full = completedRounds(plan, group);
    panels.push({
      requests,
      required: plan.length,
      completed: full.count,
      status:
        full.count === plan.length
          ? "full"
          : group.some((m) => m.in_flight)
            ? "pending"
            : full.uncertain
              ? "unknown"
              : "partial",
    });
  }
  for (const sample of samples) {
    if (sample.requested_rounds === null || declared.has(sample)) continue;
    panels.push({
      requests: new Set([sample]),
      required: sample.requested_rounds,
      completed: 0,
      status:
        sample.funding_evidence === "known" && !sample.actual_route && !outcomes.has(sample)
          ? "noStart"
          : "unknown",
    });
  }
  const panelRequests = new Set(panels.flatMap((p) => [...p.requests]));
  function cohort(selected: readonly Sample[]) {
    const set = new Set(selected);
    const associated = panels.filter(
      (p) => p.requests.size && [...p.requests].every((s) => set.has(s)),
    );
    const count = (status: string) => associated.filter((p) => p.status === status).length;
    const linked = selected.flatMap((sample) => {
      const rows = outcomes.get(sample);
      return rows?.length === 1 ? [{ sample, run: rows[0]! }] : [];
    });
    const evidence = selected.map((sample) => dispatches.get(sample));
    const actual = evidence.filter((value) => value?.kind === "started");
    const terminal = linked.filter(({ run }) => isOrchestrationV2TerminalRunStatus(run.status));
    const knownFailures = terminal.filter(
      ({ run }) => run.status !== "failed" || run.failure !== null,
    );
    const times = selected
      .flatMap((sample) => {
        const proof = dispatches.get(sample);
        const latency =
          proof?.kind === "started" && proof.timedStart !== null && sample.requested_ms != null
            ? Date.parse(proof.timedStart) - sample.requested_ms
            : NaN;
        return Number.isFinite(latency) && latency >= 0 ? [latency] : [];
      })
      .sort((a, b) => a - b);
    const useful = terminal.flatMap(({ sample, run }) => {
      const proof = dispatches.get(sample);
      return sample.reason === "upcoming_reset" &&
        sample.reset_ms !== null &&
        sample.proposed_route !== null &&
        proof?.kind === "started" &&
        proof.timedStart !== null &&
        sample.proposed_route === proof.route
        ? [run.status === "completed" && Date.parse(proof.timedStart) < sample.reset_ms]
        : [];
    });
    return {
      requested: selected.length,
      linkedRuns: linked.length,
      ordinary: {
        requested: selected.filter((s) => !panelRequests.has(s)).length,
        terminal: terminal.filter(({ sample }) => !panelRequests.has(sample)).length,
        completed: terminal.filter(
          ({ sample, run }) => !panelRequests.has(sample) && run.status === "completed",
        ).length,
      },
      terminal: terminal.length,
      completed: terminal.filter(({ run }) => run.status === "completed").length,
      quotaStops: {
        count: knownFailures.filter(
          ({ run }) => run.status === "failed" && run.failure === "usage_limit",
        ).length,
        known: knownFailures.length,
      },
      plannedVersusDispatched: {
        mismatches: actual.filter((v) => !v.matches).length,
        acceptedRebinds: actual.filter((v) => v.rebound).length,
        known: actual.length,
      },
      dispatchEvidence: {
        nativeStarts: actual.length,
        refusedBeforeSend: evidence.filter((value) => value?.kind === "refused").length,
        unknown: evidence.filter((value) => !value || value.kind === "unknown").length,
      },
      ambiguousRunLinks: selected.filter((s) => (outcomes.get(s)?.length ?? 0) > 1).length,
      incompleteFundingDecisions: selected.filter((s) => s.funding_evidence === "unknown").length,
      proposalsUsingMeasuredInventory: selected.filter((s) => s.inventory === "measured").length,
      forecastDecisions: selected.filter(
        (s) => s.reason === "depletion_balance" || s.reason === "upcoming_reset",
      ).length,
      vsRotation: compareWithRotation(selected),
      startLatency: {
        p95Ms: times.length ? times[Math.ceil(times.length * 0.95) - 1] : null,
        known: times.length,
      },
      completedTurnsStartedBeforeSelectedReset: {
        count: useful.filter(Boolean).length,
        known: useful.length,
      },
      panels: {
        requested: associated.length,
        full: count("full"),
        partial: count("partial"),
        noStart: count("noStart"),
        pending: count("pending"),
        unknown: count("unknown"),
        requiredRounds: associated.reduce((n, p) => n + p.required, 0),
        completedRounds: associated.reduce((n, p) => n + p.completed, 0),
      },
      avoidableUnavailability: null,
      actualPaidUsd: null,
      qualityAccepted: null,
      duplicateExecutions: null,
      lostOwnedResults: null,
    };
  }
  return {
    schemaVersion: 3,
    migrationPresent: !!table,
    sinceMs,
    auto: cohort(samples),
  };
});

export const readQuotaShadowReport = (sinceMs: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(readReport(sinceMs))).pipe(
    NodeSqliteClient.readOnly,
  );
