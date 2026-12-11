// @effect-diagnostics-next-line nodeBuiltinImport:off -- The expected ids are derived from dp's wire rule, not from the adapter.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  LaunchFenceHeldError,
  type LaunchFenceHold,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { DpPairIntent } from "./dpPairCli.ts";
import {
  type ExecutorOutcome,
  type ExecutorPair,
  IntentExecutor,
  layer,
} from "./IntentExecutor.ts";

const ENVIRONMENT = EnvironmentId.make("env-pair-host");
const PROJECT = ProjectId.make("project-notes");
const ROOT = "/work/notes";
const PLANNER = "thread-planner";
const DRIVER = "thread:dp-pair:dpi-driver";
const SUPERVISOR = "thread:dp-pair:dpi-supervisor";

const requestId = (intentId: string) =>
  `dpi-${NodeCrypto.createHash("sha256").update(`${ENVIRONMENT}\n${intentId}`).digest("hex").slice(0, 40)}`;
const commandIdOf = (intentId: string) => `command:dp-pair:${requestId(intentId)}`;
const messageIdOf = (intentId: string) => `message:dp-pair:${requestId(intentId)}`;
const threadIdOf = (intentId: string) => `thread:dp-pair:${requestId(intentId)}`;

const decodeIntent = Schema.decodeUnknownSync(DpPairIntent);
const intentBase = (id: string, seq: number) => ({
  v: 1,
  type: "pair-intent",
  id,
  initiative: "notes-ux",
  generation: 3,
  seq,
  at: "2026-12-03T18:00:00Z",
});
const launchIntent = (payload: Record<string, unknown> = {}, role = "driver") =>
  decodeIntent({
    ...intentBase("notes-ux.g3.1", 1),
    kind: "launch",
    role,
    payload: {
      parent_thread_id: "thread-planner",
      cwd: ROOT,
      title: "Notes UX · Driver",
      provider: "claudeAgent",
      model: "sonnet",
      permission_mode: "bypassPermissions",
      prompt: "You are the driver of notes-ux.",
      brief_path: "/work/notes/.briefs/driver-1.md",
      incarnation: 1,
      ...payload,
    },
  });
const deliverIntent = (payload: Record<string, unknown>, role = "driver") =>
  decodeIntent({ ...intentBase("notes-ux.g3.7", 7), kind: "deliver", role, payload });
const wakeIntent = decodeIntent({
  ...intentBase("notes-ux.g3.8", 8),
  kind: "wake",
  role: "supervisor",
  payload: { mode: "queue", reason: "flags", flags: ["gate-failing"], text: "Check the gate." },
});
const resetIntent = decodeIntent({
  ...intentBase("notes-ux.g3.9", 9),
  kind: "reset",
  role: "supervisor",
  payload: {
    fresh_context: true,
    reason: "context-limit",
    text: "Supervisor brief with handover.",
  },
});
const stopIntent = decodeIntent({
  ...intentBase("notes-ux.g3.10", 10),
  kind: "stop",
  role: "driver",
  payload: { interrupt: true, cancel_queued: true },
});
const settleIntent = decodeIntent({
  ...intentBase("notes-ux.g3.11", 11),
  kind: "settle",
  role: "driver",
  payload: {},
});

const pairWith = (driverThread = DRIVER): ExecutorPair => ({
  initiative: "notes-ux",
  generation: 3,
  parentThreadId: "thread-planner",
  seats: {
    driver: { threadId: driverThread, sessionIds: ["sess-driver-1"] },
    supervisor: { threadId: SUPERVISOR, sessionIds: ["sess-sup-2", "sess-sup-1"] },
  },
});

const claudeModels = [
  {
    slug: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    aliases: ["sonnet"],
    isCustom: false,
    capabilities: null,
  },
  {
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    aliases: ["opus"],
    isCustom: false,
    capabilities: null,
  },
];
const provider = (instanceId: string, driver: string, enabled: boolean) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled,
    models: driver === "claudeAgent" ? claudeModels : [],
  }) as unknown as ServerProvider;

interface FakeRun {
  readonly id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly userMessageId: string;
  readonly startedAt: string | null;
}
interface FakeRecords {
  activeProviderThreadId: string | null;
  runs: Array<FakeRun>;
  messages: Array<{ readonly id: string; readonly runId: string | null }>;
  providerThreads: Array<{
    readonly id: string;
    readonly firstRunOrdinal: number | null;
    readonly nativeThreadRef: { readonly nativeId: string | null } | null;
  }>;
}
type Delivery = ThreadManagement.ThreadManagementSendResult["delivery"];

const shell = (
  id: string,
  instanceId: string,
  state: { archived?: boolean; deleted?: boolean; parent?: string | null } = {},
) =>
  ({
    id,
    projectId: PROJECT,
    lineage: {
      parentThreadId: state.parent === undefined ? PLANNER : state.parent,
      relationshipToParent: null,
      rootThreadId: PLANNER,
    },
    modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: "claude-opus-5-5" },
    archivedAt: state.archived === true ? DateTime.makeUnsafe("2026-12-01T00:00:00.000Z") : null,
    deletedAt: state.deleted === true ? DateTime.makeUnsafe("2026-12-01T00:00:00.000Z") : null,
  }) as unknown as OrchestrationV2ThreadShell;

