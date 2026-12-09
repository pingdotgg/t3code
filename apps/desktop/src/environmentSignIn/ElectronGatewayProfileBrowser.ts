import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { GatewayProfileBrowser } from "./GatewayProfiles.ts";

const partitionOf = (profileId: string) => `persist:t3-gateway-${profileId}`;

const sameAddress = (a: string, b: string) => URL.parse(a)?.href === URL.parse(b)?.href;

export const layer = Layer.effect(
  GatewayProfileBrowser,
  Effect.gen(function* () {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const windows = new Map<string, Electron.BrowserWindow>();
    const lockedDown = new WeakSet<Electron.Session>();

    // A profile exists to hold one gateway's sign-in. It downloads nothing and is granted nothing.
    const sessionOf = (profileId: string) => {
      const session = Electron.session.fromPartition(partitionOf(profileId));
      if (!lockedDown.has(session)) {
        lockedDown.add(session);
        session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        session.on("will-download", (event) => event.preventDefault());
      }
      return session;
    };

    return GatewayProfileBrowser.of({
      cookies: (profileId, url) => sessionOf(profileId).cookies.get({ url }),
      setCookie: (profileId, cookie) =>
        cookie.expired
          ? sessionOf(profileId).cookies.remove(cookie.url, cookie.name)
          : sessionOf(profileId).cookies.set({
              url: cookie.url,
              name: cookie.name,
              value: cookie.value,
              path: cookie.path,
              secure: cookie.secure,
              httpOnly: cookie.httpOnly,
              ...(cookie.domain === undefined ? {} : { domain: cookie.domain }),
              ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
              ...(cookie.expirationDate === undefined
                ? {}
                : { expirationDate: cookie.expirationDate }),
            }),
      clear: Effect.fn("desktop.gatewayProfileBrowser.clear")(function* (profileId) {
        windows.get(profileId)?.destroy();
        const session = sessionOf(profileId);
        yield* Effect.promise(() =>
          Promise.all([session.clearStorageData(), session.clearCache()]),
        ).pipe(
          Effect.catchDefect((cause) =>
            Effect.logWarning("Could not clear a gateway sign-in profile.", { cause }),
          ),
        );
      }),
      signIn: Effect.fn("desktop.gatewayProfileBrowser.signIn")(function* ({
        profileId,
        returnUrl,
      }) {
        const session = sessionOf(profileId);
        const parent = Option.getOrUndefined(yield* electronWindow.main);
        const created = yield* electronWindow
          .create(
            {
              width: 520,
              height: 720,
              ...(parent === undefined ? {} : { parent }),
              title: URL.parse(returnUrl)?.host ?? "",
              autoHideMenuBar: true,
              // No preload, no Node and no app bridge: the page is the gateway's, not ours.
              webPreferences: {
                session,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                webviewTag: false,
              },
            },
            { auxiliary: true },
          )
          .pipe(Effect.option);
        if (Option.isNone(created)) return "cancelled" as const;
        const window = created.value;
        windows.set(profileId, window);
        return yield* Effect.callback<"returned" | "cancelled">((resume) => {
          const contents = window.webContents;
          const stayOnHttps = (event: Electron.Event, url: string) => {
            if (URL.parse(url)?.protocol !== "https:") event.preventDefault();
          };
          contents.setWindowOpenHandler(() => ({ action: "deny" }));
          contents.on("will-navigate", stayOnHttps);
          contents.on("will-redirect", stayOnHttps);
          // The title is the address on screen, whatever the page calls itself.
          window.on("page-title-updated", (event) => event.preventDefault());
          contents.on("did-navigate", (_event, url, httpResponseCode) => {
            window.setTitle(URL.parse(url)?.host ?? "");
            // Back at the address it started for, served by its own origin: the gateway let it in.
            if (sameAddress(url, returnUrl) && httpResponseCode === 200) {
              resume(Effect.succeed("returned"));
              window.destroy();
            }
          });
          window.on("closed", () => {
            if (windows.get(profileId) === window) windows.delete(profileId);
            resume(Effect.succeed("cancelled"));
          });
          // A page that fails to load stays up with its error until the person closes it.
          void contents.loadURL(returnUrl).catch(() => {});
          return Effect.sync(() => {
            if (!window.isDestroyed()) window.destroy();
          });
        });
      }),
    });
  }),
);
