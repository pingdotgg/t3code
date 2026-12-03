import { assert, it } from "@effect/vitest";

import { describeEffort } from "./modelOptions.ts";

it("names a reasoning switch On or Off on the model trigger, as apps/web", () => {
  const thinking = { id: "thinking", label: "Thinking", type: "boolean" } as const;
  assert.strictEqual(describeEffort([{ ...thinking, currentValue: true }])?.word, "Thinking On");
  assert.strictEqual(describeEffort([{ ...thinking, currentValue: false }])?.word, "Thinking Off");
});