const makeWorld = () => ({
  shells: new Map<string, OrchestrationV2ThreadShell>([
    [PLANNER, shell(PLANNER, "claude-main", { parent: null })],
    [DRIVER, shell(DRIVER, "claude-main")],
    [SUPERVISOR, shell(SUPERVISOR, "claude-main")],
  ]),
  providers: [
    provider("claude-spare", "claudeAgent", true),
    provider("claude-main", "claudeAgent", true),
    provider("codex", "codex", true),
  ],
  providerReads: 0,
  delivery: "queued" as Delivery,
  sendFailure: undefined as
    | ThreadManagement.ThreadManagementError
    | Orchestrator.OrchestratorV2Error
    | undefined,
  launchFailure: false,
  launchSessionId: null as string | null,
  archiveRefused: false,
  archiveRefusalArchives: false,
  records: new Map<string, FakeRecords>(),
  shellReads: [] as Array<string>,
  launches: [] as Array<ThreadLaunch.ThreadLaunchInput>,
  sends: [] as Array<ThreadManagement.ThreadManagementSendInput>,
  dispatches: [] as Array<OrchestrationV2ServerCommand>,
  interrupts: [] as Array<ThreadManagement.ThreadManagementInterruptInput>,
});
type World = ReturnType<typeof makeWorld>;

const emptyRecords = (): FakeRecords => ({
  activeProviderThreadId: null,
  runs: [],
  messages: [],
  providerThreads: [],
});

const layerFor = (world: World) =>
  layer.pipe(
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.sync(() => {
            world.shellReads.push(threadId);
            return world.shells.get(threadId) ?? null;
          }),
        sendToThread: (input) =>
          Effect.suspend(() => {
            world.sends.push(input);
            return world.sendFailure === undefined
              ? Effect.succeed({
                  delivery: world.delivery,
                } as unknown as ThreadManagement.ThreadManagementSendResult)
              : Effect.fail(world.sendFailure);
          }),
        interruptThread: (input) =>
          Effect.sync(() => {
            world.interrupts.push(input);
            return { type: "no_active_run" as const };
          }),
        dispatch: (command) =>
          Effect.suspend(() => {
            world.dispatches.push(command);
            if (command.type === "thread.archive" && world.archiveRefused) {
              if (world.archiveRefusalArchives) {
                world.shells.set(
                  command.threadId,
                  shell(command.threadId, "claude-main", { archived: true }),
                );
              }
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "refused",
                }),
              );
            }
            return Effect.succeed({} as Orchestrator.OrchestratorV2DispatchResult);
          }),
        getThreadRecords: ((
          threadId: string,
          _fields: ReadonlyArray<string>,
          filter?: {
            readonly runStatuses?: ReadonlyArray<string>;
            readonly runIds?: ReadonlyArray<string>;
            readonly messageIds?: ReadonlyArray<string>;
          },
        ) =>
          Effect.sync(() => {
            const records = world.records.get(threadId) ?? emptyRecords();
            return {
              thread: { activeProviderThreadId: records.activeProviderThreadId },
              runs: records.runs.filter(
                (run) =>
                  (filter?.runStatuses === undefined || filter.runStatuses.includes(run.status)) &&
                  (filter?.runIds === undefined || filter.runIds.includes(run.id)),
              ),
              messages: records.messages.filter(
                (message) =>
                  filter?.messageIds === undefined || filter.messageIds.includes(message.id),
              ),
              providerThreads: records.providerThreads,
            };
          })) as unknown as ThreadManagement.ThreadManagementServiceShape["getThreadRecords"],
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) =>
          Effect.suspend(() => {
            world.launches.push(input);
            if (world.launchFailure) {
              return Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: "boom",
                }),
              );
            }
            const providerThreads =
              world.launchSessionId === null
                ? []
                : [{ id: "pt-launch", nativeThreadRef: { nativeId: world.launchSessionId } }];
            return Effect.succeed({
              threadId: input.threadId!,
              resumed: world.launches.length > 1,
              projection: {
                thread: {
                  activeProviderThreadId: world.launchSessionId === null ? null : "pt-launch",
                },
                providerThreads,
              } as unknown as OrchestrationV2ThreadProjection,
            });
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (projectId) =>
          Effect.succeed(
            projectId === PROJECT
              ? Option.some({
                  id: PROJECT,
                  title: "notes",
                  workspaceRoot: ROOT,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                })
              : Option.none(),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.sync(() => {
          world.providerReads += 1;
          return world.providers;
        }),
      }),
    ),
  );

const run = <A>(world: World, use: (executor: IntentExecutor["Service"]) => Effect.Effect<A>) =>
  Effect.gen(function* () {
    return yield* use(yield* IntentExecutor);
  }).pipe(Effect.provide(layerFor(world)));

const execute = (world: World, intent: DpPairIntent, pair = pairWith()) =>
  run(world, (executor) => executor.execute(ENVIRONMENT, pair, intent));
const observe = (
  world: World,
  intent: DpPairIntent,
  previous: ExecutorOutcome,
  pair = pairWith(),
) => run(world, (executor) => executor.observe(ENVIRONMENT, pair, intent, previous));

const outcome = (fields: Partial<ExecutorOutcome>): ExecutorOutcome => ({
  stage: null,
  threadId: "",
  messageId: "",
  providerSessionId: "",
  delivery: "",
  reason: "",
  ...fields,
});

