import { assert, it } from "@effect/vitest";

import {
  hookLabel,
  hookRefusal,
  parseHooks,
  pushDepth,
  turnCheckOf,
} from "./TurnEndCheckReactor.ts";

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

it("names each hook with its build and reads the checks back from a push id", () => {
  assert.strictEqual(
    hookLabel("/nix/store/0123456789abcdefghijklmnopqrstuv-t3-turn-end-calques"),
    "calques@01234567",
  );
  assert.strictEqual(hookLabel("/usr/local/bin/my-check"), "my-check");
  assert.deepStrictEqual(
    turnCheckOf("message:turn-end-check:1:c=announced-work+calques@01234567:mcp:t:run:r"),
    { depth: 1, checks: ["announced-work", "calques@01234567"] },
  );
  assert.deepStrictEqual(turnCheckOf("message:turn-end-check:2:mcp:t:run:r"), {
    depth: 2,
    checks: [],
  });
  assert.isNull(turnCheckOf("message:user:1"));
  assert.strictEqual(pushDepth("message:turn-end-check:2:c=calques@0123:t:r"), 2);
});
