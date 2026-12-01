import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { registerPluginThreadWindow } from "../window/DesktopPluginWindows.ts";
import { GET_DESKTOP_PLUGIN_TRUST_CHANNEL } from "./channels.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

it.effect("checks renderer frame and reserves trust changes for the primary window", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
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
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

    yield* ipc.handle({
      channel: GET_DESKTOP_PLUGIN_TRUST_CHANNEL,
      handler: () => Effect.succeed("plugin-trust"),
    });

    const popoutFrame = {};
    const cleanup = yield* Effect.sync(() => {
      let unregister: (() => void) | undefined;
      registerPluginThreadWindow({
        webContents: { id: 3, mainFrame: popoutFrame },
        isDestroyed: () => false,
        once: (_event: string, callback: () => void) => {
          unregister = callback;
        },
      } as unknown as Electron.BrowserWindow);
      return () => unregister?.();
    });
    yield* Effect.addFinalizer(() => Effect.sync(cleanup));

    const call = (channel: string, sender: DesktopIpc.DesktopIpcInvokeEvent) =>
      Effect.promise(() =>
        Promise.resolve(invoke.get(channel)!(sender, undefined)).catch(() => "rejected"),
      );

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      appSubframe: { sender: { id: 1 }, senderFrame: {} },
      previewGuest: { sender: { id: 2 }, senderFrame: {} },
      popout: { sender: { id: 3 }, senderFrame: popoutFrame },
      popoutSubframe: { sender: { id: 3 }, senderFrame: {} },
    };
    const results: Record<string, unknown> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const event = { ...sender, returnValue: "unset" as unknown };
      sync.get("token-sync")!(event);
      results[name] = [
        yield* call("token", sender),
        event.returnValue,
        yield* call(GET_DESKTOP_PLUGIN_TRUST_CHANNEL, sender),
      ];
    }
    assert.deepEqual(results, {
      app: ["secret", "secret", "plugin-trust"],
      appSubframe: ["rejected", undefined, "rejected"],
      previewGuest: ["rejected", undefined, "rejected"],
      popout: ["secret", "secret", "rejected"],
      popoutSubframe: ["rejected", undefined, "rejected"],
    });
  }),
);
