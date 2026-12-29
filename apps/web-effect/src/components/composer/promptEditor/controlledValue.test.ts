import { assert, it } from "@effect/vitest";

import { showsControlledValue } from "./controlledValue.ts";

const at = (value: string) => ({ value, cursor: value.length });

it("keeps keys typed after a report the composer shows back late", () => {
  assert.isFalse(showsControlledValue(2, at("ab"), { ...at("a"), editSeq: 1 }));
  assert.isFalse(showsControlledValue(2, at("ab"), { ...at("ab"), editSeq: 2 }));
});

it("keeps the last key when the composer renders an echoed draft again, as a send key does", () => {
  assert.isFalse(showsControlledValue(3, at("ab?"), { ...at("ab"), editSeq: 2 }));
  assert.isFalse(showsControlledValue(3, at("ab?"), { ...at("ab"), editSeq: 2 }));
});

it("shows a rewrite once the composer took every report, even to a value reported before", () => {
  assert.isTrue(showsControlledValue(2, at("ab"), { ...at("a"), editSeq: 2 }));
  assert.isTrue(
    showsControlledValue(1, at("Look at @a"), { ...at("Look at [a.ts](a.ts) "), editSeq: 1 }),
  );
});
