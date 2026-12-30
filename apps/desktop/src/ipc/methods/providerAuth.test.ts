import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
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

function makeFakeWindow(id: number) {
  let destroyed = false;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sent: Array<{ readonly channel: string; readonly payload: unknown }> = [];
  const webContents = {
    id,
    isDestroyed: () => destroyed,
    send: (channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      const wrapped = (...args: unknown[]) => {
        listeners.get(event)?.delete(wrapped);
        listener(...args);
      };
      const set = listeners.get(event) ?? new Set();
      set.add(wrapped);
      listeners.set(event, set);
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
    },
  };
  const window = {
    webContents,
    isDestroyed: () => destroyed,
  } as unknown as Electron.BrowserWindow;
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of Array.from(listeners.get(event) ?? [])) {
      listener(...args);
    }
  };
  return {
    window,
    sent,
    emit,
    destroy: () => {
      destroyed = true;
      emit("destroyed");
    },
  };
}

const AUTHORIZATION_URL =
  "https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fauth%2Fcallback&state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256&code_challenge=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CALLBACK_URL =
  "http://127.0.0.1:51234/auth/callback?state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code=test-code&client_id=oaiapp_test";

function makeHarness(options?: { readonly isDevelopment?: boolean }) {
  const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  let mainWindow: Option.Option<Electron.BrowserWindow> = Option.none();
  const revealed: Electron.BrowserWindow[] = [];
  const navigated: string[] = [];
  const activated: number[] = [];
  const pendingCallback = Promise.withResolvers<string>();

  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        isDevelopment: options?.isDevelopment ?? false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Effect.provideService(ElectronShell.ElectronShell, {
        openExternal: () => Effect.succeed(true),
      } as unknown as ElectronShell.ElectronShell["Service"]),
      Effect.provideService(ElectronWindow.ElectronWindow, {
        main: Effect.sync(() => mainWindow),
        currentMainOrFirst: Effect.sync(() => mainWindow),
        reveal: (window: Electron.BrowserWindow) =>
          Effect.sync(() => {
            revealed.push(window);
          }),
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
      Effect.provideService(DesktopWindow.DesktopWindow, {
        navigateMain: (url: string) =>
          Effect.sync(() => {
            navigated.push(url);
          }),
        activate: Effect.sync(() => {
          activated.push(1);
        }),
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
      Effect.provide([
        DesktopState.layer,
        DesktopIpc.layerTest({
          handle: (channel, handler) => {
            handlers.set(channel, handler);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ]),
    );

  return {
    handlers,
    revealed,
    navigated,
    activated,
    pendingCallback,
    setMain: (window: Electron.BrowserWindow | null) => {
      mainWindow = Option.fromNullishOr(window);
    },
    receiveCallback: vi.fn(async () => pendingCallback.promise),
    provide,
  };
}

it.effect(
  "reveals the live originating window and returns the callback URL without queueing delivery",
  () => {
    const harness = makeHarness();
    const firstWindow = makeFakeWindow(1);
    harness.setMain(firstWindow.window);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* installProviderAuth(harness.receiveCallback);
        const receive = harness.handlers.get(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL)!;
        const takePending = harness.handlers.get(
          IpcChannels.TAKE_PENDING_PROVIDER_AUTH_CALLBACKS_CHANNEL,
        )!;

        const receivePromise = Promise.resolve(
          receive(
            { sender: { id: 1 } },
            {
              authorizationUrl: AUTHORIZATION_URL,
              environmentId: EnvironmentId.make("local"),
              instanceId: ProviderInstanceId.make("codex"),
              flowId: "flow-live",
              returnUrl: "t3code://app/settings/providers?environmentId=local&instanceId=codex",
            },
          ),
        );
        harness.pendingCallback.resolve(CALLBACK_URL);
        const result = yield* Effect.promise(() => receivePromise);

        expect(result).toBe(CALLBACK_URL);
        expect(harness.revealed).toEqual([firstWindow.window]);
        expect(harness.navigated).toEqual([]);
        expect(firstWindow.sent).toEqual([]);
        const pending = yield* Effect.promise(() =>
          Promise.resolve(takePending({ sender: { id: 1 } }, undefined)),
        );
        expect(pending).toEqual([]);
      }),
    ).pipe(harness.provide);
  },
);

it.effect(
  "reopens the main window at the provider hash route and queues completion when the main window closed mid-sign-in",
  () => {
    const harness = makeHarness();
    const closedWindow = makeFakeWindow(1);
    const reopenedWindow = makeFakeWindow(2);
    harness.setMain(closedWindow.window);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* installProviderAuth(harness.receiveCallback);
        const receive = harness.handlers.get(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL)!;
        const takePending = harness.handlers.get(
          IpcChannels.TAKE_PENDING_PROVIDER_AUTH_CALLBACKS_CHANNEL,
        )!;

        const receivePromise = Promise.resolve(
          receive(
            { sender: { id: 1 } },
            {
              authorizationUrl: AUTHORIZATION_URL,
              environmentId: EnvironmentId.make("local"),
              instanceId: ProviderInstanceId.make("codex"),
              flowId: "flow-closed",
              returnUrl: "t3code://app/settings/providers?environmentId=local&instanceId=codex",
            },
          ),
        );

        // User closes the macOS main window before finishing ChatGPT sign-in in the browser.
        closedWindow.destroy();
        harness.setMain(null);
        harness.pendingCallback.resolve(CALLBACK_URL);
        yield* Effect.promise(() => receivePromise);

        expect(harness.revealed).toEqual([]);
        expect(harness.navigated).toEqual([
          "t3code://app/#/settings/providers?environmentId=local&instanceId=codex",
        ]);

        // Reopened main window boots startProviderAuthDelivery and drains pending callbacks.
        harness.setMain(reopenedWindow.window);
        const pending = yield* Effect.promise(() =>
          Promise.resolve(takePending({ sender: { id: 2 } }, undefined)),
        );
        expect(pending).toEqual([
          {
            environmentId: "local",
            instanceId: "codex",
            flowId: "flow-closed",
            callbackUrl: CALLBACK_URL,
          },
        ]);
        const secondDrain = yield* Effect.promise(() =>
          Promise.resolve(takePending({ sender: { id: 2 } }, undefined)),
        );
        expect(secondDrain).toEqual([]);
      }),
    ).pipe(harness.provide);
  },
);

