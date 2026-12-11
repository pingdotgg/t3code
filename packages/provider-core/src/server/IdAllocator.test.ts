import { assert, it } from "@effect/vitest";
import { CommandId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "./IdAllocator.ts";

const EVENT_UUID_V7 = /^event:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.effect("derives short delegated-task ids that do not embed the command id", () =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const commandId = CommandId.make(
      "command:mcp:8a0b9243-4bc5-45c2-9828-4e1c90038a21:delegate-task:6bfd4bdd-c071-4864-a90e-3b62fd59ca15",
    );
    const threadId = ids.derive.delegatedTaskThread({ commandId });
    const nodeId = ids.derive.delegatedTaskNode({ commandId });

    assert.isTrue(IdAllocator.isDelegatedTaskThread(threadId));
    assert.match(threadId, /^thread:delegated-task:[0-9a-f]{16}$/);
    assert.strictEqual(nodeId.split(":").at(-1), threadId.split(":").at(-1));
  }).pipe(Effect.provide(IdAllocator.layer)),
);
