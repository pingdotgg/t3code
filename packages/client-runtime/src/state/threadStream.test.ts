import {
  EnvironmentId,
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
import type { EnvironmentThreadState } from "./threadState.ts";
import { applyThreadStreamItem, initialThreadStreamState } from "./threadStream.ts";
import { makeEnvironmentThreadState } from "./threads.ts";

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

  it.effect("opts into acceptTextDeltas and forces a snapshot resync on offset mismatch", () =>
    Effect.gen(function* () {
      const inputs: Array<OrchestrationV2SubscribeThreadInput> = [];
      const firstStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const secondStream = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const secondSubscribed = yield* Deferred.make<void>();
      let attempt = 0;

      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (
          input: OrchestrationV2SubscribeThreadInput,
        ) => {
          inputs.push(input);
          attempt += 1;
          if (attempt === 1) return Stream.fromQueue(firstStream);
          return Stream.unwrap(
            Deferred.succeed(secondSubscribed, undefined).pipe(
              Effect.as(Stream.fromQueue(secondStream)),
            ),
          );
        },
      } as unknown as WsRpcProtocolClient;

      const rpcSession: RpcSession = {
        client,
        initialConfig: Effect.succeed(CONFIG),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };

      const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
      });
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
        Option.some(rpcSession),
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
            projection: streamingProjection("Hel"),
          }),
        saveThread: () => Effect.void,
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

      const threadState = yield* makeEnvironmentThreadState(v2ThreadId).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
      );

      const waitForState = (predicate: (value: EnvironmentThreadState) => boolean) =>
        SubscriptionRef.changes(threadState).pipe(
          Stream.filter(predicate),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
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

      const afterValid = yield* waitForState(
        (value) => value.sequence === 11 && value.status === "live",
      );
      expect(inputs[0]).toMatchObject({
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

      yield* Deferred.await(secondSubscribed);
      expect(inputs).toHaveLength(2);
      expect(inputs[1]).toMatchObject({ threadId: v2ThreadId, acceptTextDeltas: true });
      expect("afterSequence" in inputs[1]!).toBe(false);

      const beforeHeal = yield* SubscriptionRef.get(threadState);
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

      const healed = yield* waitForState(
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
});
