import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { CoreSpeechCatalog } from "../../domain/settings/CoreSettingsDomain.ts";
import { I18n } from "../../i18n/I18n.ts";
import {
  RunModelAction,
  VoiceModelBrowser,
  VoiceModelBrowserMessage,
} from "./VoiceModelBrowser.ts";

const catalog: CoreSpeechCatalog = {
  status: {
    supported: true,
    reason: null,
    modelId: "large",
    model: "Large",
    state: "missing-model",
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    languages: ["en"],
    acceleration: "auto",
    modelUnloadTimeout: "min_15",
    gpuDevices: [],
    benchmarkTier: "accelerated",
    supportsModelLinking: true,
  },
  models: [
    {
      id: "large",
      name: "Large",
      description: "",
      size: 900,
      languages: ["en"],
      accuracy: 1,
      speed: 1,
      recommended: false,
      active: false,
      state: "downloadable",
      downloaded: null,
      supportsStreaming: false,
      supportsTranslation: false,
      supportsLanguageDetection: true,
    },
  ],
};

const download = HtmlLocator.role("button", { name: "Download" });
const useExisting = HtmlLocator.label("Path to a model file or folder already on this environment");

describe("Voice model browser permissions, as apps/web's useEnvironmentScope", () => {
  it.effect("without settings-write the model controls are disabled", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VoiceModelBrowser, {
        environmentId: EnvironmentId.make("local"),
        part: "models",
        language: "auto",
        active: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("catalog", catalog)
        .loaded("client", DEFAULT_CLIENT_SETTINGS)
        .loaded("grants", { authenticated: true, scopes: ["filesystem:read"], failed: false })
        .expect(download)
        .toHaveAttribute("disabled");
    }),
  );

  it.effect("without file access Use existing is hidden; with both, everything is usable", () =>
    Effect.gen(function* () {
      const reader = yield* HtmlScene.make(VoiceModelBrowser, {
        environmentId: EnvironmentId.make("local"),
        part: "models",
        language: "auto",
        active: false,
      });
      reader
        .shared(I18n, { locale: "en" })
        .loaded("catalog", catalog)
        .loaded("client", DEFAULT_CLIENT_SETTINGS)
        .loaded("grants", { authenticated: true, scopes: ["settings:write"], failed: false })
        .expect(useExisting)
        .toBeAbsent();

      const owner = yield* HtmlScene.make(VoiceModelBrowser, {
        environmentId: EnvironmentId.make("local"),
        part: "models",
        language: "auto",
        active: false,
      });
      owner
        .shared(I18n, { locale: "en" })
        .loaded("catalog", catalog)
        .loaded("client", DEFAULT_CLIENT_SETTINGS)
        .loaded("grants", {
          authenticated: true,
          scopes: ["settings:write", "filesystem:read"],
          failed: false,
        })
        .expect(useExisting)
        .toExist()
        .expect(download)
        .toHaveAttribute("disabled", false);
    }),
  );
});

describe("Voice's Model line, as apps/web's SpeechModelSummaryRow", () => {
  it.effect("offers the missing model, and Download installs it as the one in use", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VoiceModelBrowser, {
        environmentId: EnvironmentId.make("local"),
        part: "summary",
        language: "en",
        active: false,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("catalog", catalog)
        .loaded("client", DEFAULT_CLIENT_SETTINGS)
        .loaded("grants", { authenticated: true, scopes: ["settings:write"], failed: false })
        .expect(HtmlLocator.role("status"))
        .toHaveCount(0);
      s.click(download).expectExact(RunModelAction);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        environmentId: EnvironmentId.make("local"),
        action: { _tag: "Install", modelId: "large" },
        failureTitle: "Could not download the model",
      });
      s.resolve(
        RunModelAction,
        VoiceModelBrowserMessage.CompletedAction({
          action: { _tag: "Install", modelId: "large" },
          failure: null,
        }),
      );
    }),
  );
});
