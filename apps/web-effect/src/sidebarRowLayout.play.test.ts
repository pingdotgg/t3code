import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Html } from "effect/ui/html";

import { FocusOnMount } from "./components/settings/SidebarRowLayoutSettings.ts";
import { SettingsEvents, SettingsProps, SettingsView } from "./components/SettingsView.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import { I18n } from "./i18n/I18n.ts";
import * as Toast from "./ui/Toast.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const testLayer = LayersFixtures.makeTest({ url: "/settings" });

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

const props: SettingsProps = {
  section: "appearance",
  theme: "dark",
  palette: "default",
  inAppNotifications: false,
  serverSummary: null,
  projects: [],
};

const savedLayout = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
  Stream.runHead(api.clientSettings),
).pipe(Effect.map((settings) => Option.getOrThrow(settings).sidebarRowLayout));

const done = Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Done"));

// The preview's sample threads show this machine name while Environment is on a line.
const previewMachine = Locator.inside(
  Locator.attr("data-sidebar-row-preview"),
  Locator.text("Studio Mac"),
);

it.effect("Customize moves an item to Hidden with an arrow key; Reset brings it back", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props);
    const resetRow = HtmlLocator.label("Reset sidebar thread rows to default");
    yield* play.expect(resetRow).toBeAbsent();

    yield* play.click(Locator.text("Customize"));
    yield* play.expect(previewMachine).toExist();

    // Environment sits on the bottom line by default; Down moves it to Hidden.
    const environment = HtmlLocator.label("Move Environment");
    yield* play.focus(environment);
    yield* play.press("ArrowDown");
    const moved = yield* savedLayout;
    // It keeps its position in the line, the first, so it lands before Branch.
    assert.deepStrictEqual(moved["hidden"], ["environment:wide", "branch:wide"]);
    assert.isFalse((moved["bottom"] ?? []).includes("environment:wide"));
    yield* play.expect(previewMachine).toBeAbsent();
    yield* play.expect(Locator.text("Environment moved to Hidden", { exact: false })).toExist();

    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Reset")),
    );
    assert.deepStrictEqual(yield* savedLayout, {});
    yield* play.expect(previewMachine).toExist();

    yield* play.click(done);
    yield* play.expect(previewMachine).toBeAbsent();
    yield* play.expect(resetRow).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "the title stays out of Hidden, a drop moves an item, and the row's Reset restores the default",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(SettingsHarness, props);
      yield* play.click(Locator.text("Customize"));
      // The title never goes to Hidden.
      const title = HtmlLocator.label("Move Thread title");
      yield* play.focus(title);
      yield* play.press("ArrowDown");
      // The moved item mounts again on its new line and takes focus back there.
      yield* play.mounted(title, FocusOnMount);
      yield* play.focus(title);
      yield* play.press("ArrowDown");
      const titled = yield* savedLayout;
      assert.isTrue((titled["bottom"] ?? []).some((item) => item.startsWith("title")));
      assert.isFalse((titled["hidden"] ?? []).some((item) => item.startsWith("title")));

      // Dropping an item on a line's empty space puts it at the end of that line.
      yield* play.drop(HtmlLocator.label("Top"), {
        data: { "application/x-t3-sidebar-row-item": "branch" },
      });
      assert.strictEqual((yield* savedLayout)["top"]?.at(-1), "branch:wide");
      yield* play.click(done);

      const resetRow = HtmlLocator.label("Reset sidebar thread rows to default");
      yield* play.expect(resetRow).toExist();
      yield* play.click(resetRow);
      assert.deepStrictEqual(yield* savedLayout, {});
      yield* play.expect(resetRow).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);
