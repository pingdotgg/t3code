import { assert, it } from "@effect/vitest";

import { reconcileControlledValue } from "./controlledValue.ts";

const at = (value: string) => ({ value, cursor: value.length });

it("keeps keys typed after a report the composer shows back late", () => {
  const step = reconcileControlledValue([at("a"), at("ab")], at("ab"), at("a"));
  assert.isFalse(step.show);
  assert.deepStrictEqual(step.reported, [at("ab")]);
  assert.deepStrictEqual(reconcileControlledValue(step.reported, at("ab"), at("ab")).reported, []);
});

it("shows a value the editor never reported, such as a picked mention", () => {
  const step = reconcileControlledValue(
    [at("Look at @a")],
    at("Look at @a"),
    at("Look at [a.ts](a.ts) "),
  );
  assert.isTrue(step.show);
  assert.deepStrictEqual(step.reported, []);
});
