import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from "electron";

/** Pop-outs with this name prefix are a huddle's mini window. */
const HUDDLE_WINDOW_PREFIX = "t3-huddle:";
const HUDDLE_WINDOW_SIZE = { width: 340, height: 420 } as const;
const HUDDLE_WINDOW_MARGIN_PX = 24;

export const isHuddleWindow = (name: string) => name.startsWith(HUDDLE_WINDOW_PREFIX);

const huddleWindows = new WeakSet<BrowserWindow>();
/** The app draws the title bar of every other window. */
export const hasSystemTitleBar = (window: BrowserWindow) => huddleWindows.has(window);

/** Small, in the corner, with the system's own title bar so that it can be moved. */
export const huddleWindowOptions = (workArea: Rectangle): BrowserWindowConstructorOptions => ({
  ...HUDDLE_WINDOW_SIZE,
  x: workArea.x + workArea.width - HUDDLE_WINDOW_SIZE.width - HUDDLE_WINDOW_MARGIN_PX,
  y: workArea.y + workArea.height - HUDDLE_WINDOW_SIZE.height - HUDDLE_WINDOW_MARGIN_PX,
  minWidth: 260,
  minHeight: 200,
  titleBarStyle: "default",
  fullscreenable: false,
  maximizable: false,
});

/** It stays over other apps, on whichever desktop the person goes to. */
export function keepHuddleWindowOnTop(window: BrowserWindow): void {
  huddleWindows.add(window);
  window.setAlwaysOnTop(true, "floating");
  // Without this, macOS turns the app into one without a Dock icon to show it over full screen.
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
}