describe("IntentExecutor launch fence", () => {
  const closed: LaunchFenceHold = { state: "closed" };
  const heldFence = { enforced: false, read: Effect.succeed(closed) };

  it.effect.each(["closed", "stale", "unreadable"] as const)(
    "defers an unstarted launch when the fence is %s",
    (state) =>
      Effect.gen(function* () {
        const world = makeWorld();
        expect(yield* execute(world, launchIntent())).toEqual(outcome({}));
        expect(world.launches).toEqual([]);
        expect(world.shellReads).toEqual([threadIdOf("notes-ux.g3.1")]);
      }).pipe(
        Effect.provideService(LaunchFence.LaunchFence, {
          enforced: false,
          read: Effect.succeed({ state }),
        }),
      ),
  );

  it.effect.each(["", "thread-gone"])(
    "defers before failing a launch with parent id %j while closed",
    (parentId) =>
      Effect.gen(function* () {
        const world = makeWorld();
        expect(yield* execute(world, launchIntent({ parent_thread_id: parentId }))).toEqual(
          outcome({}),
        );
        expect(world.launches).toEqual([]);
        expect(world.shellReads).toEqual([threadIdOf("notes-ux.g3.1")]);
      }).pipe(Effect.provideService(LaunchFence.LaunchFence, heldFence)),
  );

  it.effect("defers a launch when the fence closes between the two reads", () => {
    let reads = 0;
    const world = makeWorld();
    return Effect.gen(function* () {
      expect(yield* execute(world, launchIntent())).toEqual(outcome({}));
      expect(reads).toBe(2);
      expect(world.shellReads).toEqual([threadIdOf("notes-ux.g3.1"), PLANNER]);
      expect(world.launches).toEqual([]);
    }).pipe(
      Effect.provideService(LaunchFence.LaunchFence, {
        enforced: false,
        read: Effect.sync(() => {
          reads += 1;
          return world.providerReads === 0 ? null : closed;
        }),
      }),
    );
  });

  it.effect("warns once per deferred intent across repeated passes", () => {
    let hold: LaunchFenceHold | null = null;
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    const first = launchIntent();
    const second = { ...first, id: "notes-ux.g3.2", seq: 2 };
    return run(makeWorld(), (executor) =>
      Effect.gen(function* () {
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), first)).toEqual(outcome({}));
        expect(warnings).toHaveLength(1);
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), first)).toEqual(outcome({}));
        expect(warnings).toHaveLength(1);
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), second)).toEqual(outcome({}));
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), second)).toEqual(outcome({}));
        expect(warnings).toHaveLength(2);
        expect(JSON.stringify(warnings[0])).toContain(first.id);
        expect(JSON.stringify(warnings[1])).toContain(second.id);
      }),
    ).pipe(
      Effect.provideService(LaunchFence.LaunchFence, {
        enforced: false,
        read: Effect.sync(() => {
          const current = hold;
          hold = closed;
          return current;
        }),
      }),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  });

  it.effect("starts the deferred launch with its original ids after release", () => {
    let hold: LaunchFenceHold | null = closed;
    const world = makeWorld();
    const intent = launchIntent();
    const threadId = threadIdOf("notes-ux.g3.1");
    const messageId = messageIdOf("notes-ux.g3.1");
    return run(world, (executor) =>
      Effect.gen(function* () {
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), intent)).toEqual(outcome({}));
        expect(world.launches).toEqual([]);

        hold = null;
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), intent)).toEqual(
          outcome({ stage: "accepted", threadId, messageId, delivery: "started" }),
        );
        expect(
          world.launches.map((input) => [input.threadId, input.initialMessage?.messageId]),
        ).toEqual([[threadId, messageId]]);
      }),
    ).pipe(
      Effect.provideService(LaunchFence.LaunchFence, {
        enforced: false,
        read: Effect.sync(() => hold),
      }),
    );
  });

  it.effect("reports an existing seat and its first message while closed", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const threadId = threadIdOf("notes-ux.g3.1");
      const messageId = messageIdOf("notes-ux.g3.1");
      world.shells.set(threadId, shell(threadId, "claude-main"));
      world.shells.delete(PLANNER);
      world.records.set(threadId, {
        ...emptyRecords(),
        messages: [{ id: messageId, runId: "run-1" }],
        activeProviderThreadId: "pt-seat",
        providerThreads: [
          { id: "pt-seat", firstRunOrdinal: 1, nativeThreadRef: { nativeId: "sess-driver-1" } },
        ],
      });
      expect(yield* execute(world, launchIntent())).toEqual(
        outcome({
          stage: "accepted",
          threadId,
          messageId,
          delivery: "started",
          providerSessionId: "sess-driver-1",
        }),
      );
      expect(world.launches).toEqual([]);
    }).pipe(Effect.provideService(LaunchFence.LaunchFence, heldFence)),
  );

  it.effect("defers a seat thread missing the launch message while closed", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const threadId = threadIdOf("notes-ux.g3.1");
      world.shells.set(threadId, shell(threadId, "claude-main"));
      world.records.set(threadId, {
        ...emptyRecords(),
        messages: [{ id: "message-other", runId: "run-1" }],
      });
      expect(yield* execute(world, launchIntent())).toEqual(outcome({}));
      expect(world.launches).toEqual([]);
    }).pipe(Effect.provideService(LaunchFence.LaunchFence, heldFence)),
  );

  it.effect.each([
    { intent: deliverIntent({ mode: "queue", text: "Rebase" }), threadId: DRIVER, stage: "queued" },
    { intent: wakeIntent, threadId: SUPERVISOR, stage: "accepted" },
    { intent: resetIntent, threadId: SUPERVISOR, stage: "queued" },
  ] as const)("retries $intent.kind after send refusal", ({ intent, threadId, stage }) => {
    let hold: LaunchFenceHold | null = closed;
    const world = makeWorld();
    const messageId = messageIdOf(intent.id);
    world.sendFailure = new Orchestrator.OrchestratorDispatchError({
      commandId: CommandId.make(commandIdOf(intent.id)),
      commandType: "message.dispatch",
      cause: new LaunchFenceHeldError({ hold }),
    });
    const delivery = intent.kind === "deliver" ? "queued" : "started";
    world.delivery = delivery;
    return run(world, (executor) =>
      Effect.gen(function* () {
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), intent)).toEqual(outcome({}));
        expect(world.sends.map((send) => [send.threadId, send.messageId])).toEqual([
          [threadId, messageId],
        ]);
        hold = null;
        world.sendFailure = undefined;
        expect(yield* executor.execute(ENVIRONMENT, pairWith(), intent)).toEqual(
          outcome({ stage, threadId, messageId, delivery }),
        );
        expect(world.sends.map((send) => [send.threadId, send.messageId])).toEqual([
          [threadId, messageId],
          [threadId, messageId],
        ]);
      }),
    ).pipe(
      Effect.provideService(LaunchFence.LaunchFence, {
        enforced: false,
        read: Effect.sync(() => hold),
      }),
    );
  });

  it.effect("cancels the pair's queued work and interrupts the seat while closed", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.records.set(DRIVER, {
        ...emptyRecords(),
        runs: [
          {
            id: "run-dp",
            ordinal: 1,
            status: "queued",
            userMessageId: "message:dp-pair:dpi-b",
            startedAt: null,
          },
        ],
      });
      expect(yield* execute(world, stopIntent)).toEqual(
        outcome({ stage: "accepted", threadId: DRIVER }),
      );
      expect(world.dispatches).toEqual([
        {
          type: "queued-run.cancel",
          commandId: `${commandIdOf("notes-ux.g3.10")}:cancel:run-dp`,
          threadId: DRIVER,
          runId: "run-dp",
        },
      ]);
      expect(world.interrupts).toEqual([
        { projectId: PROJECT, threadId: DRIVER, commandId: commandIdOf("notes-ux.g3.10") },
      ]);
    }).pipe(Effect.provideService(LaunchFence.LaunchFence, heldFence)),
  );

  it.effect("archives the seat while closed", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      expect(yield* execute(world, settleIntent)).toEqual(
        outcome({ stage: "accepted", threadId: DRIVER }),
      );
      expect(world.dispatches).toEqual([
        { type: "thread.archive", threadId: DRIVER, commandId: commandIdOf("notes-ux.g3.11") },
      ]);
    }).pipe(Effect.provideService(LaunchFence.LaunchFence, heldFence)),
  );
});

