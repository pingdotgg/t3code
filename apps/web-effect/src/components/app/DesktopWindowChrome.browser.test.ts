import { Html, BrowserHost } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { expect as expectElement } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { DesktopWindowChrome } from "./DesktopWindowChrome.ts";

const Host = Html.component({
  name: "DesktopWindowChromeHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, { props: {}, view: () => DesktopWindowChrome(h, { key: "chrome", props: {} }) }),
});

// The desktop says ⌘Q went down; nothing says it came back up, so the hint stays.
const heldQuit = Layer.effect(
  DesktopShell.DesktopShell,
  Effect.gen(function* () {
    const shell = yield* DesktopShell.DesktopShell;
    return DesktopShell.DesktopShell.of({
      ...shell,
      quitShortcutHints: Stream.make({ state: "down" as const, mode: "hold" as const }).pipe(
        Stream.concat(Stream.never),
      ),
    });
  }),
).pipe(Layer.provide(DesktopShell.layerFor(undefined)));

it.live("the quit hint shows above an open popup, as apps/web (#50989)", () =>
  Effect.gen(function* () {
    // web-effect's dialogs and menus sit in the browser's top layer, above any z-index.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const popup = document.createElement("div");
        popup.popover = "manual";
        popup.style.cssText = "inset: 0; width: 100vw; height: 100vh; margin: 0;";
        popup.textContent = "An open dialog";
        document.body.append(popup);
        popup.showPopover();
        return popup;
      }),
      (popup) => Effect.sync(() => popup.remove()),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));

    const hint = () => container.querySelector('[role="status"]');
    yield* Effect.promise(() => expectElement.poll(hint).not.toBeNull());
    expect(hint()?.textContent).toContain("or press twice to quit");
    const pill = hint()?.firstElementChild;
    // The hint takes no pointer events; let hit-testing see what is painted on top.
    for (const element of [hint(), pill]) {
      if (element instanceof HTMLElement) element.style.pointerEvents = "auto";
    }
    const box = pill?.getBoundingClientRect();
    const painted =
      box === undefined
        ? null
        : document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    expect(pill?.contains(painted ?? null)).toBe(true);
  }).pipe(Effect.provide(Layer.merge(LayersFixtures.layerMemory, heldQuit))),
);
