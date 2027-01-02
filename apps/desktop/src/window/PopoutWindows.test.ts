import * as NodeEvents from "node:events";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { DEFAULT_POPOUT_WINDOW_SIZE } from "../settings/DesktopPopoutWindowSettings.ts";
import {
  makePopoutWindowsController,
  matchChildToolWindow,
  resolveInitialPopoutWindowBounds,
  resolvePopoutWindowStartupStatus,
  type DisplayBounds,
} from "./PopoutWindows.ts";

const PRIMARY_DISPLAY: DisplayBounds = { x: 0, y: 0, width: 1920, height: 1080 };
const EXTERNAL_DISPLAY: DisplayBounds = { x: 1920, y: 0, width: 2560, height: 1440 };

interface FakeWindowOptions {
  bounds?: DisplayBounds;
  maximized?: boolean;
}

function makeFakeBrowserWindow(initialUrl: string, options?: FakeWindowOptions) {
  const winEmitter = new NodeEvents.EventEmitter();
  const wcEmitter = new NodeEvents.EventEmitter();
  let windowOpenHandler:
    | ((details: { url: string; frameName: string }) => Electron.WindowOpenHandlerResponse)
    | null = null;
  let destroyed = false;
  let minimized = false;
  let maximized = options?.maximized ?? false;
  let bounds: DisplayBounds = options?.bounds ?? { x: 100, y: 100, width: 920, height: 840 };
  let normalBounds: DisplayBounds = { ...bounds };
  let focused = false;

  const webContents = Object.assign(wcEmitter, {
    getURL: () => initialUrl,
    setWindowOpenHandler: (
      handler: (details: { url: string; frameName: string }) => Electron.WindowOpenHandlerResponse,
    ) => {
      windowOpenHandler = handler;
    },
    focus: () => {
      focused = true;
    },
  });

  const browserWindow = Object.assign(winEmitter, {
    webContents,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isMaximized: () => maximized,
    isFullScreen: () => false,
    getBounds: () => ({ ...bounds }),
    getNormalBounds: () => ({ ...normalBounds }),
    maximize: () => {
      maximized = true;
      winEmitter.emit("maximize");
    },
    close: () => {
      if (destroyed) return;
      winEmitter.emit("close");
      destroyed = true;
      winEmitter.emit("closed");
    },
    setBoundsForTest: (next: DisplayBounds) => {
      bounds = { ...next };
      if (!maximized) normalBounds = { ...next };
      winEmitter.emit("resize");
    },
    setMinimizedForTest: (value: boolean) => {
      minimized = value;
    },
    readWindowOpenHandler: () => windowOpenHandler,
    wasFocused: () => focused,
  });

  return browserWindow as unknown as Electron.BrowserWindow & {
    setBoundsForTest: (next: DisplayBounds) => void;
    setMinimizedForTest: (value: boolean) => void;
    readWindowOpenHandler: () => typeof windowOpenHandler;
    wasFocused: () => boolean;
  };
}

function makeInMemoryDesktopSettings() {
  let state: DesktopAppSettings.DesktopSettings = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
  };
  const service = {
    get: Effect.sync(() => state),
    setPopoutWindowState: (
      kind: "right-panel" | "terminal-drawer",
      patch: {
        readonly open?: boolean;
        readonly bounds?: DisplayBounds | null;
        readonly isMaximized?: boolean;
      },
    ) =>
      Effect.sync(() => {
        const key = kind === "right-panel" ? "rightPanelWindow" : "terminalDrawerWindow";
        const current = state[key];
        const next = {
          open: patch.open ?? current.open,
          bounds: patch.bounds === undefined ? current.bounds : patch.bounds,
          isMaximized: patch.isMaximized ?? current.isMaximized,
        };
        state = { ...state, [key]: next };
        return { settings: state, changed: true };
      }),
  } as unknown as DesktopAppSettings.DesktopAppSettings["Service"];

  return {
    service,
    read: () => state,
    write: (next: Partial<DesktopAppSettings.DesktopSettings>) => {
      state = { ...state, ...next };
    },
  };
}

