import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Tracer from "effect/Tracer";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Predicate from "effect/Predicate";

import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import soundWire from "../src/provider/testFixtures/codexSoundWire.json" with { type: "json" };
import { projectionFor } from "../testkit/fixtures/shared.ts";
import { CodexOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/CodexAdapter.testkit.ts";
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

  it.effect("keeps the streamed answer interrupted by a steer before the new reply", () =>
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
        // When the steer lands during the first answer, Codex omits its item/completed.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.filter(
            (entry) =>
              entry.type !== "emit_inbound" ||
              entry.label !== "item/completed" ||
              !Predicate.isObject(entry.frame) ||
              !Predicate.isObject(entry.frame.params) ||
              !Predicate.isObject(entry.frame.params.item) ||
              entry.frame.params.item.text !== "steering fixture initial response",
          ),
        }),
      });
      const projection = projectionFor(result, fixture.name);
      assert.deepEqual(
        projection.visibleTurnItems.flatMap(({ item }) =>
          item.type === "assistant_message"
            ? [[item.text, item.phase, item.status, item.streaming]]
            : item.type === "user_message"
              ? [[item.type]]
              : [],
        ),
        [
          ["user_message"],
          ["steering fixture initial response", "final_answer", "interrupted", false],
          ["user_message"],
          ["steering fixture observed", "final_answer", "completed", false],
        ],
      );
      assert.deepEqual(
        projection.messages.filter((message) => message.role === "assistant").map((m) => m.text),
        ["steering fixture initial response", "steering fixture observed"],
      );
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );

  it.effect(
    "shows a native child's launch model and effort when metadata lookups return none",
    () => {
      const fixture = findReplayFixture("subagent_v2")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      return runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver: {
          ...driver,
          assertOutput: (result) => {
            const subagent = projectionFor(result, fixture.name).subagents[0]!;
            const child = result.shellSnapshot.threads.find(
              (thread) => thread.id === subagent.childThreadId,
            );
            assert.equal(subagent.model, "gpt-6-astra");
            assert.deepEqual(child?.modelSelection, {
              instanceId: subagent.providerInstanceId,
              model: "gpt-6-astra",
              options: [{ id: "reasoningEffort", value: "medium" }],
            });
          },
        },
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        // The recording predates Codex 0.162, which added these two fields to both launch items.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.map((entry) =>
            entry.type === "emit_inbound" &&
            Predicate.isObject(entry.frame) &&
            Predicate.isObject(entry.frame.params) &&
            Predicate.isObject(entry.frame.params.item) &&
            entry.frame.params.item.type === "subAgentActivity" &&
            entry.frame.params.item.kind === "started"
              ? {
                  ...entry,
                  frame: {
                    ...entry.frame,
                    params: {
                      ...entry.frame.params,
                      item: {
                        ...entry.frame.params.item,
                        model: "gpt-6-astra",
                        reasoningEffort: "medium",
                      },
                    },
                  },
                }
              : entry,
          ),
        }),
      }).pipe(Effect.provide(NodeCrypto.layerSecureRandom));
    },
  );

  it.effect("persists the recorded Sound result as one playable assistant message", () => {
    const fixture = findReplayFixture("simple")!;
    const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
    return runReplayFixture({
      fixtureName: fixture.name,
      buildInput: () => ({
        steps: [
          ...fixture.buildInput().steps,
          {
            type: "await_run_status",
            targetRunIndex: 1,
            status: "completed",
            waitForTurnItemType: "assistant_message",
          },
        ],
      }),
      driver: {
        ...driver,
        // The app-server remains open while the WAV finishes downloading after the turn.
        transcriptEntriesThroughLabel: "turn/completed",
        assertOutput: (result) => {
          const projection = projectionFor(result, fixture.name);
          const replies = projection.messages.filter((message) => message.role === "assistant");
          assert.lengthOf(replies, 1);
          const message = replies[0]!;
          assert.lengthOf(message.attachments, 1);
          const attachment = message.attachments[0]!;
          assert.equal(attachment.mimeType, "audio/wav");
          assert.include(message.text, `![${attachment.name}](<`);
          assert.include(message.text, `${attachment.id}.wav>)`);
          const visible = projection.visibleTurnItems
            .map(({ item }) => item)
            .filter((item) => item.type === "assistant_message");
          assert.lengthOf(visible, 1);
          assert.equal(visible[0]?.text, message.text);
          assert.isEmpty(visible[0]?.attachments ?? []);
          assert.notInclude(JSON.stringify(projection), "?sig=private");
        },
      },
      harness: CodexOrchestratorReplayHarness,
      materializeWorkspace: (transcript, workspace) =>
        Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      // Replace the simple fixture's text reply with the recorded Sound call in the same turn.
      transformTranscript: (transcript) => ({
        ...transcript,
        entries: transcript.entries.flatMap((entry): ProviderReplayTranscript["entries"] => {
          if (
            entry.type !== "emit_inbound" ||
            !Predicate.isObject(entry.frame) ||
            !Predicate.isObject(entry.frame.params)
          )
            return [entry];
          if (entry.label === "item/agentMessage/delta") return [];
          const params = { ...entry.frame.params };
          if (entry.label === "turn/completed" && Predicate.isObject(params.turn)) {
            params.turn = { ...params.turn, items: [] };
          } else if (Predicate.isObject(params.item) && params.item.type === "agentMessage") {
            params.item =
              entry.label === "item/started"
                ? { ...soundWire.item, status: "inProgress", result: null }
                : soundWire.item;
          } else {
            return [entry];
          }
          return [{ ...entry, frame: { ...entry.frame, params } }];
        }),
      }),
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, () =>
        Promise.resolve(new Response(Buffer.from(soundWire.wavHex, "hex"))),
      ),
      Effect.provide(NodeCrypto.layerSecureRandom),
    );
  });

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
