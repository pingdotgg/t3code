import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  NodeId,
  ProviderSessionId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import {
  at,
  makeFakePiAdapter,
  makeSessionTreeFake,
  piRef,
  sessionMessage,
} from "./fakePi.testkit.ts";

const layerTest = AdapterHarness.testLayer();

it.effect.each([
  "earlier checkpoint",
  "last checkpoint",
  "uncaptured handoff",
  "command-only handoff",
  "legacy turns",
  "checkpoint inherited by a prior fork",
  "repeated rollback after a handoff",
  "handoff prompt left in the source",
  "a checkpoint recorded before upgrading, followed by a session switch",
  "switch timed out after attaching",
] as const)("restores exactly the retained Pi history for %s", (scenario) =>
  Effect.gen(function* () {
    const repro =
      scenario === "a checkpoint recorded before upgrading, followed by a session switch";
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const [oldFile, currentFile, previousForkFile, forkedFile] = [
      `${dir}/old.jsonl`,
      `${dir}/current.jsonl`,
      `${dir}/previous-fork.jsonl`,
      `${dir}/forked.jsonl`,
    ];
    const oldEntries = [
      sessionMessage("u1", null, "user", 10),
      sessionMessage("a1", "u1", "assistant", 15),
      sessionMessage("u2", "a1", "user", 30),
      sessionMessage("steer", "u2", "user", 33),
      sessionMessage("a2", "steer", "assistant", 35),
    ];
    const inherited = scenario === "checkpoint inherited by a prior fork";
    const handoffEntry = sessionMessage("u3", inherited ? "a2" : null, "user", 50);
    const newEntries =
      scenario === "command-only handoff"
        ? []
        : inherited
          ? [...oldEntries, handoffEntry]
          : [handoffEntry];
    const repeated = scenario === "repeated rollback after a handoff";
    const oldSuffix = repeated || scenario === "handoff prompt left in the source";
    const switchApplied =
      scenario === "switch timed out after attaching" ? yield* Deferred.make<void>() : undefined;

    const tree = yield* makeSessionTreeFake({
      initialFile: currentFile,
      forkFile: forkedFile,
      header: { cwd: process.cwd() },
      initialSessions: [
        [
          oldFile,
          oldSuffix ? [...oldEntries, sessionMessage("discarded", "a2", "user", 45)] : oldEntries,
        ],
        [currentFile, newEntries],
        ...(repeated
          ? ([[previousForkFile, [...oldEntries, sessionMessage("u3", "a2", "user", 50)]]] as const)
          : []),
      ],
      ...(switchApplied === undefined ? {} : { hangSwitch: switchApplied }),
    });
    const harness = yield* AdapterHarness.open(yield* makeFakePiAdapter(tree.fake), {
      threadId: ThreadId.make("pi-rollback"),
      providerSessionId: ProviderSessionId.make("pi-rollback"),
      model: "default",
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: process.cwd() },
    });
    const thread = yield* harness.ensureThread();
    const providerThread = thread.currentProviderThread();
    const turns = (repeated ? [1, 2, 3, 4] : [1, 2, 3]).map(
      (ordinal): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef:
          ordinal === 3 && scenario === "command-only handoff"
            ? null
            : ordinal === 3 && (scenario === "uncaptured handoff" || repro)
              ? piRef("uncaptured", "weak")
              : piRef(`u${ordinal}`),
        ...(scenario === "legacy turns" || (repro && ordinal < 3)
          ? {}
          : {
              nativeThreadRef: piRef(
                ordinal < 3 ? oldFile : ordinal === 3 && repeated ? previousForkFile : currentFile,
              ),
            }),
        ordinal,
        status: "completed",
        startedAt: at(ordinal * 20 - 10),
        completedAt: at(ordinal * 20),
      }),
    );
    const shouldFork = scenario === "earlier checkpoint" || scenario === "legacy turns";
    const target = turns[shouldFork ? 0 : 1]!;
    const rollback = thread.rollback(
      {
        type: "provider_turn",
        checkpointId: CheckpointId.make("checkpoint"),
        appRunOrdinal: target.ordinal,
        providerTurn: target,
      },
      turns,
    );
    const recorded = () => tree.sessionRequests.map(({ type, file }) => ({ type, file }));
    if (switchApplied !== undefined) {
      const attempt = yield* rollback.pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(switchApplied);
      assert.equal(tree.liveFile(), oldFile);
      yield* TestClock.adjust("61 seconds");
      assert.equal((yield* Fiber.join(attempt))._tag, "Failure");
      yield* harness.awaitStreamExit();
      assert.include(["error", "stopped"], harness.session.providerSession.status);
      assert.deepEqual(recorded(), [{ type: "switch_session", file: oldFile }]);
      return;
    }
    if (repro) {
      assert.equal((yield* rollback.pipe(Effect.result))._tag, "Success");
      assert.deepEqual(
        tree.sessions.get(tree.liveFile())?.map(({ id }) => id),
        ["u1", "a1", "u2", "steer", "a2"],
      );
      return;
    }
    const restored = yield* rollback;
    assert.equal(
      restored.providerThread.nativeThreadRef?.nativeId,
      shouldFork || inherited || oldSuffix ? forkedFile : oldFile,
    );
    assert.equal(
      restored.providerThread.nativeConversationHeadRef?.nativeId,
      shouldFork ? "a1" : "a2",
    );
    assert.deepEqual(
      tree.sessions.get(tree.liveFile())?.map(({ id }) => id),
      shouldFork ? ["u1", "a1"] : ["u1", "a1", "u2", "steer", "a2"],
    );
    assert.deepEqual(
      recorded(),
      inherited
        ? [{ type: "fork", file: currentFile }]
        : [
            { type: "switch_session", file: repeated ? previousForkFile : oldFile },
            ...(shouldFork || oldSuffix
              ? [{ type: "fork", file: repeated ? previousForkFile : oldFile }]
              : []),
          ],
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("rolls back a session whose full Pi listing is too large to read over RPC", () =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const [currentFile, forkedFile] = [`${dir}/current.jsonl`, `${dir}/forked.jsonl`];
    const tree = yield* makeSessionTreeFake({
      initialFile: currentFile,
      forkFile: forkedFile,
      header: { cwd: process.cwd() },
      initialSessions: [
        [
          currentFile,
          [
            sessionMessage("u1", null, "user", 10),
            sessionMessage("a1", "u1", "assistant", 15),
            sessionMessage("u2", "a1", "user", 30),
            sessionMessage("a2", "u2", "assistant", 35),
          ],
        ],
      ],
      persistFork: true,
      oversizedFullListing: true,
    });
    const harness = yield* AdapterHarness.open(yield* makeFakePiAdapter(tree.fake), {
      threadId: ThreadId.make("pi-rollback-large"),
      providerSessionId: ProviderSessionId.make("pi-rollback-large"),
      model: "default",
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: process.cwd() },
    });
    const thread = yield* harness.ensureThread();
    const providerThread = thread.currentProviderThread();
    const turns = [1, 2].map((ordinal): OrchestrationV2ProviderTurn => ({
      id: ProviderTurnId.make(`turn-${ordinal}`),
      providerThreadId: providerThread.id,
      nodeId: NodeId.make(`node-${ordinal}`),
      runAttemptId: null,
      nativeTurnRef: piRef(`u${ordinal}`),
      ordinal,
      status: "completed",
      startedAt: at(ordinal * 20 - 10),
      completedAt: at(ordinal * 20),
    }));
    const restored = yield* thread.rollback(
      {
        type: "provider_turn",
        checkpointId: CheckpointId.make("checkpoint"),
        appRunOrdinal: 1,
        providerTurn: turns[0]!,
      },
      turns,
    );
    assert.equal(restored.providerThread.nativeThreadRef?.nativeId, forkedFile);
    assert.equal(restored.providerThread.nativeConversationHeadRef?.nativeId, "a1");
    assert.deepEqual(
      tree.sessions.get(tree.liveFile())?.map(({ id }) => id),
      ["u1", "a1"],
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
