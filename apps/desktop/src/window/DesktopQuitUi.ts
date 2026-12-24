import { Message, MessageType, sessionBus } from "dbus-next";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { getLocale, msg, part, plural } from "gt-i18n";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { postMacNotification } from "../electron/MacNotification.ts";
import { m } from "../i18n/messages.ts";
import { closeBus, openBus } from "../telemetry/DesktopLowPowerMode.ts";
import styles from "./frontend.css?raw";
import { watchMacKeyHold } from "./MacKeyHold.ts";
import quitDialogTemplate from "./quitDialog.html?raw";
import { makeQuitShortcutHandler } from "./QuitHold.ts";

const DIALOG_SIZE = { width: 340, height: 240 } as const;
// Buttons submit to this host; will-navigate cancels the load and reads the answer.
const ACTION_ORIGIN = "https://quit.invalid";
const TRAY_PROBE_TIMEOUT = "1 second";
const LEAVE_FULL_SCREEN_TIMEOUT = "3 seconds";

export type QuitAnswer = "background" | "stop" | "cancel";

export class DesktopTrayError extends Schema.TaggedError<DesktopTrayError>()("DesktopTrayError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not show the tray icon.";
  }
}

export interface BackgroundTray {
  readonly setAgents: (agents: number) => void;
  readonly remove: () => void;
  /** Hides every window and the Dock icon, unless the icon is removed first. */
  readonly hideWindows: Effect.Effect<void>;
  /** Puts back the windows and the Dock icon. */
  readonly restoreWindows: () => void;
}

