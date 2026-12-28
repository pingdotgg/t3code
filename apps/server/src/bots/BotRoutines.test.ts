import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { BotId, MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RoutineHooks from "../scheduledTasks/RoutineHooks.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotChannel from "./BotChannel.ts";
import * as BotRoutines from "./BotRoutines.ts";

const botId = BotId.make("bot:digest");
const taskId = ScheduledTaskId.make("scheduled-task:digest");
const threadId = ThreadId.make("thread:routine-1");
const NOON = Date.parse("2026-07-01T12:00:00.000Z");

const task = (fields: Partial<ScheduledTask> = {}): ScheduledTask =>
  ({
    id: taskId,
    title: "Digest",
    prompt: "Write the digest",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
    projectId: "project:bots",
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    botId,
    ...fields,
  }) as ScheduledTask;

interface World {
  /** Tokens each run's provider turns reported, by run. */
  readonly usage: Ref.Ref<Map<string, { input: number; output: number }>>;
  readonly commands: Ref.Ref<Array<OrchestrationV2ServerCommand>>;
  readonly alerts: Ref.Ref<Array<string>>;
  readonly tasks: Ref.Ref<Map<string, ScheduledTask>>;
  readonly pauses: Ref.Ref<Array<string>>;
}

const projections = (world: World) =>
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadRecords: ((_threadId: ThreadId, _fields: ReadonlyArray<string>, filter?: never) =>
      Effect.gen(function* () {
        const usage = yield* Ref.get(world.usage);
        const scheduled = (filter as { scheduledRunMessageId?: string } | undefined)
          ?.scheduledRunMessageId;
        return {
          runs:
            scheduled === undefined
              ? []
              : [{ id: RunId.make(`run:${scheduled}`), status: "running" }],
          attempts: [...usage.keys()].map((runId) => ({ id: `attempt:${runId}`, runId })),
          providerTurns: [...usage.entries()].map(([runId, tokens]) => ({
            runAttemptId: `attempt:${runId}`,
            model: "claude-sonnet-4-5",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: tokens.input,
              outputTokens: tokens.output,
            },
          })),
        };
      })) as never,
  });

const scheduledTasks = (world: World) =>
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
    list: () => Ref.get(world.tasks).pipe(Effect.map((tasks) => ({ tasks: [...tasks.values()] }))),
    upsert: (input: ScheduledTaskUpsertInput) =>
      Effect.gen(function* () {
        const id =
          input.id ??
          ScheduledTaskId.make(`scheduled-task:${(yield* Ref.get(world.tasks)).size + 1}`);
        const saved = task({
          id,
          title: input.title,
          prompt: input.prompt,
          enabled: input.enabled,
          ...(input.botId === undefined || input.botId === null ? {} : { botId: input.botId }),
          ...(input.timeZone === undefined || input.timeZone === null
            ? {}
            : { timeZone: input.timeZone }),
        });
        yield* Ref.update(world.tasks, (tasks) => new Map(tasks).set(id, saved));
        return { task: saved };
      }),
    setEnabled: (input, pause) =>
      Effect.gen(function* () {
        const current = (yield* Ref.get(world.tasks)).get(input.id)!;
        const saved = { ...current, enabled: input.enabled };
        yield* Ref.update(world.tasks, (tasks) => new Map(tasks).set(input.id, saved));
        yield* Ref.update(world.pauses, (all) => [
          ...all,
          `${input.id}:${input.enabled}:${pause?.by}:${pause?.reason}`,
        ]);
        return { task: saved };
      }),
    delete: (input) =>
      Ref.update(world.tasks, (tasks) => {
        const next = new Map(tasks);
        next.delete(input.id);
        return next;
      }).pipe(Effect.as({ id: input.id })),
  });

