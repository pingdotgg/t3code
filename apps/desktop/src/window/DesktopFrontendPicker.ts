import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import type { DesktopCustomFrontend } from "../app/DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { serverFingerprint } from "../electron/FrontendServer.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import type { CustomFrontend } from "../settings/DesktopAppSettings.ts";
import * as Pages from "./DesktopFrontendPages.ts";

const PICKER_HEIGHT = 355;

/** Asks before using a server on another device, or one whose identity changed since it was saved. */
export const approveFrontend = Effect.fn("desktop.menu.approveFrontend")(
  function* <E, R>(
    candidate: CustomFrontend,
    getSaved: Effect.Effect<CustomFrontend | null>,
    getOwner: Effect.Effect<Electron.BrowserWindow | undefined, E, R>,
  ) {
    if (!("server" in candidate)) return true;
    // Another picker may have saved a different checkout since this one opened.
    const saved = yield* getSaved;
    const known = saved && "server" in saved && saved.server === candidate.server;
    const changed = known && saved.publicKey !== candidate.publicKey;
    const url = new URL(candidate.server);
    const local = isLocalLoopbackHost(url.hostname);
    if (!changed && (known || local)) return true;

    const details = [candidate.server];
    if (url.protocol === "http:" && !local && !isTailnetHost(url.hostname)) {
      details.push(
        m(
          msg(
            "Plain HTTP can expose your code and hot reload traffic. Use HTTPS or Tailscale on shared networks.",
          ),
        ),
      );
    }
    details.push(
      m(
        msg(
          "Compare this fingerprint with the one printed in the server terminal. Only continue if they match and you trust the network.",
        ),
      ),
      serverFingerprint(candidate.publicKey),
    );
    const dialog = yield* ElectronDialog.ElectronDialog;
    const confirmation = yield* dialog.showMessageBox(
      {
        type: "warning",
        message: changed
          ? m(msg("The frontend server identity has changed"))
          : m(msg("Trust this frontend server?")),
        detail: details.join("\n\n"),
        buttons: [m(msg("Cancel")), m(msg("Trust and Use"))],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      },
      yield* getOwner,
    );
    return confirmation.response === 1;
  },
  Effect.orElseSucceed(() => false),
);

export const pickCustomFrontend = Effect.fn("desktop.menu.pickCustomFrontend")(function* (
  getSaved: Effect.Effect<CustomFrontend | null>,
  choose: DesktopCustomFrontend["Service"]["choose"],
) {
  const saved = yield* getSaved;
  const windows = yield* ElectronWindow.ElectronWindow;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const shell = yield* ElectronShell.ElectronShell;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  // On macOS the app can run with every window closed; the picker then stands alone.
  const owner = yield* windows.main;
  const picker = yield* windows.create(
    {
      ...(Option.isSome(owner) ? { parent: owner.value, modal: true } : {}),
      width: 560,
      height: PICKER_HEIGHT,
      useContentSize: true,
      resizable: false,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        enablePreferredSizeMode: true,
      },
    },
    { auxiliary: true },
  );

  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const runSubmit = yield* FiberHandle.makeRuntime<never>();
  const approve = (candidate: CustomFrontend) =>
    approveFrontend(candidate, getSaved, Effect.succeed(picker)).pipe(
      Effect.provideService(ElectronDialog.ElectronDialog, dialog),
    );

  yield* Effect.callback<void>((resume) => {
    const render = (value: string, error?: string) => {
      if (picker.isDestroyed()) return;
      void picker
        .loadURL(
          `data:text/html;charset=utf-8,${encodeURIComponent(Pages.pickerHtml(value, error))}`,
        )
        .catch(() => resume(Effect.undefined));
    };
    picker.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    picker.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      if (url === Pages.GUIDE || url === Pages.TERMS) {
        runFork(shell.openExternal(url));
        return;
      }
      const target = URL.parse(url);
      if (target?.origin !== Pages.PICKER_ORIGIN) return;
      if (target.pathname === "/browse") {
        runFork(
          dialog.pickFolder({ owner: Option.some(picker), defaultPath: Option.none() }).pipe(
            Effect.map((directory) => {
              if (Option.isSome(directory)) render(directory.value);
            }),
            Effect.catch(() => Effect.sync(() => resume(Effect.undefined))),
          ),
        );
      } else if (target.pathname === "/use") {
        const value = target.searchParams.get("source")?.trim() ?? "";
        const input = /^https?:\/\//i.test(value)
          ? { server: value }
          : {
              directory: /^~[\\/]/.test(value)
                ? environment.path.join(environment.homeDirectory, value.slice(2))
                : value,
            };
        runSubmit(
          choose(input, approve).pipe(
            Effect.map((error) => {
              if (error) render(value, error);
              else resume(Effect.void);
            }),
          ),
          { onlyIfMissing: true },
        );
      } else {
        resume(Effect.undefined);
      }
    });
    picker.webContents.on("before-input-event", (_, input) => {
      if (input.key === "Escape") picker.close();
    });
    picker.webContents.on("preferred-size-changed", (_, size) => {
      if (picker.isDestroyed()) return;
      const { width, height } = picker.getContentBounds();
      const nextHeight = Math.max(PICKER_HEIGHT, Math.min(size.height, 480));
      if (nextHeight !== height) picker.setContentSize(width, nextHeight);
    });
    picker.once("closed", () => resume(Effect.undefined));
    picker.once("ready-to-show", () => {
      if (!picker.isDestroyed()) picker.show();
    });
    render(saved ? ("server" in saved ? saved.server : saved.directory) : "");
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (!picker.isDestroyed()) picker.destroy();
      }),
    ),
  );
}, Effect.scoped);
