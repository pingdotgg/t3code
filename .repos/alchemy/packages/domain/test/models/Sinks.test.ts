import * as Kit from "@alchemy.run/domain/Prove/internal/Kit";
import type * as Value from "@alchemy.run/domain/Prove/internal/Value";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { arr, call, make, num, outcome, undef } from "./harness.ts";

const W = /is called in a way the prover has no model for/;

it.effect("a sink given what it does not take is reported", () =>
  Effect.gen(function* () {
    const stream = yield* call("effect/Stream:make", [num(1), num(2)]);
    const runInto = (sink: string, args: ReadonlyArray<ReturnType<typeof num>>) =>
      Effect.flatMap(call(sink, args), (made) => call("effect/Stream:run", [stream, made]));
    expect(yield* outcome(runInto("effect/Sink:failCause", [num(1)]))).toMatch(W);
    expect(yield* outcome(runInto("effect/Sink:fromQueue", [num(1)]))).toMatch(W);
  }),
);

it.effect("a sink's end, given back as the code writes it", () =>
  Effect.gen(function* () {
    const stream = yield* Effect.flatMap(
      call("effect/Stream:make", [num(1), num(2), num(3)]),
      (made) => call("effect/Stream:rechunk", [made, num(3)]),
    );
    const fn = (f: (args: ReadonlyArray<Value.V>) => Value.V) =>
      Kit.native("f", (args) => Effect.succeed(f(args)));
    const runInto = (sink: Effect.Effect<Value.V, unknown>) =>
      outcome(Effect.flatMap(sink, (made) => call("effect/Stream:run", [stream, made])));
    // A function of the code's, giving what the library gives.
    const next = (f: (args: ReadonlyArray<Value.V>) => Effect.Effect<Value.V, unknown>) =>
      Kit.native("next", (args) => f(args) as Value.Eval<Value.V>);
    const take = (n: number) => call("effect/Sink:take", [num(n)]);
    const first = (end: Value.V) => (end as { readonly items: ReadonlyArray<Value.V> }).items[0]!;
    // An end with nothing left over, and one with no value.
    expect(
      yield* runInto(
        Effect.flatMap(take(1), (sink) =>
          call("effect/Sink:mapEnd", [sink, fn(([end]) => arr(first(end!), arr()))]),
        ),
      ),
    ).toEqual(arr(num(1)));
    expect(
      yield* runInto(
        Effect.flatMap(take(1), (sink) => call("effect/Sink:mapEnd", [sink, fn(() => arr())])),
      ),
    ).toEqual(undef);
    // An end with nothing left over, given to the code again.
    expect(
      yield* runInto(
        Effect.flatMap(take(1), (sink) =>
          Effect.flatMap(
            call("effect/Sink:mapEnd", [sink, fn(([end]) => arr(first(end!), arr()))]),
            (once) => call("effect/Sink:mapEnd", [once, fn(([end]) => end!)]),
          ),
        ),
      ),
    ).toEqual(arr(num(1)));
    for (const second of ["effect/Sink:succeed", "effect/Sink:sync", "effect/Sink:fromEffect"])
      expect(
        yield* runInto(
          Effect.flatMap(take(1), (sink) =>
            call("effect/Sink:flatMap", [
              sink,
              next(() =>
                second === "effect/Sink:succeed"
                  ? call(second, [num(5)])
                  : second === "effect/Sink:sync"
                    ? call(second, [fn(() => num(5))])
                    : Effect.flatMap(make("effect/Effect:succeed", [num(5)]), (e) =>
                        call(second, [e]),
                      ),
              ),
            ]),
          ),
        ),
      ).toEqual(num(5));
    // The second sink ends with what it leaves over itself, before what the first left.
    expect(
      yield* runInto(
        Effect.flatMap(take(1), (sink) =>
          call("effect/Sink:flatMap", [
            sink,
            next(() =>
              Effect.flatMap(make("effect/Effect:succeed", [arr(num(5), arr(num(9)))]), (e) =>
                call("effect/Sink:fromEffectEnd", [e]),
              ),
            ),
          ]),
        ),
      ),
    ).toEqual(num(5));
    // The second sink ends without pulling: what the first left over is left over still.
    expect(
      yield* runInto(
        Effect.flatMap(take(1), (sink) =>
          call("effect/Sink:flatMap", [sink, next(([got]) => call("effect/Sink:succeed", [got!]))]),
        ),
      ),
    ).toEqual(arr(num(1)));
  }),
);
