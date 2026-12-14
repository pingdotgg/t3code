import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RunAttemptId,
  ThreadId,
  ProviderThreadId,
  ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import type { ServerProviderFunding } from "@t3tools/contracts/model";
import type {
  AutoRouteDecision,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as EventStore from "../persistence/OrchestrationEventStore.ts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { readQuotaRotationStarts } from "./AutoQuotaHistory.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { recordQuotaShadow } from "./AutoQuotaShadow.ts";
import { readQuotaShadowReport } from "./autoQuotaReport.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const selection = {
  instanceId: ProviderInstanceId.make("private-account"),
  model: "private-model",
  options: [
    { id: "effort", value: "xhigh" },
    { id: "tier", value: "standard" },
  ],
};
const atMs = Date.parse("2026-11-26T08:00:00Z");
const proposed: AutoRouteDecision = {
  version: 1,
  driver: ProviderDriverKind.make("custom"),
  selection,
  entitlement: null,
  decidedAt: "2026-11-26T08:00:00Z",
  workClass: "interactive",
  reason: "upcoming_reset",
  alternative: null,
  observedAt: "2026-11-26T07:59:00Z",
  resetsAt: "2026-11-26T09:00:00Z",
  inventory: "measured",
};
const sample = {
  requestId: "private-command",
  projectId: "private-project",
  workClass: "interactive" as const,
  proposed,
  rotation: { ...selection, options: [...selection.options].reverse() },
  atMs,
  requestedAtMs: atMs,
  fundingEvidence: "known" as const,
};

const threadId = ThreadId.make("thread");
const fixtureLayer = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const makeFixture = Effect.fn("AutoQuotaShadow.testFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* EventStore.OrchestrationEventStore;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES (${threadId},${sample.projectId},'title','custom','full-access','default','today','today','{}')`;
  let sequence = 0;
  let ordinal = 0;
  const providerTurnOrdinals = new Map<ProviderThreadId, number>();
  const persist = (events: readonly OrchestrationV2DomainEvent[], request?: string) =>
    store
      .appendAgentEvents({
        events,
        ...(request === undefined ? {} : { commandId: CommandId.make(request) }),
      })
      .pipe(Effect.andThen(Effect.forEach(events, projection.apply, { discard: true })));
  const event = (run: OrchestrationV2Run, when: number) => ({
    id: EventId.make("event-" + ++sequence),
    threadId,
    runId: run.id,
    occurredAt: DateTime.makeUnsafe(when),
  });
  const create = (request: string, id: string, fields?: Partial<OrchestrationV2Run>) => {
    const run: OrchestrationV2Run = {
      id: RunId.make(id),
      threadId,
      ordinal: ++ordinal,
      providerInstanceId: selection.instanceId,
      modelSelection: selection,
      providerThreadId: ProviderThreadId.make("native-thread-" + id),
      userMessageId: MessageId.make("message-" + id),
      rootNodeId: NodeId.make("root-" + id),
      activeAttemptId: RunAttemptId.make("attempt-" + id),
      status: "queued",
      requestedAt: DateTime.makeUnsafe(atMs),
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...fields,
    };
    return persist([{ ...event(run, atMs), type: "run.created", payload: run }], request).pipe(
      Effect.as(run),
    );
  };
  const makeAttempt = (run: OrchestrationV2Run, attemptOrdinal = 1): OrchestrationV2RunAttempt => ({
    id: run.activeAttemptId!,
    runId: run.id,
    attemptOrdinal,
    rootNodeId: run.rootNodeId!,
    providerInstanceId: run.providerInstanceId,
    providerThreadId: run.providerThreadId!,
    providerTurnId: null,
    reason: attemptOrdinal === 1 ? "initial" : "retry",
    status: "pending",
    startedAt: null,
    completedAt: null,
  });
  const refuse = (run: OrchestrationV2Run, replacement?: AutoRouteDecision) => {
    const previous = makeAttempt(run);
    const refused = { ...run, autoRouteRefusals: [proposed] };
    if (!replacement) {
      return persist([
        {
          ...event(run, atMs),
          type: "run-attempt.created",
          payload: {
            ...previous,
            status: "failed",
            completedAt: DateTime.makeUnsafe(atMs),
          },
        },
        {
          ...event(run, atMs),
          type: "run.updated",
          payload: {
            ...refused,
            status: "failed",
            completedAt: DateTime.makeUnsafe(atMs),
          },
        },
      ]).pipe(Effect.as(refused));
    }
    const rebound = {
      ...refused,
      activeAttemptId: RunAttemptId.make("replacement-" + run.id),
      providerThreadId: ProviderThreadId.make("replacement-thread-" + run.id),
      providerInstanceId: replacement.selection.instanceId,
      modelSelection: replacement.selection,
      autoRoute: replacement,
      status: "starting" as const,
    };
    return persist(
      [
        {
          ...event(run, atMs),
          type: "run-attempt.updated",
          payload: {
            ...previous,
            status: "superseded",
            completedAt: DateTime.makeUnsafe(atMs),
          },
        },
        { ...event(run, atMs), type: "run-attempt.created", payload: makeAttempt(rebound, 2) },
        { ...event(run, atMs), type: "run.updated", payload: rebound },
      ],
      "auto-refusal:" + previous.id,
    ).pipe(Effect.as(rebound));
  };
  const start = (
    run: OrchestrationV2Run,
    when: number,
    options: {
      strength?: "strong" | "weak";
      displaced?: boolean;
      metered?: boolean;
      attemptOrdinal?: number;
      status?: "completed" | "failed";
    } = {},
  ) => {
    const startedAt = DateTime.makeUnsafe(when);
    const attempt = makeAttempt(run, options.attemptOrdinal);
    const turnOrdinal = (providerTurnOrdinals.get(attempt.providerThreadId) ?? 0) + 1;
    if (options.strength !== undefined) {
      providerTurnOrdinals.set(attempt.providerThreadId, turnOrdinal);
    }
    return persist([
      {
        ...event(run, when),
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "running",
          startedAt,
        },
      },
      {
        ...event(run, when),
        type: "run.updated",
        payload: { ...run, status: "running", startedAt },
      },
      ...(options.strength === undefined
        ? []
        : [
            {
              ...event(run, when),
              type: "provider-turn.updated" as const,
              payload: {
                id: ProviderTurnId.make("provider-turn-" + sequence),
                runAttemptId: attempt.id,
                providerThreadId: attempt.providerThreadId,
                nodeId: options.displaced ? NodeId.make("unrelated-node") : attempt.rootNodeId,
                nativeTurnRef: {
                  nativeId: "provider-native-turn-" + sequence,
                  driver: proposed.driver,
                  strength: options.strength,
                },
                ...(options.metered
                  ? {
                      turnTokenUsage: {
                        usageScope: "main_agent" as const,
                        usageStatus: "complete" as const,
                        inputTokens: 12,
                        outputTokens: 8,
                        hasSubagents: false,
                      },
                    }
                  : {}),
                ordinal: turnOrdinal,
                startedAt,
                completedAt: null,
                status: "running" as const,
              },
            },
          ]),
      {
        ...event(run, when + 100),
        type: "run.updated",
        payload: {
          ...run,
          startedAt,
          status: options.status ?? "completed",
          completedAt: DateTime.makeUnsafe(when + 100),
        },
      },
    ]);
  };
  return { create, refuse, start };
});

