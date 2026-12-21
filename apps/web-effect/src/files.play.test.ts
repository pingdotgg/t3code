import { ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import * as Schema from "effect/Schema";

import { DiffView, DiffViewProps } from "./components/DiffView.ts";
import { I18n } from "./i18n/I18n.ts";
import { Toast } from "./ui/index.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "./lib/keybindings.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

// Side chat tabs hold a composer, which links to the threads it starts, so a Router is there.
const testLayer = LayersFixtures.makeTest({ url: "/" });

// Both components read the UI locale from the I18n owner App puts above them.
const HostedDiffView = Html.component({
  name: "HostedDiffView",
  props: DiffViewProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        // A side chat's composer posts its errors as toasts.
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => DiffView(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

const panelProps = {
  cwd: "/repo/codething-mvp",
  files: [],
  theme: "dark" as const,
  threadId: ThreadId.make("thread-files"),
  environmentId: memoryEnvironmentId,
  turnCount: 2,
};

it.effect("opens a discovered dev server in a browser tab and drives its chrome", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-browser"),
    });

    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.expect(HtmlLocator.role("menuitem", { name: /^Device/ })).toExist();
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Browser/ }));
    yield* play.expect(Locator.text("Local servers")).toExist();
    yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));

    yield* play.expect(HtmlLocator.role("tab", { name: "http://localhost:5173/" })).toExist();
    yield* play.expect(Locator.text("Connecting...")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Preview menu" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Show device toolbar" }));
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Browser device toolbar" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Close http://localhost:5173/" }));
    yield* play.expect(HtmlLocator.role("tab", { name: "http://localhost:5173/" })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("renames a device tab, duplicates a browser tab and closes a Shift-click selection", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-tab-menu"),
    });
    const menuAt = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Device/ }));
    yield* play.fire(HtmlLocator.role("tab", { name: "Device" }), "contextmenu", menuAt);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Rename" }));
    yield* play.type(HtmlLocator.label("Device tab name"), "Pixel 9");
    yield* play.keydown(HtmlLocator.label("Device tab name"), "Enter");
    yield* play.expect(HtmlLocator.role("tab", { name: "Pixel 9" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Browser/ }));
    yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));
    const page = HtmlLocator.role("tab", { name: "http://localhost:5173/" });
    yield* play.fire(page, "contextmenu", menuAt);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Duplicate" }));
    yield* play.expect(page).toHaveCount(2);

    yield* play.fire(HtmlLocator.role("tab", { name: "Pixel 9" }), "pointerdown", {
      ...menuAt,
      button: 0,
      shift: true,
    });
    yield* play.click(HtmlLocator.role("tab", { name: "Pixel 9" }));
    yield* play.fire(HtmlLocator.role("tab", { name: "Pixel 9" }), "contextmenu", menuAt);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Close selected tabs" }));
    yield* play.expect(page).toBeAbsent();
    yield* play.expect(HtmlLocator.role("tab", { name: "Pixel 9" })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("starts a side chat after the first message and closes it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-side"),
      sideChats: { hasMessages: false },
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Side chat/ }));
    yield* play.expect(HtmlLocator.role("tab", { name: /Side chat/ })).toBeAbsent();

    const started = yield* HtmlPlay.make(HostedDiffView, {
      ...panelProps,
      threadId: ThreadId.make("thread-side-ready"),
      sideChats: { hasMessages: true },
    });
    yield* started.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* started.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* started.click(HtmlLocator.role("menuitem", { name: /Side chat/ }));
    yield* started.expect(HtmlLocator.role("tab", { name: /Side chat/ })).toExist();
    // Until its thread loads, the tab is drawn as apps/web draws an unloaded side thread: a subagent.
    yield* started.click(HtmlLocator.role("button", { name: /^Close( side chat)?$/ }));
    yield* started.expect(HtmlLocator.role("tab", { name: /Side chat/ })).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        ServerConfigFixtures.makeMemory(
          ServerConfigFixtures.serverConfig({
            keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
            environment: { capabilities: { sideChats: true } },
          }),
        ),
      ),
    ),
  ),
);
