import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderSessionId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { USER_STOP_REASON } from "./runInterruptResult.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AutoRoutingConstraints, ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { AgentScope } from "@t3tools/shared/AgentScope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuard.ts";

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    // A client cannot claim a linked environment's origin, a parent there, a launching chat or a cap bypass.
    repoCapBypass: "user_requested",
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    // A client's message goes through intake; only the server folds one into the creation.
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    // Nor a workflow run it is a step of.
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
    launchedFrom: { threadId: ThreadId.make("thread:forged-launcher") },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
  expect(stamped).not.toHaveProperty("launchedFrom");
  expect(stamped).not.toHaveProperty("repoCapBypass");

  const edit = ThreadManagementService.withCreationProvenance(
    {
      type: "queued-run.edit",
      commandId: CommandId.make("command:thread-management:edit"),
      threadId: ThreadId.make("thread:thread-management:create"),
      runId: RunId.make("run:thread-management:edit"),
      text: "Mine again",
    },
    { createdBy: "user", creationSource: "mobile" },
  );
  expect(edit).toMatchObject({ editedBy: { createdBy: "user", creationSource: "mobile" } });

  // A client's Stop is a person's; a server caller that names no reason is not counted as one.
  const stop = ThreadManagementService.withCreationProvenance(
    {
      type: "thread.stop",
      commandId: CommandId.make("command:thread-management:stop"),
      threadId: ThreadId.make("thread:thread-management:create"),
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(stop).toMatchObject({ reason: USER_STOP_REASON });
  const interrupt = ThreadManagementService.withCreationProvenance(
    {
      type: "run.interrupt",
      commandId: CommandId.make("command:thread-management:interrupt"),
      threadId: ThreadId.make("thread:thread-management:create"),
      runId: RunId.make("run:thread-management:edit"),
    },
    { createdBy: "user", creationSource: "mobile" },
  );
  expect(interrupt).toMatchObject({ reason: USER_STOP_REASON });
});

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerDispatchChokepointTest =
  (
    settingsLayer: ReturnType<typeof ServerSettings.layerTest>,
    options: {
      /** The thread already ran, so Auto keeps it on the account it last ran on. */
      readonly started?: boolean;
      readonly latestRunModelSelection?: OrchestrationV2ThreadShell["modelSelection"];
      readonly quotaRouting?: Layer.Layer<AutoQuotaRouting.AutoQuotaRouting>;
      readonly accountRouting?: Layer.Layer<AccountRouting.AccountRouting>;
      readonly runs?: (threadId: ThreadId) => ReadonlyArray<Partial<OrchestrationV2Run>>;
      readonly providerThreads?: ReadonlyArray<unknown>;
      /** The thread's own pick, when it is not `codex_work`'s "test" model. */
      readonly modelSelection?: ModelSelection;
    } = {},
  ) =>
  (dispatched: Array<OrchestrationV2ServerCommand>) => {
    const modelSelection = options.modelSelection ?? {
      instanceId: ProviderInstanceId.make("codex_work"),
      model: "test",
    };
    const thread = {
      id: ThreadId.make("thread:thread-management:chokepoint"),
      projectId: ProjectId.make("project:thread-management:chokepoint"),
      providerInstanceId: modelSelection.instanceId,
      activeProviderThreadId: options.started
        ? ProviderThreadId.make("provider-thread:started")
        : null,
      latestRunId: options.started
        ? RunId.make("run:thread-management:started")
        : options.latestRunModelSelection
          ? RunId.make("last-auto-run")
          : null,
      latestRunModelSelection: options.latestRunModelSelection,
      deletedAt: null,
      modelSelection,
    };
    return ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: (threadId) =>
            Effect.succeed({
              thread,
              runs: options.runs?.(threadId) ?? [],
              providerThreads: options.providerThreads ?? [],
              providerTurns: [],
              messages: [],
              turnItems: [],
            } as unknown as OrchestrationV2ThreadProjection),
          getThreadShell: () => Effect.succeed(thread as unknown as OrchestrationV2ThreadShell),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(options.accountRouting ?? Layer.empty),
      Layer.provide(options.quotaRouting ?? Layer.empty),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );
  };

