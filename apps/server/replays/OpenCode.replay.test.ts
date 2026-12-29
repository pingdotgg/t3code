import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  ProviderReplayEntry,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { PROMPT_SUGGESTION_INSTRUCTION } from "@t3tools/provider-core/server/promptSuggestion";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { OpenCodeOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/OpenCodeAdapter.testkit.ts";
import {
  OPENCODE2_HTTP_PROTOCOL,
  OpenCode2OrchestratorReplayHarness,
} from "../src/orchestration-v2/Adapters/OpenCode2Adapter.testkit.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import { provideDeterministicTestRuntime } from "../testkit/DeterministicRuntime.ts";
import { materializeFixtureInput } from "../testkit/fixtures/shared.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStep,
} from "../testkit/OrchestratorScenario.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  readReplayFixtureTranscript,
  runReplayFixture,
  type ReplayFixtureCase,
} from "../testkit/ProviderReplayFixtures.ts";
import {
  enabledInstanceSettings,
  layerProviderReplay,
  runOrchestratorV2ProviderReplayScenario,
} from "../testkit/ProviderReplayHarness.ts";

// OpenCode fixtures are recorded against either the v1 or the v2 HTTP protocol.
function runOpenCodeReplayFixture(input: ReplayFixtureCase) {
  return readReplayFixtureTranscript(input.driver.transcriptFile).pipe(
    Effect.flatMap((transcript) =>
      transcript.protocol === OPENCODE2_HTTP_PROTOCOL
        ? runReplayFixture({ ...input, harness: OpenCode2OrchestratorReplayHarness })
        : runReplayFixture({ ...input, harness: OpenCodeOrchestratorReplayHarness }),
    ),
    Effect.provide(NodeCrypto.layerSecureRandom),
  );
}

const OPENCODE_INSTANCE_ID = ProviderInstanceId.make("opencode");
const BIG_PICKLE: ModelSelection = {
  instanceId: OPENCODE_INSTANCE_ID,
  model: "opencode/big-pickle",
};
const BACKGROUND_PARENT = "ses_f1485cda4ffeXuc6GjAU9vDiRb";
const BACKGROUND_CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
const BACKGROUND_PROMPT =
  "Use the subagent tool with background enabled to delegate to the general subagent with the prompt: 'Run the shell command `sleep 20` with the bash tool and then reply exactly CHILD_OK.' As soon as it is launched, reply exactly PARENT_OK and end your turn without waiting for it.";

const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const event = (type: string, data: Record<string, unknown>): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: { id: `evt_${type.replaceAll(".", "")}`, created: 1, type, data },
  },
});

const withDirectory = <T>(value: T, directory: string): T => {
  const replace = (entry: unknown): unknown =>
    entry === "<work>"
      ? directory
      : Array.isArray(entry)
        ? entry.map(replace)
        : typeof entry === "object" && entry !== null
          ? Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, replace(inner)]))
          : entry;
  return replace(value) as T;
};

const threadCommands = (name: string, worktreePath: string) => {
  const threadId = ThreadId.make(`thread:${name}`);
  const command = (key: string) => CommandId.make(`command:${name}:${key}`);
  return {
    threadId,
    command,
    create: {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: command("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: name,
      modelSelection: BIG_PICKLE,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
    } satisfies OrchestrationV2Command,
    message: (key: string, text?: string) =>
      ({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: command(key),
        threadId,
        messageId: MessageId.make(`message:${name}:${key}`),
        text: text ?? `Reply with exactly: ${key}`,
        attachments: [],
        modelSelection: BIG_PICKLE,
        dispatchMode: { type: "start_immediately" },
      }) satisfies OrchestrationV2Command,
  };
};

const layerReplayDeps = IdAllocator.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
);

