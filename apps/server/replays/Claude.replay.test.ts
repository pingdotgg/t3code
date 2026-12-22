import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderReplayEntry,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ClaudeAdapter from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  ClaudeSdkFrames as F,
  makeFakeClaudeQueryRunner,
} from "../src/orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";

import { ClaudeOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../src/orchestration-v2/UserFacingErrors.ts";
import { provideDeterministicTestRuntime } from "../testkit/DeterministicRuntime.ts";
import { subagentInput } from "../testkit/fixtures/subagent/input.ts";
import { runOrchestratorV2Scenario } from "../testkit/OrchestratorScenario.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "../testkit/ReplayRuntimeInstructions.ts";
import {
  CLAUDE_MODEL_SELECTION,
  materializeFixtureInput,
  projectionFor,
} from "../testkit/fixtures/shared.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
  type ReplayFixtureCase,
} from "../testkit/ProviderReplayFixtures.ts";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const readTranscript = Effect.fn("readClaudeReplayFixture")(function* (file: URL) {
  return yield* readProviderReplayTranscript(file);
}, Effect.provide(NodeServices.layer));

function readClaudeTranscriptFixture(path: string) {
  return readTranscript(
    new URL(`../testkit/fixtures/${path}/claude_transcript.ndjson`, import.meta.url),
  );
}

function runClaudeReplayFixture(input: ReplayFixtureCase) {
  return runReplayFixture({ ...input, harness: ClaudeOrchestratorReplayHarness }).pipe(
    Effect.provide(NodeCrypto.layerSecureRandom),
  );
}

