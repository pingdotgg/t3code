import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { loadLocale } from "../src/i18n/messages.ts";
import { AppRoute } from "../src/routes.ts";
import { RestoreThemeEditorOpener } from "../src/components/settings/themeEditorInspect.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

const settingsApp = (url: string) => Layer.mergeAll(makePlayApp({ url }), TestGlobalEvents.layer);

const paperTheme = JSON.stringify({
  version: 1,
  name: "Paper",
  appearance: "light",
  colors: { canvas: "#fafaf7" },
});

it.effect(
  "appearance toggles thread details, follows the system, and imports a theme used for one mode",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.label("Thread details: 11 of 16 on"));
      yield* play.click(HtmlLocator.label("Machine load"));
      yield* play.expect(HtmlLocator.label("Thread details: 12 of 16 on")).toExist();
      yield* play.click(HtmlLocator.label("Reset thread details to default"));
      yield* play.expect(HtmlLocator.label("Thread details: 11 of 16 on")).toExist();

      yield* play.click(HtmlLocator.label("Use dark mode"));
      yield* play
        .expect(HtmlLocator.label("Use dark mode"))
        .toHaveAttribute("aria-pressed", "true");
      yield* play.click(HtmlLocator.label("Follow the system appearance"));
      yield* play
        .expect(HtmlLocator.label("Follow the system appearance"))
        .toHaveAttribute("aria-pressed", "true");

      yield* play.click(Locator.text("Add theme", { exact: false }));
      yield* play.type(HtmlLocator.label("Theme JSON"), paperTheme);
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-panel"),
          Locator.text("Add theme", { exact: false }),
        ),
      );
      yield* play.expect(HtmlLocator.label("Use Paper theme, currently active")).toExist();

      // Halves: Grove for dark, Paper stays for light.
      yield* play.click(HtmlLocator.label("Use Grove dark mode"));
      yield* play.click(HtmlLocator.label("Use dark mode"));
      yield* play.expect(HtmlLocator.label("Use Grove theme, currently active")).toExist();
      yield* play.click(HtmlLocator.label("Use light mode"));
      yield* play.expect(HtmlLocator.label("Use Paper theme, currently active")).toExist();
    }).pipe(Effect.provide(settingsApp("/settings/appearance"))),
);

it.effect(
  "the theme editor filters colors ignoring accents (#52320), spotlights a color, and merges a same-named theme's other palette",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(Locator.text("Add theme", { exact: false }));
      yield* play.type(HtmlLocator.label("Theme JSON"), paperTheme.replace("Paper", "Café"));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-panel"),
          Locator.text("Add theme", { exact: false }),
        ),
      );

      yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
      const filter = HtmlLocator.label("Filter colors");
      const role = (name: string) => Locator.attr("data-theme-color-role", name);
      yield* play.type(filter, "Bördér");
      yield* play.expect(role("border")).toExist();
      yield* play.expect(role("canvas")).toBeAbsent();
      yield* play.keydown(filter, "Escape");
      yield* play.expect(filter).toHaveValue("");
      yield* play.expect(role("canvas")).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Show Background usage" }));
      yield* play
        .expect(HtmlLocator.role("dialog", { name: "Create theme" }))
        .toHaveText(/Background · \d+ uses?/);

      // The same name with its accent written as a separate mark is the same theme.
      yield* play.type(HtmlLocator.label("Theme name"), "Café");
      yield* play.expect(HtmlLocator.label("Theme appearance")).toHaveText(/Dark/);
      yield* play.click(HtmlLocator.role("button", { name: "Add dark palette" }));
      yield* play.expect(HtmlLocator.label("Edit Café")).toHaveCount(1);
      yield* play.click(HtmlLocator.label("Use Café dark mode"));
      yield* play.click(HtmlLocator.label("Use dark mode"));
      yield* play.expect(HtmlLocator.label("Use Café theme, currently active")).toExist();
    }).pipe(Effect.provide(settingsApp("/settings/appearance"))),
);

it.effect("General's Language row switches the app's language live, search included", () =>
  Effect.gen(function* () {
    // The catalog is a lazy chunk; load it first so the switch settles inside the step.
    assert.isTrue(yield* loadLocale("de"));
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Notifications", { exact: false })).toExist();
    yield* play.click(HtmlLocator.label("Language"));
    yield* play.click(Locator.text("Deutsch", { exact: false }));
    yield* play.expect(Locator.text("Benachrichtigungen", { exact: false })).toExist();
    yield* play.type(
      HtmlLocator.role("combobox", { name: "Einstellungen durchsuchen" }),
      "Tastenkürzel zum Senden",
    );
    yield* play.expect(Locator.text("Tastenkürzel zum Senden", { exact: false })).toExist();
  }).pipe(Effect.provide(settingsApp("/settings/general"))),
);

it.effect("creating a light theme keeps the dark theme in use, as apps/web (#66739)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.label("Use Grove dark mode"));
    yield* play.click(HtmlLocator.label("Use light mode"));
    yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
    const editor = HtmlLocator.role("dialog", { name: "Create theme" });
    yield* play.type(HtmlLocator.label("Theme name"), "Dawn");
    yield* play.expect(HtmlLocator.label("Theme appearance")).toHaveText(/Light/);
    yield* play.click(Locator.inside(editor, HtmlLocator.role("button", { name: "Create theme" })));
    yield* play.expect(HtmlLocator.label("Use Dawn theme, currently active")).toExist();
    yield* play.click(HtmlLocator.label("Use dark mode"));
    yield* play.expect(HtmlLocator.label("Use Grove theme, currently active")).toExist();
  }).pipe(Effect.provide(settingsApp("/settings/appearance"))),
);

it.effect("duplicating a theme keeps its light and dark palettes, as apps/web (#67721)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // The standard theme has no stored definition, so its copy takes its palettes another way.
    for (const name of ["Grove", "T3 Code"]) {
      yield* play.click(HtmlLocator.role("button", { name: `Duplicate ${name}` }));
      const editor = HtmlLocator.role("dialog", { name: "Create theme" });
      yield* play.click(
        Locator.inside(editor, HtmlLocator.role("button", { name: "Create theme" })),
      );
      yield* play.expect(HtmlLocator.label(`Use ${name} copy light mode`)).toExist();
      yield* play.expect(HtmlLocator.label(`Use ${name} copy dark mode`)).toExist();
    }
  }).pipe(Effect.provide(settingsApp("/settings/appearance"))),
);

it.effect("a theme color takes bare hex at once and shorthand on Enter, as apps/web (#68392)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
    const row = Locator.attr("data-theme-color-role", "canvas");
    yield* play.click(HtmlLocator.label("Choose Background color"));
    const hex = HtmlLocator.label("Background picker hex value");
    yield* play.type(hex, "123456");
    yield* play.expect(row).toHaveText(/#123456/);
    // Three digits is usually a longer hex mid-typing, so it waits for Enter.
    yield* play.type(hex, "abc");
    yield* play.expect(row).toHaveText(/#123456/);
    yield* play.keydown(hex, "Enter");
    yield* play.expect(row).toHaveText(/#aabbcc/);
  }).pipe(Effect.provide(settingsApp("/settings/appearance"))),
);

it.effect(
  "the theme editor gives focus back to what opened it once it closes, as apps/web (#68619)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Create theme" }));
      // The mount's body runs only in a browser; it refocuses the opener once the panel is gone.
      yield* play.expectMount(
        HtmlLocator.role("dialog", { name: "Create theme" }),
        RestoreThemeEditorOpener({}),
      );
    }).pipe(Effect.provide(settingsApp("/settings/appearance"))),
);