describe("IntentExecutor launch", () => {
  it.effect("launches the driver as a child of the planner with dp's ids, title and prompt", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const result = yield* execute(world, launchIntent());
      expect(world.launches).toHaveLength(1);
      const launched = world.launches[0]!;
      expect(launched.threadId).toBe(threadIdOf("notes-ux.g3.1"));
      expect(launched.commandId).toBe(commandIdOf("notes-ux.g3.1"));
      expect(launched.parentThreadId).toBe("thread-planner");
      expect(launched.projectId).toBe(PROJECT);
      expect(launched.title).toBe("Notes UX · Driver");
      expect(launched.titleRenamed).toBe(true);
      expect(launched.modelSelection).toEqual({
        instanceId: "claude-main",
        model: "claude-sonnet-5-5",
      });
      expect(launched.runtimeMode).toBe("full-access");
      expect(launched.interactionMode).toBe("default");
      expect(launched.workspaceStrategy).toEqual({ type: "root" });
      expect(launched.initialMessage).toEqual({
        messageId: messageIdOf("notes-ux.g3.1"),
        text: "You are the driver of notes-ux.",
        attachments: [],
      });
      expect(launched.createdBy).toBe("system");
      expect(launched.creationSource).toBe("server");
      expect(result).toEqual(
        outcome({
          stage: "accepted",
          threadId: threadIdOf("notes-ux.g3.1"),
          messageId: messageIdOf("notes-ux.g3.1"),
          delivery: "started",
        }),
      );
    }),
  );

  it.effect("carries the Claude session id when the launch already has one", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.launchSessionId = "sess-driver-1";
      const result = yield* execute(world, launchIntent());
      expect(result.stage).toBe("accepted");
      expect(result.providerSessionId).toBe("sess-driver-1");
    }),
  );

  it.effect("passes the same command and thread ids when the same launch runs twice", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const first = yield* execute(world, launchIntent());
      const second = yield* execute(world, launchIntent());
      expect(world.launches.map(({ commandId, threadId }) => ({ commandId, threadId }))).toEqual([
        { commandId: commandIdOf("notes-ux.g3.1"), threadId: threadIdOf("notes-ux.g3.1") },
        { commandId: commandIdOf("notes-ux.g3.1"), threadId: threadIdOf("notes-ux.g3.1") },
      ]);
      expect(first.threadId).toBe(threadIdOf("notes-ux.g3.1"));
      expect(second.threadId).toBe(threadIdOf("notes-ux.g3.1"));
    }),
  );

  it.effect("reports the seat it already launched even after the planner was deleted", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const seat = threadIdOf("notes-ux.g3.1");
      world.shells.set(seat, shell(seat, "claude-main"));
      world.shells.set("thread-planner", shell("thread-planner", "claude-main", { deleted: true }));
      world.records.set(seat, {
        activeProviderThreadId: "pt-seat",
        runs: [],
        messages: [{ id: messageIdOf("notes-ux.g3.1"), runId: "run-1" }],
        providerThreads: [
          { id: "pt-seat", firstRunOrdinal: 1, nativeThreadRef: { nativeId: "sess-driver-1" } },
        ],
      });
      expect(yield* execute(world, launchIntent())).toEqual(
        outcome({
          stage: "accepted",
          threadId: seat,
          messageId: messageIdOf("notes-ux.g3.1"),
          delivery: "started",
          providerSessionId: "sess-driver-1",
        }),
      );
      expect(world.launches).toEqual([]);
    }),
  );

  it.effect("still launches when a seat thread exists without its first message", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const seat = threadIdOf("notes-ux.g3.1");
      world.shells.set(seat, shell(seat, "claude-main"));
      yield* execute(world, launchIntent());
      expect(world.launches).toHaveLength(1);
    }),
  );

  it.effect("uses the existing worktree at cwd when cwd is not the project root", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* execute(world, launchIntent({ cwd: "/work/notes-wt/pair" }));
      expect(world.launches[0]!.workspaceStrategy).toEqual({
        type: "existing_worktree",
        worktreePath: "/work/notes-wt/pair",
      });
    }),
  );

  it.effect("treats the project root written with a trailing slash as the root", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* execute(world, launchIntent({ cwd: `${ROOT}/` }));
      expect(world.launches[0]!.workspaceStrategy).toEqual({ type: "root" });
    }),
  );

  it.effect("fails with parent_missing and launches nothing when the parent is gone", () =>
    Effect.gen(function* () {
      const missing = makeWorld();
      expect(yield* execute(missing, launchIntent({ parent_thread_id: "thread-gone" }))).toEqual(
        outcome({ stage: "failed", reason: "parent_missing" }),
      );
      const deleted = makeWorld();
      deleted.shells.set(
        "thread-planner",
        shell("thread-planner", "claude-main", { deleted: true }),
      );
      expect((yield* execute(deleted, launchIntent())).reason).toBe("parent_missing");
      const empty = makeWorld();
      expect((yield* execute(empty, launchIntent({ parent_thread_id: "" }))).reason).toBe(
        "parent_missing",
      );
      expect([...missing.launches, ...deleted.launches, ...empty.launches]).toEqual([]);
    }),
  );

  it.effect("resolves opus and fails with model_unknown for an alias the instance lacks", () =>
    Effect.gen(function* () {
      const opus = makeWorld();
      yield* execute(opus, launchIntent({ model: "opus" }));
      expect(opus.launches[0]!.modelSelection.model).toBe("claude-opus-5-5");

      const unknown = makeWorld();
      const result = yield* execute(unknown, launchIntent({ model: "haiku" }));
      expect(result).toEqual(outcome({ stage: "failed", reason: "model_unknown" }));
      expect(unknown.launches).toEqual([]);
    }),
  );

  it.effect("maps each dp permission mode to RuCode's runtime mode", () =>
    Effect.gen(function* () {
      const cases = [
        ["acceptEdits", "auto-accept-edits"],
        ["default", "approval-required"],
        ["auto", "auto"],
      ] as const;
      for (const [permission, runtime] of cases) {
        const world = makeWorld();
        yield* execute(world, launchIntent({ permission_mode: permission }));
        expect(world.launches[0]!.runtimeMode).toBe(runtime);
      }
      const world = makeWorld();
      const result = yield* execute(world, launchIntent({ permission_mode: "plan" }));
      expect(result).toEqual(outcome({ stage: "failed", reason: "permission_mode_unknown" }));
      expect(world.launches).toEqual([]);
    }),
  );

  it.effect(
    "falls back to the first enabled Claude instance when the parent is not on Claude",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        world.shells.set("thread-planner", shell("thread-planner", "codex"));
        world.providers = [
          provider("codex", "codex", true),
          provider("claude-off", "claudeAgent", false),
          provider("claude-spare", "claudeAgent", true),
        ];
        yield* execute(world, launchIntent());
        expect(world.launches[0]!.modelSelection.instanceId).toBe("claude-spare");
      }),
  );

  it.effect("fails with claude_unavailable when no Claude instance is enabled", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.providers = [
        provider("codex", "codex", true),
        provider("claude-main", "claudeAgent", false),
      ];
      const result = yield* execute(world, launchIntent());
      expect(result).toEqual(outcome({ stage: "failed", reason: "claude_unavailable" }));
      expect(world.launches).toEqual([]);
    }),
  );

  it.effect("reports nothing yet when the launch itself fails, so it is retried", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.launchFailure = true;
      expect((yield* execute(world, launchIntent())).stage).toBeNull();
    }),
  );

  it.effect("observes the session id of a launch accepted without one", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const accepted = outcome({
        stage: "accepted",
        threadId: DRIVER,
        messageId: messageIdOf("notes-ux.g3.1"),
        delivery: "started",
      });
      expect((yield* observe(world, launchIntent(), accepted)).stage).toBeNull();
      world.records.set(DRIVER, {
        ...emptyRecords(),
        activeProviderThreadId: "pt-1",
        providerThreads: [
          { id: "pt-1", firstRunOrdinal: 1, nativeThreadRef: { nativeId: "sess-driver-1" } },
        ],
      });
      expect(yield* observe(world, launchIntent(), accepted)).toEqual({
        ...accepted,
        providerSessionId: "sess-driver-1",
      });
    }),
  );
});

