import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  PreviewComposerInbox,
  type PreviewFileDelivery,
  type PreviewFileTaker,
} from "./PreviewComposerInbox.ts";

const file = new File(["hello"], "notes.txt", { type: "text/plain" });
const taker: PreviewFileTaker = { target: "draft", offered: true, operate: true, ready: true };

/** A composer listening as `as`, and the first file delivery it gets. */
const listen = (threadId: string, as: PreviewFileTaker) =>
  Effect.gen(function* () {
    const inbox = yield* PreviewComposerInbox;
    const first = yield* inbox
      .receivePreviewFiles(threadId, as)
      .pipe(Stream.runHead, Effect.forkChild);
    yield* Effect.yieldNow;
    return first;
  });

/** Reads `file` for the thread once `release` is opened, as Add to chat does. */
const attach = (threadId: string) =>
  Effect.gen(function* () {
    const inbox = yield* PreviewComposerInbox;
    const release = yield* Deferred.make<void>();
    const reading = yield* inbox
      .attachPreviewFile(threadId, Deferred.await(release).pipe(Effect.as(file)))
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    return { release, reading };
  });

it.effect("as apps/web's draft-key check, a file read for one draft never lands in another", () =>
  Effect.gen(function* () {
    const threadId = "thread-target";
    const draft = yield* listen(threadId, taker);
    const { release, reading } = yield* attach(threadId);
    // A question opens: the composer now attaches to the question's draft.
    const question = yield* listen(threadId, { ...taker, target: "question:req-1:q-1" });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(reading);
    yield* Effect.yieldNow;
    assert.isUndefined(question.pollUnsafe());
    assert.isUndefined(draft.pollUnsafe());
  }),
);

it.effect(
  "a read file reaches a composer no longer on the thread as apps/web's not-ready refusal",
  () =>
    Effect.gen(function* () {
      const threadId = "thread-ready";
      yield* listen(threadId, taker);
      const { release, reading } = yield* attach(threadId);
      const refused = yield* listen(threadId, { ...taker, ready: false });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(reading);
      const delivery: Option.Option<PreviewFileDelivery> = yield* Fiber.join(refused);
      assert.deepStrictEqual(Option.getOrThrow(delivery), { _tag: "NotReady" });
    }),
);

it.effect("a file is dropped once the session can no longer operate the thread", () =>
  Effect.gen(function* () {
    const threadId = "thread-operate";
    yield* listen(threadId, taker);
    const { release, reading } = yield* attach(threadId);
    const revoked = yield* listen(threadId, { ...taker, operate: false });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(reading);
    yield* Effect.yieldNow;
    assert.isUndefined(revoked.pollUnsafe());
  }),
);
