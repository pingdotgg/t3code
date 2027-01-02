import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { emptyLinkedThreadView } from "./LinkedThreadsApi.ts";
import * as LinkedThreadViews from "./LinkedThreadViews.ts";

const key = LinkedThreadViews.linkedThreadViewKey({
  environmentId: "via",
  linkedEnvironmentId: "linked",
  threadId: "thread-1",
});
const keptError = (views: LinkedThreadViews.LinkedThreadViews["Service"]) =>
  Effect.map(Stream.runHead(views.changes(key)), (head) => Option.getOrNull(head)?.error ?? "none");

describe("LinkedThreadViews", () => {
  it.effect("keeps what a read showed for the next one, five minutes past its last reader", () =>
    Effect.gen(function* () {
      const views = yield* LinkedThreadViews.LinkedThreadViews;
      const previous: Array<unknown> = [];
      const read = (error: string) =>
        Stream.runDrain(
          views.follow(key, (last) => {
            previous.push(last?.error ?? "none");
            return Stream.make({ ...emptyLinkedThreadView, error });
          }),
        );
      yield* read("first");
      assert.strictEqual(yield* keptError(views), "first");
      yield* TestClock.adjust("4 minutes");
      yield* read("second");
      assert.deepStrictEqual(previous, ["none", "first"]);
      yield* TestClock.adjust("4 minutes");
      assert.strictEqual(yield* keptError(views), "second");
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(yield* keptError(views), "none");
    }).pipe(Effect.provide(LinkedThreadViews.layer)),
  );
});
