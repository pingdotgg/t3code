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

const record = (value: unknown): Record<string, unknown> =>
  Predicate.isObject(value) ? { ...value } : {};

/**
 * Ends the recorded child the way Codex ended the child of an archived parent in a live run: no
 * turn/completed and no "completed" activity arrive, the child thread unloads and closes, and the
 * app-server keeps running.
 */
const closeChildWithoutCompletion = (
  transcript: ProviderReplayTranscript,
): ProviderReplayTranscript => {
  const inbound = transcript.entries.map((entry) => {
    const frame = record(entry.type === "emit_inbound" ? entry.frame : undefined);
    const params = record(frame.params);
    return { method: frame.method, threadId: params.threadId, item: record(params.item) };
  });
  const threadId = inbound.find(({ item }) => item.type === "subAgentActivity")?.item.agentThreadId;
  const closure = [
    { method: "thread/status/changed", params: { threadId, status: { type: "notLoaded" } } },
    { method: "thread/closed", params: { threadId } },
  ];
  return {
    ...transcript,
    entries: [
      ...transcript.entries.filter(
        (entry, index) =>
          entry.type !== "runtime_exit" &&
          !(inbound[index]!.method === "turn/completed" && inbound[index]!.threadId === threadId) &&
          !(
            inbound[index]!.item.type === "subAgentActivity" &&
            inbound[index]!.item.kind === "completed"
          ),
      ),
      ...closure.map((frame) => ({ type: "emit_inbound" as const, label: frame.method, frame })),
    ],
  };
};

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

  it.effect("ends a native child whose thread Codex closes without completing its turn", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("subagent_v2")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        // The closure follows the parent's completion, so thread idle does not cover it. The
        // parent's item is the last record the closure persists.
        buildInput: () => ({
          steps: [
            ...fixture.buildInput().steps,
            {
              type: "await_run_status",
              targetRunIndex: 1,
              status: "completed",
              waitForTurnItemType: "subagent",
              waitForTurnItemStatus: "interrupted",
            },
          ],
        }),
        driver: { ...driver, assertOutput: () => undefined },
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        transformTranscript: closeChildWithoutCompletion,
      });
      const parent = [...result.projections.values()].find(
        (projection) => projection.subagents.length > 0,
      )!;
      const subagent = parent.subagents[0]!;
      const child = result.projections.get(subagent.childThreadId!)!;
      assert.deepEqual(
        parent.runs.map((run) => run.status),
        ["completed"],
      );
      assert.equal(subagent.status, "interrupted");
      assert.equal(subagent.result, "Hello.");
      assert.equal(child.providerTurns[0]?.status, "interrupted");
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
