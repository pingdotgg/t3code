import { assert, it } from "@effect/vitest";

import { findTextNodeOffset } from "../../lib/findRuns.ts";
import { scrollsUp } from "./mounts.ts";

it("maps find offsets past a CRLF onto the text node's two code units (#49190)", () => {
  // "first\r\nneedle" reads "first needle" to find; "needle" starts at 6 there and 7 in the node.
  const value = "first\r\nneedle";
  assert.strictEqual(findTextNodeOffset(value, 0), 0);
  assert.strictEqual(findTextNodeOffset(value, 5), 5);
  assert.strictEqual(findTextNodeOffset(value, 6), 7);
  assert.strictEqual(findTextNodeOffset(value, 12), 13);
  assert.strictEqual(
    value.slice(findTextNodeOffset(value, 6), findTextNodeOffset(value, 12)),
    "needle",
  );
  assert.strictEqual(findTextNodeOffset("a\r\nb\r\nc", 4), 6);
});

it("pages up with Shift+Space, which lets go of the live end, as apps/web", () => {
  const key = (key: string, shiftKey = false) => ({
    key,
    shiftKey,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    target: null,
  });
  assert.isTrue(scrollsUp(key(" ", true)));
  assert.isFalse(scrollsUp(key(" ")));
  assert.isTrue(scrollsUp(key("PageUp")));
  assert.isFalse(scrollsUp(key("PageUp", true)));
});
