// The orchestrator's own guard for a walled thread (fork/botTools.ts), under every client and tool: a command that puts
// its work on another agent is refused when it's made, a client's switches that leave its wall as it was change
// nothing, and a move that was asked for before the wall still doesn't leave.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as Environment from "../environment/ServerEnvironment.ts";
import * as CheckpointRollbackService from "../orchestration-v2/CheckpointRollbackService.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../orchestration-v2/ProviderTurnStartService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Projects from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  isLimitedAgentRefusal,
  LIMITED_AGENT_PREFIX,
  LIMITED_DEPARTURE,
  onOwnAgentIfLimited,
  onlyMcpServers,
  refuseLimitedAgent,
} from "./botTools.ts";

const codex = ProviderInstanceId.make("codex");
const ia = ProviderInstanceId.make("ia");
const walls = onlyMcpServers({ mcpServers: { github: {}, mail: {} } }, ["github"]);
const iaSettings = {
  ia: { driver: "acpRegistry", config: { agentId: "invincible-agent" } },
  legacy: { driver: "acpRegistry", config: { agentId: "invincible-agent" } },
};

const adapter = (instanceId: ProviderInstanceId, driver: string) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  }) as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

// The orchestrator as upstream's control-reads test builds it: a database in memory, no provider process, and an agent
// on Invincible-Agent beside one on Codex.
const orchestratorOf = (
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]> = [
    adapter(codex, "codex"),
    adapter(ia, "acpRegistry"),
  ],
) => {
  const database = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    database,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
    EffectOutbox.layer.pipe(Layer.provide(database)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "wall-guard" },
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      {
        databaseLayer: database,
        runEffectWorker: false,
        settings: { providerInstances: iaSettings as never },
      },
    ),
  );
};
const orchestratorLayer = orchestratorOf();

/** A thread on Invincible-Agent (or `agent`) with these switches; how to dispatch to it and read it back. */
const threadOnIa = (
  name: string,
  toolOverrides: ThreadToolOverrides | undefined,
  agent: ProviderInstanceId = ia,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create-${name}`),
      threadId,
      projectId: ProjectId.make("project:walled"),
      title: name,
      modelSelection: { instanceId: agent, model: "model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(toolOverrides === undefined ? {} : { toolOverrides }),
      createdBy: "user",
      creationSource: "web",
    });
    let sent = 0;
    /** The command's refusal, or "done". */
    const outcome = (command: object) =>
      orchestrator
        .dispatch({ commandId: CommandId.make(`${name}-${++sent}`), threadId, ...command } as never)
        .pipe(
          Effect.as("done"),
          Effect.catch((error) =>
            Effect.succeed(
              `${error._tag}: ${"cause" in error ? String(error.cause) : error.message}`,
            ),
          ),
        );
    const message = (modelSelection?: object, mode = "start_immediately") =>
      outcome({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message:${name}-${sent + 1}`),
        text: "Go.",
        attachments: [],
        dispatchMode: { type: mode },
        ...(modelSelection === undefined ? {} : { modelSelection }),
      });
    const records = () => projections.getThreadProjection(threadId);
    const thread = () => records().pipe(Effect.map((projection) => projection.thread));
    return { outcome, message, thread, records };
  });

it.effect(
  "a command doesn't move a walled thread's work onto an agent that can't hold its wall",
  () =>
    Effect.gen(function* () {
      const walled = yield* threadOnIa("walled", walls);
      const onCodex = { instanceId: codex, model: "gpt-5.1-codex" };
      for (const refused of [
        yield* walled.outcome({ type: "provider.switch", modelSelection: onCodex }),
        yield* walled.outcome({ type: "thread.model-selection.set", modelSelection: onCodex }),
        yield* walled.message(onCodex),
      ]) {
        assert.include(refused, "OrchestratorDispatchError");
        assert.include(refused, "only Invincible-Agent or Claude Code can hold that limit");
      }
      assert.strictEqual((yield* walled.thread()).modelSelection.instanceId, ia);
      // On Invincible-Agent, which takes its MCP servers from T3 alone, it goes ahead.
      const otherModel = { instanceId: ia, model: "other" };
      assert.strictEqual(
        yield* walled.outcome({ type: "thread.model-selection.set", modelSelection: otherModel }),
        "done",
      );
      assert.strictEqual(yield* walled.message(otherModel), "done");
      // A thread without a wall is as before.
      const open = yield* threadOnIa("open", undefined);
      assert.strictEqual(
        yield* open.outcome({ type: "provider.switch", modelSelection: onCodex }),
        "done",
      );
      assert.strictEqual((yield* open.thread()).modelSelection.instanceId, codex);
    }).pipe(Effect.provide(orchestratorLayer)),
);

