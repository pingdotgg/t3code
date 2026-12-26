import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import {
  makePlayApp,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const voiceApp = (primary: Omit<PlayHost, "environmentId"> = {}) =>
  Layer.mergeAll(makePlayApp({ url: "/settings/voice", primary }), TestGlobalEvents.layer);

const readAloudSettings = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
  Stream.runHead(api.clientSettings).pipe(
    Effect.map((settings) => Option.getOrThrow(settings).readAloud),
  ),
);
const readAloudWith = (provider: "local" | "xai") =>
  Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
    api.updateClientSettings({
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        environmentId: PRIMARY_ENVIRONMENT_ID,
      },
    }),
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

it.effect(
  "a hosted read-aloud provider whose key the machine holds is confirmed before it is used",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const provider = HtmlLocator.label("Read-aloud provider");
      yield* play.expect(provider).toHaveText(/Off/);
      yield* play.click(provider);
      yield* play.click(HtmlLocator.label("Grok TTS via Local"));
      // The machine's xAI key, which read aloud shares with dictation.
      yield* play
        .expect(Locator.text("Read replies aloud with Grok TTS?", { exact: false }))
        .toExist();
      yield* play.click(Locator.text("Use Grok TTS"));
      yield* play.expect(provider).toHaveText(/Grok TTS via Local/);
      const settings = yield* readAloudSettings;
      assert.strictEqual(settings.provider, "xai");
      assert.strictEqual(settings.environmentId, PRIMARY_ENVIRONMENT_ID);
    }).pipe(Effect.provide(voiceApp({ voice: { cloudKeys: { openai: false, xai: true } } }))),
);

it.effect("local read-aloud models download and read at the chosen speed", () =>
  Effect.gen(function* () {
    yield* readAloudWith("local");
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("region", { name: "Read-aloud models" })).toExist();
    yield* play.expect(Locator.text("Kokoro", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Download" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Download" })).toBeAbsent();
    assert.lengthOf((yield* PlayServers).primary.voice.synthesisDownloads, 1);

    yield* play.click(HtmlLocator.label("Read-aloud speed"));
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "select-popup"),
        Locator.text("1.25×", { exact: false }),
      ),
    );
    yield* play.expect(HtmlLocator.label("Read-aloud speed")).toHaveText(/1\.25×/);
    assert.strictEqual((yield* readAloudSettings).speed, 1.25);
  }).pipe(Effect.provide(voiceApp({ voice: { synthesis: { local: localCatalog } } }))),
);

it.effect("a model download while the engine is busy says so, not that the connection failed", () =>
  Effect.gen(function* () {
    yield* readAloudWith("local");
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Download" }));
    yield* play
      .expect(HtmlLocator.role("alert"))
      .toHaveText(
        "Only one model can be downloaded or changed at a time. Wait for the current one to finish, then try again.",
      );
  }).pipe(
    Effect.provide(
      voiceApp({ voice: { synthesis: { local: localCatalog }, synthesisBusy: true } }),
    ),
  ),
);

it.effect("the missing-key warning follows a key saved or removed in its dialog (#50116)", () =>
  Effect.gen(function* () {
    yield* readAloudWith("xai");
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const missing = Locator.text("Local has no xAI API key. Add one with the key button.", {
      exact: false,
    });
    yield* play.expect(missing).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Manage read-aloud key" }));
    yield* play.type(HtmlLocator.label("xAI API key"), "xai-speech-key");
    yield* play.click(Locator.text("Save key"));
    yield* play.expect(Locator.text("Manage xAI key", { exact: false })).toBeAbsent();
    yield* play.expect(missing).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Manage read-aloud key" }));
    yield* play.click(Locator.text("Remove key…"));
    yield* play.click(Locator.text("Remove key"));
    yield* play.expect(Locator.text("Remove the xAI key?", { exact: false })).toBeAbsent();
    yield* play.expect(missing).toExist();
  }).pipe(Effect.provide(voiceApp())),
);

it.effect("OpenRouter dictation picks its model in settings, not in its key dialog", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateDevicePreferences({
      voiceDestination: "cloud",
      voiceEnvironmentId: PRIMARY_ENVIRONMENT_ID,
      voiceCloudProvider: "openrouter",
      voiceCloudModel: null,
    });
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.label("OpenRouter model")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Manage key" }));
    yield* play.expect(HtmlLocator.role("dialog", { name: "Manage OpenRouter key" })).toExist();
    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role("dialog", { name: "Manage OpenRouter key" }),
          HtmlLocator.label("OpenRouter model"),
        ),
      )
      .toBeAbsent();
  }).pipe(Effect.provide(voiceApp())),
);

const PERSONAL = SecretProviderId.make("personal");
const withVault = (
  credentials: Partial<ServerSettings["cloudSpeechCredentials"]> = {},
): Omit<PlayHost, "environmentId"> => ({
  serverConfig: {
    featureFlags: { secretProviders: true },
    secretReferences: true,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      secretProviders: {
        [PERSONAL]: {
          kind: SecretProviderKind.make("one_password"),
          label: "Personal",
          config: { account: "my.1password.com" },
        },
      },
      cloudSpeechCredentials: { ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials, ...credentials },
    },
  },
});
const keyWrites = Effect.map(PlayServers, (servers) =>
  servers.primary.voice.cloudKeyWrites.map(({ url, body }) => [url.pathname, body]),
);

it.effect(
  "the read-aloud key dialog saves a secret-provider reference, refusing one that isn't",
  () =>
    Effect.gen(function* () {
      yield* readAloudWith("xai");
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Manage read-aloud key" }));
      yield* play.click(HtmlLocator.label("xAI API key source"));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "select-popup"),
          Locator.text("Personal", { exact: false }),
        ),
      );
      const reference = HtmlLocator.label("xAI API key reference");
      yield* play.type(reference, "not a reference");
      yield* play
        .expect(
          Locator.text("Use a 1Password reference like op://vault/item/field.", { exact: false }),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Save key" })).toBeDisabled();
      yield* play.type(reference, "op://vault/xai/key");
      yield* play.click(HtmlLocator.role("button", { name: "Save key" }));
      yield* play.expect(Locator.text("Manage xAI key", { exact: false })).toBeAbsent();
      assert.deepStrictEqual(yield* keyWrites, [
        [
          "/api/voice/cloud/xai/key",
          `{"key":{"provider":"personal","reference":"op://vault/xai/key"}}`,
        ],
      ]);
    }).pipe(Effect.provide(voiceApp(withVault()))),
);

it.effect("the dictation key dialog opens on its saved reference and saves a new one", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateDevicePreferences({
      voiceDestination: "cloud",
      voiceEnvironmentId: PRIMARY_ENVIRONMENT_ID,
      voiceCloudProvider: "xai",
      voiceCloudModel: null,
    });
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Manage key" }));
    const reference = HtmlLocator.label("xAI API key reference");
    yield* play.expect(reference).toHaveValue("op://vault/xai/old");
    yield* play.type(reference, "op://vault/xai/new");
    yield* play.click(HtmlLocator.role("button", { name: "Save key" }));
    yield* play.expect(Locator.text("Manage xAI key", { exact: false })).toBeAbsent();
    assert.deepStrictEqual(yield* keyWrites, [
      [
        "/api/voice/cloud/xai/key",
        `{"key":{"provider":"personal","reference":"op://vault/xai/new"}}`,
      ],
    ]);
  }).pipe(
    Effect.provide(
      voiceApp({
        ...withVault({ xai: { provider: PERSONAL, reference: "op://vault/xai/old" } }),
        voice: { cloudKeys: { openai: false, xai: true } },
      }),
    ),
  ),
);
