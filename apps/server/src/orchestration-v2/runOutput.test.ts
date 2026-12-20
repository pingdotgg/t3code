import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { checkOutput, isProviderCommand } from "./runOutput.ts";

const open = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
const closed = { ...open, additionalProperties: false };

it.effect("a closed schema turns down a key it does not name, and an open one keeps it", () =>
  Effect.gen(function* () {
    const extra = '{"verdict":"merge","note":"kept"}';
    assert.deepStrictEqual(yield* checkOutput(open, extra), Result.succeed(JSON.parse(extra)));
    const rejected = yield* checkOutput(closed, extra);
    assert.isTrue(Result.isFailure(rejected));
    assert.isTrue(Result.isSuccess(yield* checkOutput(closed, '{"verdict":"merge"}')));
  }),
);

it("treats only bare slash commands as provider commands", () => {
  assert.isTrue(isProviderCommand({ text: "  /COMPACT " }));
  assert.isTrue(isProviderCommand({ text: "\n/goal ship it" }));
  assert.isFalse(isProviderCommand({ text: "/compact", attachments: [{}] }));
  assert.isFalse(isProviderCommand({ text: "please /compact" }));
});
