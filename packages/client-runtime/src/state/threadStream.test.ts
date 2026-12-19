import {
  EnvironmentId,
  EventId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import {
  applyThreadHistoryPage,
  applyThreadStreamItem,
  initialThreadStreamState,
} from "./threadStream.ts";
import { makeEnvironmentThreadState } from "./environmentThreads.ts";

const LATER = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
const MESSAGE_ID = MessageId.make("msg-stream-delta");
const ITEM_ID = TurnItemId.make("item-stream-delta");
const RUN_ID = RunId.make("run-stream-delta");

function streamingProjection(text: string, streaming = true): OrchestrationV2ThreadProjection {
  const message: OrchestrationV2ConversationMessage = {
    id: MESSAGE_ID,
    threadId: v2ThreadId,
    runId: RUN_ID,
    nodeId: null,
    role: "assistant",
    text,
    attachments: [],
    streaming,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  const item: OrchestrationV2TurnItem = {
    id: ITEM_ID,
    type: "assistant_message",
    threadId: v2ThreadId,
    runId: RUN_ID,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: streaming ? "running" : "completed",
    title: null,
    startedAt: v2Now,
    completedAt: streaming ? null : LATER,
    updatedAt: v2Now,
    messageId: MESSAGE_ID,
    text,
    streaming,
  };
  return {
    ...v2Projection,
    messages: [message],
    turnItems: [item],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: v2ThreadId,
        sourceItemId: ITEM_ID,
        item,
      },
    ],
  };
}

describe("applyThreadStreamItem text-delta", () => {
  it("keeps a cancelled secret cancelled when an older page arrives after its update", () => {
    const pending: OrchestrationV2TurnItem = {
      id: TurnItemId.make("old-secret"),
      type: "secret_request",
      threadId: v2ThreadId,
      runId: RunId.make("old-run"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "waiting",
      title: "API key",
      label: "API key",
      reason: "Connect",
      secretStatus: "pending",
      startedAt: v2Now,
      completedAt: null,
      updatedAt: v2Now,
    };
    const run = {
      id: pending.runId!,
      threadId: v2ThreadId,
      ordinal: 1,
      providerInstanceId: v2Projection.thread.providerInstanceId,
      modelSelection: v2Projection.thread.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("old-message"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running" as const,
      requestedAt: v2Now,
      startedAt: v2Now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const seeded = applyThreadStreamItem(initialThreadStreamState, {
      kind: "snapshot",
      snapshotSequence: 10,
      historyCursor: "cursor-1",
      hasMoreHistory: true,
      latestLocalTurnOrdinal: 1,
      projection: { ...streamingProjection("Recent"), runs: [run] },
    });
    const stopped = applyThreadStreamItem(seeded, {
      kind: "event",
      sequence: 11,
      event: {
        id: EventId.make("cancel-old-run"),
        type: "run.updated",
        threadId: v2ThreadId,
        occurredAt: LATER,
        payload: { ...run, status: "cancelled", completedAt: LATER },
      },
    });
    const cancelled = applyThreadStreamItem(stopped, {
      kind: "event",
      sequence: 12,
      event: {
        id: EventId.make("cancel-old-secret"),
        type: "turn-item.updated",
        threadId: v2ThreadId,
        occurredAt: LATER,
        payload: {
          ...pending,
          status: "cancelled",
          secretStatus: "cancelled",
          completedAt: LATER,
          updatedAt: LATER,
        },
      },
    });
    expect(cancelled.projection?.visibleTurnItems.map((row) => row.sourceItemId)).toEqual([
      ITEM_ID,
    ]);
    const paged = applyThreadHistoryPage(cancelled, "cursor-1", {
      snapshotSequence: 10,
      items: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: pending.id,
          item: pending,
        },
      ],
      nextCursor: null,
      hasMoreHistory: false,
    });
    expect(paged.projection?.visibleTurnItems.map((row) => row.sourceItemId)).toEqual([
      pending.id,
      ITEM_ID,
    ]);
    expect(
      paged.projection?.visibleTurnItems.find((row) => row.sourceItemId === pending.id)?.item,
    ).toMatchObject({ secretStatus: "cancelled" });
  });

  it("applies matching text-deltas and leaves state intact on mismatch", () => {
    const seeded = applyThreadStreamItem(initialThreadStreamState, {
      kind: "snapshot",
      snapshotSequence: 10,
      projection: streamingProjection("Hel"),
    });
    const updated = applyThreadStreamItem(seeded, {
      kind: "text-delta",
      sequence: 11,
      target: "message",
      id: MESSAGE_ID,
      mirrorItemId: ITEM_ID,
      offset: 3,
      chunk: "lo",
      occurredAt: LATER,
    });
    expect(updated.sequence).toBe(11);
    expect(updated.projection?.messages[0]?.text).toBe("Hello");
    expect(updated.projection?.turnItems[0]).toMatchObject({ text: "Hello" });

    // Mismatched offset must not corrupt text or advance sequence.
    const mismatched = applyThreadStreamItem(updated, {
      kind: "text-delta",
      sequence: 12,
      target: "message",
      id: MESSAGE_ID,
      mirrorItemId: ITEM_ID,
      offset: 99,
      chunk: "!",
      occurredAt: LATER,
    });
    expect(mismatched).toBe(updated);
  });

  it("restores pruned messages via applyThreadHistoryPage without overwriting live records", () => {
    const seeded = applyThreadStreamItem(initialThreadStreamState, {
      kind: "snapshot",
      snapshotSequence: 10,
      historyCursor: "cursor-1",
      hasMoreHistory: true,
      projection: streamingProjection("Live final", false),
    });
    const earlierId = MessageId.make("msg-earlier");
    const earlierItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-earlier"),
      type: "assistant_message",
      threadId: v2ThreadId,
      runId: RUN_ID,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: v2Now,
      completedAt: v2Now,
      updatedAt: v2Now,
      messageId: earlierId,
      text: "Earlier pruned reply",
      streaming: false,
    };
    const duplicateLiveItem: OrchestrationV2TurnItem = {
      ...earlierItem,
      id: ITEM_ID,
      ordinal: 1,
      messageId: MESSAGE_ID,
      text: "Stale page copy",
    };

    const paged = applyThreadHistoryPage(seeded, "cursor-1", {
      snapshotSequence: 10,
      items: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: earlierItem.id,
          item: earlierItem,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: duplicateLiveItem.id,
          item: duplicateLiveItem,
        },
      ],
      nextCursor: null,
      hasMoreHistory: false,
    });

    expect(paged.projection?.messages.map((message) => [message.id, message.text])).toEqual([
      [earlierId, "Earlier pruned reply"],
      [MESSAGE_ID, "Live final"],
    ]);
  });
});