it.effect(
  "a walled thread's queued message isn't edited onto an agent that can't hold its wall",
  () =>
    Effect.gen(function* () {
      const walled = yield* threadOnIa("queued", walls);
      assert.strictEqual(yield* walled.message(), "done");
      assert.strictEqual(yield* walled.message(undefined, "queue_after_active"), "done");
      const queued = (yield* walled.records()).runs.find((run) => run.status === "queued")!;
      const edit = (instanceId: ProviderInstanceId) =>
        walled.outcome({
          type: "queued-run.edit",
          runId: queued.id,
          text: "Go on.",
          modelSelection: { instanceId, model: "model" },
        });
      assert.include(
        yield* edit(codex),
        "only Invincible-Agent or Claude Code can hold that limit",
      );
      assert.strictEqual(yield* edit(ia), "done");
    }).pipe(Effect.provide(orchestratorLayer)),
);

it.effect("a wall doesn't arrive on a thread whose agent can't hold it", () =>
  Effect.gen(function* () {
    // Switched to Codex while unwalled, then walled: the order the guard on switches alone missed.
    const onCodex = yield* threadOnIa("codex-open", undefined, codex);
    assert.include(
      yield* onCodex.outcome({ type: "thread.tool-overrides.set", toolOverrides: walls }),
      "only Invincible-Agent or Claude Code can hold that limit",
    );
    assert.isUndefined((yield* onCodex.thread()).toolOverrides);
    // A server switched off by hand is no wall.
    assert.strictEqual(
      yield* onCodex.outcome({
        type: "thread.tool-overrides.set",
        toolOverrides: { mcpServers: { mail: false } },
      }),
      "done",
    );
    // Created walled on Codex, as a client's launch with switches and a model creates it.
    const created = yield* Effect.flip(threadOnIa("codex-walled", walls, codex));
    assert.include(String("cause" in created ? created.cause : created), "only Invincible-Agent");
    // On Invincible-Agent, both go ahead.
    const onIa = yield* threadOnIa("ia-open", undefined);
    assert.strictEqual(
      yield* onIa.outcome({ type: "thread.tool-overrides.set", toolOverrides: walls }),
      "done",
    );
    yield* threadOnIa("ia-walled", walls);
  }).pipe(Effect.provide(orchestratorLayer)),
);

it.effect(
  "a client's switches that leave a walled thread's wall as it was don't end its turn",
  () =>
    Effect.gen(function* () {
      const walled = yield* threadOnIa("panel", walls);
      assert.strictEqual(yield* walled.message(), "done");
      // A tools panel that knows nothing of the wall sends the switches it shows: stored, they're the same.
      assert.strictEqual(
        yield* walled.outcome({
          type: "thread.tool-overrides.set",
          toolOverrides: { mcpServers: { mail: false } },
        }),
        "done",
      );
      assert.deepStrictEqual((yield* walled.thread()).toolOverrides, walls);
      // One that does narrow it still waits for the work to finish.
      assert.include(
        yield* walled.outcome({
          type: "thread.tool-overrides.set",
          toolOverrides: { mcpServers: { github: false } },
        }),
        "Tools can change once the thread's current work finishes.",
      );
    }).pipe(Effect.provide(orchestratorLayer)),
);

it.effect(
  "a wall given to a running thread is a change of its tools: it waits for the work to finish",
  () =>
    Effect.gen(function* () {
      for (const [name, wall] of [
        ["no-servers", onlyMcpServers({ mcpServers: {} }, [])],
        ["some", walls],
      ] as const) {
        const open = yield* threadOnIa(name, undefined);
        assert.strictEqual(yield* open.message(), "done");
        assert.include(
          yield* open.outcome({ type: "thread.tool-overrides.set", toolOverrides: wall }),
          "Tools can change once the thread's current work finishes.",
        );
        assert.isUndefined((yield* open.thread()).toolOverrides);
      }
    }).pipe(Effect.provide(orchestratorLayer)),
);

it.effect("a walled thread's refusal says what to do, not a workflow step's remedy", () =>
  Effect.gen(function* () {
    const providers = [
      { instanceId: "codex", driver: "codex" },
      { instanceId: "ia", driver: "acpRegistry" },
    ];
    const settings = Effect.succeed({ providerInstances: iaSettings });
    const refused = yield* Effect.flip(refuseLimitedAgent(walls, "codex", providers, settings));
    assert.strictEqual(refused.code, "capability_denied");
    assert.include(refused.message, "This thread's MCP servers are limited");
    assert.include(refused.message, "only Invincible-Agent or Claude Code can hold that limit");
    assert.include(refused.message, 'agent "codex" (driver "codex")');
    // Every agent that holds a wall is named, and the delegated-result fallback still knows the refusal.
    assert.include(refused.message, "Run this thread's work on Invincible-Agent or Claude Code.");
    const dispatchFailure = (cause: string) => ({ _tag: "OrchestratorDispatchError", cause });
    assert.isTrue(refused.message.startsWith(LIMITED_AGENT_PREFIX));
    assert.isTrue(isLimitedAgentRefusal(dispatchFailure(refused.message)));
    assert.isFalse(isLimitedAgentRefusal(dispatchFailure("Thread thread:gone is deleted.")));
    assert.notInclude(refused.message, "step");
    assert.notInclude(refused.message, "`mcpServers`");
    const unknown = yield* Effect.flip(refuseLimitedAgent(walls, "nope", providers, settings));
    assert.include(unknown.message, 'agent "nope" isn\'t configured on this server');
    yield* refuseLimitedAgent(walls, "ia", providers, settings);
  }),
);