describe("IntentExecutor deliver", () => {
  it.effect(
    "sends a supervisor's queued note verbatim to the driver as the supervisor's agent",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        world.delivery = "queued";
        const result = yield* execute(
          world,
          deliverIntent({
            from: "supervisor",
            mode: "queue",
            text: "[dp env] Rebase first.",
            body: "Rebase first.",
          }),
        );
        expect(world.sends).toHaveLength(1);
        const sent = world.sends[0]!;
        expect(sent.threadId).toBe(DRIVER);
        expect(sent.projectId).toBe(PROJECT);
        expect(sent.commandId).toBe(commandIdOf("notes-ux.g3.7"));
        expect(sent.messageId).toBe(messageIdOf("notes-ux.g3.7"));
        expect(sent.text).toBe("[dp env] Rebase first.");
        expect(sent.attachments).toEqual([]);
        expect(sent.mode).toBe("queue");
        expect(sent.createdBy).toBe("agent");
        expect(sent.senderThreadId).toBe(SUPERVISOR);
        expect(sent.creationSource).toBe("server");
        expect(sent.freshContext).toBeUndefined();
        expect(result).toEqual(
          outcome({
            stage: "queued",
            threadId: DRIVER,
            messageId: messageIdOf("notes-ux.g3.7"),
            delivery: "queued",
          }),
        );
      }),
  );

  it.effect("sends a steer in RuCode's auto mode and reports steering when it steered", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.delivery = "steered";
      const result = yield* execute(
        world,
        deliverIntent({ from: "supervisor", mode: "steer", text: "Stop and rebase." }),
      );
      expect(world.sends[0]!.mode).toBe("auto");
      expect(result.stage).toBe("steering");
      expect(result.delivery).toBe("steered");
    }),
  );

  it.effect("reports accepted when RuCode started or restarted a turn for the note", () =>
    Effect.gen(function* () {
      for (const delivery of ["started", "restarted"] as const) {
        const world = makeWorld();
        world.delivery = delivery;
        const result = yield* execute(
          world,
          deliverIntent({ from: "supervisor", mode: "steer", text: "Stop and rebase." }),
        );
        expect(result.stage).toBe("accepted");
        expect(result.delivery).toBe(delivery);
      }
    }),
  );

  it.effect("sends dp's auto mode as RuCode's auto mode", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* execute(
        world,
        deliverIntent({ from: "person", mode: "auto", text: "Hi" }, "supervisor"),
      );
      expect(world.sends[0]!.mode).toBe("auto");
      expect(world.sends[0]!.threadId).toBe(SUPERVISOR);
    }),
  );

  it.effect(
    "authors a driver's note as the driver, a person's as the user and dp's as the system",
    () =>
      Effect.gen(function* () {
        const driver = makeWorld();
        yield* execute(
          driver,
          deliverIntent({ from: "driver", mode: "queue", text: "Consult" }, "supervisor"),
        );
        expect(driver.sends[0]!.createdBy).toBe("agent");
        expect(driver.sends[0]!.senderThreadId).toBe(DRIVER);

        const person = makeWorld();
        yield* execute(
          person,
          deliverIntent({ from: "person", mode: "queue", text: "Hello" }, "supervisor"),
        );
        expect(person.sends[0]!.createdBy).toBe("user");
        expect(person.sends[0]!.senderThreadId).toBeUndefined();

        const dp = makeWorld();
        yield* execute(dp, deliverIntent({ from: "dp", mode: "queue", text: "Reconcile" }));
        expect(dp.sends[0]!.createdBy).toBe("system");
        expect(dp.sends[0]!.senderThreadId).toBeUndefined();
        expect([driver, person, dp].map((world) => world.sends[0]!.creationSource)).toEqual([
          "server",
          "server",
          "server",
        ]);
      }),
  );

  it.effect("sends nothing and reports nothing yet when the target seat has no thread", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const result = yield* execute(
        world,
        deliverIntent({ from: "supervisor", mode: "queue", text: "Rebase" }),
        pairWith(""),
      );
      expect(result).toEqual(outcome({}));
      expect(world.sends).toEqual([]);
    }),
  );

  it.effect("fails with thread_archived when the target thread is archived", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.sendFailure = new ThreadManagement.ThreadManagementThreadArchivedError({
        threadId: world.shells.get(DRIVER)!.id,
      });
      const result = yield* execute(
        world,
        deliverIntent({ from: "supervisor", mode: "queue", text: "Rebase" }),
      );
      expect(result.stage).toBe("failed");
      expect(result.reason).toBe("thread_archived");
    }),
  );

  it.effect("reports nothing yet when the send fails for another reason", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.sendFailure = new ThreadManagement.ThreadManagementThreadNotFoundError({
        projectId: PROJECT,
        threadId: world.shells.get(DRIVER)!.id,
      });
      const result = yield* execute(
        world,
        deliverIntent({ from: "supervisor", mode: "queue", text: "Rebase" }),
      );
      expect(result).toEqual(outcome({}));
    }),
  );

  it.effect("sends a wake to the supervisor queued, as the system", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.delivery = "started";
      const result = yield* execute(world, wakeIntent);
      const sent = world.sends[0]!;
      expect(sent.threadId).toBe(SUPERVISOR);
      expect(sent.text).toBe("Check the gate.");
      expect(sent.mode).toBe("queue");
      expect(sent.createdBy).toBe("system");
      expect(sent.messageId).toBe(messageIdOf("notes-ux.g3.8"));
      expect(result.stage).toBe("accepted");
    }),
  );
});