describe("Claude Agent SDK replay fixtures", () => {
  itRunsReplayFixtures("claudeAgent", runClaudeReplayFixture);

  it.effect("refuses messages to a native subagent thread without touching it", () =>
    Effect.gen(function* () {
      const raw = yield* readClaudeTranscriptFixture("subagent");
      const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptRuntimeInstructions(raw, {
          driver: ProviderDriverKind.make("claudeAgent"),
          model: CLAUDE_MODEL_SELECTION.model,
        }),
      );
      const materialized = yield* materializeFixtureInput({
        scenario: "subagent",
        fixtureInput: subagentInput(),
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: CLAUDE_MODEL_SELECTION,
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
      const scenario = {
        name: "subagent/claudeAgent:read-only-child",
        transcript,
        commands: materialized.commands,
        steps: materialized.steps,
        projectionThreadIds: materialized.projectionThreadIds,
      };
      yield* Effect.gen(function* () {
        const result = yield* runOrchestratorV2Scenario(scenario);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const child = [...result.projections.values()].find((projection) =>
          isProviderNativeSubagentThread(projection.thread),
        );
        assert.isDefined(child);
        const before = yield* orchestrator.getThreadEventSequence(child.thread.id);

        const refused = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:subagent:message-native-child"),
            threadId: child.thread.id,
            messageId: MessageId.make("message:subagent:message-native-child"),
            text: "Also check the tests.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorSubagentThreadReadOnlyError");
        assert.equal(
          userFacingDispatchErrorMessage(refused),
          "This subagent is run by its provider and cannot take messages. Message the parent thread instead.",
        );
        const refusedContinuation = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:subagent:continue-native-child"),
            threadId: child.thread.id,
            title: "Renamed",
            continuation: {
              messageId: MessageId.make("message:subagent:continue-native-child"),
              text: "Also check the tests.",
            },
          })
          .pipe(Effect.flip);
        assert.equal(refusedContinuation._tag, "OrchestratorSubagentThreadReadOnlyError");
        assert.equal(yield* orchestrator.getThreadEventSequence(child.thread.id), before);
        const after = yield* orchestrator.getThreadProjection(child.thread.id);
        assert.lengthOf(after.runs, 0);
        assert.deepEqual(after.messages, child.messages);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerProviderReplay(scenario, ClaudeOrchestratorReplayHarness),
        ),
        provideDeterministicTestRuntime,
        Effect.scoped,
      );
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );

  it.effect.each([
    { target: "the same instance", instanceId: "claudeAgent", home: "own", outcome: "moves" },
    { target: "another Claude instance", instanceId: "claude_b", home: "own", outcome: "moves" },
    // That switch resumes the conversation, so background work would hold its message.
    {
      target: "another instance of the same Claude home",
      instanceId: "claude_b",
      home: "shared",
      outcome: "explains the wait for",
    },
    {
      target: "another Claude instance before the agent call",
      instanceId: "claude_b",
      home: "own",
      outcome: "leaves",
    },
  ])(
    "[#63133] a steer sent on $target $outcome the foreground subagent",
    ({ instanceId, home, outcome }) =>
      Effect.gen(function* () {
        const toolUseId = "toolu-foreground-subagent";
        const threadId = ThreadId.make("thread:steer-foreground-subagent");
        const moved = yield* Deferred.make<string>();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped();
        const continuationRequests = yield* Effect.service(
          ProviderContinuationRequests.ProviderContinuationRequests,
        ).pipe(Effect.provide(ProviderContinuationRequests.layer));
        const running = yield* makeFakeClaudeQueryRunner({
          onOffer: (_message, controller) =>
            controller.emitAll(
              outcome === "leaves"
                ? [
                    F.assistantToolUse({
                      id: "toolu-shell",
                      name: "Bash",
                      input: { command: "ls" },
                    }),
                  ]
                : [
                    F.assistantToolUse({
                      id: toolUseId,
                      name: "Agent",
                      input: { description: "Slow", prompt: "Work.", run_in_background: false },
                    }),
                    F.taskStarted({
                      taskId: "task-foreground-subagent",
                      toolUseId,
                      taskType: "local_agent",
                      subagentType: "general-purpose",
                      isBackgrounded: false,
                    }),
                  ],
            ),
          onBackgroundTasks: (id) => Deferred.succeed(moved, id),
        });
        const prompts = yield* Queue.unbounded<string>();
        const other = yield* makeFakeClaudeQueryRunner({
          sessionId: "22222222-2222-4222-8222-222222222222",
          onOffer: (message, controller) =>
            Queue.offer(prompts, JSON.stringify(message.message.content)).pipe(
              Effect.andThen(
                controller.emitAll([
                  F.init({ session_id: controller.sessionId }),
                  F.assistantText("Hello", {
                    sessionId: controller.sessionId,
                    userMessageUuids: [String(message.uuid)],
                  }),
                  F.result({
                    sessionId: controller.sessionId,
                    userMessageUuid: String(message.uuid),
                  }),
                ]),
              ),
            ),
        });
        const claude = (id: string, queryRunner: typeof running.runner) =>
          ClaudeAdapter.makeClaudeAdapter({
            instanceId: ProviderInstanceId.make(id),
            settings: DEFAULT_CLAUDE_SETTINGS,
            environment: {},
            attachmentsDir,
            fileSystem,
            path,
            random,
            idAllocator,
            queryRunner,
            continuationRequests,
          });
        const adapters = [
          yield* claude("claudeAgent", running.runner),
          yield* claude("claude_b", other.runner),
        ];

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const send = (name: string, selection: string) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:${name}`),
              threadId,
              messageId: MessageId.make(`message:${name}`),
              text: name,
              attachments: [],
              modelSelection: {
                ...CLAUDE_MODEL_SELECTION,
                instanceId: ProviderInstanceId.make(selection),
              },
              deliveryIntent: "steer",
              dispatchMode: { type: "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:create"),
            threadId,
            projectId: ProjectId.make("project:steer-foreground-subagent"),
            title: "Foreground subagent",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* send("start", "claudeAgent");
          yield* orchestrator.streamStoredEventsFrom({ threadId }).pipe(
            Stream.takeUntil(
              ({ event }) =>
                (event.type === "subagent.updated" && event.payload.status === "running") ||
                (event.type === "turn-item.updated" && event.payload.type === "command_execution"),
            ),
            Stream.runDrain,
          );
          yield* send("follow-up", instanceId);
          if (outcome !== "moves") {
            const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
            assert.lengthOf(
              turnItems.filter((item) => item.type === "system_notice"),
              outcome === "leaves" ? 0 : 1,
            );
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            assert.deepEqual(
              yield* outbox.listByCommandId(CommandId.make("command:follow-up")),
              [],
            );
            return;
          }

          const move = yield* Deferred.await(moved).pipe(
            Effect.timeoutOption("3 seconds"),
            TestClock.withLive,
          );
          assert.deepEqual(move, Option.some(toolUseId));
          if (instanceId === "claudeAgent") return;

          yield* running.controller.emitAll([
            F.toolResult(
              { toolUseId, content: "Moved to the background." },
              { toolUseResult: { status: "async_launched", agentId: "task-foreground-subagent" } },
            ),
            F.assistantText("The subagent is still working.", {
              userMessageUuids: [running.controller.promptUuid(0)],
            }),
            F.result({ userMessageUuid: running.controller.promptUuid(0) }),
          ]);
          assert.include(yield* Queue.take(prompts), "follow-up");
          yield* running.controller.emitAll([
            F.taskNotification({
              taskId: "task-foreground-subagent",
              toolUseId,
              summary: "SUBAGENT_REPORT",
            }),
            F.init(),
            F.assistantText("Reply in the session the thread left"),
          ]);
          assert.include(yield* Queue.take(prompts), "SUBAGENT_REPORT");
          yield* orchestrator.streamStoredEventsFrom({ threadId }).pipe(
            Stream.takeUntil(
              ({ event }) =>
                event.type === "provider-session.detached" &&
                event.providerInstanceId === "claudeAgent",
            ),
            Stream.runDrain,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "steer-foreground-subagent" },
              ProviderAdapterRegistry.layerFromAdapters(adapters, {
                continuationKeys:
                  home === "shared" ? { claudeAgent: "claude:home", claude_b: "claude:home" } : {},
              }),
              {
                continuationRequests: Layer.succeed(
                  ProviderContinuationRequests.ProviderContinuationRequests,
                  continuationRequests,
                ),
                settings: {
                  providerInstances: {
                    [ProviderInstanceId.make("claude_b")]: {
                      driver: ProviderDriverKind.make("claudeAgent"),
                      enabled: true,
                    },
                  },
                },
              },
            ),
          ),
        );
      }).pipe(
        Effect.scoped,
        provideDeterministicTestRuntime,
        Effect.provide(
          Layer.merge(IdAllocator.layer, McpProviderSessions.layer).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
          ),
        ),
      ),
  );

  const afterRootFixture = findReplayFixture("claude_background_subagent_after_root");
  const afterRootProvider = afterRootFixture?.providers[0];
  if (afterRootFixture !== undefined && afterRootProvider !== undefined) {
    const OPEN_TOOL_ID = "toolu_01QDa5jV5g1H9h6QyDfeJohD";
    const SUBAGENT_TASK_ID = "a2995bfced8019363";

    const moveOpenToolBeforeRootResult = (
      move: boolean,
      entries: ReadonlyArray<ProviderReplayEntry>,
    ): ReadonlyArray<ProviderReplayEntry> => {
      if (!move) return entries;
      const toolIndex = entries.findIndex(
        (entry) =>
          entry.type === "emit_inbound" &&
          (entry.frame as Record<string, any>).message?.content?.[0]?.id === OPEN_TOOL_ID,
      );
      const resultIndex = entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label === "result",
      );
      if (toolIndex < 0 || resultIndex < 0) throw new Error("transcript shape changed");
      const toolEntry = entries[toolIndex]!;
      const rest = entries.filter((_, index) => index !== toolIndex);
      return [...rest.slice(0, resultIndex), toolEntry, ...rest.slice(resultIndex)];
    };

    // regression: #16486 a background subagent's tool left open while its parent is idle never settled
    it.effect.each([
      ["WebFetch", "while root is idle", "stopped"],
      ["Write", "before root settles", "failed"],
    ] as const)(
      "ends a background subagent's open %s (opened %s) when its notification is %s",
      ([tool, opens, notificationStatus]) =>
        runClaudeReplayFixture({
          fixtureName: afterRootFixture.name,
          buildInput: afterRootFixture.buildInput,
          driver: {
            ...afterRootProvider,
            assertOutput: (result) => {
              const parent = projectionFor(result, afterRootFixture.name);
              assert.deepEqual(
                parent.runs.map((run) => run.status),
                ["completed", "completed"],
              );
              const subagent = parent.subagents[0];
              assert.equal(
                subagent?.status,
                notificationStatus === "stopped" ? "cancelled" : "failed",
              );
              const childThreadId = subagent?.childThreadId;
              assert.exists(childThreadId);
              const child = result.projections.get(childThreadId);
              assert.exists(child);
              const fetches = child.turnItems.filter(
                (item) => item.type === (tool === "WebFetch" ? "web_search" : "file_change"),
              );
              assert.lengthOf(fetches, 1, `the ${tool} reached the child thread`);
              assert.deepEqual(
                {
                  openTool: fetches.map((item) => item.status),
                  openChildNodes: child.nodes
                    .filter(
                      (node) =>
                        node.status === "running" ||
                        node.status === "pending" ||
                        node.status === "waiting",
                    )
                    .map((node) => `${node.kind}:${node.status}`),
                },
                {
                  openTool: [notificationStatus === "stopped" ? "interrupted" : "failed"],
                  openChildNodes: [],
                },
              );
            },
          },
          transformTranscript: (transcript) => ({
            ...transcript,
            entries: moveOpenToolBeforeRootResult(
              opens === "before root settles",
              transcript.entries.flatMap((entry): ReadonlyArray<ProviderReplayEntry> => {
                if (entry.type !== "emit_inbound") return [entry];
                const frame = entry.frame as Record<string, any>;
                if (
                  frame.type === "assistant" &&
                  frame.message?.content?.[0]?.id === OPEN_TOOL_ID
                ) {
                  return [
                    {
                      ...entry,
                      frame: {
                        ...frame,
                        message: {
                          ...frame.message,
                          content: [
                            {
                              ...frame.message.content[0],
                              name: tool,
                              input:
                                tool === "WebFetch"
                                  ? { url: "https://example.com", prompt: "Summarize" }
                                  : { file_path: "notes.txt", content: "SUB_DONE_2" },
                            },
                          ],
                        },
                      },
                    },
                  ];
                }
                if (
                  (frame.type === "system" &&
                    (frame.subtype === "task_started" || frame.subtype === "task_notification") &&
                    frame.tool_use_id === OPEN_TOOL_ID) ||
                  (frame.type === "user" &&
                    frame.message?.content?.[0]?.tool_use_id === OPEN_TOOL_ID) ||
                  (frame.type === "assistant" &&
                    frame.parent_tool_use_id !== null &&
                    frame.message?.content?.[0]?.text === "SUB_FINAL_REPORT")
                ) {
                  return [];
                }
                if (frame.type === "system" && frame.subtype === "task_updated") {
                  return [
                    {
                      ...entry,
                      frame: {
                        ...frame,
                        patch: {
                          ...frame.patch,
                          status: notificationStatus === "stopped" ? "killed" : "failed",
                        },
                      },
                    },
                  ];
                }
                if (
                  frame.type === "system" &&
                  frame.subtype === "task_notification" &&
                  frame.task_id === SUBAGENT_TASK_ID
                ) {
                  return [{ ...entry, frame: { ...frame, status: notificationStatus } }];
                }
                return [entry];
              }),
            ),
          }),
        }),
    );
  }
});
