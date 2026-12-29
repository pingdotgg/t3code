import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { msg, part, plural } from "gt-i18n";

import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { linuxTrayIconRegistered } from "./LinuxTrayHost.ts";

export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (enabled: boolean) => Effect.Effect<void>;
    /**
     * Shows the icon with the number of working agents, on macOS and with the setting off too. Zero
     * means the number is not known, and `null` goes back to the setting. Answers whether the icon
     * shows.
     */
    readonly setWorkingAgents: (agents: number | null) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/window/DesktopTray") {}

const { logWarning } = makeComponentLogger("desktop-tray");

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
  const { platform } = environment;
  let tray: Electron.Tray | null = null;
  let keepRunning = false;
  let workingAgents: number | null = null;

  const activate = () => {
    void runPromise(
      desktopWindow.activate.pipe(
        Effect.catchCause((cause) => logWarning("failed to focus the desktop window", { cause })),
      ),
    );
  };

  const applyContextMenu = (target: Electron.Tray) => {
    const status =
      workingAgents === null
        ? null
        : workingAgents === 0
          ? m(msg("Agents may still be working"))
          : m(
              msg`${plural(
                { count: workingAgents },
                {
                  one: part`${{ count: workingAgents }} agent working`,
                  other: part`${{ count: workingAgents }} agents working`,
                },
              )}`,
            );
    target.setToolTip(status ?? environment.displayName);
    target.setContextMenu(
      Electron.Menu.buildFromTemplate([
        ...(status === null
          ? []
          : [{ label: status, enabled: false }, { type: "separator" as const }]),
        { label: m(msg`Open ${{ appName: environment.displayName }}`), click: activate },
        { type: "separator" },
        {
          label:
            status === null
              ? m(msg`Quit ${{ appName: environment.displayName }}`)
              : m(msg("Stop and quit")),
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
    previous?.destroy();
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribeLocaleChange();
    }).pipe(Effect.andThen(Ref.set(state.closeToTray, false)), Effect.andThen(destroyTray)),
  );

  // Tray icons need a real image; a missing or undecodable asset leaves the
  // feature off so window close keeps its normal quit behavior.
  const trayImage = Effect.gen(function* () {
    const iconPaths = yield* assets.iconPaths;
    if (platform === "win32") return Option.getOrNull(iconPaths.ico);
    const path =
      platform === "darwin" ? yield* assets.resolveResourcePath("trayTemplate.png") : iconPaths.png;
    if (Option.isNone(path)) return null;
    const image = Electron.nativeImage.createFromPath(path.value);
    if (image.isEmpty()) return null;
    if (platform !== "darwin") return image.resize({ width: 32, height: 32 });
    image.setTemplateImage(true);
    return image;
  });

  /** Makes the icon match `keepRunning` and `workingAgents`, and answers whether it shows. */
  const apply = Effect.gen(function* () {
    if (!keepRunning && workingAgents === null) {
      yield* Ref.set(state.closeToTray, false);
      yield* destroyTray;
      return false;
    }
    if (tray === null) {
      const image = yield* trayImage;
      if (image === null) {
        yield* logWarning("no tray icon image is available; the app cannot stay in the tray");
        return false;
      }
      tray = new Electron.Tray(image);
      // On macOS a click opens the menu instead.
      if (platform !== "darwin") tray.on("click", activate);
    }
    applyContextMenu(tray);
    yield* Ref.set(state.closeToTray, keepRunning);
    return true;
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
        Effect.as(false),
      ),
    ),
  );

  // Electron looks for a tray host only when it creates the icon, so an icon older than the host
  // never shows up there.
  const dropUnseenIcon = Effect.gen(function* () {
    if (platform !== "linux" || tray === null || (yield* linuxTrayIconRegistered)) return;
    yield* destroyTray;
  }).pipe(
    Effect.catchCause((cause) => logWarning("failed to remove an unseen tray icon", { cause })),
  );

  yield* Ref.set(
    state.restoreTrayIcon,
    dropUnseenIcon.pipe(
      Effect.andThen(Effect.suspend(() => (tray === null ? apply : Effect.void))),
      configureMutex.withPermits(1),
      Effect.asVoid,
      Effect.withSpan("desktop.tray.restoreIcon"),
    ),
  );

  const applyEnabled = Effect.suspend(() => {
    // Every settings change comes here, and a new menu closes one that is open.
    if (platform === "darwin" || (keepRunning && tray !== null)) return Effect.void;
    keepRunning = true;
    return apply;
  });

  const applyDisabled = Effect.gen(function* () {
    if (!keepRunning) return;
    keepRunning = false;
    if (yield* apply) return;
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
    setWorkingAgents: Effect.fn("desktop.tray.setWorkingAgents")(function (agents) {
      return Effect.suspend(() => {
        if (agents === workingAgents) return Effect.succeed(tray !== null);
        const startsHiding = workingAgents === null;
        workingAgents = agents;
        return startsHiding ? dropUnseenIcon.pipe(Effect.andThen(apply)) : apply;
      }).pipe(configureMutex.withPermits(1));
    }),
  });
});

export const layer = Layer.effect(DesktopTray, make);
