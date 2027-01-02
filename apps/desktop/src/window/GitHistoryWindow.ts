import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Electron from "electron";

import type * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import {
  DEFAULT_TOOL_WINDOW_SIZE,
  MIN_TOOL_WINDOW_SIZE,
  normalizeToolWindowBounds,
  updateToolWindowState,
  type DesktopPopoutWindowBounds,
  type DesktopToolWindowKind,
  type DesktopToolWindowState,
  type DesktopToolWindowStatePatch,
} from "../settings/DesktopPopoutWindowSettings.ts";

export interface GitWindowDisplayBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const TOOL_BOUNDS_PERSIST_DEBOUNCE_MS = 350;
const SAVED_BOUNDS_EDGE_TOLERANCE_PX = 1;

// A window snapped to a display edge can be reported 1px past that edge.
export function fitsWithinDisplay(
  windowBounds: GitWindowDisplayBounds,
  displayBounds: GitWindowDisplayBounds,
): boolean {
  const tolerance = SAVED_BOUNDS_EDGE_TOLERANCE_PX;
  return (
    windowBounds.x >= displayBounds.x - tolerance &&
    windowBounds.y >= displayBounds.y - tolerance &&
    windowBounds.x + windowBounds.width <= displayBounds.x + displayBounds.width + tolerance &&
    windowBounds.y + windowBounds.height <= displayBounds.y + displayBounds.height + tolerance
  );
}

export function isGitHistoryWindow(
  url: string,
  ownerUrl: string,
  frameName: string,
  historyUrl: string,
): boolean {
  return (
    url === historyUrl &&
    frameName?.startsWith("git-history-") === true &&
    frameName.length > "git-history-".length &&
    URL.parse("/git-history.html", ownerUrl)?.href === historyUrl
  );
}

export function gitHistoryWindowKind(frameName: string): DesktopToolWindowKind {
  return frameName.startsWith("git-history-diff-") ? "git-diff" : "git";
}

export function resolveInitialGitWindowBounds(
  kind: DesktopToolWindowKind,
  persisted: DesktopToolWindowState,
  displays: readonly GitWindowDisplayBounds[],
): DesktopPopoutWindowBounds | { readonly width: number; readonly height: number } {
  if (
    persisted.bounds !== null &&
    displays.some((display) => fitsWithinDisplay(persisted.bounds!, display))
  ) {
    return persisted.bounds;
  }
  return DEFAULT_TOOL_WINDOW_SIZE[kind];
}

function readPersistableToolBounds(
  kind: DesktopToolWindowKind,
  window: Electron.BrowserWindow,
  normalBoundsOnDisplay: (
    normalBounds: GitWindowDisplayBounds,
    windowBounds: GitWindowDisplayBounds,
    displays: readonly GitWindowDisplayBounds[],
  ) => GitWindowDisplayBounds,
  readDisplays: () => readonly GitWindowDisplayBounds[],
): { readonly bounds: DesktopPopoutWindowBounds; readonly isMaximized: boolean } | null {
  if (window.isDestroyed() || window.isMinimized()) return null;
  const isMaximized = window.isMaximized();
  const raw =
    window.isFullScreen() || isMaximized
      ? normalBoundsOnDisplay(window.getNormalBounds(), window.getBounds(), readDisplays())
      : window.getBounds();
  const bounds = normalizeToolWindowBounds(kind, {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.round(raw.width),
    height: Math.round(raw.height),
  });
  return bounds === null ? null : { bounds, isMaximized };
}

export interface GitHistoryWindowsController {
  readonly resetForOwner: () => void;
  readonly browserWindowOptionsFor: (input: {
    readonly frameName: string;
    readonly iconOption: { icon: string } | Record<string, never>;
    readonly backgroundColor: string;
    readonly webPreferences: Electron.WebPreferences;
  }) => Electron.BrowserWindowConstructorOptions;
  readonly trackCreatedWindow: (input: {
    readonly frameName: string;
    readonly child: Electron.BrowserWindow;
    readonly normalBoundsOnDisplay: (
      normalBounds: GitWindowDisplayBounds,
      windowBounds: GitWindowDisplayBounds,
      displays: readonly GitWindowDisplayBounds[],
    ) => GitWindowDisplayBounds;
  }) => void;
  readonly revealChildWindow: (
    frameName: string,
    reveal: (window: Electron.BrowserWindow) => Effect.Effect<void>,
  ) => Effect.Effect<boolean>;
  readonly getLiveWindows: () => readonly Electron.BrowserWindow[];
  readonly flushAllBounds: Effect.Effect<void>;
}

