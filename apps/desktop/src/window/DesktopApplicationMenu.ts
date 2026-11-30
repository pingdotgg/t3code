import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DesktopUpdateChannel } from "@t3tools/contracts";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { applyLanguage, m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopLiveBuildUpgrade from "../liveBuild/DesktopLiveBuildUpgrade.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

export class DesktopApplicationMenuActionError extends Schema.TaggedError<DesktopApplicationMenuActionError>()(
  "DesktopApplicationMenuActionError",
  {
    action: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop menu action "${this.action}" failed.`;
  }
}

export class DesktopApplicationMenu extends Context.Service<
  DesktopApplicationMenu,
  {
    readonly configure: Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopApplicationMenu") {}

type DesktopApplicationMenuRuntimeServices =
  | DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade
  | DesktopUpdates.DesktopUpdates
  | DesktopWindow.DesktopWindow
  | ElectronDialog.ElectronDialog;

const { logInfo: logUpdaterInfo } = makeComponentLogger("desktop-updater");

const { logError: logMenuError } = makeComponentLogger("desktop-menu");

const dispatchMenuAction = Effect.fn("desktop.menu.dispatchMenuAction")(function* (
  action: string,
): Effect.fn.Return<void, DesktopWindow.DesktopWindowError, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.dispatchMenuAction(action, {
    reveal: action !== "paste-as-text",
  });
});

const zoomMainWindow = Effect.fn("desktop.menu.zoomMainWindow")(function* (
  direction: DesktopWindow.MainWindowZoomDirection,
): Effect.fn.Return<void, never, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.zoomMain(direction);
});

const runMainContentsCommand = Effect.fn("desktop.menu.runMainContentsCommand")(function* (
  command: DesktopWindow.MainWindowContentsCommand,
): Effect.fn.Return<void, never, DesktopWindow.DesktopWindow> {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.runMainContentsCommand(command);
});

const trackLabel = (channel: DesktopUpdateChannel) =>
  channel === "nightly"
    ? m(msg("Nightly", { $context: "release track" }))
    : m(msg("Stable", { $context: "release track" }));

const checkForUpdatesFromMenu = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const result = yield* updates.check("menu");
  const updateState = result.state;

  if (updateState.status === "up-to-date") {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("You're up to date!")),
      message: m(msg("T3 Code {version} is currently the newest version available."), {
        version: updateState.currentVersion,
      }),
      buttons: [m(msg("OK"))],
    });
  } else if (updateState.status === "available") {
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update available")),
      message:
        updateState.availableVersion === null
          ? m(msg("A new version of T3 Code is available."))
          : m(msg("T3 Code {version} is available."), { version: updateState.availableVersion }),
      detail: m(msg("You're running T3 Code {version}."), {
        version: updateState.currentVersion,
      }),
      buttons: [
        m(msg("Download", { $context: "button, downloads an app update" })),
        m(msg("Later")),
      ],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) yield* updates.download;
  } else if (updateState.status === "downloading") {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update downloading")),
      message:
        updateState.availableVersion === null
          ? m(msg("A new version of T3 Code is already downloading."))
          : m(msg("T3 Code {version} is already downloading."), {
              version: updateState.availableVersion,
            }),
      buttons: [m(msg("OK"))],
    });
  } else if (updateState.status === "downloaded") {
    const version = updateState.downloadedVersion ?? updateState.availableVersion;
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update ready")),
      message:
        version === null
          ? m(msg("A new version of T3 Code is ready to install."))
          : m(msg("T3 Code {version} is ready to install."), { version }),
      detail: m(msg("T3 Code will restart to install it. Any running tasks will be interrupted.")),
      buttons: [m(msg("Restart", { $context: "button, restarts the app" })), m(msg("Later"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) yield* updates.install;
  } else if (updateState.status === "error") {
    yield* electronDialog.showMessageBox({
      type: "warning",
      title: m(msg("Update check failed")),
      message: m(msg("Could not check for updates.")),
      detail:
        updateState.trackMismatch !== undefined
          ? m(
              msg(
                "This {build} build can't update from the {saved} track on its own. Switch the update track back to {build}, or use Review beside Update track to retry the switch to {saved}.",
              ),
              {
                build: trackLabel(updateState.trackMismatch.buildChannel),
                saved: trackLabel(updateState.channel),
              },
            )
          : (updateState.message ?? m(msg("An unknown error occurred. Please try again later."))),
      buttons: [m(msg("OK"))],
    });
  }
}).pipe(Effect.withSpan("desktop.menu.checkForUpdates"));

const handleCheckForUpdatesMenuClick = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const disabledReason = yield* updates.disabledReason;
  if (Option.isSome(disabledReason)) {
    yield* logUpdaterInfo("manual update check requested, but updates are disabled", {
      disabledReason: disabledReason.value,
    });
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Updates unavailable")),
      message: m(msg("Automatic updates are not available right now.")),
      detail: disabledReason.value,
      buttons: [m(msg("OK"))],
    });
    return;
  }

  // Opening a window before backend confirmation can strand it on failed auth bootstrap.
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.activate;
  yield* checkForUpdatesFromMenu;
}).pipe(Effect.withSpan("desktop.menu.handleCheckForUpdatesClick"));

const showLiveBuildFailure = Effect.fn("desktop.menu.showLiveBuildFailure")(function* (
  detail: string | null,
) {
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  yield* electronDialog.showMessageBox({
    type: "warning",
    title: m(msg("Upgrade failed")),
    message: m(msg("The app could not be upgraded from its source checkout.")),
    detail: detail ?? m(msg("An unknown error occurred. Please try again later.")),
    buttons: [m(msg("OK"))],
  });
});

// The menu still works when a bad build leaves the window blank, so it can build the fix.
const upgradeFromSourceFromMenu = Effect.gen(function* () {
  const liveBuild = yield* DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const upgraded = yield* liveBuild.upgrade;
  if (upgraded.outcome === "failed") {
    yield* showLiveBuildFailure(upgraded.state.message);
  } else if (upgraded.outcome === "unchanged") {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("You're up to date!")),
      message: m(msg("The app already runs the latest build of its source checkout.")),
      buttons: [m(msg("OK"))],
    });
  } else if (upgraded.outcome === "restart-required") {
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Backend restart needed")),
      message: m(msg("The new build changes the backend.")),
      detail: m(
        msg("Restart the backend to finish the upgrade. Any running tasks will be interrupted."),
      ),
      buttons: [m(msg("Restart Backend")), m(msg("Later"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
    const restarted = yield* liveBuild.restart;
    if (restarted.outcome === "failed") yield* showLiveBuildFailure(restarted.state.message);
  }
}).pipe(Effect.withSpan("desktop.menu.upgradeFromSource"));

const useBundledBuildFromMenu = Effect.gen(function* () {
  const liveBuild = yield* DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade;
  const result = yield* liveBuild.useBundled;
  if (result.outcome === "failed") yield* showLiveBuildFailure(result.state.message);
}).pipe(Effect.withSpan("desktop.menu.useBundledBuild"));

/** @public */
export const make = Effect.gen(function* () {
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const clientSettings = yield* Effect.serviceOption(DesktopClientSettings.DesktopClientSettings);
  const context = yield* Effect.context<DesktopApplicationMenuRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);
  const runSync = Effect.runSyncWith(context);
  const liveBuildAvailable = (yield* (yield* DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade)
    .getState).available;

  const runMenuEffect = <E>(
    action: string,
    effect: Effect.Effect<void, E, DesktopApplicationMenuRuntimeServices>,
  ) => {
    void runPromise(
      effect.pipe(
        Effect.annotateLogs({ action }),
        Effect.withSpan("desktop.menu.action"),
        Effect.catchCause((cause) => {
          const error = new DesktopApplicationMenuActionError({ action, cause });
          return logMenuError(error.message, { error });
        }),
      ),
    );
  };

  const configure = Effect.gen(function* () {
    const checkForUpdatesClick = () => {
      runMenuEffect("check-for-updates", handleCheckForUpdatesMenuClick);
    };
    const settingsClick = () => {
      runMenuEffect("open-settings", dispatchMenuAction("open-settings"));
    };
    const pasteAsTextClick = (
      _item: Electron.MenuItem,
      _window: Electron.BaseWindow | undefined,
      event: Electron.KeyboardEvent,
    ) => {
      if (event.triggeredByAccelerator === true) {
        // Chromium pastes this chord itself except on macOS. Paste synchronously there:
        // a renderer round trip can land after the terminal's own clipboard read.
        if (environment.platform === "darwin") {
          runSync(electronMenu.pasteAndMatchStyle);
        }
        return;
      }
      runMenuEffect("paste-as-text", dispatchMenuAction("paste-as-text"));
    };
    const zoomClick = (direction: DesktopWindow.MainWindowZoomDirection) => () => {
      runMenuEffect(`zoom-${direction}`, zoomMainWindow(direction));
    };
    const mainContentsClick = (command: DesktopWindow.MainWindowContentsCommand) => () => {
      runMenuEffect(command, runMainContentsCommand(command));
    };
    // Only in an app packaged with its source checkout recorded.
    const liveBuildItems: Electron.MenuItemConstructorOptions[] = liveBuildAvailable
      ? [
          {
            label: m(msg("Upgrade from Source")),
            click: () => runMenuEffect("upgrade-from-source", upgradeFromSourceFromMenu),
          },
          {
            label: m(msg("Use Bundled Version")),
            click: () => runMenuEffect("use-bundled-build", useBundledBuildFromMenu),
          },
        ]
      : [];
    const template: Electron.MenuItemConstructorOptions[] = [];

    if (environment.platform === "darwin") {
      template.push({
        label: environment.displayName,
        submenu: [
          { role: "about", label: m(msg("About {appName}"), { appName: environment.displayName }) },
          {
            label: m(msg("Check for Updates...")),
            click: checkForUpdatesClick,
          },
          ...liveBuildItems,
          { type: "separator" },
          {
            label: m(msg("Settings...")),
            accelerator: "CmdOrCtrl+,",
            click: settingsClick,
          },
          { type: "separator" },
          { role: "services", label: m(msg("Services", { $context: "macOS app menu item" })) },
          { type: "separator" },
          { role: "hide", label: m(msg("Hide {appName}"), { appName: environment.displayName }) },
          { role: "hideOthers", label: m(msg("Hide Others")) },
          {
            role: "unhide",
            label: m(msg("Show All", { $context: "macOS app menu item, shows hidden apps" })),
          },
          { type: "separator" },
          { role: "quit", label: m(msg("Quit {appName}"), { appName: environment.displayName }) },
        ],
      });
    }

    template.push(
      {
        label: m(msg("File", { $context: "menu bar title" })),
        submenu: [
          ...(environment.platform === "darwin"
            ? []
            : [
                {
                  label: m(msg("Settings...")),
                  accelerator: "CmdOrCtrl+,",
                  click: settingsClick,
                },
                { type: "separator" as const },
              ]),
          {
            label: m(msg("Close Developer Tools")),
            accelerator: "CmdOrCtrl+W",
            visible: false,
            click: () => {
              Electron.webContents
                .getAllWebContents()
                .find((contents) => !contents.isDestroyed() && contents.isDevToolsFocused())
                ?.closeDevTools();
            },
          },
          // Cmd/Ctrl+W belongs to the renderer's tab close; it must never close the window.
          environment.platform === "darwin"
            ? { label: m(msg("Close Window")), click: (_item, window) => window?.close() }
            : {
                role: "quit",
                label:
                  environment.platform === "win32"
                    ? m(msg("Exit", { $context: "File menu item, quits the app" }))
                    : m(msg("Quit")),
              },
        ],
      },
      {
        label: m(msg("Edit", { $context: "menu bar title" })),
        submenu: [
          { role: "undo", label: m(msg("Undo", { $context: "Edit menu item" })) },
          { role: "redo", label: m(msg("Redo", { $context: "Edit menu item" })) },
          { type: "separator" },
          { role: "cut", label: m(msg("Cut", { $context: "Edit menu item" })) },
          { role: "copy", label: m(msg("Copy", { $context: "Edit menu item" })) },
          { role: "paste", label: m(msg("Paste", { $context: "Edit menu item" })) },
          {
            label: m(msg("Paste as Text")),
            accelerator: "CmdOrCtrl+Shift+V",
            click: pasteAsTextClick,
          },
          { role: "delete", label: m(msg("Delete", { $context: "Edit menu item" })) },
          { type: "separator" },
          { role: "selectAll", label: m(msg("Select All", { $context: "Edit menu item" })) },
          ...(environment.platform === "darwin"
            ? [
                { type: "separator" as const },
                {
                  label: m(msg("Speech", { $context: "menu, text-to-speech" })),
                  submenu: [
                    { role: "startSpeaking" as const, label: m(msg("Start Speaking")) },
                    { role: "stopSpeaking" as const, label: m(msg("Stop Speaking")) },
                  ],
                },
              ]
            : []),
        ],
      },
      {
        label: m(msg("View", { $context: "menu bar title" })),
        submenu: [
          /* Native reload/DevTools/zoom roles target focused guests; these commands must target the app. */
          {
            label: m(msg("Reload")),
            accelerator: "CmdOrCtrl+R",
            click: mainContentsClick("reload"),
          },
          {
            label: m(msg("Force Reload")),
            accelerator: "Shift+CmdOrCtrl+R",
            click: mainContentsClick("forceReload"),
          },
          {
            label: m(msg("Toggle Developer Tools")),
            accelerator: environment.platform === "darwin" ? "Alt+Command+I" : "Ctrl+Shift+I",
            click: mainContentsClick("toggleDevTools"),
          },
          { type: "separator" },
          { label: m(msg("Actual Size")), accelerator: "CmdOrCtrl+0", click: zoomClick("reset") },
          { label: m(msg("Zoom In")), accelerator: "CmdOrCtrl+=", click: zoomClick("in") },
          {
            label: m(msg("Zoom In")),
            accelerator: "CmdOrCtrl+Plus",
            visible: false,
            click: zoomClick("in"),
          },
          ...(environment.platform === "darwin"
            ? [
                {
                  label: m(msg("Zoom In")),
                  accelerator: "CmdOrCtrl+Shift+=",
                  visible: false,
                  click: zoomClick("in"),
                },
              ]
            : []),
          { label: m(msg("Zoom Out")), accelerator: "CmdOrCtrl+-", click: zoomClick("out") },
          // Keypad codes do not match number-row accelerators.
          {
            label: m(msg("Actual Size")),
            accelerator: "CmdOrCtrl+num0",
            visible: false,
            click: zoomClick("reset"),
          },
          {
            label: m(msg("Zoom In")),
            accelerator: "CmdOrCtrl+numadd",
            visible: false,
            click: zoomClick("in"),
          },
          {
            label: m(msg("Zoom Out")),
            accelerator: "CmdOrCtrl+numsub",
            visible: false,
            click: zoomClick("out"),
          },
          { type: "separator" },
          { role: "togglefullscreen", label: m(msg("Toggle Full Screen")) },
        ],
      },
      {
        // Electron's default Window submenu adds a Ctrl+W close role off macOS.
        role: "windowMenu",
        label: m(msg("Window", { $context: "menu bar title" })),
        submenu: [
          { role: "minimize", label: m(msg("Minimize", { $context: "Window menu item" })) },
          {
            role: "zoom",
            label: m(msg("Zoom", { $context: "Window menu item, resizes the window" })),
          },
          ...(environment.platform === "darwin"
            ? [
                { type: "separator" as const },
                { role: "front" as const, label: m(msg("Bring All to Front")) },
              ]
            : []),
        ],
      },
      {
        role: "help",
        label: m(msg("Help", { $context: "menu bar title" })),
        submenu: [
          {
            label: m(msg("Check for Updates...")),
            click: checkForUpdatesClick,
          },
          ...(environment.platform === "darwin" ? [] : liveBuildItems),
        ],
      },
    );

    yield* electronMenu.setApplicationMenu(template);
  }).pipe(Effect.withSpan("desktop.menu.configure"));

  // Load the saved language before the first build so the menu never starts in English.
  const applySavedLanguage = Effect.gen(function* () {
    if (Option.isNone(clientSettings)) return;
    const saved = yield* clientSettings.value.get.pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(saved)) {
      yield* applyLanguage(saved.value.language).pipe(
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
      );
    }
  });

  let rebuildsOnLocaleChange = false;
  return DesktopApplicationMenu.of({
    configure: applySavedLanguage.pipe(
      Effect.andThen(configure),
      Effect.tap(() =>
        Effect.sync(() => {
          if (rebuildsOnLocaleChange) return;
          rebuildsOnLocaleChange = true;
          onLocaleChange(() => runFork(configure));
        }),
      ),
    ),
  });
});

export const layer = Layer.effect(DesktopApplicationMenu, make);
