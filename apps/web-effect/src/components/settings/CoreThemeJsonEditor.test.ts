import { assert, it } from "@effect/vitest";

import { highlightJsonSegments } from "./CoreThemeJsonEditor.ts";

it("a quote inside a theme JSON comment doesn't flip the highlighting after it, as apps/web", () => {
  const value = '// don\'t "quote\n{ "name": "Dusk" /* a "b */ }';
  const segments = highlightJsonSegments(value);
  assert.strictEqual(segments.map((segment) => segment.text).join(""), value);
  assert.deepStrictEqual(
    segments.filter((segment) => segment.className !== null).map((segment) => segment.text),
    ['"name"', '"Dusk"'],
  );
});
