import { assert, it } from "@effect/vitest";

import { fileTypeIconStyle } from "./fileTypeIcon.ts";

it("package.json gets apps/web's package icon, not the JSON braces", () => {
  assert.notStrictEqual(fileTypeIconStyle("apps/web/package.json"), fileTypeIconStyle("data.json"));
  assert.notStrictEqual(fileTypeIconStyle("tsconfig.json"), fileTypeIconStyle("data.json"));
});
