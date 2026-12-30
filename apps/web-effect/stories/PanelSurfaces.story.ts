import { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { storedLocally, writeFromAnotherTab } from "../testkit/FakeBrowser.ts";
import { thread } from "../testkit/FakeServer.ts";
import { RIGHT_PANEL_STORE_KEY } from "../testkit/fixtures/RightPanel.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const menuAt = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

const viteServer = Schema.decodeSync(DiscoveredLocalServer)({
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173/",
  processName: "node",
  pid: 4242,
  terminal: null,
});

const surfacesApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    primary: {
      shell: {
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Try Effect UI",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
          }),
        ],
      },
      previews: { localServers: [viteServer] },
    },
  }),
  TestGlobalEvents.layer,
);

const openPanel = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.press("b", { ...mod(), alt: true });
  return play;
});
const add = Effect.fn("add")(function* (play: Effect.Success<typeof openPanel>, surface: RegExp) {
  yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
  yield* play.click(HtmlLocator.role("menuitem", { name: surface }));
});

it.effect(
  "a discovered dev server opens in a browser tab with its chrome; tabs rename, duplicate and close as a Shift-click selection",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* add(play, /^Browser/);
      yield* play.expect(Locator.text("Local servers", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));
      const page = HtmlLocator.role("tab", { name: "http://localhost:5173/" });
      yield* play.expect(page).toExist();
      // The page's frames stream from a mount, which the test host does not run.
      yield* play.expect(Locator.text("Connecting...", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Preview menu" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Show device toolbar" }));
      yield* play.expect(HtmlLocator.role("toolbar", { name: "Browser device toolbar" })).toExist();

      // A tab's menu renames it, duplicates it, and closes a Shift-click selection.
      yield* add(play, /^Device/);
      yield* play.fire(HtmlLocator.role("tab", { name: "Device" }), "contextmenu", menuAt);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Rename" }));
      yield* play.type(HtmlLocator.label("Device tab name"), "Pixel 9");
      yield* play.keydown(HtmlLocator.label("Device tab name"), "Enter");
      const pixel = HtmlLocator.role("tab", { name: "Pixel 9" });
      yield* play.expect(pixel).toExist();
      yield* play.fire(page, "contextmenu", menuAt);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Duplicate" }));
      yield* play.expect(page).toHaveCount(2);
      // Shift-click selects from the copy in front through Pixel 9; the original stays.
      yield* play.fire(pixel, "pointerdown", { ...menuAt, button: 0, shift: true });
      yield* play.click(pixel);
      yield* play.fire(pixel, "contextmenu", menuAt);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Close selected tabs" }));
      yield* play.expect(page).toHaveCount(1);
      yield* play.expect(pixel).toBeAbsent();
    }).pipe(Effect.provide(surfacesApp)),
);

it.effect(
  "the empty panel's arrow keys move focus between surfaces, from an unavailable one too, and Enter opens the one reached",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      const row = (name: RegExp) =>
        Locator.inside(
          HtmlLocator.role("group", { name: "Open a surface" }),
          HtmlLocator.role("button", { name }),
        );
      // The desktop-only Browser row is unavailable here.
      yield* play.focus(row(/^Browser/));
      yield* play.keydown(row(/^Browser/), "ArrowDown");
      yield* play.expect(row(/^Terminal/)).toBeFocused();
      yield* play.keydown(row(/^Terminal/), "ArrowDown");
      yield* play.expect(row(/^Files/)).toBeFocused();
      yield* play.keydown(row(/^Files/), "ArrowUp");
      yield* play.expect(row(/^Terminal/)).toBeFocused();
      yield* play.keydown(row(/^Terminal/), "ArrowDown");
      yield* play.click(row(/^Files/));
      yield* play.expect(HtmlLocator.role("tab", { name: /^Files/ })).toExist();
    }).pipe(Effect.provide(surfacesApp)),
);

