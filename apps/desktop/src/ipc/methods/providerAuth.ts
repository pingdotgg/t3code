import {
  DesktopProviderAuthCallbackContextSchema,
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

const Request = Schema.String.check(Schema.isMaxLength(16_384));
const ReceiveRequest = Schema.Union([
  Request,
  Schema.Struct({
    authorizationUrl: Request,
    ...DesktopProviderAuthCallbackContextSchema.fields,
  }),
]);

function watchRendererExit(webContents: Electron.WebContents, onGone: () => void): () => void {
  const onNav = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (event.isMainFrame && !event.isSameDocument) onGone();
  };
  webContents.on("did-start-navigation", onNav);
  webContents.on("render-process-gone", onGone);
  webContents.on("destroyed", onGone);
  return () => {
    webContents.removeListener("did-start-navigation", onNav);
    webContents.removeListener("render-process-gone", onGone);
    webContents.removeListener("destroyed", onGone);
  };
}

export const installProviderAuth = Effect.fn("desktop.ipc.installProviderAuth")(function* (
  receiveCallback: typeof receiveCodexAuthCallback = receiveCodexAuthCallback,
) {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const shell = yield* ElectronShell.ElectronShell;
  const windows = yield* ElectronWindow.ElectronWindow;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const { isDevelopment } = yield* DesktopEnvironment.DesktopEnvironment;
  const { quitting } = yield* DesktopState.DesktopState;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<ElectronShell.ElectronShell>());
  const pending: Array<DesktopProviderAuthCallbackDelivery> = [];
  let listening: Electron.WebContents | null = null;
  let detachListening: (() => void) | null = null;
  const stopListening = () => {
    detachListening?.();
    detachListening = null;
    listening = null;
  };
  const flush = Effect.gen(function* () {
    if (listening === null || pending.length === 0) return;
    const main = yield* windows.main;
    if (Option.isNone(main) || main.value.webContents !== listening) return;
    if (listening.isDestroyed()) return stopListening();
    for (const delivery of pending.splice(0)) {
      listening.send(IpcChannels.PROVIDER_AUTH_CALLBACK_DELIVERY_CHANNEL, delivery);
    }
  });

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL,
      payload: ReceiveRequest,
      result: Schema.String,
      handler: Effect.fn("desktop.ipc.providerAuth.receive")(function* (raw) {
        const authorizationUrl = typeof raw === "string" ? raw : raw.authorizationUrl;
        const caller = Option.getOrNull(yield* windows.main)?.webContents ?? null;
        let callerGone = caller === null || caller.isDestroyed();
        const detachCaller =
          caller && !callerGone ? watchRendererExit(caller, () => (callerGone = true)) : null;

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
        }).pipe(Effect.ensuring(Effect.sync(() => detachCaller?.())));

        if (yield* Ref.get(quitting)) return callbackUrl;
        const currentMain = yield* windows.main;
        if (
          !callerGone &&
          Option.isSome(currentMain) &&
          !currentMain.value.isDestroyed() &&
          currentMain.value.webContents === caller &&
          !caller.isDestroyed()
        ) {
          yield* windows.reveal(currentMain.value);
          return callbackUrl;
        }

        const reopen =
          typeof raw === "string"
            ? desktopWindow.activate
            : Effect.gen(function* () {
                const { environmentId, instanceId, flowId, returnUrl } = raw;
                pending.push({ environmentId, instanceId, flowId, callbackUrl });
                const destination =
                  desktopProviderAuthReturnUrl(returnUrl, isDevelopment) ??
                  `${getDesktopUrl(isDevelopment)}#/settings/providers?${new URLSearchParams({
                    environmentId,
                    instanceId,
                  })}`;
                yield* desktopWindow.navigateMain(destination);
              });
        yield* reopen.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not reopen main window for provider auth callback", cause),
          ),
        );
        yield* flush;
        return callbackUrl;
      }),
    }),
  );

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.PROVIDER_AUTH_CALLBACK_READY_CHANNEL,
      payload: Schema.Void,
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.providerAuth.ready")(function* () {
        const main = yield* windows.main;
        if (Option.isNone(main) || main.value.webContents.isDestroyed()) return;
        const webContents = main.value.webContents;
        if (listening !== webContents) {
          stopListening();
          listening = webContents;
          detachListening = watchRendererExit(webContents, stopListening);
        }
        yield* flush;
      }),
    }),
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopListening();
      pending.length = 0;
    }),
  );
});

export const cancelProviderAuthCallback = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CANCEL_PROVIDER_AUTH_CALLBACK_CHANNEL,
  payload: Request,
  result: Schema.Void,
  handler: (authorizationUrl) =>
    Effect.try({
      try: () => cancelCodexAuthCallback(authorizationUrl),
      catch: () => new CodexAuthCallbackError({ detail: "Invalid ChatGPT sign-in request." }),
    }),
});
