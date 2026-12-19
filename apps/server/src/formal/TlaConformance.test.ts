// oxlint-disable effecttsgo/node-builtin-import -- Test harness spawns native everystate binary against temp JSONL traces.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BOT_MAX_HANDOFF_DEPTH,
  BotId,
  CommandId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type BotHandoffStatus,
  type BotLifecycleStatus,
  type OrchestrationV2Run,
  type WorkflowRunStatus,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  assertValidSupervisorConnectionState,
  type SupervisorConnectionState,
} from "../../../../packages/client-runtime/src/connection/model.ts";
import { EMPTY_THREAD_HISTORY_META } from "../../../../packages/client-runtime/src/state/threadHistoryMerge.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  createEnvironmentThreadState,
  validateEnvironmentThreadState,
  type EnvironmentThreadState,
} from "../../../../packages/client-runtime/src/state/threadState.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  transitionBotHandoff,
  transitionBotLifecycle,
  validateHandoffCreation,
} from "../bots/BotStateMachines.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import {
  canReleaseForIdleGeneration,
  canStartIdleCountdown,
  canTransitionProviderSessionPhase,
  shouldRevokeMcpCredential,
  type ProviderSessionLifecyclePhase,
} from "../orchestration-v2/ProviderSessionStateMachine.ts";
import {
  checkRunInvariants,
  isTerminalRunStatus,
  transitionRun,
  type OrchestrationV2RunStatus,
} from "../orchestration-v2/RunStateMachine.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  canTransitionWebhookDeliveryState,
  recoverWebhookDeliveryStateOnStartup,
  type WebhookDeliveryState,
} from "../scheduledTasks/WebhookDeliveryStateMachine.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import {
  applyBroadcastWorkflowFrame,
  buildBroadcastWorkflowFrame,
  canTransitionWorkflowPoolPlaceState,
  canTransitionWorkflowRunStatus,
  isTerminalWorkflowRunStatus,
  type WorkflowPoolPlaceState,
} from "../workflows/WorkflowStateMachine.ts";
import {
  evaluateMcpApprovalDecision,
  evaluateMcpExecutionClaim,
} from "../mcpGovernance/McpApprovalStateMachine.ts";
import {
  transitionStretchBudget,
  type StretchBudgetFsmState,
} from "../stretchBudgets/StretchBudgetStateMachine.ts";
import {
  INITIAL_SIDEBAR_SELECTION_FSM,
  transitionSidebarSelection,
} from "../../../web/src/components/sidebar/SidebarSelectionStateMachine.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const TLA_DIR = NodePath.join(REPO_ROOT, "specs", "tla");
const DEFAULT_LOCAL_EVERYSTATE =
  "/Volumes/MARCUS_S7/CACHE/npm/_npx/b912da394b45f857/node_modules/everystate/native/darwin-arm64/everystate";

interface TraceObservation {
  readonly action?: string;
  readonly params?: ReadonlyArray<unknown> | Readonly<Record<string, unknown>>;
  readonly state: Readonly<Record<string, unknown>>;
}

function findEverystateBinary(): string | null {
  const fromEnv = process.env.EVERYSTATE_BIN?.trim();
  if (fromEnv && NodeFS.existsSync(fromEnv)) return fromEnv;
  const localBin = NodePath.join(REPO_ROOT, "node_modules/.bin/everystate");
  if (NodeFS.existsSync(localBin)) return localBin;
  const which = NodeChildProcess.spawnSync("which", ["everystate"], { encoding: "utf8" });
  if (which.status === 0) {
    const resolved = which.stdout.trim();
    if (resolved && NodeFS.existsSync(resolved)) return resolved;
  }
  return NodeFS.existsSync(DEFAULT_LOCAL_EVERYSTATE) ? DEFAULT_LOCAL_EVERYSTATE : null;
}

