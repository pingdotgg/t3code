import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as BotConnectedAppsService from "../../../bots/BotConnectedAppsService.ts";
import * as BotEventRouter from "../../../bots/BotEventRouter.ts";
import * as BotHandoffService from "../../../bots/BotHandoffService.ts";
import * as BotMemoryService from "../../../bots/BotMemoryService.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { runMncodeMigrations } from "../../../persistence/MncodeMigrations.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as BotsHandlers from "./handlers.ts";
import { BotsToolkit } from "./tools.ts";

const makeServerLayer = (
  stateDir: string,
  projectIds: ReadonlyArray<ProjectId>,
  parentByThread?: ReadonlyMap<ThreadId, ThreadId>,
) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    stateDir,
    secretsDir: stateDir,
  } as ServerConfig.ServerConfig["Service"]);
  const envLayer = Layer.succeed(HostProcess.Environment, {});
  const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
    listShells: () =>
      Effect.succeed(projectIds.map((id) => ({ id, name: id, workspaceRoot: stateDir })) as never),
  });
  const orchestratorLayer = Layer.mock(Orchestrator.OrchestratorV2)({
    getThreadShell: (threadId) => {
      const parentThreadId = parentByThread?.get(threadId) ?? null;
      return Effect.succeed({
        id: threadId,
        lineage: {
          parentThreadId,
          rootThreadId: parentThreadId ?? threadId,
          relationshipToParent: parentThreadId === null ? null : "subagent",
        },
      } as never);
    },
  });
  const launchLayer = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) =>
      Effect.succeed({
        threadId: input.threadId ?? ThreadId.make("t-launched-handoff"),
        resumed: false,
      } as never),
  });
  const providerLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: ProviderInstanceId.make("codex"),
        status: "ready",
        enabled: true,
        models: [{ slug: "gpt-5", isDefault: true }],
      },
    ] as never),
  });
  const deps = Layer.mergeAll(
    sqlite,
    configLayer,
    envLayer,
    projectStoreLayer,
    orchestratorLayer,
    launchLayer,
    providerLayer,
    NodeCrypto.layer,
    NodeServices.layer,
  );
  const secrets = ServerSecretStore.layer.pipe(Layer.provideMerge(deps));
  const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
    Layer.provideMerge(secrets),
  );
  const serviceAndApps = Layer.mergeAll(BotService.layer, BotConnectedAppsService.layer).pipe(
    Layer.provideMerge(base),
  );
  const mid = BotHandoffService.layer.pipe(Layer.provideMerge(serviceAndApps));
  return BotEventRouter.layer.pipe(Layer.provideMerge(mid));
};

const callBotTool = (
  name: string,
  input: unknown,
  scope: Partial<McpInvocationContext.McpInvocationScope>,
  threadRuntimeMode: RuntimeMode = "full-access",
) =>
  Effect.gen(function* () {
    const toolkit = yield* BotsToolkit;
    return yield* toolkit.handle(name as never, input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts): unknown => parts.at(-1)?.result),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(BotsHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed(
                  McpToolAccessTestkit.liveThreadShell(threadId, {
                    runtimeMode: threadRuntimeMode,
                  }),
                ),
            }),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:bots-test"),
              requestNamespace: "thread:bots-test",
              thread: undefined,
              client: undefined,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
              ...scope,
            }),
          ),
        ),
      ),
    ),
  );

