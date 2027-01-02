import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  ASK_MENU_ACTION,
  START_TRIAGE_MENU_ACTION,
  T3_CODE_DOCS_URL,
} from "@t3tools/client-runtime/help";
import { desktopDownloadPage } from "@t3tools/shared/cliRelease";
import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopCustomFrontend from "../app/DesktopCustomFrontend.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { applyLanguage, m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { pickCustomFrontend } from "./DesktopFrontendPicker.ts";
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
    /** For dialogs shown before the menu exists. */
    readonly applySavedLanguage: Effect.Effect<void>;
    readonly configure: Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopApplicationMenu") {}

type DesktopApplicationMenuRuntimeServices =
  | DesktopUpdates.DesktopUpdates
  | DesktopWindow.DesktopWindow
  | ElectronShell.ElectronShell
  | DesktopEnvironment.DesktopEnvironment
  | ElectronWindow.ElectronWindow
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
    ? m(msg({ context: "release track" })`Nightly`)
    : m(msg({ context: "release track" })`Stable`);

const installFromMenu = Effect.fn("desktop.menu.install")(function* (version: string) {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  // A successful install quits the app. The updater can emit an error even before the call returns.
  const { changes } = yield* updates.subscribe;
  const result = yield* updates.installPrepared(version);
  if (!result.accepted || result.completed || result.failed) return result;

  const failure = yield* changes.pipe(
    Stream.filter((state) => state.errorContext === "install"),
    Stream.runHead,
  );
  return Option.isSome(failure) ? { ...result, failed: true, state: failure.value } : result;
}, Effect.scoped);

