import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  webContents: { getAllWebContents: vi.fn(() => []), getFocusedWebContents: vi.fn() },
}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopCustomFrontend from "../app/DesktopCustomFrontend.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopApplicationMenu from "./DesktopApplicationMenu.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnInstallFailure,
} from "../updates/updateMachine.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "linux",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerElectronApp = Layer.succeed(ElectronApp.ElectronApp, {
  metadata: Effect.die("unexpected metadata read"),
  systemLocale: Effect.succeed("en-US"),
  preferredSystemLanguages: Effect.succeed(["en-US"]),
  whenReady: Effect.void,
  requestSingleInstanceLock: () => Effect.succeed(true),
  quit: Effect.void,
  exit: () => Effect.void,
  relaunch: () => Effect.void,
  setPath: () => Effect.void,
  setName: () => Effect.void,
  setAboutPanelOptions: () => Effect.void,
  setAppUserModelId: () => Effect.void,
  getAppMetrics: Effect.succeed([]),
  setDockIcon: () => Effect.void,
  appendCommandLineSwitch: () => Effect.void,
  onBeforeQuitForUpdate: () => Effect.void,
  removeCommandLineSwitch: () => Effect.void,
  on: () => Effect.void,
} satisfies ElectronApp.ElectronApp["Service"]);

interface MenuServices {
  readonly updates?: Partial<DesktopUpdates.DesktopUpdates["Service"]>;
  readonly showMessageBox?: (options: Electron.MessageBoxOptions) => Effect.Effect<number>;
}

const layerElectronDialog = ({ showMessageBox }: MenuServices) =>
  Layer.succeed(ElectronDialog.ElectronDialog, {
    pickFolder: () => Effect.succeedNone,
    pickFiles: () => Effect.succeed([]),
    showMessageBox: (options) =>
      (showMessageBox?.(options) ?? Effect.succeed(options.cancelId ?? 0)).pipe(
        Effect.map((response) => ({ response, checkboxChecked: false })),
      ),
    showMessageBoxSync: (options) => Effect.succeed(options.cancelId ?? 0),
    showErrorBox: () => Effect.void,
  } satisfies ElectronDialog.ElectronDialog["Service"]);

const layerDesktopUpdates = ({ updates }: MenuServices) =>
  Layer.succeed(DesktopUpdates.DesktopUpdates, {
    getState: Effect.die("unexpected getState"),
    isActionActive: Effect.succeed(false),
    isInstallActive: Effect.succeed(false),
    subscribe: Effect.die("unexpected subscribe"),
    emitState: Effect.void,
    disabledReason: Effect.succeedNone,
    configure: Effect.void,
    setChannel: () => Effect.die("unexpected setChannel"),
    check: () => Effect.die("unexpected check"),
    download: Effect.die("unexpected download"),
    downloadAccepted: () => Effect.die("unexpected download"),
    install: Effect.die("unexpected install"),
    installPrepared: () => Effect.die("unexpected installPrepared"),
    ...updates,
  } satisfies DesktopUpdates.DesktopUpdates["Service"]);

const layerDesktopWindow = (selectedAction: Deferred.Deferred<string>) =>
  Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected createMain"),
    ensureMain: Effect.die("unexpected ensureMain"),
    revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
    activate: Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: Effect.void,
    prepareCaptureReveal: Effect.void,
    activateForCapture: Effect.void,
    dispatchMenuAction: (action) => Deferred.succeed(selectedAction, action).pipe(Effect.asVoid),
    dispatchSnapShotEvent: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    workingThreadPopout: Effect.succeedNone,
    zoomMain: (direction) =>
      Deferred.succeed(selectedAction, `zoom-${direction}`).pipe(Effect.asVoid),
    runMainContentsCommand: (command) =>
      Deferred.succeed(selectedAction, `main-${command}`).pipe(Effect.asVoid),
    windowChrome: Effect.succeed({ buttonLayout: null, translucent: null }),
    syncAppearance: Effect.void,
  } satisfies DesktopWindow.DesktopWindow["Service"]);

const layerElectronMenu = (
  applicationMenuTemplate: Deferred.Deferred<readonly Electron.MenuItemConstructorOptions[]>,
  platform: NodeJS.Platform,
) =>
  Layer.effect(
    ElectronMenu.ElectronMenu,
    ElectronMenu.make.pipe(
      Effect.map((menu) => ({
        ...menu,
        setApplicationMenu: (template: readonly Electron.MenuItemConstructorOptions[]) =>
          Deferred.succeed(applicationMenuTemplate, template).pipe(Effect.asVoid),
      })),
    ),
  ).pipe(Layer.provide(Layer.succeed(HostProcess.Platform, platform)));

