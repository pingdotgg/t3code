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

  it("finds a project's checkouts, as apps/web (#65029)", () => {
    assert.include(
      searchSettings("checkouts").map((item) => item.id),
      "project-overview",
    );
  });

  it("finds Language, Time format and Show usage consumed under Display, as apps/web (#66234)", () => {
    const ids = searchSettings("display").map((item) => item.id);
    for (const id of ["usage-limits-show-used", "language", "time-format"]) assert.include(ids, id);
  });
});
