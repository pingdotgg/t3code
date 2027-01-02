import type {
  DesktopPopoutFocusTarget,
  DesktopPopoutStartupRestoreStatus,
  DesktopPopoutWindowKind,
  DesktopPopoutWindowsStartupState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Electron from "electron";

import type * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import {
  DEFAULT_POPOUT_WINDOW_SIZE,
  MIN_POPOUT_WINDOW_SIZE,
  normalizePopoutWindowBounds,
  updatePopoutWindowState,
  type DesktopPopoutWindowBounds,
  type DesktopPopoutWindowState,
  type DesktopPopoutWindowStatePatch,
} from "../settings/DesktopPopoutWindowSettings.ts";
import {
  fitsWithinDisplay as windowFitsWithinDisplay,
  isGitHistoryWindow,
  makeGitHistoryWindowsController,
} from "./GitHistoryWindow.ts";

export { windowFitsWithinDisplay };
export type DisplayBounds = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

const POPOUT_BOUNDS_PERSIST_DEBOUNCE_MS = 350;
const trackedPopoutOrToolWindows = new WeakSet<Electron.BrowserWindow>();

export function isTrackedPopoutOrToolWindow(
  window: Electron.BrowserWindow | null | undefined,
): boolean {
  return window != null && !window.isDestroyed() && trackedPopoutOrToolWindows.has(window);
}

function overlapArea(left: DisplayBounds, right: DisplayBounds): number {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return width > 0 && height > 0 ? width * height : 0;
}

export function displayMatching(
  bounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): DisplayBounds | undefined {
  let match: DisplayBounds | undefined;
  let matchArea = 0;
  for (const display of displays) {
    const area = overlapArea(bounds, display);
    if (area > matchArea) {
      match = display;
      matchArea = area;
    }
  }
  return match;
}

// Normal bounds of a maximized window can sit on, or straddle into, another display than the window.
export function normalBoundsOnWindowDisplay(
  normalBounds: DisplayBounds,
  windowBounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): DisplayBounds {
  const target = displayMatching(windowBounds, displays);
  if (target === undefined || windowFitsWithinDisplay(normalBounds, target)) {
    return normalBounds;
  }
  const source = displayMatching(normalBounds, displays) ?? target;
  const width = Math.min(normalBounds.width, target.width);
  const height = Math.min(normalBounds.height, target.height);
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  return {
    x: clamp(target.x + normalBounds.x - source.x, target.x, target.x + target.width - width),
    y: clamp(target.y + normalBounds.y - source.y, target.y, target.y + target.height - height),
    width,
    height,
  };
}

export function readDisplayBoundsOrEmpty(): readonly DisplayBounds[] {
  try {
    return Electron.screen.getAllDisplays().map((display) => display.bounds);
  } catch {
    return [];
  }
}

const POPOUT_WINDOW_SPECS: Record<
  DesktopPopoutWindowKind,
  { readonly path: string; readonly frameName: string; readonly defaultTitle: string }
> = {
  "right-panel": {
    path: "/right-panel.html",
    frameName: "popout-right-panel",
    defaultTitle: "Workspace Panel",
  },
  "terminal-drawer": {
    path: "/terminal-drawer.html",
    frameName: "popout-terminal-drawer",
    defaultTitle: "Terminal",
  },
};

function isPopoutToolWindow(
  kind: DesktopPopoutWindowKind,
  url: string,
  ownerUrl: string,
  frameName: string,
  expectedUrl: string,
): boolean {
  const spec = POPOUT_WINDOW_SPECS[kind];
  return (
    url === expectedUrl &&
    frameName === spec.frameName &&
    URL.parse(spec.path, ownerUrl)?.href === expectedUrl
  );
}

export type MatchedChildToolWindow =
  | { readonly type: "git-history" }
  | { readonly type: "popout"; readonly kind: DesktopPopoutWindowKind };

export function matchChildToolWindow(input: {
  readonly url: string;
  readonly ownerUrl: string;
  readonly frameName: string;
  readonly applicationUrl: string;
}): MatchedChildToolWindow | null {
  const historyUrl = new URL("/git-history.html", input.applicationUrl).href;
  if (isGitHistoryWindow(input.url, input.ownerUrl, input.frameName, historyUrl)) {
    return { type: "git-history" };
  }
  for (const kind of ["right-panel", "terminal-drawer"] as const) {
    const expectedUrl = new URL(POPOUT_WINDOW_SPECS[kind].path, input.applicationUrl).href;
    if (isPopoutToolWindow(kind, input.url, input.ownerUrl, input.frameName, expectedUrl)) {
      return { type: "popout", kind };
    }
  }
  return null;
}

export function resolvePopoutWindowStartupStatus(
  persisted: DesktopPopoutWindowState,
  displays: readonly DisplayBounds[],
): DesktopPopoutStartupRestoreStatus {
  if (!persisted.open) return "none";
  if (displays.length === 0) return "fallback-inline";
  if (persisted.bounds === null) return "restore";
  return displays.some((display) => windowFitsWithinDisplay(persisted.bounds!, display))
    ? "restore"
    : "fallback-inline";
}

export function resolveInitialPopoutWindowBounds(
  kind: DesktopPopoutWindowKind,
  persisted: DesktopPopoutWindowState,
  displays: readonly DisplayBounds[],
): DesktopPopoutWindowBounds | { readonly width: number; readonly height: number } {
  if (
    persisted.bounds !== null &&
    displays.some((display) => windowFitsWithinDisplay(persisted.bounds!, display))
  ) {
    return persisted.bounds;
  }
  return DEFAULT_POPOUT_WINDOW_SIZE[kind];
}

function lockChildContents(child: Electron.BrowserWindow, allowedUrl: string): void {
  child.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  child.webContents.on("will-navigate", (event, url) => {
    if (url !== allowedUrl) event.preventDefault();
  });
  child.webContents.on("will-redirect", (event) => event.preventDefault());
}

function readNormalOrCurrentBounds(
  window: Electron.BrowserWindow,
  normalBoundsOnDisplay: (
    normalBounds: DisplayBounds,
    windowBounds: DisplayBounds,
    displays: readonly DisplayBounds[],
  ) => DisplayBounds,
  readDisplays: () => readonly DisplayBounds[],
): { readonly bounds: DesktopPopoutWindowBounds; readonly isMaximized: boolean } | null {
  if (window.isDestroyed() || window.isMinimized()) return null;
  const isMaximized = window.isMaximized();
  const raw =
    window.isFullScreen() || isMaximized
      ? normalBoundsOnDisplay(window.getNormalBounds(), window.getBounds(), readDisplays())
      : window.getBounds();
  const bounds = normalizePopoutWindowBounds({
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.round(raw.width),
    height: Math.round(raw.height),
  });
  return bounds === null ? null : { bounds, isMaximized };
}

export interface PopoutWindowsController {
  readonly installForOwner: (input: {
    readonly owner: Electron.BrowserWindow;
    readonly applicationUrl: string;
    readonly iconOption: { icon: string } | Record<string, never>;
    readonly getBackgroundColor: () => string;
    readonly openExternal: (url: string) => void;
    readonly installContextMenu: (
      ownerWindow: Electron.BrowserWindow,
      contents: Electron.WebContents,
    ) => void;
    readonly installChildInputGuards?: (
      childWindow: Electron.BrowserWindow,
      childContents: Electron.WebContents,
    ) => void;
    readonly isOwnerClosingOrQuitting: () => boolean;
    readonly normalBoundsOnDisplay: (
      normalBounds: DisplayBounds,
      windowBounds: DisplayBounds,
      displays: readonly DisplayBounds[],
    ) => DisplayBounds;
  }) => void;
  readonly consumeStartupState: Effect.Effect<DesktopPopoutWindowsStartupState>;
  readonly setWindowOpen: (kind: DesktopPopoutWindowKind, open: boolean) => Effect.Effect<void>;
  readonly focusWindow: (
    target: DesktopPopoutFocusTarget,
    reveal: (window: Electron.BrowserWindow) => Effect.Effect<void>,
    getMain: Effect.Effect<Electron.BrowserWindow | null>,
  ) => Effect.Effect<boolean>;
  readonly revealChildWindow: (
    frameName: string,
    reveal: (window: Electron.BrowserWindow) => Effect.Effect<void>,
  ) => Effect.Effect<boolean>;
  readonly getLiveWindow: (kind: DesktopPopoutWindowKind) => Electron.BrowserWindow | null;
  readonly getLiveChildWindows: () => readonly Electron.BrowserWindow[];
  readonly isTrackedChildWindow: (window: Electron.BrowserWindow | null | undefined) => boolean;
  readonly hideAllForTray: () => void;
  readonly restoreTrayHidden: () => void;
  readonly flushAllBounds: Effect.Effect<void>;
}

export const makePopoutWindowsController = Effect.fn("desktop.window.makePopoutWindowsController")(
  function* (input: {
    readonly desktopSettings: DesktopAppSettings.DesktopAppSettings["Service"];
    readonly readDisplays: () => readonly DisplayBounds[];
    readonly getCachedSettings: () => DesktopAppSettings.DesktopSettings;
    readonly logWarning: (
      message: string,
      annotations?: Record<string, unknown>,
    ) => Effect.Effect<void>;
  }): Effect.fn.Return<PopoutWindowsController> {
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const gitHistoryController = yield* makeGitHistoryWindowsController(input);
    const liveWindows = new Map<DesktopPopoutWindowKind, Electron.BrowserWindow>();
    const pendingFlushes = new Map<DesktopPopoutWindowKind, () => Effect.Effect<void>>();
    const latestStateByKind = new Map<DesktopPopoutWindowKind, DesktopPopoutWindowState>();
    const closingExplicitly = new WeakSet<Electron.BrowserWindow>();
    const trayHiddenWindows = new WeakSet<Electron.BrowserWindow>();
    let startupConsumed = false;

    const savedStateFor = (kind: DesktopPopoutWindowKind): DesktopPopoutWindowState => {
      const cached = latestStateByKind.get(kind);
      if (cached) return cached;
      const settings = input.getCachedSettings();
      return kind === "right-panel" ? settings.rightPanelWindow : settings.terminalDrawerWindow;
    };

    const persistPatch = (kind: DesktopPopoutWindowKind, patch: DesktopPopoutWindowStatePatch) => {
      latestStateByKind.set(kind, updatePopoutWindowState(savedStateFor(kind), patch));
      return input.desktopSettings.setPopoutWindowState(kind, patch).pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          input.logWarning("failed to persist popout window state", {
            kind,
            message: error.message,
          }),
        ),
      );
    };

    const listLiveChildWindows = (): Electron.BrowserWindow[] => {
      const live: Electron.BrowserWindow[] = [];
      for (const [kind, child] of liveWindows) {
        if (child.isDestroyed()) {
          liveWindows.delete(kind);
          continue;
        }
        live.push(child);
      }
      for (const child of gitHistoryController.getLiveWindows()) {
        live.push(child);
      }
      return live;
    };

    const trackPopoutChild = (
      kind: DesktopPopoutWindowKind,
      child: Electron.BrowserWindow,
      savedState: DesktopPopoutWindowState,
      restoredSavedBounds: boolean,
      isOwnerClosingOrQuitting: () => boolean,
      normalBoundsOnDisplay: (
        normalBounds: DisplayBounds,
        windowBounds: DisplayBounds,
        displays: readonly DisplayBounds[],
      ) => DisplayBounds,
    ) => {
      const previous = liveWindows.get(kind);
      if (previous && previous !== child && !previous.isDestroyed()) {
        closingExplicitly.add(previous);
        previous.close();
      }
      liveWindows.set(kind, child);
      let debounceFiber: Fiber.Fiber<void, never> | undefined;
      let writeFiber: Fiber.Fiber<void, never> | undefined;
      let lastKnown: { bounds: DesktopPopoutWindowBounds; isMaximized: boolean } | null = null;

      const captureState = () => {
        if (child.isDestroyed()) return null;
        if (child.isMinimized()) return lastKnown;
        const next = readNormalOrCurrentBounds(child, normalBoundsOnDisplay, input.readDisplays);
        if (next !== null) lastKnown = next;
        return lastKnown;
      };
      const writeBoundsNow = () => {
        const state = captureState();
        if (state === null) return writeFiber;
        writeFiber = runFork(persistPatch(kind, state));
        return writeFiber;
      };
      const clearDebounce = () => {
        if (!debounceFiber) return;
        const fiber = debounceFiber;
        debounceFiber = undefined;
        runFork(Fiber.interrupt(fiber));
      };
      const schedulePersist = () => {
        captureState();
        clearDebounce();
        debounceFiber = runFork(
          Effect.sleep(POPOUT_BOUNDS_PERSIST_DEBOUNCE_MS).pipe(
            Effect.andThen(
              Effect.sync(() => {
                debounceFiber = undefined;
                void writeBoundsNow();
              }),
            ),
          ),
        );
      };
      const flushEffect = () =>
        Effect.sync(() => {
          clearDebounce();
          return writeBoundsNow();
        }).pipe(
          Effect.flatMap((fiber) => (fiber ? Fiber.join(fiber).pipe(Effect.asVoid) : Effect.void)),
        );

      pendingFlushes.set(kind, flushEffect);
      if (restoredSavedBounds && savedState.isMaximized) {
        void runFork(persistPatch(kind, { open: true }));
        child.once("ready-to-show", () => {
          if (!child.isDestroyed()) child.maximize();
        });
      } else {
        const initial = captureState();
        void runFork(persistPatch(kind, { open: true, ...initial }));
      }

      child.on("resize", schedulePersist);
      child.on("move", schedulePersist);
      child.on("maximize", schedulePersist);
      child.on("unmaximize", schedulePersist);
      child.on("close", () => {
        clearDebounce();
        if (liveWindows.get(kind) !== child) return;
        const state = captureState();
        const keepOpenOnRestart = isOwnerClosingOrQuitting() && !closingExplicitly.has(child);
        writeFiber = runFork(
          persistPatch(kind, { ...state, ...(keepOpenOnRestart ? {} : { open: false }) }),
        );
      });
      child.on("closed", () => {
        clearDebounce();
        if (liveWindows.get(kind) === child) {
          liveWindows.delete(kind);
          pendingFlushes.delete(kind);
        }
      });
    };

    return {
      installForOwner: ({
        owner,
        applicationUrl,
        iconOption,
        getBackgroundColor,
        openExternal,
        installContextMenu,
        installChildInputGuards,
        isOwnerClosingOrQuitting,
        normalBoundsOnDisplay,
      }) => {
        startupConsumed = false;
        latestStateByKind.clear();
        gitHistoryController.resetForOwner();
        owner.webContents.setWindowOpenHandler(({ url, frameName }) => {
          const matched = matchChildToolWindow({
            url,
            ownerUrl: owner.webContents.getURL(),
            frameName,
            applicationUrl,
          });
          if (!matched) {
            openExternal(url);
            return { action: "deny" };
          }
          const sharedWebPreferences: Electron.WebPreferences = {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false,
          };
          if (matched.type === "git-history") {
            return {
              action: "allow",
              outlivesOpener: false,
              overrideBrowserWindowOptions: gitHistoryController.browserWindowOptionsFor({
                frameName,
                iconOption,
                backgroundColor: getBackgroundColor(),
                webPreferences: sharedWebPreferences,
              }),
            };
          }
          const saved = savedStateFor(matched.kind);
          const displays = input.readDisplays();
          const initialBounds = resolveInitialPopoutWindowBounds(matched.kind, saved, displays);
          return {
            action: "allow",
            outlivesOpener: false,
            overrideBrowserWindowOptions: {
              ...initialBounds,
              minWidth: MIN_POPOUT_WINDOW_SIZE.width,
              minHeight: MIN_POPOUT_WINDOW_SIZE.height,
              autoHideMenuBar: true,
              backgroundColor: getBackgroundColor(),
              ...iconOption,
              title: POPOUT_WINDOW_SPECS[matched.kind].defaultTitle,
              webPreferences: sharedWebPreferences,
            },
          };
        });

        owner.webContents.on("did-create-window", (child, details) => {
          const matched = matchChildToolWindow({
            url: details.url,
            ownerUrl: owner.webContents.getURL(),
            frameName: details.frameName,
            applicationUrl,
          });
          if (!matched) return;
          trackedPopoutOrToolWindows.add(child);
          child.once("closed", () => {
            trackedPopoutOrToolWindows.delete(child);
            trayHiddenWindows.delete(child);
          });
          lockChildContents(child, details.url);
          installContextMenu(child, child.webContents);
          installChildInputGuards?.(child, child.webContents);
          if (matched.type === "git-history") {
            gitHistoryController.trackCreatedWindow({
              frameName: details.frameName,
              child,
              normalBoundsOnDisplay,
            });
            return;
          }
          if (matched.type === "popout") {
            const saved = savedStateFor(matched.kind);
            const displays = input.readDisplays();
            const restoredSaved =
              saved.bounds !== null &&
              displays.some((display) => windowFitsWithinDisplay(saved.bounds!, display));
            trackPopoutChild(
              matched.kind,
              child,
              saved,
              restoredSaved,
              isOwnerClosingOrQuitting,
              normalBoundsOnDisplay,
            );
          }
        });
      },

      consumeStartupState: Effect.gen(function* () {
        if (startupConsumed) return { rightPanel: "none", terminalDrawer: "none" } as const;
        startupConsumed = true;
        const settings = yield* input.desktopSettings.get;
        const displays = input.readDisplays();
        const rightPanel = resolvePopoutWindowStartupStatus(settings.rightPanelWindow, displays);
        const terminalDrawer = resolvePopoutWindowStartupStatus(
          settings.terminalDrawerWindow,
          displays,
        );
        if (rightPanel === "fallback-inline") yield* persistPatch("right-panel", { open: false });
        if (terminalDrawer === "fallback-inline") {
          yield* persistPatch("terminal-drawer", { open: false });
        }
        return { rightPanel, terminalDrawer };
      }),

      setWindowOpen: Effect.fn("PopoutWindows.setWindowOpen")(function* (kind, open) {
        yield* persistPatch(kind, { open });
        if (!open) {
          const live = liveWindows.get(kind);
          if (live && !live.isDestroyed()) {
            closingExplicitly.add(live);
            live.close();
          }
        }
      }),

      focusWindow: Effect.fn("PopoutWindows.focusWindow")(function* (target, reveal, getMain) {
        const candidate = target === "main" ? yield* getMain : (liveWindows.get(target) ?? null);
        if (!candidate || candidate.isDestroyed()) return false;
        yield* reveal(candidate);
        candidate.webContents.focus();
        return true;
      }),

      revealChildWindow: gitHistoryController.revealChildWindow,

      getLiveWindow: (kind) => {
        const live = liveWindows.get(kind) ?? null;
        return live && !live.isDestroyed() ? live : null;
      },

      getLiveChildWindows: listLiveChildWindows,

      isTrackedChildWindow: (candidate) =>
        candidate != null && !candidate.isDestroyed() && listLiveChildWindows().includes(candidate),

      hideAllForTray: () => {
        for (const child of listLiveChildWindows()) {
          if (child.isVisible()) {
            trayHiddenWindows.add(child);
            child.hide();
          }
        }
      },

      restoreTrayHidden: () => {
        for (const child of listLiveChildWindows()) {
          if (!trayHiddenWindows.has(child)) continue;
          trayHiddenWindows.delete(child);
          if (typeof child.showInactive === "function") child.showInactive();
          else child.show();
        }
      },

      flushAllBounds: Effect.gen(function* () {
        for (const flush of pendingFlushes.values()) {
          yield* flush();
        }
        yield* gitHistoryController.flushAllBounds;
      }),
    };
  },
);
