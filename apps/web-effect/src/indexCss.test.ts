import { assert, it } from "@effect/vitest";

import indexCss from "./index.css?raw";

// A `:has()` on an element above the whole app is re-checked on every insertion below it, and
// its rule restyles the app each time: switching threads spent ~30ms per switch on it.
it("no rule puts :has() on an element that holds the whole app", () => {
  const appRoots = /(?:^|[\s,>~+(])(?::root|html|body|\[data-sidebar-state[^\]]*\]):has\(/;
  const selectors = indexCss
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/[{};]/)
    .map((part) => part.trim())
    .filter((part) => part.includes(":has("));
  assert.deepStrictEqual(
    selectors.filter((selector) => appRoots.test(selector)),
    [],
  );
});
