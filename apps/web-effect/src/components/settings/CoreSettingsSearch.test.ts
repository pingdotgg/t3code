import { assert, describe, it } from "@effect/vitest";
import { mSource } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { SETTINGS_SEARCH_ITEMS, searchSettings } from "./CoreSettingsSearch.ts";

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

  it("finds every row under a heading, in English and the active language, as apps/web (#67188, #67907)", () => {
    const german = ((message: string) =>
      mSource(message) === "Background activity"
        ? "Hintergrundaktivität"
        : mSource(message)) as Messages;
    for (const query of ["Background activity", "Hintergrundaktivität"]) {
      assert.deepStrictEqual(
        searchSettings(query, SETTINGS_SEARCH_ITEMS, german).map((item) => item.id),
        ["background-activity", "keep-awake-while-agents-work", "git-fetch-interval"],
      );
    }
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    for (const id of [
      "browser-profiles",
      "browser-default-profile",
      "browser-link-target",
      "browser-auto-show-floating-preview",
      "browser-search-engine",
      "browser-default-viewport",
      "browser-default-zoom",
      "browser-default-appearance",
    ])
      assert.include(ids("browsing"), id);
    for (const id of ["provider-update-checks", "continue-threads-after-server-update"])
      assert.include(ids("updates"), id);
    assert.include(ids("composer"), "skills-in-slash-menu");
    assert.include(ids("microphone shortcut"), "dictation-shortcut-mode");
    // A row inside a fold matches the fold's title, in the active language too.
    const korean = ((message: string) =>
      mSource(message) === "Cleanup" ? "정리" : mSource(message)) as Messages;
    assert.include(
      searchSettings("정리", SETTINGS_SEARCH_ITEMS, korean).map((item) => item.id),
      "speech-correction-word",
    );
    // Background activity's profile names, as the active language shows them.
    const russian = ((message: string) =>
      mSource(message) === "Battery saver" ? "Экономия заряда" : mSource(message)) as Messages;
    assert.include(
      searchSettings("экономия заряда", SETTINGS_SEARCH_ITEMS, russian).map((item) => item.id),
      "background-activity",
    );
    for (const id of [
      "speech-translate-to-english",
      "speech-silence-filtering",
      "remove-filler-words",
      "speech-streaming",
      "speech-hardware",
    ])
      assert.include(ids("recognition"), id);
  });
});
