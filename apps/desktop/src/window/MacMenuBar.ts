import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import { HIDE_DOCK_ICON_CHANGED_CHANNEL } from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

class MacMenuBarTrayCreateError extends Schema.TaggedError<MacMenuBarTrayCreateError>()(
  "MacMenuBarTrayCreateError",
  {
    iconPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to create macOS menu bar icon from ${this.iconPath}.`;
  }
}

export interface MacMenuBarTrayHandle {
  readonly setToolTip: (toolTip: string) => void;
  readonly onClick: (listener: () => void) => void;
  readonly onRightClick: (listener: () => void) => void;
  readonly popUpContextMenu: (template: readonly Electron.MenuItemConstructorOptions[]) => void;
  readonly destroy: () => void;
}

export interface MacMenuBarOptions {
  readonly createTray?: (iconPath: string) => MacMenuBarTrayHandle | null;
}

export class MacMenuBar extends Context.Service<
  MacMenuBar,
  {
    readonly configure: Effect.Effect<void>;
    readonly apply: (hideDockIcon: boolean) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/window/MacMenuBar") {}

const { logWarning: logMenuBarWarning } = makeComponentLogger("desktop-menu-bar");

function createElectronTray(iconPath: string): MacMenuBarTrayHandle | null {
  const image = Electron.nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) return null;
  const trayIcon =
    iconPath.endsWith("Template.png") || iconPath.endsWith("Template@2x.png")
      ? image
      : image.resize({ width: 18, height: 18 });
  trayIcon.setTemplateImage(true);
  const tray = new Electron.Tray(trayIcon);
  return {
    setToolTip: (toolTip) => tray.setToolTip(toolTip),
    onClick: (listener) => {
      tray.on("click", listener);
    },
    onRightClick: (listener) => {
      tray.on("right-click", listener);
    },
    popUpContextMenu: (template) => {
      tray.popUpContextMenu(Electron.Menu.buildFromTemplate([...template]));
    },
    destroy: () => {
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}

export const make = Effect.fn("desktop.menuBar.make")(function* (options: MacMenuBarOptions = {}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopAssets = yield* DesktopAssets.DesktopAssets;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runtimeContext = yield* Effect.context<never>();
  const runCallback = Effect.runPromiseWith(runtimeContext);
  const createTray = options.createTray ?? createElectronTray;

  let tray: MacMenuBarTrayHandle | null = null;

  const destroyTray = Effect.sync(() => {
    if (tray === null) return;
    const activeTray = tray;
    tray = null;
    activeTray.destroy();
  });

  yield* Effect.addFinalizer(() => destroyTray);

  const resolveTrayIconPath = Effect.gen(function* () {
    const templateIcon = yield* desktopAssets
      .resolveResourcePath("trayTemplate.png")
      .pipe(Effect.orElseSucceed(() => Option.none<string>()));
    if (Option.isSome(templateIcon)) {
      return templateIcon;
    }
    return (yield* desktopAssets.iconPaths).png;
  });

  const notifyRenderer = Effect.fn("desktop.menuBar.notifyRenderer")(function* (enabled: boolean) {
    const mainWindow = yield* electronWindow.main;
    if (Option.isSome(mainWindow) && !mainWindow.value.isDestroyed()) {
      yield* Effect.sync(() => {
        mainWindow.value.webContents.send(HIDE_DOCK_ICON_CHANGED_CHANNEL, enabled);
      });
    }
  });

  const revealMainWindow = Effect.gen(function* () {
    // Accessory apps (hidden Dock) need steal: true to bring the window above other apps.
    yield* electronApp.focus({ steal: true });
    yield* desktopWindow.activate.pipe(
      Effect.catchCause((cause) =>
        logMenuBarWarning("failed to activate window from menu bar", { cause }),
      ),
    );
  });

  const toggleMainWindow = Effect.gen(function* () {
    const mainWindow = yield* electronWindow.main;
    if (
      Option.isSome(mainWindow) &&
      !mainWindow.value.isDestroyed() &&
      mainWindow.value.isVisible() &&
      mainWindow.value.isFocused()
    ) {
      yield* Effect.sync(() => {
        mainWindow.value.hide();
      });
      return;
    }
    yield* revealMainWindow;
  });

  const apply: (hideDockIcon: boolean) => Effect.Effect<boolean> = Effect.fn(
    "desktop.menuBar.apply",
  )(function* (hideDockIcon) {
    if (environment.platform !== "darwin") {
      return false;
    }

    if (!hideDockIcon) {
      yield* destroyTray;
      yield* electronApp.showDock;
      return false;
    }

    if (tray === null) {
      const iconPath = yield* resolveTrayIconPath;
      if (Option.isNone(iconPath)) {
        yield* logMenuBarWarning("menu bar icon asset not found; keeping Dock icon visible");
        return false;
      }
      const created = yield* Effect.try({
        try: () => createTray(iconPath.value),
        catch: (cause) => new MacMenuBarTrayCreateError({ iconPath: iconPath.value, cause }),
      }).pipe(
        Effect.catch((error) =>
          logMenuBarWarning("failed to create menu bar icon; keeping Dock icon visible", {
            error,
          }).pipe(Effect.as(null)),
        ),
      );
      if (created === null) {
        return false;
      }
      created.setToolTip(environment.displayName);
      created.onClick(() => {
        void runCallback(toggleMainWindow);
      });
      created.onRightClick(() => {
        created.popUpContextMenu([
          {
            label: m(msg("Open T3 Code")),
            click: () => {
              void runCallback(revealMainWindow);
            },
          },
          {
            label: m(msg("Show in Dock")),
            click: () => {
              void runCallback(
                desktopSettings.setHideDockIcon(false).pipe(
                  Effect.catchCause((cause) =>
                    logMenuBarWarning("failed to persist Dock visibility", { cause }),
                  ),
                  Effect.andThen(apply(false)),
                  Effect.andThen(notifyRenderer(false)),
                  Effect.andThen(electronApp.focus({ steal: true })),
                ),
              );
            },
          },
          { type: "separator" },
          {
            label: m(msg("Quit T3 Code")),
            click: () => {
              void runCallback(electronApp.quit);
            },
          },
        ]);
      });
      tray = created;
    }

    yield* electronApp.hideDock;
    return true;
  });

  return MacMenuBar.of({
    configure: Effect.gen(function* () {
      if (environment.platform !== "darwin") return;
      const settings = yield* desktopSettings.get;
      if (settings.hideDockIcon) {
        yield* apply(true);
      }
    }).pipe(Effect.withSpan("desktop.menuBar.configure")),
    apply,
  });
});

export const layer = Layer.effect(MacMenuBar, make());

export const layerNoop = Layer.succeed(
  MacMenuBar,
  MacMenuBar.of({
    configure: Effect.void,
    apply: Effect.fn("MacMenuBar.apply")(() => Effect.succeed(false)),
  }),
);