it.effect(
  "the dispatch chokepoint refuses a continuation message.dispatch on a project-disabled instance before reaching the orchestrator",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-disabled");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make("message:thread-management:chokepoint-disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );

      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "the dispatch chokepoint allows interactive user turns on allowBackground: false while refusing background dispatches",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [instanceId]: { driver: "codex", enabled: true, allowBackground: false },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;

      // Interactive web user dispatch is allowed normally on the reserved account.
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:interactive-reserved"),
        threadId,
        messageId: MessageId.make("message:thread-management:interactive-reserved"),
        text: "Run my interactive prompt.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      expect(dispatched).toHaveLength(1);

      // Scheduled, agent/MCP, and delegated background dispatches on the reserved account fail cleanly.
      const scheduledError = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:thread-management:scheduled-reserved"),
          threadId,
          messageId: MessageId.make("message:thread-management:scheduled-reserved"),
          text: "Scheduled background run.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("task:reserved"),
        }),
      );
      expect(scheduledError).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(scheduledError).toMatchObject({
        projectId,
        instanceId,
        reason: "background_disallowed",
      });

      const delegatedError = yield* Effect.flip(
        threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:thread-management:delegated-reserved"),
          parentThreadId: threadId,
          parentRunId: RunId.make("run:thread-management:chokepoint"),
          parentNodeId: NodeId.make("node:thread-management:chokepoint"),
          task: "Background delegation.",
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          projectId,
        }),
      );
      expect(delegatedError).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(delegatedError).toMatchObject({
        projectId,
        instanceId,
        reason: "background_disallowed",
      });
      expect(dispatched).toHaveLength(1);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { account: "the destination project enables", offIn: "parent", refused: false },
  { account: "the destination project turns off", offIn: "destination", refused: true },
] as const)(
  "a delegated task in another project's worktree is checked and routed on $account",
  ({ offIn, refused }) => {
    const parentProject = ProjectId.make("project:thread-management:chokepoint");
    const destination = ProjectId.make("project:thread-management:destination");
    const instanceId = ProviderInstanceId.make("codex_work");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const routedIn: Array<ProjectId> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [offIn === "parent" ? parentProject : destination]: {
            providerInstances: { [instanceId]: { enabled: false } },
          },
        },
      }),
      {
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          route: (input) =>
            Effect.sync(() => {
              routedIn.push(input.projectId);
              return input.selection;
            }),
          limits: () =>
            Effect.succeed({
              accounts: new Map(),
              estimated: new Set<never>(),
              models: new Map(),
              credits: new Map(),
              grants: new Map(),
            }),
          retryAccount: () => Effect.succeed({}),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
          creditOverruns: Effect.succeed([]),
          holds: Effect.succeed([]),
          launchLimit: () => Effect.succeed(null),
          failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outcome = yield* Effect.result(
        threads.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:thread-management:foreign-delegate-${offIn}`),
          parentThreadId: ThreadId.make("thread:thread-management:chokepoint"),
          parentRunId: RunId.make("run:thread-management:chokepoint"),
          parentNodeId: NodeId.make("node:thread-management:chokepoint"),
          task: "Fix the bug there.",
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          projectId: destination,
        }),
      );

      expect(routedIn).toEqual([destination]);
      if (refused) {
        expect(outcome._tag).toBe("Failure");
        expect(outcome._tag === "Failure" ? outcome.failure : undefined).toMatchObject({
          projectId: destination,
          instanceId,
        });
        expect(dispatched).toEqual([]);
      } else {
        expect(outcome._tag).toBe("Success");
        expect(dispatched).toHaveLength(1);
      }
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("a delegated task keeps the Claude plan account, model and options it names", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const paid = ProviderInstanceId.make("claude_paid");
  const first = ProviderInstanceId.make("claude_first");
  const named = ProviderInstanceId.make("claude_named");
  const accounts = [paid, first, named].map((instanceId): ServerProvider => ({
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", ...(instanceId === paid ? { type: "apiKey" } : {}) },
    checkedAt: "2026-11-08T00:00:00.000Z",
    models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...(instanceId === paid
      ? {
          billingKind: "payPerUse" as const,
          payPerUse: {
            balanceState: "available" as const,
            linkedPlanInstanceId: first,
            grantUsd: 50,
            meteringStartedAt: "2026-11-01T00:00:00.000Z",
            unpricedUsage: false,
            cycleStart: "2026-11-01T00:00:00.000Z",
            cycleEnd: "2026-12-01T00:00:00.000Z",
            estimatedRemainingUsd: 40,
            checkedAt: "2026-11-08T00:00:00.000Z",
            spendUsd: 10,
            spendSource: "metered" as const,
          },
        }
      : {
          usageLimits: {
            checkedAt: "2026-11-08T00:00:00.000Z",
            windows: [
              {
                id: "seven_day",
                label: "Weekly",
                kind: "weekly" as const,
                usedPercent: 20,
                // The account the task does not name resets first, so it ranks higher.
                resetsAt:
                  instanceId === first ? "2026-11-09T00:00:00.000Z" : "2026-11-12T00:00:00.000Z",
              },
            ],
          },
        }),
  }));
  const settingsLayer = ServerSettings.layerTest({
    providerInstances: {
      [ProviderInstanceId.make("codex_work")]: { driver: "codex", enabled: true },
      ...Object.fromEntries(
        accounts.map((account) => [account.instanceId, { driver: claude, enabled: true }]),
      ),
    },
    providerInstanceFailoverOrder: [paid, first, named],
    failoverLimitedThreads: true,
  });
  const modelSelection = {
    instanceId: named,
    model: "claude-sonnet-5-5",
    options: [{ id: "effort", value: "high" }],
  };
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layerTest = layerDispatchChokepointTest(settingsLayer, {
    accountRouting: AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          settingsLayer,
          // Routing keeps the selection when it fails, so every read it makes must answer.
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(accounts),
          }),
        ),
      ),
      Layer.orDie,
    ),
  })(dispatched);

  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-08T00:03:00.000Z"));
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const delegate = (id: string, selection: ModelSelection) =>
      threads.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`command:thread-management:account-delegate-${id}`),
        parentThreadId: ThreadId.make("thread:thread-management:chokepoint"),
        parentRunId: RunId.make("run:thread-management:chokepoint"),
        parentNodeId: NodeId.make("node:thread-management:chokepoint"),
        task: "Review the change.",
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
    yield* delegate("named", modelSelection);
    // A named API account still moves to the higher plan account, so routing did run.
    yield* delegate("paid", { ...modelSelection, instanceId: paid });

    expect(dispatched).toMatchObject([
      { modelSelection },
      { modelSelection: { instanceId: first } },
    ]);
    expect(dispatched[0]).toHaveProperty("modelSelection", modelSelection);
  }).pipe(Effect.provide(layerTest));
});

it.effect(
  "a replay of an already-accepted command id dispatches despite the instance now being disabled",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-replay");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-replay"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      expect(dispatched.map((command) => command.type)).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { case: "another thread joins the demand its active run serves", to: "other", owned: true },
  { case: "another thread stays unattributed without an active run", to: "other", owned: false },
  { case: "its own thread keeps its own demand rules", to: "self", owned: true },
] as const)("an agent's message to $case", ({ to, owned }) => {
  const sender = ThreadId.make("thread:thread-management:sender");
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const demandId = `demand:${"b".repeat(64)}`;
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [ProviderInstanceId.make("codex_work")]: { driver: "codex", enabled: true },
      },
    }),
    {
      runs: (id) =>
        id === (to === "self" ? threadId : sender) && owned
          ? [
              { id: RunId.make("run:sender:old"), ordinal: 1, status: "completed", demandId: null },
              { id: RunId.make("run:sender:live"), ordinal: 2, status: "running", demandId },
            ]
          : [],
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:agent-send"),
      threadId,
      senderThreadId: to === "self" ? threadId : sender,
      messageId: MessageId.make("message:thread-management:agent-send"),
      text: "Please check the build.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
    });

    expect(dispatched).toMatchObject([{ type: "message.dispatch" }]);
    expect((dispatched[0] as { readonly demandId?: string | null }).demandId).toBe(
      to === "other" && owned ? demandId : undefined,
    );
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([{ scheduled: false }, { scheduled: true }])(
  "checks a first dispatch against the routed account and routes Auto by quota (scheduled: $scheduled)",
  ({ scheduled }) => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const limited = ProviderInstanceId.make("codex_work");
    const routed = ProviderInstanceId.make("codex_personal");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const routeInputs: Array<unknown> = [];
    const firstLaunchChecks: Array<unknown> = [];
    const destinationRequests: AutoQuotaRouting.QuotaDestinationRequest[] = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [limited]: { driver: "codex", enabled: true },
          [routed]: { driver: "codex", enabled: true },
        },
        // The thread's own account would be refused; the routed one is not.
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [limited]: { enabled: false } } },
        },
      }),
      {
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: (request) =>
            Effect.sync(() => {
              destinationRequests.push(request);
              return {
                version: 1 as const,
                driver: ProviderDriverKind.make("codex"),
                selection: { instanceId: routed, model: "funded-model" },
                decidedAt: "2026-11-26T00:00:00.000Z",
                workClass: request.workClass,
                reason: "only_available" as const,
                entitlement: "verified-workspace",
                alternative: null,
                resetsAt: null,
                observedAt: null,
                inventory: "unknown" as const,
              };
            }),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          route: (input) =>
            Effect.sync(() => {
              routeInputs.push(input);
              return { ...input.selection, instanceId: routed };
            }),
          limits: () =>
            Effect.succeed({
              accounts: new Map(),
              estimated: new Set<never>(),
              models: new Map(),
              credits: new Map(),
              grants: new Map(),
            }),
          retryAccount: () => Effect.succeed({}),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
          creditOverruns: Effect.succeed([]),
          holds: Effect.succeed([]),
          launchLimit: () => Effect.succeed(null),
          failoverLaunch: (input) =>
            Effect.sync(() => {
              firstLaunchChecks.push(input);
              if (input.selection.quotaAwareAuto === true) {
                return {
                  selection: { instanceId: routed, model: "fallback" },
                  failover: { reason: "usageLimit" as const, crossProviderFrom: limited },
                };
              }
              return { selection: input.selection, failover: null };
            }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:chokepoint-auto"),
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-auto"),
        text: "First message",
        attachments: [],
        ...(scheduled
          ? {
              scheduledTaskId: ScheduledTaskId.make("scheduled-task:chokepoint-auto"),
              launchAlreadyRouted: true as const,
            }
          : {}),
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      // A thread that never ran has no account of its own to stay on.
      expect(routeInputs).toEqual([
        {
          selection: { instanceId: limited, model: "test" },
          projectId,
          currentInstanceId: null,
          scheduled,
          requesterThreadId: threadId,
        },
      ]);
      expect(firstLaunchChecks).toHaveLength(scheduled ? 0 : 1);
      expect(dispatched).toMatchObject([
        { type: "message.dispatch", modelSelection: { instanceId: routed, model: "test" } },
      ]);
      const unresolved = { instanceId: routed, model: "placeholder", quotaAwareAuto: true };
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:fresh-quota"),
        threadId,
        messageId: MessageId.make("message:thread-management:fresh-quota"),
        text: "First Auto message",
        attachments: [],
        modelSelection: unresolved,
        ...(scheduled
          ? { scheduledTaskId: ScheduledTaskId.make("scheduled-task:fresh-quota") }
          : {}),
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      expect(dispatched.at(-1)).toMatchObject({
        modelSelection: { instanceId: routed, model: "funded-model" },
        autoRoute: { selection: { instanceId: routed, model: "funded-model" } },
      });
      expect(destinationRequests).toMatchObject([
        { projectId, workClass: scheduled ? "scheduled" : "interactive" },
      ]);
      expect(firstLaunchChecks).toHaveLength(scheduled ? 0 : 1);
      const before = dispatched.length;
      const profile = { instanceId: routed, model: "funded-model", quotaAwareAuto: true };
      const proof = AutoQuotaRouting.linkedQuotaProof(projectId, threadId, {
        entitlement: "verified-workspace",
        onCredits: false,
      });
      const bound = (model: string, stamp: string, key: string) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("linked:" + key),
          threadId,
          messageId: MessageId.make("message:" + key),
          text: "Linked",
          attachments: [],
          modelSelection: {
            ...profile,
            model,
            quotaBinding: { driver: ProviderDriverKind.make("codex"), proof: stamp },
          },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const previousPayer = AutoQuotaRouting.linkedQuotaProof(projectId, threadId, {
        entitlement: "previous-workspace",
        onCredits: false,
      });
      for (const effect of [
        bound("funded-model", previousPayer, "switched-payer"),
        bound("different-profile", proof, "switched-profile"),
      ]) {
        const refused = yield* effect.pipe(Effect.flip);
        expect(refused._tag).toBe("OrchestratorAutoRouteUnavailableError");
      }
      expect(dispatched.length).toBe(before);
      yield* bound("funded-model", proof, "confirmed");
      expect(dispatched.at(-1)).toMatchObject({
        autoRoute: {
          linkedBinding: { proof },
          selection: { instanceId: routed, model: "funded-model" },
        },
      });
      yield* threads.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:thread-management:restricted-review"),
        parentThreadId: threadId,
        parentRunId: RunId.make("run:thread-management:chokepoint"),
        parentNodeId: NodeId.make("node:thread-management:chokepoint"),
        task: "Review the diff.",
        role: "review",
        reviewAssignment: { handle: "assignment-1" },
        modelSelection: unresolved,
        runtimeMode: "approval-required",
        interactionMode: "default",
        projectId,
      } as OrchestrationV2ServerCommand);
      // A restricted review may only open on a driver whose session enforces its tool limits.
      const review = destinationRequests.at(-1)!;
      const offer = (driver: string) =>
        review.accepts({ driver: ProviderDriverKind.make(driver) } as never, {
          instanceId: routed,
          model: "funded-model",
        });
      expect([offer("codex"), offer("claudeAgent")]).toEqual([false, true]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { history: "thinking this account produced", recorded: true },
  { history: "no saved thinking", recorded: false },
])("tells routing whether a thread holds $history", ({ recorded }) => {
  const current = ProviderInstanceId.make("codex_work");
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const held: Array<boolean | undefined> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: { [current]: { driver: "claudeAgent", enabled: true } },
    }),
    {
      started: true,
      providerThreads: [
        {
          id: ProviderThreadId.make("provider-thread:started"),
          providerInstanceId: current,
          ...(recorded ? { nativeMetadata: { claudeThinkingInstanceId: current } } : {}),
        },
      ],
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        route: (input) =>
          Effect.sync(() => {
            held.push(input.currentHoldsThinking);
            return input.selection;
          }),
      }),
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:saved-thinking"),
      threadId: ThreadId.make("thread:thread-management:chokepoint"),
      messageId: MessageId.make("message:thread-management:saved-thinking"),
      text: "Carry on",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    expect(held).toEqual([recorded ? true : undefined]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("a buffered provider wake-up stays on its account when routing would move it", () => {
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const current = ProviderInstanceId.make("codex_work");
  const routed = ProviderInstanceId.make("codex_personal");
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const routeInputs: Array<unknown> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: {
        [current]: { driver: "codex", enabled: true },
        [routed]: { driver: "codex", enabled: true },
      },
    }),
    {
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        accountsWithRoom: () => Effect.succeed([]),
        scheduledRunBlock: () => Effect.succeed(null),
        releaseAllowedHolds: Effect.succeed(false),
        threadLimitStand: () => Effect.succeed(null),
        route: (input) =>
          Effect.sync(() => {
            routeInputs.push(input);
            return { ...input.selection, instanceId: routed };
          }),
        limits: () =>
          Effect.succeed({
            accounts: new Map(),
            estimated: new Set<never>(),
            models: new Map(),
            credits: new Map(),
            grants: new Map(),
          }),
        retryAccount: () => Effect.succeed({}),
        creditRefusal: () => Effect.succeed(null),
        creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        creditOverruns: Effect.succeed([]),
        holds: Effect.succeed([]),
        launchLimit: () => Effect.succeed(null),
        failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
      }),
    },
  )(dispatched);

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:thread-management:provider-wake"),
      threadId,
      messageId: MessageId.make("message:thread-management:provider-wake"),
      text: 'Background command "verify" completed (exit code 0)',
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "provider",
    });

    expect(routeInputs).toEqual([]);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).not.toHaveProperty("modelSelection");
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with a missing worktree that cannot be recreated $label", ({ running }) => {
  const projectId = ProjectId.make("project:thread-management:worktree-gone");
  const threadId = ThreadId.make("thread:thread-management:worktree-gone");
  const dispatched: Array<string> = [];
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.mock(WorkspaceGuard.WorkspaceGuard)({
        takeRecreated: () => Effect.undefined,
        restore: () =>
          Effect.fail(
            new WorkspaceGuard.WorktreeRecreateError({
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
      }),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId,
              deletedAt: null,
              archivedAt: null,
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            },
            runs: running
              ? [
                  {
                    id: RunId.make("run:thread-management:worktree-gone"),
                    status: "running",
                    activeAttemptId: "attempt:thread-management:worktree-gone",
                  },
                ]
              : [],
            providerTurns: running
              ? [
                  {
                    runAttemptId: "attempt:thread-management:worktree-gone",
                    status: "running",
                  },
                ]
              : [],
            messages: [],
            turnItems: [],
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.type);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(layerReceiptsTest),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make("command:thread-management:worktree-gone"),
        messageId: MessageId.make("message:thread-management:worktree-gone"),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    // The mock records no message, so a dispatched send ends in the projection read.
    expect(error._tag).toBe(
      running
        ? "ThreadManagementDurableRunProjectionError"
        : "ThreadManagementWorktreeRestoreError",
    );
    expect(dispatched).toEqual(running ? ["message.dispatch"] : []);
  }).pipe(Effect.provide(layerTest));
});

it.effect(
  "a started Auto thread stays on the account it last ran on until limit recovery moves it",
  () => {
    const codexWork = ProviderInstanceId.make("codex_work");
    const codexSpare = ProviderInstanceId.make("codex_spare");
    const ranOn = { instanceId: codexSpare, model: "test", quotaAwareAuto: true };
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [codexWork]: { driver: "codex", enabled: true },
          [codexSpare]: { driver: "codex", enabled: true },
        },
      }),
      {
        started: true,
        modelSelection: { ...ranOn, instanceId: codexWork },
        latestRunModelSelection: ranOn,
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: () => Effect.die("a started thread is not routed again"),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:legacy-auto"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:legacy-auto"),
        text: "Carry on",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:legacy-auto-failover"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:legacy-auto-failover"),
        automaticContinuationOfRunId: RunId.make("run:thread-management:started"),
        modelSelection: { ...ranOn, instanceId: codexWork },
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });

      expect(
        dispatched.map(
          (command) => (command as { readonly modelSelection?: ModelSelection }).modelSelection,
        ),
      ).toEqual([
        { instanceId: codexSpare, model: "test" },
        { instanceId: codexWork, model: "test" },
      ]);
      expect(
        dispatched.map(
          (command) =>
            (command as { readonly requestedModelSelection?: ModelSelection })
              .requestedModelSelection?.quotaAwareAuto,
        ),
      ).toEqual([true, true]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a started Auto thread switches to another provider via Auto when its current provider has no plan room",
  () => {
    const claudeMain = ProviderInstanceId.make("claude_main");
    const codexMain = ProviderInstanceId.make("codex_main");
    const ranOn = { instanceId: claudeMain, model: "claude-opus-5-5", quotaAwareAuto: true };
    const reroutedSelection = { instanceId: codexMain, model: "gpt-6.2-astra" };
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claudeMain]: { driver: "claudeAgent", enabled: true },
          [codexMain]: { driver: "codex", enabled: true },
        },
      }),
      {
        started: true,
        modelSelection: ranOn,
        latestRunModelSelection: { instanceId: claudeMain, model: "claude-opus-5-5" },
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: () =>
            Effect.succeed({
              version: 1,
              selection: reroutedSelection,
              driver: ProviderDriverKind.make("codex"),
              entitlement: "codex-plan",
              decidedAt: "2026-12-08T12:00:00Z",
              workClass: "interactive",
              reason: "upcoming_reset",
              alternative: null,
              observedAt: "2026-12-08T12:00:00Z",
              resetsAt: "2026-12-09T00:00:00Z",
              inventory: "measured",
            }),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          routeStartedAuto: () => Effect.succeed({ kind: "reroute" }),
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:started-auto-reroute"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:started-auto-reroute"),
        text: "Continue on another provider",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      expect(dispatched).toMatchObject([
        {
          type: "message.dispatch",
          modelSelection: reroutedSelection,
          requestedModelSelection: { quotaAwareAuto: true },
          autoRoute: { selection: reroutedSelection },
          autoRoutePreviousRunId: RunId.make("run:thread-management:started"),
        },
      ]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("a started Auto thread re-routes at the tier its first task asked for", () => {
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const selection = { instanceId, model: "claude-opus-5-5", quotaAwareAuto: true };
  const requested: Array<AutoRoutingConstraints | undefined> = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "claudeAgent", enabled: true } },
    }),
    {
      started: true,
      modelSelection: selection,
      latestRunModelSelection: selection,
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
        select: (request) => {
          requested.push(request.routingConstraints);
          return Effect.fail(
            new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No eligible route." }),
          );
        },
      }),
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        routeStartedAuto: () =>
          Effect.succeed({ kind: "reroute", routingConstraints: { capabilityTier: "standard" } }),
      }),
    },
  )([]);
  const followUp = (key: string, routingConstraints?: AutoRoutingConstraints) =>
    ThreadManagementService.ThreadManagementService.pipe(
      Effect.flatMap((threads) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:${key}`),
          threadId: ThreadId.make("thread:thread-management:chokepoint"),
          messageId: MessageId.make(`message:${key}`),
          ...(routingConstraints && { routingConstraints }),
          text: "Continue",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      ),
      Effect.result,
    );
  return Effect.gen(function* () {
    yield* followUp("later-turn");
    yield* followUp("later-turn-with-own-tier", { capabilityTier: "deep" });
    expect(requested).toEqual([{ capabilityTier: "standard" }, { capabilityTier: "deep" }]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("never falls back to the excluded owner of a scheduled Auto thread (AB#12057)", () => {
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const selection = { instanceId, model: "claude-opus-5-5", quotaAwareAuto: true };
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const layerTest = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "claudeAgent", enabled: true } },
    }),
    {
      started: true,
      modelSelection: selection,
      latestRunModelSelection: selection,
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
        select: () =>
          Effect.fail(
            new AutoQuotaRouting.QuotaRouteUnavailable({ message: "No eligible route." }),
          ),
      }),
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        routeStartedAuto: () => Effect.succeed({ kind: "stay", selection }),
      }),
    },
  )(dispatched);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const result = yield* Effect.result(
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:scheduled-exclusion"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:scheduled-exclusion"),
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:excluded-owner"),
        routingConstraints: { excludeVendorFamily: "anthropic" },
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      }),
    );
    expect(dispatched).toEqual([]);
    expect(result).toMatchObject({ failure: { _tag: "OrchestratorAutoRouteUnavailableError" } });
  }).pipe(Effect.provide(layerTest));
});