const withRoutines = <A, E>(
  body: (
    routines: BotRoutines.BotRoutines["Service"],
    world: World,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const world: World = {
      usage: yield* Ref.make(new Map<string, { input: number; output: number }>()),
      commands: yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]),
      alerts: yield* Ref.make<Array<string>>([]),
      tasks: yield* Ref.make(new Map<string, ScheduledTask>([[taskId, task()]])),
      pauses: yield* Ref.make<Array<string>>([]),
    };
    yield* TestClock.setTime(NOON);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
        runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
        created_at, updated_at)
      VALUES (${botId}, 'Digest', 'personal', 'owner', 'Be brief.', 1,
        '{"instanceId":"claudeAgent","model":"claude-haiku-4-5"}', 'approval-required',
        'project:bots', '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}',
        '{"mentions":true,"directMessages":true,"routines":true}', 1,
        '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')
    `;
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      DateTime.layerCurrentZoneOffset(0),
      projections(world),
      scheduledTasks(world),
      Layer.mock(Orchestrator.OrchestratorV2)({
        dispatch: (command) =>
          Ref.update(world.commands, (all) => [...all, command]).pipe(
            Effect.as({ sequence: 1 } as never),
          ),
        streamDomainEvents: Stream.never,
      }),
      Layer.sync(BotChannel.BotChannels, () =>
        BotChannel.makeRegistry([
          {
            id: "team-relay",
            reply: () => Effect.void,
            askApproval: () => Effect.void,
            linkToThread: (id) => `t3://${id}`,
            alertOwner: (alert) =>
              Ref.update(world.alerts, (all) => [...all, `${alert.kind}:${alert.botId}`]),
          },
        ]),
      ),
    );
    return yield* Effect.gen(function* () {
      return yield* body(yield* BotRoutines.BotRoutines, world);
    }).pipe(Effect.provide(BotRoutines.layer.pipe(Layer.provide(dependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

/** A routine run that went out and finished, costing `input`/`output` million tokens. */
const runOnce = (
  routines: BotRoutines.BotRoutines["Service"],
  world: World,
  n: number,
  tokens: { input: number; output: number },
  status: "completed" | "failed" = "completed",
  error: string | null = null,
) =>
  Effect.gen(function* () {
    const messageId = MessageId.make(`scheduled-task-message:${n}`);
    const runId = RunId.make(`run:${n}`);
    const gate = yield* routines.hooks.beforeRun({
      task: task(),
      messageId,
      boundThreadId: null,
    });
    if (gate._tag === "skip") return { gate, pause: undefined };
    const launched = gate.launch?.threadId ?? threadId;
    yield* routines.hooks.runDispatched({
      task: task(),
      messageId,
      startedAt: `2026-07-01T12:00:0${n}.000Z`,
      threadId: launched,
      error: null,
    });
    yield* Ref.update(world.usage, (usage) =>
      new Map(usage).set(runId, { input: tokens.input * 1e6, output: tokens.output * 1e6 }),
    );
    const { pause } = yield* routines.hooks.runFinished({
      messageId,
      threadId: launched,
      runId,
      status,
      error,
    });
    return { gate, pause };
  });

it.effect("records each run's estimated cost against the bot, routine and asker", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      const { gate } = yield* runOnce(routines, world, 1, { input: 1, output: 0.1 });
      // The routine's thread is recorded as the bot's before it exists, on the bot's model.
      expect(gate._tag).toBe("run");
      if (gate._tag === "run") {
        expect(gate.launch?.modelSelection.model).toBe("claude-haiku-4-5");
        expect(gate.launch?.runtimeMode).toBe("approval-required");
        const sql = yield* SqlClient.SqlClient;
        const conversations = yield* sql<{ bot_id: string }>`
          SELECT bot_id FROM bot_conversation WHERE thread_id = ${gate.launch!.threadId}
        `;
        expect(conversations).toEqual([{ bot_id: botId }]);
      }
      const overview = yield* routines.overview(botId);
      // 1M input at $3 and 0.1M output at $15.
      expect(overview.routines[0]?.lastRun?.costUsd).toBeCloseTo(4.5);
      expect(overview.routines[0]?.lastRun?.asker).toBe("t3:owner");
      expect(overview.spentTodayUsd).toBeCloseTo(4.5);
      expect(overview.ownerSpentTodayUsd).toBeCloseTo(4.5);
      expect(overview.health).toBe("ok");
    }),
  ),
);

it.effect("a routine's model override wins over the bot's model", () =>
  withRoutines((routines) =>
    Effect.gen(function* () {
      const gate = yield* routines.hooks.beforeRun({
        task: task({
          modelOverride: { instanceId: "claudeAgent", model: "claude-opus-4-5" } as never,
        }),
        messageId: MessageId.make("scheduled-task-message:override"),
        boundThreadId: null,
      });
      expect(gate._tag === "run" && gate.launch?.modelSelection.model).toBe("claude-opus-4-5");
    }),
  ),
);

it.effect("a spent daily budget pauses the bot's routines until the next day", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      yield* routines.setLimits({ botId, dailyBudgetUsd: 5, runCostCapUsd: null });
      yield* runOnce(routines, world, 1, { input: 1, output: 0.1 });
      yield* runOnce(routines, world, 2, { input: 1, output: 0.1 });
      const { gate } = yield* runOnce(routines, world, 3, { input: 1, output: 0.1 });
      expect(gate._tag).toBe("skip");
      const overview = yield* routines.overview(botId);
      expect(overview.pause?.by).toBe("system");
      expect(overview.pause?.reason).toBe("budget");
      expect(overview.pause?.until).toBe("2026-07-02T00:00:00.000Z");
      expect(yield* Ref.get(world.alerts)).toContain(`budget:${botId}`);
      // The next day the pause has lifted.
      yield* TestClock.setTime(Date.parse("2026-07-02T00:00:01.000Z"));
      expect((yield* routines.overview(botId)).pause).toBeNull();
    }),
  ),
);

