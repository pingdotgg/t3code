import { expect, it } from "@effect/vitest";
import { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AutoCapabilityTier,
  AutoRouteExclusion,
  type AutoRoutingConstraints,
  type ModelSelection,
} from "@t3tools/contracts/modelSelection";
import { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderWorkflowParticipant } from "@t3tools/contracts/providerWorkflow";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { verifyInitializedAutoRoute } from "./autoQuotaRetry.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AccountRouting from "./AccountRouting.ts";
import { buildAntigravityModelsFromSession } from "../provider/AntigravityProvider.ts";
import { BUNDLED_MODEL_MANIFEST, resolveProviderCatalog } from "../provider/ModelManifest.ts";
import { resolveQuotaAwareAutoProfiles } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderMcp } from "../provider/ProviderMcp.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { autoQuotaCapacities } from "./autoQuotaCapacity.ts";
import { acceptedLinkedSeat, describeAutoRouteExclusions } from "./AutoQuotaRouting.ts";
import {
  chooseQuotaDestination,
  excludesQuotaVendor,
  quotaWorkflowSeats,
} from "./chooseQuotaDestination.ts";

const storedDecision = Schema.fromJsonString(AutoRouteDecision);
const encodeDecision = Schema.encodeSync(storedDecision);
const decodeDecision = Schema.decodeSync(storedDecision);
const now = Date.parse("2026-11-03T12:00:00Z");
const time = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(now + minutes * 60_000));
const projectId = ProjectId.make("local");
const source = NodeId.make("declaration");
const provider = (id: string): ServerProvider => ({
  driver: ProviderDriverKind.make(id),
  instanceId: ProviderInstanceId.make(id),
  installed: true,
  enabled: true,
  status: "ready",
  version: null,
  checkedAt: time(0),
  auth: { status: "authenticated", funding: "included" },
  slashCommands: [],
  skills: [],
  models: ["main", "alternative"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  usageLimits: {
    checkedAt: time(0),
    accountKey: id,
    windows: [
      {
        id: "included",
        label: "Included",
        scope: "account",
        kind: "other",
        windowDurationMins: 300,
        usedPercent: 90,
        resetsAt: time(600),
      },
    ],
  },
});
const providers = ["a", "b", "c"].map(provider);
const context = {
  projectId,
  providers,
  nowMs: now,
  selections: providers.map((p) => ({ instanceId: p.instanceId, model: "main" })),
  executableInstanceIds: new Set(providers.map((p) => p.instanceId)),
  mcpSignInsNeeded: new Map(),
  recordedLimits: new Map(),
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
    ),
  },
};
const [a, b, c] = providers.map((p) => p.driver) as [
  ProviderDriverKind,
  ProviderDriverKind,
  ProviderDriverKind,
];
it.effect(
  "records only the winning funding proof and explains unverified and skipped alternatives",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const [winner, peer, skipped] = providers as [ServerProvider, ServerProvider, ServerProvider];
      const result = yield* chooseQuotaDestination(
        {
          ...context,
          providers: providers.map((p) => ({
            ...p,
            auth: { ...p.auth, fundingScope: "workspace" as const },
          })),
          workspaceFundingByModel: new Map([
            [
              winner.instanceId,
              new Map([
                ["main", "included" as const],
                ["alternative", "unknown" as const],
              ]),
            ],
            [peer.instanceId, new Map([["main", "unknown" as const]])],
            [skipped.instanceId, new Map([["main", "included" as const]])],
          ]),
        },
        "interactive",
        { accepts: (p) => p.driver !== skipped.driver },
      );
      expect(result).toMatchObject({
        kind: "selected",
        decision: { driver: winner.driver },
        fundingEvidence: "known",
        exclusions: [
          { instanceId: peer.instanceId, reason: "funding_unverified", fundingSource: "workspace" },
          { instanceId: skipped.instanceId, reason: "not_eligible" },
        ],
      });
      expect(result.exclusions.every((row) => row.fundingIssue === undefined)).toBe(true);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("explains unverified managed Codex and Claude token logins even with quota left", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const accounts = ["codex", "codex", "claudeAgent"].map((driver, i): ServerProvider => {
      const codex = driver === "codex";
      const slug = codex ? "gpt-6.3-astra" : "claude-opus-5-5";
      return {
        ...provider(driver),
        instanceId: providers[i]!.instanceId,
        auth: {
          status: "authenticated",
          funding: "unknown",
          ...(codex
            ? { type: "chatgpt", subscriptionSharing: true }
            : { type: "oauthToken", fundingScope: "workspace" }),
        },
        models: [
          {
            slug,
            name: slug,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: codex ? "reasoningEffort" : "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "xhigh", label: "Extra high" }],
                },
              ],
            },
          },
        ],
      };
    });
    const result = yield* chooseQuotaDestination(
      { ...context, providers: accounts, selections: [] },
      "interactive",
    );
    expect(result.kind).toBe("unavailable");
    expect(result.exclusions.map((row) => row.reason)).toEqual(Array(3).fill("funding_unverified"));
    const stored = Schema.fromJsonString(Schema.Array(AutoRouteExclusion));
    const encoded = yield* Schema.encodeEffect(stored)(result.exclusions);
    const message = describeAutoRouteExclusions(yield* Schema.decodeEffect(stored)(encoded));
    expect(message.match(/Codex's own login/g)).toHaveLength(1);
    expect(message).toContain("Claude setup token");
    expect(message).toContain("extra usage");
    const codex = accounts[0]!;
    const restored = yield* selectAccount({
      ...codex,
      auth: { ...codex.auth, workspaceId: "verified", fundingScope: "workspace" },
    });
    expect(restored).toMatchObject({
      kind: "selected",
      decision: { selection: { instanceId: codex.instanceId } },
      exclusions: [],
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("preserves the actual observed time within the Auto clock skew allowance", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    for (const minutes of [2, 3]) {
      const result = yield* chooseQuotaDestination(
        {
          ...context,
          providers: providers.map((p) => ({
            ...p,
            usageLimits: { ...p.usageLimits!, checkedAt: time(minutes) },
          })),
        },
        "interactive",
      );
      expect(result).toMatchObject({
        kind: "selected",
        decision:
          minutes === 2
            ? { inventory: "measured", observedAt: time(2) }
            : { inventory: "unknown", observedAt: null },
      });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps discounted room out of the observed quota history", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const older = {
      ...context,
      providers: providers.map((p) => ({
        ...p,
        usageLimits: { ...p.usageLimits!, checkedAt: time(-45) },
      })),
    };
    yield* chooseQuotaDestination(older, "interactive");
    const sql = yield* SqlClient.SqlClient;
    const saved = yield* sql`SELECT DISTINCT observed_ms, percent_used FROM auto_quota_samples`;
    expect(saved).toEqual([{ observed_ms: Date.parse(time(-45)), percent_used: 90 }]);
    const window = autoQuotaCapacities(older)[0]!.routes[0]!.windows[0]!;
    expect(window.remainingPercent).toBeLessThan(10);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const rounds = [
  { id: "ideas", participants: [{ id: "first", role: "review", targets: [{ driverKind: a }] }] },
  {
    id: "review",
    participants: [
      {
        id: "second",
        role: "review",
        targets: [
          { driverKind: b, differentDriverFrom: ["first"] },
          { driverKind: c, differentDriverFrom: ["first"] },
        ],
      },
    ],
  },
] as const;

const seedRouteCosts = Effect.fn("chooseQuotaDestination.test.seedRouteCosts")(function* (
  input: Parameters<typeof autoQuotaCapacities>[0],
  sharedPool = false,
) {
  const sql = yield* SqlClient.SqlClient;
  let ordinal = 0;
  for (const account of autoQuotaCapacities(input)) {
    for (const [routeIndex, route] of account.routes.entries()) {
      const meter = route.windows[0]!.definitionKey!;
      // Independent samples price interactive and review turns; a design turn has no measured cost.
      for (let step = 0; step <= 6; step++) {
        const cycle = sharedPool ? 0 : -1_440 * routeIndex;
        const age = (sharedPool ? -180 + routeIndex * 70 : cycle - 100) + step * 10;
        const used = sharedPool
          ? 20 + routeIndex * 30 + step * (routeIndex === 0 ? 5 : 1)
          : 20 + step * 10;
        yield* sql`INSERT INTO auto_quota_samples VALUES (${account.key},${meter},${Date.parse(time(age))},${Date.parse(time(600 + cycle))},${used})`;
        if (!step) continue;
        const id =
          routeIndex === 0
            ? account.driver + "-" + step
            : account.driver + "-" + routeIndex + "-" + step;
        const start = time(age - 8),
          end = time(age - 7),
          role = step > 3 ? "review" : undefined;
        const payload = {
          modelSelection: route.selection,
          autoRoute: {
            driver: account.driver,
            entitlement: account.key,
            decidedAt: start,
            workClass: role ? "delegated" : "interactive",
            role,
          },
        };
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,completed_at,payload_json)
          VALUES (${id},'thread',${++ordinal},${account.driver},${route.selection.instanceId},'completed',${start},${end},${JSON.stringify(payload)})`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
          VALUES (${id},'thread',${id},1,${id},${account.driver},${id},'completed','{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns(provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,completed_at,payload_json)
          VALUES (${id},'thread',${id},${id},${id},1,'completed',${start},${end},'{}')`;
      }
    }
  }
});

it.effect(
  "prices declared future roles on this project and consumes an accepted seat only once",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
      yield* seedRouteCosts({
        ...context,
        selections: [
          ...context.selections,
          ...context.selections
            .filter((s) => s.instanceId !== providers[0]!.instanceId)
            .map((s) => ({ ...s, model: "alternative" })),
        ],
      });
      const first = yield* chooseQuotaDestination(context, "delegated", {
        declarationTaskId: source,
        workflow: { participant: "first", rounds },
      });
      expect(first).toMatchObject({
        kind: "selected",
        decision: { driver: a, role: "review", onCredits: false, protectedTurns: 0 },
        rotation: { instanceId: "a" },
      });
      const named = {
        declarationTaskId: source,
        workflow: {
          participant: "unique",
          rounds: [
            {
              id: "named",
              participants: [
                {
                  id: "unique",
                  targets: [{ driverKind: c, model: "alternative" }, { driverKind: b }],
                },
              ],
            },
          ],
        },
      } as const;
      const noDefault = {
        ...context,
        selections: context.selections.filter((s) => s.instanceId !== providers[2]!.instanceId),
      };
      const pin = yield* chooseQuotaDestination(noDefault, "delegated", named);
      expect(pin).toMatchObject({
        kind: "selected",
        decision: { driver: c, selection: { model: "alternative" } },
      });
      const workspace = {
        ...noDefault,
        providers: providers.map((p): ServerProvider =>
          p.driver === c ? { ...p, auth: { ...p.auth, fundingScope: "workspace" } } : p,
        ),
        workspaceFundingByModel: new Map([
          [providers[2]!.instanceId, new Map([["main", "included" as const]])],
        ]),
      };
      const fallback = yield* chooseQuotaDestination(workspace, "delegated", named);
      expect(fallback).toMatchObject({
        kind: "selected",
        decision: { driver: b, selection: { model: "main" } },
      });
      const proved = yield* chooseQuotaDestination(
        {
          ...workspace,
          workspaceFundingByModel: new Map([
            [providers[2]!.instanceId, new Map([["alternative", "included" as const]])],
          ]),
        },
        "delegated",
        named,
      );
      expect(proved).toMatchObject({
        kind: "selected",
        decision: { driver: c, selection: { model: "alternative" } },
      });
      const linkedSeat = {
        participant: {
          id: "next",
          role: "review",
          targets: [
            { driverKind: b, differentDriverFrom: ["earlier"] },
            { driverKind: c, model: "alternative" },
          ],
        },
        assignments: [["earlier", b]],
        excludedDrivers: [b],
      } as const;
      const unidentified = yield* chooseQuotaDestination(
        {
          ...context,
          providers: providers.map((p) => ({
            ...p,
            usageLimits: { ...p.usageLimits!, accountKey: undefined },
          })),
        },
        "delegated",
        { linkedSeat },
      );
      expect(unidentified.kind).toBe("unavailable");
      const unverified = yield* chooseQuotaDestination(workspace, "delegated", { linkedSeat });
      expect(unverified.kind).toBe("unavailable");
      const verified = yield* chooseQuotaDestination(
        {
          ...workspace,
          workspaceFundingByModel: new Map([
            [providers[2]!.instanceId, new Map([["alternative", "included" as const]])],
          ]),
        },
        "delegated",
        { linkedSeat },
      );
      expect(verified).toMatchObject({
        kind: "selected",
        decision: { driver: c, role: "review", selection: { model: "alternative" } },
      });
      const strictRounds = [
        rounds[0],
        {
          id: "review",
          participants: [
            {
              id: "second",
              role: "review",
              targets: [{ driverKind: b, differentDriverFrom: ["first"] }],
            },
          ],
        },
      ] as const;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'thread','a-1','a-1','a','a','app_owned','waiting','today','pending',
      ${JSON.stringify({ workflowParticipation: { participant: "first", rounds } })})`;
      const continuing = { workflow: { declaredBy: source, participant: "second" } } as const;
      expect((yield* quotaWorkflowSeats(projectId, continuing)).map((s) => s.id)).toEqual([
        "second",
      ]);
      const preferred = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b || p.driver === c,
      });
      expect(preferred).toMatchObject({
        kind: "selected",
        decision: { driver: c, reason: "workflow_headroom" },
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.workflowParticipation.rounds',json(${JSON.stringify(strictRounds)})) WHERE subagent_id=${source}`;
      const local = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b || p.driver === c,
      });
      expect(local).toMatchObject({
        kind: "selected",
        decision: { driver: c, reason: "workflow_required", protectedTurns: 0 },
        rotation: { instanceId: "b" },
      });
      const sole = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b,
      });
      expect(sole).toMatchObject({
        kind: "selected",
        decision: {
          driver: b,
          protectedTurns: 1,
          poolScope: "account",
          poolMinutes: 300,
          pool: expect.stringMatching(/^[a-f0-9]{16}$/),
        },
      });
      const continued = yield* chooseQuotaDestination(context, "delegated", continuing);
      expect(continued).toMatchObject({
        kind: "selected",
        decision: { driver: b, role: "review", protectedTurns: 0 },
      });
      const design = yield* chooseQuotaDestination(context, "delegated", {
        role: "design",
        accepts: (p) => p.driver === b,
      });
      expect(design.kind === "selected" && design.decision.protectedTurns).toBeUndefined();
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.workflowParticipation.rounds[1].participants[0].role','design') WHERE subagent_id=${source}`;
      const unknownFuture = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b,
      });
      expect(
        unknownFuture.kind === "selected" && unknownFuture.decision.protectedTurns,
      ).toBeUndefined();
      const stale = yield* chooseQuotaDestination(
        {
          ...context,
          projectId: ProjectId.make("other"),
          providers: providers.map((p) => ({
            ...p,
            usageLimits: { ...p.usageLimits!, checkedAt: time(-1_000) },
          })),
        },
        "interactive",
      );
      expect(stale).toMatchObject({
        kind: "selected",
        decision: {
          reason: "provider_rotation",
          comparisonUnavailable: true,
          inventory: "unknown",
          observedAt: time(-1_000),
        },
      });
      const foreign = yield* chooseQuotaDestination(
        { ...context, projectId: ProjectId.make("other") },
        "delegated",
        continuing,
      );
      expect(foreign).toMatchObject({
        kind: "unavailable",
        recovery: { kind: "unknown", selection: null },
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "reassigns only the unstarted local workflow task within its destination project and accepted constraints",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const child = ThreadId.make("child");
      const parent = ThreadId.make("parent");
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('parent','origin','test','a','full-access','default','today','today','{}'),('child','local','test','b','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES ('run','parent',1,'a','running','today','{}')`;
      const exchange = [
        {
          id: "ideas",
          minimumDistinctDrivers: 2,
          participants: [
            { id: "author", role: "design", targets: [{ model: "alternative" }] },
            { id: "critic", targets: [{ driverKind: b }, { driverKind: c }] },
          ],
        },
        {
          id: "follow-up",
          participants: [
            {
              id: "later",
              targets: [{ driverKind: a, differentDriverFrom: ["author"] }, { driverKind: c }],
            },
          ],
        },
      ] as const;
      const current = { participant: "author", rounds: exchange };
      const retry = {
        role: "design",
        workflow: current,
        declarationTaskId: source,
        requesterThreadId: child,
        retryWorkflowAssignment: { taskId: source, expectedDriver: b },
      } as const;
      const select = (opts: Parameters<typeof chooseQuotaDestination>[2], project = projectId) =>
        chooseQuotaDestination({ ...context, projectId: project }, "delegated", opts);
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,child_thread_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'parent','run','node','child','b','b','app_owned','pending','today','pending',${JSON.stringify({ workflowParticipation: current, workflowRole: "design", modelSelection: { instanceId: "b", model: "alternative" } })})`;
      const continued = {
        workflow: { participant: "critic", declaredBy: source },
        requesterThreadId: parent,
      };
      const first = yield* select(continued);
      expect(first).toMatchObject({ kind: "selected", decision: { driver: c } });
      for (const wrong of [
        { workflow: current, declarationTaskId: source, requesterThreadId: parent },
        { ...retry, requesterThreadId: parent },
        {
          ...retry,
          retryWorkflowAssignment: { ...retry.retryWorkflowAssignment, expectedDriver: a },
        },
        {
          ...retry,
          retryWorkflowAssignment: {
            ...retry.retryWorkflowAssignment,
            taskId: NodeId.make("other"),
          },
        },
        { ...retry, role: "review" as const },
        {
          ...retry,
          linkedSeat: { participant: { id: "bound" }, assignments: [], excludedDrivers: [] },
        },
      ])
        expect((yield* select(wrong)).kind).toBe("unavailable");
      expect((yield* select(retry, ProjectId.make("wrong-project"))).kind).toBe("unavailable");
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('peer','parent','run','node','a','a','app_owned','completed','today','delivered',${JSON.stringify({ workflowParticipation: { participant: "later", declaredBy: source }, modelSelection: { instanceId: "a", model: "main" } })})`;
      const next = yield* select({ ...retry, accepts: (p) => p.driver !== b });
      expect(next).toMatchObject({
        kind: "selected",
        decision: { driver: c, role: "design", selection: { model: "alternative" } },
      });
      // Without the peer's route, any of its targets may name the author, so only the original driver is safe.
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_remove(payload_json,'$.modelSelection') WHERE subagent_id='peer'`;
      expect(yield* select({ ...retry, accepts: (p) => p.driver !== b })).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "no_route",
          message: expect.stringContaining(`A reassignment keeps ${b}`),
        },
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status='completed' WHERE subagent_id=${source}`;
      expect((yield* select(retry)).kind).toBe("unavailable");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "routes a participant whose reference was skipped or ended, and keeps a later joiner off its driver",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('a-1','thread',1,'a','running','today','{}')`;
      const optional = [
        {
          id: "work",
          participants: [{ id: "lead" }, { id: "scout", maySkip: true }, { id: "builder" }],
        },
        {
          id: "check",
          participants: [
            { id: "critic", targets: [{ driverKind: a, differentDriverFrom: ["scout"] }] },
            { id: "auditor", targets: [{ differentDriverFrom: ["builder"] }] },
          ],
        },
      ];
      const member = (id: string, participant: string, driver: string, status: string) =>
        sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
        VALUES (${id},'thread','a-1','a-1',${driver},${driver},'app_owned',${status},'today','pending',
        ${JSON.stringify({
          workflowParticipation:
            id === source ? { participant, rounds: optional } : { participant, declaredBy: source },
          modelSelection: { instanceId: driver, model: "main" },
        })})`;
      const join = (participant: string, only?: ProviderDriverKind) =>
        chooseQuotaDestination(context, "delegated", {
          workflow: { declaredBy: source, participant },
          ...(only ? { accepts: (p: ServerProvider) => p.driver === only } : {}),
        });
      yield* member(source, "lead", "b", "waiting");

      const waitingAuditor = yield* join("auditor");
      const critic = yield* join("critic");
      yield* member("critic-task", "critic", "a", "running");
      const scoutOnCriticsDriver = yield* join("scout", a);
      const scout = yield* join("scout");
      yield* member("builder-task", "builder", "c", "failed");
      const auditor = yield* join("auditor");

      expect(waitingAuditor.kind).toBe("unavailable");
      expect(critic).toMatchObject({ kind: "selected", decision: { driver: a } });
      expect(scoutOnCriticsDriver).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "no_route",
          message: expect.stringContaining(
            `accepted participants whose target names "scout" in differentDriverFrom: critic (a)`,
          ),
        },
      });
      expect(scout).toMatchObject({
        kind: "selected",
        decision: { driver: expect.not.stringMatching(/^a$/) },
      });
      expect(auditor.kind).toBe("selected");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "names the workflow refusal instead of blaming funding when a participant is refused",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('a-1','thread',1,'a','running','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'thread','a-1','a-1','a','a','app_owned','waiting','today','pending',
      ${JSON.stringify({ workflowParticipation: { participant: "first", rounds } })})`;
      const join = (participant: string) =>
        chooseQuotaDestination(context, "delegated", {
          role: "review",
          workflow: { declaredBy: source, participant },
        });

      const taken = yield* join("first");
      const unknown = yield* join("third");
      const inactive = yield* chooseQuotaDestination(context, "delegated", {
        workflow: { declaredBy: NodeId.make("finished"), participant: "second" },
      });

      expect(taken).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "participant_taken",
          message: expect.stringContaining(`Active roster: first=${source} (waiting, a)`),
        },
      });
      expect(unknown).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "participant_unknown",
          message: expect.stringContaining("Declared participants: first, second"),
        },
      });
      expect(inactive).toMatchObject({
        kind: "unavailable",
        workflowRefusal: { reason: "declaration_inactive" },
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "blames no route on a workflow participant unless the task joins a declared workflow",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const unroutable = { ...context, executableInstanceIds: new Set<ProviderInstanceId>() };
      const solo = [
        { id: "solo", participants: [{ id: "writer", targets: [{ driverKind: a }] }] },
      ] as const;

      const bound = yield* chooseQuotaDestination(unroutable, "delegated", {
        linkedSeat: acceptedLinkedSeat(
          { driver: a, proof: "0123456789abcdef" },
          { instanceId: ProviderInstanceId.make("a"), model: "main" },
        ),
      });
      const participant = yield* chooseQuotaDestination(unroutable, "delegated", {
        declarationTaskId: NodeId.make("solo-declaration"),
        workflow: { participant: "writer", rounds: solo },
      });

      expect(bound.kind === "unavailable" ? bound.workflowRefusal : bound.kind).toBeUndefined();
      expect(participant).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "no_route",
          message: expect.stringContaining(`workflow participant "writer"`),
        },
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const selectAccount = (
  account: ServerProvider,
  options: NonNullable<ModelSelection["options"]> = [],
  pinnedModel?: string,
  verify: NonNullable<ProviderRegistry["Service"]["fundingForWorkspace"]> = ({ model, cwd }) =>
    Effect.succeed(cwd === "/project" && model !== "paid" ? "included" : "metered"),
  routingConstraints?: AutoRoutingConstraints,
) => {
  const seat: ProviderWorkflowParticipant = {
    id: "worker",
    targets: [
      { providerInstanceId: account.instanceId, ...(pinnedModel ? { model: pinnedModel } : {}) },
    ],
  };
  const request = {
    projectId,
    cwd: "/project",
    registered: new Set([account.instanceId]),
    requiredOptions: options,
    includeTierAlternatives:
      routingConstraints?.capabilityTier !== undefined || routingConstraints?.minTier !== undefined,
  };
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [account.instanceId]: { driver: account.driver, enabled: true } },
    }),
    Layer.mock(ProjectionStoreV2)({
      getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
    }),
    Layer.mock(ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
    Layer.mock(ProviderRegistry)({
      getProviders: Effect.succeed([account]),
      refreshUsageIfStale: () => Effect.succeed([account]),
      autoWorkspaceModels: ({ provider }) => Effect.succeed(provider.models),
      fundingForWorkspace: verify,
      streamChanges: Stream.empty,
    }),
  );
  return Effect.gen(function* () {
    const accounts = yield* AccountRouting.AccountRouting;
    const destination = {
      requiredOptions: options,
      routingConstraints,
      ...(pinnedModel
        ? {
            declarationTaskId: source,
            workflow: {
              participant: seat.id,
              rounds: [{ id: "work", participants: [seat] }] as const,
            },
          }
        : {}),
    };
    const seats = yield* quotaWorkflowSeats(projectId, destination);
    const candidates = yield* accounts.quotaCandidateContext({ ...request, seats });
    return yield* chooseQuotaDestination(candidates, "interactive", destination);
  }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(dependencies))));
};

it.effect("respects explicit native effort and uses the funded catalog model that can run", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const select = (...args: Parameters<typeof selectAccount>) =>
      selectAccount(...args).pipe(
        Effect.map((choice) => (choice.kind === "selected" ? choice.decision.selection : null)),
      );
    const effort = (value: string) => [{ id: "reasoningEffort", value }];
    const codex = provider("codex");
    const native = (values: string[], promptInjectedValues: string[] = []): ServerProvider => ({
      ...codex,
      models: [
        {
          ...codex.models[0]!,
          slug: "gpt-6.2-astra",
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Effort",
                type: "select",
                options: values.map((id) => ({ id, label: id })),
                promptInjectedValues,
              },
            ],
          },
        },
      ],
    });
    const profile = { instanceId: codex.instanceId, model: "gpt-6.2-astra" };
    expect
      .soft(yield* select(native(["high", "xhigh"])))
      .toEqual({ ...profile, options: effort("xhigh") });
    expect
      .soft(yield* select(native(["high", "xhigh"]), effort("high")))
      .toEqual({ ...profile, options: effort("high") });
    expect
      .soft(yield* select(native(["high"]), effort("high")))
      .toEqual({ ...profile, options: effort("high") });
    expect.soft(yield* select(native(["high", "xhigh"], ["high"]), effort("high"))).toBeNull();
    expect.soft(yield* select(native(["high"]))).toBeNull();

    const generic = provider("custom");
    const catalog = (usedPercent: number): ServerProvider => ({
      ...generic,
      auth: { ...generic.auth, fundingScope: "workspace" },
      models: ["paid", "z-default", "a-spare"].map((slug) => ({
        ...generic.models[0]!,
        slug,
        isDefault: slug === "z-default",
        capabilities:
          slug === "a-spare"
            ? { optionDescriptors: [{ type: "boolean", id: "vision", label: "Vision" }] }
            : null,
      })),
      usageLimits: {
        ...generic.usageLimits!,
        windows: [
          { ...generic.usageLimits!.windows[0]!, scope: { models: ["z-default"] }, usedPercent },
        ],
      },
    });
    const pick = (model: string) => ({ instanceId: generic.instanceId, model });
    expect.soft(yield* select(catalog(20))).toEqual(pick("z-default"));
    expect.soft(yield* select(catalog(100))).toEqual(pick("a-spare"));
    expect.soft(yield* select(catalog(100), [], "z-default")).toBeNull();
    const vision = [{ id: "vision", value: true }];
    expect
      .soft(yield* select(catalog(20), vision))
      .toEqual({ ...pick("a-spare"), options: vision });
    const workspace: ServerProvider = {
      ...generic,
      auth: { ...generic.auth, fundingScope: "workspace" },
      models: ["z-default", "a-spare", "unused"].map((slug) => ({
        ...generic.models[0]!,
        slug,
        isDefault: slug === "z-default",
      })),
    };
    const checked: string[] = [];
    expect(
      yield* select(workspace, [], undefined, ({ model }) => {
        checked.push(model);
        return Effect.succeed(model === "a-spare" ? "included" : "unknown");
      }),
    ).toEqual(pick("a-spare"));
    expect(checked).toEqual(["z-default", "a-spare"]);
    const expiring = { ...workspace, auth: { ...workspace.auth, loginExpiresAt: time(1) } };
    expect(
      yield* select(expiring, [], undefined, () =>
        TestClock.setTime(Date.parse(time(2))).pipe(Effect.as("included" as const)),
      ),
    ).toBeNull();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([false, true])(
  "keeps a reviewer's last turn available on the same login (shared pool: %s)",
  (sharedPool) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const generic = provider("custom");
      const models = ["z-default", "a-spare"].map((slug) => ({
        ...generic.models[0]!,
        slug,
        isDefault: slug === "z-default",
      }));
      const inventory = (defaultUsed: number) => {
        const windows: NonNullable<ServerProvider["usageLimits"]>["windows"] = sharedPool
          ? [{ ...generic.usageLimits!.windows[0]!, usedPercent: defaultUsed }]
          : models.map((model) => ({
              ...generic.usageLimits!.windows[0]!,
              id: model.slug,
              scope: { models: [model.slug] as const },
              usedPercent: model.isDefault ? defaultUsed : 80,
            }));
        return {
          ...context,
          settings: {
            ...context.settings,
            providerInstances: { [generic.instanceId]: { driver: generic.driver, enabled: true } },
          },
          providers: [{ ...generic, models, usageLimits: { ...generic.usageLimits!, windows } }],
          executableInstanceIds: new Set([generic.instanceId]),
          selections: models.map((model) => ({
            instanceId: generic.instanceId,
            model: model.slug,
          })),
        };
      };
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','custom','full-access','default','today','today','{}')`;
      yield* seedRouteCosts(inventory(80), sharedPool);
      const workflow = {
        participant: "coordinator",
        rounds: [
          {
            id: "work",
            participants: [
              { id: "coordinator" },
              { id: "reserved-review", role: "review", targets: [{ model: "z-default" }] },
            ],
          },
        ],
      };
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'thread','custom-1','custom-1','custom','custom','app_owned','waiting','today','pending',
        ${JSON.stringify({ workflowParticipation: workflow })})`;
      const selectWorkspace = (used: number) => {
        const [account] = inventory(used).providers;
        return selectAccount({ ...account!, auth: { ...generic.auth, fundingScope: "workspace" } });
      };
      const ample = yield* selectWorkspace(sharedPool ? 90 : 80);
      expect(ample).toMatchObject({
        kind: "selected",
        decision: { selection: { model: "z-default" } },
      });
      const constrained = yield* selectWorkspace(sharedPool ? 94 : 90);
      expect(constrained).toMatchObject({
        kind: "selected",
        decision: {
          selection: { instanceId: generic.instanceId, model: "a-spare" },
          reason: "workflow_required",
        },
      });
      if (sharedPool) {
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET payload_json = json_remove(payload_json, '$.workflowParticipation.rounds[0].participants[1].targets')
          WHERE subagent_id = ${source}`;
        const flexibleReview = yield* selectWorkspace(94);
        expect(flexibleReview).toMatchObject({
          kind: "selected",
          decision: { selection: { model: "z-default" } },
        });
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each(["profile", "generation"] as const)(
  "binds an unpooled admission to its private %s after a restart",
  (identity) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const destination = (label: string) => {
        const { usageLimits: _limits, ...base } = provider("adapter");
        const account = {
          ...base,
          auth: { ...base.auth, ...(identity === "profile" ? { profileId: label } : {}) },
        };
        return {
          ...context,
          providers: [account],
          settings: {
            ...context.settings,
            providerInstances: {
              [base.instanceId]: {
                driver: base.driver,
                enabled: true,
                ...(identity === "generation"
                  ? { config: { loginGeneration: { id: label, binding: "home" } } }
                  : {}),
              },
            },
          },
          executableInstanceIds: new Set([base.instanceId]),
          selections: [{ instanceId: base.instanceId, model: "main" }],
        };
      };
      const admitted = destination("b692a232-5d2a-46cb-b52b-49a0ddbb3f1b");
      const choice = yield* chooseQuotaDestination(admitted, "interactive");
      if (choice.kind !== "selected") throw new Error("Expected an admission");
      const decision = decodeDecision(encodeDecision(choice.decision));
      expect(decision.entitlement).toBeNull();
      expect(decision.accountBinding).toMatch(/^[a-f0-9]+$/);
      const verify = (active: typeof admitted, receipt = decision) =>
        verifyInitializedAutoRoute({
          decision: receipt,
          projectId,
          cwd: "/repo",
          threadId: ThreadId.make("thread"),
          registered: active.executableInstanceIds,
          registry: { observeAutoStartAccount: () => Effect.succeed(active.providers[0]!) },
          accounts: { quotaCandidateContext: () => Effect.succeed(active) },
        }).pipe(Effect.result);
      expect((yield* verify(admitted))._tag).toBe("Success");
      expect((yield* verify(destination("ba8fb6c7-5f2c-4b8b-9665-03f51b18ebe1")))._tag).toBe(
        "Failure",
      );
      const { accountBinding: _missing, ...legacy } = decision;
      expect((yield* verify(admitted, legacy))._tag).toBe("Failure");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("reads vendor families across driver kinds and multi-vendor model slugs", () => {
  const excludes = (family: string, driver: string, model: string) =>
    excludesQuotaVendor({ excludeVendorFamily: family }, ProviderDriverKind.make(driver), model);
  expect(excludes("claude", "claudeAgent", "claude-opus-5-5")).toBe(true);
  expect(excludes("codex", "codex", "gpt-6.2-astra")).toBe(true);
  expect(excludes("anthropic", "antigravity", "claude-opus-4-6-thinking")).toBe(true);
  expect(excludes("google", "antigravity", "claude-opus-4-6-thinking")).toBe(false);
  expect(excludes("openai", "antigravity", "gpt-oss-120b")).toBe(true);
  expect(excludes("anthropic", "opencode", "anthropic/claude-sonnet-4-5")).toBe(true);
  expect(excludes("grok", "opencode", "xai/grok-4")).toBe(true);
});

it.effect("honors Auto routing constraints over native profiles with available allowance", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const frontier = "gpt-6.2-astra";
    const fast = "gpt-6-luna";
    const account: ServerProvider = {
      ...provider("codex"),
      models: [frontier, fast].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              options: [{ id: "xhigh", label: "Extra high" }],
            },
          ],
        },
      })),
    };
    const input = {
      ...context,
      providers: [account],
      executableInstanceIds: new Set([account.instanceId]),
      selections: [{ instanceId: account.instanceId, model: frontier }],
    };
    const rows: ReadonlyArray<{
      routing: AutoRoutingConstraints;
      expected: string | null;
      exhausted?: string;
    }> = [
      { routing: {}, expected: frontier },
      { routing: { capabilityTier: "fast" }, expected: fast },
      { routing: { capabilityTier: "fast" }, exhausted: fast, expected: frontier },
      { routing: { capabilityTier: "deep" }, expected: frontier },
      { routing: { capabilityTier: "fast", minTier: "deep" }, expected: frontier },
      { routing: { minTier: "deep" }, exhausted: frontier, expected: null },
      { routing: { excludeVendorFamily: "openai", minTier: "deep" }, expected: frontier },
    ];
    for (const { routing, expected, exhausted } of rows) {
      const { usageLimits } = account;
      const accounts: readonly ServerProvider[] =
        exhausted && usageLimits
          ? [
              {
                ...account,
                usageLimits: {
                  ...usageLimits,
                  windows: [
                    ...usageLimits.windows,
                    {
                      ...usageLimits.windows[0]!,
                      id: "model-limit",
                      scope: { models: [exhausted] },
                      usedPercent: 100,
                    },
                  ],
                },
              },
            ]
          : input.providers;
      const choice = yield* chooseQuotaDestination({ ...input, providers: accounts }, "delegated", {
        routingConstraints: routing,
      });
      expect(
        choice.kind === "selected" ? choice.decision.selection.model : null,
        JSON.stringify({ routing, exhausted }),
      ).toBe(expected);
      if (expected === null) {
        expect(choice).toMatchObject({
          kind: "unavailable",
          recovery: { selection: { model: frontier } },
        });
      }
    }

    const workspace: ServerProvider = {
      ...account,
      auth: { ...account.auth, fundingScope: "workspace" },
    };
    for (const funding of ["included", "metered"] as const) {
      const route = yield* selectAccount(
        workspace,
        [],
        undefined,
        ({ model }) => Effect.succeed(model === fast ? funding : "included"),
        { capabilityTier: "fast" },
      );
      expect(route).toMatchObject({
        kind: "selected",
        decision: { selection: { model: funding === "included" ? fast : frontier } },
      });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

/**
 * The family Auto picks on each bundled catalog: one row per requested tier, one column per floor.
 * Codex has no current standard or deep model, and Claude no deep one, so those cells prove a tier
 * the catalog lacks goes to the nearest one instead of the first model listed.
 */
const familyByTier: Record<string, Record<AutoCapabilityTier, ReadonlyArray<RegExp>>> = {
  // Floor:      none      fast      standard  deep      frontier
  claudeAgent: {
    fast: [/haiku/, /haiku/, /sonnet/, /opus/, /opus/],
    standard: [/sonnet/, /sonnet/, /sonnet/, /opus/, /opus/],
    deep: [/opus/, /opus/, /opus/, /opus/, /opus/],
    frontier: [/opus/, /opus/, /opus/, /opus/, /opus/],
  },
  codex: {
    fast: [/sol|luna/, /sol|luna/, /astra/, /astra/, /astra/],
    standard: [/sol|luna/, /sol|luna/, /astra/, /astra/, /astra/],
    deep: [/astra/, /astra/, /astra/, /astra/, /astra/],
    frontier: [/astra/, /astra/, /astra/, /astra/, /astra/],
  },
  antigravity: {
    fast: [/flash|hydrogen/, /flash|hydrogen/, /carbon|sonnet/, /argon/, /neon/],
    standard: [/carbon|sonnet/, /carbon|sonnet/, /carbon|sonnet/, /argon/, /neon/],
    deep: [/argon/, /argon/, /argon/, /argon/, /neon/],
    frontier: [/neon/, /neon/, /neon/, /neon/, /neon/],
  },
};

it("decides every requested Auto tier for each provider with a bundled catalog", () => {
  expect(Object.keys(familyByTier).sort()).toEqual(
    Object.keys(BUNDLED_MODEL_MANIFEST.providers ?? {}).sort(),
  );
});

it.effect.each(Object.entries(familyByTier))(
  "sends each requested tier to the nearest one the bundled %s catalog has",
  ([driver, rows]) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const catalog = resolveProviderCatalog(
        BUNDLED_MODEL_MANIFEST,
        ProviderDriverKind.make(driver),
      )!;
      const effort = {
        id: driver === "codex" ? "reasoningEffort" : "thought_level",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "xhigh", label: "Extra high" }],
      };
      const models = catalog.models.map((entry) => {
        const model = ModelCatalog.catalogServerModel(catalog, entry);
        return model.capabilities
          ? model
          : { ...model, capabilities: { optionDescriptors: [effort] } };
      });
      for (const listed of [models, models.toReversed()]) {
        const account: ServerProvider = { ...provider(driver), models: listed };
        for (const capabilityTier of AutoCapabilityTier.literals) {
          for (const [column, minTier] of [undefined, ...AutoCapabilityTier.literals].entries()) {
            const routingConstraints = { capabilityTier, ...(minTier ? { minTier } : {}) };
            const choice = yield* chooseQuotaDestination(
              {
                ...context,
                providers: [account],
                executableInstanceIds: new Set([account.instanceId]),
                selections: resolveQuotaAwareAutoProfiles(account).slice(0, 1),
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  providerInstances: {
                    [account.instanceId]: { driver: account.driver, enabled: true },
                  },
                },
              },
              "delegated",
              { routingConstraints },
            );
            expect(
              choice.kind === "selected" ? choice.decision.selection.model : choice.kind,
              JSON.stringify({ routingConstraints, first: listed[0]?.slug }),
            ).toMatch(rows[capabilityTier][column]!);
          }
        }
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "routes around an excluded vendor family and refuses when all families are excluded",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const pick = (excludeVendorFamily: string | string[]) =>
        chooseQuotaDestination(context, "scheduled", {
          routingConstraints: { excludeVendorFamily },
        }).pipe(
          Effect.map((choice) =>
            choice.kind === "selected" ? choice.decision.selection.instanceId : null,
          ),
        );
      const unconstrained = yield* pick([]);
      expect(unconstrained).not.toBeNull();
      const avoided = yield* pick(unconstrained!);
      expect(avoided).not.toBeNull();
      expect(avoided).not.toBe(unconstrained);
      expect(yield* pick(["a", "b", "c"])).toBeNull();
      const delegated = yield* chooseQuotaDestination(context, "delegated", {
        routingConstraints: { excludeVendorFamily: ["a", "b", "c"] },
      });
      expect(delegated.kind).toBe("selected");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rotates a burst on committed decisions before any native turn starts", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
    const unknownMeters = {
      ...context,
      providers: providers.map((p) => ({
        ...p,
        usageLimits: { ...p.usageLimits!, checkedAt: time(-1_000) },
      })),
    };
    const picks: Array<string> = [];
    for (let job = 0; job < 6; job++) {
      const chosen = yield* chooseQuotaDestination(unknownMeters, "delegated");
      if (chosen.kind !== "selected") return expect.fail(`job ${job} was ${chosen.kind}`);
      const { driver, entitlement, selection } = chosen.decision;
      picks.push(driver);
      const id = `burst-${job}`;
      const payload = {
        modelSelection: selection,
        autoRoute: { driver, entitlement, decidedAt: time(job - 10), workClass: "delegated" },
      };
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES (${id},'thread',${job + 1},${driver},${selection.instanceId},'pending',${time(job - 10)},${JSON.stringify(payload)})`;
    }
    expect(picks).toEqual(["a", "b", "c", "a", "b", "c"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "routes Auto to Antigravity Gemini Neon built from ACP thought_level options when Claude and Antigravity third-party pools are exhausted",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const thoughtLevel = (values: ReadonlyArray<string>, currentValue: string) => ({
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level" as const,
        type: "select" as const,
        currentValue,
        options: values.map((value) => ({ value, name: value })),
      });
      const agModels = buildAntigravityModelsFromSession(
        {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
              ],
            },
            thoughtLevel(["low", "medium", "high", "xhigh"], "high"),
          ],
        },
        new Map([
          ["gemini-4-neon", thoughtLevel(["low", "medium", "high", "xhigh"], "high")],
          ["claude-opus-5-5", thoughtLevel(["low", "medium", "high"], "medium")],
        ]),
      );
      const claudeId = ProviderInstanceId.make("claude_exhausted");
      const agId = ProviderInstanceId.make("antigravity_ready");
      const claudeAccount: ServerProvider = {
        ...provider("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: claudeId,
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra high" },
                  ],
                },
              ],
            },
          },
        ],
        usageLimits: {
          checkedAt: time(0),
          accountKey: "claude-exhausted",
          usageAllowed: false,
          windows: [
            {
              id: "weekly_all",
              label: "Weekly",
              scope: "account",
              kind: "weekly",
              windowDurationMins: 10_080,
              usedPercent: 100,
              resetsAt: time(1_440),
            },
          ],
        },
      };
      const agAccount: ServerProvider = {
        ...provider("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        instanceId: agId,
        models: agModels,
        usageLimits: {
          checkedAt: time(0),
          accountKey: "ag-ready",
          windows: [
            {
              id: "gemini-5h",
              label: "Gemini 5h",
              scope: "gemini-default",
              kind: "session",
              windowDurationMins: 300,
              usedPercent: 18,
              resetsAt: time(120),
            },
            {
              id: "gemini-weekly",
              label: "Gemini Weekly",
              scope: "gemini-default",
              kind: "weekly",
              windowDurationMins: 10_080,
              usedPercent: 22,
              resetsAt: time(4_000),
            },
            {
              id: "3p-weekly",
              label: "Third-party Weekly",
              scope: "third-party",
              kind: "weekly",
              windowDurationMins: 10_080,
              usedPercent: 100,
              resetsAt: time(3_000),
            },
          ],
        },
      };
      const autoProviders = [claudeAccount, agAccount];
      const baseSelections = autoProviders.flatMap((account) => {
        const first = resolveQuotaAwareAutoProfiles(account)[0];
        return first ? [first] : [];
      });
      const chosen = yield* chooseQuotaDestination(
        {
          ...context,
          providers: autoProviders,
          selections: baseSelections,
          executableInstanceIds: new Set([claudeId, agId]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [claudeId]: { driver: claudeAccount.driver, enabled: true },
              [agId]: { driver: agAccount.driver, enabled: true },
            },
          },
        },
        "interactive",
      );
      expect(chosen.kind).toBe("selected");
      if (chosen.kind !== "selected") return;
      expect(chosen.decision.selection).toEqual({
        instanceId: agId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "xhigh" }],
      });

      // A seat target carrying legacy thinking_level overrides defaults' thought_level=xhigh cleanly (no collision).
      const agContext = {
        ...context,
        providers: autoProviders,
        selections: baseSelections,
        executableInstanceIds: new Set([claudeId, agId]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [claudeId]: { driver: claudeAccount.driver, enabled: true },
            [agId]: { driver: agAccount.driver, enabled: true },
          },
        },
      };
      const seatChosen = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      model: "gemini-4-neon",
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(seatChosen.kind).toBe("selected");
      if (seatChosen.kind !== "selected") return;
      expect(seatChosen.decision.selection).toEqual({
        instanceId: agId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      });

      // Conflicting legacy thinking_level vs canonical thought_level required option skips the conflicting target.
      const conflicting = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        requiredOptions: [{ id: "thought_level", value: "low" }],
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      model: "gemini-4-neon",
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(conflicting.kind).not.toBe("selected");

      // Model-less seat target with legacy thinking_level reconciles cleanly against canonical thought_level
      // requiredOptions (compatible succeeds; conflicting skips the target).
      const modellessCompat = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        requiredOptions: [{ id: "thought_level", value: "high" }],
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(modellessCompat.kind).toBe("selected");
      if (modellessCompat.kind !== "selected") return;
      expect(modellessCompat.decision.selection).toEqual({
        instanceId: agId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      });

      const modellessConflict = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        requiredOptions: [{ id: "thought_level", value: "low" }],
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(modellessConflict.kind).not.toBe("selected");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "marks unavailable routes as limited only when every eligible route is usage-limited (AB#10745)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* runMigrations();
      const base = provider("a");
      const unverifiedFunding: ServerProvider = {
        ...base,
        auth: { ...base.auth, funding: "unknown" },
        usageLimits: {
          ...base.usageLimits!,
          usageAllowed: true,
          windows: [{ ...base.usageLimits!.windows[0]!, usedPercent: 10 }],
        },
      };
      const limitedUnknownReset: ServerProvider = {
        ...base,
        usageLimits: {
          ...base.usageLimits!,
          usageAllowed: false,
          windows: [],
        },
      };
      const ctx = (p: ServerProvider) => ({
        projectId,
        nowMs: now,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: { [p.instanceId]: { driver: p.driver, enabled: true } },
        },
        providers: [p],
        executableInstanceIds: new Set([p.instanceId]),
        recordedLimits: new Map(),
        mcpSignInsNeeded: new Map(),
        selections: [{ instanceId: p.instanceId, model: p.models[0]!.slug }],
      });

      const limitedChoice = yield* chooseQuotaDestination(ctx(limitedUnknownReset), "scheduled");
      expect(limitedChoice.kind).toBe("unavailable");
      if (limitedChoice.kind === "unavailable") {
        expect(limitedChoice.recovery.kind).toBe("unknown");
        expect(limitedChoice.limited).toEqual({
          driver: "a",
          accounts: [limitedUnknownReset.instanceId],
        });
      }

      const unverifiedChoice = yield* chooseQuotaDestination(ctx(unverifiedFunding), "scheduled");
      expect(unverifiedChoice.kind).toBe("unavailable");
      if (unverifiedChoice.kind === "unavailable") {
        expect(unverifiedChoice.recovery.kind).toBe("unknown");
        expect(unverifiedChoice.limited).toBeUndefined();
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