/** A move asked for before the thread had its wall, departing now: what it dispatched and forwarded. */
const departWith = (toolOverrides: ThreadToolOverrides | undefined) => {
  const dispatched: Array<unknown> = [];
  const forwarded: Array<unknown> = [];
  const threadId = ThreadId.make("thread:moving");
  const records = {
    thread: {
      ...liveThreadShell(threadId),
      toolOverrides,
      archivedAt: null,
      worktreePath: null,
      handoff: {
        state: "departing",
        handoffId: "handoff-1",
        environmentId: EnvironmentId.make("env-other"),
        label: "Other",
        projectId: ProjectId.make("project:there"),
      },
    },
    runs: [],
    messages: [],
    subagents: [],
  };
  return Effect.gen(function* () {
    const handoff = yield* ThreadHandoff.ThreadHandoff;
    yield* handoff.settle(threadId);
    return { dispatched, forwarded };
  }).pipe(
    Effect.provide(
      ThreadHandoff.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(records as never),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            Layer.mock(PeerLinks.PeerLinks)({
              list: Effect.succeed([]),
              get: () => Effect.succeedNone,
            }),
            Layer.mock(Environment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env")),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(PeerForwarding.PeerForwarding)({
              call: (_scope, _tool, _environment, args) =>
                Effect.sync(() => {
                  forwarded.push(args);
                  return { threadId: "thread-there" };
                }) as never,
            }),
            Layer.mock(HandoffGit.HandoffGit)({}),
            Layer.mock(TaskFolders.TaskFolders)({}),
            FetchHttpClient.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
    Effect.scoped,
  );
};

it.effect("a move asked for before the thread had its wall is refused as it departs", () =>
  Effect.gen(function* () {
    const walled = yield* departWith(walls);
    assert.deepStrictEqual(walled.forwarded, []);
    assert.deepInclude(
      walled.dispatched.map((command) => (command as { readonly handoff?: unknown }).handoff),
      {
        state: "failed",
        handoffId: "handoff-1",
        environmentId: EnvironmentId.make("env-other"),
        label: "Other",
        lastError: LIMITED_DEPARTURE,
      },
    );
    // Its wall came after the move was asked for, so it says the servers are limited, not since when.
    assert.include(LIMITED_DEPARTURE, "MCP servers are limited");
    // One without a wall goes on to send its import.
    const open = yield* departWith(undefined);
    assert.strictEqual(open.forwarded.length, 1);
  }),
);

it.effect(
  "a delegated result whose retry names an agent that can't hold the wall is delivered on the thread's own",
  () =>
    Effect.gen(function* () {
      // A legacy walled thread on Codex: the steer missed its turn, so the result is sent again with the run's model.
      const threadId = ThreadId.make("thread:legacy-walled");
      const onCodex = { instanceId: codex, model: "gpt-5.1-codex" };
      const refusal = (yield* Effect.flip(
        refuseLimitedAgent(
          walls,
          "codex",
          [{ instanceId: "codex", driver: "codex" }],
          Effect.succeed({ providerInstances: iaSettings }),
        ),
      )).message;
      const sent: Array<unknown> = [];
      const now = DateTime.formatIso(yield* DateTime.now);
      const layer = EffectWorker.layerExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              steer: () =>
                Effect.fail(
                  new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    operation: "steer",
                    providerTurnId: ProviderTurnId.make("turn:done"),
                    turnCompleted: true,
                  }),
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  messages: [
                    {
                      id: MessageId.make("message:result"),
                      runId: RunId.make("run:old"),
                      text: "The task finished.",
                      attachments: [],
                      createdBy: "system",
                      creationSource: "server",
                      delegatedCompletion: { taskId: "task-1" },
                    },
                  ],
                  runs: [{ id: RunId.make("run:old"), modelSelection: onCodex }],
                } as never),
              dispatch: (command) =>
                Effect.suspend(() => {
                  sent.push((command as { readonly modelSelection?: unknown }).modelSelection);
                  return (command as { readonly modelSelection?: unknown }).modelSelection ===
                    undefined
                    ? Effect.succeed({ sequence: 1, storedEvents: [] } as never)
                    : Effect.fail(
                        new Orchestrator.OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: refusal,
                        }),
                      );
                }),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
            Layer.mock(RunFinalizationService.RunFinalizationService)({}),
            Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
            Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
            Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
            Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
            ServerSettings.layerTest(),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          id: "effect:steer",
          commandId: CommandId.make("command:steer"),
          threadId,
          request: {
            type: "provider-turn.steer",
            providerSessionId: ProviderSessionId.make("session:old"),
            providerThreadId: ProviderThreadId.make("provider-thread:old"),
            providerTurnId: ProviderTurnId.make("turn:done"),
            messageId: MessageId.make("message:result"),
          },
          status: "running",
          attemptCount: 1,
          availableAt: now,
          leaseOwner: "test-worker",
          createdAt: now,
          updatedAt: now,
          completedAt: null,
          lastError: null,
        });
      }).pipe(Effect.provide(layer));
      // Refused on Codex, then sent on the thread's own agent: not retried until it's dropped.
      assert.deepStrictEqual(sent, [onCodex, undefined]);
    }),
);