it.effect(
  "a started Auto thread omits its previous provider's options when re-routing across providers",
  () => {
    const claudeMain = ProviderInstanceId.make("claude_main");
    const agMain = ProviderInstanceId.make("antigravity_main");
    const claudeOptions = [{ id: "effort", value: "xhigh" }] as const;
    const ranOn = {
      instanceId: claudeMain,
      model: "claude-opus-5-5",
      options: [...claudeOptions],
      quotaAwareAuto: true,
    };
    const reroutedSelection = {
      instanceId: agMain,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    };
    const seenRequiredOptions: Array<ModelSelection["options"]> = [];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claudeMain]: { driver: "claudeAgent", enabled: true },
          [agMain]: { driver: "antigravity", enabled: true },
        },
      }),
      {
        started: true,
        modelSelection: ranOn,
        latestRunModelSelection: {
          instanceId: claudeMain,
          model: "claude-opus-5-5",
          options: [...claudeOptions],
        },
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) => effect,
          select: (request) => {
            seenRequiredOptions.push(request.requiredOptions);
            return Effect.succeed({
              version: 1,
              selection: reroutedSelection,
              driver: ProviderDriverKind.make("antigravity"),
              entitlement: "ag-plan",
              decidedAt: "2026-12-09T08:40:00Z",
              workClass: "interactive",
              reason: "provider_rotation",
              alternative: null,
              observedAt: "2026-12-09T08:39:00Z",
              resetsAt: null,
              inventory: "measured",
            });
          },
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          routeStartedAuto: () => Effect.succeed({ kind: "reroute" }),
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:thread-management:started-auto-reroute-no-options"),
        threadId: ThreadId.make("thread:thread-management:chokepoint"),
        messageId: MessageId.make("message:thread-management:started-auto-reroute-no-options"),
        modelSelection: ranOn,
        text: "Continue without carrying Claude options",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      expect(seenRequiredOptions).toEqual([undefined]);
      expect(dispatched).toMatchObject([
        {
          type: "message.dispatch",
          modelSelection: reroutedSelection,
          autoRoute: { selection: reroutedSelection },
        },
      ]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "routes quota-aware Auto thread.create with initialMessage under admission and refuses before commit when unavailable",
  () => {
    const claudeMain = ProviderInstanceId.make("claude_main");
    const agMain = ProviderInstanceId.make("antigravity_main");
    const placeholder = {
      instanceId: claudeMain,
      model: "claude-opus-5-5",
      quotaAwareAuto: true,
    };
    const chosenSelection = {
      instanceId: agMain,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    };
    let available = true;
    let admissions = 0;
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: {
          [claudeMain]: { driver: "claudeAgent", enabled: true },
          [agMain]: { driver: "antigravity", enabled: true },
        },
      }),
      {
        quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
          withAdmission: (effect) =>
            Effect.sync(() => {
              admissions += 1;
            }).pipe(Effect.andThen(effect)),
          select: () =>
            available
              ? Effect.succeed({
                  version: 1,
                  selection: chosenSelection,
                  driver: ProviderDriverKind.make("antigravity"),
                  entitlement: "ag-plan",
                  decidedAt: "2026-12-09T08:40:00Z",
                  workClass: "scheduled",
                  reason: "provider_rotation",
                  alternative: null,
                  observedAt: "2026-12-09T08:39:00Z",
                  resetsAt: null,
                  inventory: "measured",
                })
              : Effect.fail(
                  new AutoQuotaRouting.QuotaRouteUnavailable({
                    message: "Auto has no eligible route now.",
                  }),
                ),
        }),
        accountRouting: Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          launchLimit: () => Effect.succeed(null),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
        }),
      },
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:thread-management:auto-create-ok"),
        threadId: ThreadId.make("thread:thread-management:auto-create-ok"),
        projectId: ProjectId.make("project:thread-management:chokepoint"),
        title: "Scheduled Auto launch",
        modelSelection: placeholder,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "server",
        initialMessage: {
          messageId: MessageId.make("message:thread-management:auto-create-ok"),
          text: "Run scheduled check",
          attachments: [],
          scheduledTaskId: ScheduledTaskId.make("task:auto-create"),
          launchAlreadyRouted: true,
        },
      });

      expect(admissions).toBe(1);
      expect(dispatched).toMatchObject([
        {
          type: "thread.create",
          modelSelection: { ...chosenSelection, quotaAwareAuto: true },
          initialMessage: {
            autoRoute: { selection: chosenSelection },
          },
        },
      ]);

      available = false;
      const refused = yield* Effect.flip(
        threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:thread-management:auto-create-unavailable"),
          threadId: ThreadId.make("thread:thread-management:auto-create-unavailable"),
          projectId: ProjectId.make("project:thread-management:chokepoint"),
          title: "Unavailable Auto launch",
          modelSelection: placeholder,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          initialMessage: {
            messageId: MessageId.make("message:thread-management:auto-create-unavailable"),
            text: "Start chat",
            attachments: [],
          },
        }),
      );

      expect(admissions).toBe(2);
      expect(refused._tag).toBe("OrchestratorAutoRouteUnavailableError");
      expect(dispatched).toHaveLength(1);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-restart");
    const threadId = ThreadId.make("thread:thread-management:wait-restart");
    const runId = RunId.make("run:thread-management:wait-restart");
    const continuationId = RunId.make("run:thread-management:wait-restart:2");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let runs: Array<{
      id: RunId;
      status: OrchestrationV2Run["status"];
      restartContinuationOfRunId?: RunId;
    }> = [{ id: runId, status: "cancelled" }];
    let pending = true;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
          awaitRestartContinuation: () => Effect.never,
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const continuation = { id: continuationId, restartContinuationOfRunId: runId };
    runs = [...runs, { ...continuation, status: "running" }];
    pending = false;
    yield* Queue.offer(
      events,
      stored(1, { type: "run.updated", payload: { ...continuation, status: "running" } }),
    );
    runs = [runs[0]!, { ...continuation, status: "completed" }];
    yield* Queue.offer(
      events,
      stored(2, { type: "run.updated", payload: { ...continuation, status: "completed" } }),
    );
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: continuationId, status: "completed" },
    });
  }),
);