it.effect("the owner's budget across their bots also pauses routines", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      yield* routines.setLimits({
        botId,
        dailyBudgetUsd: null,
        runCostCapUsd: null,
        ownerDailyBudgetUsd: 4,
      });
      yield* runOnce(routines, world, 1, { input: 1, output: 0.1 });
      const { gate } = yield* runOnce(routines, world, 2, { input: 1, output: 0.1 });
      expect(gate._tag).toBe("skip");
      expect((yield* routines.overview(botId)).ownerDailyBudgetUsd).toBe(4);
    }),
  ),
);

it.effect("a run that passes its cost cap is stopped", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      yield* routines.setLimits({ botId, dailyBudgetUsd: null, runCostCapUsd: 1 });
      const messageId = MessageId.make("scheduled-task-message:capped");
      const gate = yield* routines.hooks.beforeRun({
        task: task(),
        messageId,
        boundThreadId: null,
      });
      const launched = gate._tag === "run" ? gate.launch!.threadId : threadId;
      yield* routines.hooks.runDispatched({
        task: task(),
        messageId,
        startedAt: "2026-07-01T12:00:00.000Z",
        threadId: launched,
        error: null,
      });
      yield* Ref.update(world.usage, (usage) =>
        new Map(usage).set(`run:${messageId}`, { input: 1e6, output: 0 }),
      );
      yield* routines.observe({
        type: "provider-turn.updated",
        threadId: launched,
      } as OrchestrationV2DomainEvent);
      const stops = (yield* Ref.get(world.commands)).filter(
        (command) => command.type === "thread.stop",
      );
      expect(stops).toHaveLength(1);
      yield* routines.hooks.runFinished({
        messageId,
        threadId: launched,
        runId: RunId.make(`run:${messageId}`),
        status: "interrupted",
        error: null,
      });
      expect((yield* routines.overview(botId)).routines[0]?.lastRun?.status).toBe(
        "stopped_cost_cap",
      );
    }),
  ),
);

it.effect("alerts the owner when a run costs twice the bot's median", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      for (const n of [1, 2, 3]) yield* runOnce(routines, world, n, { input: 0.1, output: 0 });
      expect(yield* Ref.get(world.alerts)).toEqual([]);
      yield* runOnce(routines, world, 4, { input: 0.2, output: 0 });
      expect(yield* Ref.get(world.alerts)).toEqual([`cost_spike:${botId}`]);
      expect((yield* routines.overview(botId)).alerts.map((alert) => alert.kind)).toEqual([
        "cost_spike",
      ]);
    }),
  ),
);

it.effect("three failures in a row pause the routine as repeated_failures", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach([1, 2, 3], (n) =>
        runOnce(routines, world, n, { input: 0, output: 0 }, "failed", "boom"),
      );
      expect(results[1]!.pause).toBeUndefined();
      expect(results[2]!.pause).toEqual({ by: "system", reason: "repeated_failures" });
      expect((yield* routines.overview(botId)).routines[0]?.health).toBe("failing");
    }),
  ),
);

it.effect("a connector refusing the bot's credentials pauses it as auth_failed", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      const { pause } = yield* runOnce(
        routines,
        world,
        1,
        { input: 0, output: 0 },
        "failed",
        "MCP server returned 401 Unauthorized",
      );
      expect(pause?.reason).toBe("auth_failed");
      expect((yield* routines.overview(botId)).health).toBe("auth_failed");
    }),
  ),
);

