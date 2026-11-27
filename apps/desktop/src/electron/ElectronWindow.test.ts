import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";
import { beforeEach, vi } from "vite-plus/test";

const {
  activateWindowsForegroundMock,
  appFocusMock,
  browserWindowMock,
  foregroundWindowMock,
  getAllWindowsMock,
  getFocusedWindowMock,
  loadWindowsForegroundApiMock,
  shellHostedForegroundMock,
  startWindowsForegroundFocusThreadMock,
  windowsForegroundFocusMock,
  windowsForegroundPrepareMock,
  windowsForegroundCloseMock,
} = vi.hoisted(() => ({
  activateWindowsForegroundMock: vi.fn(),
  appFocusMock: vi.fn(),
  browserWindowMock: vi.fn(function BrowserWindowMock() {}),
  foregroundWindowMock: vi.fn<() => bigint>(),
  getAllWindowsMock: vi.fn(),
  getFocusedWindowMock: vi.fn(),
  loadWindowsForegroundApiMock: vi.fn<() => Promise<{ getForegroundWindow: () => bigint }>>(),
  shellHostedForegroundMock: vi.fn(),
  startWindowsForegroundFocusThreadMock: vi.fn(),
  windowsForegroundFocusMock: vi.fn(),
  windowsForegroundPrepareMock: vi.fn(),
  windowsForegroundCloseMock: vi.fn(),
}));

vi.mock("./WindowsForeground.ts", () => ({
  activateWindowsForeground: activateWindowsForegroundMock,
  isWindowsShellHostedForeground: shellHostedForegroundMock,
  loadWindowsForegroundApi: loadWindowsForegroundApiMock,
}));

vi.mock("./WindowsForegroundFocusThread.ts", () => ({
  startWindowsForegroundFocusThread: startWindowsForegroundFocusThreadMock,
}));

vi.mock("electron", () => ({
  app: {
    focus: appFocusMock,
  },
  BrowserWindow: Object.assign(browserWindowMock, {
    getAllWindows: getAllWindowsMock,
    getFocusedWindow: getFocusedWindowMock,
  }),
  screen: {
    // A 200% display, so the focus target must carry converted bounds.
    dipToScreenRect: (_window: unknown, rect: Electron.Rectangle) => ({
      x: rect.x * 2,
      y: rect.y * 2,
      width: rect.width * 2,
      height: rect.height * 2,
    }),
  },
}));

import * as ElectronWindow from "./ElectronWindow.ts";

const layerTestFor = (platform: NodeJS.Platform) =>
  ElectronWindow.layer.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, platform)));

const layerTest = layerTestFor("linux");

function makeWindowsRevealWindow() {
  return {
    id: 41,
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    show: vi.fn(),
    moveTop: vi.fn(),
    focus: vi.fn(),
    getTitle: vi.fn(() => "T3 Code (Dev)"),
    getBounds: vi.fn(() => ({ x: 100, y: 50, width: 1_200, height: 800 })),
    getContentBounds: vi.fn(() => ({ x: 108, y: 50, width: 1_184, height: 792 })),
    getNativeWindowHandle: vi.fn(() => Buffer.from([41, 0, 0, 0])),
    restore: vi.fn(),
  };
}