export const makeGitHistoryWindowsController = Effect.fn(
  "desktop.window.makeGitHistoryWindowsController",
)(function* (input: {
  readonly desktopSettings: DesktopAppSettings.DesktopAppSettings["Service"];
  readonly readDisplays: () => readonly GitWindowDisplayBounds[];
  readonly getCachedSettings: () => DesktopAppSettings.DesktopSettings;
  readonly logWarning: (
    message: string,
    annotations?: Record<string, unknown>,
  ) => Effect.Effect<void>;
}): Effect.fn.Return<GitHistoryWindowsController> {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const liveWindowsByFrame = new Map<string, Electron.BrowserWindow>();
  const pendingFlushes = new Map<string, () => Effect.Effect<void>>();
  const latestStateByKind = new Map<DesktopToolWindowKind, DesktopToolWindowState>();

  const savedStateFor = (kind: DesktopToolWindowKind): DesktopToolWindowState => {
    const cached = latestStateByKind.get(kind);
    if (cached) return cached;
    const settings = input.getCachedSettings();
    return kind === "git" ? settings.gitWindow : settings.gitDiffWindow;
  };

  const persistPatch = (kind: DesktopToolWindowKind, patch: DesktopToolWindowStatePatch) => {
    latestStateByKind.set(kind, updateToolWindowState(kind, savedStateFor(kind), patch));
    return typeof input.desktopSettings.setToolWindowState === "function"
      ? input.desktopSettings.setToolWindowState(kind, patch).pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            input.logWarning("failed to persist git tool window state", {
              kind,
              message: error.message,
            }),
          ),
        )
      : Effect.void;
  };

  return {
    resetForOwner: () => {
      liveWindowsByFrame.clear();
      pendingFlushes.clear();
      latestStateByKind.clear();
    },

    browserWindowOptionsFor: ({ frameName, iconOption, backgroundColor, webPreferences }) => {
      const kind = gitHistoryWindowKind(frameName);
      const saved = savedStateFor(kind);
      const initialBounds = resolveInitialGitWindowBounds(kind, saved, input.readDisplays());
      const minSize = MIN_TOOL_WINDOW_SIZE[kind];
      return {
        ...initialBounds,
        minWidth: minSize.width,
        minHeight: minSize.height,
        autoHideMenuBar: true,
        backgroundColor,
        ...iconOption,
        title: kind === "git-diff" ? "Diff" : "Git",
        webPreferences,
      };
    },

    trackCreatedWindow: ({ frameName, child, normalBoundsOnDisplay }) => {
      const kind = gitHistoryWindowKind(frameName);
      const saved = savedStateFor(kind);
      const displays = input.readDisplays();
      const restoredSaved =
        saved.bounds !== null &&
        displays.some((display) => fitsWithinDisplay(saved.bounds!, display));
      const previous = liveWindowsByFrame.get(frameName);
      if (previous && previous !== child && !previous.isDestroyed()) {
        previous.close();
      }
      liveWindowsByFrame.set(frameName, child);

      let debounceFiber: Fiber.Fiber<void, never> | undefined;
      let writeFiber: Fiber.Fiber<void, never> | undefined;
      let lastKnown: { bounds: DesktopPopoutWindowBounds; isMaximized: boolean } | null = null;

      const captureState = () => {
        if (child.isDestroyed()) return null;
        if (child.isMinimized()) return lastKnown;
        const next = readPersistableToolBounds(
          kind,
          child,
          normalBoundsOnDisplay,
          input.readDisplays,
        );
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
          Effect.sleep(TOOL_BOUNDS_PERSIST_DEBOUNCE_MS).pipe(
            Effect.andThen(
              Effect.sync(() => {
                debounceFiber = undefined;
                void writeBoundsNow();
              }),
            ),
          ),
        );
      };

      pendingFlushes.set(frameName, () =>
        Effect.sync(() => {
          clearDebounce();
          return writeBoundsNow();
        }).pipe(
          Effect.flatMap((fiber) => (fiber ? Fiber.join(fiber).pipe(Effect.asVoid) : Effect.void)),
        ),
      );

      if (restoredSaved && saved.isMaximized) {
        child.once("ready-to-show", () => {
          if (!child.isDestroyed()) child.maximize();
        });
      }

      child.on("resize", schedulePersist);
      child.on("move", schedulePersist);
      child.on("maximize", schedulePersist);
      child.on("unmaximize", schedulePersist);
      child.on("close", () => {
        clearDebounce();
        if (liveWindowsByFrame.get(frameName) !== child) return;
        const state = captureState();
        if (state !== null) writeFiber = runFork(persistPatch(kind, state));
      });
      child.on("closed", () => {
        clearDebounce();
        if (liveWindowsByFrame.get(frameName) === child) {
          liveWindowsByFrame.delete(frameName);
          pendingFlushes.delete(frameName);
        }
      });
    },

    revealChildWindow: Effect.fn("GitHistoryWindow.revealChildWindow")(
      function* (frameName, reveal) {
        const child = liveWindowsByFrame.get(frameName);
        if (!child || child.isDestroyed()) {
          if (child) liveWindowsByFrame.delete(frameName);
          return false;
        }
        yield* reveal(child);
        child.webContents.focus();
        return true;
      },
    ),

    getLiveWindows: () => {
      const live: Electron.BrowserWindow[] = [];
      for (const [frameName, child] of liveWindowsByFrame) {
        if (child.isDestroyed()) {
          liveWindowsByFrame.delete(frameName);
          continue;
        }
        live.push(child);
      }
      return live;
    },

    flushAllBounds: Effect.gen(function* () {
      for (const flush of pendingFlushes.values()) {
        yield* flush();
      }
    }),
  };
});