const configureMenu = (
  selectedAction: Deferred.Deferred<string>,
  applicationMenuTemplate: Deferred.Deferred<readonly Electron.MenuItemConstructorOptions[]>,
  environment: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  services: MenuServices = {},
) =>
  Effect.gen(function* () {
    const menu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
    yield* menu.configure;
  }).pipe(
    Effect.provide(
      DesktopApplicationMenu.layer.pipe(
        Layer.provideMerge(
          layerElectronMenu(
            applicationMenuTemplate,
            environment.platform ?? environmentInput.platform,
          ),
        ),
        Layer.provideMerge(DesktopCustomFrontend.layer),
        Layer.provideMerge(layerDesktopWindow(selectedAction)),
        Layer.provideMerge(DesktopAppSettings.layerTest()),
        Layer.provideMerge(ElectronShell.layer),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(
          ElectronWindow.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HostProcess.Platform,
                environment.platform ?? environmentInput.platform,
              ),
            ),
          ),
        ),
        Layer.provideMerge(layerDesktopUpdates(services)),
        Layer.provideMerge(layerElectronDialog(services)),
        Layer.provideMerge(layerElectronApp),
        Layer.provideMerge(
          DesktopEnvironment.layer({ ...environmentInput, ...environment }).pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))),
          ),
        ),
      ),
    ),
  );

const updateState = (state: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.5",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...state,
});