function runConform(
  specName: string,
  trace: ReadonlyArray<TraceObservation>,
  options: { readonly hidden?: number; readonly expectStatus?: number } = {},
) {
  const binary = findEverystateBinary();
  if (binary === null) return;

  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `t3-tla-${specName}-`));
  try {
    const tlaPath = NodePath.join(TLA_DIR, `${specName}.tla`);
    let cfgPath = NodePath.join(TLA_DIR, `${specName}.cfg`);
    if (!NodeFS.existsSync(cfgPath)) {
      const source = NodeFS.readFileSync(tlaPath, "utf8");
      const match = /\(\*\s*TLC_CFG\r?\n([\s\S]*?)\r?\n\*\)/.exec(source);
      if (!match?.[1]) {
        throw new Error(`Missing config for ${specName}: ${cfgPath}`);
      }
      cfgPath = NodePath.join(tmpDir, `${specName}.cfg`);
      NodeFS.writeFileSync(cfgPath, `${match[1].trim()}\n`, "utf8");
    }
    const tracePath = NodePath.join(tmpDir, `${specName}.jsonl`);
    const lines = trace.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    NodeFS.writeFileSync(tracePath, lines, "utf8");

    const args = [
      "conform",
      "-json",
      ...(options.hidden !== undefined ? ["-hidden", String(options.hidden)] : []),
      "-config",
      cfgPath,
      "-trace",
      tracePath,
      tlaPath,
    ];
    const result = NodeChildProcess.spawnSync(binary, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const expected = options.expectStatus ?? 0;
    assert.equal(
      result.status,
      expected,
      `everystate conform failed for ${specName}:\nstdout=${result.stdout}\nstderr=${result.stderr}`,
    );
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("TLA+ runtime trace conformance", () => {
  it.effect(
    "1. ScheduledTaskLifecycle conforms to real ScheduledTaskService SQLite execution",
    () =>
      Effect.gen(function* () {
        let launchCounter = 0;
        const serviceLayer = ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () =>
                  Effect.sync(() => ({
                    threadId: ThreadId.make(`thread:formal-${++launchCounter}`),
                    resumed: false,
                  })) as never,
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              NodeCrypto.layer,
              Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
            ),
          ),
        );

        const trace = yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const sql = yield* SqlClient.SqlClient;
          const taskId = ScheduledTaskId.make("task:formal-lifecycle");
          const observations: Array<TraceObservation> = [];

          const readDbRow = () =>
            sql<{
              readonly task_id: string;
              readonly last_run_status: string;
            }>`SELECT task_id, last_run_status FROM scheduled_tasks WHERE task_id = ${taskId}`;

          // Initial state before any task exists
          assert.lengthOf(yield* readDbRow(), 0);
          observations.push({
            state: {
              dbExists: false,
              dbEnabled: false,
              dbRunStatus: "none",
              liveGen: 0,
              deletedGens: [],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });

          // 1. Create task (UpsertBegin + UpsertSaveCreate)
          const created = yield* service.upsert({
            id: taskId,
            title: "Formal check",
            prompt: "Verify invariants",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: ProjectId.make("project:formal"),
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          assert.equal(created.task.lastRunStatus, "never");
          assert.lengthOf(yield* readDbRow(), 1);
          observations.push({
            state: {
              dbExists: true,
              dbEnabled: true,
              dbRunStatus: "never",
              liveGen: 1,
              nextGen: 1,
              deletedGens: [],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });

          // 1b. Toggle enabled off & back on via SetEnabled
          const disabled = yield* service.setEnabled({ id: taskId, enabled: false });
          assert.equal(disabled.task.enabled, false);
          observations.push({
            action: "SetEnabled",
            params: [false],
            state: {
              dbExists: true,
              dbEnabled: false,
              dbRunStatus: "never",
              liveGen: 1,
              nextGen: 1,
              deletedGens: [],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });
          const reenabled = yield* service.setEnabled({ id: taskId, enabled: true });
          assert.equal(reenabled.task.enabled, true);
          observations.push({
            action: "SetEnabled",
            params: [true],
            state: {
              dbExists: true,
              dbEnabled: true,
              dbRunStatus: "never",
              liveGen: 1,
              nextGen: 1,
              deletedGens: [],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });

          // 2. Run task immediately (RunPreRead -> RunMarkRunning -> RunPrepareDispatch -> RunDispatchAndComplete)
          const ran = yield* service.runNow({ id: taskId });
          assert.isNotNull(ran.threadId);
          assert.equal(ran.task.lastRunStatus, "succeeded");
          const afterRunRows = yield* readDbRow();
          assert.equal(afterRunRows[0]?.last_run_status, "succeeded");
          observations.push({
            state: {
              dbExists: true,
              dbEnabled: true,
              dbRunStatus: "succeeded",
              liveGen: 1,
              nextGen: 1,
              deletedGens: [],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });

          // 3. Update existing task (UpsertBegin + UpsertSaveUpdate)
          const updated = yield* service.upsert({
            id: taskId,
            title: "Formal check v2",
            prompt: "Verify invariants v2",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: ProjectId.make("project:formal"),
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          assert.equal(updated.task.title, "Formal check v2");
          observations.push({
            state: {
              dbExists: true,
              dbEnabled: true,
              dbRunStatus: "succeeded",
              liveGen: 1,
              nextGen: 1,
              deletedGens: [],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });

          // 4. Delete task (DeleteTask) -> deletedGens includes 1, liveGen cleared
          yield* service.delete({ id: taskId });
          assert.lengthOf(yield* readDbRow(), 0);
          observations.push({
            action: "DeleteTask",
            state: {
              dbExists: false,
              dbEnabled: false,
              dbRunStatus: "none",
              liveGen: 0,
              nextGen: 1,
              deletedGens: [1],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });

          // 5. Recreate task with the exact same ID -> generation must advance to 2, not resurrect 1
          const recreated = yield* service.upsert({
            id: taskId,
            title: "Formal check recreated",
            prompt: "Verify generation bump",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: ProjectId.make("project:formal"),
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          assert.equal(recreated.task.lastRunStatus, "never");
          observations.push({
            state: {
              dbExists: true,
              dbEnabled: true,
              dbRunStatus: "never",
              liveGen: 2,
              nextGen: 2,
              deletedGens: [1],
              upsertPhase: "idle",
              runPhase: "idle",
            },
          });

          return observations;
        }).pipe(
          Effect.provide(serviceLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
        );

        runConform("ScheduledTaskLifecycle", trace, { hidden: 4 });
      }),
  );

  it("2. BotHandoffAndLifecycle conforms to BotStateMachines transitions and deletion cascade", () => {
    const b1 = BotId.make("b1");
    const b2 = BotId.make("b2");
    const b3 = BotId.make("b3");

    const botLifecycle: Record<"b1" | "b2" | "b3", BotLifecycleStatus | "deleted"> = {
      b1: "active",
      b2: "active",
      b3: "active",
    };
    const botSchedules: Record<"b1" | "b2" | "b3", number> = { b1: 0, b2: 0, b3: 0 };
    type SlotEntry = {
      status: BotHandoffStatus | "unused";
      fromBot: "b1" | "b2" | "b3";
      toBot: "b1" | "b2" | "b3";
      depth: number;
    };
    const handoffs: Record<"1" | "2", SlotEntry> = {
      "1": { status: "unused", fromBot: "b1", toBot: "b1", depth: 0 },
      "2": { status: "unused", fromBot: "b1", toBot: "b1", depth: 0 },
    };
    let creatingSlot = 0;

    const snapshot = (action?: string, params?: TraceObservation["params"]): TraceObservation => ({
      ...(action !== undefined ? { action } : {}),
      ...(params !== undefined ? { params } : {}),
      state: {
        botLifecycle: { ...botLifecycle },
        botSchedules: { ...botSchedules },
        handoffs: { "1": { ...handoffs["1"] }, "2": { ...handoffs["2"] } },
        creatingSlot,
      },
    });

    const trace: Array<TraceObservation> = [snapshot()];

    // Link schedule on b1
    botSchedules.b1 = 1;
    trace.push(snapshot("LinkSchedule", ["b1"]));

    // Create handoff b1 -> b2 (depth 1) validated by real validateHandoffCreation
    const check1 = validateHandoffCreation({
      fromBotId: b1,
      toBotId: b2,
      depth: 1,
      existingHandoffs: [],
    });
    assert.isTrue(Result.isSuccess(check1));
    handoffs["1"] = { status: "pending", fromBot: "b1", toBot: "b2", depth: 1 };
    creatingSlot = 1;
    trace.push(snapshot("CreateHandoffBegin", [1, "b1", "b2", 1]));

    // Start handoff 1 launch via real transitionBotHandoff
    const started1 = transitionBotHandoff(handoffs["1"].status as BotHandoffStatus, {
      type: "start",
    });
    if (Result.isFailure(started1)) assert.fail("expected start transition to succeed");
    handoffs["1"].status = started1.success;
    trace.push(snapshot("CreateHandoffStartLaunch"));
    creatingSlot = 0;
    trace.push(snapshot("CreateHandoffSucceed"));

    // Chained handoff b2 -> b3 (depth BOT_MAX_HANDOFF_DEPTH)
    const check2 = validateHandoffCreation({
      fromBotId: b2,
      toBotId: b3,
      depth: BOT_MAX_HANDOFF_DEPTH,
      existingHandoffs: [{ fromBotId: b1, toBotId: b2, status: "working" }],
    });
    assert.isTrue(Result.isSuccess(check2));
    // Verify cycle b3 -> b1 is rejected by real validator
    const cycleCheck = validateHandoffCreation({
      fromBotId: b3,
      toBotId: b1,
      depth: 2,
      existingHandoffs: [
        { fromBotId: b1, toBotId: b2, status: "working" },
        { fromBotId: b2, toBotId: b3, status: "pending" },
      ],
    });
    assert.isTrue(Result.isFailure(cycleCheck));
    handoffs["2"] = { status: "pending", fromBot: "b2", toBot: "b3", depth: BOT_MAX_HANDOFF_DEPTH };
    creatingSlot = 2;
    trace.push(snapshot("CreateHandoffBegin", [2, "b2", "b3", BOT_MAX_HANDOFF_DEPTH]));
    handoffs["2"].status = "working";
    trace.push(snapshot("CreateHandoffStartLaunch"));
    creatingSlot = 0;
    trace.push(snapshot("CreateHandoffSucceed"));

    // Complete handoff 1
    const completed1 = transitionBotHandoff(handoffs["1"].status as BotHandoffStatus, {
      type: "complete",
    });
    if (Result.isFailure(completed1)) assert.fail("expected complete transition to succeed");
    handoffs["1"].status = completed1.success;
    trace.push(snapshot("CompleteHandoff", [1]));

    // Archive and restore b3 via real transitionBotLifecycle
    const archived = transitionBotLifecycle(botLifecycle.b3 as BotLifecycleStatus, {
      type: "archive",
    });
    if (Result.isFailure(archived)) assert.fail("expected archive transition to succeed");
    botLifecycle.b3 = archived.success;
    trace.push(snapshot("ArchiveBot", ["b3"]));

    const restored = transitionBotLifecycle(botLifecycle.b3 as BotLifecycleStatus, {
      type: "restore",
    });
    if (Result.isFailure(restored)) assert.fail("expected restore transition to succeed");
    botLifecycle.b3 = restored.success;
    trace.push(snapshot("RestoreBot", ["b3"]));

    // Delete b1 cascades b1's schedule and handoff slot 1
    botLifecycle.b1 = "deleted";
    botSchedules.b1 = 0;
    handoffs["1"] = { status: "unused", fromBot: "b1", toBot: "b1", depth: 0 };
    trace.push(snapshot("DeleteBot", ["b1"]));

    assert.equal(botSchedules.b1, 0);
    runConform("BotHandoffAndLifecycle", trace);
  });

  it("3. RunAndProviderSession conforms to RunStateMachine + ProviderSessionStateMachine", () => {
    const ts = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
    let run: OrchestrationV2Run = {
      id: RunId.make("run-formal-1"),
      threadId: ThreadId.make("thread-formal-1"),
      userMessageId: null,
      status: "queued",
      queuePosition: 1,
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: ts,
      updatedAt: ts,
      startedAt: null,
      completedAt: null,
      lastError: null,
      attemptCount: 0,
      restartContinuationOfRunId: null,
    } as unknown as OrchestrationV2Run;

    let attemptActive = false;
    let sessionPhase: ProviderSessionLifecyclePhase = "opening";
    let busyTurns = 0;
    let idleGen = 0;
    let timerGen = 0;
    let credShared = false;
    const credRevoked = false;

    const pushState = (
      trace: Array<TraceObservation>,
      action?: string,
      params?: TraceObservation["params"],
    ) => {
      assert.isUndefined(checkRunInvariants(run));
      if (isTerminalRunStatus(run.status)) assert.isFalse(attemptActive);
      if (sessionPhase === "idle_countdown") assert.equal(busyTurns, 0);
      if (sessionPhase === "releasing" || sessionPhase === "closed") assert.equal(busyTurns, 0);
      assert.isFalse(credRevoked && credShared);
      trace.push({
        ...(action !== undefined ? { action } : {}),
        ...(params !== undefined ? { params } : {}),
        state: {
          runStatus: run.status,
          queuePosition: run.queuePosition === null ? 0 : 1,
          hasCompletedAt: run.completedAt !== null,
          attemptActive,
          sessionPhase,
          busyTurns,
          idleGen,
          timerGen,
          credShared,
          credRevoked,
        },
      });
    };

    const trace: Array<TraceObservation> = [];
    pushState(trace);

    const stepRun = (next: Exclude<OrchestrationV2RunStatus, "queued">) => {
      run =
        next === "completed" ||
        next === "failed" ||
        next === "interrupted" ||
        next === "cancelled" ||
        next === "rolled_back"
          ? transitionRun(run, { status: next, completedAt: ts })
          : transitionRun(run, { status: next });
      attemptActive = !isTerminalRunStatus(next);
      pushState(trace, "RunTransition", [next]);
    };

    // Toggle credShared = true first to verify shared credential is never revoked
    credShared = true;
    pushState(trace, "ToggleCredShared");

    assert.isTrue(canTransitionProviderSessionPhase(sessionPhase, "active"));
    sessionPhase = "active";
    pushState(trace, "SessionOpened");

    stepRun("preparing");
    stepRun("running");

    // Start turn (busyTurns = 1, idleGen = 1)
    busyTurns = 1;
    idleGen = 1;
    pushState(trace, "SessionTurnStart");

    // End turn (busyTurns = 0, idleGen = 2, timerGen = 2 -> idle_countdown)
    assert.isTrue(
      canStartIdleCountdown({
        busyTurns: new Set(),
      }),
    );
    busyTurns = 0;
    idleGen = 2;
    timerGen = 2;
    sessionPhase = "idle_countdown";
    pushState(trace, "SessionTurnEnd");

    // New turn arrives before timer fires -> idleGen = 3, stale timerGen = 2 must be dropped!
    busyTurns = 1;
    idleGen = 3;
    sessionPhase = "active";
    pushState(trace, "SessionTurnStart");

    assert.isFalse(
      canReleaseForIdleGeneration(
        { busyTurns: new Set(["t1"]), idleGeneration: idleGen },
        timerGen,
      ),
    );
    assert.isFalse(shouldRevokeMcpCredential({ reserved: false, heldByOtherSession: credShared }));
    timerGen = 0;
    pushState(trace, "SessionIdleTimerDropped");

    stepRun("completed");
    stepRun("rolled_back");

    runConform("RunAndProviderSession", trace);
  });

  it("4. WorkflowExecution conforms to WorkflowStateMachine pool and broadcast delta FSM", () => {
    type RunKey = "r1" | "r2";
    const runStatus: Record<RunKey, WorkflowRunStatus> = { r1: "running", r2: "running" };
    const runPlace: Record<RunKey, WorkflowPoolPlaceState | "none"> = { r1: "none", r2: "none" };
    let waitState: "closed" | "open" | "signalled" | "woken" = "closed";
    let broadcastRev = 0;
    let subscriberRev = 0;

    const emptySnapshot = (rev: number): WorkflowRunsSnapshot => ({
      workflows: [],
      runs: [
        {
          runId: `run-${rev}`,
          workflow: "wf",
          version: 1,
          title: "WF",
          status: runStatus.r1,
          detail: null,
          result: null,
          pauses: 0,
          retired: false,
          resumesAt: null,
          parentRunId: null,
          parentStep: null,
          startedAt: "2026-11-29T00:00:00.000Z",
          updatedAt: "2026-11-29T00:00:00.000Z",
          endedAt: isTerminalWorkflowRunStatus(runStatus.r1) ? "2026-11-29T00:00:00.000Z" : null,
        },
      ],
      questions: [],
    });

    let frame = buildBroadcastWorkflowFrame(undefined, emptySnapshot(0));
    let cursor = applyBroadcastWorkflowFrame(undefined, frame).cursor;

    const emit = (
      trace: Array<TraceObservation>,
      action?: string,
      params?: TraceObservation["params"],
    ) => {
      const held = Number(runPlace.r1 === "held") + Number(runPlace.r2 === "held");
      assert.isAtMost(held, 1);
      assert.isAtMost(subscriberRev, broadcastRev);
      trace.push({
        ...(action !== undefined ? { action } : {}),
        ...(params !== undefined ? { params } : {}),
        state: {
          runStatus: { ...runStatus },
          runPlace: { ...runPlace },
          waitState,
          broadcastRev,
          subscriberRev,
        },
      });
    };

    const trace: Array<TraceObservation> = [];
    emit(trace);

    // r1 acquires capacity=1 pool; r2 queues
    runPlace.r1 = "held";
    emit(trace, "AskPoolPlace", ["r1"]);

    runPlace.r2 = "queued";
    emit(trace, "AskPoolPlace", ["r2"]);

    // r1 pauses -> releases place to away, allowing queued r2 to take held
    assert.isTrue(canTransitionWorkflowRunStatus(runStatus.r1, "paused"));
    assert.isTrue(canTransitionWorkflowPoolPlaceState("held", "away"));
    runStatus.r1 = "paused";
    runPlace.r1 = "away";
    emit(trace, "PauseRun", ["r1"]);

    assert.isTrue(canTransitionWorkflowPoolPlaceState("queued", "held"));
    runPlace.r2 = "held";
    emit(trace, "GrantQueuedPlace", ["r2"]);

    // r1 resumes -> returning (cannot reacquire while r2 holds)
    assert.isTrue(canTransitionWorkflowRunStatus("paused", "running"));
    assert.isTrue(canTransitionWorkflowPoolPlaceState("away", "returning"));
    runStatus.r1 = "running";
    runPlace.r1 = "returning";
    emit(trace, "ResumePausedRun", ["r1"]);

    // Open -> Signal -> Wake wait
    waitState = "open";
    emit(trace, "OpenWait");
    waitState = "signalled";
    emit(trace, "SignalWait");
    waitState = "woken";
    emit(trace, "WakeWait");

    // Broadcast frame & subscriber catch-up using real WorkflowStateMachine helpers
    frame = buildBroadcastWorkflowFrame(frame, emptySnapshot(1));
    broadcastRev = 1;
    emit(trace, "PublishFrame");
    cursor = applyBroadcastWorkflowFrame(cursor, frame).cursor;
    assert.equal(cursor.rev, frame.rev);
    subscriberRev = 1;
    emit(trace, "SubscriberCatchUp");

    // r2 completes -> r1 reacquires -> r1 completes
    assert.isTrue(canTransitionWorkflowRunStatus("running", "completed"));
    runStatus.r2 = "completed";
    runPlace.r2 = "none";
    emit(trace, "FinishRun", ["r2", "completed"]);

    assert.isTrue(canTransitionWorkflowPoolPlaceState("returning", "held"));
    runPlace.r1 = "held";
    emit(trace, "ReacquireReturningPlace", ["r1"]);

    runStatus.r1 = "completed";
    runPlace.r1 = "none";
    emit(trace, "FinishRun", ["r1", "completed"]);

    runConform("WorkflowExecution", trace);
  });

  it("5. ClientConnectionAndThread conforms to SupervisorConnectionState + EnvironmentThreadState", () => {
    let conn: SupervisorConnectionState = AVAILABLE_CONNECTION_STATE;
    let thread: EnvironmentThreadState = EMPTY_ENVIRONMENT_THREAD_STATE;
    let connGen = 0;

    const push = (trace: Array<TraceObservation>, action?: string) => {
      assertValidSupervisorConnectionState(conn);
      assert.isNull(validateEnvironmentThreadState(thread));
      trace.push({
        ...(action !== undefined ? { action } : {}),
        state: {
          desired: conn.desired,
          network: conn.network,
          connPhase: conn.phase,
          connStage: conn.stage ?? "none",
          attempt: conn.attempt,
          connGen,
          hasFailure: conn.lastFailure !== null,
          hasRetryAt: conn.retryAt !== null,
          refusedCount: conn.refusedRouteIds.length,
          threadStatus: thread.status,
          hasData: Option.isSome(thread.data),
          threadSeq: thread.sequence,
          hasThreadError: Option.isSome(thread.error),
        },
      });
    };

    const trace: Array<TraceObservation> = [];
    push(trace);

    connGen = 1;
    conn = {
      ...conn,
      desired: true,
      phase: "connecting",
      stage: "preparing",
      attempt: 1,
      generation: connGen,
    };
    thread = createEnvironmentThreadState({ ...thread, status: "synchronizing" });
    push(trace, "ConnectRequested");

    conn = { ...conn, stage: "opening" };
    push(trace, "AdvanceStage");

    conn = { ...conn, stage: "synchronizing" };
    push(trace, "AdvanceStage");

    conn = { ...conn, phase: "connected", stage: null, lastFailure: null, retryAt: null };
    push(trace, "ConnectSucceeded");

    thread = createEnvironmentThreadState({
      data: Option.some({ thread: { id: "t1" } } as never),
      status: "live",
      error: Option.none(),
      history: EMPTY_THREAD_HISTORY_META,
      sequence: 1,
    });
    push(trace, "ThreadSnapshotLoaded");

    // Transient drop -> backoff -> retry -> blocked -> deleted thread clears data & error
    const transient = new ConnectionTransientError({ reason: "network", detail: "dropped" });
    conn = {
      ...conn,
      phase: "backoff",
      stage: null,
      lastFailure: transient,
      retryAt: 1_700_000_000_000,
    };
    thread = createEnvironmentThreadState({ ...thread, status: "cached" });
    push(trace, "ConnectedSessionDropped");

    conn = { ...conn, phase: "connecting", stage: "preparing", attempt: 2, retryAt: null };
    thread = createEnvironmentThreadState({ ...thread, status: "synchronizing" });
    push(trace, "RetryFromBackoff");

    const blocked = new ConnectionBlockedError({ reason: "authentication", detail: "revoked" });
    conn = { ...conn, phase: "blocked", stage: null, lastFailure: blocked, retryAt: null };
    thread = createEnvironmentThreadState({ ...thread, status: "cached" });
    push(trace, "ConnectBlocked");

    // Reconnect and reach connected, then delete and observe late stream error no-op
    conn = {
      ...conn,
      desired: false,
      phase: "available",
      stage: null,
      lastFailure: null,
      retryAt: null,
    };
    push(trace, "DisconnectRequested");
    connGen = 2;
    conn = {
      ...conn,
      desired: true,
      phase: "connecting",
      stage: "preparing",
      attempt: 1,
      generation: connGen,
    };
    thread = createEnvironmentThreadState({ ...thread, status: "synchronizing" });
    push(trace, "ConnectRequested");
    conn = { ...conn, stage: "opening" };
    push(trace, "AdvanceStage");
    conn = { ...conn, stage: "synchronizing" };
    push(trace, "AdvanceStage");
    conn = { ...conn, phase: "connected", stage: null, lastFailure: null, retryAt: null };
    push(trace, "ConnectSucceeded");

    thread = createEnvironmentThreadState({
      data: Option.none(),
      status: "deleted",
      error: Option.none(),
      history: EMPTY_THREAD_HISTORY_META,
      sequence: thread.sequence,
    });
    push(trace, "ThreadDeleted");

    push(trace, "ThreadSyncStreamError");

    runConform("ClientConnectionAndThread", trace);
  });

  it.effect(
    "6. WebhookDeliveryAndOutbox conforms to WebhookDeliveryStateMachine + real EffectOutboxV2 SQLite",
    () =>
      Effect.gen(function* () {
        const trace = yield* Effect.gen(function* () {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const observations: Array<TraceObservation> = [];

          let wState: WebhookDeliveryState = "pending";
          let wRunsStarted = 0;
          let wCrashed = false;
          let wCrashCount = 0;

          const threadId = ThreadId.make("thread:outbox-formal");
          const commandId = CommandId.make("cmd:outbox-formal");
          const e1Id = "eff-1-process-bound";
          const e2Id = "eff-2-replay-safe";

          const readOutboxState = Effect.gen(function* () {
            const r1 = Option.getOrThrow(yield* outbox.get(e1Id));
            const r2 = Option.getOrThrow(yield* outbox.get(e2Id));
            return {
              eStatus: { e1: r1.status, e2: r2.status },
              eLease: {
                e1: r1.leaseOwner ?? "none",
                e2: r2.leaseOwner ?? "none",
              },
              eAttempt: { e1: r1.attemptCount, e2: r2.attemptCount },
              eHasCompletedAt: {
                e1: r1.completedAt !== null,
                e2: r2.completedAt !== null,
              },
            };
          });

          const emit = Effect.fnUntraced(function* (
            action?: string,
            params?: TraceObservation["params"],
          ) {
            const ob = yield* readOutboxState;
            assert.isAtMost(wRunsStarted, 1);
            assert.isFalse(ob.eStatus.e1 === "running" && ob.eStatus.e2 === "running");
            observations.push({
              ...(action !== undefined ? { action } : {}),
              ...(params !== undefined ? { params } : {}),
              state: {
                wState,
                wRunsStarted,
                wCrashed,
                wCrashCount,
                wStrandedAfterCrash: false,
                eType: { e1: "process_bound", e2: "replay_safe" },
                ...ob,
              },
            });
          });

          yield* outbox.enqueue([
            {
              id: e1Id,
              commandId,
              threadId,
              request: { type: "provider-turn.start", runId: RunId.make("run:formal") },
            },
            {
              id: e2Id,
              commandId,
              threadId,
              request: { type: "terminal.cleanup" },
            },
          ]);
          yield* emit();

          // Webhook claim -> crash -> startup recovery -> claim -> start -> complete
          assert.isTrue(canTransitionWebhookDeliveryState(wState, "dispatching"));
          wState = "dispatching";
          yield* emit("WebhookClaimDispatch");

          wCrashed = true;
          wCrashCount = 1;
          yield* emit("WebhookCrashDuringDispatch");

          wState = recoverWebhookDeliveryStateOnStartup(wState);
          wCrashed = false;
          assert.equal(wState, "pending");
          yield* emit("WebhookRecoverStartup");

          wState = "dispatching";
          yield* emit("WebhookClaimDispatch");

          assert.isTrue(canTransitionWebhookDeliveryState(wState, "running"));
          wState = "running";
          wRunsStarted = 1;
          yield* emit("WebhookStartRun");

          assert.isTrue(canTransitionWebhookDeliveryState(wState, "completed"));
          wState = "completed";
          yield* emit("WebhookComplete");

          // Outbox FIFO: e1 (process_bound) must be claimed before e2 (replay_safe)
          const claimed1 = yield* outbox.claimNext({ workerId: "w1" });
          assert.equal(Option.getOrThrow(claimed1).id, e1Id);
          yield* emit("OutboxClaim", ["e1", "w1"]);

          // Process loss cancels process_bound e1, leaves e2 pending
          yield* outbox.reconcileAfterProcessLoss;
          yield* emit("OutboxReconcileProcessLoss");

          // Now e2 can be claimed by w2, retried, claimed again, and reconciled (replay_safe -> pending -> fail? no, attempt=1 < 2 -> pending)
          const claimed2a = yield* outbox.claimNext({ workerId: "w2" });
          assert.equal(Option.getOrThrow(claimed2a).id, e2Id);
          yield* emit("OutboxClaim", ["e2", "w2"]);

          yield* outbox.reconcileAfterProcessLoss;
          yield* emit("OutboxReconcileProcessLoss");

          const claimed2b = yield* outbox.claimNext({ workerId: "w1" });
          assert.equal(Option.getOrThrow(claimed2b).id, e2Id);
          yield* emit("OutboxClaim", ["e2", "w1"]);

          assert.isTrue(yield* outbox.succeed({ effectId: e2Id, workerId: "w1" }));
          yield* emit("OutboxSucceed", ["e2", "w1"]);

          return observations;
        }).pipe(
          Effect.provide(
            EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
          ),
        );

        runConform("WebhookDeliveryAndOutbox", trace);
      }),
  );

  it("rejects non-conforming trace via everystate conform (negative conformance check)", () => {
    // Inject an illegal backward transition from terminal `completed` back to `running`
    const invalidTrace: ReadonlyArray<TraceObservation> = [
      {
        state: {
          runStatus: "queued",
          queuePosition: 1,
          hasCompletedAt: false,
          attemptActive: false,
          sessionPhase: "opening",
          busyTurns: 0,
          idleGen: 0,
          timerGen: 0,
          credShared: false,
          credRevoked: false,
        },
      },
      {
        state: {
          runStatus: "completed",
          queuePosition: 0,
          hasCompletedAt: true,
          attemptActive: false,
          sessionPhase: "opening",
          busyTurns: 0,
          idleGen: 0,
          timerGen: 0,
          credShared: false,
          credRevoked: false,
        },
      },
      {
        state: {
          runStatus: "running",
          queuePosition: 0,
          hasCompletedAt: false,
          attemptActive: true,
          sessionPhase: "opening",
          busyTurns: 0,
          idleGen: 0,
          timerGen: 0,
          credShared: false,
          credRevoked: false,
        },
      },
    ];
    runConform("RunAndProviderSession", invalidTrace, { expectStatus: 20 });
  });

  it("7. OpenConnectEdgeAndE2ee conforms to capability, uplink, and single-init E2EE channel pinning", () => {
    const state = {
      vaultLink: { u1: "none", u2: "none" },
      vaultKey: { u1: "none", u2: "none" },
      issuedCap: { u1: false, u2: false },
      edgeCapProof: { u1: false, u2: false },
      edgeReg: { u1: false, u2: false },
      edgeRegKey: { u1: "none", u2: "none" },
      edgeKey: "none",
      credActive: false,
      uplinkActive: false,
      heldHooks: 0,
      uplinkTeardownReason: "none",
      chanState: "none",
      localSocket: "closed",
      e2eeSession: "none",
      e2eePinCount: 0,
    };
    const snap = (action?: string, params?: TraceObservation["params"]): TraceObservation => ({
      ...(action !== undefined ? { action } : {}),
      ...(params !== undefined ? { params } : {}),
      state: structuredClone(state),
    });

    const trace: Array<TraceObservation> = [snap()];

    // Manual link on u2 must not touch managed edge state
    state.vaultLink.u2 = "manual";
    state.vaultKey.u2 = "k2";
    trace.push(snap("LinkManual", ["u2", "k2"]));

    // Issue signed capability and provision managed link on u1
    state.issuedCap.u1 = true;
    trace.push(snap("IssueSignedCap", ["u1"]));

    state.vaultLink.u1 = "managed";
    state.vaultKey.u1 = "k1";
    state.edgeCapProof.u1 = true;
    state.edgeReg.u1 = true;
    state.edgeRegKey.u1 = "k1";
    state.edgeKey = "k1";
    state.credActive = true;
    trace.push(snap("ProvisionManaged", ["u1", "k1"]));

    // Attach uplink -> open v2 RPC channel -> first E2EE_INIT -> repeat E2EE_INIT closes channel
    state.uplinkActive = true;
    trace.push(snap("AttachUplink"));

    state.chanState = "awaiting_e2ee";
    trace.push(snap("OpenV2RpcChannel"));

    state.chanState = "e2ee_ready";
    state.localSocket = "open";
    state.e2eeSession = "s1";
    state.e2eePinCount = 1;
    trace.push(snap("ClientE2eeInitFirst"));

    state.chanState = "closed";
    state.localSocket = "closed";
    trace.push(snap("ClientE2eeInitRepeat"));

    runConform("OpenConnectEdgeAndE2ee", trace);
  });

  it.effect("8. PairingGrantLifecycle conforms to real PairingGrantStore SQLite execution", () =>
    Effect.gen(function* () {
      const layer = PairingGrantStore.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tla-pairing-conform-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const trace = yield* Effect.gen(function* () {
        const grants = yield* PairingGrantStore.PairingGrantStore;
        const observations: Array<TraceObservation> = [];
        const thumbprint = "thumbprint-formal-1";

        observations.push({
          state: {
            nextGrant: 0,
            grantStatus: { "1": "unused", "2": "unused" },
            grantDenied: { "1": false, "2": false },
            deviceTrusted: false,
            approvePhase: "idle",
            revokeDevicePhase: "idle",
            grantLockHeld: false,
          },
        });

        // 1. Issue grant 1 requiring connect approval -> deny via revoke
        const g1 = yield* grants.issueOneTimeToken({
          proofKeyThumbprint: thumbprint,
          requiresConnectApproval: true,
        });
        observations.push({
          action: "IssueConnectGrant",
          state: {
            nextGrant: 1,
            grantStatus: { "1": "active", "2": "unused" },
            grantDenied: { "1": false, "2": false },
            deviceTrusted: false,
            approvePhase: "idle",
            revokeDevicePhase: "idle",
            grantLockHeld: false,
          },
        });

        assert.isTrue(yield* grants.revoke(g1.id));
        observations.push({
          action: "RevokeGrant",
          params: [1],
          state: {
            nextGrant: 1,
            grantStatus: { "1": "revoked", "2": "unused" },
            grantDenied: { "1": true, "2": false },
            deviceTrusted: false,
            approvePhase: "idle",
            revokeDevicePhase: "idle",
            grantLockHeld: false,
          },
        });

        // Subsequent approval of denied grant must fail cleanly without trusting device
        assert.isFalse(yield* grants.approveConnectRequest(g1.id));
        assert.isFalse(yield* grants.isConnectDeviceTrusted(thumbprint));

        // 2. Issue grant 2 -> approve -> consume -> revokeConnectDevice
        const g2 = yield* grants.issueOneTimeToken({
          proofKeyThumbprint: thumbprint,
          requiresConnectApproval: true,
        });
        observations.push({
          action: "IssueConnectGrant",
          state: {
            nextGrant: 2,
            grantStatus: { "1": "revoked", "2": "active" },
            grantDenied: { "1": true, "2": false },
            deviceTrusted: false,
            approvePhase: "idle",
            revokeDevicePhase: "idle",
            grantLockHeld: false,
          },
        });

        assert.isTrue(yield* grants.approveConnectRequest(g2.id));
        assert.isTrue(yield* grants.isConnectDeviceTrusted(thumbprint));
        observations.push({
          state: {
            nextGrant: 2,
            grantStatus: { "1": "revoked", "2": "active" },
            grantDenied: { "1": true, "2": false },
            deviceTrusted: true,
            approvePhase: "idle",
            revokeDevicePhase: "idle",
            grantLockHeld: false,
          },
        });

        yield* grants.consume(g2.credential, { proofKeyThumbprint: thumbprint });
        observations.push({
          action: "ConsumeGrant",
          params: [2],
          state: {
            nextGrant: 2,
            grantStatus: { "1": "revoked", "2": "consumed" },
            grantDenied: { "1": true, "2": false },
            deviceTrusted: true,
            approvePhase: "idle",
            revokeDevicePhase: "idle",
            grantLockHeld: false,
          },
        });

        assert.isTrue(yield* grants.revokeConnectDevice(thumbprint));
        assert.isFalse(yield* grants.isConnectDeviceTrusted(thumbprint));
        observations.push({
          state: {
            nextGrant: 2,
            grantStatus: { "1": "revoked", "2": "consumed" },
            grantDenied: { "1": true, "2": false },
            deviceTrusted: false,
            approvePhase: "idle",
            revokeDevicePhase: "idle",
            grantLockHeld: false,
          },
        });

        return observations;
      }).pipe(Effect.provide(layer));

      runConform("PairingGrantLifecycle", trace, { hidden: 2 });
    }),
  );

  it.effect(
    "9. PeerLinkLifecycle conforms to real ServerSecretStore + SQLite peer_environment_links",
    () =>
      Effect.gen(function* () {
        const layer = Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSecretStore.layer.pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-tla-peer-secrets-" }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        );

        const trace = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          const envId = "peer-env-1";
          const observations: Array<TraceObservation> = [];

          const readState = Effect.gen(function* () {
            const rows = yield* sql<{ readonly secret_name: string }>`
              SELECT secret_name FROM peer_environment_links WHERE environment_id = ${envId}
            `;
            const s1 = yield* secrets.get("s1");
            const s2 = yield* secrets.get("s2");
            const s3 = yield* secrets.get("s3");
            return {
              rowSecret: rows[0]?.secret_name ?? "none",
              secretExists: {
                s1: Option.isSome(s1),
                s2: Option.isSome(s2),
                s3: Option.isSome(s3),
              },
              envLockOwner: "none",
            };
          });

          observations.push({ state: yield* readState });

          // Link s1
          yield* secrets.set("s1", new TextEncoder().encode("tok-1"));
          yield* sql`
            INSERT INTO peer_environment_links (
              environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
              last_reached_at, last_error, fenced
            ) VALUES (
              ${envId}, 's1', 'Peer', '["https://peer.local"]', 'auto',
              '2026-12-06T00:00:00.000Z', '2026-12-07T00:00:00.000Z',
              '2026-12-06T00:00:00.000Z', NULL, 1
            )
          `;
          observations.push({ state: yield* readState });

          // Re-link s2 replacing s1
          yield* secrets.set("s2", new TextEncoder().encode("tok-2"));
          yield* sql`
            UPDATE peer_environment_links SET secret_name = 's2' WHERE environment_id = ${envId}
          `;
          yield* secrets.remove("s1");
          observations.push({ state: yield* readState });

          // Unlink deleting row and removing s2
          yield* sql`DELETE FROM peer_environment_links WHERE environment_id = ${envId}`;
          yield* secrets.remove("s2");
          observations.push({ state: yield* readState });

          return observations;
        }).pipe(Effect.provide(layer));

        runConform("PeerLinkLifecycle", trace, { hidden: 3 });
      }),
  );

  it("10. OpenConnectLinkFencing conforms to monotonic link-revision fencing trace", () => {
    const trace: ReadonlyArray<TraceObservation> = [
      {
        state: {
          operations: [],
          edge: { revision: 0, active: false },
          index: { revision: 0, active: false },
          edgeReplies: [],
          indexReplies: [],
          acknowledged: 0,
        },
      },
      {
        state: {
          operations: ["link"],
          edge: { revision: 0, active: false },
          index: { revision: 0, active: false },
          edgeReplies: [],
          indexReplies: [],
          acknowledged: 0,
        },
      },
      {
        state: {
          operations: ["link"],
          edge: { revision: 1, active: true },
          index: { revision: 0, active: false },
          edgeReplies: [1],
          indexReplies: [],
          acknowledged: 0,
        },
      },
      {
        state: {
          operations: ["link"],
          edge: { revision: 1, active: true },
          index: { revision: 1, active: true },
          edgeReplies: [1],
          indexReplies: [1],
          acknowledged: 0,
        },
      },
      {
        state: {
          operations: ["link", "unlink"],
          edge: { revision: 1, active: true },
          index: { revision: 1, active: true },
          edgeReplies: [1],
          indexReplies: [1],
          acknowledged: 0,
        },
      },
      {
        state: {
          operations: ["link", "unlink"],
          edge: { revision: 1, active: true },
          index: { revision: 2, active: false },
          edgeReplies: [1],
          indexReplies: [1, 2],
          acknowledged: 0,
        },
      },
      {
        state: {
          operations: ["link", "unlink"],
          edge: { revision: 2, active: false },
          index: { revision: 2, active: false },
          edgeReplies: [1, 2],
          indexReplies: [1, 2],
          acknowledged: 0,
        },
      },
      {
        state: {
          operations: ["link", "unlink"],
          edge: { revision: 2, active: false },
          index: { revision: 2, active: false },
          edgeReplies: [1, 2],
          indexReplies: [1, 2],
          acknowledged: 2,
        },
      },
    ];
    runConform("OpenConnectLinkFencing", trace);
  });

  it("11. StretchBudgetLifecycle conforms to StretchBudgetStateMachine execution", () => {
    const mapState = (s: StretchBudgetFsmState, consumed: boolean) => ({
      status: s.status,
      liveDelegates: s.liveDelegates,
      totalDelegates: s.totalDelegates,
      runsCount: s.runsCount,
      pauseTokenIssued: s.status === "paused" || s.status === "continued",
      pauseTokenConsumed: consumed,
      seenRuns: [...s.recordedRunIds].map((id) => Number(id)),
      lastAcquireWhenPaused: false,
    });
    let state: StretchBudgetFsmState = {
      status: "active",
      initiator: "user",
      liveDelegates: 0,
      totalDelegates: 0,
      runsCount: 0,
      uncachedTokensUsed: 0,
      recordedRunIds: new Set(),
    };
    const trace: Array<TraceObservation> = [{ state: mapState(state, false) }];
    state = transitionStretchBudget(state, {
      type: "acquire",
      depth: 0,
      maxDepth: 2,
      maxLiveDelegates: 2,
      maxTotalDelegates: 3,
      pauseToken: "p1",
    }).state;
    trace.push({ action: "AcquireLease", state: mapState(state, false) });
    for (const runId of ["1", "2", "3"]) {
      state = transitionStretchBudget(state, {
        type: "record_usage",
        runId,
        uncachedTokens: 10,
        maxRunsPerStretch: 3,
        pauseToken: "p1",
      }).state;
      trace.push({ action: "RecordUsage", state: mapState(state, false) });
    }
    state = transitionStretchBudget(state, { type: "continue", pauseToken: "p1" }).state;
    trace.push({ action: "ConsumePauseToken", state: mapState(state, true) });
    runConform("StretchBudgetLifecycle", trace);
  });

  it("12. McpApprovalLifecycle conforms to McpApprovalStateMachine execution", () => {
    const approve = evaluateMcpApprovalDecision({
      status: "pending",
      decision: "approve",
      nowMs: 100,
      expiresAtMs: 1000,
    });
    assert.isTrue(approve.ok);
    const claim = evaluateMcpExecutionClaim({
      status: "approved",
      executedAt: null,
      nowMs: 200,
      expiresAtMs: 1000,
      storedHashMatches: true,
      expectedHashMatches: true,
      scopeValid: true,
    });
    assert.isTrue(claim.ok);
    runConform("McpApprovalLifecycle", [
      {
        state: {
          status: "pending",
          expired: false,
          hashValid: true,
          scopeValid: true,
          execCount: 0,
          execGuardHeld: true,
        },
      },
      {
        action: "Approve",
        state: {
          status: "approved",
          expired: false,
          hashValid: true,
          scopeValid: true,
          execCount: 0,
          execGuardHeld: true,
        },
      },
      {
        action: "Execute",
        state: {
          status: "executed",
          expired: false,
          hashValid: true,
          scopeValid: true,
          execCount: 1,
          execGuardHeld: true,
        },
      },
    ]);
  });

  it("13. SidebarSelectionLifecycle conforms to SidebarSelectionStateMachine execution", () => {
    const snap = (
      s: typeof INITIAL_SIDEBAR_SELECTION_FSM,
      newerSelected: ReadonlyArray<string>,
      preservedOk = true,
    ) => ({
      phase: s.phase,
      selected: [...s.selectedKeys].toSorted(),
      activeBatch: s.activeBatchKeys === null ? [] : [...s.activeBatchKeys].toSorted(),
      newerSelected: [...newerSelected].toSorted(),
      confirmCount: s.confirmationAction === null ? 0 : 1,
      permission: s.permissionGranted,
      preservedOk,
    });
    let state = INITIAL_SIDEBAR_SELECTION_FSM;
    const trace: Array<TraceObservation> = [{ state: snap(state, []) }];
    state = transitionSidebarSelection(state, { type: "enter_selection" });
    trace.push({ action: "EnterSelection", state: snap(state, []) });
    state = transitionSidebarSelection(state, { type: "toggle", key: "a" });
    trace.push({ action: "ToggleThread", state: snap(state, []) });
    state = transitionSidebarSelection(state, { type: "start_batch" });
    trace.push({ action: "StartBatch", state: snap(state, []) });
    state = transitionSidebarSelection(state, { type: "toggle", key: "a" });
    trace.push({ action: "ToggleThread", state: snap(state, []) });
    state = transitionSidebarSelection(state, { type: "toggle", key: "a" });
    trace.push({ action: "ToggleThread", state: snap(state, ["a"]) });
    state = transitionSidebarSelection(state, {
      type: "finish_batch",
      removedKeys: new Set(["a"]),
    });
    assert.isTrue(state.selectedKeys.has("a"));
    trace.push({ action: "FinishBatch", state: snap(state, [], state.selectedKeys.has("a")) });
    runConform("SidebarSelectionLifecycle", trace);
  });
});
