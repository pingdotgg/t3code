import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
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

  // regression: #65664 quitting dropped the text typed just before it
  it.effect("lets the main page unload before destroying windows, but not forever", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      let answerClose: (() => void) | undefined;
      const main = {
        isDestroyed: () => false,
        once: (_event: "closed", listener: () => void) => {
          answerClose = listener;
        },
        close: () => events.push("close"),
        destroy: () => events.push("destroy"),
      } as unknown as Electron.BrowserWindow;
      getAllWindowsMock.mockReturnValue([main]);
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* electronWindow.setMain(main);

      const answered = yield* Effect.forkChild(electronWindow.destroyAll, {
        startImmediately: true,
      });
      assert.deepEqual(events, ["close"]);
      answerClose?.();
      yield* Fiber.join(answered);
      assert.deepEqual(events, ["close", "destroy"]);

      const hung = yield* Effect.forkChild(electronWindow.destroyAll, { startImmediately: true });
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(hung);
      assert.deepEqual(events, ["close", "destroy", "close", "destroy"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shows a hidden window and activates the app on macOS during reveal", () =>
    Effect.gen(function* () {
      const makeWindow = (state: { minimized: boolean; visible: boolean }) => {
        const events: string[] = [];
        const window = {
          id: 1,
          isDestroyed: () => false,
          isMinimized: () => state.minimized,
          restore: () => {
            events.push("restore");
            state.minimized = false;
          },
          isVisible: () => state.visible,
          show: () => {
            events.push("show");
            state.visible = true;
          },
          focus: () => {
            events.push("focus");
          },
        } as unknown as Electron.BrowserWindow;
        return { window, events };
      };

      const linuxHidden = makeWindow({ minimized: false, visible: false });
      yield* Effect.gen(function* () {
        const electronWindow = yield* ElectronWindow.ElectronWindow;
        yield* electronWindow.reveal(linuxHidden.window);
      }).pipe(Effect.provide(layerTestFor("linux")));
      assert.deepEqual(linuxHidden.events, ["show", "focus"]);
      assert.equal(appFocusMock.mock.calls.length, 0);

      const darwinHidden = makeWindow({ minimized: false, visible: false });
      yield* Effect.gen(function* () {
        const electronWindow = yield* ElectronWindow.ElectronWindow;
        yield* electronWindow.reveal(darwinHidden.window);
      }).pipe(Effect.provide(layerTestFor("darwin")));
      assert.deepEqual(darwinHidden.events, ["show", "focus"]);
      assert.deepEqual(appFocusMock.mock.calls, [[{ steal: true }]]);

      const minimizedAndHidden = makeWindow({ minimized: true, visible: false });
      yield* Effect.gen(function* () {
        const electronWindow = yield* ElectronWindow.ElectronWindow;
        yield* electronWindow.reveal(minimizedAndHidden.window);
      }).pipe(Effect.provide(layerTestFor("win32")));
      assert.deepEqual(minimizedAndHidden.events, ["restore", "show", "focus"]);
    }),
  );

  it.effect("stops revealing cleanly if the window is destroyed during show", () =>
    Effect.gen(function* () {
      let destroyed = false;
      const events: string[] = [];
      const window = {
        id: 2,
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        isVisible: () => false,
        show: () => {
          events.push("show");
          destroyed = true;
        },
        focus: () => {
          events.push("focus");
        },
      } as unknown as Electron.BrowserWindow;

      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* electronWindow.reveal(window);
      assert.deepEqual(events, ["show"]);
    }).pipe(Effect.provide(layerTest)),
  );
});