export class DesktopQuitUi extends Context.Service<
  DesktopQuitUi,
  {
    /**
     * Asks what to do about working agents. Closing the dialog is a cancel. The quit shortcut
     * requests another quit. `onOpen` runs right before the dialog shows; when it returns false,
     * the app already exits another way and the answer is "stop".
     */
    readonly ask: (
      agents: number,
      onOpen: () => boolean,
    ) => Effect.Effect<QuitAnswer, ElectronWindow.ElectronWindowCreateError>;
    readonly showTray: (input: {
      readonly agents: number;
      readonly open: () => void;
      readonly stop: () => void;
    }) => Effect.Effect<BackgroundTray, DesktopTrayError>;
    readonly notifyFinished: (needsInput: number) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopQuitUi") {}

/** Without a host a tray icon is invisible, and the app would run with no way to see or stop it. */
const linuxTrayHostAvailable = Effect.acquireUseRelease(
  Effect.try({ try: () => openBus(sessionBus), catch: () => null }),
  ({ bus, lost }) =>
    Effect.tryPromise({
      try: async () => {
        const call = bus.call(
          new Message({
            destination: "org.kde.StatusNotifierWatcher",
            path: "/StatusNotifierWatcher",
            interface: "org.freedesktop.DBus.Properties",
            member: "Get",
            signature: "ss",
            body: ["org.kde.StatusNotifierWatcher", "IsStatusNotifierHostRegistered"],
          }),
        );
        const reply = await Promise.race([call, lost]);
        return reply?.type === MessageType.METHOD_RETURN && reply.body[0]?.value === true;
      },
      catch: () => null,
    }),
  (connection) => Effect.sync(() => closeBus(connection)),
).pipe(
  Effect.timeout(TRAY_PROBE_TIMEOUT),
  Effect.orElseSucceed(() => false),
);

const working = (count: number) =>
  m(
    msg`${plural(
      { count },
      { one: part`${{ count }} agent working`, other: part`${{ count }} agents working` },
    )}`,
  );

function dialogHtml(agents: number, platform: NodeJS.Platform, canHide: boolean) {
  const button = (answer: QuitAnswer, label: string, attributes = "", hint = "") =>
    `<button formaction="${ACTION_ORIGIN}/${answer}" ${attributes}>${escapeHtml(label)}${hint}</button>`;
  const shortcut = `<kbd>${platform === "darwin" ? "⌘Q" : "Ctrl+Q"}</kbd>`;
  return renderHtml(quitDialogTemplate, {
    locale: escapeHtml(getLocale()),
    origin: ACTION_ORIGIN,
    styles,
    title: escapeHtml(
      m(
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
          ? m(msg("T3 Code can move to the menu bar and quit when they are done."))
          : m(msg("T3 Code can move to the system tray and quit when they are done.")),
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
  const assets = yield* DesktopAssets.DesktopAssets;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const { platform } = environment;

  const trayImage = Effect.gen(function* () {
    if (platform === "win32") return Option.getOrNull((yield* assets.iconPaths).ico);
    const path =
      platform === "darwin"
        ? yield* assets.resolveResourcePath("trayTemplate.png")
        : (yield* assets.iconPaths).png;
    if (Option.isNone(path)) return null;
    const image = Electron.nativeImage.createFromPath(path.value);
    if (image.isEmpty()) return null;
    if (platform === "darwin") {
      image.setTemplateImage(true);
      return image;
    }
    return image.resize({ width: 32, height: 32 });
  }).pipe(
    Effect.mapError((cause) => new DesktopTrayError({ cause })),
    Effect.filterOrFail(
      (image) => image !== null,
      () => new DesktopTrayError({ cause: "The icon is missing." }),
    ),
  );

  /** Hides the windows a person can see and returns them. */
  const hideVisibleWindows = Effect.fn("desktop.quitUi.hideVisibleWindows")(function* (
    isWanted: () => boolean,
  ) {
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
    // Leaving full screen takes seconds, in which a person can open the app again or quit it.
    if (!isWanted()) return [];
    for (const window of windows) if (!window.isDestroyed()) window.hide();
    Electron.app.dock?.hide();
    return windows;
  });

  return DesktopQuitUi.of({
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
        dialog.once("closed", () => answer("cancel"));
        let opened = false;
        const open = () => {
          if (opened || dialog.isDestroyed()) return;
          opened = true;
          if (!onOpen()) return answer("stop");
          // A held quit may have concealed the windows before an agent started.
          for (const window of Electron.BrowserWindow.getAllWindows()) window.setOpacity(1);
          runFork(electronWindow.reveal(dialog));
        };
        dialog.once("ready-to-show", open);
        // Every other quit request is ignored until the dialog opens, and Linux may never report a
        // hidden window as ready.
        if (platform === "linux") dialog.webContents.once("did-finish-load", open);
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
    showTray: Effect.fn("desktop.quitUi.showTray")(function* ({ agents, open, stop }) {
      const image = yield* trayImage;
      const tray = yield* Effect.try({
        try: () => new Electron.Tray(image),
        catch: (cause) => new DesktopTrayError({ cause }),
      });
      let shown: number | undefined;
      const setAgents = (count: number) => {
        // A new menu closes the one a person has open.
        if (count === shown) return;
        shown = count;
        const label = working(count);
        tray.setToolTip(label);
        tray.setContextMenu(
          Electron.Menu.buildFromTemplate([
            { label, enabled: false },
            { type: "separator" },
            {
              label: m(msg({ context: "tray menu item, shows the app's window" })`Open`),
              click: open,
            },
            { label: m(msg("Stop and quit")), click: stop },
          ]),
        );
      };
      setAgents(agents);
      if (platform === "darwin") {
        // The first use asks for permission to notify. Ask while someone is here to answer.
        void Electron.Notification.getHistory().catch(() => {});
      } else {
        // On macOS a click opens the menu instead.
        tray.on("click", open);
      }
      let windows: ReadonlyArray<Electron.BrowserWindow> = [];
      return {
        setAgents,
        remove: () => tray.destroy(),
        hideWindows: hideVisibleWindows(() => !tray.isDestroyed()).pipe(
          Effect.map((hidden) => {
            windows = hidden;
          }),
        ),
        restoreWindows: () => {
          void Electron.app.dock?.show();
          for (const window of windows) if (!window.isDestroyed()) window.showInactive();
        },
      };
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
      if (platform === "darwin") {
        return yield* Effect.promise(() => postMacNotification(title, body)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("could not post the finished notification", cause),
          ),
        );
      }
      if (Electron.Notification.isSupported()) new Electron.Notification({ title, body }).show();
    }),
  });
});

export const layer = Layer.effect(DesktopQuitUi, make);
