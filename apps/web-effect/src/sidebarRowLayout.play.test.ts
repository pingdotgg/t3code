import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, type TestHost } from "effect/ui/testing";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Html } from "effect/ui/html";

import { FocusOnMount } from "./components/settings/SidebarRowLayoutSettings.ts";
import { SettingsEvents, SettingsProps, SettingsView } from "./components/SettingsView.ts";
import { SIDEBAR_DEFAULT_WIDTH } from "./components/sidebar/sidebarSchema.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import { I18n } from "./i18n/I18n.ts";
import * as Toast from "./ui/Toast.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const LANES = ["top", "middle", "bottom", "hidden"];

// TestHost has no layout, so boxes are laid out here: each lane 100px below the last, its items
// 10px wide at its left edge, and anything else (the preview's box) 1000px wide.
const measure = (element: Element): Html.Rect => {
  const attrs = (element as unknown as TestHost.TestElement).attrs;
  const lane = LANES.indexOf(attrs["data-layout-line"] ?? attrs["data-layout-item-line"] ?? "");
  const box = (left: number, top: number, width: number, height: number) => ({
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  });
  if (lane < 0) return box(0, 0, 1000, 400);
  return attrs["data-layout-key"] === undefined
    ? box(0, lane * 100, 600, 40)
    : box(0, lane * 100 + 5, 10, 30);
};

const testLayer = LayersFixtures.makeTestWith(
  { url: "/settings" },
  TestHtmlHost.layer({ measure }),
);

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

// With several environments, the preview's remote sample threads show this machine name.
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
    // One environment names no second machine; several put some samples on Studio Mac.
    yield* play.expect(previewMachine).toBeAbsent();
    yield* play.click(Locator.text("Multiple environments"));
    yield* play.expect(previewMachine).toExist();
    yield* play.click(Locator.text("One environment"));
    yield* play.expect(previewMachine).toBeAbsent();
    yield* play.click(Locator.text("Multiple environments"));

    // Environment sits on the bottom line by default; Down moves it to Hidden.
    yield* play.focus(HtmlLocator.label("Move Environment"));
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

      // A pointer drag lifts a copy of the item and marks the drop spot; release moves it there.
      const terminals = HtmlLocator.label("Move Running terminals");
      const pointer = (x: number, y: number) => ({
        button: 0,
        x,
        y,
        pointerId: 1,
        pointerType: "mouse",
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      });
      const overlay = Locator.attr("data-layout-overlay");
      yield* play.fire(terminals, "pointerdown", pointer(5, 220));
      yield* play.expect(overlay).toBeAbsent();
      yield* play.fire(terminals, "pointermove", pointer(500, 320));
      yield* play.fire(terminals, "pointermove", pointer(501, 320));
      yield* play
        .expect(Locator.inside(overlay, Locator.text("Running terminals", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(HtmlLocator.label("Hidden"), Locator.attr("data-insertion-mark")))
        .toExist();
      yield* play.fire(terminals, "pointerup", pointer(501, 320));
      assert.deepStrictEqual((yield* savedLayout)["hidden"], ["branch:wide", "terminals"]);
      yield* play.expect(overlay).toBeAbsent();

      // A quick release, with no move after the one that starts the drag, drops where it lands.
      yield* play.fire(terminals, "pointerdown", pointer(5, 320));
      yield* play.fire(terminals, "pointermove", pointer(500, 20));
      yield* play.fire(terminals, "pointerup", pointer(500, 20));
      const quick = yield* savedLayout;
      assert.isTrue((quick["top"] ?? []).includes("terminals"));
      assert.deepStrictEqual(quick["hidden"], ["branch:wide"]);
      yield* play.click(done);

      const resetRow = HtmlLocator.label("Reset sidebar thread rows to default");
      yield* play.expect(resetRow).toExist();
      yield* play.click(resetRow);
      assert.deepStrictEqual(yield* savedLayout, {});
      yield* play.expect(resetRow).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("Randomize draws a new sample mix; the preview starts at the sidebar's width", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(SettingsHarness, props);
    yield* play.click(Locator.text("Customize"));
    const secondRow = (title: string) =>
      Locator.inside(Locator.attr("data-preview-row", "1"), Locator.text(title, { exact: false }));
    yield* play.expect(secondRow("Rename the settings sections")).toExist();

    // A fixed seed, so the mix it draws is known.
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    yield* play
      .click(Locator.text("Randomize"))
      .pipe(Effect.ensuring(Effect.sync(() => random.mockRestore())));
    yield* play.expect(secondRow("Rename the settings sections")).toBeAbsent();
    yield* play.expect(secondRow("Quick question about the sidebar")).toExist();

    const width = HtmlLocator.label("Preview width");
    yield* play.expect(width).toHaveAttribute("aria-valuenow", String(SIDEBAR_DEFAULT_WIDTH));
    yield* play.keydown(width, "ArrowRight");
    yield* play.expect(width).toHaveAttribute("aria-valuenow", String(SIDEBAR_DEFAULT_WIDTH + 16));
  }).pipe(Effect.provide(testLayer)),
);