const queuedNote = outcome({
  stage: "queued",
  threadId: DRIVER,
  messageId: messageIdOf("notes-ux.g3.7"),
  delivery: "queued",
});
const withRun = (world: World, threadId: string, messageId: string, run: FakeRun) =>
  world.records.set(threadId, {
    ...emptyRecords(),
    runs: [run],
    messages: [{ id: messageId, runId: run.id }],
  });

describe("IntentExecutor observe", () => {
  const note = deliverIntent({ from: "supervisor", mode: "queue", text: "Rebase" });
  const noteRun = (status: string, startedAt: string | null): FakeRun => ({
    id: "run-note",
    ordinal: 4,
    status,
    userMessageId: messageIdOf("notes-ux.g3.7"),
    startedAt,
  });

  it.effect("accepts a queued note once its run starts", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      withRun(world, DRIVER, messageIdOf("notes-ux.g3.7"), noteRun("queued", null));
      expect((yield* observe(world, note, queuedNote)).stage).toBeNull();
      withRun(
        world,
        DRIVER,
        messageIdOf("notes-ux.g3.7"),
        noteRun("running", "2026-12-03T18:01:00Z"),
      );
      expect(yield* observe(world, note, queuedNote)).toEqual({ ...queuedNote, stage: "accepted" });
    }),
  );

  it.effect("fails a queued note with cancelled when its run is cancelled before starting", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      withRun(world, DRIVER, messageIdOf("notes-ux.g3.7"), noteRun("cancelled", null));
      expect(yield* observe(world, note, queuedNote)).toEqual({
        ...queuedNote,
        stage: "failed",
        reason: "cancelled",
      });
    }),
  );

  it.effect("accepts a steering note only once the run it joined has ended", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const steering = { ...queuedNote, stage: "steering" as const, delivery: "steered" as const };
      const joined = (status: string): FakeRun => ({
        id: "run-person",
        ordinal: 3,
        status,
        userMessageId: "message-person",
        startedAt: "2026-12-03T17:00:00Z",
      });
      withRun(world, DRIVER, messageIdOf("notes-ux.g3.7"), joined("running"));
      expect((yield* observe(world, note, steering)).stage).toBeNull();
      withRun(world, DRIVER, messageIdOf("notes-ux.g3.7"), joined("completed"));
      expect((yield* observe(world, note, steering)).stage).toBe("accepted");
    }),
  );
});