it.effect("waitForThread can wait past an ended run for the thread's delegated work", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-delegated");
    const threadId = ThreadId.make("thread:thread-management:wait-delegated");
    const runId = RunId.make("run:thread-management:wait-delegated");
    const wakeRunId = RunId.make("run:thread-management:wait-delegated:wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: at(end - 1),
        completedAt: status === "running" ? null : at(end),
      }) as unknown as OrchestrationV2Run;
    // The run ended, but a task it delegated still runs and will wake the thread.
    let runs = [run(runId, 1, "completed", 1)];
    let subagents = [{ status: "running" }];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  messages: [],
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    // Without the option, the ended run is the answer, as before.
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).toMatchObject({ timedOut: false, run: { id: runId } });
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).not.toHaveProperty("resultRun");

    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // A wait that returns early fails below instead of hanging here.
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    // The task finishes; its delivery wakes the thread, whose next run answers.
    subagents = [{ status: "completed" }];
    runs = [...runs, run(wakeRunId, 2, "completed", 3)];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "completed" },
      resultRun: { id: wakeRunId, status: "completed" },
    });
  }),
);

it.effect(
  "a turn that ended without its result is waited past, and a later turn answers for it",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:owed");
      const threadId = ThreadId.make("thread:thread-management:owed");
      const runId = RunId.make("run:thread-management:owed");
      const wakeRunId = RunId.make("run:thread-management:owed:wake");
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const outputSchema = { type: "object", required: ["head"] };
      const run = (id: RunId, ordinal: number, fields: object) =>
        ({ id, ordinal, ...fields }) as unknown as OrchestrationV2Run;
      // The agent ended its turn to wait for something, without the result it was asked for.
      let runs = [run(runId, 1, { status: "completed", outputSchema, activeAttemptId: "owing" })];
      const submitted: Array<unknown> = [];
      const stored = (sequence: number, event: object) =>
        ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.output-submitted"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                submitted.push(command);
                return { sequence: 1 } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const wait = { projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 };
      // Without the option the ended turn is the answer, as before.
      expect(yield* service.waitForThread(wait)).toMatchObject({ timedOut: false });
      // A turn asked for nothing owes nothing, so the option does not hold it.
      const plainRunId = RunId.make("run:thread-management:owed:plain");
      runs = [run(plainRunId, 0, { status: "completed" }), ...runs];
      expect(
        yield* Effect.raceFirst(
          service.waitForThread({ ...wait, runId: plainRunId, untilOutput: true }),
          Effect.as(Deferred.await(subscribed), "waited for a result"),
        ),
      ).toMatchObject({ timedOut: false, run: { id: plainRunId } });
      runs = runs.slice(1);

      const fiber = yield* service
        .waitForThread({ ...wait, untilOutput: true })
        .pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
      // Something wakes the thread. The turn it starts was asked for nothing, and submits anyway.
      // A request queued behind it asks for a result of its own, and is not the one owed.
      const queuedRunId = RunId.make("run:thread-management:owed:queued");
      runs = [
        ...runs,
        run(wakeRunId, 2, { status: "running" }),
        run(queuedRunId, 3, { status: "queued", outputSchema }),
      ];
      const accepted = yield* service.submitRunOutput({
        threadId,
        commandId: CommandId.make("command:thread-management:owed"),
        json: '{"head":"abc"}',
      });
      expect(accepted.runId).toBe(runId);
      expect(submitted).toMatchObject([
        { type: "run.output.submit", runId, attemptId: "owing", value: { head: "abc" } },
      ]);
      const output = { value: { head: "abc" }, submittedAt: "2026-01-01T00:00:00.000Z" };
      runs = [run(runId, 1, { status: "completed", outputSchema, output }), runs[1]!, runs[2]!];
      yield* Queue.offer(events, stored(1, { type: "run.output-submitted", payload: {} }));
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        run: { id: runId, output },
      });

      // The result is given once: a later plain turn has nothing to submit to.
      const again = yield* service
        .submitRunOutput({
          threadId,
          commandId: CommandId.make("command:thread-management:owed:again"),
          json: '{"head":"def"}',
        })
        .pipe(Effect.flip);
      expect(again.message).toContain("not asked for a result");
    }),
);

