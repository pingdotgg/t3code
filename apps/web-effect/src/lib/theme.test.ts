import { assert, it } from "@effect/vitest";

import indexHtml from "../../index.html?raw";
import { PAINTED_THEME_STORAGE_KEY } from "./theme.ts";

it("index.html's boot script replays the theme the app last painted, before the first paint", () => {
  assert.include(indexHtml, `localStorage.getItem("${PAINTED_THEME_STORAGE_KEY}")`);
  // Before any stylesheet or module, so the first frame already has the theme.
  assert.isBelow(
    indexHtml.indexOf(PAINTED_THEME_STORAGE_KEY),
    indexHtml.indexOf('<script type="module"'),
  );
});
