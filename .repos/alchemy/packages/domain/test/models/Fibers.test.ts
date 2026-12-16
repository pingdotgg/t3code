import * as Kit from "@alchemy.run/domain/Prove/internal/Kit";
import * as Value from "@alchemy.run/domain/Prove/internal/Value";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { arr, call, make, num, obj, outcome, ran, site } from "./harness.ts";

// Models of fibers, effects and transactional cells, given what a table
// cannot write: a curried call given nothing, and a value of the wrong kind.

const W = /is called in a way the prover has no model for/;
const run = (key: string, args: ReadonlyArray<Value.V>) =>
  outcome(Effect.flatMap(make(key, args), ran));
const native = (v: Value.V) => v as Value.V & { readonly _tag: "Native" };
const succeed = (n: number) => make("effect/Effect:succeed", [num(n)]);

it.effect("a curried call given nothing, or a value of the wrong kind, is reported", () =>
  Effect.gen(function* () {
    expect(yield* run("effect/Effect:transposeOption", [num(5)])).toMatch(W);
    expect(yield* run("effect/Scope:provide", [yield* succeed(1), num(5)])).toMatch(W);
    expect(yield* run("effect/TxPubSub:capacity", [num(5)])).toMatch(W);
    expect(yield* run("effect/TxPubSub:size", [num(5)])).toMatch(W);
    // `Effect.replicate(2)` given nothing is a call `dual` turns down.
    const replicate = native(yield* make("effect/Effect:replicate", [num(2)]));
    expect(yield* outcome(replicate.call([], site))).toMatch(W);
  }),
);

it.effect("a permit taken if there is one, given what is not an effect, is reported", () =>
  Effect.gen(function* () {
    const permits = yield* call("effect/PartitionedSemaphore:make", [obj({ permits: num(2) })]);
    const guarded = native(
      yield* make("effect/PartitionedSemaphore:withPermitsIfAvailable", [permits, num(1)]),
    );
    expect(yield* outcome(guarded.call([num(5)], site))).toMatch(W);
  }),
);

it.effect(
  "a lock given what is not a lock, and a map made of what is not a map, are reported",
  () =>
    Effect.gen(function* () {
      const locked = native(yield* make("effect/TxReentrantLock:withLock", [yield* succeed(1)]));
      expect(yield* outcome(locked.call([num(5)], site))).toMatch(W);
      const map = yield* call("effect/TxHashMap:make", [arr(num(1), num(2))]);
      const five = Kit.native(
        "five",
        () => make("effect/Effect:succeed", [num(5)]) as Value.Eval<Value.V>,
      );
      expect(yield* run("effect/TxHashMap:flatMap", [map, five])).toMatch(W);
      // A key left out comes with no hash: that is no hash of the key.
      expect(yield* run("effect/TxHashMap:getHash", [map])).toMatch(
        /a hash that is not the key's own/,
      );
    }),
);

it.effect("a second reader of a SubscriptionRef's changes reads the same ones", () =>
  Effect.gen(function* () {
    const cell = yield* call("effect/SubscriptionRef:make", [num(1)]);
    const first = (n: number) =>
      Effect.flatMap(make("effect/SubscriptionRef:changes", [cell]), (changes) =>
        Effect.flatMap(make("effect/Stream:take", [changes, num(n)]), (taken) =>
          call("effect/Stream:runCollect", [taken]),
        ),
      );
    expect(yield* first(1)).toEqual(arr(num(1)));
    expect(yield* first(1)).toEqual(arr(num(1)));
  }),
);

it.effect(
  "a timeout of a length an input decides is a TimeoutError with no message of a length",
  () =>
    Effect.gen(function* () {
      const wait = { _tag: "Term", term: { sort: "Int", text: "w" } } as Value.V;
      const slow = yield* make("effect/Effect:sleep", [Value.str("1 hour")]);
      const timed = yield* make("effect/Effect:timeout", [slow, wait]);
      const ended = yield* Effect.exit(ran(timed));
      expect(ended._tag).toBe("Failure");
    }),
);