describe("IntentExecutor reset", () => {
  it.effect("sends dp's text with fresh context as the system and does not accept on send", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.delivery = "started";
      const result = yield* execute(world, resetIntent);
      const sent = world.sends[0]!;
      expect(sent.threadId).toBe(SUPERVISOR);
      expect(sent.text).toBe("Supervisor brief with handover.");
      expect(sent.freshContext).toBe(true);
      expect(sent.createdBy).toBe("system");
      expect(sent.messageId).toBe(messageIdOf("notes-ux.g3.9"));
      expect(result.stage).not.toBe("accepted");
      expect(result.stage).not.toBeNull();
    }),
  );

  it.effect("accepts only once the active session differs from every session dp recorded", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const sent = outcome({
        stage: "queued",
        threadId: SUPERVISOR,
        messageId: messageIdOf("notes-ux.g3.9"),
        delivery: "queued",
      });
      const recordsWith = (session: string | null, status = "running") =>
        world.records.set(SUPERVISOR, {
          activeProviderThreadId: "pt-sup",
          runs: [
            {
              id: "run-reset",
              ordinal: 6,
              status,
              userMessageId: messageIdOf("notes-ux.g3.9"),
              startedAt: status === "queued" ? null : "2026-12-03T18:02:00Z",
            },
          ],
          messages: [{ id: messageIdOf("notes-ux.g3.9"), runId: "run-reset" }],
          providerThreads: [
            { id: "pt-sup", firstRunOrdinal: 6, nativeThreadRef: { nativeId: session } },
          ],
        });

      recordsWith("sess-sup-2");
      expect((yield* observe(world, resetIntent, sent)).stage).toBeNull();
      recordsWith("sess-sup-1");
      expect((yield* observe(world, resetIntent, sent)).stage).toBeNull();
      recordsWith(null);
      expect((yield* observe(world, resetIntent, sent)).stage).toBeNull();
      recordsWith("sess-sup-3", "queued");
      expect((yield* observe(world, resetIntent, sent)).stage).toBeNull();
      recordsWith("sess-sup-3");
      expect(yield* observe(world, resetIntent, sent)).toEqual({
        ...sent,
        stage: "accepted",
        providerSessionId: "sess-sup-3",
      });
    }),
  );

  it.effect("does not accept the pre-reset session when dp never recorded it", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const sent = outcome({
        stage: "queued",
        threadId: SUPERVISOR,
        messageId: messageIdOf("notes-ux.g3.9"),
        delivery: "queued",
      });
      const unrecorded: ExecutorPair = {
        ...pairWith(),
        seats: { ...pairWith().seats, supervisor: { threadId: SUPERVISOR, sessionIds: [] } },
      };
      world.records.set(SUPERVISOR, {
        activeProviderThreadId: "pt-old",
        runs: [
          {
            id: "run-reset",
            ordinal: 6,
            status: "running",
            userMessageId: messageIdOf("notes-ux.g3.9"),
            startedAt: "2026-12-03T18:02:00Z",
          },
        ],
        messages: [{ id: messageIdOf("notes-ux.g3.9"), runId: "run-reset" }],
        providerThreads: [
          { id: "pt-old", firstRunOrdinal: 1, nativeThreadRef: { nativeId: "sess-sup-old" } },
        ],
      });
      expect((yield* observe(world, resetIntent, sent, unrecorded)).stage).toBeNull();
    }),
  );
});

