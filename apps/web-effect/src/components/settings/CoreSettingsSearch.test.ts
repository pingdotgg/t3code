import { assert, describe, it } from "@effect/vitest";

import { searchSettings } from "./CoreSettingsSearch.ts";

describe("settings search", () => {
  it("finds a setting by the section heading it sits under, as apps/web (#62639)", () => {
    assert.deepStrictEqual(
      searchSettings("opening threads").map((item) => item.id),
      ["open-threads-at-last-user-message"],
    );
  });

  it("finds image attachment resizing by its search terms, as apps/web (#52130)", () => {
    const ids = searchSettings("full resolution").map((item) => item.id);
    assert.include(ids, "resize-image-attachments");
  });
});
