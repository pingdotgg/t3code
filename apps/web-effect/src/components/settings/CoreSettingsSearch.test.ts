import { assert, describe, it } from "@effect/vitest";

import { searchSettings } from "./CoreSettingsSearch.ts";

describe("settings search", () => {
  it("finds image attachment resizing by its search terms, as apps/web (#52130)", () => {
    const ids = searchSettings("full resolution").map((item) => item.id);
    assert.include(ids, "resize-image-attachments");
  });
});