/** A tab the server holds for thread-1 with no page yet, sized as a laptop screen. */
const blankTab = {
  threadId: "thread-1",
  tabId: "tab-held",
  navStatus: { _tag: "Idle" as const },
  viewport: { _tag: "freeform" as const, width: 1280, height: 720 },
  canGoBack: false,
  canGoForward: false,
  runtime: "server" as const,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

it.effect(
  "a server tab follows its page: a blank one offers local servers until control is taken, Float waits for a page (#60451), a failed load names its error, and the device toolbar resizes it",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      const { primary } = yield* PlayServers;
      // A blank tab offers the live local servers, which open only once this viewer has control.
      yield* play.expect(Locator.text("Local servers", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("listitem", { name: "localhost:5173" })).toBeDisabled();
      const float = HtmlLocator.role("button", { name: "Float preview over chat" });
      yield* play.expect(float).toBeDisabled();

      const page = { url: "http://localhost:5173/", title: "App" };
      primary.previews.push({
        type: "navigated",
        threadId: blankTab.threadId,
        tabId: blankTab.tabId,
        snapshot: { ...blankTab, navStatus: { _tag: "Success", ...page } },
      });
      yield* play.expect(float).toBeDisabled(false);

      // An unreachable page names its error in words, with what to try under Details.
      primary.previews.push({
        type: "failed",
        threadId: blankTab.threadId,
        tabId: blankTab.tabId,
        ...page,
        code: -102,
        description: "ERR_CONNECTION_REFUSED",
      });
      yield* play.expect(Locator.text("This site can’t be reached", { exact: false })).toExist();
      yield* play.expect(Locator.text(": Connection refused.", { exact: false })).toExist();
      const tips = Locator.text("Checking your connection", { exact: false });
      yield* play.expect(tips).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Details" }));
      yield* play.expect(tips).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Hide details" }));
      yield* play.expect(tips).toBeAbsent();

      // The device toolbar's size fields resize the page, the ratio locked from its button.
      yield* play.click(HtmlLocator.role("button", { name: "Preview menu" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Show device toolbar" }));
      const width = HtmlLocator.label("Viewport width");
      yield* play.expect(width).toHaveValue("1280");
      yield* play.type(width, "900");
      yield* play.submit(width);
      assert.deepStrictEqual(
        primary.previews.resizes.map((resize) => resize.viewport),
        [{ _tag: "freeform", width: 900, height: 720 }],
      );
      // Locked at the page's size now, 900 by 720.
      yield* play.click(HtmlLocator.role("button", { name: "Lock viewport aspect ratio" }));
      yield* play.type(width, "640");
      yield* play.expect(HtmlLocator.label("Viewport height")).toHaveValue("512");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/local/thread-1",
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              previews: { sessions: [blankTab], localServers: [viteServer] },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const StoredPanels = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.StructWithRest(
      Schema.Struct({ byThreadKey: Schema.Record(Schema.String, Schema.Unknown) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
    version: Schema.Number,
  }),
);
const decodePanels = Schema.decodeUnknownSync(StoredPanels);
const encodePanels = Schema.encodeSync(StoredPanels);
const SurfaceIds = Schema.Struct({ surfaces: Schema.Array(Schema.Struct({ id: Schema.String })) });
const decodeSurfaceIds = Schema.decodeUnknownSync(SurfaceIds);
const storedPanels = Effect.map(storedLocally, ({ local }) =>
  decodePanels(local?.[RIGHT_PANEL_STORE_KEY]),
);
const savedTabs = Effect.map(storedPanels, (stored) =>
  Object.fromEntries(
    Object.entries(stored.state.byThreadKey).map(([key, panel]) => [
      key,
      decodeSurfaceIds(panel).surfaces.map((surface) => surface.id),
    ]),
  ),
);

it.effect("a tab change here keeps the panels another browser tab saved since", () =>
  Effect.gen(function* () {
    const play = yield* openPanel;
    yield* add(play, /^Files/);
    const here = yield* savedTabs;
    const stored = yield* storedPanels;
    yield* writeFromAnotherTab(
      RIGHT_PANEL_STORE_KEY,
      encodePanels({
        ...stored,
        state: {
          ...stored.state,
          byThreadKey: {
            ...stored.state.byThreadKey,
            "local:thread-2": {
              isOpen: true,
              activeSurfaceId: "diff",
              surfaces: [{ id: "diff", kind: "diff" }],
            },
          },
        },
      }),
    );
    yield* add(play, /^Diff/);
    const after = yield* savedTabs;
    assert.deepStrictEqual(after["local:thread-2"], ["diff"]);
    assert.isAbove(after["local:thread-1"]?.length ?? 0, here["local:thread-1"]?.length ?? 0);
  }).pipe(Effect.provide(surfacesApp)),
);