it.effect(
  "keeps the first pre-dispatch comparison and correlates actual run and workflow outcomes without storing identifying labels",
  () =>
    Effect.gen(function* () {
      // Fork 57 is the last migration before the shadow table, as main's upstream 132 was.
      yield* runMigrations({ toCodeShipMigrationInclusive: 57 });
      const sqlBeforeShadow = yield* SqlClient.SqlClient;
      expect(
        yield* sqlBeforeShadow`SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_quota_shadow'`,
      ).toEqual([]);
      expect((yield* readQuotaShadowReport(0)).migrationPresent).toBe(false);
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const { create, start, refuse } = yield* makeFixture();
      yield* create(sample.requestId, "old");
      yield* recordQuotaShadow(sample);
      const run = yield* create(sample.requestId, "run");
      yield* recordQuotaShadow({ ...sample, proposed: null });
      const rows = yield* sql`SELECT * FROM auto_quota_shadow`;
      expect(rows).toHaveLength(1);
      expect(encode(rows)).not.toContain("private-");

      yield* start(run, atMs + 2000, { strength: "weak" });
      yield* start(run, atMs + 2000, { strength: "strong", displaced: true });
      const setup = yield* readQuotaShadowReport(0);
      expect(setup.auto).toMatchObject({
        plannedVersusDispatched: { known: 0 },
        startLatency: { known: 0, p95Ms: null },
        dispatchEvidence: { nativeStarts: 0, refusedBeforeSend: 0, unknown: 1 },
      });
      yield* start(run, atMs + 2000, { strength: "strong" });
      const rounds = [
        {
          id: "first",
          minimumDistinctDrivers: 2,
          participants: [{ id: "author" }, { id: "critic" }],
        },
        { id: "later", participants: [{ id: "review" }] },
      ];
      const member = (
        id: string,
        participant: string,
        driver: string,
        status: string,
      ) => sql`INSERT INTO orchestration_v2_projection_subagents(
      subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${id},'thread','run','root',${driver},${driver},'app_owned',${status},'today','delivered',
      ${encode({ workflowParticipation: { participant, ...(id === "owner" ? { rounds } : { declaredBy: "owner" }) }, modelSelection: selection })})`;
      yield* member("owner", "author", "custom", "completed");
      yield* member("same-provider", "critic", "custom", "completed");
      yield* member("later", "review", "custom", "completed");
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(
      subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('broken','thread','run','root','custom','custom','app_owned','completed','today','delivered','{broken')`;
      let report = yield* readQuotaShadowReport(0);
      expect(report.auto).toMatchObject({
        requested: 1,
        completed: 1,
        vsRotation: { comparable: 1, different: 0 },
        startLatency: { known: 1, p95Ms: 2000 },
        panels: { requested: 1, full: 0, partial: 1, requiredRounds: 2, completedRounds: 1 },
        completedTurnsStartedBeforeSelectedReset: { count: 1, known: 1 },
        actualPaidUsd: null,
        qualityAccepted: null,
      });
      yield* member("zz-later-retry", "critic", "other", "completed");
      report = yield* readQuotaShadowReport(0);
      expect(report.auto.panels).toMatchObject({ full: 1, completedRounds: 2 });
      const later = atMs + 1;
      expect((yield* readQuotaShadowReport(later)).auto.requested).toBe(0);
      yield* recordQuotaShadow({
        ...sample,
        atMs: later,
        requestId: "missing-workspace-proof",
        proposed: null,
        requestedRounds: 2,
        fundingEvidence: "unknown",
      });
      const missingProof = yield* readQuotaShadowReport(later);
      expect(missingProof.auto).toMatchObject({
        incompleteFundingDecisions: 1,
        panels: { noStart: 0, unknown: 1 },
      });

      yield* recordQuotaShadow({
        ...sample,
        atMs: later,
        requestId: "no-capacity",
        proposed: null,
        requestedRounds: 2,
      });
      yield* recordQuotaShadow({
        ...sample,
        atMs: later,
        requestId: "unlinked",
        requestedRounds: 1,
      });
      report = yield* readQuotaShadowReport(later);
      expect(report.auto).toMatchObject({
        requested: 3,
        linkedRuns: 0,
        startLatency: { known: 0, p95Ms: null },
        panels: { noStart: 1, unknown: 2 },
      });
      yield* recordQuotaShadow({ ...sample, atMs: later, requestId: "mismatch" });
      const failedRun = yield* create("mismatch", "failed", {
        modelSelection: { ...selection, model: "unexpected" },
      });
      yield* start(failedRun, atMs + 2500, { strength: "strong", status: "failed" });
      const failure = (
        id: string,
        node: string,
        ordinal: number,
        kind: string,
      ) => sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,run_id,node_id,ordinal,type,status,updated_at,payload_json)
        VALUES (${id},'thread','failed',${node},${ordinal},'error','failed','today',${encode({ failure: { class: kind } })})`;
      yield* failure("root", "root-failed", 1, "usage_limit");
      yield* failure("other", "child-failed", 2, "permission_error");
      const failed = yield* readQuotaShadowReport(later);
      expect(failed.auto).toMatchObject({
        quotaStops: { known: 1, count: 1 },
        plannedVersusDispatched: { known: 1, mismatches: 1 },
        ordinary: { requested: 1, terminal: 1, completed: 0 },
      });
      const retryTime = atMs + 2;
      const runId = RunId.make("rebound");
      const replacement = {
        ...proposed,
        selection: { ...selection, instanceId: ProviderInstanceId.make("fallback") },
      };
      const original = {
        ...sample,
        requestId: "initial-auto",
        atMs: retryTime,
      };
      yield* recordQuotaShadow(original);
      const initial = yield* create(original.requestId, runId, { autoRoute: proposed });
      yield* recordQuotaShadow({
        ...original,
        requestId: "auto-refusal:attempt",
        retryOfRunId: runId,
        proposed: replacement,
      });
      const reboundRun = yield* refuse(initial, replacement);
      yield* recordQuotaShadow({
        ...original,
        requestId: "auto-refusal:stale",
        retryOfRunId: runId,
        proposed: null,
        requestedRounds: 2,
      });
      yield* start(reboundRun, atMs + 3000, { strength: "strong", attemptOrdinal: 2 });
      const rebound = yield* readQuotaShadowReport(retryTime);
      expect(rebound.auto).toMatchObject({
        requested: 1,
        completed: 1,
        plannedVersusDispatched: { known: 1, mismatches: 0, acceptedRebinds: 1 },
        panels: { noStart: 0 },
      });
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json=json_set(payload_json, '$.modelSelection.model', 'later-selection')
        WHERE run_id=${runId}`;
      expect((yield* readQuotaShadowReport(retryTime)).auto.plannedVersusDispatched).toEqual({
        known: 1,
        mismatches: 0,
        acceptedRebinds: 1,
      });
      yield* recordQuotaShadow({ ...original, requestId: "refused-before-send" });
      const refused = yield* create("refused-before-send", "refused", { autoRoute: proposed });
      yield* refuse(refused);
      yield* recordQuotaShadow({ ...original, requestId: "ambiguous-send" });
      const ambiguous = yield* create("ambiguous-send", "ambiguous", { autoRoute: proposed });
      yield* start(ambiguous, atMs + 4000, { strength: "weak", status: "failed" });
      const attempts = yield* readQuotaShadowReport(retryTime);
      expect(attempts.auto).toMatchObject({
        plannedVersusDispatched: { known: 1, acceptedRebinds: 1, mismatches: 0 },
        dispatchEvidence: { nativeStarts: 1, refusedBeforeSend: 1, unknown: 1 },
      });
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("persists a verified winner even when another account has no funding proof", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make(sample.projectId);
    const providers = ["first", "second", "unknown"].map((id) => ({
      instanceId: ProviderInstanceId.make(id),
      driver: proposed.driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      checkedAt: proposed.decidedAt,
      auth: {
        status: "authenticated" as const,
        fundingScope: "workspace" as const,
        email: id + "@example.com",
      },
      models: [{ slug: "main", name: "main", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
    }));
    const [first, second, other] = providers.map((p) => p.instanceId);
    const routing = AutoQuotaRouting.layer.pipe(
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          quotaCandidateContext: () =>
            Effect.succeed({
              projectId,
              nowMs: atMs,
              providers,
              selections: providers.map((p) => ({ instanceId: p.instanceId, model: "main" })),
              executableInstanceIds: new Set(providers.map((p) => p.instanceId)),
              workspaceFundingByModel: new Map<
                ProviderInstanceId,
                ReadonlyMap<string, ServerProviderFunding>
              >([
                [first!, new Map([["main", "included"]])],
                [second!, new Map([["main", "included"]])],
                [other!, new Map([["main", "unknown"]])],
              ]),
              catalogEvidence: "unknown" as const,
              mcpSignInsNeeded: new Map(),
              recordedLimits: new Map(),
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: Object.fromEntries(
                  providers.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
                ),
              },
            }),
        }),
      ),
    );
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "AutoQuotaRouting.candidates") spans.push(span);
        return span;
      },
    });
    yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      yield* routes.select({
        requestId: CommandId.make("mixed-funding"),
        projectId,
        cwd: "/workspace",
        workClass: "interactive",
        accepts: () => true,
      });
    }).pipe(Effect.provide(routing), Effect.withTracer(tracer));
    expect(spans.map((span) => span.attributes.get("auto.comparison_failure"))).toEqual([
      "missing_arrivals",
    ]);
    expect(
      yield* sql`SELECT funding_evidence, json_extract(exclusions_json, '$[0].reason') AS dropped
      FROM auto_quota_shadow`,
    ).toEqual([{ funding_evidence: "known", dropped: "funding_unverified" }]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("a refused workflow participant is named instead of a funding shortfall", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const projectId = ProjectId.make(sample.projectId);
    const provider = {
      instanceId: ProviderInstanceId.make("funded"),
      driver: proposed.driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      checkedAt: proposed.decidedAt,
      auth: { status: "authenticated" as const, fundingScope: "workspace" as const },
      models: [{ slug: "main", name: "main", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
    };
    const routing = AutoQuotaRouting.layer.pipe(
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          quotaCandidateContext: () =>
            Effect.succeed({
              projectId,
              nowMs: atMs,
              providers: [provider],
              selections: [{ instanceId: provider.instanceId, model: "main" }],
              executableInstanceIds: new Set([provider.instanceId]),
              workspaceFundingByModel: new Map<
                ProviderInstanceId,
                ReadonlyMap<string, ServerProviderFunding>
              >([[provider.instanceId, new Map([["main", "included"]])]]),
              catalogEvidence: "unknown" as const,
              mcpSignInsNeeded: new Map(),
              recordedLimits: new Map(),
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  [provider.instanceId]: { driver: provider.driver, enabled: true },
                },
              },
            }),
        }),
      ),
    );

    const refused = yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      return yield* routes.select({
        requestId: CommandId.make("finished-workflow"),
        projectId,
        cwd: "/workspace",
        workClass: "delegated",
        workflow: { declaredBy: NodeId.make("finished"), participant: "critic" },
        accepts: () => true,
      });
    }).pipe(Effect.provide(routing), Effect.flip);

    expect(refused).toMatchObject({
      _tag: "QuotaRouteUnavailable",
      message: expect.stringMatching(
        /^Workflow refusal \[declaration_inactive\]: Workflow declaration "finished" is not active/,
      ),
    });
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("dates a request from before its delayed workspace lookup", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const readingWorkspace = yield* Deferred.make<void>();
    const workspace = yield* Deferred.make<void>();
    const projectId = ProjectId.make(sample.projectId);
    const routing = AutoQuotaRouting.layer.pipe(
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Deferred.succeed(readingWorkspace, undefined).pipe(
              Effect.andThen(Deferred.await(workspace)),
              Effect.as(
                Option.some({
                  id: projectId,
                  title: "Test project",
                  workspaceRoot: "/workspace",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
                  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
                  deletedAt: null,
                }),
              ),
            ),
        }),
      ),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          quotaCandidateContext: () =>
            Effect.map(DateTime.now, (time) => ({
              projectId,
              nowMs: DateTime.toEpochMillis(time),
              providers: [],
              selections: [],
              executableInstanceIds: new Set<ProviderInstanceId>(),
              mcpSignInsNeeded: new Map(),
              recordedLimits: new Map(),
              settings: DEFAULT_SERVER_SETTINGS,
            })),
        }),
      ),
    );
    const requestId = CommandId.make("slow-workspace");
    const waiting = yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      yield* routes
        .select({ requestId, projectId, workClass: "interactive", accepts: () => true })
        .pipe(Effect.ignore);
    }).pipe(Effect.provide(routing), Effect.forkChild);
    yield* Deferred.await(readingWorkspace);
    yield* TestClock.adjust("3 seconds");
    yield* Deferred.succeed(workspace, undefined);
    yield* Fiber.join(waiting);

    const rows = yield* sql<{
      readonly requested_ms: number;
      readonly observed_ms: number;
      readonly funding_evidence: string;
    }>`
      SELECT requested_ms, observed_ms, funding_evidence FROM auto_quota_shadow`;
    expect(rows).toEqual([
      { requested_ms: atMs, observed_ms: atMs + 3000, funding_evidence: "unknown" },
    ]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("rotates once per logical demand and excludes setup and displaced starts", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const { create, start } = yield* makeFixture();
    const demandId = "demand:" + "1".repeat(64);
    const selectionA = selection;
    const alternate = { ...selectionA, instanceId: ProviderInstanceId.make("alternate") };
    const first = yield* create("first", "first", { demandId, modelSelection: selectionA });
    yield* start(first, atMs + 1000, { strength: "strong" });
    const duplicate = yield* create("retry", "retry", {
      demandId,
      providerInstanceId: alternate.instanceId,
      modelSelection: alternate,
    });
    yield* start(duplicate, atMs + 2000, { strength: "strong" });
    const setup = yield* create("setup", "setup", { modelSelection: selectionA });
    yield* start(setup, atMs + 3000, { strength: "weak" });
    const displaced = yield* create("displaced", "displaced", { modelSelection: selectionA });
    yield* start(displaced, atMs + 4000, { strength: "strong", displaced: true });
    const next = yield* create("next", "next", {
      providerInstanceId: alternate.instanceId,
      modelSelection: alternate,
    });
    yield* start(next, atMs + 5000, { strength: "weak", metered: true });

    const history = yield* readQuotaRotationStarts(
      [selectionA.instanceId, alternate.instanceId],
      DateTime.formatIso(DateTime.makeUnsafe(atMs)),
      DateTime.formatIso(DateTime.makeUnsafe(atMs + 6000)),
    );
    expect(history).toMatchObject([
      { demand: demandId, account: selectionA.instanceId, started: "2026-11-26T08:00:01.000Z" },
      { account: alternate.instanceId, started: "2026-11-26T08:00:05.000Z" },
    ]);
  }).pipe(Effect.provide(fixtureLayer)),
);
