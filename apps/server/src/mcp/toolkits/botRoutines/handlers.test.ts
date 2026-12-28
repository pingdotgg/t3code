import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { type Bot, type BotAsker } from "@t3tools/contracts/bots";
import {
  BotId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type BotRoutineProposal } from "@t3tools/contracts/botRoutineProposals";
import { BrowserProfileId } from "@t3tools/contracts/browserProfile";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as BotRoutines from "../../../bots/BotRoutines.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import { OrchestratorProjectionError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as TeamRelay from "../../../teamRelay/TeamRelay.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as BotRoutinesHandlers from "./handlers.ts";
import { BOT_ROUTINES_TOOL, BotRoutinesToolkit } from "./tools.ts";

const NOW = "2026-12-09T00:00:00.000Z" as Bot["createdAt"];
const PROVIDER_INSTANCE = ProviderInstanceId.make("codex");
const PERSONAL_BOT_ID = BotId.make("bot:personal");
const TEAM_BOT_ID = BotId.make("bot:team");
const TASK_ID = ScheduledTaskId.make("scheduled-task:digest");
const MAIN_THREAD_ID = ThreadId.make("thread:bot:personal:main");
const DM_THREAD_ID = ThreadId.make("thread:bot:personal:dm");
const TEAM_THREAD_ID = ThreadId.make("thread:bot:team:chat");
const ACTIVE_RUN_ID = RunId.make("run:active");
const ACTIVE_MESSAGE_ID = MessageId.make("msg:active");

const SAMPLE_SCHEDULE = { type: "fixed_time", timeOfDay: "09:00" } as const;

const SAMPLE_TASK: ScheduledTask = {
  id: TASK_ID,
  title: "Morning digest",
  prompt: "Summarize updates",
  enabled: true,
  schedule: SAMPLE_SCHEDULE,
  projectId: ProjectId.make("project:bots"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: PROVIDER_INSTANCE, model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  sendMode: "queue",
  createdBy: "agent",
  creationSource: "mcp",
  createdAt: NOW,
  updatedAt: NOW,
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  botId: PERSONAL_BOT_ID,
};

const makeBotRecord = (overrides: Partial<Bot> & { readonly id: BotId }): Bot => ({
  name: overrides.id === TEAM_BOT_ID ? "Team Helper" : "Personal Helper",
  kind: overrides.id === TEAM_BOT_ID ? "team" : "personal",
  owner: "owner",
  instructions: "Help out.",
  rulesRev: 1,
  modelSelection: { instanceId: PROVIDER_INSTANCE, model: "gpt-5" },
  runtimeMode: "full-access",
  projectId: ProjectId.make("project:bots"),
  workspaceStrategy: { type: "root" },
  toolPolicy: { mcpServers: [], allow: ["mcp__t3-code__bot_routines"], deny: [] },
  wake: { mentions: true, directMessages: true, routines: true },
  enabled: true,
  browserProfileId: BrowserProfileId.make(`bot-${overrides.id}`),
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const makePolicy = (
  botId: BotId,
  kind: "personal" | "team",
  enabled = true,
): BotThreads.BotThreadPolicy => ({
  botId,
  name: kind === "team" ? "Team Helper" : "Personal Helper",
  kind,
  enabled,
  runtimeMode: "full-access",
  toolPolicy: { mcpServers: [], allow: ["mcp__t3-code__bot_routines"], deny: [] },
  instructions: "Help out.",
  rulesRev: 1,
});

const makeScope = (
  threadId: ThreadId,
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:routines"),
  requestNamespace: "session:routines",
  thread: {
    threadId,
    providerSessionId: "session:routines",
    providerInstanceId: PROVIDER_INSTANCE,
  },
  client: undefined,
  capabilities: new Set(["orchestration", "bot"] as const),
  bots: true,
  issuedAt: 0,
  ...overrides,
});

const callRoutines = (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* BotRoutinesToolkit;
    return yield* toolkit.handle(BOT_ROUTINES_TOOL, input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)!),
    );
  });

