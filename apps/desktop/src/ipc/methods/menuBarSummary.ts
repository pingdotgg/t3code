import {
  DEFAULT_USAGE_DISPLAY_SETTINGS,
  DesktopMenuBarSummarySchema,
  type DesktopMenuBarSummary,
} from "@t3tools/contracts";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_MENU_BAR_SUMMARY_CHANNEL } from "../channels.ts";
import {
  MENU_BAR_PANEL_WIDTHS,
  menuBarPanelHtml,
  menuBarProjectKey,
  menuBarTitle,
  nextUnseenFinished,
} from "./menuBarPanel.ts";

export const installMenuBarSummary = Effect.fn("desktop.ipc.installMenuBarSummary")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const platform = yield* HostProcess.Platform;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  let tray: Electron.Tray | null = null;
  let panel: Electron.BrowserWindow | null = null;
  let summary: DesktopMenuBarSummary = { items: [] };
  let loadVersion = 0;
  let previousStatus = new Map<
    string,
    NonNullable<DesktopMenuBarSummary["projects"]>[number]["status"]
  >();
  let unseenFinished = new Set<string>();
  let shownAsNew = new Set<string>();
  const shown = new WeakSet<Electron.BrowserWindow>();
  const updateTitle = () => {
    if (tray === null || tray.isDestroyed()) return;
    tray.setTitle(menuBarTitle(summary.projects ?? [], unseenFinished.size));
  };

  const closePanel = () => {
    if (panel !== null && !panel.isDestroyed()) panel.destroy();
    panel = null;
    shownAsNew = new Set();
  };
  const fitPanel = (window: Electron.BrowserWindow) => {
    void Promise.resolve(
      window.webContents.executeJavaScript("document.documentElement.scrollHeight"),
    )
      .then((height: unknown) => {
        if (window.isDestroyed() || typeof height !== "number" || !Number.isFinite(height)) return;
        const bounds = panelBounds(height);
        if (bounds) window.setBounds(bounds);
      })
      .catch(() => {})
      .finally(() => {
        if (window.isDestroyed() || window !== panel || shown.has(window)) return;
        shown.add(window);
        window.show();
        window.focus();
      });
  };
  const loadPanel = (window: Electron.BrowserWindow) => {
    const version = ++loadVersion;
    void window
      .loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(menuBarPanelHtml(summary, shownAsNew))}`,
      )
      .catch((error: unknown) => {
        if (window.isDestroyed() || version !== loadVersion) return;
        closePanel();
        void runPromise(Effect.logWarning("Could not display the menu bar usage panel", error));
      });
  };
  /** Until the page reports its real height, estimate from what it will show. */
  const estimatedHeight = () => {
    const display = summary.display ?? DEFAULT_USAGE_DISPLAY_SETTINGS;
    const limits = display.hidden.includes("limits")
      ? []
      : summary.items.filter((item) => item.usedPercent !== undefined);
    const groups = new Set(limits.map((item) => item.group ?? item.label)).size;
    const stats = summary.items.length - limits.length;
    const projects = summary.projects === undefined ? 0 : 24 + summary.projects.length * 38;
    return 48 + projects + 24 + groups * 30 + limits.length * 20 + stats * 24;
  };
  const panelBounds = (contentHeight?: number) => {
    if (tray === null || tray.isDestroyed()) return null;
    const anchor = tray.getBounds();
    const { workArea } = Electron.screen.getDisplayMatching(anchor);
    const display = summary.display ?? DEFAULT_USAGE_DISPLAY_SETTINGS;
    const width = Math.min(MENU_BAR_PANEL_WIDTHS[display.menuSize], workArea.width - 16);
    const height = Math.min(
      Math.ceil(contentHeight ?? estimatedHeight()),
      Math.round(workArea.height * 0.8),
    );
    return {
      width,
      height,
      x: Math.round(
        Math.max(
          workArea.x + 8,
          Math.min(
            anchor.x + anchor.width / 2 - width / 2,
            workArea.x + workArea.width - width - 8,
          ),
        ),
      ),
      y: Math.round(
        Math.max(
          workArea.y + 8,
          Math.min(anchor.y + anchor.height + 6, workArea.y + workArea.height - height - 8),
        ),
      ),
    };
  };
  const togglePanel = () => {
    if (panel !== null && !panel.isDestroyed()) {
      closePanel();
      return;
    }
    if (tray === null || tray.isDestroyed()) return;
    const bounds = panelBounds();
    if (!bounds) return;
    shownAsNew = unseenFinished;
    unseenFinished = new Set();
    updateTitle();
    const window = new Electron.BrowserWindow({
      ...bounds,
      type: "panel",
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      roundedCorners: true,
      backgroundColor: summary.theme === "dark" ? "#1c1c1e" : "#fafafa",
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    panel = window;
    // Show only once the panel has been sized to its content, so it never jumps.
    window.webContents.on("did-finish-load", () => fitPanel(window));
    window.on("blur", closePanel);
    window.once("closed", () => {
      if (panel === window) panel = null;
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("before-input-event", (event, input) => {
      if (input.key === "Escape") {
        event.preventDefault();
        closePanel();
      }
    });
    window.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      const action = new URL(url);
      if (action.origin !== "https://t3-menu.invalid" || action.search || action.hash) return;
      const name = action.pathname.slice(1);
      if (
        name !== "open-app" &&
        name !== "open-usage" &&
        name !== "open-scheduled-tasks" &&
        name !== "open-usage-settings"
      )
        return;
      closePanel();
      void runPromise(desktopWindow.dispatchMenuAction(name).pipe(Effect.ignore));
    });
    loadPanel(window);
  };

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SET_MENU_BAR_SUMMARY_CHANNEL,
      payload: DesktopMenuBarSummarySchema,
      result: Schema.Void,
      handler: (next) =>
        Effect.sync(() => {
          if (platform !== "darwin") return;
          summary = next;
          const projects = next.projects ?? [];
          unseenFinished = nextUnseenFinished(previousStatus, unseenFinished, projects);
          previousStatus = new Map(
            projects.map((project) => [menuBarProjectKey(project), project.status]),
          );
          if (tray === null || tray.isDestroyed()) {
            tray = new Electron.Tray(Electron.nativeImage.createEmpty());
            tray.setToolTip("T3 Code project progress, usage and reset times");
            tray.on("click", togglePanel);
            tray.on("right-click", togglePanel);
          }
          updateTitle();
          // Reloading refits the open panel once the new content has loaded.
          if (panel !== null && !panel.isDestroyed()) loadPanel(panel);
        }),
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closePanel();
      if (tray !== null && !tray.isDestroyed()) tray.destroy();
      tray = null;
    }),
  );
});
