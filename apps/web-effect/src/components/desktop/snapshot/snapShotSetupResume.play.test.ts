import { Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_CLIENT_SETTINGS,
  type DesktopBridge,
  type DesktopSnapShotState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { I18n } from "../../../i18n/I18n.ts";
import { AppRoute } from "../../../routes.ts";
import * as DesktopHostFixtures from "../../../services/DesktopHost.test-fixtures.ts";
import * as SnapShots from "../../../services/desktop/SnapShots.ts";
import * as LayersFixtures from "../../../services/layers.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "../../../services/SettingsCoreApi.test-fixtures.ts";
import * as T3ServerFixtures from "../../../services/T3Server.test-fixtures.ts";
import * as Toast from "../../../ui/Toast.ts";
import { CheckAuth } from "../../app/appCommands.ts";
import { SnapShotDesktopSettings } from "./SnapShotDesktopSettings.ts";

const RESUME_KEY = "t3code:snap-shot-setup-resume:v1";

const mac: DesktopSnapShotState = {
  mode: "direct",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: false,
  shortcutMessage: null,
  message: null,
  macPermissions: { screenRecording: false, accessibility: false },
};

/** apps/web's localStorage on this origin, for the length of one test. */
const withStorage = <A, E, R>(
  entries: ReadonlyArray<readonly [string, string]>,
  test: (values: Map<string, string>) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const values = new Map(entries);
    vi.stubGlobal("window", {
      localStorage: {
        get length() {
          return values.size;
        },
        key: (index: number) => [...values.keys()][index] ?? null,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
        clear: () => values.clear(),
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    return test(values);
  }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));

const Harness = Html.component({
  name: "SnapShotResumeHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: {},
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => Toast.Provider(h, { children: [SnapShotDesktopSettings(h, { props: {} })] }),
    }),
});

const settingsLayer = (bridge: Partial<DesktopBridge>) =>
  LayersFixtures.makeTestWith(
    { url: "/settings/snap-shot" },
    Layer.mergeAll(
      SettingsCoreApiFixtures.makeMemory({ client: { snapShotEnabled: false } }),
      SnapShots.layerFor(DesktopHostFixtures.fakeDesktopBridge(bridge)),
    ),
  );

it.effect("an interrupted setup reopens at Access, and Finish later forgets it", () =>
  withStorage([[RESUME_KEY, "disabled"]], (values) =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Harness, {});
      yield* play.expect(HtmlLocator.role("button", { name: "Access, step 1" })).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Access, step 1" }))
        .toHaveAttribute("aria-current", "step");
      // Capture was off before setup, so closing is Finish later and leaves it off.
      yield* play.click(HtmlLocator.role("button", { name: "Finish later" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Finish later" })).toBeAbsent();
      assert.isFalse(values.has(RESUME_KEY));
    }).pipe(
      Effect.provide(
        settingsLayer({
          getSnapShotState: async () => mac,
          onSnapShotEvent: () => () => undefined,
        }),
      ),
    ),
  ),
);

it.effect("setup notes how to resume before a macOS permission prompt", () =>
  withStorage([], (values) => {
    const seen: Array<string | undefined> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Harness, {});
      yield* play.click(HtmlLocator.role("switch", { name: "Enable snapshots" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Finish later" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Allow" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Allow" })).toExist();
      assert.deepStrictEqual(seen, ["disabled"]);
      assert.strictEqual(values.get(RESUME_KEY), "disabled");
    }).pipe(
      Effect.provide(
        settingsLayer({
          getSnapShotState: async () => ({
            ...mac,
            macPermissions: { screenRecording: false, accessibility: true },
          }),
          onSnapShotEvent: () => () => undefined,
          setupSnapShot: async () => {
            seen.push(values.get(RESUME_KEY));
          },
        }),
      ),
    );
  }),
);

const checkAuthAt = (bridge: DesktopBridge | null) => {
  const history = Router.memoryHistory("/new");
  return {
    history,
    layer: CheckAuth.layer.pipe(
      Layer.provideMerge(Router.memory({ routes: AppRoute, history })),
      Layer.provide(T3ServerFixtures.makeMemory({ pairedFromUrl: false })),
      Layer.provide(bridge === null ? SnapShots.layerUnavailable : SnapShots.layerFor(bridge)),
    ),
  };
};

it.effect("startup with an interrupted setup opens SnapShot settings in the desktop app only", () =>
  withStorage([[RESUME_KEY, "enabled"]], () =>
    Effect.gen(function* () {
      const desktop = checkAuthAt(DesktopHostFixtures.fakeDesktopBridge());
      yield* CheckAuth.make({}).effect.pipe(Effect.provide(desktop.layer));
      assert.strictEqual(desktop.history.current().url, "/settings/snap-shot");

      const browser = checkAuthAt(null);
      yield* CheckAuth.make({}).effect.pipe(Effect.provide(browser.layer));
      assert.strictEqual(browser.history.current().url, "/new");
    }),
  ),
);

it.effect("startup without an interrupted setup stays where it was", () =>
  withStorage([], () =>
    Effect.gen(function* () {
      const desktop = checkAuthAt(DesktopHostFixtures.fakeDesktopBridge());
      yield* CheckAuth.make({}).effect.pipe(Effect.provide(desktop.layer));
      assert.strictEqual(desktop.history.current().url, "/new");
    }),
  ),
);