it.effect("refuses a shared review verdict after its target HEAD moves", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-review");
    const parentId = ThreadId.make("thread:review-coordinator");
    const taskId = NodeId.make("node:shared-review");
    const runId = RunId.make("run:shared-review");
    const head = "a".repeat(40);
    const subject = { head, path: "/checkout/candidate" };
    let checkoutHead = head;
    const submitted: Array<unknown> = [];
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(
        ThreadManagementService.layerWithLegacyImporter.pipe(
          Layer.provide(
            Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
              ensureTranscript: () =>
                Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
            }),
          ),
          Layer.provide(
            Layer.mock(WorkspaceGuard.WorkspaceGuard)({
              reviewCheckoutProblem: (target) =>
                Effect.sync(() =>
                  target.head === checkoutHead ? null : "The review target HEAD moved.",
                ),
            }),
          ),
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: (id) =>
                Effect.succeed(
                  (id === parentId
                    ? { subagents: [{ id: taskId, childThreadId: threadId, review: { subject } }] }
                    : {
                        thread: {
                          lineage: { relationshipToParent: "subagent", parentThreadId: parentId },
                          forkedFrom: { type: "node", nodeId: taskId },
                        },
                        runs: [
                          {
                            id: runId,
                            ordinal: 1,
                            status: "running",
                            outputSchema: { type: "object" },
                          },
                        ],
                      }) as never,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  submitted.push(command);
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        ),
      ),
    );
    checkoutHead = "b".repeat(40);
    const result = yield* service
      .submitRunOutput({
        threadId,
        commandId: CommandId.make("command:shared-review-moved"),
        json: JSON.stringify({ verdict: "approved", head }),
      })
      .pipe(Effect.result);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { problem: "The review target HEAD moved." },
    });
    expect(submitted).toEqual([]);
  }),
);

it.effect("waitForThread settles delegated work on a thread rolled back past its only run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-rolled-back");
    const threadId = ThreadId.make("thread:thread-management:wait-rolled-back");
    const runId = RunId.make("run:thread-management:wait-rolled-back");
    const rolledBack = {
      id: runId,
      ordinal: 1,
      status: "rolled_back",
      startedAt: DateTime.makeUnsafe(0),
      completedAt: DateTime.makeUnsafe(1_000),
    } as unknown as OrchestrationV2Run;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [rolledBack],
              messages: [],
              subagents: [],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // Nothing will ever run there again, so a wait still open runs out here.
    yield* TestClock.adjust(Duration.millis(60_000));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "rolled_back" },
      resultRun: { id: runId, status: "rolled_back" },
    });
  }),
);

it.effect("waitForThread waits for output only from a run that was asked for one", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-output");
    const threadId = ThreadId.make("thread:thread-management:wait-output");
    const askedRunId = RunId.make("run:thread-management:wait-output:asked");
    const plainRunId = RunId.make("run:thread-management:wait-output:plain");
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [
                { id: askedRunId, status: "completed", outputSchema: { type: "object" } },
                { id: plainRunId, status: "completed" },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = (runId: RunId) =>
      service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60_000, untilOutput: true })
        .pipe(Effect.forkChild);
    const asked = yield* wait(askedRunId);
    const plain = yield* wait(plainRunId);
    yield* TestClock.adjust(Duration.millis(60_000));

    // A later turn may still submit the result the first run owes.
    expect(yield* Fiber.join(asked)).toMatchObject({ timedOut: true, run: { id: askedRunId } });
    // Nothing can submit one for a run that never asked, so its end is the answer.
    expect(yield* Fiber.join(plain)).toMatchObject({
      timedOut: false,
      run: { id: plainRunId, status: "completed" },
    });
  }),
);

it.effect.each([true, false])(
  "waitForThread hears a declined continuation immediately (already pending: %s)",
  (alreadyPending) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-declined");
      const threadId = ThreadId.make("thread:thread-management:wait-declined");
      const runId = RunId.make("run:thread-management:wait-declined");
      const subscribed = yield* Deferred.make<void>();
      const declined = yield* Deferred.make<void>();
      const awaiting = yield* Deferred.make<void>();
      const updates = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      let pending = alreadyPending;
      let status: OrchestrationV2Run["status"] = alreadyPending ? "cancelled" : "running";
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(pending),
            awaitRestartContinuation: () =>
              Deferred.succeed(awaiting, undefined).pipe(Effect.andThen(Deferred.await(declined))),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(updates)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, status }],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const fiber = yield* service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      if (!alreadyPending) {
        status = "cancelled";
        pending = true;
        yield* Queue.offer(updates, {
          sequence: 1,
          event: { threadId, type: "run.updated", payload: { id: runId, status } },
        } as OrchestrationV2StoredEvent);
      }
      const listening = yield* TestClock.withLive(
        Deferred.await(awaiting).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(listening._tag).toBe("Some");
      pending = false;
      yield* Deferred.succeed(declined, undefined);

      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
    }),
);

