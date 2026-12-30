import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { msg } from "gt-i18n";

import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { watchLinuxColorScheme } from "../electron/LinuxColorScheme.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { linuxTrayIconRegistered } from "./LinuxTrayHost.ts";
import { watchWindowsTaskbarTheme } from "./WindowsTaskbarTheme.ts";

export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (enabled: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopTray") {}

const { logWarning } = makeComponentLogger("desktop-tray");

const followPanelColor = Effect.fn("desktop.tray.followPanelColor")(function (
  tray: Electron.Tray,
  platform: NodeJS.Platform,
  onDarkPanel: string,
  onLightPanel: string,
) {
  return Effect.try({
    try: () => {
      const apply = (isLight: boolean) => {
        if (!tray.isDestroyed()) tray.setImage(isLight ? onLightPanel : onDarkPanel);
      };
      return platform === "win32"
        ? watchWindowsTaskbarTheme(apply)
        : watchLinuxColorScheme((_scheme, prefersLight) => apply(prefersLight));
    },
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const state = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const configureMutex = yield* Semaphore.make(1);
  let tray: Electron.Tray | null = null;
  let panelColorWatcher: { readonly stop: () => void } | null = null;

  const activate = () => {
    void runPromise(
      desktopWindow.activate.pipe(
        Effect.catchCause((cause) => logWarning("failed to focus the desktop window", { cause })),
      ),
    );
  };

  const applyContextMenu = (target: Electron.Tray) => {
    target.setContextMenu(
      Electron.Menu.buildFromTemplate([
        { label: m(msg`Open ${{ appName: environment.displayName }}`), click: activate },
        { type: "separator" },
        {
          label: m(msg`Quit ${{ appName: environment.displayName }}`),
          click: () => {
            void runPromise(electronApp.quit);
          },
        },
      ]),
    );
  };

  const unsubscribeLocaleChange = onLocaleChange(() => {
    if (tray === null) return;
    try {
      applyContextMenu(tray);
    } catch (error) {
      void runPromise(logWarning("failed to refresh the tray menu for locale change", { error }));
    }
  });

  const destroyTray = Effect.sync(() => {
    const previous = tray;
    tray = null;
    panelColorWatcher?.stop();
    panelColorWatcher = null;
    previous?.destroy();
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribeLocaleChange();
    }).pipe(Effect.andThen(Ref.set(state.closeToTray, false)), Effect.andThen(destroyTray)),
  );

  const applyEnabled = Effect.gen(function* () {
    if (tray !== null || environment.platform === "darwin") return;
    const extension = environment.platform === "win32" ? "ico" : "png";
    const [onDarkPanel, onLightPanel] = yield* Effect.all([
      assets.resolveResourcePath(`tray/on-dark-panel.${extension}`),
      assets.resolveResourcePath(`tray/on-light-panel.${extension}`),
    ]);
    // Tray icons need a real image; a missing or undecodable asset leaves the
    // feature off so window close keeps its normal quit behavior.
    const created = yield* Effect.sync(() => {
      const iconPath = Option.getOrNull(onDarkPanel);
      if (iconPath === null) return null;
      const image = Electron.nativeImage.createFromPath(iconPath);
      return image.isEmpty() ? null : new Electron.Tray(image);
    });
    if (created === null) {
      yield* Ref.set(state.closeToTray, false);
      yield* logWarning("no tray icon image is available; close to tray stays off");
      return;
    }
    tray = created;
    tray.setToolTip(environment.displayName);
    applyContextMenu(tray);
    tray.on("click", activate);
    yield* Ref.set(state.closeToTray, true);
    if (Option.isSome(onDarkPanel) && Option.isSome(onLightPanel)) {
      panelColorWatcher = yield* followPanelColor(
        created,
        environment.platform,
        onDarkPanel.value,
        onLightPanel.value,
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Ref.set(state.closeToTray, false).pipe(
        Effect.andThen(
          destroyTray.pipe(
            Effect.catchCause((cleanupCause) =>
              logWarning("failed to destroy the unfinished tray", { cause: cleanupCause }),
            ),
          ),
        ),
        Effect.andThen(logWarning("failed to configure the system tray", { cause })),
      ),
    ),
  );

  // Electron looks for a tray host only when it creates the icon, so an icon older than the host
  // never shows up there.
  const restoreIcon = Effect.gen(function* () {
    if (tray === null || (yield* linuxTrayIconRegistered)) return;
    yield* destroyTray;
    yield* applyEnabled;
  }).pipe(
    configureMutex.withPermits(1),
    Effect.catchCause((cause) =>
      Ref.set(state.closeToTray, false).pipe(
        Effect.andThen(logWarning("failed to restore the tray icon", { cause })),
      ),
    ),
    Effect.withSpan("desktop.tray.restoreIcon"),
  );
  yield* Ref.set(state.restoreTrayIcon, restoreIcon);

  const applyDisabled = Effect.gen(function* () {
    if (tray === null) return;
    yield* Ref.set(state.closeToTray, false);
    yield* destroyTray;
    const mainWindow = yield* electronWindow.currentMainOrFirst;
    if (
      Option.isSome(mainWindow) &&
      !mainWindow.value.isDestroyed() &&
      !mainWindow.value.isVisible()
    ) {
      yield* desktopWindow.activate.pipe(
        Effect.catchCause((cause) =>
          logWarning("failed to reveal the hidden desktop window", { cause }),
        ),
      );
    }
  });

  return DesktopTray.of({
    initialize: clientSettings.get.pipe(
      Effect.flatMap((stored) =>
        Option.isSome(stored) && stored.value.keepRunningInTray ? applyEnabled : Effect.void,
      ),
      // Covers the read too, so a toggle made meanwhile is applied after it, not overwritten.
      configureMutex.withPermits(1),
      Effect.catch((error) =>
        logWarning("could not read client settings for the tray toggle", {
          message: error.message,
        }),
      ),
      Effect.withSpan("desktop.tray.initialize"),
    ),
    configure: Effect.fn("desktop.tray.configure")(function* (enabled) {
      yield* configureMutex
        .withPermits(1)(enabled ? applyEnabled : applyDisabled)
        .pipe(
          Effect.catchCause((cause) => logWarning("failed to update the system tray", { cause })),
        );
    }),
  });
});

export const layer = Layer.effect(DesktopTray, make);