describe("ElectronWindow", () => {
  beforeEach(() => {
    activateWindowsForegroundMock.mockReset().mockResolvedValue(undefined);
    appFocusMock.mockReset();
    browserWindowMock.mockReset();
    foregroundWindowMock.mockReset().mockReturnValue(0n);
    getAllWindowsMock.mockReset();
    getFocusedWindowMock.mockReset();
    loadWindowsForegroundApiMock
      .mockReset()
      .mockImplementation(() => Promise.resolve({ getForegroundWindow: foregroundWindowMock }));
    shellHostedForegroundMock.mockReset().mockResolvedValue(false);
    startWindowsForegroundFocusThreadMock.mockReset().mockReturnValue({
      prepare: windowsForegroundPrepareMock,
      focus: windowsForegroundFocusMock,
      close: windowsForegroundCloseMock,
    });
    windowsForegroundFocusMock.mockReset().mockResolvedValue(false);
    windowsForegroundPrepareMock.mockReset().mockResolvedValue(false);
    windowsForegroundCloseMock.mockReset();
  });

  it.effect("cancels native focus when destroyed during the foreground query", () =>
    Effect.gen(function* () {
      const window = makeWindowsRevealWindow();
      activateWindowsForegroundMock.mockRejectedValueOnce(
        new Error("Windows initially refused foreground activation"),
      );
      const queryStarted = Promise.withResolvers<void>();
      const foreground = Promise.withResolvers<{ getForegroundWindow: () => bigint }>();
      loadWindowsForegroundApiMock.mockImplementation(() => {
        queryStarted.resolve();
        return foreground.promise;
      });
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* electronWindow.prepareReveal(window as unknown as Electron.BrowserWindow);
      assert.deepEqual(windowsForegroundPrepareMock.mock.calls[0]?.[0], {
        windowId: 41,
        processId: process.pid,
        title: "T3 Code (Dev)",
        bounds: { x: 200, y: 100, width: 2_400, height: 1_600 },
        contentBounds: { x: 216, y: 100, width: 2_368, height: 1_584 },
      });
      window.getTitle.mockClear();

      const revealFiber = yield* electronWindow
        .reveal(window as unknown as Electron.BrowserWindow)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() => queryStarted.promise);
      window.isDestroyed.mockReturnValue(true);
      foreground.resolve({ getForegroundWindow: foregroundWindowMock });
      yield* Fiber.join(revealFiber);

      assert.lengthOf(windowsForegroundFocusMock.mock.calls, 0);
      assert.lengthOf(window.getNativeWindowHandle.mock.calls, 1);
      assert.lengthOf(window.getTitle.mock.calls, 0);
    }).pipe(Effect.provide(layerTestFor("win32"))),
  );

  it.effect("forces Windows foreground activation when requested without prior prepareReveal", () =>
    Effect.gen(function* () {
      const expectedTarget = {
        windowId: 41,
        processId: process.pid,
        title: "T3 Code (Dev)",
        bounds: { x: 200, y: 100, width: 2_400, height: 1_600 },
        contentBounds: { x: 216, y: 100, width: 2_368, height: 1_584 },
      };

      // Direct forced reveal without prepareReveal uses Windows foreground activation.
      yield* Effect.gen(function* () {
        const window = makeWindowsRevealWindow();
        const electronWindow = yield* ElectronWindow.ElectronWindow;
        yield* electronWindow.reveal(window as unknown as Electron.BrowserWindow, {
          forceWindowsForeground: true,
        });

        assert.lengthOf(appFocusMock.mock.calls, 1);
        assert.lengthOf(window.show.mock.calls, 1);
        assert.lengthOf(window.moveTop.mock.calls, 1);
        assert.lengthOf(window.focus.mock.calls, 1);
        assert.lengthOf(activateWindowsForegroundMock.mock.calls, 1);
        assert.lengthOf(startWindowsForegroundFocusThreadMock.mock.calls, 0);
      }).pipe(Effect.provide(layerTestFor("win32")));

      // Shell-hosted foreground lazily starts the UIA worker without prior prepareReveal.
      shellHostedForegroundMock.mockResolvedValueOnce(true);
      yield* Effect.gen(function* () {
        const window = makeWindowsRevealWindow();
        const electronWindow = yield* ElectronWindow.ElectronWindow;
        yield* electronWindow.reveal(window as unknown as Electron.BrowserWindow, {
          forceWindowsForeground: true,
        });

        assert.lengthOf(startWindowsForegroundFocusThreadMock.mock.calls, 1);
        assert.deepEqual(windowsForegroundFocusMock.mock.calls[0]?.[0], expectedTarget);
        assert.lengthOf(activateWindowsForegroundMock.mock.calls, 2);
      }).pipe(Effect.provide(layerTestFor("win32")));

      // Failed foreground activation lazily starts the UIA worker and retries activation.
      startWindowsForegroundFocusThreadMock.mockClear();
      windowsForegroundFocusMock.mockClear();
      activateWindowsForegroundMock.mockClear();
      activateWindowsForegroundMock.mockRejectedValueOnce(
        new Error("Windows initially refused foreground activation"),
      );
      yield* Effect.gen(function* () {
        const window = makeWindowsRevealWindow();
        const electronWindow = yield* ElectronWindow.ElectronWindow;
        yield* electronWindow.reveal(window as unknown as Electron.BrowserWindow, {
          forceWindowsForeground: true,
        });

        assert.lengthOf(startWindowsForegroundFocusThreadMock.mock.calls, 1);
        assert.deepEqual(windowsForegroundFocusMock.mock.calls[0]?.[0], expectedTarget);
        assert.lengthOf(activateWindowsForegroundMock.mock.calls, 2);
      }).pipe(Effect.provide(layerTestFor("win32")));
    }),
  );

  it.effect(
    "preserves default Windows reveal behavior when forceWindowsForeground is omitted",
    () =>
      Effect.gen(function* () {
        const window = makeWindowsRevealWindow();
        const electronWindow = yield* ElectronWindow.ElectronWindow;

        yield* electronWindow.reveal(window as unknown as Electron.BrowserWindow);

        assert.lengthOf(window.focus.mock.calls, 1);
        assert.lengthOf(appFocusMock.mock.calls, 0);
        assert.lengthOf(window.show.mock.calls, 0);
        assert.lengthOf(window.moveTop.mock.calls, 0);
        assert.lengthOf(shellHostedForegroundMock.mock.calls, 0);
        assert.lengthOf(activateWindowsForegroundMock.mock.calls, 0);
        assert.lengthOf(startWindowsForegroundFocusThreadMock.mock.calls, 0);
      }).pipe(Effect.provide(layerTestFor("win32"))),
  );

  it.effect("reports which windows were created with a title bar overlay", () =>
    Effect.gen(function* () {
      const framed = { isDestroyed: () => false };
      const overlay = { isDestroyed: () => false };
      browserWindowMock
        .mockImplementationOnce(function FramedWindowMock() {
          return framed;
        })
        .mockImplementationOnce(function OverlayWindowMock() {
          return overlay;
        });
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* electronWindow.create({});
      yield* electronWindow.create({
        titleBarStyle: "hidden",
        titleBarOverlay: { color: "#01000000", height: 40 },
      });
      getAllWindowsMock.mockReturnValue([framed, overlay, { isDestroyed: () => false }]);

      const seen: Array<boolean> = [];
      yield* electronWindow.syncAllAppearance((_window, { titleBarOverlay }) =>
        Effect.sync(() => seen.push(titleBarOverlay)),
      );

      assert.deepEqual(seen, [false, true, false]);
    }).pipe(Effect.provide(layerTestFor("win32"))),
  );

  it.effect("preserves destroy failures and continues with later windows", () =>
    Effect.gen(function* () {
      const cause = new Error("window destroy failed");
      const window = {
        id: 43,
        destroy: vi.fn(() => {
          throw cause;
        }),
      } as unknown as Electron.BrowserWindow;
      const laterWindow = {
        id: 44,
        destroy: vi.fn(),
      } as unknown as Electron.BrowserWindow;
      getAllWindowsMock.mockReturnValueOnce([window, laterWindow]);

      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const exit = yield* Effect.exit(electronWindow.destroyAll);

      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure") {
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, ElectronWindow.ElectronWindowOperationError);
        assert.equal(error.operation, "destroy-window");
        assert.equal(error.windowId, 43);
        assert.isNull(error.channel);
        assert.strictEqual(error.cause, cause);
      }
      assert.equal(vi.mocked(laterWindow.destroy).mock.calls.length, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never falls back to an auxiliary window as the main window", () =>
    Effect.gen(function* () {
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const auxiliary = yield* electronWindow.create({}, { auxiliary: true });
      const ordinary = { isDestroyed: () => false } as unknown as Electron.BrowserWindow;
      Object.assign(auxiliary, { isDestroyed: () => false });

      getAllWindowsMock.mockReturnValue([auxiliary]);
      assert.isTrue((yield* electronWindow.currentMainOrFirst)._tag === "None");

      getAllWindowsMock.mockReturnValue([auxiliary, ordinary]);
      const current = yield* electronWindow.currentMainOrFirst;
      assert.isTrue(current._tag === "Some" && current.value === ordinary);
    }).pipe(Effect.provide(layerTest)),
  );
});