it.effect("records who paused a routine and clears it on resume", () =>
  withRoutines((routines) =>
    Effect.gen(function* () {
      yield* routines.hooks.enabledChanged({
        task: task({ enabled: false }),
        enabled: false,
        pause: { by: "person", reason: "On holiday" },
      });
      expect((yield* routines.overview(botId)).routines[0]?.pause).toMatchObject({
        by: "person",
        reason: "On holiday",
        at: "2026-07-01T12:00:00.000Z",
      });
      yield* routines.hooks.enabledChanged({
        task: task(),
        enabled: true,
        pause: { by: "person", reason: "resumed" },
      });
      expect((yield* routines.overview(botId)).routines[0]?.pause).toBeNull();
    }),
  ),
);

it.effect("a bot manages only its own routines, within its cap, audited as the bot", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      yield* routines.setRoutineCap({ botId, routineCapOverride: 2 });
      const created = yield* routines.botSave(botId, {
        title: "Standup",
        prompt: "Post the standup",
        schedule: { type: "fixed_time", timeOfDay: "08:00" },
        timeZone: "Europe/Berlin",
      });
      expect(created.botId).toBe(botId);
      expect(created.timeZone).toBe("Europe/Berlin");
      const third = yield* Effect.flip(
        routines.botSave(botId, {
          title: "One too many",
          prompt: "Nope",
          schedule: { type: "fixed_time", timeOfDay: "10:00" },
        }),
      );
      expect(third.reason).toBe("routine-cap-reached");

      yield* Ref.update(world.tasks, (tasks) =>
        new Map(tasks).set(
          "scheduled-task:other",
          task({
            id: ScheduledTaskId.make("scheduled-task:other"),
            botId: BotId.make("bot:other"),
          }),
        ),
      );
      const foreign = yield* Effect.flip(
        routines.botSetEnabled(botId, {
          taskId: ScheduledTaskId.make("scheduled-task:other"),
          enabled: false,
          reason: "mine now",
        }),
      );
      expect(foreign.reason).toBe("not-allowed");

      yield* routines.botSetEnabled(botId, { taskId, enabled: false, reason: "nothing to report" });
      expect(yield* Ref.get(world.pauses)).toEqual([`${taskId}:false:bot:nothing to report`]);

      const sql = yield* SqlClient.SqlClient;
      const audit = yield* sql<{ subject: string; channel: string }>`
        SELECT subject, channel FROM bot_audit WHERE bot_id = ${botId} AND subject LIKE 'routine:%' ORDER BY audit_id
      `;
      expect(audit).toEqual([
        { subject: `routine:${created.id}:create`, channel: "bot" },
        { subject: `routine:${taskId}:pause`, channel: "bot" },
      ]);
    }),
  ),
);

it.effect("routine memory is scoped to the bot and routine", () =>
  withRoutines((routines) =>
    Effect.gen(function* () {
      expect(yield* routines.readMemory(botId, taskId)).toBe("");
      yield* routines.writeMemory(botId, taskId, "last digest covered #41");
      expect(yield* routines.readMemory(botId, taskId)).toBe("last digest covered #41");
      expect(yield* routines.readMemory(BotId.make("bot:other"), taskId)).toBe("");
      const tooLong = yield* Effect.flip(
        routines.writeMemory(botId, taskId, "x".repeat(BotRoutines.MEMORY_MAX_CHARS + 1)),
      );
      expect(tooLong.reason).toBe("invalid");
    }),
  ),
);

it.effect("a one-off routine that deletes itself leaves an audit row", () =>
  withRoutines((routines) =>
    Effect.gen(function* () {
      yield* routines.writeMemory(botId, taskId, "notes");
      yield* routines.hooks.removed({ task: task({ runsRemaining: 1 }), reason: "runs_used" });
      const sql = yield* SqlClient.SqlClient;
      const audit = yield* sql<{ subject: string; outcome: string }>`
        SELECT subject, outcome FROM bot_audit WHERE bot_id = ${botId}
      `;
      expect(audit).toEqual([{ subject: `routine:${taskId}:delete`, outcome: "runs_used" }]);
      expect(yield* routines.readMemory(botId, taskId)).toBe("");
    }),
  ),
);

