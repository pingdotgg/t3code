import * as Kit from "@alchemy.run/domain/Prove/internal/Kit";
import * as Value from "@alchemy.run/domain/Prove/internal/Value";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { arr, callWithOpaque, lib, make, num, obj, outcome, ran, str } from "./harness.ts";

const run = (key: string, args: ReadonlyArray<Value.V>) =>
  outcome(Effect.flatMap(make(key, args), ran));

it.effect(
  "an effect's handlers, fallbacks and options, given errors with no tag and functions of the library",
  () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      const self = yield* make("effect/Effect:succeed", [num(1)]);
      const failing = () => make("effect/Effect:fail", [num(2)]);
      const succeed = lib("effect/Effect:succeed");
      const no = lib("effect/Function:constFalse");
      seen.push(
        yield* run("effect/Effect:catchTag", [yield* failing(), str("X"), succeed, succeed]),
      );
      seen.push(yield* run("effect/Effect:catchTags", [yield* failing(), obj({}), succeed]));
      seen.push(yield* run("effect/Effect:catchTags", [yield* failing(), obj({})]));
      seen.push(yield* run("effect/Effect:catchIf", [yield* failing(), no, succeed, succeed]));
      seen.push(
        yield* run("effect/Effect:tapErrorTag", [yield* failing(), arr(str("X")), succeed]),
      );
      seen.push(yield* run("effect/Effect:filterOrFail", [self, no]));
      seen.push(
        yield* run("effect/Effect:all", [
          obj({ x: self }),
          obj({ discard: { _tag: "Bool", value: true } as Value.V }),
        ]),
      );
      seen.push(yield* run("effect/Effect:withSpanScoped", [self, str("s")]));
      seen.push(yield* run("effect/Effect:withSpanScoped", [self]));
      for (const key of [
        "catch",
        "mapError",
        "orElseSucceed",
        "tapError",
        "filterOrElse",
        "when",
        "bind",
        "let",
        "option",
        "optionFromOptional",
      ])
        seen.push([key, yield* run(`effect/Effect:${key}`, [yield* failing()])]);
      expect(JSON.parse(JSON.stringify(seen))).toEqual([
        { _tag: "Num", value: 2 },
        { _tag: "Num", value: 2 },
        "Rejected",
        { _tag: "Num", value: 2 },
        "Rejected",
        "Rejected",
        { _tag: "Undef" },
        "calls Effect.withSpanScoped outside Effect.scoped",
        "calls Effect.withSpanScoped outside Effect.scoped",
        ["catch", { _tag: "Native", name: "Effect.catch" }],
        ["mapError", { _tag: "Native", name: "Effect.mapError" }],
        ["orElseSucceed", { _tag: "Native", name: "Effect.orElseSucceed" }],
        ["tapError", { _tag: "Native", name: "Effect.tapError" }],
        ["filterOrElse", "Effect.filterOrElse is called in a way the prover has no model for"],
        ["when", { _tag: "Native", name: "Effect.when" }],
        ["bind", "Effect.bind is called in a way the prover has no model for"],
        ["let", "Effect.let is called in a way the prover has no model for"],
        [
          "option",
          {
            _tag: "Obj",
            fields: { _tag: { _tag: "Str", value: "None" } },
            brand: { kind: "Option" },
          },
        ],
        [
          "optionFromOptional",
          "calls Effect.optionFromOptional, which the prover has no model for",
        ],
      ]);
    }),
);

it.effect("a number an input holds as text is not a finite number", () =>
  Effect.gen(function* () {
    const text = { _tag: "Term", term: { sort: "String", text: "s" } } as Value.V;
    expect(yield* run("Number:isFinite", [text])).toEqual({ _tag: "Bool", value: false });
  }),
);

it.effect("globals and schemas called with what they do not take", () =>
  Effect.gen(function* () {
    expect(yield* run("Array:isArray", [])).toMatch(
      /is called in a way the prover has no model for/,
    );
    // A schema that is not a function, called: the prover does not look inside what it gives.
    expect(yield* run("effect/Schema:Number", [num(1)])).toMatchObject({ _tag: "Opaque" });
    expect(yield* run("effect/Schema:Number.ast", [])).toMatchObject({ _tag: "Opaque" });
  }),
);

it.effect("a take the code writes as a success with no value ends the channel", () =>
  Effect.gen(function* () {
    const effect = yield* make("effect/Effect:succeed", [obj({ _tag: str("Success") })]);
    const channel = yield* make("effect/Channel:fromEffectTake", [effect]);
    expect(yield* run("effect/Channel:runCollect", [channel])).toEqual(arr());
  }),
);

it.effect("a value the prover does not model is not compared", () =>
  Effect.gen(function* () {
    const unseen = { _tag: "Opaque", what: "a schema" } as Value.V;
    const list = yield* make("effect/MutableList:make", []);
    yield* run("effect/MutableList:append", [list, num(1)]);
    expect(yield* run("effect/MutableList:remove", [list, unseen])).toMatch(/compares/);
  }),
);

it.effect(
  "an opaque result given to a call that stops where it stands is not taken another way",
  () =>
    Effect.gen(function* () {
      const opaque = Value.applied("f", () => [1], [], "is opaque");
      const reaches = Kit.native("reaches", (_, at) =>
        Effect.fail(Value.notTranslated(at, "stops where it stands", true)),
      );
      expect(yield* run("effect/Function:pipe", [opaque, reaches])).toMatch(
        /stops where it stands/,
      );
    }),
);

it.effect("a function of the library's the loader names opaque is called as one", () =>
  Effect.gen(function* () {
    const double = (n: number) => n * 2;
    const host = { _tag: "Host", value: double, name: "lib.double" } as Value.V;
    const made = yield* callWithOpaque([double], "effect/Function:pipe", [num(1), host]);
    expect(made._tag).toBe("Applied");
  }),
);