const checkForUpdatesMenuItem = (services: MenuServices) =>
  Effect.gen(function* () {
    const applicationMenuTemplate =
      yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
    yield* configureMenu(
      yield* Deferred.make<string>(),
      applicationMenuTemplate,
      { platform: "darwin" },
      services,
    );

    const appMenu = (yield* Deferred.await(applicationMenuTemplate))[0];
    if (!Array.isArray(appMenu?.submenu)) {
      throw new Error("Expected the macOS app menu submenu to be an array.");
    }
    const click = appMenu.submenu.find((item) => item.label === "Check for Updates...")?.click;
    if (typeof click !== "function") {
      throw new Error("Expected Check for Updates... menu item to have a click handler.");
    }
    return () => click({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as KeyboardEvent);
  });

const pressPasteAsText = (
  template: readonly Electron.MenuItemConstructorOptions[],
): ((focused: object) => void) => {
  const editMenu = template.find((item) => item.label === "Edit");
  if (!Array.isArray(editMenu?.submenu)) {
    throw new Error("Expected Edit menu submenu to be an array.");
  }
  const pasteAsTextItem = editMenu.submenu.find((item) => item.label === "Paste as Text");
  assert.equal(pasteAsTextItem?.accelerator, "CmdOrCtrl+Shift+V");
  const click = pasteAsTextItem?.click;
  if (typeof click !== "function") {
    throw new Error("Expected Paste as Text menu item to have a click handler.");
  }
  return (focused) => {
    using _focused = vi
      .spyOn(Electron.webContents, "getFocusedWebContents")
      .mockReturnValue(focused as Electron.WebContents);
    click({} as Electron.MenuItem, undefined, {
      triggeredByAccelerator: true,
    } as unknown as KeyboardEvent);
  };
};

describe("DesktopApplicationMenu", () => {
  it.effect.each(["linux"] as const)(
    "leaves the %s accelerator to Chromium instead of injecting a paste",
    (platform) =>
      Effect.gen(function* () {
        const selectedAction = yield* Deferred.make<string>();
        const applicationMenuTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

        yield* configureMenu(selectedAction, applicationMenuTemplate, { platform });

        const focused = { isDestroyed: () => false, pasteAndMatchStyle: vi.fn() };
        pressPasteAsText(yield* Deferred.await(applicationMenuTemplate))(focused);
        assert.equal(focused.pasteAndMatchStyle.mock.calls.length, 0);
        assert.isFalse(yield* Deferred.isDone(selectedAction));
      }),
  );

  it.effect("pastes natively and synchronously for the macOS accelerator", () =>
    Effect.gen(function* () {
      const selectedAction = yield* Deferred.make<string>();
      const applicationMenuTemplate =
        yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

      yield* configureMenu(selectedAction, applicationMenuTemplate, { platform: "darwin" });
      const press = pressPasteAsText(yield* Deferred.await(applicationMenuTemplate));

      const host = { isDestroyed: () => false, pasteAndMatchStyle: vi.fn() };
      press(host);
      assert.equal(host.pasteAndMatchStyle.mock.calls.length, 1);

      // Electron reports a mounted preview guest as focused while the host's composer has focus.
      const guest = {
        isDestroyed: () => false,
        pasteAndMatchStyle: vi.fn(),
        hostWebContents: host,
      };
      press(guest);
      assert.equal(host.pasteAndMatchStyle.mock.calls.length, 2);
      assert.equal(guest.pasteAndMatchStyle.mock.calls.length, 0);
      assert.isFalse(yield* Deferred.isDone(selectedAction));
    }),
  );

  it.effect("registers macOS command-plus once and routes it through main-window zoom", () =>
    Effect.gen(function* () {
      const selectedAction = yield* Deferred.make<string>();
      const applicationMenuTemplate =
        yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

      yield* configureMenu(selectedAction, applicationMenuTemplate, { platform: "darwin" });

      const template = yield* Deferred.await(applicationMenuTemplate);
      const viewMenu = template.find((item) => item.label === "View");
      assert.isDefined(viewMenu);
      if (!Array.isArray(viewMenu.submenu)) {
        throw new Error("Expected View menu submenu to be an array.");
      }

      assert.isUndefined(
        viewMenu.submenu.find((item) =>
          ["zoom", "reload", "devtools"].some((role) => item.role?.toLowerCase().includes(role)),
        ),
      );

      const shiftedEqual = viewMenu.submenu.filter(
        (item) => item.accelerator === "CmdOrCtrl+Shift+=",
      );
      assert.lengthOf(shiftedEqual, 1);
      assert.lengthOf(
        viewMenu.submenu.filter((item) => item.accelerator === "CmdOrCtrl+numadd"),
        1,
      );
      const zoomIn = shiftedEqual[0];
      assert.isDefined(zoomIn);
      assert.isFalse(zoomIn.visible);
      if (typeof zoomIn.click !== "function") {
        throw new Error("Expected Zoom In menu item to have a click handler.");
      }

      zoomIn.click({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as KeyboardEvent);
      assert.equal(yield* Deferred.await(selectedAction), "zoom-in");
    }),
  );

  it.effect("never binds Cmd/Ctrl+W to closing the window", () =>
    Effect.gen(function* () {
      for (const platform of ["darwin", "linux", "win32"] as const) {
        const applicationMenuTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
        yield* configureMenu(yield* Deferred.make<string>(), applicationMenuTemplate, {
          platform,
        });

        const items: Electron.MenuItemConstructorOptions[] = [];
        const collect = (template: readonly Electron.MenuItemConstructorOptions[]) => {
          for (const item of template) {
            items.push(item);
            if (Array.isArray(item.submenu)) collect(item.submenu);
          }
        };
        collect(yield* Deferred.await(applicationMenuTemplate));

        assert.isUndefined(
          items.find((item) => item.role === "close"),
          platform,
        );
        // Electron's default windowMenu submenu includes a close role.
        assert.isUndefined(
          items.find((item) => item.role === "windowMenu" && item.submenu === undefined),
          platform,
        );
        const closeTools = items.find((item) => item.accelerator === "CmdOrCtrl+W");
        assert.equal(closeTools?.label, "Close Developer Tools", platform);
        assert.isFunction(closeTools?.click);
        const appContents = {
          isDestroyed: () => false,
          isDevToolsFocused: () => false,
          closeDevTools: vi.fn(),
        };
        const inspectedContents = {
          ...appContents,
          isDevToolsFocused: () => true,
          closeDevTools: vi.fn(),
        };
        using allContents = vi
          .spyOn(Electron.webContents, "getAllWebContents")
          .mockReturnValue([
            appContents as unknown as Electron.WebContents,
            inspectedContents as unknown as Electron.WebContents,
          ]);
        closeTools?.click?.({} as Electron.MenuItem, undefined, {} as KeyboardEvent);
        assert.equal(inspectedContents.closeDevTools.mock.calls.length, 1);
        assert.equal(appContents.closeDevTools.mock.calls.length, 0);

        allContents.mockReturnValue([appContents as unknown as Electron.WebContents]);
        closeTools?.click?.({} as Electron.MenuItem, undefined, {} as KeyboardEvent);
        assert.equal(appContents.closeDevTools.mock.calls.length, 0);
      }
    }),
  );
  it.effect("never binds Ctrl+M to minimizing the window off macOS", () =>
    Effect.gen(function* () {
      for (const platform of ["linux", "win32"] as const) {
        const applicationMenuTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
        yield* configureMenu(yield* Deferred.make<string>(), applicationMenuTemplate, {
          platform,
        });

        const items: Electron.MenuItemConstructorOptions[] = [];
        const collect = (template: readonly Electron.MenuItemConstructorOptions[]) => {
          for (const item of template) {
            items.push(item);
            if (Array.isArray(item.submenu)) collect(item.submenu);
          }
        };
        collect(yield* Deferred.await(applicationMenuTemplate));

        // Electron's minimize role registers CmdOrCtrl+M unless told not to.
        assert.isUndefined(
          items.find((item) => item.role === "minimize" && item.registerAccelerator !== false),
          platform,
        );
        assert.isUndefined(
          items.find((item) => item.accelerator?.toLowerCase().endsWith("+m")),
          platform,
        );
      }
    }),
  );

  it.effect.each(["returned", "emitted during install", "emitted after install"] as const)(
    "shows one error after Restart when the failure is %s",
    (timing) =>
      Effect.gen(function* () {
        const state = updateState({ status: "downloaded", downloadedVersion: "0.1.7" });
        const failure = reduceDesktopUpdateStateOnInstallFailure(state, "Installer refused");
        const changes = yield* PubSub.unbounded<DesktopUpdateState>();
        const shown = yield* Queue.unbounded<Electron.MessageBoxOptions>();
        const click = yield* checkForUpdatesMenuItem({
          showMessageBox: (options) => Queue.offer(shown, options).pipe(Effect.as(0)),
          updates: {
            getState: Effect.succeed(state),
            check: () => Effect.succeed({ checked: true, state }),
            subscribe: PubSub.subscribe(changes).pipe(
              Effect.map((sub) => ({ latest: state, changes: Stream.fromSubscription(sub) })),
            ),
            installPrepared: () =>
              Effect.gen(function* () {
                const failed = timing === "returned";
                if (timing !== "emitted after install") yield* PubSub.publish(changes, failure);
                return {
                  accepted: true,
                  completed: false,
                  failed,
                  state: failed ? failure : state,
                };
              }),
          },
        });

        click();
        yield* TestClock.adjust(0);
        if (timing === "emitted after install") {
          assert.equal(yield* Queue.size(shown), 1);
          yield* PubSub.publish(changes, state);
          yield* PubSub.publish(changes, failure);
          yield* TestClock.adjust(0);
        }
        assert.equal(yield* Queue.size(shown), 2);
        assert.equal((yield* Queue.take(shown)).title, "Update ready");
        assert.include(yield* Queue.take(shown), { type: "error", message: "Installer refused" });
        yield* PubSub.publish(changes, failure);
        assert.equal(yield* PubSub.size(changes), 0);
      }),
  );

  it.effect("answers repeated clicks once a running check ends, and again during a download", () =>
    Effect.gen(function* () {
      const shown = yield* Queue.unbounded<Electron.MessageBoxOptions>();
      const downloadStarted = yield* Deferred.make<void>();
      let state = updateState({ status: "checking" });
      const click = yield* checkForUpdatesMenuItem({
        showMessageBox: (options) => Queue.offer(shown, options).pipe(Effect.as(0)),
        updates: {
          getState: Effect.sync(() => state),
          check: () => Effect.sync(() => ({ checked: false, state })),
          download: Effect.suspend(() => {
            state = updateState({ status: "downloading", availableVersion: "0.1.7" });
            return Deferred.succeed(downloadStarted, undefined).pipe(Effect.andThen(Effect.never));
          }),
        },
      });

      click();
      click();
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.size(shown), 0);
      state = updateState({ status: "available", availableVersion: "0.1.7" });
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.size(shown), 1);
      const offer = yield* Queue.take(shown);
      assert.include(`${offer.title ?? ""} ${offer.message} ${offer.detail ?? ""}`, "0.1.7");

      yield* Deferred.await(downloadStarted);
      click();
      assert.equal((yield* Queue.take(shown)).title, "Update downloading");
      assert.equal(yield* Queue.size(shown), 0);
    }),
  );
});