it.effect(
  "a wall's refusal isn't kept as a rejection: the same command is judged again, so a retry is delivered",
  () =>
    Effect.gen(function* () {
      const walled = yield* threadOnIa("retried", walls);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const followUp = {
        type: "message.dispatch",
        commandId: CommandId.make("command:steer-follow-up:effect-1"),
        threadId: ThreadId.make("thread:retried"),
        messageId: MessageId.make("message:retried-result"),
        text: "The task finished.",
        attachments: [],
        modelSelection: { instanceId: codex, model: "gpt-5.1-codex" },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "system",
        creationSource: "server",
      } as never;
      // The worker's first attempt: refused for the wall, and its fallback fails on something passing.
      const flaky = {
        dispatch: (command: {
          readonly commandId: string;
        }): Effect.Effect<
          unknown,
          Orchestrator.OrchestratorV2Error | { readonly _tag: "DatabaseLocked" }
        > =>
          command.commandId.endsWith(":own-agent")
            ? Effect.fail({ _tag: "DatabaseLocked" } as const)
            : orchestrator.dispatch(command as never),
      };
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(onOwnAgentIfLimited(flaky).dispatch(followUp))),
      );
      // The same command again is refused for the wall again, not as one rejected before.
      const again = yield* Effect.flip(orchestrator.dispatch(followUp));
      assert.strictEqual(again._tag, "OrchestratorDispatchError");
      // So the worker's retry falls back and delivers the result on the thread's own agent.
      yield* onOwnAgentIfLimited(orchestrator).dispatch(followUp);
      assert.isTrue(
        (yield* walled.records()).messages.some(
          (message) => message.id === MessageId.make("message:retried-result"),
        ),
      );
    }).pipe(Effect.provide(orchestratorLayer)),
);

it.effect("only a wall's refusal is sent again without its model; any other is passed on", () =>
  Effect.gen(function* () {
    const sent: Array<string> = [];
    const refusing = {
      dispatch: (command: { readonly commandId: string; readonly modelSelection?: unknown }) =>
        Effect.suspend(() => {
          sent.push(command.commandId);
          return Effect.fail(
            new Orchestrator.OrchestratorDispatchError({
              commandId: CommandId.make(command.commandId),
              commandType: "message.dispatch",
              cause: "Thread thread:gone is deleted.",
            }),
          );
        }),
    };
    const refused = yield* Effect.flip(
      onOwnAgentIfLimited(refusing).dispatch({
        commandId: "command:steer-follow-up:effect-2",
        modelSelection: { instanceId: codex, model: "gpt-5.1-codex" },
      }),
    );
    assert.strictEqual(String(refused.cause), "Thread thread:gone is deleted.");
    assert.deepStrictEqual(sent, ["command:steer-follow-up:effect-2"]);
  }),
);

it.effect("a walled thread's new switches are judged as they'd be kept, its wall included", () => {
  // A thread walled on an agent that held it, whose agent no longer does (as one walled before these checks).
  const legacy = adapter(ProviderInstanceId.make("legacy"), "acpRegistry");
  return Effect.gen(function* () {
    const walled = yield* threadOnIa("kept", walls, ProviderInstanceId.make("legacy"));
    (legacy as { driver: string }).driver = "codex";
    // A tools panel's switches carry no wall, but stored they keep it: so it's judged walled, on its agent.
    assert.include(
      yield* walled.outcome({
        type: "thread.tool-overrides.set",
        toolOverrides: { mcpServers: { github: false } },
      }),
      "only Invincible-Agent or Claude Code can hold that limit",
    );
  }).pipe(
    Effect.provide(orchestratorOf([adapter(codex, "codex"), adapter(ia, "acpRegistry"), legacy])),
  );
});
