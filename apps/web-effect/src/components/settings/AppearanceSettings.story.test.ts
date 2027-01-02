import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import { DEFAULT_CORE_DEVICE_PREFERENCES } from "../../domain/settings/CoreSettingsDomain.ts";
import { AppearanceSettings } from "./AppearanceSettings.ts";
import { DiscoverInstalledFonts } from "../../queries/LiveInstalledFonts.ts";
import { CoreFormMessage, UpdateClientSettings } from "./CoreSettingsForm.ts";

const props = { serverSummary: null, projects: [], environmentId: null };

const typedCodeFont = (family: string) =>
  Effect.map(Story.make(AppearanceSettings, props), (s) =>
    s
      .keepPending("theme")
      .loaded("installedFonts", { status: "unavailable" })
      .loaded("client", DEFAULT_CLIENT_SETTINGS)
      .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
      .send(CoreFormMessage.UpdatedFontFamily({ key: "fontFamilyCode", value: family }))
      // Committed inside the check's debounce, before the answer arrives.
      .keepPending("fontCode")
      .send(CoreFormMessage.CommittedFontFamily({ key: "fontFamilyCode" })),
  );

describe("AppearanceSettings fonts", () => {
  it.effect("waits for the device's check, then saves a family it accepts", () =>
    Effect.gen(function* () {
      const s = yield* typedCodeFont(" JetBrains Mono ");
      // Nothing is saved until the answer arrives.
      s.expectNone();
      assert.deepStrictEqual(s.model.pendingFonts, ["fontFamilyCode"]);

      s.loaded("fontCode", null).expectExact(UpdateClientSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        patch: { fontFamilyCode: "JetBrains Mono" },
      });
      s.resolve(UpdateClientSettings, Component.noop);
      assert.deepStrictEqual(s.model.pendingFonts, []);
      assert.deepStrictEqual(s.model.fonts.edited, []);
    }),
  );

  it.effect("keeps a refused family unsaved and shows why", () =>
    Effect.gen(function* () {
      const s = yield* typedCodeFont("Comic Sans");
      s.loaded("fontCode", '"Comic Sans" isn\'t monospace').expectNone();
      assert.deepStrictEqual(s.model.pendingFonts, []);
      assert.deepStrictEqual(s.model.fonts.values.fontFamilyCode, "Comic Sans");
    }),
  );
});

describe("AppearanceSettings font list", () => {
  it.effect("asks for the installed fonts on focus, then saves the family picked from them", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppearanceSettings, props);
      s.keepPending("theme")
        .loaded("installedFonts", { status: "unknown" })
        .loaded("client", DEFAULT_CLIENT_SETTINGS)
        .loaded("device", DEFAULT_CORE_DEVICE_PREFERENCES)
        .send(CoreFormMessage.FocusedFontFamily({ key: "fontFamilySans" }))
        .expectExact(DiscoverInstalledFonts)
        .resolve(DiscoverInstalledFonts, undefined);
      assert.strictEqual(s.model.fontFocus, "fontFamilySans");
      s.loaded("installedFonts", { status: "granted", families: ["Inter"] })
        .send(CoreFormMessage.PickedFontFamily({ key: "fontFamilySans", family: "Inter" }))
        .expectExact(UpdateClientSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, { patch: { fontFamilySans: "Inter" } });
      assert.strictEqual(s.model.fontFocus, null);
      s.resolve(UpdateClientSettings, Component.noop);
    }),
  );
});