const checkForUpdatesFromMenu = Effect.fn("desktop.menu.checkForUpdates")(function* (
  checkLock: Semaphore.Semaphore,
) {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const checked = yield* updates.check("menu").pipe(
    Effect.andThen(
      // Another check may already be running. A background one can go on to download what it
      // found, so read the state a moment later instead of on the first change.
      Effect.repeat(updates.getState, {
        while: ({ status }) => status === "checking",
        schedule: Schedule.spaced("1 second"),
        times: 90,
      }),
    ),
    checkLock.withPermitsIfAvailable(1),
  );
  // While an earlier click waits, show what is known now. "checking" has no dialog of its own.
  let updateState = Option.isSome(checked) ? checked.value : yield* updates.getState;
  while (updateState.status === "downloaded") {
    const version = updateState.downloadedVersion ?? updateState.availableVersion;
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update ready")),
      message:
        version === null
          ? m(msg("A new version of T3 Code is ready to install."))
          : m(msg`T3 Code ${{ version }} is ready to install.`),
      detail: m(msg("T3 Code will restart to install it. Any running tasks will be interrupted.")),
      buttons: [m(msg({ context: "button, restarts the app" })`Restart`), m(msg("Later"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
    if (version === null) return yield* updates.install.pipe(Effect.asVoid);
    const result = yield* installFromMenu(version);
    if (result.failed) {
      yield* electronDialog.showMessageBox({
        type: "error",
        message:
          result.state.message ?? m(msg("An unknown error occurred. Please try again later.")),
        buttons: [m(msg("OK"))],
      });
      return;
    }
    if (result.accepted || result.state.downloadedVersion === version) return;
    updateState = result.state;
  }

  if (updateState.status === "up-to-date") {
    yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("You're up to date!")),
      message: m(
        msg`T3 Code ${{ version: updateState.currentVersion }} is currently the newest version available.`,
      ),
      buttons: [m(msg("OK"))],
    });
  } else if (updateState.status === "manual" && updateState.availableVersion) {
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Manual update required")),
      message: m(msg`T3 Code ${{ version: updateState.availableVersion }} is available.`),
      detail: m(
        msg(
          "This copy can’t install updates. Run the AppImage directly or install the .deb on Ubuntu or Debian.",
        ),
      ),
      buttons: [m(msg("Open downloads")), m(msg("Later"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      const shell = yield* ElectronShell.ElectronShell;
      yield* shell.openExternal(desktopDownloadPage(updateState.channel));
    }
  } else if (updateState.status === "available") {
    const { response } = yield* electronDialog.showMessageBox({
      type: "info",
      title: m(msg("Update available")),
      message:
        updateState.availableVersion === null
          ? m(msg("A new version of T3 Code is available."))
          : m(msg`T3 Code ${{ version: updateState.availableVersion }} is available.`),
      detail: m(msg`You're running T3 Code ${{ version: updateState.currentVersion }}.`),
      buttons: [m(msg({ context: "button, downloads an app update" })`Download`), m(msg("Later"))],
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
          : m(msg`T3 Code ${{ version: updateState.availableVersion }} is already downloading.`),
      buttons: [m(msg("OK"))],
    });
  } else if (updateState.status === "error") {
    yield* electronDialog.showMessageBox({
      type: "warning",
      title: m(msg("Update check failed")),
      message: m(msg("Could not check for updates.")),
      detail:
        updateState.trackMismatch !== undefined
          ? m(
              msg`This ${{ build: trackLabel(updateState.trackMismatch.buildChannel) }} build can't update from the ${{ saved: trackLabel(updateState.channel) }} track on its own. Switch the update track back to ${{ build: trackLabel(updateState.trackMismatch.buildChannel) }}, or use Review beside Update track to retry the switch to ${{ saved: trackLabel(updateState.channel) }}.`,
            )
          : (updateState.message ?? m(msg("An unknown error occurred. Please try again later."))),
      buttons: [m(msg("OK"))],
    });
  }
});

const handleCheckForUpdatesClick = Effect.fn("desktop.menu.handleCheckForUpdatesClick")(function* (
  checkLock: Semaphore.Semaphore,
) {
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
  yield* checkForUpdatesFromMenu(checkLock);
});

/** @public */
export const make = Effect.gen(function* () {
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const clientSettings = yield* Effect.serviceOption(DesktopClientSettings.DesktopClientSettings);
  const context = yield* Effect.context<DesktopApplicationMenuRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);
  const runSync = Effect.runSyncWith(context);
  const updateCheckLock = yield* Semaphore.make(1);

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
    const saved = (yield* settings.get).customFrontend;
    const active = frontend.current() !== undefined;
    const source = saved && ("server" in saved ? saved.server : saved.directory);
    const chooseFrontend = pickCustomFrontend(
      settings.get.pipe(Effect.map((current) => current.customFrontend)),
      frontend.choose,
    );

    const checkForUpdatesClick = () => {
      runMenuEffect("check-for-updates", handleCheckForUpdatesClick(updateCheckLock));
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
    const template: Electron.MenuItemConstructorOptions[] = [];

    if (environment.platform === "darwin") {
      template.push({
        label: environment.displayName,
        submenu: [
          { role: "about", label: m(msg`About ${{ appName: environment.displayName }}`) },
          {
            label: m(msg("Check for Updates...")),
            click: checkForUpdatesClick,
          },
          { type: "separator" },
          {
            label: m(msg("Settings...")),
            accelerator: "CmdOrCtrl+,",
            click: settingsClick,
          },
          { type: "separator" },
          { role: "services", label: m(msg({ context: "macOS app menu item" })`Services`) },
          { type: "separator" },
          { role: "hide", label: m(msg`Hide ${{ appName: environment.displayName }}`) },
          { role: "hideOthers", label: m(msg("Hide Others")) },
          {
            role: "unhide",
            label: m(msg({ context: "macOS app menu item, shows hidden apps" })`Show All`),
          },
          { type: "separator" },
          { role: "quit", label: m(msg`Quit ${{ appName: environment.displayName }}`) },
        ],
      });
    }

    template.push(
      {
        label: m(msg({ context: "menu bar title" })`File`),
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
                    ? m(msg({ context: "File menu item, quits the app" })`Exit`)
                    : m(msg("Quit")),
              },
        ],
      },
      {
        label: m(msg({ context: "menu bar title" })`Edit`),
        submenu: [
          { role: "undo", label: m(msg({ context: "Edit menu item" })`Undo`) },
          { role: "redo", label: m(msg({ context: "Edit menu item" })`Redo`) },
          { type: "separator" },
          { role: "cut", label: m(msg({ context: "Edit menu item" })`Cut`) },
          { role: "copy", label: m(msg({ context: "Edit menu item" })`Copy`) },
          { role: "paste", label: m(msg({ context: "Edit menu item" })`Paste`) },
          {
            label: m(msg("Paste as Text")),
            accelerator: "CmdOrCtrl+Shift+V",
            click: pasteAsTextClick,
          },
          { role: "delete", label: m(msg({ context: "Edit menu item" })`Delete`) },
          { type: "separator" },
          { role: "selectAll", label: m(msg({ context: "Edit menu item" })`Select All`) },
          ...(environment.platform === "darwin"
            ? [
                { type: "separator" as const },
                {
                  label: m(msg({ context: "menu, text-to-speech" })`Speech`),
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
        label: m(msg({ context: "menu bar title" })`View`),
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
          {
            label: m(msg("Use Custom Frontend…")),
            click: () => runMenuEffect("use-custom-frontend", chooseFrontend),
          },
          ...(source
            ? [
                { label: source.replaceAll("&", "&&"), enabled: false },
                ...(!active
                  ? [{ label: m(msg("Saved frontend unavailable")), enabled: false }]
                  : []),
                {
                  label: environment.isDevelopment
                    ? m(msg("Restore Default Frontend"))
                    : m(msg("Restore Bundled Frontend")),
                  click: () => runMenuEffect("restore-frontend", frontend.restore),
                },
              ]
            : []),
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
        label: m(msg({ context: "menu bar title" })`Window`),
        submenu: [
          // The minimize role registers Ctrl+M off macOS, taking it from user keybindings.
          environment.platform === "darwin"
            ? { role: "minimize", label: m(msg({ context: "Window menu item" })`Minimize`) }
            : {
                label: m(msg({ context: "Window menu item" })`Minimize`),
                click: (_item, window) => window?.minimize(),
              },
          // Electron's zoom role does nothing off macOS.
          ...(environment.platform === "darwin"
            ? [
                {
                  role: "zoom" as const,
                  label: m(msg({ context: "Window menu item, resizes the window" })`Zoom`),
                },
                { type: "separator" as const },
                { role: "front" as const, label: m(msg("Bring All to Front")) },
              ]
            : []),
        ],
      },
      {
        role: "help",
        label: m(msg({ context: "menu bar title" })`Help`),
        submenu: [
          {
            label: m(msg("Read the docs")),
            click: () =>
              runMenuEffect(
                "open-docs",
                ElectronShell.ElectronShell.pipe(
                  Effect.flatMap((shell) => shell.openExternal(T3_CODE_DOCS_URL)),
                ),
              ),
          },
          {
            label: m(msg("Ask about T3 Code")),
            click: () => runMenuEffect(ASK_MENU_ACTION, dispatchMenuAction(ASK_MENU_ACTION)),
          },
          {
            label: m(msg("Debug with your agent")),
            click: () =>
              runMenuEffect(START_TRIAGE_MENU_ACTION, dispatchMenuAction(START_TRIAGE_MENU_ACTION)),
          },
          { type: "separator" },
          {
            label: m(msg("Check for Updates...")),
            click: checkForUpdatesClick,
          },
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

  yield* frontend.onChange(() => runFork(configure));
  let rebuildsOnLocaleChange = false;
  return DesktopApplicationMenu.of({
    applySavedLanguage,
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