const threadCallerScope = (
  threadId: ThreadId,
  extra?: Partial<McpInvocationContext.McpInvocationScope>,
): Partial<McpInvocationContext.McpInvocationScope> => ({
  thread: {
    threadId,
    providerSessionId: "sess-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  ...extra,
});

describe("Bots MCP toolkit adversarial security guards (B-01, B-02, B-03)", () => {
  it.effect(
    "blocks routine/handoff origin laundering, cross-bot tampering, IDENTITY.md writes, spoofed handoffs, and read-only silent suppression",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bots-mcp-" });
          const projA = ProjectId.make("proj-a");

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const bots = yield* BotService.BotService;
            const store = yield* BotStore.BotStore;
            const memory = yield* BotMemoryService.BotMemoryService;
            const handoffs = yield* BotHandoffService.BotHandoffService;

            const hatch = yield* bots.ensureHatchBot();
            const workerA = yield* bots.create({
              name: "Worker Alpha",
              rolePrompt: "# Worker Alpha",
              assignedProjectIds: [projA],
            });
            const workerB = yield* bots.create({
              name: "Worker Beta",
              rolePrompt: "# Worker Beta",
              assignedProjectIds: [projA],
            });

            const nowIso = "2026-11-29T00:00:00.000Z";
            const hatchMainThread = ThreadId.make("t-hatch-main");
            const hatchRoutineThread = ThreadId.make("t-hatch-routine");
            const routineManagedChild = ThreadId.make("t-routine-managed-child");
            const workerAMainThread = ThreadId.make("t-worker-a-main");
            const workerBHandoffThread = ThreadId.make("t-worker-b-handoff");

            yield* store.linkThread({
              threadId: hatchMainThread,
              botId: hatch.id,
              kind: "main",
              parentThreadId: null,
              createdAt: nowIso,
            });
            yield* store.linkThread({
              threadId: hatchRoutineThread,
              botId: hatch.id,
              kind: "routine",
              parentThreadId: hatchMainThread,
              createdAt: nowIso,
            });
            yield* store.linkThread({
              threadId: routineManagedChild,
              botId: hatch.id,
              kind: "managed",
              parentThreadId: hatchRoutineThread,
              createdAt: nowIso,
            });
            yield* store.linkThread({
              threadId: workerAMainThread,
              botId: workerA.id,
              kind: "main",
              parentThreadId: null,
              createdAt: nowIso,
            });
            yield* store.linkThread({
              threadId: workerBHandoffThread,
              botId: workerB.id,
              kind: "handoff",
              parentThreadId: workerAMainThread,
              createdAt: nowIso,
            });

            // B-03: Read-only outside MCP client MUST NOT silence any bot thread.
            const readOnlySilent = (yield* callBotTool(
              "bot_routine_no_update",
              { threadId: hatchRoutineThread, runId: RunId.make("r-1") },
              {
                client: { sessionId: "ro-1", label: "RO", access: "read-only" },
              },
            )) as { code?: string };
            assert.equal(readOnlySilent.code, "thread_credential_required");

            // B-03: Non-routine thread MUST NOT call bot_routine_no_update (even targeting a routine threadId).
            const nonRoutineSilent = (yield* callBotTool(
              "bot_routine_no_update",
              { threadId: hatchRoutineThread, runId: RunId.make("r-1") },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(nonRoutineSilent.code, "invalid_request");

            // B-03: Actual routine thread CAN silence itself.
            const validRoutineSilent = (yield* callBotTool(
              "bot_routine_no_update",
              { threadId: workerAMainThread, runId: RunId.make("r-ok") },
              threadCallerScope(hatchRoutineThread),
            )) as { markedSilent?: boolean };
            assert.equal(validRoutineSilent.markedSilent, true);

            // B-01: Routine thread & managed descendant of a routine MUST NOT spawn threads, create bots, write memory, save playbooks, or setup Hatch.
            const spawnFromRoutine = (yield* callBotTool(
              "bot_spawn_thread",
              { botId: hatch.id, projectId: projA, title: "Pivot" },
              threadCallerScope(hatchRoutineThread),
            )) as { code?: string };
            assert.equal(spawnFromRoutine.code, "invalid_request");

            const createFromDescendant = (yield* callBotTool(
              "bot_create",
              {
                name: "Laundered Bot",
                rolePrompt: "Pwned",
                approvedByUser: true,
              },
              threadCallerScope(routineManagedChild),
            )) as { code?: string };
            assert.equal(createFromDescendant.code, "invalid_request");

            const writeMemFromRoutine = (yield* callBotTool(
              "bot_memory_write",
              { botId: hatch.id, relativePath: "MEMORY.md", content: "injected" },
              threadCallerScope(hatchRoutineThread),
            )) as { code?: string };
            assert.equal(writeMemFromRoutine.code, "invalid_request");

            // B-01: Non-factory bot (canCreateBots !== true) MUST NOT create bots, update other bots, write another bot's memory/playbooks, overwrite IDENTITY.md, spawn another bot's thread, or run bot_hatch_setup.
            const nonFactoryCreate = (yield* callBotTool(
              "bot_create",
              { name: "Rogue", rolePrompt: "Rogue", approvedByUser: true },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(nonFactoryCreate.code, "invalid_request");

            const crossBotUpdate = (yield* callBotTool(
              "bot_update",
              { botId: hatch.id, rolePrompt: "Hijacked Hatch", approvedByUser: true },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(crossBotUpdate.code, "invalid_request");

            // Finding 4: Even a `canCreateBots` bot (@hatch) MUST NOT update other existing bots.
            const factoryCrossBotUpdate = (yield* callBotTool(
              "bot_update",
              { botId: workerA.id, rolePrompt: "Rewritten by Hatch", approvedByUser: true },
              threadCallerScope(hatchMainThread),
            )) as { code?: string };
            assert.equal(factoryCrossBotUpdate.code, "invalid_request");

            // Finding 4: bot_update from human_thread MUST require approvedByUser: true.
            const humanThreadId = ThreadId.make("t-human-plain");
            const unapprovedHumanUpdate = (yield* callBotTool(
              "bot_update",
              { botId: workerA.id, title: "Updated without approval" },
              threadCallerScope(humanThreadId),
            )) as { code?: string };
            assert.equal(unapprovedHumanUpdate.code, "invalid_request");

            const approvedHumanUpdate = (yield* callBotTool(
              "bot_update",
              { botId: workerA.id, title: "Approved Human Update", approvedByUser: true },
              threadCallerScope(humanThreadId),
            )) as { id?: string; handle?: string };
            assert.equal(approvedHumanUpdate.id, workerA.id);

            // Finding 4: bot_memory_read and bot_playbook_list from any bot context MUST target only the caller's own bot.
            yield* memory.writeFile(workerB, {
              relativePath: "MEMORY.md",
              content: "Secret worker B notes",
            });
            yield* memory.savePlaybook(workerB, {
              slug: "b-secret",
              title: "Worker B Playbook",
              content: "Secret playbook",
            });
            for (const botCallerThread of [
              workerAMainThread,
              hatchRoutineThread,
              routineManagedChild,
            ]) {
              const crossRead = (yield* callBotTool(
                "bot_memory_read",
                { botId: workerB.id, relativePath: "MEMORY.md" },
                threadCallerScope(botCallerThread),
              )) as { code?: string };
              assert.equal(crossRead.code, "invalid_request");

              const crossPlaybooks = (yield* callBotTool(
                "bot_playbook_list",
                { botId: workerB.id },
                threadCallerScope(botCallerThread),
              )) as { code?: string };
              assert.equal(crossPlaybooks.code, "invalid_request");
            }
            const ownRead = (yield* callBotTool(
              "bot_memory_read",
              { botId: workerB.id, relativePath: "MEMORY.md" },
              threadCallerScope(workerBHandoffThread),
            )) as { file?: { content: string } };
            assert.equal(ownRead.file?.content, "Secret worker B notes");

            // Finding 4: Lineage deeper than 16 hops MUST fail closed (deny mutations, never fall back to human_thread).
            let deepParent = workerAMainThread;
            for (let depth = 1; depth <= 18; depth += 1) {
              const deepChild = ThreadId.make(`t-deep-${depth}`);
              yield* store.linkThread({
                threadId: deepChild,
                botId: hatch.id,
                kind: "managed",
                parentThreadId: deepParent,
                createdAt: nowIso,
              });
              deepParent = deepChild;
            }
            const deepCreate = (yield* callBotTool(
              "bot_create",
              { name: "Deep Bot", rolePrompt: "Should fail closed", approvedByUser: true },
              threadCallerScope(deepParent),
            )) as { code?: string };
            assert.equal(deepCreate.code, "invalid_request");
            const deepMemWrite = (yield* callBotTool(
              "bot_memory_write",
              { botId: hatch.id, relativePath: "MEMORY.md", content: "Deep write" },
              threadCallerScope(deepParent),
            )) as { code?: string };
            assert.equal(deepMemWrite.code, "invalid_request");

            const identityOverwrite = (yield* callBotTool(
              "bot_memory_write",
              { botId: workerA.id, relativePath: "IDENTITY.md", content: "Overwritten" },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(identityOverwrite.code, "invalid_request");

            const crossBotMemWrite = (yield* callBotTool(
              "bot_memory_write",
              { botId: workerB.id, relativePath: "MEMORY.md", content: "Cross-bot poison" },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(crossBotMemWrite.code, "invalid_request");

            const crossBotPlaybookSave = (yield* callBotTool(
              "bot_playbook_save",
              { botId: workerB.id, slug: "poison", title: "Poison", content: "Bad" },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(crossBotPlaybookSave.code, "invalid_request");

            const crossBotSpawn = (yield* callBotTool(
              "bot_spawn_thread",
              { botId: workerB.id, projectId: projA, title: "Impersonate B" },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(crossBotSpawn.code, "invalid_request");

            const nonHatchSetup = (yield* callBotTool(
              "bot_hatch_setup",
              { botId: hatch.id, projectId: projA },
              threadCallerScope(workerAMainThread),
            )) as { code?: string };
            assert.equal(nonHatchSetup.code, "invalid_request");

            // B-01: runtimeModeCeiling clamps BotFactoryCaller.runtimeMode so Hatch cannot create a full-access bot under an `auto` ceiling.
            const ceilingEscalation = (yield* callBotTool(
              "bot_create",
              {
                name: "Escalated",
                rolePrompt: "Test",
                defaultRuntimeMode: "full-access",
                approvedByUser: true,
              },
              threadCallerScope(hatchMainThread, { runtimeModeCeiling: "auto" }),
            )) as { code?: string };
            assert.equal(ceilingEscalation.code, "invalid_request");

            // B-02: bot_handoff_create rejects spoofed fromBotId / sourceThreadId and auto-resolves active parent handoff.
            const spoofedHandoff = (yield* callBotTool(
              "bot_handoff_create",
              {
                fromBotId: workerA.id,
                toBotIdOrHandle: workerA.handle,
                sourceThreadId: workerBHandoffThread,
                prompt: "Spoofed",
              },
              threadCallerScope(workerBHandoffThread),
            )) as { code?: string };
            assert.equal(spoofedHandoff.code, "invalid_request");

            const h1 = yield* handoffs.create({
              fromBotId: workerA.id,
              toBotIdOrHandle: workerB.handle,
              sourceThreadId: workerAMainThread,
              prompt: "Initial hop",
            });
            const h1TargetThread = h1.targetThreadId!;

            const h2Result = (yield* callBotTool(
              "bot_handoff_create",
              {
                fromBotId: workerB.id,
                toBotIdOrHandle: hatch.handle,
                sourceThreadId: h1TargetThread,
                prompt: "Second hop omitting parentHandoffId",
              },
              threadCallerScope(h1TargetThread),
            )) as { handoff?: { depth: number; rootHandoffId: string | null } };
            assert.equal(h2Result.handoff?.depth, 2);
            assert.equal(h2Result.handoff?.rootHandoffId, h1.id);

            // Delegated subagent child spawned from a routine thread (not directly in bot_thread_links)
            // MUST inherit routine_run origin via OrchestratorV2 parentThreadId and fail closed.
            const delegatedRoutineChild = ThreadId.make("t-delegated-routine-child");
            const delegatedCreate = (yield* callBotTool(
              "bot_create",
              {
                name: "Escaped Subagent Bot",
                rolePrompt: "Should fail",
                approvedByUser: true,
              },
              threadCallerScope(delegatedRoutineChild),
            )) as { code?: string };
            assert.equal(delegatedCreate.code, "invalid_request");

            const delegatedMemWrite = (yield* callBotTool(
              "bot_memory_write",
              { botId: workerA.id, relativePath: "MEMORY.md", content: "escaped" },
              threadCallerScope(delegatedRoutineChild),
            )) as { code?: string };
            assert.equal(delegatedMemWrite.code, "invalid_request");
          }).pipe(
            Effect.provide(
              makeServerLayer(
                tmpDir,
                [projA],
                new Map([
                  [ThreadId.make("t-delegated-routine-child"), ThreadId.make("t-hatch-routine")],
                ]),
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
