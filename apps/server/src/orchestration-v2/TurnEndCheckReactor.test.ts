import { assert, it } from "@effect/vitest";

import { hookRefusal, parseHooks, pushDepth } from "./TurnEndCheckReactor.ts";

it("counts consecutive pushes from the starting message id", () => {
  assert.strictEqual(pushDepth(undefined), 0);
  assert.strictEqual(pushDepth("message:user:abc"), 0);
  assert.strictEqual(pushDepth("message:turn-end-check:1:thread:run"), 1);
  assert.strictEqual(pushDepth("message:turn-end-check:2:thread:run"), 2);
  // An id without a readable depth is treated as the last allowed push, so it never loops.
  assert.strictEqual(pushDepth("message:turn-end-check:thread:run"), 3);
});

it("reads a Stop hook's block decision and ignores anything else", () => {
  assert.strictEqual(hookRefusal(""), null);
  assert.strictEqual(hookRefusal("not json"), null);
  assert.strictEqual(hookRefusal('{"decision":"approve"}'), null);
  assert.strictEqual(hookRefusal('{"decision":"block","reason":"  "}'), null);
  assert.strictEqual(
    hookRefusal('{"decision":"block","reason":"Run the check first."}\n'),
    "Run the check first.",
  );
});

it("reads hook commands as a colon separated list of absolute paths", () => {
  assert.deepStrictEqual(parseHooks("/nix/store/a-calques:/nix/store/b-claim"), [
    "/nix/store/a-calques",
    "/nix/store/b-claim",
  ]);
  assert.deepStrictEqual(parseHooks(""), []);
  assert.strictEqual(parseHooks("calques:/nix/store/b-claim"), null);
});
