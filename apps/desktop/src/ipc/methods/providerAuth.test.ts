import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Electron from "electron";
import { expect, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";
import { installProviderAuth } from "./providerAuth.ts";

const CALLBACK_URL = "http://127.0.0.1:51234/auth/callback?code=test-code";
const target = {
  environmentId: EnvironmentId.make("remote-1"),
  instanceId: ProviderInstanceId.make("work"),
  flowId: "flow-1",
};

function makeFakeWindow(loading = false) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const send = vi.fn();
  const window = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      isLoadingMainFrame: () => loading,
      send,
      once: (event: string, listener: () => void) => listeners.set(event, listener),
      on: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener),
      removeListener: (event: string) => listeners.delete(event),
    },
  } as unknown as Electron.BrowserWindow;
  return { window, send, emit: (event: string, arg?: unknown) => listeners.get(event)?.(arg) };
}

it.effect.each(["stays", "closes", "reloads"] as const)(
  "completes ChatGPT sign-in once when the main window %s meanwhile",
  (scenario) => {
    const original = makeFakeWindow();
    const reopened = makeFakeWindow(true);
    const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const callback = Promise.withResolvers<string>();
    let main = Option.some(original.window);
    const navigateMain = vi.fn((_url: string) =>
      Effect.sync(() => {
        if (scenario === "closes") main = Option.some(reopened.window);
      }),
    );

    return Effect.gen(function* () {
      yield* installProviderAuth(() => callback.promise);
      const invoke = (channel: string, payload?: unknown) =>
        Promise.resolve(handlers.get(channel)!({ sender: { id: 1 } }, payload));
      const reply = invoke(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL, {
        ...target,
        authorizationUrl: "https://auth.openai.com/api/accounts/authorize",
        returnUrl: "t3code://app/settings/providers?environmentId=remote-1&instanceId=work",
      });
      if (scenario === "closes") {
        original.emit("destroyed");
        main = Option.none();
      }
      if (scenario === "reloads") {
        original.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      }
      callback.resolve(CALLBACK_URL);
      expect(yield* Effect.promise(() => reply)).toBe(CALLBACK_URL);
      expect(reopened.send).not.toHaveBeenCalled();
      reopened.emit("did-stop-loading");

      const delivery = [
        IpcChannels.PROVIDER_AUTH_CALLBACK_DELIVERY_CHANNEL,
        { ...target, callbackUrl: CALLBACK_URL },
      ];
      expect(navigateMain.mock.calls).toEqual(
        scenario === "stays"
          ? []
          : [["t3code://app/#/settings/providers?environmentId=remote-1&instanceId=work"]],
      );
      expect(original.send.mock.calls).toEqual(scenario === "reloads" ? [delivery] : []);
      expect(reopened.send.mock.calls).toEqual(scenario === "closes" ? [delivery] : []);
    }).pipe(
      Effect.scoped,
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Effect.provideService(
        ElectronShell.ElectronShell,
        {} as ElectronShell.ElectronShell["Service"],
      ),
      Effect.provideService(ElectronWindow.ElectronWindow, {
        main: Effect.sync(() => main),
        reveal: () => Effect.void,
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
      Effect.provideService(DesktopWindow.DesktopWindow, {
        navigateMain,
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
      Effect.provide([
        DesktopState.layer,
        DesktopIpc.layerTest({
          handle: (channel, handler) => void handlers.set(channel, handler),
          removeHandler: (channel) => void handlers.delete(channel),
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ]),
    );
  },
);
