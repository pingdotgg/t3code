import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "./IdAllocator.ts";

const EVENT_UUID_V7 = /^event:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("keeps recovery keys stable and separates new attempts, roots and provider threads", () => {
  const { derive } = IdAllocator;
  const driver = ProviderDriverKind.make("replay");
  const threadId = ThreadId.make(`thread:provider:${"a".repeat(200)}`);
  const runId = derive.run({ threadId, ordinal: 1 });
  assert.equal(runId, `run:thread:${encodeURIComponent(threadId)}:ordinal:1`);
  const nativeThreadId = `pending:${runId}`;
  assert.equal(
    derive.providerThread({ driver, nativeThreadId }),
    `provider-thread:provider:replay:native-thread:${encodeURIComponent(nativeThreadId)}`,
  );

  const nextRunId = derive.run({ threadId, ordinal: 2 });
  const attempts = [
    derive.runAttempt({ runId, attemptOrdinal: 1 }),
    derive.runAttempt({ runId, attemptOrdinal: 2 }),
    derive.runAttempt({ runId: nextRunId, attemptOrdinal: 1 }),
  ];
  const ids = [
    ...attempts,
    ...attempts.map((attemptId) => derive.pendingProviderThread({ driver, attemptId })),
    derive.rootNode({ runId }),
    derive.rootNodeAttempt({ runId, attemptOrdinal: 2 }),
    derive.rootNodeAttempt({ runId, attemptOrdinal: 3 }),
    derive.rootNode({ runId: nextRunId }),
  ];
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.isAtMost(id.length, 40);
});

it.effect("allocates compact monotonic UUIDv7 event ids across contexts", () =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const allocate = ids.allocate.event({
      threadId: ThreadId.make("thread:z"),
      commandId: CommandId.make("command:z"),
      providerSessionId: ProviderSessionId.make("provider-session:z"),
    });

    const first = yield* allocate;
    const second = yield* allocate;
    yield* TestClock.adjust("1 millis");
    const third = yield* ids.allocate.event({
      threadId: ThreadId.make("thread:a"),
    });

    assert.match(first, EVENT_UUID_V7);
    assert.isTrue(first < second && second < third);
  }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);
