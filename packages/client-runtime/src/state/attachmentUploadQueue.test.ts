import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { AttachmentUploadError } from "./attachmentUploads.ts";
import {
  makeAttachmentUploadQueue,
  type AttachmentUploadQueueEnvironment,
  type QueuedAttachmentUploadStates,
} from "./attachmentUploadQueue.ts";

const environmentId = EnvironmentId.make("env-1");

const job = (id: string) => ({
  id,
  owner: "draft-1",
  environmentId,
  type: "file" as const,
  name: `${id}.txt`,
  mimeType: "text/plain",
  file: new Blob(["hello"]),
});

const setup = Effect.fn("AttachmentUploadQueueTest.setup")(function* (
  overrides: Partial<AttachmentUploadQueueEnvironment> = {},
) {
  const registry = AtomRegistry.make();
  const statesAtom = Atom.make<QueuedAttachmentUploadStates>({}).pipe(Atom.keepAlive);
  const removed: Array<string> = [];
  let minted = 0;
  const queue = makeAttachmentUploadQueue({
    registry,
    statesAtom,
    environment: {
      mint: () =>
        Effect.sync(() => ({ attachmentId: `att-${++minted}`, relativeUrl: "/up", expiresAt: 0 })),
      remove: (_environmentId, attachmentId) => Effect.sync(() => void removed.push(attachmentId)),
      verify: () => Effect.succeed({ status: "verified" }),
      transfer: (_environmentId, _url, { onProgress }) => Effect.sync(() => onProgress(0.5)),
      ...overrides,
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => queue.dispose()));
  return { queue, removed, states: () => registry.get(statesAtom) };
});

it.effect("an upload runs without anyone waiting and is ready for whoever asks later", () =>
  Effect.gen(function* () {
    const { queue, states } = yield* setup();
    queue.start(job("a"));
    const attachment = yield* queue.await("a");
    assert.strictEqual(attachment.id, "att-1");
    assert.deepStrictEqual(states()["a"], { status: "ready", owner: "draft-1", attachment });
  }),
);

it.effect("progress shows while the bytes go up", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const { queue, states } = yield* setup({
      transfer: (_environmentId, _url, { onProgress }) =>
        Effect.sync(() => onProgress(0.42)).pipe(Effect.andThen(Deferred.await(gate))),
    });
    queue.start(job("a"));
    yield* Effect.yieldNow;
    assert.deepStrictEqual(states()["a"], { status: "uploading", owner: "draft-1", progress: 0.4 });
    yield* Deferred.succeed(gate, undefined);
    yield* queue.await("a");
  }),
);

it.effect("releasing a finished upload deletes it on the server; forgetting it does not", () =>
  Effect.gen(function* () {
    const { queue, removed, states } = yield* setup();
    queue.start(job("a"));
    queue.start(job("b"));
    yield* queue.await("a");
    yield* queue.await("b");
    queue.release("a");
    queue.forget("b");
    yield* Effect.yieldNow;
    assert.deepStrictEqual(removed, ["att-1"]);
    assert.deepStrictEqual(states(), {});
  }),
);

it.effect("a failed upload says why, and a retry starts it again", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const { queue, states } = yield* setup({
      transfer: () =>
        attempts++ === 0
          ? Effect.fail(new AttachmentUploadError({ message: "offline", cause: null }))
          : Effect.void,
    });
    queue.start(job("a"));
    const failed = yield* Effect.flip(queue.await("a"));
    assert.strictEqual(failed.message, "offline");
    assert.strictEqual(states()["a"]?.status, "failed");
    queue.retry("a");
    const attachment = yield* queue.await("a");
    assert.strictEqual(attachment.id, "att-2");
  }),
);

it.effect("a check before sending uploads an expired attachment again", () =>
  Effect.gen(function* () {
    let checks = 0;
    const { queue } = yield* setup({
      verify: () => Effect.succeed(checks++ === 0 ? { status: "missing" } : { status: "verified" }),
    });
    queue.start(job("a"));
    yield* queue.await("a");
    yield* queue.verify(["a"]);
    const attachment = yield* queue.await("a");
    assert.strictEqual(attachment.id, "att-2");
  }),
);
