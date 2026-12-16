import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Tracer from "effect/Tracer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import { ProviderThreadId, RunId, type ProviderReplayTranscript } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import * as ContextHandoffService from "../src/orchestration-v2/ContextHandoffService.ts";
import { CodexOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import { CLAUDE_MODEL_SELECTION, projectionFor } from "../testkit/fixtures/shared.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "../testkit/ProviderReplayFixtures.ts";

/** A transcript borrowed from another scenario names the thread after that scenario's title. */
const renameRecordedThread =
  (recordedScenario: string, scenario: string) =>
  (transcript: ProviderReplayTranscript): ProviderReplayTranscript => ({
    ...transcript,
    entries: transcript.entries.map((entry) =>
      entry.type === "expect_outbound" &&
      Predicate.isObject(entry.frame) &&
      entry.frame.method === "thread/name/set" &&
      Predicate.isObject(entry.frame.params) &&
      entry.frame.params.name === `Replay fixture: ${recordedScenario}`
        ? {
            ...entry,
            frame: {
              ...entry.frame,
              params: { ...entry.frame.params, name: `Replay fixture: ${scenario}` },
            },
          }
        : entry,
    ),
  });

describe("Codex replay fixtures", () => {
  itRunsReplayFixtures("codex", (input) =>
    runReplayFixture({
      ...input,
      harness: CodexOrchestratorReplayHarness,
      materializeWorkspace: (transcript, workspace) =>
        Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      ...(input.driver.recordedScenario === undefined
        ? {}
        : {
            transformTranscript: renameRecordedThread(
              input.driver.recordedScenario,
              input.fixtureName,
            ),
          }),
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );

  it.effect.each([true, false])("records prompt delivery after Stop (received: %s)", (received) =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("turn_interrupt")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        // In the early-Stop trace Codex sends the same terminal notification without the user item.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.filter(
            (entry) =>
              received ||
              entry.type !== "emit_inbound" ||
              (entry.label !== "item/started" && entry.label !== "item/completed"),
          ),
        }),
      });
      const projection = [...result.projections.values()][0];
      assert.equal(projection?.providerTurns[0]?.promptDropped, received ? undefined : true);
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});

it.effect(
  "persists recorded Codex snapshots through provider transactions in the real run consumer",
  () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("multi_turn")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const writes: number[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            if (span.name === "orchestrationV2.EventSink.providerBatch") {
              writes.push(Number(span.attributes.get("orchestration_v2.batch_writes")));
            }
          };
          return span;
        },
      });
      yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      }).pipe(
        Effect.withTracer(tracer),
        Effect.withTracerEnabled(true),
        Effect.provide(NodeCrypto.layerSecureRandom),
      );
      assert.equal(
        writes.reduce((total, count) => total + count, 0),
        6,
      );
      assert.isTrue(writes.every((count) => count <= 3));
    }),
);

it.effect.each([true, false])(
  "a provider handoff preserves a steered Codex reply only when it completed (completed: %s)",
  (completed) =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("message_steering")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        // Keep every frame except the first reply's completion in the abandoned case.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.filter((entry) => {
            if (completed || entry.type !== "emit_inbound" || entry.label !== "item/completed")
              return true;
            const frame = entry.frame;
            return !(
              Predicate.isObject(frame) &&
              Predicate.isObject(frame.params) &&
              Predicate.isObject(frame.params.item) &&
              frame.params.item.type === "agentMessage" &&
              frame.params.item.text === "steering fixture initial response"
            );
          }),
        }),
      });
      const projection = projectionFor(result, fixture.name);
      const source = projection.providerThreads[0]!;
      const handoffs = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* handoffs.prepareProviderHandoff({
        threadId: projection.thread.id,
        targetRunId: RunId.make("run:switch"),
        transferId: null,
        fromProviderThreadIds: [source.id],
        toProviderThreadId: ProviderThreadId.make("provider-thread:claude"),
        fromProviderInstanceId: source.providerInstanceId,
        toProviderInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "full_thread_summary",
        items: projection.turnItems,
        runs: projection.runs,
        createdAt: source.createdAt,
      });
      const replies = [
        ...(completed ? ["steering fixture initial response"] : []),
        "steering fixture observed",
      ];
      assert.deepEqual(
        projection.messages
          .filter((message) => message.role === "assistant")
          .map((message) => message.text),
        replies,
      );
      assert.deepEqual(
        handoff.history?.messages
          .filter((message) => message.role === "assistant")
          .map(({ text, status }) => ({ text, status })),
        replies.map((text) => ({ text, status: "completed" })),
      );
    }).pipe(
      Effect.provide(
        ContextHandoffService.layer.pipe(
          Layer.provide(IdAllocator.layer),
          Layer.provideMerge(NodeCrypto.layerSecureRandom),
        ),
      ),
    ),
);