describe("PopoutWindows security boundary and display restore", () => {
  it.effect(
    "admits only same-origin static popout and git-history documents with exact frame names",
    () =>
      Effect.sync(() => {
        for (const scheme of ["agentvela", "agentvela-dev", "http"]) {
          const origin = scheme === "http" ? "http://localhost:3000" : `${scheme}://app`;
          const ownerUrl = `${origin}/env-1/thread-1`;

          assert.deepEqual(
            matchChildToolWindow({
              url: `${origin}/right-panel.html`,
              ownerUrl,
              frameName: "popout-right-panel",
              applicationUrl: origin,
            }),
            { type: "popout", kind: "right-panel" },
          );
          assert.deepEqual(
            matchChildToolWindow({
              url: `${origin}/terminal-drawer.html`,
              ownerUrl,
              frameName: "popout-terminal-drawer",
              applicationUrl: origin,
            }),
            { type: "popout", kind: "terminal-drawer" },
          );

          for (const rejected of [
            { url: "about:blank", frameName: "popout-right-panel" },
            { url: `${origin}/right-panel.html`, frameName: "_blank" },
            { url: `${origin}/right-panel.html`, frameName: "popout-terminal-drawer" },
            { url: `${origin}/right-panel.html?redirect=evil`, frameName: "popout-right-panel" },
            { url: `${origin}/right-panel.html#hash`, frameName: "popout-right-panel" },
            { url: "https://evil.example/right-panel.html", frameName: "popout-right-panel" },
            { url: "file:///right-panel.html", frameName: "popout-right-panel" },
          ]) {
            assert.isNull(
              matchChildToolWindow({
                url: rejected.url,
                ownerUrl,
                frameName: rejected.frameName,
                applicationUrl: origin,
              }),
            );
          }
        }
      }),
  );

  it.effect("falls back to inline mode when a saved external display is disconnected", () =>
    Effect.sync(() => {
      const savedOnExternal = {
        open: true,
        bounds: { x: 2200, y: 120, width: 1000, height: 800 },
        isMaximized: false,
      };
      assert.equal(
        resolvePopoutWindowStartupStatus(savedOnExternal, [PRIMARY_DISPLAY, EXTERNAL_DISPLAY]),
        "restore",
      );
      assert.equal(
        resolvePopoutWindowStartupStatus(savedOnExternal, [PRIMARY_DISPLAY]),
        "fallback-inline",
      );
      assert.deepEqual(
        resolveInitialPopoutWindowBounds("right-panel", savedOnExternal, [PRIMARY_DISPLAY]),
        DEFAULT_POPOUT_WINDOW_SIZE["right-panel"],
      );
    }),
  );

  it.effect(
    "preserves open=true across app quit/update restart, resets open=false on native × close, and locks child navigation",
    () =>
      Effect.gen(function* () {
        const settings = makeInMemoryDesktopSettings();
        let displays: readonly DisplayBounds[] = [PRIMARY_DISPLAY, EXTERNAL_DISPLAY];
        let ownerQuitting = false;
        const externalOpened: string[] = [];
        const controller = yield* makePopoutWindowsController({
          desktopSettings: settings.service,
          readDisplays: () => displays,
          getCachedSettings: settings.read,
          logWarning: () => Effect.void,
        });

        const owner = makeFakeBrowserWindow("agentvela://app/env-1/thread-1");
        controller.installForOwner({
          owner,
          applicationUrl: "agentvela://app",
          iconOption: {},
          getBackgroundColor: () => "#101418",
          openExternal: (url) => externalOpened.push(url),
          installContextMenu: () => undefined,
          isOwnerClosingOrQuitting: () => ownerQuitting,
          normalBoundsOnDisplay: (normalBounds) => normalBounds,
        });

        const handler = owner.readWindowOpenHandler()!;
        const denied = handler({ url: "https://example.com/docs", frameName: "_blank" });
        assert.deepEqual(denied, { action: "deny" });
        assert.deepEqual(externalOpened, ["https://example.com/docs"]);

        const allowed = handler({
          url: "agentvela://app/right-panel.html",
          frameName: "popout-right-panel",
        });
        assert.equal(allowed.action, "allow");
        if (allowed.action === "allow") {
          assert.equal(allowed.outlivesOpener, false);
          assert.deepEqual(allowed.overrideBrowserWindowOptions?.webPreferences, {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false,
          });
        }

        const child = makeFakeBrowserWindow("agentvela://app/right-panel.html", {
          bounds: { x: 2100, y: 140, width: 980, height: 860 },
        });
        owner.webContents.emit("did-create-window", child, {
          url: "agentvela://app/right-panel.html",
          frameName: "popout-right-panel",
        });

        let preventedNav = false;
        child.webContents.emit(
          "will-navigate",
          { preventDefault: () => (preventedNav = true) },
          "https://attacker.test",
        );
        assert.isTrue(preventedNav);
        assert.deepEqual(
          child.readWindowOpenHandler()!({ url: "about:blank", frameName: "_blank" }),
          {
            action: "deny",
          },
        );

        child.setBoundsForTest({ x: 2150, y: 160, width: 1040, height: 900 });
        yield* controller.flushAllBounds;
        assert.deepEqual(settings.read().rightPanelWindow, {
          open: true,
          bounds: { x: 2150, y: 160, width: 1040, height: 900 },
          isMaximized: false,
        });

        ownerQuitting = true;
        child.close();
        assert.isTrue(settings.read().rightPanelWindow.open);

        displays = [PRIMARY_DISPLAY];
        const startupAfterDisconnect = yield* controller.consumeStartupState;
        assert.deepEqual(startupAfterDisconnect, {
          rightPanel: "fallback-inline",
          terminalDrawer: "none",
        });
        assert.isFalse(settings.read().rightPanelWindow.open);

        ownerQuitting = false;
        const terminalChild = makeFakeBrowserWindow("agentvela://app/terminal-drawer.html", {
          bounds: { x: 100, y: 200, width: 1020, height: 560 },
        });
        owner.webContents.emit("did-create-window", terminalChild, {
          url: "agentvela://app/terminal-drawer.html",
          frameName: "popout-terminal-drawer",
        });
        assert.isTrue(settings.read().terminalDrawerWindow.open);
        terminalChild.close();
        assert.isFalse(settings.read().terminalDrawerWindow.open);
      }),
  );

  it.effect(
    "persists right-panel and terminal-drawer popout window states independently to disk",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-popout-settings-test-" });
        const envLayer = DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: baseDir,
          platform: "darwin",
          processArch: "x64",
          appVersion: "0.0.17",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              DesktopConfig.layerTest({ T3CODE_HOME: baseDir }),
            ),
          ),
        );
        const settingsLayer = DesktopAppSettings.layer.pipe(
          Layer.provideMerge(envLayer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* settings.setPopoutWindowState("right-panel", {
            open: true,
            bounds: { x: 120, y: 80, width: 960, height: 820 },
            isMaximized: true,
          });
          const reloaded = yield* settings.load;
          assert.deepEqual(reloaded.rightPanelWindow, {
            open: true,
            bounds: { x: 120, y: 80, width: 960, height: 820 },
            isMaximized: true,
          });
          assert.deepEqual(reloaded.terminalDrawerWindow, {
            open: false,
            bounds: null,
            isMaximized: false,
          });
        }).pipe(Effect.provide(settingsLayer));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  it.effect(
    "preserves isMaximized when restoring a saved maximized pop-out and uses fresh bounds on same-session reopen (F4)",
    () =>
      Effect.gen(function* () {
        const settings = makeInMemoryDesktopSettings();
        settings.write({
          rightPanelWindow: {
            open: false,
            bounds: { x: 100, y: 120, width: 900, height: 760 },
            isMaximized: true,
          },
        });
        // Freeze the cached settings snapshot to verify PopoutWindows tracks live updates synchronously.
        const staleSnapshot = settings.read();
        const controller = yield* makePopoutWindowsController({
          desktopSettings: settings.service,
          readDisplays: () => [PRIMARY_DISPLAY],
          getCachedSettings: () => staleSnapshot,
          logWarning: () => Effect.void,
        });

        const owner = makeFakeBrowserWindow("agentvela://app/env-1/thread-1");
        controller.installForOwner({
          owner,
          applicationUrl: "agentvela://app",
          iconOption: {},
          getBackgroundColor: () => "#101418",
          openExternal: () => undefined,
          installContextMenu: () => undefined,
          isOwnerClosingOrQuitting: () => false,
          normalBoundsOnDisplay: (normalBounds) => normalBounds,
        });

        // Restoring a maximized window starts unmaximized until ready-to-show; must not clobber isMaximized: true.
        const child = makeFakeBrowserWindow("agentvela://app/right-panel.html", {
          bounds: { x: 100, y: 120, width: 900, height: 760 },
          maximized: false,
        });
        owner.webContents.emit("did-create-window", child, {
          url: "agentvela://app/right-panel.html",
          frameName: "popout-right-panel",
        });
        assert.equal(settings.read().rightPanelWindow.isMaximized, true);
        assert.equal(settings.read().rightPanelWindow.open, true);

        // Move/resize, close, and reopen in the same session: new bounds must be used even though staleSnapshot never changed.
        child.setBoundsForTest({ x: 320, y: 180, width: 1050, height: 820 });
        child.close();
        const reopened = owner.readWindowOpenHandler()!({
          url: "agentvela://app/right-panel.html",
          frameName: "popout-right-panel",
        });
        assert.equal(reopened.action, "allow");
        if (reopened.action === "allow") {
          assert.equal(reopened.overrideBrowserWindowOptions?.x, 320);
          assert.equal(reopened.overrideBrowserWindowOptions?.y, 180);
          assert.equal(reopened.overrideBrowserWindowOptions?.width, 1050);
          assert.equal(reopened.overrideBrowserWindowOptions?.height, 820);
        }
      }),
  );
});