describe("OpenCode replay fixtures", () => {
  itRunsReplayFixtures("opencode", runOpenCodeReplayFixture);

  it.effect(
    "completes a steered OpenCode turn and starts the queued turn after a missed delivery",
    () => {
      const fixture = findReplayFixture("opencode2_inbox");
      const driver = fixture?.providers[0];
      assert.isDefined(fixture);
      assert.isDefined(driver);
      return runOpenCodeReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        transformTranscript: (transcript) => {
          const sessionID = transcript.metadata?.["nativeSessionId"];
          assert.isString(sessionID);
          return {
            ...transcript,
            entries: transcript.entries.flatMap((entry): ReadonlyArray<ProviderReplayEntry> => {
              if (entry.type !== "emit_inbound") return [entry];
              if (entry.label === "session.prompt.response.2") {
                return [reply("session.prompt", "<hang>")];
              }
              if (entry.label === "session.inbox.delivered.2") return [];
              if (entry.label !== "session.execution.succeeded") return [entry];
              return [
                undecodableEvent(entry),
                out("session.inbox.list", { sessionID }),
                reply("session.inbox.list", { data: [] }),
                out("message.list", { sessionID, order: "desc", limit: "50" }),
                reply("message.list", {
                  data: [
                    {
                      id: "msg_0eb7aed80002steeredTurnEnd",
                      time: { created: 1790657098035 },
                      type: "idle",
                      outcome: "succeeded",
                    },
                    {
                      id: "msg_0eb7ab3f0001ECNoIc3JkrrTSL",
                      time: { created: 1790657082353 },
                      type: "user",
                      text: "Also mention the word STEERED in your final reply.",
                    },
                  ],
                  cursor: {},
                }),
              ];
            }),
          };
        },
      });
    },
  );

  it.effect("publishes a suggested next prompt from a recorded OpenCode session", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("opencode2_simple");
      const provider = fixture?.providers[0];
      assert.isDefined(fixture);
      assert.isDefined(provider);
      const name = "opencode2-prompt-suggestion";
      const cwd = yield* checkpointWorkspace(name);
      const recorded = yield* readProviderReplayTranscript(provider.transcriptFile);
      const sessionID = recorded.metadata?.["nativeSessionId"];
      assert.isString(sessionID);
      const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript({
        ...recorded,
        scenario: name,
        entries: recorded.entries.flatMap((entry): ReadonlyArray<ProviderReplayEntry> => {
          if (entry.type !== "emit_inbound" || entry.label !== "session.execution.succeeded") {
            return [entry];
          }
          return [
            entry,
            out("session.generate", {
              sessionID,
              prompt: PROMPT_SUGGESTION_INSTRUCTION,
            }),
            reply("session.generate", {
              data: { text: "Add a test for the next prime." },
            }),
          ];
        }),
      });
      const fixtureInput = fixture.buildInput();
      const materialized = yield* materializeFixtureInput({
        scenario: name,
        fixtureInput,
        driver: provider.driver,
        modelSelection: provider.modelSelection,
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
      const threadId = materialized.projectionThreadIds[0];
      assert.isDefined(threadId);
      const scenario = {
        name,
        transcript,
        commands: materialized.commands,
        steps: materialized.steps,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: {
          ...provider.runtimePolicyOverride,
          cwd,
        },
      };
      return yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const suggestion = yield* manager.subscribePromptSuggestion(threadId).pipe(
          Stream.filter((value) => value !== null),
          Stream.runHead,
          Effect.forkScoped,
        );
        const result = yield* runOrchestratorV2Scenario(scenario);
        const predicted = yield* Fiber.join(suggestion);
        assert.isTrue(Option.isSome(predicted));
        if (Option.isSome(predicted)) {
          assert.equal(predicted.value.text, "Add a test for the next prime.");
          assert.equal(predicted.value.runId, result.projections.get(threadId)?.runs[0]?.id);
        }
      }).pipe(
        Effect.provide(
          layerProviderReplay(scenario, OpenCode2OrchestratorReplayHarness, {
            settings: {
              ...enabledInstanceSettings(provider),
              promptSuggestionsEnabled: true,
            },
          }),
        ),
        Effect.scoped,
      );
    }).pipe(Effect.provide(layerReplayDeps)),
  );

  it.effect.each(
    (
      [
        ["opencode2_subagent", "session.execution.started.2"],
        ["opencode2_background", "session.execution.started.3"],
      ] as const
    ).flatMap(([fixtureName, label]) => {
      const fixture = findReplayFixture(fixtureName);
      const provider = fixture?.providers[0];
      return fixture === undefined || provider === undefined
        ? []
        : [[fixtureName, label, fixture, provider] as const];
    }),
  )(
    "runs %s when %s is an execution start this build cannot decode",
    ([fixtureName, label, fixture, provider]) =>
      runOpenCodeReplayFixture({
        fixtureName,
        buildInput: fixture.buildInput,
        driver: provider,
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.map((entry) =>
            entry.type === "emit_inbound" && entry.label === label
              ? undecodableEvent(entry)
              : entry,
          ),
        }),
      }),
  );

  it.effect("forks before the next prompt using OpenCode 2 native fork", () =>
    Effect.gen(function* () {
      const name = "opencode2-fork";
      const cwd = yield* checkpointWorkspace(name);
      const recorded = yield* readProviderReplayTranscript(
        new URL("../testkit/fixtures/opencode2_fork/opencode_transcript.ndjson", import.meta.url),
      );
      const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript(
        withDirectory(recorded, cwd),
      );
      const source = threadCommands(name, cwd);
      const target = ThreadId.make(`thread:${name}:target`);
      const commands: ReadonlyArray<OrchestrationV2Command> = [
        source.create,
        source.message("one"),
        source.message("two"),
        {
          type: "thread.fork",
          createdBy: "user",
          creationSource: "web",
          commandId: source.command("fork"),
          sourceThreadId: source.threadId,
          targetThreadId: target,
          sourcePoint: {
            type: "run",
            runId: (yield* IdAllocator.IdAllocatorV2).derive.run({
              threadId: source.threadId,
              ordinal: 1,
            }),
          },
        },
        {
          ...source.message("repeat"),
          threadId: target,
          messageId: MessageId.make(`message:${name}:repeat`),
        },
      ];
      const steps: Array<OrchestratorV2ScenarioStep> = commands.flatMap((command) => [
        { type: "dispatch" as const, command },
        { type: "advance_clock" as const, duration: "1 millis" as const },
        ...(command.type === "message.dispatch"
          ? [{ type: "await_thread_idle" as const, threadId: command.threadId }]
          : []),
      ]);
      const result = yield* runOrchestratorV2ProviderReplayScenario(
        { name, transcript, commands, steps, projectionThreadIds: [source.threadId, target] },
        OpenCode2OrchestratorReplayHarness,
      ).pipe(provideDeterministicTestRuntime);
      const forked = result.projections.get(target);
      assert.isDefined(forked);
      assert.equal(forked.contextTransfers[0]?.resolution?.strategy, "native_fork");
      assert.equal(
        forked.providerThreads[0]?.nativeThreadRef?.nativeId,
        recorded.metadata?.["forkedNativeSessionId"],
      );
      assert.deepEqual(
        forked.runs.map((run) => run.status),
        ["completed"],
      );
      assert.deepEqual(
        forked.visibleTurnItems.flatMap((row) =>
          row.item.type === "assistant_message" ? [row.item.text] : [],
        ),
        ["ONE", "ONE"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerReplayDeps)),
  );

  it.effect(
    "settles a background subagent whose end was lost with the stream, and takes the next turn",
    () =>
      Effect.gen(function* () {
        const name = "opencode2-background-lost";
        const cwd = yield* checkpointWorkspace(name);
        const recorded = yield* readProviderReplayTranscript(
          new URL(
            "../testkit/fixtures/opencode2_background/opencode_transcript.ndjson",
            import.meta.url,
          ),
        );
        const cut = recorded.entries.findIndex(
          (entry) => entry.type !== "runtime_exit" && entry.label === "session.step.started.3",
        );
        assert.isAtLeast(cut, 0);
        const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript({
          ...recorded,
          scenario: name,
          entries: [
            ...recorded.entries.slice(0, cut),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            out("session.active"),
            reply("session.active", { data: {} }),
            out("message.list", { sessionID: BACKGROUND_CHILD, order: "desc", limit: "50" }),
            reply("message.list", {
              data: [
                {
                  id: "msg_0eb7a99b0001idleChildTurn0",
                  time: { created: 4 },
                  type: "idle",
                  outcome: "succeeded",
                },
                {
                  id: "msg_0eb7a916c001NRJQJ5gwIT0QnU",
                  time: { created: 3 },
                  type: "assistant",
                  agent: "general",
                  model: { id: "big-pickle", providerID: "opencode", variant: "default" },
                  content: [{ type: "text", text: "CHILD_OK" }],
                  finish: "stop",
                },
                {
                  id: "msg_0eb7a3aea001Lw1Pav5d4akfEg",
                  time: { created: 2 },
                  type: "user",
                  text: "Run the shell command `sleep 20` with the bash tool and then reply exactly CHILD_OK.",
                },
              ],
              cursor: {},
            }),
            out("session.get", { sessionID: BACKGROUND_PARENT }),
            reply("session.get", {
              data: {
                id: BACKGROUND_PARENT,
                projectID: "global",
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: 1, updated: 1 },
                location: { directory: "<work>" },
              },
            }),
            out("session.prompt", { sessionID: BACKGROUND_PARENT, id: "<any>", text: "<any>" }),
            reply("session.prompt", {
              data: {
                id: "msg_next",
                sessionID: BACKGROUND_PARENT,
                time: { created: 9 },
                type: "user",
                payload: { text: "<prompt>" },
                delivery: "steer",
              },
            }),
            event("session.execution.started", { sessionID: BACKGROUND_PARENT }),
            event("session.text.ended", {
              sessionID: BACKGROUND_PARENT,
              assistantMessageID: "msg_next_reply",
              ordinal: 0,
              text: "NEXT",
            }),
            event("session.execution.succeeded", { sessionID: BACKGROUND_PARENT }),
          ],
        });
        const thread = threadCommands(name, cwd);
        const ids = yield* IdAllocator.IdAllocatorV2;
        const result = yield* runOrchestratorV2ProviderReplayScenario(
          {
            name,
            transcript,
            commands: [
              thread.create,
              thread.message("start", BACKGROUND_PROMPT),
              thread.message("next"),
            ],
            steps: [
              { type: "dispatch", command: thread.create },
              { type: "advance_clock", duration: "1 millis" },
              { type: "dispatch", command: thread.message("start", BACKGROUND_PROMPT) },
              { type: "advance_clock", duration: "1 millis" },
              { type: "await_thread_idle", threadId: thread.threadId },
              { type: "dispatch", command: thread.message("next") },
              { type: "advance_clock", duration: "1 millis" },
              {
                type: "await_run_status",
                threadId: thread.threadId,
                runId: ids.derive.run({ threadId: thread.threadId, ordinal: 2 }),
                status: "completed",
              },
              { type: "await_thread_idle", threadId: thread.threadId },
            ],
          },
          OpenCode2OrchestratorReplayHarness,
        ).pipe(provideDeterministicTestRuntime);
        const projection = result.projections.get(thread.threadId);
        assert.isDefined(projection);
        assert.deepEqual(
          projection.runs.map((candidate) => candidate.status),
          ["completed", "completed"],
        );
        assert.lengthOf(projection.subagents, 1);
        assert.deepInclude(projection.subagents[0], { status: "interrupted" });
        assert.include(projection.subagents[0]?.result ?? "", "lost its connection to OpenCode");
        assert.isFalse(
          projection.turnItems.some(
            (item) => item.status === "running" || item.status === "waiting",
          ),
        );
        const shell = result.shellSnapshot.threads.find((row) => row.id === projection.thread.id);
        assert.deepEqual(shell?.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.scoped, Effect.provide(layerReplayDeps)),
  );

  it.effect(
    "settles a background subagent whose report OpenCode delivers into the launching turn",
    () =>
      Effect.gen(function* () {
        const name = "opencode2-background-in-turn";
        const cwd = yield* checkpointWorkspace(name);
        const recorded = yield* readProviderReplayTranscript(
          new URL(
            "../testkit/fixtures/opencode2_background/opencode_transcript.ndjson",
            import.meta.url,
          ),
        );
        const byLabel = (label: string) => {
          const entry = recorded.entries.find(
            (candidate) => candidate.type !== "runtime_exit" && candidate.label === label,
          );
          assert.isDefined(entry);
          return entry;
        };
        const parentEnd = recorded.entries.findIndex(
          (entry) => entry.type !== "runtime_exit" && entry.label === "session.execution.succeeded",
        );
        const childStart = recorded.entries.findIndex(
          (entry) => entry.type !== "runtime_exit" && entry.label === "session.step.started.3",
        );
        const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript({
          ...recorded,
          scenario: name,
          entries: [
            ...recorded.entries.slice(0, parentEnd),
            ...recorded.entries.slice(
              childStart,
              recorded.entries.indexOf(byLabel("session.inbox.enqueued.3")),
            ),
            byLabel("session.inbox.enqueued.3"),
            byLabel("session.inbox.delivered.3"),
            byLabel("session.text.ended.3"),
            byLabel("session.execution.succeeded.3"),
          ],
        });
        const thread = threadCommands(name, cwd);
        const ids = yield* IdAllocator.IdAllocatorV2;
        const result = yield* runOrchestratorV2ProviderReplayScenario(
          {
            name,
            transcript,
            commands: [thread.create, thread.message("start", BACKGROUND_PROMPT)],
            steps: [
              { type: "dispatch", command: thread.create },
              { type: "advance_clock", duration: "1 millis" },
              { type: "dispatch", command: thread.message("start", BACKGROUND_PROMPT) },
              { type: "advance_clock", duration: "1 millis" },
              {
                type: "await_run_status",
                threadId: thread.threadId,
                runId: ids.derive.run({ threadId: thread.threadId, ordinal: 1 }),
                status: "completed",
              },
              { type: "await_thread_idle", threadId: thread.threadId },
            ],
          },
          OpenCode2OrchestratorReplayHarness,
        ).pipe(provideDeterministicTestRuntime);
        const projection = result.projections.get(thread.threadId);
        assert.isDefined(projection);
        assert.deepEqual(
          projection.runs.map((candidate) => candidate.status),
          ["completed"],
        );
        assert.lengthOf(projection.subagents, 1);
        assert.deepInclude(projection.subagents[0], { status: "completed" });
        assert.include(projection.subagents[0]?.result ?? "", "CHILD_OK");
        assert.isTrue(
          projection.turnItems.some(
            (item) =>
              item.type === "assistant_message" && item.text.includes("finished and returned"),
          ),
        );
        assert.isFalse(
          projection.turnItems.some(
            (item) => item.status === "running" || item.status === "waiting",
          ),
        );
        const shell = result.shellSnapshot.threads.find((row) => row.id === projection.thread.id);
        assert.deepEqual(shell?.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.scoped, Effect.provide(layerReplayDeps)),
  );
});

function undecodableEvent(entry: ProviderReplayEntry): ProviderReplayEntry {
  if (entry.type !== "emit_inbound") return entry;
  const frame = entry.frame as { readonly event: Record<string, unknown> };
  return { ...entry, frame: { ...frame, event: { ...frame.event, durable: "not-an-envelope" } } };
}
