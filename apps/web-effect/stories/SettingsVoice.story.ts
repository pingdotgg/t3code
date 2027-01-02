import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { codex, replay } from "../testkit/fixtures/ServerData.ts";
import { DEFAULT_CAPABILITIES, makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const STUDIO = EnvironmentId.make("studio");
const LAPTOP = EnvironmentId.make("laptop");
const popup = Locator.attr("data-slot", "select-popup");
const destination = HtmlLocator.label("Transcribe with");

/** This browser's server transcribes locally and in the cloud; Studio only in the cloud, Laptop only locally. */
const voiceApp = Layer.mergeAll(
  makePlayApp({
    url: "/settings/voice",
    saved: [
      {
        environmentId: STUDIO,
        label: "Studio",
        capabilities: { ...DEFAULT_CAPABILITIES, voiceTranscription: false },
      },
      {
        environmentId: LAPTOP,
        label: "Laptop",
        capabilities: { ...DEFAULT_CAPABILITIES, cloudVoiceTranscription: false },
        voice: { moreModels: [{ id: "laptop-turbo", name: "Laptop Turbo" }] },
      },
    ],
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "voice tells Not set from Off, offers each machine's cloud providers through its own key, and says which can't transcribe",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(destination).toHaveText(/Not set/);
      yield* play.click(destination);
      yield* play.click(Locator.inside(popup, Locator.text("Off")));
      yield* play.expect(destination).toHaveText(/Off/);

      yield* play.click(destination);
      yield* play
        .expect(Locator.inside(popup, Locator.text("Cloud via Local", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(popup, Locator.text("Cloud via Studio", { exact: false })))
        .toExist();
      yield* play.expect(Locator.inside(popup, Locator.text("Laptop"))).toExist();
      yield* play
        .expect(Locator.inside(popup, Locator.text("Cloud via Laptop", { exact: false })))
        .toBeAbsent();

      // Studio has no OpenAI key yet: saving one there enables it for this device.
      yield* play.click(HtmlLocator.label("OpenAI via Studio"));
      yield* play.expect(Locator.text("Use OpenAI for dictation?", { exact: false })).toExist();
      yield* play.type(HtmlLocator.label("OpenAI API key"), "sk-studio-test-key");
      yield* play.click(Locator.text("Save and enable"));
      yield* play.expect(destination).toHaveText(/OpenAI via Studio/);
      yield* play.expect(HtmlLocator.label("Manage key")).toExist();
      const servers = yield* PlayServers;
      assert.lengthOf(servers.get(STUDIO).voice.cloudKeyWrites, 1);
      assert.lengthOf(servers.primary.voice.cloudKeyWrites, 0);

      yield* play.click(destination);
      yield* play.click(Locator.inside(popup, Locator.text("Studio")));
      yield* play
        .expect(
          Locator.text("Studio can’t transcribe audio locally. Choose another destination.", {
            exact: false,
          }),
        )
        .toExist();
    }).pipe(Effect.provide(voiceApp)),
);

it.effect(
  "voice's models follow the machine audio goes to: downloaded and put to use there, unloaded from memory",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const servers = yield* PlayServers;
      const models = HtmlLocator.role("group", { name: "Models" });

      // The page is scoped to this browser's server; Laptop's own catalog shows.
      yield* play.click(destination);
      yield* play.click(Locator.inside(popup, Locator.text("Laptop")));
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.expect(Locator.inside(models, Locator.text("Laptop Turbo"))).toExist();
      yield* play.click(Locator.inside(models, Locator.text("Download")));
      yield* play.click(Locator.inside(models, Locator.text("Use model")));
      yield* play.expect(Locator.inside(models, Locator.text("Download"))).toBeAbsent();
      assert.deepStrictEqual(
        servers.get(LAPTOP).voice.selections.map(({ body }) => body),
        [`{"modelId":"laptop-turbo"}`],
      );
      assert.lengthOf(servers.primary.voice.downloads, 0);

      yield* play.expect(Locator.text("Model memory", { exact: false })).toExist();
      yield* play.click(Locator.text("Unload now"));
      yield* play.expect(Locator.text("No speech model is loaded.", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Unload now" })).toBeDisabled();

      // A machine that can't transcribe offers no model rows.
      yield* play.click(destination);
      yield* play.click(Locator.inside(popup, Locator.text("Studio")));
      yield* play.expect(Locator.text("Laptop Turbo")).toBeAbsent();
      yield* play.expect(HtmlLocator.label("Transcription language")).toBeAbsent();
    }).pipe(Effect.provide(voiceApp)),
);

it.effect("linking a model file that matches no supported model says why (#63646)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(destination);
    yield* play.click(Locator.inside(popup, Locator.text("Local")));
    yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
    const path = HtmlLocator.label("Path to a model file or folder already on this environment");
    yield* play.type(path, "/models/unknown.bin");
    yield* play.submit(path);
    yield* play
      .expect(Locator.text("Could not use a model from that path", { exact: false }))
      .toExist();
    yield* play
      .expect(
        Locator.text(
          "No file at that path matches a supported model variant that is not installed yet.",
          { exact: false },
        ),
      )
      .toExist();
    assert.lengthOf((yield* PlayServers).primary.voice.links, 1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({ url: "/settings/voice", primary: { voice: { modelLinking: true } } }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect(
  "voice keeps this device's preferences read-only while a project is picked, but Refresh microphones still works (#59872, #61950)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const locked = (locator: Locator.Locator) =>
        Locator.inside(Locator.attr("inert", ""), locator);
      yield* play.expect(locked(Locator.attr("aria-label", "Clean up transcripts"))).toExist();
      yield* play.expect(locked(Locator.attr("aria-label", "Read-aloud provider"))).toExist();
      yield* play
        .expect(
          Locator.attr(
            "aria-description",
            "Saved on this device. Select All projects to change it.",
          ),
        )
        .toExist();
      // Refreshing the microphone list changes no preference.
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      const refresh = Locator.attr("aria-label", "Refresh microphones");
      yield* play.expect(refresh).toExist();
      yield* play.expect(locked(refresh)).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({ url: "/settings/voice?project=github.com%2Facme%2Fapp" }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a separate cleanup model starts from a model this environment lists when the text generation model's provider is gone, as apps/web (#66209)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("switch", { name: "Clean up transcripts" }));
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(HtmlLocator.role("switch", { name: "Use a separate cleanup model" }));
      // Claude is no longer installed here, so the switch starts on Codex's first model.
      yield* play.expect(HtmlLocator.role("button", { name: "Cleanup model: GPT-5" })).toExist();
      const settings = (yield* PlayServers).primary.host.serverConfig.settings;
      assert.deepStrictEqual(settings.speechPostProcessingModelSelection, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5",
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/voice",
            primary: {
              serverConfig: {
                providers: [codex, replay],
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  textGenerationModelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-haiku-4-5",
                  },
                },
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "settings search opens Cleanup model with All environments picked, as apps/web (#70981)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      yield* play.click(HtmlLocator.role("switch", { name: "Clean up transcripts" }));
      yield* play.type(search, "cleanup model");
      yield* play.keydown(search, "Enter");
      yield* play
        .expect(Locator.text("Choose its owning scope to continue.", { exact: false }))
        .toBeAbsent();
      yield* play.expect(Locator.attr("id", "speech-post-processing-model")).toExist();
    }).pipe(Effect.provide(voiceApp)),
);

it.effect(
  "settings search finds Cleanup instructions under Advanced, or Clean up transcripts while it is off, as apps/web (#68553)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.role("combobox", { name: "Search settings" });
      const target = Locator.attr("id", "speech-cleanup-instructions");
      yield* play.type(search, "cleanup instructions");
      yield* play.expect(HtmlLocator.role("option", { name: /^Cleanup instructions/ })).toExist();
      // Off, the target is an anchor over the switch that turns cleanup on.
      yield* play.expect(target).toHaveAttribute("aria-hidden", "true");

      yield* play.click(HtmlLocator.role("switch", { name: "Clean up transcripts" }));
      yield* play.expect(target).toBeAbsent();
      // Under Advanced, the Instructions row carries the target.
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.expect(Locator.inside(target, Locator.text("Instructions"))).toExist();
    }).pipe(Effect.provide(voiceApp)),
);
