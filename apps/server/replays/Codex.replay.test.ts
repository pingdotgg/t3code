import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Tracer from "effect/Tracer";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import type { ProviderReplayTranscript } from "@t3tools/contracts";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import { CodexOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  readReplayFixtureTranscript,
  runReplayFixture,
} from "../testkit/ProviderReplayFixtures.ts";
import { projectionFor } from "../testkit/fixtures/shared.ts";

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

  it.effect("projects the model from a native Codex child start", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("subagent_v2")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const model = "gpt-6.2-astra";
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        // This older recording omits the launch model. Add it on the completed start item.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.map((entry) => {
            if (entry.type !== "emit_inbound" || !Predicate.isObject(entry.frame)) return entry;
            const { method, params } = entry.frame;
            if (method !== "item/completed" || !Predicate.isObject(params)) return entry;
            const { item } = params;
            if (
              !Predicate.isObject(item) ||
              item.type !== "subAgentActivity" ||
              item.kind !== "started"
            )
              return entry;
            return {
              ...entry,
              frame: { ...entry.frame, params: { ...params, item: { ...item, model } } },
            };
          }),
        }),
      });
      const subagent = projectionFor(result, fixture.name).subagents[0]!;
      const child = result.shellSnapshot.threads.find(
        (thread) => thread.id === subagent.childThreadId,
      );
      assert.equal(subagent.model, model);
      assert.equal(child?.modelSelection.model, model);
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );

  it.effect("recovers an omitted Codex launch model from recorded thread metadata", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("subagent_v2")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const metadata = yield* readReplayFixtureTranscript(
        new URL("../testkit/fixtures/thread_rollback/codex_transcript.ndjson", import.meta.url),
      );
      const request = metadata.entries.find(
        (entry) => entry.type === "expect_outbound" && entry.label === "thread/read",
      );
      const response = metadata.entries.find(
        (entry) => entry.type === "emit_inbound" && entry.label === "thread/read",
      );
      if (request?.type !== "expect_outbound" || response?.type !== "emit_inbound") {
        return yield* Effect.die("Missing recorded thread/read exchange.");
      }
      const requestFrame = request.frame;
      const responseFrame = response.frame;
      if (
        !Predicate.isObject(requestFrame) ||
        !Predicate.isObject(responseFrame) ||
        requestFrame.id !== responseFrame.id
      ) {
        return yield* Effect.die("Mismatched recorded thread/read exchange.");
      }
      const requestParams = requestFrame.params;
      const responseResult = responseFrame.result;
      if (!Predicate.isObject(requestParams) || !Predicate.isObject(responseResult)) {
        return yield* Effect.die("Missing recorded thread/read payloads.");
      }
      const responseThread = responseResult.thread;
      if (!Predicate.isObject(responseThread)) return yield* Effect.die("Missing recorded thread.");

      yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver: {
          ...driver,
          assertOutput: (result, transcript) => {
            const subagent = projectionFor(result, transcript.scenario).subagents[0]!;
            assert.equal(subagent.model, "gpt-6-luna");
          },
        },
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.flatMap((entry) => {
            if (entry.type !== "emit_inbound" || !Predicate.isObject(entry.frame)) return [entry];
            const { method, params } = entry.frame;
            if (method !== "item/started" || !Predicate.isObject(params)) return [entry];
            const { item } = params;
            if (
              !Predicate.isObject(item) ||
              item.type !== "subAgentActivity" ||
              item.kind !== "started" ||
              typeof item.agentThreadId !== "string"
            )
              return [entry];

            assert.notProperty(item, "model");
            // Rebind the recorded exchange to the child and to the request after turn/start (6).
            const id = 7;
            const threadId = item.agentThreadId;
            return [
              entry,
              {
                ...request,
                frame: { ...requestFrame, id, params: { ...requestParams, threadId } },
              },
              {
                ...response,
                frame: {
                  ...responseFrame,
                  id,
                  result: { ...responseResult, thread: { ...responseThread, id: threadId } },
                },
              },
            ];
          }),
        }),
      });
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
