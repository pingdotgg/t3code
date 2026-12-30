import {
  DesktopProviderAuthCallbackContextSchema,
  DesktopProviderAuthCallbackDeliverySchema,
  type DesktopProviderAuthCallbackDelivery,
} from "@t3tools/contracts/ipc";
import { desktopProviderAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import {
  receiveCodexAuthCallback,
  cancelCodexAuthCallback,
  CodexAuthCallbackError,
} from "../../app/CodexAuthCallback.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

const AuthorizationUrl = Schema.String.check(Schema.isMaxLength(16_384));

const ReceiveRequest = Schema.Union([
  AuthorizationUrl,
  Schema.Struct({
    authorizationUrl: AuthorizationUrl,
    ...DesktopProviderAuthCallbackContextSchema.fields,
  }),
]);

function desktopCallbackDestination(
  request: {
    readonly environmentId: string;
    readonly instanceId: string;
    readonly returnUrl?: string | undefined;
  },
  isDevelopment: boolean,
): string {
  const fromReturnUrl = desktopProviderAuthReturnUrl(request.returnUrl, isDevelopment);
  if (fromReturnUrl) return fromReturnUrl;
  const search = new URLSearchParams({
    environmentId: request.environmentId,
    instanceId: request.instanceId,
  });
  return `${getDesktopUrl(isDevelopment)}#/settings/providers?${search.toString()}`;
}

function trackRendererLifecycle(webContents: Electron.WebContents, onGone: () => void): () => void {
  const onNavigation = (
    event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => {
    if (event.isMainFrame && !event.isSameDocument) onGone();
  };
  webContents.on("did-start-navigation", onNavigation);
  webContents.on("render-process-gone", onGone);
  webContents.once("destroyed", onGone);
  return () => {
    webContents.removeListener("did-start-navigation", onNavigation);
    webContents.removeListener("render-process-gone", onGone);
    webContents.removeListener("destroyed", onGone);
  };
}

function makeProviderAuthMethods(
  receiveCallback: typeof receiveCodexAuthCallback = receiveCodexAuthCallback,
  cancelCallback: typeof cancelCodexAuthCallback = cancelCodexAuthCallback,
) {
  const pendingDeliveries: Array<DesktopProviderAuthCallbackDelivery> = [];
  let listening: Electron.WebContents | null = null;
  let detachListening: (() => void) | null = null;

  const stopListening = () => {
    detachListening?.();
    detachListening = null;
    listening = null;
  };

  const flushDeliveries = Effect.fn("desktop.ipc.providerAuth.flushDeliveries")(function* () {
    const windows = yield* ElectronWindow.ElectronWindow;
    if (listening === null || pendingDeliveries.length === 0) return;
    const main = yield* windows.main;
    if (Option.isNone(main) || main.value.webContents !== listening) return;
    if (listening.isDestroyed()) {
      stopListening();
      return;
    }
    for (const delivery of pendingDeliveries.splice(0)) {
      listening.send(IpcChannels.PROVIDER_AUTH_CALLBACK_DELIVERY_CHANNEL, delivery);
    }
  });

  const receiveProviderAuthCallback = DesktopIpc.makeIpcMethod({
    channel: IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL,
    payload: ReceiveRequest,
    result: Schema.String,
    handler: Effect.fn("desktop.ipc.providerAuth.receive")(function* (rawRequest) {
      const shell = yield* ElectronShell.ElectronShell;
      const windows = yield* ElectronWindow.ElectronWindow;
      const desktopWindow = yield* DesktopWindow.DesktopWindow;
      const desktopEnvironment = yield* DesktopEnvironment.DesktopEnvironment;
      const desktopState = yield* DesktopState.DesktopState;
      const context = yield* Effect.context<ElectronShell.ElectronShell>();
      const runPromise = Effect.runPromiseWith(context);

      const authorizationUrl =
        typeof rawRequest === "string" ? rawRequest : rawRequest.authorizationUrl;
      const callbackContext = typeof rawRequest === "string" ? undefined : rawRequest;

      const callerWindow = yield* windows.main;
      const callerWebContents = Option.isSome(callerWindow) ? callerWindow.value.webContents : null;
      let callerGone = callerWebContents === null || callerWebContents.isDestroyed();
      const detachCaller =
        callerWebContents !== null && !callerGone
          ? trackRendererLifecycle(callerWebContents, () => {
              callerGone = true;
            })
          : null;

      const callbackUrl = yield* Effect.tryPromise({
        try: (signal) =>
          receiveCallback(
            authorizationUrl,
            (url) => runPromise(shell.openExternal(url)),
            undefined,
            signal,
          ),
        catch: () =>
          new CodexAuthCallbackError({
            detail:
              "Could not receive ChatGPT sign-in on this computer. Try again or paste the redirect URL.",
          }),
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            detachCaller?.();
          }),
        ),
      );

      if (yield* Ref.get(desktopState.quitting)) {
        return callbackUrl;
      }

      const currentMain = yield* windows.main;
      const callerStillAlive =
        !callerGone &&
        callerWebContents !== null &&
        Option.isSome(currentMain) &&
        !currentMain.value.isDestroyed() &&
        currentMain.value.webContents === callerWebContents &&
        !callerWebContents.isDestroyed();

      if (callerStillAlive) {
        yield* windows.reveal(currentMain.value);
        return callbackUrl;
      }

      if (callbackContext !== undefined) {
        pendingDeliveries.push({
          environmentId: callbackContext.environmentId,
          instanceId: callbackContext.instanceId,
          flowId: callbackContext.flowId,
          callbackUrl,
        });
        const destination = desktopCallbackDestination(
          callbackContext,
          desktopEnvironment.isDevelopment,
        );
        yield* desktopWindow
          .navigateMain(destination)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not reopen main window for provider auth callback", cause),
            ),
          );
        yield* flushDeliveries();
        return callbackUrl;
      }

      yield* desktopWindow.activate.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not reveal main window for provider auth callback", cause),
        ),
      );
      return callbackUrl;
    }),
  });

  const cancelProviderAuthCallback = DesktopIpc.makeIpcMethod({
    channel: IpcChannels.CANCEL_PROVIDER_AUTH_CALLBACK_CHANNEL,
    payload: AuthorizationUrl,
    result: Schema.Void,
    handler: (authorizationUrl) =>
      Effect.try({
        try: () => cancelCallback(authorizationUrl),
        catch: () => new CodexAuthCallbackError({ detail: "Invalid ChatGPT sign-in request." }),
      }),
  });

  const takePendingProviderAuthCallbacks = DesktopIpc.makeIpcMethod({
    channel: IpcChannels.TAKE_PENDING_PROVIDER_AUTH_CALLBACKS_CHANNEL,
    payload: Schema.Void,
    result: Schema.Array(DesktopProviderAuthCallbackDeliverySchema),
    handler: Effect.fn("desktop.ipc.providerAuth.takePending")(function* () {
      const windows = yield* ElectronWindow.ElectronWindow;
      const main = yield* windows.main;
      if (Option.isNone(main) || main.value.webContents.isDestroyed()) {
        return [];
      }
      const webContents = main.value.webContents;
      if (listening !== webContents) {
        stopListening();
        listening = webContents;
        detachListening = trackRendererLifecycle(webContents, stopListening);
      }
      return pendingDeliveries.splice(0);
    }),
  });

  const dispose = () => {
    stopListening();
    pendingDeliveries.length = 0;
  };

  return {
    receiveProviderAuthCallback,
    cancelProviderAuthCallback,
    takePendingProviderAuthCallbacks,
    dispose,
  };
}

export const installProviderAuth = Effect.fn("desktop.ipc.installProviderAuth")(function* (
  receiveCallback: typeof receiveCodexAuthCallback = receiveCodexAuthCallback,
  cancelCallback: typeof cancelCodexAuthCallback = cancelCodexAuthCallback,
) {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const methods = makeProviderAuthMethods(receiveCallback, cancelCallback);
  yield* ipc.handle(methods.receiveProviderAuthCallback);
  yield* ipc.handle(methods.cancelProviderAuthCallback);
  yield* ipc.handle(methods.takePendingProviderAuthCallbacks);
  yield* Effect.addFinalizer(() => Effect.sync(methods.dispose));
});
