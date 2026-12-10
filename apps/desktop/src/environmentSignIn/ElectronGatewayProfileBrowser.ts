import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Electron from "electron";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Electron's response is a Node Readable.
import * as NodeStream from "node:stream";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { GatewayProfileBrowser } from "./GatewayProfiles.ts";

const partitionOf = (profileId: string) => `persist:t3-gateway-${profileId}`;

const sameAddress = (a: string, b: string) => URL.parse(a)?.href === URL.parse(b)?.href;

const BODILESS_STATUSES = new Set([101, 204, 205, 304]);

/**
 * One request on a session's own network stack: its cookies, the system's proxy and the
 * system's certificates. A redirect is answered with its status and never followed. The
 * session's `fetch` cannot do that: told not to follow, it fails without saying why.
 */
const requestWithoutRedirects = (session: Electron.Session, url: string, init: RequestInit) =>
  new Promise<Response>((resolve, reject) => {
    const request = Electron.net.request({
      url,
      session,
      method: init.method ?? "GET",
      redirect: "manual",
      credentials: "include",
    });
    for (const [name, value] of new Headers(init.headers)) request.setHeader(name, value);
    const abort = () => {
      request.abort();
      reject(init.signal?.reason ?? new Error("The request was cancelled."));
    };
    if (init.signal?.aborted === true) return abort();
    init.signal?.addEventListener("abort", abort, { once: true });
    request.on("redirect", (status) => {
      request.abort();
      resolve(new Response(null, { status }));
    });
    request.on("response", (response) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        for (const each of Array.isArray(value) ? value : [value]) headers.append(name, each);
      }
      const bodiless = init.method === "HEAD" || BODILESS_STATUSES.has(response.statusCode);
      // A reader that stops reading pauses the response.
      const reader = bodiless
        ? undefined
        : (
            NodeStream.Readable.toWeb(
              response as unknown as NodeStream.Readable,
            ) as ReadableStream<Uint8Array>
          ).getReader();
      resolve(
        new Response(
          reader === undefined
            ? null
            : new ReadableStream<Uint8Array>(
                {
                  pull: async (controller) => {
                    const next = await reader.read().catch((cause: unknown) => {
                      controller.error(cause);
                      return undefined;
                    });
                    if (next?.done === true) controller.close();
                    else if (next !== undefined) controller.enqueue(next.value);
                  },
                  // Dropping the response does not stop Chromium's loader. Aborting does.
                  cancel: (reason) => {
                    request.abort();
                    return reader.cancel(reason).catch(() => undefined);
                  },
                },
                { highWaterMark: 0 },
              ),
          { status: response.statusCode, statusText: response.statusMessage, headers },
        ),
      );
    });
    request.on("error", reject);
    if (init.body instanceof Uint8Array) request.write(Buffer.from(init.body));
    request.end();
  });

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
        // Both: a check with no handler passes, and some APIs only ever check.
        session.setPermissionCheckHandler(() => false);
        session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        session.on("will-download", (event) => event.preventDefault());
      }
      return session;
    };

    return GatewayProfileBrowser.of({
      cookieHeader: async (profileId, url) => {
        const cookies = await sessionOf(profileId).cookies.get({ url });
        return cookies.length === 0
          ? undefined
          : cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
      },
      fetch: (profileId, url, init) => requestWithoutRedirects(sessionOf(profileId), url, init),
      openSocket: (profileId, url, protocols, handlers) => {
        const socket = new Electron.net.WebSocket(url, {
          session: sessionOf(profileId),
          useSessionCookies: true,
          protocols: [...protocols],
        });
        let closed = false;
        const close = (code: number, reason: string) => {
          if (closed) return;
          closed = true;
          handlers.onClose(code, reason);
        };
        socket.addEventListener("open", () => handlers.onOpen(socket.protocol));
        socket.addEventListener("message", (event) => {
          const { data } = event as MessageEvent<string | Uint8Array>;
          handlers.onMessage(typeof data === "string" ? data : new Uint8Array(data));
        });
        // A refused upgrade, such as the gateway's redirect to its login, is an error.
        socket.addEventListener("error", () => close(1006, ""));
        socket.addEventListener("close", (event) => {
          const { code, reason } = event as CloseEvent;
          close(code, reason);
        });
        return {
          send: (data) => socket.send(data),
          // Only 1000 and the application's own codes may be sent. Any other just closes.
          close: (code, reason) =>
            code === undefined || (code !== 1000 && (code < 3000 || code > 4999))
              ? socket.close()
              : socket.close(code, reason),
        };
      },
      clear: Effect.fn("desktop.gatewayProfileBrowser.clear")(function* (profileId) {
        windows.get(profileId)?.destroy();
        const session = sessionOf(profileId);
        return yield* Effect.promise(() =>
          Promise.all([session.clearStorageData(), session.clearCache()]),
        ).pipe(
          Effect.as(true),
          Effect.catchDefect((cause) =>
            Effect.as(
              Effect.logWarning("Could not clear a gateway sign-in profile.", { cause }),
              false,
            ),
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
            if (!sameAddress(url, returnUrl) || httpResponseCode !== 200) return;
            // Back at the address it started for. A gateway can also serve its login page at
            // that very address, so only the machine's own answer, which is JSON, counts.
            void contents
              .executeJavaScript("document.contentType")
              .then((contentType: unknown) => {
                if (typeof contentType !== "string" || !contentType.includes("json")) return;
                resume(Effect.succeed("returned"));
                window.destroy();
              })
              .catch(() => undefined);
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
