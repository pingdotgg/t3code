import * as Kit from "@alchemy.run/domain/Prove/internal/Kit";
import * as Value from "@alchemy.run/domain/Prove/internal/Value";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { call, make, num } from "./harness.ts";

// A stream and a channel of the prover's, made here, given to the models
// the library runs: what the adapters between the two do at their edges.

/** A stream of the prover's whose pull gives each of these arrays, then ends. */
const pulling = (...chunks: ReadonlyArray<ReadonlyArray<Value.V>>): Value.V => {
  const left = [...chunks];
  return {
    _tag: "Stream",
    open: Effect.succeed(Effect.sync(() => left.shift())),
  } as unknown as Value.V;
};

const fn = (f: (args: ReadonlyArray<Value.V>) => Effect.Effect<Value.V, unknown>) =>
  Kit.native("f", (args) => f(args) as Value.Eval<Value.V>);

it.effect("an empty array a stream gives is passed over", () =>
  Effect.gen(function* () {
    const merged = yield* make("effect/Stream:merge", [pulling([], [num(1)]), pulling([num(2)])]);
    const all = (yield* call("effect/Stream:runCollect", [merged])) as {
      items: ReadonlyArray<Value.V>;
    };
    expect(
      [...all.items].sort(
        (x, y) => (x as { value: number }).value - (y as { value: number }).value,
      ),
    ).toEqual([num(1), num(2)]);
  }),
);

it.effect("a stream the library made, opened with no scope around it, opens one of its own", () =>
  Effect.gen(function* () {
    const merged = (yield* make("effect/Stream:merge", [pulling([num(1)]), pulling([num(2)])])) as {
      readonly open: Effect.Effect<unknown, unknown>;
    };
    expect(yield* Effect.exit(Effect.asVoid(merged.open))).toMatchObject({ _tag: "Failure" });
  }),
);

it.effect("a pull that a saga stops until a signal comes is not matched as an end", () =>
  Effect.gen(function* () {
    const stopped = {
      _tag: "Effect",
      run: Effect.fail(new Value.Rejected({ rejection: { _tag: "Opaque", what: "a signal" } })),
    } as unknown as Value.V;
    const handled = yield* make("effect/Pull:matchEffect", [
      stopped,
      Value.obj({
        onSuccess: fn(() => make("effect/Effect:succeed", [num(1)])),
        onFailure: fn(() => make("effect/Effect:succeed", [num(2)])),
        onDone: fn(() => make("effect/Effect:succeed", [num(3)])),
      }),
    ]);
    expect(
      yield* Effect.exit((handled as { run: Effect.Effect<unknown, unknown> }).run),
    ).toMatchObject({ _tag: "Failure" });
  }),
);
