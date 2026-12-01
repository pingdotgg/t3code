import {
  DesktopNotchActionSchema,
  type DesktopNotchAction,
  type DesktopNotchState,
} from "@t3tools/contracts";
import * as Electron from "electron";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  NOTCH_PAGE_ACTION_CHANNEL,
  NOTCH_PAGE_SIZE_CHANNEL,
  NOTCH_PAGE_STATE_CHANNEL,
} from "../ipc/channels.ts";
import { buildNotchPageDataUrl } from "./NotchPage.ts";

// Electron does not expose the camera housing. Notched MacBooks report a menu
// bar of about 37pt; every other Mac display reports 24pt.
const NOTCHED_MENU_BAR_MIN_HEIGHT = 30;
const MIN_MENU_BAR_HEIGHT = 24;
const MAX_NOTCH_WIDTH = 640;
const MAX_NOTCH_HEIGHT = 480;

type NotchDisplay = Pick<Electron.Display, "internal" | "bounds" | "workArea">;

interface NotchPlacement {
  readonly display: NotchDisplay;
  readonly barHeight: number;
  readonly hasNotch: boolean;
}

/** Prefers the built-in notched screen; without one, hangs from the primary screen's menu bar. */
export function resolveNotchPlacement(
  displays: ReadonlyArray<NotchDisplay>,
  primary: NotchDisplay,
): NotchPlacement {
  for (const display of displays) {
    const barHeight = display.workArea.y - display.bounds.y;
    if (display.internal && barHeight >= NOTCHED_MENU_BAR_MIN_HEIGHT) {
      return { display, barHeight, hasNotch: true };
    }
  }
  return {
    display: primary,
    barHeight: Math.max(primary.workArea.y - primary.bounds.y, MIN_MENU_BAR_HEIGHT),
    hasNotch: false,
  };
}

export function notchWindowBounds(
  displayBounds: Electron.Rectangle,
  size: { readonly width: number; readonly height: number },
): Electron.Rectangle {
  return {
    x: Math.round(displayBounds.x + (displayBounds.width - size.width) / 2),
    y: displayBounds.y,
    width: size.width,
    height: size.height,
  };
}

const NotchPageSize = Schema.Struct({
  width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_NOTCH_WIDTH })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_NOTCH_HEIGHT })),
});
const decodePageSize = Schema.decodeUnknownOption(NotchPageSize);
const decodeAction = Schema.decodeUnknownOption(DesktopNotchActionSchema);

export interface NotchWindow {
  readonly setState: (state: DesktopNotchState | null) => void;
  readonly destroy: () => void;
}

export function makeNotchWindow(options: {
  readonly preloadPath: string;
  readonly createWindow: (
    options: Electron.BrowserWindowConstructorOptions,
  ) => Electron.BrowserWindow;
  readonly onAction: (action: DesktopNotchAction) => void;
}): NotchWindow {
  let window: Electron.BrowserWindow | null = null;
  let loaded = false;
  let state: DesktopNotchState | null = null;
  let placement: NotchPlacement | null = null;
  let size = { width: MAX_NOTCH_WIDTH, height: MIN_MENU_BAR_HEIGHT };
  let measured = false;

  const fromNotchPage = (event: Electron.IpcMainEvent) =>
    window !== null && !window.isDestroyed() && event.sender.id === window.webContents.id;

  // The first show waits for the page's first measurement, so the panel never flashes at a guessed size.
  const place = () => {
    if (window === null || placement === null) return;
    window.setBounds(notchWindowBounds(placement.display.bounds, size));
    if (state !== null && measured && !window.isVisible()) window.showInactive();
  };

  const push = () => {
    if (window === null || window.isDestroyed() || !loaded) return;
    if (state === null) {
      window.hide();
      return;
    }
    placement = resolveNotchPlacement(
      Electron.screen.getAllDisplays(),
      Electron.screen.getPrimaryDisplay(),
    );
    window.webContents.send(NOTCH_PAGE_STATE_CHANNEL, {
      state,
      metrics: { barHeight: placement.barHeight, hasNotch: placement.hasNotch },
    });
    place();
  };

  const onPageAction = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!fromNotchPage(event)) return;
    const action = decodeAction(raw);
    if (Option.isSome(action)) options.onAction(action.value);
  };

  // The window follows the page's drawn size so empty space never blocks clicks.
  const onPageSize = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!fromNotchPage(event)) return;
    const next = decodePageSize(raw);
    if (Option.isNone(next)) return;
    size = next.value;
    measured = true;
    place();
  };

  const create = () => {
    const created = options.createWindow({
      width: size.width,
      height: size.height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // Clicking the notch must not pull T3 Code in front of the app being used.
      focusable: false,
      acceptFirstMouse: true,
      enableLargerThanScreen: true,
      skipTaskbar: true,
      type: "panel",
      webPreferences: {
        preload: options.preloadPath,
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    // Status level sits above the menu bar, which the notch overlaps.
    created.setAlwaysOnTop(true, "status");
    created.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: false,
      // Electron's temporary UIElement transformation would remove the app from the Dock.
      skipTransformProcessType: true,
    });
    created.webContents.once("did-finish-load", () => {
      loaded = true;
      push();
    });
    created.once("closed", () => {
      if (window === created) {
        window = null;
        loaded = false;
        measured = false;
      }
    });
    window = created;
    // A window whose page never loaded can never show; drop it so the next state builds a new one.
    void created.loadURL(buildNotchPageDataUrl()).catch(() => {
      if (window === created) window = null;
      if (!created.isDestroyed()) created.destroy();
    });
  };

  Electron.ipcMain.on(NOTCH_PAGE_ACTION_CHANNEL, onPageAction);
  Electron.ipcMain.on(NOTCH_PAGE_SIZE_CHANNEL, onPageSize);
  Electron.screen.on("display-metrics-changed", push);
  Electron.screen.on("display-added", push);
  Electron.screen.on("display-removed", push);

  return {
    setState: (next) => {
      state = next;
      if (state !== null && (window === null || window.isDestroyed())) create();
      else push();
    },
    destroy: () => {
      Electron.ipcMain.removeListener(NOTCH_PAGE_ACTION_CHANNEL, onPageAction);
      Electron.ipcMain.removeListener(NOTCH_PAGE_SIZE_CHANNEL, onPageSize);
      Electron.screen.removeListener("display-metrics-changed", push);
      Electron.screen.removeListener("display-added", push);
      Electron.screen.removeListener("display-removed", push);
      if (window !== null && !window.isDestroyed()) window.destroy();
      window = null;
    },
  };
}
