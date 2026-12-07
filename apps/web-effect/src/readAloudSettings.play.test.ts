import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Html } from "effect/ui/html";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts";

import { SettingsEvents, SettingsProps, SettingsView } from "./components/SettingsView.ts";
import { I18n } from "./i18n/I18n.ts";
import * as ReadAloudFixtures from "./services/ReadAloud.test-fixtures.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import * as SettingsCoreApiFixtures from "./services/SettingsCoreApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import * as Toast from "./ui/Toast.ts";

const SettingsHarness = Html.component({
  name: "SettingsHarness",
  props: SettingsProps,
  model: Schema.Null,
  message: SettingsEvents,
  events: SettingsEvents,
}).make({
  init: () => null,
  update: ($, event) => $.emit(event),
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [SettingsView(h, { props: h.props, onEmit: (event) => event })],
        }),
    }),
});

const voice: SettingsProps = {
  section: "voice",
  theme: "dark",
  palette: "default",
  inAppNotifications: false,
  serverSummary: null,
  projects: [],
};

const readAloud = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
  Stream.runHead(api.clientSettings).pipe(
    Effect.map((settings) => (settings._tag === "Some" ? settings.value.readAloud : null)),
  ),
);

const localCatalog: SpeechSynthesisCatalog = {
  ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
  defaultModel: "kokoro",
  supportsVoiceSelection: true,
  models: [
    {
      id: "kokoro",
      name: "Kokoro",
      voices: ["af_heart"],
      voiceNames: { af_heart: "Heart" },
      recommended: true,
      install: { state: "installed", size: 300 * 1024 * 1024 },
    },
    {
      id: "piper",
      name: "Piper",
      voices: [],
      install: { state: "downloadable", size: 60 * 1024 * 1024 },
    },
  ],
};

it.effect("a hosted read-aloud provider is confirmed in its key dialog before it is used", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, voice);
    const provider = HtmlLocator.label("Read-aloud provider");
    yield* play.expect(provider).toHaveText(/Off/);

    yield* play.click(provider);
    yield* play.click(HtmlLocator.label("Grok TTS via Memory"));
    // Memory already has an xAI key, which read aloud shares with dictation.
    yield* play.expect(Locator.text("Read replies aloud with Grok TTS?")).toExist();
    yield* play.click(Locator.text("Use Grok TTS", { exact: true }));
    yield* play.expect(provider).toHaveText(/Grok TTS via Memory/);
    assert.strictEqual((yield* readAloud)?.provider, "xai");
    assert.strictEqual((yield* readAloud)?.environmentId, memoryEnvironmentId);
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/settings" }))),
);

it.effect("local read-aloud models download, are picked, and read at the chosen speed", () => {
  const modelChanges: Array<string> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, voice);
    yield* play.expect(HtmlLocator.role("region", { name: "Read-aloud models" })).toExist();
    yield* play.expect(Locator.text("Kokoro")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Download" }));
    yield* play.expect(Locator.text("Piper")).toExist();
    assert.deepStrictEqual(modelChanges, ["download:piper"]);

    yield* play.click(HtmlLocator.label("Read-aloud speed"));
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "select-popup"), Locator.text("1.25×")),
    );
    yield* play.expect(HtmlLocator.label("Read-aloud speed")).toHaveText(/1\.25×/);
    assert.strictEqual((yield* readAloud)?.speed, 1.25);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/settings" },
        Layer.mergeAll(
          ReadAloudFixtures.makeMemory({ catalogs: { local: localCatalog }, modelChanges }),
          SettingsCoreApiFixtures.makeMemory({
            client: {
              readAloud: {
                ...DEFAULT_READ_ALOUD_SETTINGS,
                provider: "local",
                environmentId: memoryEnvironmentId,
              },
            },
          }),
        ),
      ),
    ),
  );
});

it.effect("OpenRouter dictation picks its model in settings and signs in from its key dialog", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateDevicePreferences({
      voiceDestination: "cloud",
      voiceEnvironmentId: memoryEnvironmentId,
      voiceCloudProvider: "openrouter",
      voiceCloudModel: null,
    });
    const play = yield* HtmlPlay.make(SettingsHarness, voice);
    yield* play.expect(HtmlLocator.label("OpenRouter model")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Manage key" }));
    yield* play.expect(Locator.text("Manage OpenRouter key")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Sign in with OpenRouter" })).toExist();
    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role("dialog", { name: "Manage OpenRouter key" }),
          HtmlLocator.label("OpenRouter model"),
        ),
      )
      .toBeAbsent();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/settings" }))),
);

it.effect(
  "the missing-key warning follows a key saved or removed in its dialog, as apps/web (#50116)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(SettingsHarness, voice);
      const missing = Locator.text("Memory has no xAI API key. Add one with the key button.");
      yield* play.expect(missing).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Manage read-aloud key" }));
      yield* play.type(HtmlLocator.label("xAI API key"), "xai-speech-key");
      yield* play.click(Locator.text("Save key", { exact: true }));
      yield* play.expect(Locator.text("Manage xAI key")).toBeAbsent();
      yield* play.expect(missing).toBeAbsent();

      yield* play.click(HtmlLocator.role("button", { name: "Manage read-aloud key" }));
      yield* play.click(Locator.text("Remove key…", { exact: true }));
      yield* play.click(Locator.text("Remove key", { exact: true }));
      yield* play.expect(Locator.text("Remove the xAI key?")).toBeAbsent();
      yield* play.expect(missing).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/settings" },
          SettingsCoreApiFixtures.makeMemory({
            client: {
              readAloud: {
                ...DEFAULT_READ_ALOUD_SETTINGS,
                provider: "xai",
                environmentId: memoryEnvironmentId,
              },
            },
            cloudKeys: { [memoryEnvironmentId]: { openai: false, xai: false } },
          }),
        ),
      ),
    ),
);