describe("IntentExecutor stop", () => {
  it.effect("interrupts the seat and cancels only the bridge's queued runs", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.records.set(DRIVER, {
        ...emptyRecords(),
        runs: [
          {
            id: "run-active",
            ordinal: 1,
            status: "running",
            userMessageId: "message:dp-pair:dpi-a",
            startedAt: "2026-12-03T17:00:00Z",
          },
          {
            id: "run-dp",
            ordinal: 2,
            status: "queued",
            userMessageId: "message:dp-pair:dpi-b",
            startedAt: null,
          },
          {
            id: "run-person",
            ordinal: 3,
            status: "queued",
            userMessageId: "message-person-1",
            startedAt: null,
          },
        ],
      });
      const result = yield* execute(world, stopIntent);
      expect(world.dispatches).toEqual([
        {
          type: "queued-run.cancel",
          commandId: CommandId.make(`${commandIdOf("notes-ux.g3.10")}:cancel:run-dp`),
          threadId: DRIVER,
          runId: "run-dp",
        },
      ]);
      expect(world.interrupts).toEqual([
        { projectId: PROJECT, threadId: DRIVER, commandId: commandIdOf("notes-ux.g3.10") },
      ]);
      expect(result.stage).toBe("accepted");
    }),
  );

  it.effect("accepts a stop for a seat that has no thread without touching anything", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      expect((yield* execute(world, stopIntent, pairWith(""))).stage).toBe("accepted");
      expect((yield* execute(world, stopIntent, pairWith("thread-gone"))).stage).toBe("accepted");
      expect(world.dispatches).toEqual([]);
      expect(world.interrupts).toEqual([]);
    }),
  );
});

describe("IntentExecutor settle", () => {
  it.effect("archives the seat thread with dp's command id", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const result = yield* execute(world, settleIntent);
      expect(world.dispatches).toEqual([
        {
          type: "thread.archive",
          commandId: commandIdOf("notes-ux.g3.11"),
          threadId: DRIVER,
        },
      ]);
      expect(result.stage).toBe("accepted");
    }),
  );

  it.effect("accepts a settle for a thread that is already archived", () =>
    Effect.gen(function* () {
      const archived = makeWorld();
      archived.shells.set(DRIVER, shell(DRIVER, "claude-main", { archived: true }));
      expect((yield* execute(archived, settleIntent)).stage).toBe("accepted");

      const raced = makeWorld();
      raced.archiveRefused = true;
      raced.archiveRefusalArchives = true;
      expect((yield* execute(raced, settleIntent)).stage).toBe("accepted");
    }),
  );

  it.effect("reports nothing yet when the archive is refused and the thread stays unarchived", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.archiveRefused = true;
      expect(yield* execute(world, settleIntent)).toEqual(outcome({}));
    }),
  );
});

describe("IntentExecutor fencing", () => {
  it.effect("acts on no intent from another generation or initiative of the pair", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const newer: ExecutorPair = { ...pairWith(), generation: 4 };
      expect(yield* execute(world, launchIntent(), newer)).toEqual(outcome({}));
      const other: ExecutorPair = { ...pairWith(), initiative: "other-ux" };
      expect(yield* execute(world, settleIntent, other)).toEqual(outcome({}));
      expect(
        yield* execute(
          world,
          deliverIntent({ from: "supervisor", mode: "queue", text: "Rebase" }),
          newer,
        ),
      ).toEqual(outcome({}));
      expect(world.launches).toEqual([]);
      expect(world.dispatches).toEqual([]);
      expect(world.sends).toEqual([]);
    }),
  );

  it.effect("refuses to send to, stop or archive a thread that is not a seat of this pair", () =>
    Effect.gen(function* () {
      const foreignSeat = "thread:dp-pair:dpi-elsewhere";
      for (const target of [PLANNER, foreignSeat]) {
        const world = makeWorld();
        world.shells.set(foreignSeat, shell(foreignSeat, "claude-main", { parent: "thread-x" }));
        const pair = pairWith(target);
        const results = [
          yield* execute(
            world,
            deliverIntent({ from: "supervisor", mode: "queue", text: "Rebase" }),
            pair,
          ),
          yield* execute(world, stopIntent, pair),
          yield* execute(world, settleIntent, pair),
        ];
        expect(results.map(({ stage, reason }) => ({ stage, reason }))).toEqual([
          { stage: "failed", reason: "thread_not_in_pair" },
          { stage: "failed", reason: "thread_not_in_pair" },
          { stage: "failed", reason: "thread_not_in_pair" },
        ]);
        expect(world.sends).toEqual([]);
        expect(world.interrupts).toEqual([]);
        expect(world.dispatches).toEqual([]);
      }
    }),
  );

  it.effect("fails a delivery to a seat thread that was deleted instead of retrying forever", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.shells.set(DRIVER, shell(DRIVER, "claude-main", { deleted: true }));
      const result = yield* execute(
        world,
        deliverIntent({ from: "supervisor", mode: "queue", text: "Rebase" }),
      );
      expect(result).toEqual(
        outcome({ stage: "failed", reason: "thread_missing", threadId: DRIVER }),
      );
      expect(world.sends).toEqual([]);
    }),
  );
});

it.effect("fails an intent kind it does not know with unsupported_kind", () =>
  Effect.gen(function* () {
    const world = makeWorld();
    const unknown = { ...settleIntent, kind: "teleport" } as unknown as DpPairIntent;
    expect(yield* execute(world, unknown)).toEqual(
      outcome({ stage: "failed", reason: "unsupported_kind" }),
    );
  }),
);
