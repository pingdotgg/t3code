import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import {
  isNetworkOutageFailure,
  makeSweep,
  NETWORK_RECOVERY_WINDOW_MS,
  nextResumeAtMs,
} from "./NetworkOutageRecovery.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const failure = (
  message: string,
  failureClass: OrchestrationV2ProviderFailure["class"] = "provider_error",
): OrchestrationV2ProviderFailure => ({
  class: failureClass,
  message,
  code: null,
  retryable: null,
});

describe("isNetworkOutageFailure", () => {
  it("matches what Claude Code and Codex report while the host is offline", () => {
    for (const message of [
      // gerrit-pc, 2026-12-03 00:01 CET, Wi-Fi gone.
      "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
      "API Error: Connection error.",
      "request to https://api.anthropic.com/v1/messages failed, reason: getaddrinfo EAI_AGAIN api.anthropic.com",
      "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
      "connect ECONNREFUSED 127.0.0.1:443",
      "TypeError: fetch failed",
    ])
      assert.isTrue(isNetworkOutageFailure(failure(message)), message);
  });

  it("leaves API refusals and other failures alone", () => {
    for (const message of [
      "Claude API is overloaded (529). Try again shortly.",
      "API Error: 400 prompt is too long",
      "The provider event stream closed unexpectedly. Retry the turn; if it keeps failing, check the provider and server logs.",
    ])
      assert.isFalse(isNetworkOutageFailure(failure(message)), message);
    assert.isFalse(isNetworkOutageFailure(failure("fetch failed", "usage_limit")));
  });
});

it("backs off a thread whose resumed turn fails offline again, and forgets it after an hour", () => {
  assert.equal(nextResumeAtMs(undefined, 1_000), 1_000);
  assert.equal(nextResumeAtMs({ attempts: 1, lastResumeAtMs: 0 }, 1_000), 60_000);
  assert.equal(nextResumeAtMs({ attempts: 3, lastResumeAtMs: 0 }, 1_000), 240_000);
  assert.equal(nextResumeAtMs({ attempts: 20, lastResumeAtMs: 0 }, 1_000), 30 * 60_000);
  assert.equal(nextResumeAtMs({ attempts: 20, lastResumeAtMs: 0 }, 3_600_000), 3_600_000);
});

const threadId = ThreadId.make("thread:network");
const projectId = ProjectId.make("project:network");

const candidateFor = (ordinal: number): ProjectionStore.ProjectionNetworkRecoveryCandidate => {
  const runId = RunId.make(`run:network:${ordinal}`);
  const at = DateTime.makeUnsafe("2026-12-02T23:01:00.000Z");
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:network:${ordinal}`),
    rootNodeId: NodeId.make(`node:network:${ordinal}`),
    activeAttemptId: null,
    status: "failed",
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  };
  return {
    threadId,
    projectId,
    runId,
    run,
    failure: failure(
      "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
    ),
    snoozedUntil: null,
  };
};

it.effect("waits for the internet, resumes once it is back, and backs off a repeat", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-12-02T23:05:00.000Z");
    yield* TestClock.setTime(startMs);
    const candidates = yield* Ref.make([candidateFor(1)]);
    const online = yield* Ref.make(false);
    const probes = yield* Ref.make(0);
    const sinceSeen = yield* Ref.make<number | null>(null);
    const dispatched =
      yield* Queue.unbounded<
        Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0]
      >();
    const layer = Layer.mergeAll(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getNetworkRecoveryCandidates: (since) =>
          Ref.set(sinceSeen, DateTime.toEpochMillis(since)).pipe(
            Effect.andThen(Ref.get(candidates)),
          ),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        dispatch: (command) =>
          Queue.offer(dispatched, command).pipe(
            Effect.andThen(Ref.set(candidates, [])),
            Effect.as({ sequence: 0 } as never),
          ),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          continueThreadsAfterServerUpdate: true,
        }),
        streamChanges: Stream.never,
      }),
    );
    yield* Effect.gen(function* () {
      const sweep = yield* makeSweep(
        Ref.update(probes, (count) => count + 1).pipe(Effect.andThen(Ref.get(online))),
      );
      yield* sweep();
      assert.equal(yield* Ref.get(probes), 1);
      assert.equal(yield* Ref.get(sinceSeen), startMs - NETWORK_RECOVERY_WINDOW_MS);
      assert.equal(yield* Queue.size(dispatched), 0);
      // Offline: the next probe waits for the probe interval.
      yield* TestClock.adjust("10 seconds");
      yield* sweep();
      assert.equal(yield* Ref.get(probes), 1);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(online, true);
      yield* sweep();
      const command = yield* Queue.take(dispatched);
      assert.equal(command.type, "message.dispatch");
      if (command.type !== "message.dispatch") return;
      assert.equal(command.commandId, "command:network-resume:run:network:1");
      assert.equal(command.dispatchMode.type, "start_immediately");
      assert.equal(command.modelSelection?.model, "claude-opus-5-5");
      // The resumed turn failed offline again although the probe got through: wait a minute.
      yield* Ref.set(candidates, [candidateFor(2)]);
      yield* sweep();
      assert.equal(yield* Queue.size(dispatched), 0);
      yield* TestClock.adjust("60 seconds");
      yield* sweep();
      assert.equal(
        (yield* Queue.take(dispatched)).commandId,
        "command:network-resume:run:network:2",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("leaves threads alone when continuing cut-short turns is switched off", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-02T23:05:00.000Z"));
    const probes = yield* Ref.make(0);
    const layer = Layer.mergeAll(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getNetworkRecoveryCandidates: () => Effect.succeed([candidateFor(1)]),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        dispatch: () => Effect.die("must not resume"),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          continueThreadsAfterServerUpdate: false,
        }),
        streamChanges: Stream.never,
      }),
    );
    yield* Effect.gen(function* () {
      const sweep = yield* makeSweep(
        Ref.update(probes, (count) => count + 1).pipe(Effect.as(true)),
      );
      yield* sweep();
      assert.equal(yield* Ref.get(probes), 0);
    }).pipe(Effect.provide(layer));
  }),
);