it("an unmatched background wait says Workflow IDs already keep the thread working", () => {
  const error = new ThreadManagementService.ThreadManagementBackgroundWaitError({
    threadId: ThreadId.make("thread:thread-management:background-wait"),
    reason: "unmatched",
  });
  expect(error.message).toContain("Workflow");
});
it.effect.each([
  { status: "completed" as const, followUp: "none", settles: true },
  { status: "failed" as const, followUp: "none", settles: false },
  { status: "interrupted" as const, followUp: "none", settles: false },
  { status: "completed" as const, followUp: "notification", settles: true },
  { status: "completed" as const, followUp: "replayed-notification", settles: true },
  { status: "completed" as const, followUp: "delegated", settles: true },
  { status: "completed" as const, followUp: "failed-notification", settles: false },
  { status: "completed" as const, followUp: "held-notification", settles: true },
  { status: "completed" as const, followUp: "user", settles: false },
  { status: "completed" as const, followUp: "steered-notification", settles: false },
  // Send now cancels the queued run; its message joins the run that asked to settle.
  { status: "completed" as const, followUp: "promoted-to-steer", settles: true },
  // A delegated-completion wake cancelled unstarted because the turn already took the result.
  { status: "completed" as const, followUp: "cancelled-delegated", settles: true },
  { status: "completed" as const, followUp: "stopped-delegated", settles: false },
  // A queued message someone withdrew before it started did nothing.
  { status: "completed" as const, followUp: "withdrawn", settles: true },
])("settleAfterRun handles $status with $followUp follow-up", ({ status, followUp, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-run");
    const threadId = ThreadId.make("thread:thread-management:settle-after-run");
    const runId = RunId.make("run:thread-management:settle-after-run");
    const followUpId = RunId.make(`${runId}:follow-up`);
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const replayRejected = yield* Deferred.make<void>();
    let sequence = 0;
    let sequenceReads = 0;
    let rejectedCommandId: CommandId | undefined;
    const completedAt = DateTime.makeUnsafe("2026-09-13T07:00:01.000Z");
    const followUpCompletedAt = DateTime.makeUnsafe("2026-09-13T07:00:05.000Z");
    const runs = [
      {
        id: runId,
        ordinal: 1,
        status,
        userMessageId: MessageId.make("original"),
        startedAt: null,
        completedAt,
      },
    ];
    const nextRun = {
      id: followUpId,
      ordinal: 2,
      status: "running" as OrchestrationV2Run["status"],
      userMessageId: MessageId.make("follow-up"),
      completedAt: null as DateTime.Utc | null,
      startedAt: followUp === "stopped-delegated" ? "2026-01-01T00:00:00.000Z" : null,
    };
    const dispatched: Array<{ readonly type: string; readonly settledAt?: DateTime.Utc }> = [];
    // The notification starts after the completed run was observed, before settlement commits.
    let raced = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () =>
            Effect.sync(() => {
              if (followUp === "replayed-notification" && sequenceReads++ === 2) sequence = 1;
              return sequence;
            }),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: {
                    id: threadId,
                    projectId,
                    deletedAt: null,
                    organizeAfterRun: { runId, action: "settle" },
                  },
                  runs: raced ? [...runs, nextRun] : runs,
                  turnItems: [],
                  subagents: [],
                  messages: [
                    { id: MessageId.make("original"), runId, role: "user" as const },
                    {
                      id: nextRun.userMessageId,
                      runId: followUp === "promoted-to-steer" ? runId : followUpId,
                      role: "user" as const,
                      ...(followUp.endsWith("notification") ? { notification: {} } : {}),
                      ...(followUp.endsWith("delegated") ? { delegatedCompletion: {} } : {}),
                    },
                    { id: MessageId.make("reply"), runId: followUpId, role: "assistant" as const },
                    ...(followUp === "steered-notification"
                      ? [
                          {
                            id: MessageId.make("user-steer"),
                            runId: followUpId,
                            role: "user" as const,
                          },
                        ]
                      : []),
                  ].filter(
                    (message) =>
                      (filter?.messageIds === undefined ||
                        filter.messageIds.includes(message.id)) &&
                      (filter?.messageRunIds === undefined ||
                        filter.messageRunIds.includes(message.runId)) &&
                      (filter?.messageRoles === undefined ||
                        filter.messageRoles.includes(message.role)),
                  ),
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (followUp !== "none" && !raced) {
                raced = true;
                rejectedCommandId = command.commandId;
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Thread is still running",
                });
              }
              if (followUp === "replayed-notification" && command.commandId === rejectedCommandId) {
                yield* Deferred.succeed(replayRejected, undefined);
                return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  detail: "Thread is still running",
                });
              }
              dispatched.push(
                command.type === "thread.settle" && command.settledAt !== undefined
                  ? { type: command.type, settledAt: command.settledAt }
                  : { type: command.type },
              );
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .organizeAfterRun({ projectId, threadId, runId, action: "settle" })
      .pipe(Effect.forkChild);
    if (followUp !== "none") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      nextRun.status =
        followUp === "failed-notification"
          ? "failed"
          : followUp === "held-notification"
            ? "queued"
            : followUp === "promoted-to-steer" ||
                followUp === "withdrawn" ||
                followUp.endsWith("ed-delegated")
              ? "cancelled"
              : "completed";
      nextRun.completedAt = nextRun.status === "queued" ? null : followUpCompletedAt;
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    if (followUp === "replayed-notification") {
      yield* Deferred.await(replayRejected);
      expect(dispatched).toEqual([]);
      sequence = 2;
      yield* Queue.offer(events, {
        sequence,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(fiber);
    // The settle stamps the last run's own completion, so clients still announce it.
    expect(
      dispatched.filter((command) => command.type !== "thread.organize-after-run.set"),
    ).toEqual(
      settles
        ? [
            {
              type: "thread.settle",
              settledAt: followUp === "none" ? completedAt : (nextRun.completedAt ?? undefined),
            },
          ]
        : [],
    );
  }),
);

// The agent reads a message steered in after it asked to settle and ends on a question.
it.effect.each(["steer", "promoted_queued_to_steer"] as const)(
  "settleAfterRun keeps the thread open after a %s read once the settle was requested",
  (inputIntent) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-after-steer");
      const threadId = ThreadId.make("thread:thread-management:settle-after-steer");
      const runId = RunId.make("run:thread-management:settle-after-steer");
      yield* TestClock.adjust(Duration.millis(60_000));
      const dispatched: Array<string> = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.empty,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [
                  {
                    id: runId,
                    ordinal: 1,
                    status: "completed",
                    userMessageId: "original",
                    startedAt: null,
                  },
                ],
                messages: [
                  { id: "original", runId, role: "user" },
                  { id: "steered", runId, role: "user" },
                ],
                turnItems: [
                  {
                    runId,
                    type: "user_message",
                    inputIntent,
                    status: "completed",
                    createdAt: "1970-01-01T00:01:30.000Z",
                    completedAt: "1970-01-01T00:01:30.000Z",
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      yield* service.organizeAfterRun({ projectId, threadId, runId, action: "settle" });
      // The waiter gives up and clears the stored request.
      expect(dispatched).toEqual(["thread.organize-after-run.set"]);
    }),
);

// regression: a settle request saved by an older release without its time counted from the restart.
// It must count from its run's start: later watches and steers keep the thread open, earlier ones do not.
it.effect.each([
  {
    name: "a watch started before the run",
    watchStartedAt: "2026-09-13T05:59:00.000Z",
    steerCompletedAt: null,
    settles: true,
  },
  {
    name: "a watch started during the run",
    watchStartedAt: "2026-09-13T06:30:00.000Z",
    steerCompletedAt: null,
    settles: false,
  },
  {
    name: "a steer read before the run",
    watchStartedAt: null,
    steerCompletedAt: "2026-09-13T05:59:00.000Z",
    settles: true,
  },
  {
    name: "a steer read during the run",
    watchStartedAt: null,
    steerCompletedAt: "2026-09-13T06:30:00.000Z",
    settles: false,
  },
])(
  "settles a resumed request without its time only when no later activity follows ($name)",
  ({ watchStartedAt, steerCompletedAt, settles }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:resumed-watch");
      const threadId = ThreadId.make("thread:thread-management:resumed-watch");
      const runId = RunId.make("run:thread-management:resumed-watch");
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      // The server restarts the next day, long after the run started its watch and ended.
      yield* TestClock.setTime(Date.parse("2026-09-14T00:00:00.000Z"));
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            listThreadsOrganizingAfterRun: () => Effect.succeed([]),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId,
                  deletedAt: null,
                  organizeAfterRun: { runId, action: "settle" },
                  pullRequests:
                    watchStartedAt === null ? [] : [{ watch: { startedAt: watchStartedAt } }],
                },
                runs: [
                  {
                    id: runId,
                    ordinal: 1,
                    status: "completed",
                    startedAt: DateTime.makeUnsafe("2026-09-13T06:00:00.000Z"),
                    completedAt: DateTime.makeUnsafe("2026-09-13T07:00:00.000Z"),
                  },
                ],
                subagents: [],
                turnItems:
                  steerCompletedAt === null
                    ? []
                    : [
                        {
                          runId,
                          type: "user_message",
                          inputIntent: "steer",
                          status: "completed",
                          createdAt: steerCompletedAt,
                          completedAt: steerCompletedAt,
                        },
                      ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );

      yield* service.organizeAfterRun({ projectId, threadId, runId, action: "settle" });

      expect(dispatched.map((command) => command.type).includes("thread.settle")).toBe(settles);
    }),
);

it.effect.each([
  { action: "settle" as const, status: "completed" as const, stored: true, applies: true },
  { action: "settle" as const, status: "failed" as const, stored: true, applies: false },
  { action: "settle" as const, status: "interrupted" as const, stored: true, applies: false },
  { action: "archive" as const, status: "completed" as const, stored: true, applies: true },
  { action: "archive" as const, status: "failed" as const, stored: true, applies: false },
  // An unsettle, settle or newer request while the run worked replaced the stored request.
  { action: "settle" as const, status: "completed" as const, stored: false, applies: false },
])(
  "organizeAfterRun applies $action only when the run $status (stored: $stored)",
  ({ action, status, stored, applies }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-after-run");
      const threadId = ThreadId.make("thread:thread-management:settle-after-run");
      const runId = RunId.make("run:thread-management:settle-after-run");
      const completedAt = DateTime.makeUnsafe("2026-09-13T07:00:01.000Z");
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            listThreadsOrganizingAfterRun: () => Effect.succeed([]),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId,
                  deletedAt: null,
                  organizeAfterRun: stored ? { runId, action } : null,
                },
                runs: [{ id: runId, ordinal: 1, status, startedAt: null, completedAt }],
                turnItems: [],
                subagents: [],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );

      yield* service.organizeAfterRun({ projectId, threadId, runId, action });

      // A settle is stamped at the completion, so clients still notify it like an auto-settle.
      // An archive keeps a message someone queued meanwhile, which settle refuses on its own.
      expect(
        dispatched.filter((command) => command.type !== "thread.organize-after-run.set"),
      ).toEqual(
        !applies
          ? []
          : action === "settle"
            ? [expect.objectContaining({ type: "thread.settle", settledAt: completedAt })]
            : [expect.objectContaining({ type: "thread.archive", onlyIfNoQueuedMessage: true })],
      );
    }),
);

