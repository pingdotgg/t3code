import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { loadLocale, messagesFor } from "../../i18n/messages.ts";
import { searchSettings } from "./CoreSettingsSearch.ts";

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
});