it.effect("routines of a turned-off bot do not run", () =>
  withRoutines((routines) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE bot SET enabled = 0 WHERE bot_id = ${botId}`;
      const gate = yield* routines.hooks.beforeRun({
        task: task(),
        messageId: MessageId.make("scheduled-task-message:off"),
        boundThreadId: null,
      });
      expect(gate._tag).toBe("skip");
    }),
  ),
);

it.effect("installs its hooks into the scheduler's slot when it starts", () =>
  Effect.gen(function* () {
    const installed = yield* Ref.make(false);
    yield* withRoutines((routines) =>
      routines
        .install(
          RoutineHooks.RoutineHooksSlot.of({
            install: () => Ref.set(installed, true),
          }),
        )
        .pipe(
          Effect.andThen(Ref.get(installed)),
          Effect.map((value) => expect(value).toBe(true)),
        ),
    );
  }),
);

it.effect("routine runs act as the owner but are marked as started by a routine", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      yield* runOnce(routines, world, 1, { input: 0.001, output: 0.001 });
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ asker_json: string }>`SELECT asker_json FROM bot_turn`;
      expect(rows.map((row) => JSON.parse(row.asker_json))).toEqual([
        { channel: "t3", id: "owner", displayName: "T3 Code user", automated: true },
      ]);
    }),
  ),
);

it.effect("approving a proposal creates exactly the proposed routines, once", () =>
  withRoutines((routines, world) =>
    Effect.gen(function* () {
      const weekdays = [1, 2, 3, 4, 5];
      const proposed = [
        {
          title: "Morning scan",
          prompt: "Full scan, digest to Chief of Staff.",
          schedule: { type: "fixed_time" as const, timeOfDay: "07:30", weekdays },
          timeZone: "America/Denver",
        },
        {
          title: "Midday scan",
          prompt: "Midday scan.",
          schedule: { type: "fixed_time" as const, timeOfDay: "12:00", weekdays },
          timeZone: "America/Denver",
        },
        {
          title: "Afternoon scan",
          prompt: "Afternoon scan, end-of-day deadlines.",
          schedule: { type: "fixed_time" as const, timeOfDay: "16:00", weekdays },
          timeZone: "America/Denver",
        },
      ];
      const proposal = yield* routines.propose(botId, {
        routines: proposed,
        reason: "Chief of Staff asked for three weekday scans.",
        requestedBy: "Chief of Staff",
      });
      expect(proposal.status).toBe("pending");
      // Proposing changes nothing yet.
      expect((yield* Ref.get(world.tasks)).size).toBe(1);
      expect((yield* routines.proposals({ botId })).proposals.map((p) => p.id)).toEqual([
        proposal.id,
      ]);

      // Two approvals racing, then a third: the routines are made once.
      yield* Effect.all(
        [
          routines.approveProposal({ botId, proposalId: proposal.id }),
          routines.approveProposal({ botId, proposalId: proposal.id }),
        ],
        { concurrency: 2 },
      );
      yield* routines.approveProposal({ botId, proposalId: proposal.id });

      const made = [...(yield* Ref.get(world.tasks)).values()].filter((t) => t.id !== taskId);
      expect(
        made.map((t) => ({
          title: t.title,
          prompt: t.prompt,
          timeZone: t.timeZone,
          botId: t.botId,
        })),
      ).toEqual(
        proposed.map((p) => ({ title: p.title, prompt: p.prompt, timeZone: p.timeZone, botId })),
      );
      expect((yield* routines.proposals({ botId })).proposals).toEqual([]);

      const sql = yield* SqlClient.SqlClient;
      const stored = yield* sql<{ status: string; created_json: string }>`
        SELECT status, created_json FROM bot_routine_proposal WHERE proposal_id = ${proposal.id}`;
      expect(stored[0]?.status).toBe("approved");
      expect(JSON.parse(stored[0]!.created_json)).toEqual(made.map((t) => t.id));

      // A decided proposal can't be discarded, and a discarded one can't be approved.
      const late = yield* Effect.flip(routines.discardProposal({ botId, proposalId: proposal.id }));
      expect(late.reason).toBe("invalid");
      const other = yield* routines.propose(botId, {
        routines: [proposed[0]!],
        requestedBy: "Sam",
      });
      yield* routines.discardProposal({ botId, proposalId: other.id });
      const refused = yield* Effect.flip(routines.approveProposal({ botId, proposalId: other.id }));
      expect(refused.reason).toBe("invalid");
      expect((yield* Ref.get(world.tasks)).size).toBe(4);

      // Another bot's id never reaches this bot's proposal.
      const foreign = yield* Effect.flip(
        routines.approveProposal({ botId: BotId.make("bot:other"), proposalId: proposal.id }),
      );
      expect(foreign.reason).toBe("not-found");
    }),
  ),
);