it.effect.each([
  // The result lands a moment before the run that hands it to the agent is requested.
  {
    name: "waits for a finished task's result to start its run",
    resultFirst: 0,
    outcome: "settles after the wake, without settling first" as const,
  },
  // A delivery that never arrives stops holding the settle once its grace runs out.
  {
    name: "settles past a result whose delivery never arrived",
    resultFirst: -11 * 60_000,
    outcome: "settles now" as const,
  },
])("organizeAfterRun $name as the turn ends", ({ outcome, resultFirst }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-task-result");
    const threadId = ThreadId.make("thread:thread-management:settle-after-task-result");
    const runId = RunId.make("run:thread-management:settle-after-task-result");
    const wakeRunId = RunId.make("run:thread-management:settle-after-task-result:next");
    const wakeMessageId = MessageId.make("message:thread-management:settle-after-task-result");
    const completedAt = DateTime.makeUnsafe("2026-09-13T07:00:01.000Z");
    const wakeCompletedAt = DateTime.makeUnsafe("2026-09-13T07:00:05.000Z");
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let wakeStatus: "running" | "completed" = "running";
    let wakeRequested = false;
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const subscribed = yield* Deferred.make<void>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          listThreadsOrganizingAfterRun: () => Effect.succeed([]),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
          getThreadRecords: (_threadId, fields) =>
            Effect.sync(() => {
              const undelivered = !wakeRequested;
              const records = {
                thread: {
                  id: threadId,
                  projectId,
                  deletedAt: null,
                  organizeAfterRun: { runId, action: "settle" },
                },
                runs: [
                  { id: runId, ordinal: 1, status: "completed", startedAt: null, completedAt },
                  ...(wakeRequested
                    ? [
                        {
                          id: wakeRunId,
                          ordinal: 2,
                          status: wakeStatus,
                          userMessageId: wakeMessageId,
                          startedAt: completedAt,
                          completedAt: wakeStatus === "completed" ? wakeCompletedAt : null,
                        },
                      ]
                    : []),
                ],
                turnItems: [],
                messages: [{ id: wakeMessageId, role: "user", delegatedCompletion: {} }],
                subagents: undelivered
                  ? [
                      {
                        status: "completed",
                        completionDelivery: { state: "claimed", observedByRunId: null },
                        updatedAt: DateTime.makeUnsafe(resultFirst),
                      },
                    ]
                  : [],
              } as unknown as OrchestrationV2ThreadProjection;
              // Its wake run is requested once the settle has seen the result waiting.
              if (undelivered && (fields as ReadonlyArray<string>).includes("subagents")) {
                wakeRequested = true;
              }
              return records;
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );

    const organizing = yield* service
      .organizeAfterRun({ projectId, threadId, runId, action: "settle" })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    if (outcome === "settles after the wake, without settling first") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      wakeStatus = "completed";
      yield* Queue.offer(events, {
        sequence: 1,
        event: {
          type: "run.updated",
          threadId,
          payload: {
            id: wakeRunId,
            ordinal: 2,
            status: "completed",
            userMessageId: wakeMessageId,
            startedAt: completedAt,
            completedAt: wakeCompletedAt,
          },
        },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(organizing);

    const clears = { type: "thread.organize-after-run.set", organizeAfterRun: null };
    expect(dispatched).toMatchObject(
      outcome === "settles now"
        ? [{ type: "thread.settle", settledAt: completedAt }, clears]
        : [{ type: "thread.settle", settledAt: wakeCompletedAt }, clears],
    );
  }),
);

it.effect.each([
  {
    name: "kills the thread's own agent and ends its turn",
    others: [] as ReadonlyArray<string>,
    killed: true,
    expected: { outcome: "killed", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
  {
    name: "keeps a process another working thread shares and only ends this turn",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "still settles a finished run's background work in a shared process",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    settledRun: true,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "detaches when a sibling starts a turn just before the session is released",
    others: [] as ReadonlyArray<string>,
    killed: false,
    siblingBusy: true,
    expected: { outcome: "shared", sharedWithThreadIds: [] },
    teardown: ["release", "detach"],
  },
  {
    name: "reports a teardown that has not finished in time as still releasing",
    others: [] as ReadonlyArray<string>,
    killed: false,
    releaseHangs: true,
    expected: { outcome: "releasing", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
])("Force stop $name", ({ others, killed, expected, teardown, ...row }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop");
    const providerSessionId = ProviderSessionId.make("provider-session:force-stop");
    const providerThreadId = ProviderThreadId.make("provider-thread:force-stop");
    const runId = RunId.make("run:thread-management:force-stop");
    const dispatched: Array<OrchestrationV2Command | { readonly type: string }> = [];
    const teardowns: Array<string> = [];
    const tornDown = yield* Deferred.make<void>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Effect.succeed(true),
          otherWorkingThreads: () => Effect.succeed(others.map((id) => ThreadId.make(id))),
          releaseUnlessBusy: () =>
            Effect.sync(() => teardowns.push("release")).pipe(
              Effect.andThen(
                "releaseHangs" in row ? Effect.never : Effect.succeed(!("siblingBusy" in row)),
              ),
            ),
          detach: () =>
            Effect.sync(() => teardowns.push("detach")).pipe(
              Effect.andThen(Deferred.succeed(tornDown, undefined)),
              Effect.asVoid,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                {
                  id: runId,
                  ordinal: 1,
                  status: "settledRun" in row ? "completed" : "running",
                  activeAttemptId: "attempt",
                },
                // A queued follow-up neither supersedes the request nor becomes the target.
                { id: RunId.make("run:queued-follow-up"), ordinal: 2, status: "queued" },
              ],
              providerThreads: [{ id: providerThreadId, appThreadId: threadId, providerSessionId }],
              providerTurns: [
                {
                  id: "provider-turn:force-stop",
                  providerThreadId,
                  runAttemptId: "attempt",
                  status: "settledRun" in row ? "completed" : "running",
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.succeed(killed),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const stopping = yield* service.forceStopThread({ threadId, runId }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(stopping)).toEqual(expected);
      expect(dispatched).toMatchObject([
        {
          type: "thread.background-work.settle",
          providerThreadId,
          reason: "Force stopped by user",
        },
      ]);
      if (teardown.at(-1) === "detach") yield* Deferred.await(tornDown);
      expect(teardowns).toEqual(teardown);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("Force stop refuses once a newer run has started, before killing anything", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop-superseded");
    let killed = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                { id: RunId.make("run:stopped"), ordinal: 1, status: "running" },
                { id: RunId.make("run:newer"), ordinal: 2, status: "running" },
              ],
              providerThreads: [],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.sync(() => (killed = true)),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const error = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* Effect.flip(
        service.forceStopThread({ threadId, runId: RunId.make("run:stopped") }),
      );
    }).pipe(Effect.provide(layerTest));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }),
);

it.effect(
  "admits two transcript exports at a time and frees a slot on failure or interruption",
  () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const gates = new Map(
        ["a", "b", "c", "d", "e", "f"].map((id) => [
          id,
          Deferred.makeUnsafe<void, Orchestrator.OrchestratorV2Error>(),
        ]),
      );
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getTranscriptByteFloor: () => Effect.succeed(0),
            getThreadSnapshot: (threadId) =>
              Queue.offer(started, threadId).pipe(
                Effect.andThen(Deferred.await(gates.get(threadId)!)),
                Effect.as({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  projection: {
                    thread: { id: threadId, title: threadId },
                    updatedAt: DateTime.makeUnsafe(0),
                    visibleTurnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection,
                }),
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const exportThread = (id: string) =>
          threads.getThreadTranscript(ThreadId.make(id)).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:export")),
            }),
            Effect.forkChild({ startImmediately: true }),
          );
        const a = yield* exportThread("a");
        const b = yield* exportThread("b");
        const c = yield* exportThread("c");
        const d = yield* exportThread("d");
        const e = yield* exportThread("e");
        const f = yield* exportThread("f");
        expect(yield* Queue.takeAll(started)).toEqual(["a", "b"]);

        yield* Fiber.interrupt(c);
        yield* Deferred.fail(
          gates.get("a")!,
          new Orchestrator.OrchestratorProjectionError({ threadId: ThreadId.make("a"), cause: "" }),
        );
        expect(yield* Queue.take(started)).toBe("d");
        yield* Fiber.interrupt(b);
        expect(yield* Queue.take(started)).toBe("e");
        yield* Deferred.succeed(gates.get("d")!, undefined);
        expect(yield* Queue.take(started)).toBe("f");
        yield* Deferred.succeed(gates.get("e")!, undefined);
        yield* Deferred.succeed(gates.get("f")!, undefined);

        expect((yield* Fiber.await(a))._tag).toBe("Failure");
        expect((yield* Fiber.join(d)).threadId).toBe("d");
        expect((yield* Fiber.join(e)).threadId).toBe("e");
        expect((yield* Fiber.join(f)).threadId).toBe("f");
        expect(yield* Queue.size(started)).toBe(0);
      }).pipe(Effect.provide(layerTest));
    }),
);

