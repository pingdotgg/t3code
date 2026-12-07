import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Locator } from "effect/ui/testing";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";

import { ReadAloudBar, ReadAloudButton } from "./components/thread/ReadAloud.ts";
import { I18n } from "./i18n/I18n.ts";
import { ReadAloud } from "./services/ReadAloud.ts";
import * as ReadAloudFixtures from "./services/ReadAloud.test-fixtures.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { Toast } from "./ui/index.ts";

// A reply's Read aloud button beside the player the composer shows above it.
const Host = Html.component({
  name: "ReadAloudHost",
  props: Schema.Struct({ locale: Schema.optional(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: h.props.locale === undefined ? {} : { locale: h.props.locale },
      view: () =>
        Toast.Provider(h, {
          children: [
            ReadAloudButton(h, { props: { id: "thread-1:reply-1", text: "The answer." } }),
            ReadAloudBar(h, { props: {} }),
          ],
        }),
    }),
});

const useSystemVoices = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
  api.updateClientSettings({
    readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" },
  }),
);

it.effect("reading a reply shows the player, which pauses, resumes and stops it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    // Off by default: replies offer no button until a speech provider is chosen.
    yield* play.expect(HtmlLocator.role("button", { name: "Read aloud" })).toHaveCount(0);
    yield* useSystemVoices;

    yield* play.click(HtmlLocator.role("button", { name: "Read aloud" }));
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Read aloud" })).toExist();
    yield* play.expect(Locator.text("Reading aloud")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Pause reading" }));
    yield* play.expect(Locator.text("Paused")).toExist();
    const { controller } = yield* ReadAloud;
    assert.strictEqual(controller.getSnapshot().status, "paused");

    yield* play.click(HtmlLocator.role("button", { name: "Stop reading" }));
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Read aloud" })).toHaveCount(0);
    assert.strictEqual(controller.getSnapshot().status, "idle");
  }).pipe(Effect.provide(LayersFixtures.makeTest())),
);

it.effect("a reply that cannot be read says why", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {});
    yield* useSystemVoices;
    yield* play.click(HtmlLocator.role("button", { name: "Read aloud" }));
    yield* play.expect(Locator.text("Could not read aloud")).toExist();
    yield* play.expect(Locator.text("No voice is installed.")).toExist();
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Read aloud" })).toHaveCount(0);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        ReadAloudFixtures.makeMemory({ failure: "No voice is installed." }),
      ),
    ),
  ),
);

it.effect(
  "the player's speeds use the app language's decimal separator, as apps/web (#50025)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Host, { locale: "de" });
      yield* Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
        api.updateClientSettings({
          readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system", speed: 1.25 },
        }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Read aloud" }));
      yield* play.expect(Locator.text("1,25×", { exact: true })).toExist();
    }).pipe(Effect.provide(LayersFixtures.makeTest())),
);