it.effect(
  "navigates and pushes delivery immediately when a replacement window is already ready",
  () => {
    const harness = makeHarness({ isDevelopment: true });
    const originalWindow = makeFakeWindow(1);
    const replacementWindow = makeFakeWindow(2);
    harness.setMain(originalWindow.window);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* installProviderAuth(harness.receiveCallback);
        const receive = harness.handlers.get(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL)!;
        const takePending = harness.handlers.get(
          IpcChannels.TAKE_PENDING_PROVIDER_AUTH_CALLBACKS_CHANNEL,
        )!;

        const receivePromise = Promise.resolve(
          receive(
            { sender: { id: 1 } },
            {
              authorizationUrl: AUTHORIZATION_URL,
              environmentId: EnvironmentId.make("remote-1"),
              instanceId: ProviderInstanceId.make("work"),
              flowId: "flow-replaced",
              returnUrl:
                "t3code-dev://app/settings/providers?environmentId=remote-1&instanceId=work",
            },
          ),
        );

        originalWindow.destroy();
        harness.setMain(replacementWindow.window);
        yield* Effect.promise(() => Promise.resolve(takePending({ sender: { id: 2 } }, undefined)));

        harness.pendingCallback.resolve(CALLBACK_URL);
        yield* Effect.promise(() => receivePromise);

        expect(harness.navigated).toEqual([
          "t3code-dev://app/#/settings/providers?environmentId=remote-1&instanceId=work",
        ]);
        expect(replacementWindow.sent).toEqual([
          {
            channel: IpcChannels.PROVIDER_AUTH_CALLBACK_DELIVERY_CHANNEL,
            payload: {
              environmentId: "remote-1",
              instanceId: "work",
              flowId: "flow-replaced",
              callbackUrl: CALLBACK_URL,
            },
          },
        ]);
      }),
    ).pipe(harness.provide);
  },
);

it.effect(
  "falls back to /settings/providers and delivers when the calling window reloads without returnUrl",
  () => {
    const harness = makeHarness();
    const reloadedWindow = makeFakeWindow(1);
    harness.setMain(reloadedWindow.window);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* installProviderAuth(harness.receiveCallback);
        const receive = harness.handlers.get(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL)!;
        const takePending = harness.handlers.get(
          IpcChannels.TAKE_PENDING_PROVIDER_AUTH_CALLBACKS_CHANNEL,
        )!;

        const receivePromise = Promise.resolve(
          receive(
            { sender: { id: 1 } },
            {
              authorizationUrl: AUTHORIZATION_URL,
              environmentId: EnvironmentId.make("local"),
              instanceId: ProviderInstanceId.make("codex"),
              flowId: "flow-reloaded",
            },
          ),
        );

        reloadedWindow.emit("did-start-navigation", {
          isMainFrame: true,
          isSameDocument: false,
        });
        yield* Effect.promise(() => Promise.resolve(takePending({ sender: { id: 1 } }, undefined)));

        harness.pendingCallback.resolve(CALLBACK_URL);
        yield* Effect.promise(() => receivePromise);

        expect(harness.navigated).toEqual([
          "t3code://app/#/settings/providers?environmentId=local&instanceId=codex",
        ]);
        expect(reloadedWindow.sent).toEqual([
          {
            channel: IpcChannels.PROVIDER_AUTH_CALLBACK_DELIVERY_CHANNEL,
            payload: {
              environmentId: "local",
              instanceId: "codex",
              flowId: "flow-reloaded",
              callbackUrl: CALLBACK_URL,
            },
          },
        ]);
      }),
    ).pipe(harness.provide);
  },
);

it.effect("does not reopen or queue delivery when the desktop app is quitting", () => {
  const harness = makeHarness();
  const closingWindow = makeFakeWindow(1);
  harness.setMain(closingWindow.window);

  return Effect.scoped(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      yield* installProviderAuth(harness.receiveCallback);
      const receive = harness.handlers.get(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL)!;

      const receivePromise = Promise.resolve(
        receive(
          { sender: { id: 1 } },
          {
            authorizationUrl: AUTHORIZATION_URL,
            environmentId: EnvironmentId.make("local"),
            instanceId: ProviderInstanceId.make("codex"),
            flowId: "flow-quit",
            returnUrl: "t3code://app/settings/providers?instanceId=codex",
          },
        ),
      );

      yield* Ref.set(state.quitting, true);
      closingWindow.destroy();
      harness.setMain(null);
      harness.pendingCallback.resolve(CALLBACK_URL);
      yield* Effect.promise(() => receivePromise);

      expect(harness.navigated).toEqual([]);
      expect(harness.revealed).toEqual([]);
    }),
  ).pipe(harness.provide);
});