describe("organizing a parent with running child chats", () => {
  const projectId = ProjectId.make("project:thread-management:organize");
  const parentId = ThreadId.make("thread:organize:parent");
  const instanceId = ProviderInstanceId.make("codex_work");
  const shell = (
    id: string,
    fields: Partial<Record<keyof OrchestrationV2ThreadShell, unknown>> = {},
  ) =>
    ({
      id: ThreadId.make(id),
      projectId,
      title: id,
      status: "idle",
      activityRunStatus: null,
      activeRunId: null,
      archivedAt: null,
      deletedAt: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      forkedFrom: null,
      lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null },
      ...fields,
    }) as unknown as OrchestrationV2ThreadShell;
  const subagentOf = { rootThreadId: parentId, parentThreadId: parentId };
  const request = (fields: Record<string, unknown>) => ({ kind: "approval", ...fields });
  const parentShell = (activeRunId: string | null) =>
    shell("thread:organize:parent", {
      activeRunId,
      pendingBackgroundTasks: [
        { taskId: "task:held", kind: "subagent", childThreadId: "thread:organize:held" },
      ],
    });
  // The index names each chat's local parent; a delegated chat's parent lives elsewhere.
  const children = [
    shell("thread:organize:launched", {
      status: "running",
      launchedFrom: { threadId: parentId },
    }),
    shell("thread:organize:asks", {
      lineage: subagentOf,
      pendingRuntimeRequest: request({}),
    }),
    // Not running: a question that does not block, an auth refresh, and a failed run's request.
    shell("thread:organize:async-question", {
      lineage: subagentOf,
      pendingRuntimeRequest: request({ blocking: false }),
    }),
    shell("thread:organize:auth", {
      lineage: subagentOf,
      pendingRuntimeRequest: request({ kind: "auth_refresh" }),
    }),
    shell("thread:organize:failed", {
      lineage: subagentOf,
      status: "failed",
      pendingRuntimeRequest: request({}),
    }),
    // Running, but not shown: the parent's run waits on it.
    shell("thread:organize:held", { status: "running", lineage: subagentOf }),
  ];
  const others = [
    shell("thread:organize:delegated", {
      status: "running",
      lineage: subagentOf,
      delegatedFrom: { environmentId: "environment:elsewhere", threadId: parentId, title: "x" },
    }),
    shell("thread:organize:unrelated", { status: "running" }),
  ];

  const organizeLayer = (input: {
    readonly parent: OrchestrationV2ThreadShell;
    readonly children: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly snapshots: Array<ReadonlyArray<ThreadId> | undefined>;
  }) => {
    const shells = [input.parent, ...input.children, ...others];
    const childIds = new Set(input.children.map((child) => child.id));
    return ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          listThreadsOrganizingAfterRun: () => Effect.succeed([]),
          listActiveShellIndex: () =>
            Effect.succeed(
              shells.map((entry) => ({
                ...entry,
                mayBeLive: true,
                localParentThreadId: childIds.has(entry.id) ? parentId : null,
              })) as never,
            ),
          getShellSnapshot: (options) =>
            Effect.sync(() => {
              input.snapshots.push(options?.threadIds);
              return {
                schemaVersion: 1,
                snapshotSequence: 1,
                threads: shells.filter((entry) => options?.threadIds?.includes(entry.id) ?? true),
                archivedThreads: [],
              } as never;
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              input.dispatched.push(command);
              return { sequence: 7, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        ServerSettings.layerTest({
          providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        }),
      ),
      Layer.provideMerge(layerReceiptsTest),
    );
  };

  it.effect.each([
    {
      action: "settle",
      byOwnAgent: false,
      result: { sequence: 7 },
      dispatchedTypes: ["thread.settle"],
      message: "Settled, but 2 child chats are",
    },
    {
      action: "archive",
      byOwnAgent: false,
      result: { sequence: 7 },
      dispatchedTypes: ["thread.archive"],
      message: "Archived, but 2 child chats are",
    },
    {
      action: "settle",
      byOwnAgent: true,
      result: { settlesWhenTurnEnds: true },
      dispatchedTypes: ["thread.organize-after-run.set"],
      message: "Will settle when this turn ends, but 2 child chats are",
    },
    {
      action: "archive",
      byOwnAgent: true,
      result: { archivesWhenTurnEnds: true },
      dispatchedTypes: ["thread.organize-after-run.set"],
      message: "Will archive when this turn ends, but 2 child chats are",
    },
  ] as const)(
    "$action by own agent $byOwnAgent goes ahead and lists the children it leaves running",
    ({ action, byOwnAgent, result: expected, dispatchedTypes, message }) => {
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const snapshots: Array<ReadonlyArray<ThreadId> | undefined> = [];
      return Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const result = yield* threads.organizeThread({
          threadId: parentId,
          commandId: CommandId.make(`command:organize:${action}`),
          action,
          byOwnAgent,
        });

        expect(dispatched.map((command) => command.type)).toEqual(dispatchedTypes);
        expect(result).toMatchObject({
          ...expected,
          runningChildren: {
            count: 2,
            children: [
              { threadId: "thread:organize:launched", title: "thread:organize:launched" },
              { threadId: "thread:organize:asks", title: "thread:organize:asks" },
            ],
          },
        });
        expect(result.runningChildren?.message.startsWith(message)).toBe(true);
        // Only the parent and the chats the index names as its children are read.
        expect(snapshots).toEqual([[parentId, ...children.map((child) => child.id)]]);
      }).pipe(
        Effect.provide(
          organizeLayer({
            parent: parentShell(byOwnAgent ? "run:organize:own" : null),
            children,
            dispatched,
            snapshots,
          }),
        ),
      );
    },
  );

  it.effect("a parent with no children on the index settles without reading any shells", () => {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const snapshots: Array<ReadonlyArray<ThreadId> | undefined> = [];
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const result = yield* threads.organizeThread({
        threadId: parentId,
        commandId: CommandId.make("command:organize:no-children"),
        action: "settle",
        byOwnAgent: false,
      });

      expect(result).toEqual({ sequence: 7 });
      expect(dispatched.map((command) => command.type)).toEqual(["thread.settle"]);
      expect(snapshots).toEqual([]);
    }).pipe(
      Effect.provide(
        organizeLayer({ parent: parentShell(null), children: [], dispatched, snapshots }),
      ),
    );
  });
});

it.effect("resolves a later Auto message to a manual pin made after the last run", () => {
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const instanceId = ProviderInstanceId.make("codex_work");
  const layer = layerDispatchChokepointTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
    }),
    {
      latestRunModelSelection: { instanceId, model: "previous-auto" },
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({}),
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
      }),
    },
  )(dispatched);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("after-pin"),
      threadId: ThreadId.make("thread:thread-management:chokepoint"),
      messageId: MessageId.make("after-pin"),
      modelSelection: { instanceId, model: "placeholder", quotaAwareAuto: true },
      text: "Continue",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    expect(dispatched.at(-1)).toMatchObject({ modelSelection: { instanceId, model: "test" } });
  }).pipe(Effect.provide(layer));
});

it.effect(
  "sendToThread still rejects a manual continuation whose notification item is missing",
  () => {
    const projectId = ProjectId.make("project:thread-management:missing-continuation-item");
    const threadId = ThreadId.make("thread:thread-management:missing-continuation-item");
    const stoppedRunId = RunId.make("run:thread-management:missing-continuation-item:1");
    const resumedRunId = RunId.make("run:thread-management:missing-continuation-item:2");
    const messageId = MessageId.make("message:thread-management:missing-continuation-item");
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId,
                deletedAt: null,
                archivedAt: null,
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              },
              runs: [
                { id: stoppedRunId, ordinal: 1, status: "failed" },
                { id: resumedRunId, ordinal: 2, status: "starting" },
              ],
              messages: [{ id: messageId, runId: resumedRunId, role: "user" }],
              turnItems: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: () =>
            Effect.succeed({
              sequence: 2,
              storedEvents: [
                {
                  sequence: 1,
                  event: {
                    type: "run.created",
                    threadId,
                    payload: { id: resumedRunId, status: "starting" },
                  },
                },
                {
                  sequence: 2,
                  event: {
                    type: "message.updated",
                    threadId,
                    runId: resumedRunId,
                    payload: { id: messageId, runId: resumedRunId },
                  },
                },
              ],
            } as never),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provideMerge(layerReceiptsTest),
    );

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.sendToThread({
          projectId,
          threadId,
          commandId: CommandId.make("command:thread-management:missing-continuation-item"),
          messageId,
          text: "Resume",
          attachments: [],
          mode: "auto",
          manualContinuationOfRunId: stoppedRunId,
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );
      expect(error._tag).toBe("ThreadManagementDurableRunProjectionError");
    }).pipe(Effect.provide(layerTest));
  },
);
