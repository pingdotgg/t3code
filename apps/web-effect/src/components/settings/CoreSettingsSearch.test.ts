import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { loadLocale, messagesFor } from "../../i18n/messages.ts";
import {
  isSettingsSearchScopeAvailable,
  SETTINGS_SEARCH_ITEMS,
  searchSettings,
  settingsSearchShortcut,
  settingsSearchTargetScope,
} from "./CoreSettingsSearch.ts";

const idsFor = (locale: string, query: string) =>
  Effect.gen(function* () {
    assert.isTrue(yield* loadLocale(locale));
    return searchSettings(query, undefined, messagesFor(locale)).map((item) => item.id);
  }).pipe(Effect.ensuring(loadLocale("en")));

describe("settings search", () => {
  it.effect("finds voice cleanup by its displayed French heading", () =>
    Effect.gen(function* () {
      assert.include(yield* idsFor("fr", "Nettoyage"), "speech-post-processing");
    }),
  );

  it.effect("finds source control by its Japanese headings", () =>
    Effect.gen(function* () {
      assert.include(yield* idsFor("ja", "バージョン管理"), "source-control");
      assert.include(yield* idsFor("ja", "サーバー環境"), "source-control");
    }),
  );

  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    for (const id of ["storage-worktrees-location", "worktree-submodules", "start-from-origin"]) {
      assert.include(ids("creation"), id);
    }
    for (const id of ["unpin-confirmation", "terminal-close-confirmation"]) {
      assert.include(ids("confirmations"), id);
    }
    assert.deepStrictEqual(ids("opening threads"), ["open-threads-at-last-user-message"]);
  });

  it("finds image attachment resizing by its search terms, as apps/web (#52130)", () => {
    const ids = searchSettings("full resolution").map((item) => item.id);
    assert.include(ids, "resize-image-attachments");
  });

  it("opens commit and pull request writing targets from project and checkout scopes", () => {
    for (const id of ["source-control-writing-style", "follow-change-request-templates"]) {
      const scope = settingsSearchTargetScope(id)?.scope ?? null;
      assert.isTrue(isSettingsSearchScopeAvailable(scope, "project"));
      assert.isTrue(isSettingsSearchScopeAvailable(scope, "checkout"));
    }
  });

  it("opens Labs search results under All environments", () => {
    const blockedInAllScope = SETTINGS_SEARCH_ITEMS.filter((item) => item.to === "labs")
      .filter(
        (item) =>
          !isSettingsSearchScopeAvailable(settingsSearchTargetScope(item.id)?.scope ?? null, "all"),
      )
      .map((item) => item.id);
    assert.deepStrictEqual(blockedInAllScope, ["worktree-fast-checkout"]);
  });
});

it("Cmd/Ctrl+F opens the settings search on a non-Latin layout too", () => {
  const press = (key: string, code: string, mods: { ctrlKey?: boolean; shiftKey?: boolean }) =>
    settingsSearchShortcut({
      key,
      code,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      ...mods,
    });
  // A Russian layout's KeyF types "а".
  assert.strictEqual(press("а", "KeyF", { ctrlKey: true }), "find");
  assert.strictEqual(press("f", "KeyF", { ctrlKey: true }), "find");
  assert.strictEqual(press("а", "KeyF", { ctrlKey: true, shiftKey: true }), null);
  assert.strictEqual(press("а", "KeyF", {}), null);
  assert.strictEqual(press("/", "Slash", {}), "slash");
});
