import type { DesktopComputerUseBridge } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { COMPUTER_USE_CHANNELS } from "../ipc/channels.ts";
import { methods } from "../ipc/methods/computerUse.ts";
import { DesktopComputerUse, Manager } from "./DesktopComputerUseManager.ts";

const mocks = vi.hoisted(() => ({
  expose: vi.fn<(name: string, bridge: DesktopComputerUseBridge) => void>(),
  invoke: vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(),
  on: vi.fn<(channel: string, listener: (event: unknown, value: unknown) => void) => void>(),
  removeListener: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: {
    invoke: mocks.invoke,
    on: mocks.on,
    removeListener: mocks.removeListener,
    sendSync: () => undefined,
  },
  webFrame: {},
  webUtils: {},
}));
vi.mock("@clerk/electron/preload", () => ({ exposeClerkBridge: () => undefined }));

it.effect("uses trusted, schema-checked IPC for the exposed preload surface", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const trusted = { sender: { id: 1 }, senderFrame: mainFrame };
    const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const manager = new Manager(
      { reason: "Unsupported" },
      { getEnabled: async () => false, setEnabled: async () => {} },
      () => {},
      async () => {},
    );
    mocks.invoke.mockImplementation(async (channel, payload) =>
      handlers.get(channel)?.(trusted, payload),
    );
    vi.stubGlobal("document", { fullscreenElement: null, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        vi.unstubAllGlobals();
      }),
    );
    yield* Effect.promise(() => import("../preload.ts"));
    const bridge = mocks.expose.mock.calls.find(([key]) => key === "desktopBridge")?.[1];
    expect(bridge).toBeDefined();
    yield* Effect.gen(function* () {
      const ipc = yield* DesktopIpc.DesktopIpc;
      for (const method of methods) yield* ipc.handle(method);
      yield* Effect.promise(async () => {
        const snapshot = await bridge!.computerUseGetState();
        expect(snapshot).toMatchObject({ unsupportedReason: "Unsupported", enabled: false });
        expect(mocks.invoke).toHaveBeenCalledWith(COMPUTER_USE_CHANNELS.getState);
        await expect(bridge!.computerUseSetEnabled(false)).resolves.toEqual(snapshot);
        const getState = handlers.get(COMPUTER_USE_CHANNELS.getState)!;
        for (const sender of [
          { sender: { id: 1 }, senderFrame: {} },
          { sender: { id: 2 }, senderFrame: mainFrame },
        ]) {
          await expect(getState(sender, undefined)).rejects.toThrow(/not the app window/);
        }
        await expect(
          handlers.get(COMPUTER_USE_CHANNELS.openPermissionSettings)!(
            trusted,
            "file:///etc/passwd",
          ),
        ).rejects.toThrow();
        const listener = vi.fn();
        const unsubscribe = bridge!.onComputerUseStateChanged(listener);
        const [channel, callback] = mocks.on.mock.lastCall!;
        expect(channel).toBe(COMPUTER_USE_CHANNELS.stateChanged);
        callback({ sender: "must not cross preload" }, snapshot);
        expect(listener).toHaveBeenCalledExactlyOnceWith(snapshot);
        unsubscribe();
        expect(mocks.removeListener).toHaveBeenCalledWith(channel, callback);
      });
    }).pipe(
      Effect.provideService(DesktopComputerUse, manager),
      Effect.provide(
        DesktopIpc.layer({
          handle: (channel, listener) => void handlers.set(channel, listener),
          removeHandler: (channel) => void handlers.delete(channel),
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome({
                webContents: { id: 1, mainFrame },
              } as unknown as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );
  }),
);