describe("makeEnvironmentThreadState text-delta resync", () => {
  const TARGET = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("env-text-delta"),
    label: "Delta test",
    httpBaseUrl: "https://delta.example.test",
    wsBaseUrl: "wss://delta.example.test",
  });
  const CONFIG = {
    availableEditors: [],
    issues: [],
    keybindings: [],
    keybindingsConfigPath: "",
    observability: null,
    providers: [],
    settings: {},
  } as unknown as ServerConfig;

  const makeDeltaHarness = (
    streamFor: (
      attempt: number,
      input: OrchestrationV2SubscribeThreadInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem>,
    options?: {
      readonly initialText?: string;
      readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
      readonly initialConfig?: (call: number) => Effect.Effect<ServerConfig>;
      readonly onObserved?: (value: EnvironmentThreadState) => Effect.Effect<void>;
    },
  ) =>
    Effect.gen(function* () {
      const inputs: Array<OrchestrationV2SubscribeThreadInput> = [];
      const observedStatuses: Array<EnvironmentThreadState["status"]> = [];
      const statusesAtSubscribe: Array<EnvironmentThreadState["status"]> = [];
      const observerStarted = yield* Deferred.make<void>();
      const subscriptionCount = yield* SubscriptionRef.make(0);
      let attempt = 0;
      let initialConfigCall = 0;
      let stateRef: SubscriptionRef.SubscriptionRef<EnvironmentThreadState> | undefined;

      const makeSession = (): RpcSession => {
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (
            input: OrchestrationV2SubscribeThreadInput,
          ) => {
            inputs.push(input);
            const currentAttempt = ++attempt;
            return Stream.unwrap(
              Deferred.await(observerStarted).pipe(
                Effect.andThen(
                  stateRef === undefined
                    ? Effect.void
                    : SubscriptionRef.get(stateRef).pipe(
                        Effect.tap((current) =>
                          Effect.sync(() => {
                            statusesAtSubscribe.push(current.status);
                          }),
                        ),
                      ),
                ),
                Effect.andThen(SubscriptionRef.set(subscriptionCount, currentAttempt)),
                Effect.as(streamFor(currentAttempt, input)),
              ),
            );
          },
        } as unknown as WsRpcProtocolClient;
        return {
          client,
          initialConfig: Effect.suspend(() => {
            const call = ++initialConfigCall;
            return options?.initialConfig?.(call) ?? Effect.succeed(CONFIG);
          }),
          subscribeServerConfig: () => Stream.empty,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          awaitingReply: Effect.succeed(false),
          closed: Effect.never,
        };
      };

      const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
      });
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
        Option.some(makeSession()),
      );
      const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.none(),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });

      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () =>
          Effect.succeedSome({
            snapshotSequence: 10,
            projection: streamingProjection(options?.initialText ?? "Hel"),
          }),
        saveThread: () => Effect.void,
        saveThreadIfNewer: () => Effect.succeed(false),
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });

      const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
        load: () => Effect.succeed({ _tag: "unavailable" }),
      });

      const threadState = yield* makeEnvironmentThreadState(v2ThreadId, options?.resumeCache).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
      );
      stateRef = threadState;

      yield* SubscriptionRef.changes(threadState).pipe(
        Stream.tap(() => Deferred.succeed(observerStarted, undefined)),
        Stream.runForEach((value) =>
          Effect.sync(() => {
            observedStatuses.push(value.status);
          }).pipe(Effect.andThen(options?.onObserved?.(value) ?? Effect.void)),
        ),
        Effect.forkScoped,
      );

      const waitForState = (predicate: (value: EnvironmentThreadState) => boolean) =>
        SubscriptionRef.changes(threadState).pipe(
          Stream.filter(predicate),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      const waitForSubscription = (count: number) =>
        SubscriptionRef.changes(subscriptionCount).pipe(
          Stream.filter((value) => value >= count),
          Stream.runHead,
        );

      const replaceSession = SubscriptionRef.set(activeSession, Option.some(makeSession()));

      return {
        inputs,
        observedStatuses,
        statusesAtSubscribe,
        subscriptionCount,
        threadState,
        waitForState,
        waitForSubscription,
        replaceSession,
      };
    });

  it.effect("opts into acceptTextDeltas and forces a snapshot resync on offset mismatch", () =>
    Effect.gen(function* () {
      const firstStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const harness = yield* makeDeltaHarness((attempt) =>
        Stream.fromQueue(attempt === 1 ? firstStream : secondStream),
      );

      // First attempt resumes from cached seq 10, receives synchronized + valid text-delta.
      yield* Queue.offerAll(firstStream, [
        { kind: "synchronized" },
        {
          kind: "text-delta",
          sequence: 11,
          target: "message",
          id: MESSAGE_ID,
          mirrorItemId: ITEM_ID,
          offset: 3,
          chunk: "lo",
          occurredAt: LATER,
        },
      ]);

      const afterValid = yield* harness.waitForState(
        (value) => value.sequence === 11 && value.status === "live",
      );
      expect(harness.inputs[0]).toMatchObject({
        threadId: v2ThreadId,
        afterSequence: 10,
        acceptTextDeltas: true,
      });
      expect(Option.getOrNull(afterValid.data)?.messages[0]?.text).toBe("Hello");
      expect(Option.getOrNull(afterValid.data)?.turnItems[0]).toMatchObject({ text: "Hello" });

      // Send a mismatched offset delta: must NOT corrupt "Hello", must force a snapshot resubscribe.
      yield* Queue.offer(firstStream, {
        kind: "text-delta",
        sequence: 12,
        target: "message",
        id: MESSAGE_ID,
        mirrorItemId: ITEM_ID,
        offset: 99,
        chunk: "CORRUPT",
        occurredAt: LATER,
      });

      yield* harness.waitForSubscription(2);
      expect(harness.inputs).toHaveLength(2);
      expect(harness.inputs[1]).toMatchObject({ threadId: v2ThreadId, acceptTextDeltas: true });
      expect("afterSequence" in harness.inputs[1]!).toBe(false);

      const beforeHeal = yield* SubscriptionRef.get(harness.threadState);
      expect(Option.getOrNull(beforeHeal.data)?.messages[0]?.text).toBe("Hello");
      expect(beforeHeal.sequence).toBe(11);

      // Authoritative snapshot heals the thread cleanly back to live.
      yield* Queue.offerAll(secondStream, [
        {
          kind: "snapshot",
          snapshotSequence: 15,
          projection: streamingProjection("Hello recovered!", false),
        },
        { kind: "synchronized" },
      ]);

      const healed = yield* harness.waitForState(
        (value) => value.sequence === 15 && value.status === "live",
      );
      expect(Option.getOrNull(healed.data)?.messages[0]?.text).toBe("Hello recovered!");
      expect(Option.getOrNull(healed.data)?.turnItems[0]).toMatchObject({
        text: "Hello recovered!",
        streaming: false,
        status: "completed",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a failed catch-up replay batch in synchronizing without flickering live before repair",
    () =>
      Effect.gen(function* () {
        const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const observedBatch = yield* Deferred.make<void>();
        const harness = yield* makeDeltaHarness(
          (attempt) => {
            if (attempt === 1) {
              // Single replay chunk: valid prefix + mismatched delta + synchronized marker.
              return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
                {
                  kind: "text-delta",
                  sequence: 11,
                  target: "message",
                  id: MESSAGE_ID,
                  mirrorItemId: ITEM_ID,
                  offset: 3,
                  chunk: "lo",
                  occurredAt: LATER,
                },
                {
                  kind: "text-delta",
                  sequence: 12,
                  target: "message",
                  id: MESSAGE_ID,
                  mirrorItemId: ITEM_ID,
                  offset: 99,
                  chunk: "CORRUPT",
                  occurredAt: LATER,
                },
                { kind: "synchronized" },
              ]);
            }
            return Stream.fromQueue(secondStream);
          },
          {
            onObserved: (value) =>
              value.sequence === 11 && value.status === "synchronizing"
                ? Deferred.succeed(observedBatch, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        );

        yield* harness.waitForSubscription(2);
        yield* Deferred.await(observedBatch);
        expect(harness.inputs).toHaveLength(2);
        expect(harness.inputs[0]).toMatchObject({ afterSequence: 10, acceptTextDeltas: true });
        expect("afterSequence" in harness.inputs[1]!).toBe(false);
        expect(harness.observedStatuses).not.toContain("live");

        const beforeRepair = yield* SubscriptionRef.get(harness.threadState);
        expect(beforeRepair.status).toBe("synchronizing");
        expect(beforeRepair.sequence).toBe(11);
        expect(Option.getOrNull(beforeRepair.data)?.messages[0]?.text).toBe("Hello");

        yield* Queue.offerAll(secondStream, [
          {
            kind: "snapshot",
            snapshotSequence: 15,
            projection: streamingProjection("Hello repaired!", false),
          },
          { kind: "synchronized" },
        ]);

        const repaired = yield* harness.waitForState(
          (value) => value.sequence === 15 && value.status === "live",
        );
        expect(Option.getOrNull(repaired.data)?.messages[0]?.text).toBe("Hello repaired!");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to non-delta subscriptions and backs off on repeated delta mismatches",
    () =>
      Effect.gen(function* () {
        const fourthStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const badDelta = (sequence: number): OrchestrationV2ThreadStreamItem => ({
          kind: "text-delta",
          sequence,
          target: "message",
          id: MESSAGE_ID,
          mirrorItemId: ITEM_ID,
          offset: 99,
          chunk: "CORRUPT",
          occurredAt: LATER,
        });

        const harness = yield* makeDeltaHarness((attempt) => {
          if (attempt === 1) {
            return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
              badDelta(11),
              { kind: "synchronized" },
            ]);
          }
          if (attempt === 2) {
            return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
              {
                kind: "snapshot",
                snapshotSequence: 12,
                projection: streamingProjection("Hel"),
              },
              badDelta(13),
              { kind: "synchronized" },
            ]);
          }
          if (attempt === 3) {
            // Simulate a non-compliant server still emitting a mismatched delta after opt-out.
            return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
              {
                kind: "snapshot",
                snapshotSequence: 14,
                projection: streamingProjection("Hel"),
              },
              badDelta(15),
              { kind: "synchronized" },
            ]);
          }
          return Stream.fromQueue(fourthStream);
        });

        // Mismatch #1 retries once with deltas; mismatch #2 immediately falls back to full events.
        yield* harness.waitForSubscription(3);
        expect(harness.inputs[0]).toMatchObject({ afterSequence: 10, acceptTextDeltas: true });
        expect(harness.inputs[1]).toMatchObject({ acceptTextDeltas: true });
        expect("afterSequence" in harness.inputs[1]!).toBe(false);
        expect("afterSequence" in harness.inputs[2]!).toBe(false);
        expect("acceptTextDeltas" in harness.inputs[2]!).toBe(false);

        // Mismatch #3 (after opt-out) backs off instead of spinning tightly.
        const errored = yield* harness.waitForState((value) => Option.isSome(value.error));
        expect(errored.status).toBe("cached");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(3);

        yield* TestClock.adjust("249 millis");
        expect(yield* SubscriptionRef.get(harness.subscriptionCount)).toBe(3);

        yield* TestClock.adjust("1 millis");
        yield* harness.waitForSubscription(4);
        expect("afterSequence" in harness.inputs[3]!).toBe(false);
        expect("acceptTextDeltas" in harness.inputs[3]!).toBe(false);

        yield* Queue.offerAll(fourthStream, [
          {
            kind: "snapshot",
            snapshotSequence: 16,
            projection: streamingProjection("Hello fallback!", false),
          },
          { kind: "synchronized" },
        ]);
        const healed = yield* harness.waitForState(
          (value) => value.sequence === 16 && value.status === "live",
        );
        expect(Option.isNone(healed.error)).toBe(true);
        expect(Option.getOrNull(healed.data)?.messages[0]?.text).toBe("Hello fallback!");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "resumes mid-turn after a socket drop with afterSequence and matches legacy projection",
    () =>
      Effect.gen(function* () {
        const firstStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const t2 = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
        const t3 = DateTime.makeUnsafe("2026-06-20T00:00:03.000Z");

        const harness = yield* makeDeltaHarness((attempt) =>
          Stream.fromQueue(attempt === 1 ? firstStream : secondStream),
        );

        // Pre-drop: live delta advances sequence from 10 to 11.
        yield* Queue.offerAll(firstStream, [
          { kind: "synchronized" },
          {
            kind: "text-delta",
            sequence: 11,
            target: "message",
            id: MESSAGE_ID,
            mirrorItemId: ITEM_ID,
            offset: 3,
            chunk: "lo",
            occurredAt: LATER,
          },
        ]);
        yield* harness.waitForState((value) => value.sequence === 11 && value.status === "live");

        // Mid-turn socket drop: replacement session must resume from seq 11 with deltas enabled.
        yield* harness.replaceSession;
        yield* harness.waitForSubscription(2);
        expect(harness.inputs[1]).toMatchObject({
          threadId: v2ThreadId,
          afterSequence: 11,
          acceptTextDeltas: true,
        });

        const midProjection = streamingProjection("Hello, world", true);
        const midMessage = { ...midProjection.messages[0]!, updatedAt: t2 };
        const midItem = { ...midProjection.turnItems[0]!, updatedAt: t2 };

        // Resumed replay re-seeds the fresh stream with full events, then live tail finishes via delta.
        yield* Queue.offerAll(secondStream, [
          {
            kind: "event",
            sequence: 12,
            event: {
              id: EventId.make("evt-resume-msg"),
              threadId: v2ThreadId,
              type: "message.updated",
              occurredAt: t2,
              payload: midMessage,
            },
          },
          {
            kind: "event",
            sequence: 13,
            event: {
              id: EventId.make("evt-resume-item"),
              threadId: v2ThreadId,
              type: "turn-item.updated",
              occurredAt: t2,
              payload: midItem,
            },
          },
          { kind: "synchronized" },
          {
            kind: "text-delta",
            sequence: 14,
            target: "message",
            id: MESSAGE_ID,
            mirrorItemId: ITEM_ID,
            offset: 12,
            chunk: "!",
            occurredAt: t3,
            done: true,
          },
        ]);

        const finalState = yield* harness.waitForState(
          (value) => value.sequence === 14 && value.status === "live",
        );

        // Compare against applying the equivalent legacy non-delta events to the same starting snapshot.
        const finalProjection = streamingProjection("Hello, world!", false);
        const finalMessage = { ...finalProjection.messages[0]!, updatedAt: t3 };
        const finalItem = {
          ...finalProjection.turnItems[0]!,
          completedAt: t3,
          updatedAt: t3,
        };
        const legacyItems: ReadonlyArray<OrchestrationV2ThreadStreamItem> = [
          {
            kind: "snapshot",
            snapshotSequence: 10,
            projection: streamingProjection("Hel"),
          },
          {
            kind: "event",
            sequence: 12,
            event: {
              id: EventId.make("evt-legacy-msg-mid"),
              threadId: v2ThreadId,
              type: "message.updated",
              occurredAt: t2,
              payload: midMessage,
            },
          },
          {
            kind: "event",
            sequence: 13,
            event: {
              id: EventId.make("evt-legacy-item-mid"),
              threadId: v2ThreadId,
              type: "turn-item.updated",
              occurredAt: t2,
              payload: midItem,
            },
          },
          {
            kind: "event",
            sequence: 14,
            event: {
              id: EventId.make("evt-legacy-msg-final"),
              threadId: v2ThreadId,
              type: "message.updated",
              occurredAt: t3,
              payload: finalMessage,
            },
          },
          {
            kind: "event",
            sequence: 15,
            event: {
              id: EventId.make("evt-legacy-item-final"),
              threadId: v2ThreadId,
              type: "turn-item.updated",
              occurredAt: t3,
              payload: finalItem,
            },
          },
        ];
        const legacyState = legacyItems.reduce(applyThreadStreamItem, initialThreadStreamState);

        expect(Option.getOrNull(finalState.data)).toEqual(legacyState.projection);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "drops live to synchronizing when a warm resume receives a mismatched delta and synchronized in one chunk",
    () =>
      Effect.gen(function* () {
        const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const repairRequested = yield* Deferred.make<void>();
        const allowRepairSubscribe = yield* Deferred.make<void>();
        const droppedToSync = yield* Deferred.make<void>();
        let postDropLiveCount = 0;
        let sawSynchronizing = false;

        // Seed a retained-live resume cache so attempt 1 keeps status "live" across makeSubscribeInput.
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          owner: undefined,
          snapshot: {
            state: {
              ...EMPTY_ENVIRONMENT_THREAD_STATE,
              data: Option.some(streamingProjection("Hello")),
              status: "live",
              sequence: 11,
            },
            sequence: 11,
            persisted: true,
          },
        };

        const harness = yield* makeDeltaHarness(
          (attempt) => {
            if (attempt === 1) {
              // Same-chunk replay + synchronized marker (batched sync framing).
              return Stream.fromArray<OrchestrationV2ThreadStreamItem>([
                {
                  kind: "text-delta",
                  sequence: 12,
                  target: "message",
                  id: MESSAGE_ID,
                  mirrorItemId: ITEM_ID,
                  offset: 99,
                  chunk: "CORRUPT",
                  occurredAt: LATER,
                },
                { kind: "synchronized" },
              ]);
            }
            return Stream.fromQueue(secondStream);
          },
          {
            resumeCache,
            initialConfig: (call) =>
              call === 1
                ? Effect.succeed(CONFIG)
                : Deferred.succeed(repairRequested, undefined).pipe(
                    Effect.andThen(Deferred.await(allowRepairSubscribe)),
                    Effect.as(CONFIG),
                  ),
            onObserved: (value) =>
              Effect.gen(function* () {
                if (value.status === "synchronizing") {
                  sawSynchronizing = true;
                  yield* Deferred.succeed(droppedToSync, undefined);
                } else if (sawSynchronizing && value.status === "live" && value.sequence < 15) {
                  postDropLiveCount += 1;
                }
              }),
          },
        );

        // Attempt 2 pauses inside initialConfig before markSynchronizing runs, proving the
        // mismatched batch itself transitioned retained "live" to "synchronizing".
        yield* Deferred.await(repairRequested);
        expect(harness.statusesAtSubscribe[0]).toBe("live");
        const beforeRepair = yield* SubscriptionRef.get(harness.threadState);
        expect(beforeRepair.status).toBe("synchronizing");
        expect(beforeRepair.sequence).toBe(11);
        expect(Option.getOrNull(beforeRepair.data)?.messages[0]?.text).toBe("Hello");
        expect(resumeCache.snapshot?.state.status).toBe("synchronizing");
        yield* Deferred.await(droppedToSync);

        yield* Deferred.succeed(allowRepairSubscribe, undefined);
        yield* harness.waitForSubscription(2);

        expect(postDropLiveCount).toBe(0);
        expect(harness.inputs[0]).toMatchObject({
          threadId: v2ThreadId,
          afterSequence: 11,
          acceptTextDeltas: true,
        });
        expect("afterSequence" in harness.inputs[1]!).toBe(false);
        expect(harness.inputs[1]).toMatchObject({ threadId: v2ThreadId, acceptTextDeltas: true });

        // Same-chunk snapshot + synchronized heals cleanly back to live.
        yield* Queue.offerAll(secondStream, [
          {
            kind: "snapshot",
            snapshotSequence: 15,
            projection: streamingProjection("Hello warm-healed!", false),
          },
          { kind: "synchronized" },
        ]);
        const healed = yield* harness.waitForState(
          (value) => value.sequence === 15 && value.status === "live",
        );
        expect(Option.getOrNull(healed.data)?.messages[0]?.text).toBe("Hello warm-healed!");
      }).pipe(Effect.scoped),
  );
});
