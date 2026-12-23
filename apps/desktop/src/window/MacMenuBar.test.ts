import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import * as MacMenuBar from "./MacMenuBar.ts";

interface FakeTray {
  readonly iconPath: string;
  toolTip: string;
  destroyed: boolean;
  clickListener: (() => void) | undefined;
  rightClickListener: (() => void) | undefined;
  lastMenuTemplate: readonly Electron.MenuItemConstructorOptions[] | undefined;
  readonly handle: MacMenuBar.MacMenuBarTrayHandle;
}

function makeFakeTray(iconPath: string): FakeTray {
  const state: FakeTray = {
    iconPath,
    toolTip: "",
    destroyed: false,
    clickListener: undefined,
    rightClickListener: undefined,
    lastMenuTemplate: undefined,
    handle: {
      setToolTip: (toolTip) => {
        state.toolTip = toolTip;
      },
      onClick: (listener) => {
        state.clickListener = listener;
      },
      onRightClick: (listener) => {
        state.rightClickListener = listener;
      },
      popUpContextMenu: (template) => {
        state.lastMenuTemplate = template;
      },
      destroy: () => {
        state.destroyed = true;
      },
    },
  };
  return state;
}

function makeTestHarness(options: {
  readonly platform?: NodeJS.Platform;
  readonly hideDockIcon?: boolean;
  readonly createTray?: (iconPath: string) => MacMenuBar.MacMenuBarTrayHandle | null;
  readonly onShowDock?: () => void;
  readonly mainWindow?: {
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    isFocused: () => boolean;
    hide: () => void;
    webContents?: {
      send: (channel: string, value: unknown) => void;
    };
  } | null;
}) {
  const events: Array<string> = [];
  const trays: Array<FakeTray> = [];

  const createTray =
    options.createTray ??
    ((iconPath: string) => {
      const tray = makeFakeTray(iconPath);
      trays.push(tray);
      return tray.handle;
    });

  const layer = Layer.effect(MacMenuBar.MacMenuBar, MacMenuBar.make({ createTray })).pipe(
    Layer.provideMerge(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        hideDockIcon: options.hideDockIcon ?? false,
      }),
    ),
    Layer.provide(
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: options.platform ?? "darwin",
        displayName: "T3 Code (Beta)",
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.provide(
      Layer.succeed(DesktopAssets.DesktopAssets, {
        iconPaths: Effect.succeed({
          ico: Option.none(),
          icns: Option.none(),
          png: Option.some("/assets/icon.png"),
        }),
        resolveResourcePath: (fileName) =>
          Effect.succeed(
            fileName === "trayTemplate.png"
              ? Option.some("/resources/trayTemplate.png")
              : Option.none(),
          ),
      }),
    ),
    Layer.provide(
      Layer.succeed(DesktopWindow.DesktopWindow, {
        activate: Effect.sync(() => {
          events.push("window.activate");
        }),
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ElectronApp.ElectronApp, {
        hideDock: Effect.sync(() => {
          events.push("dock.hide");
        }),
        showDock: Effect.sync(() => {
          events.push("dock.show");
          options.onShowDock?.();
        }),
        focus: (focusOptions?: Electron.FocusOptions) =>
          Effect.sync(() => {
            events.push(`app.focus:${focusOptions?.steal === true ? "steal" : "normal"}`);
          }),
        quit: Effect.sync(() => {
          events.push("app.quit");
        }),
      } as unknown as ElectronApp.ElectronApp["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ElectronWindow.ElectronWindow, {
        main: Effect.succeed(
          options.mainWindow
            ? Option.some(options.mainWindow as unknown as Electron.BrowserWindow)
            : Option.none(),
        ),
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
    ),
  );

  return { layer, events, trays };
}

describe("MacMenuBar", () => {
  it.effect("creates a tray icon and hides the Dock icon on macOS, then restores on disable", () =>
    Effect.gen(function* () {
      const harness = makeTestHarness({});
      yield* Effect.gen(function* () {
        const menuBar = yield* MacMenuBar.MacMenuBar;
        assert.isTrue(yield* menuBar.apply(true));
        assert.strictEqual(harness.trays.length, 1);
        assert.strictEqual(harness.trays[0]?.iconPath, "/resources/trayTemplate.png");
        assert.strictEqual(harness.trays[0]?.toolTip, "T3 Code (Beta)");
        assert.deepEqual(harness.events, ["dock.hide"]);

        assert.isFalse(yield* menuBar.apply(false));
        assert.isTrue(harness.trays[0]?.destroyed);
        assert.deepEqual(harness.events, ["dock.hide", "dock.show"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the Dock icon visible when tray creation fails", () =>
    Effect.gen(function* () {
      const harness = makeTestHarness({
        createTray: () => null,
      });
      yield* Effect.gen(function* () {
        const menuBar = yield* MacMenuBar.MacMenuBar;
        assert.isFalse(yield* menuBar.apply(true));
        assert.deepEqual(harness.events, []);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("toggles main window visibility on click and restores Dock from context menu", () =>
    Effect.gen(function* () {
      let visible = true;
      let focused = true;
      const dockRestored = yield* Deferred.make<void>();
      const harness = makeTestHarness({
        hideDockIcon: true,
        onShowDock: () => {
          Deferred.doneUnsafe(dockRestored, Exit.void);
        },
        mainWindow: {
          isDestroyed: () => false,
          isVisible: () => visible,
          isFocused: () => focused,
          hide: () => {
            visible = false;
            focused = false;
            harness.events.push("window.hide");
          },
          webContents: {
            send: (channel, value) => {
              harness.events.push(`ipc.send:${channel}:${String(value)}`);
            },
          },
        },
      });
      yield* Effect.gen(function* () {
        const menuBar = yield* MacMenuBar.MacMenuBar;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* menuBar.configure;
        assert.strictEqual(harness.trays.length, 1);

        harness.trays[0]?.clickListener?.();
        yield* Effect.yieldNow;
        assert.include(harness.events, "window.hide");

        harness.trays[0]?.clickListener?.();
        yield* Effect.yieldNow;
        assert.include(harness.events, "app.focus:steal");
        assert.include(harness.events, "window.activate");

        harness.trays[0]?.rightClickListener?.();
        const showInDockItem = harness.trays[0]?.lastMenuTemplate?.find(
          (item) => item.label === "Show in Dock",
        );
        assert.isDefined(showInDockItem?.click);
        showInDockItem?.click?.(undefined as never, undefined as never, undefined as never);
        yield* Deferred.await(dockRestored);
        assert.isFalse((yield* settings.get).hideDockIcon);
        assert.isTrue(harness.trays[0]?.destroyed);
        assert.include(harness.events, "dock.show");
        assert.include(harness.events, "ipc.send:desktop:hide-dock-icon-changed:false");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("is a no-op on non-macOS platforms", () =>
    Effect.gen(function* () {
      const harness = makeTestHarness({ platform: "linux", hideDockIcon: true });
      yield* Effect.gen(function* () {
        const menuBar = yield* MacMenuBar.MacMenuBar;
        yield* menuBar.configure;
        assert.isFalse(yield* menuBar.apply(true));
        assert.strictEqual(harness.trays.length, 0);
        assert.deepEqual(harness.events, []);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