const makeRoutinesSpy = () => {
  const calls: Array<string> = [];
  const proposals: Array<{
    readonly botId: BotId;
    readonly input: BotRoutines.BotRoutineProposeInput;
  }> = [];
  const stub: Partial<BotRoutines.BotRoutines["Service"]> = {
    botList: (botId) => {
      calls.push(`list:${botId}`);
      return Effect.succeed([SAMPLE_TASK]);
    },
    botSave: (botId) => {
      calls.push(`save:${botId}`);
      return Effect.succeed({ ...SAMPLE_TASK, botId });
    },
    botSetEnabled: (botId, input) => {
      calls.push(`${input.enabled ? "resume" : "pause"}:${botId}:${input.taskId}`);
      return Effect.succeed({ ...SAMPLE_TASK, botId, enabled: input.enabled });
    },
    botDelete: (botId, taskId) => {
      calls.push(`delete:${botId}:${taskId}`);
      return Effect.void;
    },
    readMemory: (botId, taskId) => {
      calls.push(`read_memory:${botId}:${taskId}`);
      return Effect.succeed("last check ok");
    },
    writeMemory: (botId, taskId) => {
      calls.push(`write_memory:${botId}:${taskId}`);
      return Effect.void;
    },
    propose: (botId, input) => {
      calls.push(`propose:${botId}:${input.requestedBy}`);
      proposals.push({ botId, input });
      const proposal: BotRoutineProposal = {
        id: "routine-proposal:1",
        botId,
        status: "pending",
        requestedBy: input.requestedBy,
        reason: input.reason ?? null,
        routines: input.routines,
        createdTaskIds: [],
        createdAt: NOW,
        decidedAt: null,
      };
      return Effect.succeed(proposal);
    },
  };
  const layer = Layer.succeed(BotRoutines.BotRoutines, stub as BotRoutines.BotRoutines["Service"]);
  return { calls, proposals, layer };
};

const makeBotServiceSpy = (bots: ReadonlyArray<Bot>) => {
  const wakes: Array<{ readonly botId: BotId; readonly asker: BotAsker; readonly text: string }> =
    [];
  const stub: Partial<BotService.BotService["Service"]> = {
    list: () => Effect.succeed({ bots }),
    wakeOwnerThread: (input) => {
      wakes.push({ botId: input.botId, asker: input.asker, text: input.text });
      return Effect.succeed({
        threadId: MAIN_THREAD_ID,
        conversationKey: "main",
      });
    },
  };
  const layer = Layer.succeed(BotService.BotService, stub as BotService.BotService["Service"]);
  return { wakes, layer };
};

const makeBotThreadsStub = (options: {
  readonly policy: BotThreads.BotThreadPolicy | undefined;
  readonly asker?: BotAsker;
  readonly failAsker?: boolean;
}) => {
  const stub: Partial<BotThreads.BotThreads["Service"]> = {
    forThread: () => Effect.succeed(options.policy),
    askerForMessage: (threadId) =>
      options.failAsker
        ? Effect.fail(
            new BotThreads.BotThreadsReadError({
              threadId,
              cause: new Error("db error"),
            }),
          )
        : Effect.succeed(options.asker ?? BotThreads.T3_OWNER_ASKER),
  };
  return Layer.succeed(BotThreads.BotThreads, stub as BotThreads.BotThreads["Service"]);
};

const makeThreadsStub = (options: {
  readonly shell?: OrchestrationV2ThreadShell | null;
  readonly runs?: ReadonlyArray<{
    readonly id: RunId;
    readonly userMessageId: MessageId;
    readonly providerInstanceId?: ProviderInstanceId;
  }>;
  readonly failRecords?: boolean;
}) => {
  const stub: Partial<ThreadManagement.ThreadManagementService["Service"]> = {
    getThreadShell: (threadId) =>
      Effect.succeed(
        options.shell === undefined
          ? McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: ACTIVE_RUN_ID })
          : options.shell,
      ),
    getThreadRecords: (threadId) =>
      options.failRecords
        ? Effect.fail(
            new OrchestratorProjectionError({
              threadId,
              cause: new Error("projection read failed"),
            }),
          )
        : Effect.succeed({
            runs: options.runs ?? [
              {
                id: ACTIVE_RUN_ID,
                userMessageId: ACTIVE_MESSAGE_ID,
                providerInstanceId: PROVIDER_INSTANCE,
              },
            ],
          } as never),
  };
  return Layer.succeed(
    ThreadManagement.ThreadManagementService,
    stub as ThreadManagement.ThreadManagementService["Service"],
  );
};

