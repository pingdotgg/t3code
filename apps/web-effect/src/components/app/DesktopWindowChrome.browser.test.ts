import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Html from "effect/ui/html/Html";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { expect as expectElement, vi } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import { DesktopBridgeRef } from "../../lib/desktop.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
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
  }).pipe(Effect.provide(heldQuit)),
);

const SwipeHost = Html.component({
  name: "DesktopWindowChromeSwipeHost",
  props: Schema.Struct({}),
  model: Schema.Array(Schema.String),
  message: Schema.String,
}).make({
  init: ($) => $.set([]),
  update: ($, direction) => [...$.model, direction],
  view: (h, directions) =>
    h.div.attr("data-navigations", directions.join(",")).children(
      I18n(h, {
        props: {},
        view: () =>
          DesktopWindowChrome(h, {
            key: "chrome",
            props: {},
            onEmit: (event) => event.direction,
          }),
      }),
    ),
});

it.live.each([
  [
    "a macOS trackpad swipe opening with one native pixel at 299% zoom navigates",
    1.2 ** 6,
    [[-1 / 1.2 ** 6, 1], ...Array.from({ length: 6 }, () => [-60 / 1.2 ** 6, 60] as const)],
    true,
  ],
  [
    "a macOS trackpad swipe opening on a wheel-notch multiple navigates",
    1,
    [
      [-40, 120],
      [-60, 180],
      [-60, 180],
    ],
    true,
  ],
  [
    "slow macOS mouse wheel notches keep the thread",
    1,
    [
      [-40, 120],
      [-40, 120],
      [-40, 120],
    ],
    false,
  ],
  [
    "two mouse wheel notches at 120% zoom keep the thread",
    1.2,
    [
      [-100, 99],
      [-100, 99],
    ],
    false,
  ],
] as const)("%s, as apps/web (#33924)", ([_name, zoomFactor, events, navigates]) => {
  // The gesture under test ends with the fingers lifting; then a plain forward swipe follows, so
  // a "back" from the first would already be recorded once the "forward" is.
  const lifted = Deferred.makeUnsafe<void>();
  const handled = Deferred.makeUnsafe<void>();
  const shell = Layer.effect(
    DesktopShell.DesktopShell,
    Effect.gen(function* () {
      const base = yield* DesktopShell.DesktopShell;
      return DesktopShell.DesktopShell.of({
        ...base,
        trackpadScroll: Stream.fromEffect(Effect.as(Deferred.await(lifted), "end" as const)).pipe(
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(handled, undefined))),
          Stream.concat(Stream.never),
        ),
      });
    }),
  ).pipe(Layer.provide(DesktopShell.layerFor(undefined)));
  return Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    // The tests' page has no history to go back to; a real swipe needs some.
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        Object.defineProperty(window, "navigation", {
          configurable: true,
          value: { canGoBack: true, canGoForward: true },
        }),
      ),
      () => Effect.sync(() => Reflect.deleteProperty(window, "navigation")),
    );
    // The swipe listener attaches once its subscription starts, after the first render.
    const listening = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const add = window.addEventListener.bind(window);
        const attached = Promise.withResolvers<void>();
        const spy = vi
          .spyOn(window, "addEventListener")
          .mockImplementation(
            (
              type: string,
              ...rest: [EventListenerOrEventListenerObject, (boolean | AddEventListenerOptions)?]
            ) => {
              add(type, ...rest);
              if (type === "wheel") attached.resolve();
            },
          );
        return { spy, attached: attached.promise };
      }),
      ({ spy }) => Effect.sync(() => spy.mockRestore()),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    const bridge: Pick<DesktopBridge, "getWindowZoomFactor"> = {
      getWindowZoomFactor: () => zoomFactor,
    };
    yield* Layer.build(BrowserHost.mount(SwipeHost, {}, container)).pipe(
      Effect.provideService(DesktopBridgeRef, bridge as DesktopBridge),
    );
    yield* Effect.promise(() => listening.attached);
    const target = container.appendChild(document.createElement("div"));
    const wheel = (deltaX: number, wheelDeltaX: number) => {
      // Chromium reads the legacy wheelDeltaX from the init dictionary too.
      const init: WheelEventInit & { readonly wheelDeltaX: number } = {
        deltaX,
        wheelDeltaX,
        bubbles: true,
      };
      target.dispatchEvent(new WheelEvent("wheel", init));
    };
    for (const [deltaX, wheelDeltaX] of events) wheel(deltaX, wheelDeltaX);
    yield* Deferred.succeed(lifted, undefined);
    yield* Deferred.await(handled);
    for (let index = 0; index < 3; index += 1) wheel(50, 50);
    wheel(0, 0);
    yield* Effect.promise(() =>
      expectElement
        .poll(() => container.querySelector("[data-navigations]")?.getAttribute("data-navigations"))
        .toBe(navigates ? "back,forward" : "forward"),
    );
  }).pipe(Effect.provide(shell));
});
