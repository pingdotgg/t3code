import * as NodeURL from "node:url";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import { codexAuthDeliveryUrl, readCodexAuthHandoff } from "@t3tools/shared/codexAuthHandoff";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import { readPairingAppLink } from "@t3tools/shared/remote";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { CodexAuthCallbackError, receiveCodexAuthCallback } from "./CodexAuthCallback.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopWorkosAuth from "./DesktopWorkosAuth.ts";

export class DesktopDeepLinks extends Context.Service<
  DesktopDeepLinks,
  {
    readonly configure: Effect.Effect<
      void,
      never,
      | ElectronApp.ElectronApp
      | ElectronWindow.ElectronWindow
      | DesktopWebLinks.DesktopWebLinks
      | DesktopWorkosAuth.DesktopWorkosAuth
      | Scope.Scope
    >;
  }
>()("@t3tools/desktop/app/DesktopDeepLinks") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const shell = yield* ElectronShell.ElectronShell;
  const path = yield* Path.Path;

  // Must run before Electron is ready so userData and single-instance locking apply to the right profile.
  const userDataPath = yield* DesktopUserData.resolveUserDataPath(environment);
  yield* electronApp.setPath("userData", userDataPath);

  // Interrupt before runtime construction because quit is asynchronous.
  if (!(yield* electronApp.requestSingleInstanceLock)) {
    yield* electronApp.quit;
    return yield* Effect.interrupt;
  }
  // Chromium opens these caches at the first event-loop turn, before ready.
  yield* DesktopUserData.clearStaleGpuCaches({
    userDataPath,
    electronVersion: process.versions.electron,
  });

  const pendingSecondInstances: Array<readonly string[]> = [];
  let handleSecondInstance = (argv: readonly string[]) => {
    pendingSecondInstances.push(argv);
  };
  yield* electronApp.on("second-instance", (_event: unknown, argv: readonly string[]) => {
    handleSecondInstance(argv);
  });
  // macOS hands a launch link to open-url, which can fire before configure runs.
  const pendingOpenUrls: Array<string> = [];
  let handleOpenUrl = (url: string) => {
    pendingOpenUrls.push(url);
    return true;
  };
  yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
    if (handleOpenUrl(url)) event.preventDefault();
  });

  return DesktopDeepLinks.of({
    configure: Effect.gen(function* () {
      const electronApp = yield* ElectronApp.ElectronApp;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      const workosAuth = yield* DesktopWorkosAuth.DesktopWorkosAuth;
      const context = yield* Effect.context<
        ElectronWindow.ElectronWindow | DesktopWorkosAuth.DesktopWorkosAuth
      >();
      const runPromise = Effect.runPromiseWith(context);

      const scheme = ElectronProtocol.getDesktopScheme(environment.isDevelopment);
      // Linux uses DesktopLinuxUrlHandler; macOS dev uses electron-launcher.mjs Info.plist + LaunchServices.
      if (
        environment.platform === "win32" ||
        (environment.platform === "darwin" && environment.isPackaged)
      ) {
        const proc = process as NodeJS.Process & { defaultApp?: boolean };
        if (proc.defaultApp && proc.argv.length >= 2 && proc.argv[1]) {
          yield* electronApp.setAsDefaultProtocolClient(scheme, proc.execPath, [
            path.resolve(proc.argv[1]),
          ]);
        } else {
          yield* electronApp.setAsDefaultProtocolClient(scheme);
        }
      }

      const revealMainWindow = Effect.fn("desktop.deepLinks.revealMainWindow")(function* () {
        const mainWindow = yield* electronWindow.currentMainOrFirst;
        if (Option.isSome(mainWindow)) {
          yield* electronWindow.reveal(mainWindow.value);
        }
      });

      const handleWorkosAuthCallback = (value: string | undefined) => {
        if (!value || !DesktopWorkosAuth.isWorkosCallbackUrl(value, environment.isDevelopment)) {
          return false;
        }
        void runPromise(
          Effect.gen(function* () {
            yield* electronApp.whenReady;
            yield* workosAuth.handleCallbackUrl(value);
            yield* revealMainWindow();
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not process WorkOS auth callback", cause),
            ),
          ),
        );
        return true;
      };

      const startProviderAuthHandoff = (value: string | undefined) => {
        if (!value) return false;
        const request = readCodexAuthHandoff(value, environment.isDevelopment);
        if (!request) return false;
        void runPromise(
          Effect.gen(function* () {
            yield* electronApp.whenReady;
            yield* Effect.tryPromise({
              try: (signal) =>
                receiveCodexAuthCallback(
                  request.authorizationUrl,
                  (url) => runPromise(shell.openExternal(url)),
                  (callbackUrl) => codexAuthDeliveryUrl(request, callbackUrl),
                  signal,
                ),
              catch: () =>
                new CodexAuthCallbackError({
                  detail:
                    "Could not receive hosted web ChatGPT sign-in. Retry or use the redirect URL in the web app.",
                }),
            });
          }).pipe(
            Effect.catch(() => Effect.logWarning("Could not complete ChatGPT desktop handoff.")),
          ),
        );
        return true;
      };

      const resumeProviderAuth = (value: string | undefined) => {
        const destination = providerAuthReturnUrl(value);
        const expectedOrigin = `${scheme}://app`;
        if (!destination?.startsWith(`${expectedOrigin}/`)) return false;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isNone(mainWindow)) return;
            yield* Effect.promise(() => mainWindow.value.loadURL(destination));
            yield* electronWindow.reveal(mainWindow.value);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not return to provider setup", cause),
            ),
          ),
        );
        return true;
      };

      const openAppLink = (value: string | undefined) => {
        if (!value || (promptLinkAppPath(value) === null && readPairingAppLink(value) === null))
          return false;
        void runPromise(webLinks.receive(value));
        return true;
      };

      const args = yield* HostProcess.Arguments;
      args.some(
        (value) =>
          handleWorkosAuthCallback(value) || startProviderAuthHandoff(value) || openAppLink(value),
      );

      const openWebLink = (url: string) => {
        if (!DesktopWebLinks.isWebLink(url)) return false;
        void runPromise(webLinks.receive(url));
        return true;
      };

      handleOpenUrl = (url) =>
        handleWorkosAuthCallback(url) ||
        startProviderAuthHandoff(url) ||
        resumeProviderAuth(url) ||
        openWebLink(url) ||
        openAppLink(url);
      for (const url of pendingOpenUrls.splice(0)) handleOpenUrl(url);

      yield* electronApp.on("open-file", (event: { preventDefault: () => void }, path: string) => {
        if (!DesktopWebLinks.isWebPageFile(path)) return;
        event.preventDefault();
        void runPromise(webLinks.receive(NodeURL.pathToFileURL(path).href));
      });

      handleSecondInstance = (argv) => {
        if (
          argv?.some(
            (value) =>
              handleWorkosAuthCallback(value) ||
              startProviderAuthHandoff(value) ||
              resumeProviderAuth(value) ||
              openAppLink(value),
          )
        )
          return;
        void runPromise(revealMainWindow());
      };
      for (const argv of pendingSecondInstances.splice(0)) handleSecondInstance(argv);
    }).pipe(Effect.withSpan("desktop.deepLinks.configure")),
  });
});

export const layer = Layer.effect(DesktopDeepLinks, make);