describe("botRoutines handlers", () => {
  it.effect(
    "revokes routine mutations mid-turn on a personal bot Messaging DM after sign-out, account switch, or unavailable relay, while keeping verified owners and local owners working",
    () =>
      Effect.gen(function* () {
        let relayMode: "match" | "signed-out" | "mismatch" | "unreachable" = "match";
        const teamRelayLayer = Layer.succeed(
          TeamRelay.TeamRelay,
          TeamRelay.TeamRelay.of({
            call: (method: string) => {
              expect(method).toBe("teamrelay.whoami");
              if (relayMode === "signed-out") {
                return Effect.fail(
                  new TeamRelayError({ reason: "refused", detail: "Signed out", status: 401 }),
                );
              }
              if (relayMode === "unreachable") {
                return Effect.fail(new TeamRelayError({ reason: "failed", detail: "Offline" }));
              }
              return Effect.succeed({
                personId: relayMode === "match" ? "person-owner" : "person-other",
                email: "owner@example.test",
                orgRole: "member",
                displayName: relayMode === "match" ? "Owner" : "Other",
              });
            },
          } as never),
        );

        const routinesSpy = makeRoutinesSpy();
        const botServiceSpy = makeBotServiceSpy([
          makeBotRecord({ id: PERSONAL_BOT_ID, kind: "personal", latestThreadId: MAIN_THREAD_ID }),
        ]);

        const baseLayer = Layer.mergeAll(
          BotThreads.layerWithProjections,
          ProjectionStore.layer,
          routinesSpy.layer,
          botServiceSpy.layer,
          teamRelayLayer,
        ).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeCrypto.layerDigest),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* ProjectionStore.ProjectionStoreV2;

          yield* sql`
            INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
              runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
              created_at, updated_at)
            VALUES (${PERSONAL_BOT_ID}, 'Personal Helper', 'personal', 'owner', '', 1, '{}',
              'full-access', 'project:bots', '{"type":"root"}',
              '{"mcpServers":[],"allow":["mcp__t3-code__bot_routines"],"deny":[]}', '{}', 1,
              CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          `;
          yield* sql`
            INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
            VALUES
              (${PERSONAL_BOT_ID}, 'team-relay', 'dm-owner', ${DM_THREAD_ID},
                '{"channel":"team-relay","id":"person-owner","displayName":"Owner","verifiedOwnerDm":true}',
                CURRENT_TIMESTAMP),
              (${PERSONAL_BOT_ID}, 't3', 'main', ${MAIN_THREAD_ID},
                '{"channel":"t3","id":"owner","displayName":"T3 Code user"}',
                CURRENT_TIMESTAMP)
          `;

          const seedActiveRun = (threadId: ThreadId, runId: RunId, messageId: MessageId) =>
            Effect.gen(function* () {
              const { thread } = McpToolAccessTestkit.idleThreadProjection(
                McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: runId }),
              );
              const nodeId = NodeId.make(`node:${threadId}`);
              yield* store.apply({
                id: EventId.make(`create:${threadId}`),
                threadId,
                type: "thread.created",
                occurredAt: thread.createdAt,
                payload: thread,
              });
              yield* store.apply({
                id: EventId.make(`run:${threadId}`),
                threadId,
                runId,
                nodeId,
                type: "run.created",
                occurredAt: thread.createdAt,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: PROVIDER_INSTANCE,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: PROVIDER_INSTANCE,
                  modelSelection: thread.modelSelection,
                  providerThreadId: null,
                  userMessageId: messageId,
                  rootNodeId: nodeId,
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: thread.createdAt,
                  startedAt: thread.createdAt,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              });
            });

          const dmRunId = RunId.make("run:dm");
          const dmMessageId = MessageId.make("msg:dm");
          const mainRunId = RunId.make("run:main");
          const mainMessageId = MessageId.make("msg:main");
          yield* seedActiveRun(DM_THREAD_ID, dmRunId, dmMessageId);
          yield* seedActiveRun(MAIN_THREAD_ID, mainRunId, mainMessageId);

          yield* sql`
            INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
            VALUES (${dmMessageId}, ${PERSONAL_BOT_ID}, ${DM_THREAD_ID},
              '{"channel":"team-relay","id":"person-owner","displayName":"Owner","verifiedOwnerDm":true}',
              CURRENT_TIMESTAMP)
          `;

          const threadManagementStub: Partial<ThreadManagement.ThreadManagementService["Service"]> =
            {
              getThreadShell: (id) =>
                Effect.succeed(
                  McpToolAccessTestkit.liveThreadShell(id, {
                    activeRunId: id === DM_THREAD_ID ? dmRunId : mainRunId,
                  }),
                ),
              getThreadRecords: (id, fields, filter) =>
                store.getThreadRecords(id, fields, filter).pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestratorProjectionError({
                        threadId: id,
                        cause,
                      }),
                  ),
                ),
            };

          const runInThread = (threadId: ThreadId, input: Record<string, unknown>) =>
            callRoutines(input).pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(BotRoutinesHandlers.layer).pipe(
                  Layer.provideMerge(
                    Layer.mergeAll(
                      Layer.succeed(McpInvocationContext.McpInvocationContext, makeScope(threadId)),
                      Layer.succeed(
                        ThreadManagement.ThreadManagementService,
                        threadManagementStub as ThreadManagement.ThreadManagementService["Service"],
                      ),
                    ),
                  ),
                ),
              ),
            );

          // 1. Live verified Messaging DM can mutate routines.
          const created = yield* runInThread(DM_THREAD_ID, {
            action: "save",
            title: "Daily brief",
            prompt: "Write a brief",
            schedule: SAMPLE_SCHEDULE,
          });
          expect(created.isFailure).toBe(false);

          // 2. Mid-turn sign-out, account mismatch, or relay failure blocks access to personal routines.
          const actions: ReadonlyArray<Record<string, unknown>> = [
            { action: "list" },
            { action: "read_memory", taskId: TASK_ID },
            {
              action: "propose",
              routines: [{ title: "Brief", prompt: "Check", schedule: SAMPLE_SCHEDULE }],
            },
            {
              action: "save",
              title: "Blocked",
              prompt: "Should not save",
              schedule: SAMPLE_SCHEDULE,
            },
            { action: "pause", taskId: TASK_ID, reason: "Testing" },
            { action: "resume", taskId: TASK_ID },
            { action: "delete", taskId: TASK_ID },
            { action: "write_memory", taskId: TASK_ID, memory: "injected" },
          ];
          for (const mode of ["signed-out", "mismatch", "unreachable"] as const) {
            relayMode = mode;
            const countBefore = routinesSpy.calls.length;
            for (const action of actions) {
              const result = yield* runInThread(DM_THREAD_ID, action);
              expect(result.isFailure).toBe(true);
              expect(result.result).toMatchObject({ code: "capability_denied" });
            }
            expect(routinesSpy.calls.length).toBe(countBefore);
          }

          // 3. Local T3 owner on the same personal bot keeps working while signed out.
          relayMode = "signed-out";
          const localSave = yield* runInThread(MAIN_THREAD_ID, {
            action: "save",
            title: "Local owner routine",
            prompt: "Run locally",
            schedule: SAMPLE_SCHEDULE,
          });
          expect(localSave.isFailure).toBe(false);

          // 4. Legitimate owner regains DM mutation access once signed back in.
          relayMode = "match";
          expect((yield* runInThread(DM_THREAD_ID, { action: "list" })).isFailure).toBe(false);
          expect(
            (yield* runInThread(DM_THREAD_ID, { action: "read_memory", taskId: TASK_ID }))
              .isFailure,
          ).toBe(false);
          const resumed = yield* runInThread(DM_THREAD_ID, {
            action: "resume",
            taskId: TASK_ID,
          });
          expect(resumed.isFailure).toBe(false);
        }).pipe(Effect.provide(baseLayer));
      }),
  );

  it.effect(
    "preserves owner-rooted sibling mutations, routine self-management, team bot fencing, and proposals",
    () =>
      Effect.gen(function* () {
        const invoke = (options: {
          readonly threadId: ThreadId;
          readonly botPolicy: BotThreads.BotThreadPolicy;
          readonly asker: BotAsker;
          readonly input: Record<string, unknown>;
        }) => {
          const routinesSpy = makeRoutinesSpy();
          const botServiceSpy = makeBotServiceSpy([
            makeBotRecord({
              id: PERSONAL_BOT_ID,
              kind: "personal",
              latestThreadId: MAIN_THREAD_ID,
            }),
            makeBotRecord({
              id: TEAM_BOT_ID,
              kind: "team",
              latestThreadId: ThreadId.make("thread:bot:team:main"),
            }),
          ]);
          const layer = McpToolAccess.HandlersLayer.layer(BotRoutinesHandlers.layer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(
                  McpInvocationContext.McpInvocationContext,
                  makeScope(options.threadId),
                ),
                makeThreadsStub({}),
                makeBotThreadsStub({ policy: options.botPolicy, asker: options.asker }),
                routinesSpy.layer,
                botServiceSpy.layer,
              ),
            ),
          );
          return callRoutines(options.input).pipe(
            Effect.map((outcome) => ({ outcome, routinesSpy, botServiceSpy })),
            Effect.provide(layer),
          );
        };

        const personalPolicy = makePolicy(PERSONAL_BOT_ID, "personal");
        const teamPolicy = makePolicy(TEAM_BOT_ID, "team");

        // Owner-rooted sibling bot on a personal bot can mutate routines directly.
        const siblingAsker: BotAsker = {
          channel: BotThreads.BOT_CHANNEL,
          id: BotThreads.formatBotAskerId("bot:chief", 1),
          displayName: "Chief of Staff",
          ownerRooted: true,
        };
        const siblingSave = yield* invoke({
          threadId: DM_THREAD_ID,
          botPolicy: personalPolicy,
          asker: siblingAsker,
          input: {
            action: "save",
            title: "Sibling scan",
            prompt: "Scan inbox",
            schedule: SAMPLE_SCHEDULE,
          },
        });
        expect(siblingSave.outcome.isFailure).toBe(false);
        expect(siblingSave.routinesSpy.calls).toEqual([`save:${PERSONAL_BOT_ID}`]);

        // Automated routine run (personal and team) can update its own routine memory.
        for (const [threadId, policy] of [
          [DM_THREAD_ID, personalPolicy],
          [TEAM_THREAD_ID, teamPolicy],
        ] as const) {
          const routineWrite = yield* invoke({
            threadId,
            botPolicy: policy,
            asker: BotThreads.AUTOMATED_OWNER_ASKER,
            input: { action: "write_memory", taskId: TASK_ID, memory: "checkpoint" },
          });
          expect(routineWrite.outcome.isFailure).toBe(false);
        }

        // Local T3 owner on a team bot can manage routines directly.
        const teamOwnerSave = yield* invoke({
          threadId: TEAM_THREAD_ID,
          botPolicy: teamPolicy,
          asker: BotThreads.T3_OWNER_ASKER,
          input: {
            action: "save",
            title: "Team standup",
            prompt: "Post standup",
            schedule: SAMPLE_SCHEDULE,
          },
        });
        expect(teamOwnerSave.outcome.isFailure).toBe(false);

        // Unrooted sibling, automated sibling, and team bot callers (including owner-rooted sibling
        // and team-relay members) are refused direct mutation and pointed to `propose`.
        for (const [threadId, policy, asker] of [
          [
            DM_THREAD_ID,
            personalPolicy,
            {
              channel: BotThreads.BOT_CHANNEL,
              id: BotThreads.formatBotAskerId("bot:other", 1),
              displayName: "Other Bot",
            },
          ],
          [DM_THREAD_ID, personalPolicy, { ...siblingAsker, automated: true as const }],
          [TEAM_THREAD_ID, teamPolicy, siblingAsker],
          [
            TEAM_THREAD_ID,
            teamPolicy,
            { channel: "team-relay", id: "person-pat", displayName: "Pat" },
          ],
        ] as const) {
          const refused = yield* invoke({
            threadId,
            botPolicy: policy,
            asker,
            input: {
              action: "save",
              title: "Unauthorized",
              prompt: "Nope",
              schedule: SAMPLE_SCHEDULE,
            },
          });
          expect(refused.outcome.isFailure).toBe(true);
          expect(refused.outcome.result).toMatchObject({ code: "capability_denied" });
          expect(refused.routinesSpy.calls).toEqual([]);
        }

        // Proposal flow works for non-owner callers and wakes the owner's main thread with the asker.
        const patAsker: BotAsker = {
          channel: "team-relay",
          id: "person-pat",
          displayName: "Pat",
        };
        const proposed = yield* invoke({
          threadId: TEAM_THREAD_ID,
          botPolicy: teamPolicy,
          asker: patAsker,
          input: {
            action: "propose",
            reason: "Weekly release check",
            routines: [
              {
                title: "Release check",
                prompt: "Verify release status",
                schedule: SAMPLE_SCHEDULE,
              },
            ],
          },
        });
        expect(proposed.outcome.isFailure).toBe(false);
        expect(proposed.routinesSpy.proposals).toHaveLength(1);
        expect(proposed.routinesSpy.proposals[0]?.input.requestedBy).toBe("Pat");
        expect(proposed.botServiceSpy.wakes).toHaveLength(1);
        expect(proposed.botServiceSpy.wakes[0]?.asker).toEqual(patAsker);
      }),
  );

  it.effect(
    "fails closed for sensitive routine calls when the active run or asker cannot be verified instead of defaulting to T3_OWNER_ASKER",
    () =>
      Effect.gen(function* () {
        const personalPolicy = makePolicy(PERSONAL_BOT_ID, "personal");

        const invokeWith = (options: {
          readonly shell?: OrchestrationV2ThreadShell | null;
          readonly runs?: ReadonlyArray<{
            readonly id: RunId;
            readonly userMessageId: MessageId;
            readonly providerInstanceId?: ProviderInstanceId;
          }>;
          readonly failRecords?: boolean;
          readonly failAsker?: boolean;
          readonly scope?: Partial<McpInvocationContext.McpInvocationScope>;
          readonly input: Record<string, unknown>;
        }) => {
          const routinesSpy = makeRoutinesSpy();
          const botServiceSpy = makeBotServiceSpy([
            makeBotRecord({
              id: PERSONAL_BOT_ID,
              kind: "personal",
              latestThreadId: MAIN_THREAD_ID,
            }),
          ]);
          const layer = McpToolAccess.HandlersLayer.layer(BotRoutinesHandlers.layer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(
                  McpInvocationContext.McpInvocationContext,
                  makeScope(DM_THREAD_ID, options.scope),
                ),
                makeThreadsStub({
                  ...(options.shell === undefined ? {} : { shell: options.shell }),
                  ...(options.runs === undefined ? {} : { runs: options.runs }),
                  ...(options.failRecords === undefined
                    ? {}
                    : { failRecords: options.failRecords }),
                }),
                makeBotThreadsStub({
                  policy: personalPolicy,
                  ...(options.failAsker === undefined ? {} : { failAsker: options.failAsker }),
                }),
                routinesSpy.layer,
                botServiceSpy.layer,
              ),
            ),
          );
          return callRoutines(options.input).pipe(
            Effect.map((outcome) => ({ outcome, routinesSpy, botServiceSpy })),
            Effect.provide(layer),
          );
        };

        const saveInput = {
          action: "save",
          title: "Should fail closed",
          prompt: "No fallback to owner",
          schedule: SAMPLE_SCHEDULE,
        };
        const proposeInput = {
          action: "propose",
          reason: "Should fail closed",
          routines: [
            {
              title: "Should fail closed",
              prompt: "No fallback to owner",
              schedule: SAMPLE_SCHEDULE,
            },
          ],
        };

        // 1. No activeRunId (even with latestRunId and a live pending background subagent).
        const noActiveRunShell: OrchestrationV2ThreadShell = {
          ...McpToolAccessTestkit.liveThreadShell(DM_THREAD_ID, { activeRunId: null }),
          latestRunId: ACTIVE_RUN_ID,
          pendingBackgroundTasks: [
            {
              taskId: "bg-subagent",
              providerInstanceId: PROVIDER_INSTANCE,
              kind: "subagent",
              description: "Helper",
            },
          ],
        };
        for (const input of [saveInput, proposeInput]) {
          const res = yield* invokeWith({ shell: noActiveRunShell, input });
          expect(res.outcome.isFailure).toBe(true);
          expect(res.outcome.result).toMatchObject({ code: "capability_denied" });
          expect(res.routinesSpy.calls).toEqual([]);
          expect(res.botServiceSpy.wakes).toEqual([]);
        }

        // 2. Missing run record or failed getThreadRecords read.
        for (const input of [saveInput, proposeInput]) {
          const missingRun = yield* invokeWith({ runs: [], input });
          expect(missingRun.outcome.isFailure).toBe(true);
          expect(missingRun.outcome.result).toMatchObject({ code: "capability_denied" });
          expect(missingRun.routinesSpy.calls).toEqual([]);

          const failedRecords = yield* invokeWith({ failRecords: true, input });
          expect(failedRecords.outcome.isFailure).toBe(true);
          expect(failedRecords.outcome.result).toMatchObject({ code: "orchestration_error" });
          expect(failedRecords.routinesSpy.calls).toEqual([]);
        }

        // 3. Mismatched run providerInstanceId.
        const wrongProvider = yield* invokeWith({
          runs: [
            {
              id: ACTIVE_RUN_ID,
              userMessageId: ACTIVE_MESSAGE_ID,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            },
          ],
          input: saveInput,
        });
        expect(wrongProvider.outcome.isFailure).toBe(true);
        expect(wrongProvider.outcome.result).toMatchObject({ code: "capability_denied" });
        expect(wrongProvider.routinesSpy.calls).toEqual([]);

        // 4. Failed BotThreads.askerForMessage read never defaults to T3_OWNER_ASKER.
        for (const input of [saveInput, proposeInput]) {
          const failedAsker = yield* invokeWith({ failAsker: true, input });
          expect(failedAsker.outcome.isFailure).toBe(true);
          expect(failedAsker.outcome.result).toMatchObject({ code: "orchestration_error" });
          expect(failedAsker.routinesSpy.calls).toEqual([]);
          expect(failedAsker.botServiceSpy.wakes).toEqual([]);
        }

        // 5. Subagent caller is refused even on a bot thread.
        const subagentRefused = yield* invokeWith({
          scope: {
            thread: {
              threadId: DM_THREAD_ID,
              providerSessionId: "session:routines",
              providerInstanceId: PROVIDER_INSTANCE,
              subagent: true,
            },
          },
          input: saveInput,
        });
        expect(subagentRefused.outcome.isFailure).toBe(true);
        expect(subagentRefused.outcome.result).toMatchObject({ code: "capability_denied" });
        expect(subagentRefused.routinesSpy.calls).toEqual([]);
      }),
  );
});
