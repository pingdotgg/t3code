import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Electron from "electron";
import { getLocale, msg, part, plural } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { postMacNotification } from "../electron/MacNotification.ts";
import { m } from "../i18n/messages.ts";
import styles from "./frontend.css?raw";
import { linuxTrayHostAvailable } from "./LinuxTrayHost.ts";
import { watchMacKeyHold } from "./MacKeyHold.ts";
import quitDialogTemplate from "./quitDialog.html?raw";
import { makeQuitShortcutHandler } from "./QuitHold.ts";

// The height fits the usual text, so the dialog does not grow after it shows.
const DIALOG_SIZE = { width: 340, height: 251 } as const;
// Buttons submit to this host; will-navigate cancels the load and reads the answer.
const ACTION_ORIGIN = "https://quit.invalid";
const LEAVE_FULL_SCREEN_TIMEOUT = "3 seconds";

export type QuitAnswer = "background" | "stop" | "cancel";

export class DesktopQuitUi extends Context.Service<
  DesktopQuitUi,
  {
    /**
     * Asks what to do about working agents. Zero means their number is not known. Closing the
     * dialog or going back to the app is a cancel. The quit shortcut requests another quit.
     * `onOpen` runs right before the dialog shows; when it returns false, the app already exits
     * another way and the answer is "stop".
     */
    readonly ask: (
      agents: number,
      onOpen: () => boolean,
    ) => Effect.Effect<QuitAnswer, ElectronWindow.ElectronWindowCreateError>;
    /**
     * Cancels a dialog that stands alone. It would stay hidden behind the window the person opens,
     * and the next quit would stop the agents.
     */
    readonly cancelLoneDialog: Effect.Effect<void>;
    /**
     * Hides every window a person can see and the Dock icon, and returns the windows. Leaving full
     * screen takes seconds, so it hides nothing when `isWanted` turned false meanwhile.
     */
    readonly hideWindows: (
      isWanted: () => boolean,
    ) => Effect.Effect<ReadonlyArray<Electron.BrowserWindow>>;
    /** Brings back the Dock icon and these windows. */
    readonly showWindows: (windows: ReadonlyArray<Electron.BrowserWindow>) => Effect.Effect<void>;
    readonly notifyFinished: (needsInput: number) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopQuitUi") {}

function dialogHtml(agents: number, platform: NodeJS.Platform, canHide: boolean) {
  const button = (answer: QuitAnswer, label: string, attributes = "", hint = "") =>
    `<button formaction="${ACTION_ORIGIN}/${answer}" ${attributes}>${escapeHtml(label)}${hint}</button>`;
  const shortcut = `<kbd>${platform === "darwin" ? "⌘Q" : "Ctrl+Q"}</kbd>`;
  return renderHtml(quitDialogTemplate, {
    locale: escapeHtml(getLocale()),
    origin: ACTION_ORIGIN,
    styles,
    title: escapeHtml(
      agents === 0
        ? m(msg("Agents may still be working"))
        : m(
            msg`${plural(
              { count: agents },
              {
                one: part`${{ count: agents }} agent is still working`,
                other: part`${{ count: agents }} agents are still working`,
              },
            )}`,
          ),
    ),
    description: escapeHtml(
      !canHide
        ? m(msg("T3 Code can't finish in the background because this desktop has no system tray."))
        : platform === "darwin"
          ? m(msg("T3 Code can move to the menu bar and quit when the work is done."))
          : m(msg("T3 Code can move to the system tray and quit when the work is done.")),
    ),
    buttons: [
      ...(canHide
        ? [button("background", m(msg("Finish in background")), `class="primary" autofocus`)]
        : []),
      button("stop", m(msg("Stop and quit")), "", shortcut),
      button("cancel", m(msg("Cancel")), canHide ? "" : "autofocus"),
    ].join(""),
  });
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const { platform } = environment;
  let cancelLoneDialog = () => {};

  return DesktopQuitUi.of({
    cancelLoneDialog: Effect.sync(() => cancelLoneDialog()),
    ask: Effect.fn("desktop.quitUi.ask")(function* (agents, onOpen) {
      const canHide = platform !== "linux" || (yield* linuxTrayHostAvailable);
      const owner = Option.filter(
        yield* electronWindow.main,
        (window) => window.isVisible() && !window.isMinimized(),
      );
      const dialog = yield* electronWindow.create(
        {
          ...(Option.isSome(owner) ? { parent: owner.value, modal: true } : {}),
          ...DIALOG_SIZE,
          useContentSize: true,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          show: false,
          title: environment.displayName,
          backgroundColor: Electron.nativeTheme.shouldUseDarkColors ? "#101010" : "#fdfdfd",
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
      // Alt would open the app's menu bar in the dialog. macOS has no menu per window.
      dialog.removeMenu();
      return yield* Effect.callback<QuitAnswer>((resume) => {
        const answer = (value: QuitAnswer) => resume(Effect.succeed(value));
        // The press that opened the dialog may still be held, and some Macs repeat it as new presses.
        const openingPressHeld = platform === "darwin" ? watchMacKeyHold() : () => false;
        const quitShortcut = makeQuitShortcutHandler({
          platform,
          getMode: () => Promise.resolve("direct"),
          notify: () => {},
          concealWindow: () => {},
          quit: () => {
            runFork(electronApp.quit);
          },
        });
        dialog.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        dialog.webContents.on("before-input-event", (event, input) => {
          if (input.type === "keyDown" && input.key === "Escape") return answer("cancel");
          if (openingPressHeld()) event.preventDefault();
          else quitShortcut(event, input);
        });
        dialog.webContents.on("will-navigate", (event, url) => {
          event.preventDefault();
          const chosen = (["background", "stop", "cancel"] as const).find(
            (value) => URL.parse(url)?.pathname === `/${value}`,
          );
          if (chosen) answer(chosen);
        });
        dialog.webContents.on("preferred-size-changed", (_event, size) => {
          if (!dialog.isDestroyed()) dialog.setContentSize(DIALOG_SIZE.width, size.height);
        });
        // A click on another window does not go through `cancelLoneDialog`.
        const onFocus = (_event: Electron.Event, window: Electron.BrowserWindow) => {
          if (window !== dialog) answer("cancel");
        };
        dialog.once("closed", () => {
          Electron.app.off("browser-window-focus", onFocus);
          cancelLoneDialog = () => {};
          answer("cancel");
        });
        // Not `ready-to-show`: Linux may never report it for a hidden window, and every other quit
        // request is ignored until the dialog opens.
        dialog.webContents.once("did-finish-load", () => {
          if (dialog.isDestroyed()) return;
          if (!onOpen()) return answer("stop");
          // A held quit may have concealed the windows before an agent started.
          for (const window of Electron.BrowserWindow.getAllWindows()) window.setOpacity(1);
          if (Option.isNone(owner)) {
            cancelLoneDialog = () => answer("cancel");
            Electron.app.on("browser-window-focus", onFocus);
          }
          runFork(electronWindow.reveal(dialog));
        });
        dialog.webContents.once("render-process-gone", () => answer("cancel"));
        void dialog
          .loadURL(
            `data:text/html;charset=utf-8,${encodeURIComponent(dialogHtml(agents, platform, canHide))}`,
          )
          .catch(() => answer("cancel"));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (!dialog.isDestroyed()) dialog.destroy();
          }),
        ),
      );
    }),
    hideWindows: Effect.fn("desktop.quitUi.hideWindows")(function* (isWanted) {
      // The first use asks for permission to notify. Ask while someone is here to answer.
      if (platform === "darwin") void Electron.Notification.getHistory().catch(() => {});
      const windows = Electron.BrowserWindow.getAllWindows().filter(
        (window) => window.isVisible() || window.isMinimized(),
      );
      yield* Effect.forEach(
        windows.filter((window) => platform === "darwin" && window.isFullScreen()),
        (window) =>
          // macOS ignores hide() on a full screen window and leaves its empty space behind.
          Effect.callback<void>((resume) => {
            window.once("leave-full-screen", () => resume(Effect.void));
            window.setFullScreen(false);
          }).pipe(Effect.timeoutOption(LEAVE_FULL_SCREEN_TIMEOUT)),
        { concurrency: "unbounded", discard: true },
      );
      if (!isWanted()) return [];
      for (const window of windows) if (!window.isDestroyed()) window.hide();
      Electron.app.dock?.hide();
      return windows;
    }),
    showWindows: Effect.fn("desktop.quitUi.showWindows")(function (windows) {
      return Effect.sync(() => {
        void Electron.app.dock?.show();
        for (const window of windows) if (!window.isDestroyed()) window.showInactive();
      });
    }),
    notifyFinished: Effect.fn("desktop.quitUi.notifyFinished")(function* (needsInput) {
      const title =
        needsInput === 0
          ? m(msg("Your agents are done"))
          : m(
              msg`${plural(
                { count: needsInput },
                {
                  one: part`${{ count: needsInput }} agent needs your answer`,
                  other: part`${{ count: needsInput }} agents need your answer`,
                },
              )}`,
            );
      const body = m(msg("T3 Code has quit."));
      // The app quits next, whether or not this shows.
      yield* Effect.promise(async () => {
        if (platform === "darwin") await postMacNotification(title, body);
        else if (Electron.Notification.isSupported()) {
          new Electron.Notification({ title, body }).show();
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not post the finished notification", cause),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(DesktopQuitUi, make);
