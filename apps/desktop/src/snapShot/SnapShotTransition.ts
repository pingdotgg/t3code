import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";

import * as Electron from "electron";
import { renderHtml } from "../DesktopHtml.ts";
import transitionTemplate from "./transition.html?raw";

const MIN_DURATION_MS = 280;
const MAX_DURATION_MS = 680;
const DURATION_DISTANCE_SCALE = 2_000;
const TIMEOUT_MS = 6_000;

type SnapShotAnimationDetails = {
  readonly appName: string;
  readonly windowTitle: string;
  readonly appIconDataUrl?: string | undefined;
};

export type SnapShotAnimationDestination = {
  readonly frame: Electron.Rectangle;
  readonly relativeFrame?: Electron.Rectangle | undefined;
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly borderWidth: number;
  readonly cornerRadius: number;
  readonly scaleFactor: number;
  readonly details?: SnapShotAnimationDetails | undefined;
};

/** Runs `onGone` once `window` is closed, hidden or minimized. Returns how to stop watching. */
export function watchWindowGone(window: Electron.BrowserWindow, onGone: () => void): () => void {
  const check = () => {
    if (window.isDestroyed() || window.isMinimized() || !window.isVisible()) onGone();
  };
  // macOS reports "hide" only after its animation, but the blur comes at once.
  window.on("blur", check);
  window.on("hide", check);
  window.on("minimize", check);
  window.on("closed", onGone);
  return () => {
    window.off("blur", check);
    window.off("hide", check);
    window.off("minimize", check);
    window.off("closed", onGone);
  };
}

function snapShotAnimationDurationMs(
  source: Electron.Rectangle,
  target: Electron.Rectangle,
): number {
  const distance = Math.hypot(
    source.x + source.width / 2 - target.x - target.width / 2,
    source.y + source.height / 2 - target.y - target.height / 2,
  );
  return (
    MAX_DURATION_MS -
    (MAX_DURATION_MS - MIN_DURATION_MS) * Math.exp(-distance / DURATION_DISTANCE_SCALE)
  );
}

type ActiveTransition = {
  readonly id: string;
  readonly source: Electron.Rectangle;
  readonly snapshotDataUrl: string;
  readonly overlays: Array<{
    readonly window: Electron.BrowserWindow;
    readonly requestedBounds: Electron.Rectangle;
    bounds: Electron.Rectangle;
  }>;
  details?: SnapShotAnimationDetails | undefined;
  timer?: Fiber.Fiber<void> | undefined;
  flight?: Promise<void> | undefined;
  landed?: boolean | undefined;
  stopWatchingTarget?: (() => void) | undefined;
};

type SnapShotTransitionOptions = {
  readonly showWindow?: ((window: Electron.BaseWindow) => void) | undefined;
  readonly boundOverlayToCaptureDisplays?: boolean | undefined;
  readonly waitForCompositorFrame?: boolean | undefined;
  readonly alwaysOnTopLevel?:
    | NonNullable<Parameters<Electron.BrowserWindow["setAlwaysOnTop"]>[1]>
    | undefined;
};

function snapShotAnimationOverlayBounds(
  displays: ReadonlyArray<Pick<Electron.Display, "bounds">>,
): Electron.Rectangle {
  const firstDisplay = displays[0];
  const first = firstDisplay?.bounds ?? { x: 0, y: 0, width: 1, height: 1 };
  let left = first.x;
  let top = first.y;
  let right = first.x + first.width;
  let bottom = first.y + first.height;
  for (const display of displays.slice(1)) {
    const bounds = display.bounds;
    left = Math.min(left, bounds.x);
    top = Math.min(top, bounds.y);
    right = Math.max(right, bounds.x + bounds.width);
    bottom = Math.max(bottom, bounds.y + bounds.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function snapShotAnimationDisplayBounds(
  displays: ReadonlyArray<Pick<Electron.Display, "bounds">>,
  source: Electron.Rectangle,
  destination: Electron.Rectangle,
): Array<Electron.Rectangle> {
  const flight = snapShotAnimationOverlayBounds([{ bounds: source }, { bounds: destination }]);
  return displays
    .map((display) => display.bounds)
    .filter(
      (bounds) =>
        bounds.x < flight.x + flight.width &&
        bounds.x + bounds.width > flight.x &&
        bounds.y < flight.y + flight.height &&
        bounds.y + bounds.height > flight.y,
    );
}

function createWindow(
  bounds: Electron.Rectangle,
  alwaysOnTopLevel: SnapShotTransitionOptions["alwaysOnTopLevel"],
): Electron.BrowserWindow {
  const window = new Electron.BrowserWindow({
    ...bounds,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    focusable: false,
    frame: false,
    hasShadow: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    title: "T3 Code Snapshot Animation",
    transparent: true,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (alwaysOnTopLevel) window.setAlwaysOnTop(true, alwaysOnTopLevel);
  window.setIgnoreMouseEvents(true);
  return window;
}

function transitionHtml(
  sourceBounds: Electron.Rectangle,
  overlayBounds: Electron.Rectangle,
  flash: boolean,
): string {
  const source = {
    x: sourceBounds.x - overlayBounds.x,
    y: sourceBounds.y - overlayBounds.y,
    width: sourceBounds.width,
    height: sourceBounds.height,
  };
  return renderHtml(transitionTemplate, {
    source: JSON.stringify(source),
    flash: flash ? "" : "hidden",
  });
}

export class SnapShotTransition {
  private active: ActiveTransition | undefined;
  private readonly boundOverlayToCaptureDisplays: boolean;
  private readonly waitForCompositorFrame: boolean;
  private readonly alwaysOnTopLevel: SnapShotTransitionOptions["alwaysOnTopLevel"];
  private readonly showWindow: (window: Electron.BaseWindow) => void;

  get isAnimating(): boolean {
    return this.active?.flight !== undefined && !this.active.landed;
  }

  constructor(options: SnapShotTransitionOptions = {}) {
    this.boundOverlayToCaptureDisplays = options.boundOverlayToCaptureDisplays ?? false;
    this.waitForCompositorFrame = options.waitForCompositorFrame ?? false;
    this.alwaysOnTopLevel = options.alwaysOnTopLevel;
    this.showWindow = options.showWindow ?? ((window) => window.showInactive());
  }

  async begin(
    id: string,
    source: Electron.Rectangle,
    snapshotDataUrl: string,
    flash: boolean,
    destinationWindowBounds?: Electron.Rectangle,
  ): Promise<void> {
    this.dispose();
    const sourceDisplay = Electron.screen.getDisplayMatching(source);
    const requestedBounds = this.boundOverlayToCaptureDisplays
      ? snapShotAnimationDisplayBounds(
          [
            sourceDisplay,
            ...Electron.screen.getAllDisplays().filter((d) => d.id !== sourceDisplay.id),
          ],
          source,
          destinationWindowBounds ?? source,
        )
      : [snapShotAnimationOverlayBounds(Electron.screen.getAllDisplays())];
    const active: ActiveTransition = {
      id,
      source,
      snapshotDataUrl,
      overlays: [],
    };
    active.timer = Effect.runFork(
      Effect.sleep(TIMEOUT_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (this.active === active) this.dispose();
          }),
        ),
      ),
    );
    this.active = active;
    try {
      await this.showOverlays(active, requestedBounds, flash);
    } catch (error) {
      if (this.active === active) this.dispose();
      throw error;
    }
  }

  private async showOverlays(
    active: ActiveTransition,
    requestedBounds: ReadonlyArray<Electron.Rectangle>,
    flash: boolean,
  ): Promise<void> {
    const overlays: ActiveTransition["overlays"] = [];
    try {
      for (const bounds of requestedBounds) {
        const window = createWindow(bounds, this.alwaysOnTopLevel);
        const overlay = { window, requestedBounds: bounds, bounds: window.getBounds() };
        active.overlays.push(overlay);
        overlays.push(overlay);
      }
      await Promise.all(
        overlays.map(async (overlay) => {
          await overlay.window.loadURL(
            "data:text/html;charset=utf-8," +
              encodeURIComponent(transitionHtml(active.source, overlay.bounds, flash)),
          );
          if (this.active === active && !overlay.window.isDestroyed()) {
            await overlay.window.webContents.executeJavaScript(
              `window.setCaptureSnapshot(${JSON.stringify(active.snapshotDataUrl)})`,
            );
          }
        }),
      );
      for (const overlay of overlays) {
        if (this.active !== active) return;
        if (overlay.window.isDestroyed()) continue;
        this.showWindow(overlay.window);
        const bounds = overlay.window.getBounds();
        if (
          bounds.x !== overlay.bounds.x ||
          bounds.y !== overlay.bounds.y ||
          bounds.width !== overlay.bounds.width ||
          bounds.height !== overlay.bounds.height
        ) {
          overlay.bounds = bounds;
          await overlay.window.webContents.executeJavaScript(
            `window.rebaseCaptureSource(${JSON.stringify({
              x: active.source.x - bounds.x,
              y: active.source.y - bounds.y,
              width: active.source.width,
              height: active.source.height,
            })})`,
          );
        }
      }
      if (this.waitForCompositorFrame) {
        // Renderer frames alone can leave a transparent gap; composite the snapshot before revealing T3.
        await Promise.all(
          overlays.map(async (overlay) => {
            if (this.active !== active || overlay.window.isDestroyed()) return;
            await overlay.window.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 });
          }),
        );
      }
      if (this.active !== active) return;
      if (flash) {
        await Promise.all(
          overlays.map(async (overlay) => {
            if (overlay.window.isDestroyed()) return;
            await overlay.window.webContents
              .executeJavaScript("window.startCaptureFlash()")
              .catch(() => undefined);
          }),
        );
      }
    } catch (error) {
      for (const overlay of overlays) {
        if (!overlay.window.isDestroyed()) overlay.window.destroy();
      }
      throw error;
    }
  }

  /** Lands in `targetWindow`, and ends at once if that window goes away. */
  animateTo(
    id: string,
    destination: SnapShotAnimationDestination,
    targetWindow?: Electron.BrowserWindow,
  ): void {
    const active = this.active;
    if (!active || active.id !== id) return;
    if (destination.details) active.details = destination.details;
    if (active.flight) {
      if (destination.details) {
        for (const overlay of active.overlays) {
          if (overlay.window.isDestroyed()) continue;
          void overlay.window.webContents
            .executeJavaScript(
              "window.updateCaptureDetails(" + JSON.stringify(destination.details) + ")",
            )
            .catch(() => undefined);
        }
      }
      return;
    }
    if (targetWindow) {
      active.stopWatchingTarget = watchWindowGone(targetWindow, () => this.dismiss(id));
    }
    active.flight = this.runFlight(active, destination).finally(() => {
      active.landed = true;
    });
  }

  private async runFlight(
    active: ActiveTransition,
    destination: SnapShotAnimationDestination,
  ): Promise<void> {
    if (this.active !== active) return;
    if (this.boundOverlayToCaptureDisplays) {
      const missingBounds = snapShotAnimationDisplayBounds(
        Electron.screen.getAllDisplays(),
        active.source,
        destination.frame,
      ).filter(
        (bounds) =>
          !active.overlays.some(
            (overlay) =>
              !overlay.window.isDestroyed() &&
              overlay.requestedBounds.x === bounds.x &&
              overlay.requestedBounds.y === bounds.y &&
              overlay.requestedBounds.width === bounds.width &&
              overlay.requestedBounds.height === bounds.height,
          ),
      );
      if (missingBounds.length > 0) {
        await this.showOverlays(active, missingBounds, false).catch(() => undefined);
      }
    }
    if (this.active !== active) return;
    const durationMs = snapShotAnimationDurationMs(active.source, destination.frame);
    const prepared = await Promise.allSettled(
      active.overlays.map(async (overlay) => {
        if (overlay.window.isDestroyed()) return;
        await overlay.window.webContents.executeJavaScript(
          `window.prepareCaptureTransition(${JSON.stringify({
            ...destination,
            frame: {
              x: destination.frame.x - overlay.bounds.x,
              y: destination.frame.y - overlay.bounds.y,
              width: destination.frame.width,
              height: destination.frame.height,
            },
            borderWidth: Math.max(0, destination.borderWidth),
            cornerRadius: Math.max(0, destination.cornerRadius),
            scaleFactor: Math.max(0.1, destination.scaleFactor),
            details: active.details,
            durationMs,
          })})`,
        );
        if (this.active !== active || overlay.window.isDestroyed()) return;
        if (this.waitForCompositorFrame) {
          // Read back one pixel to flush compositor work before starting any display's animation clock.
          await overlay.window.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 });
        }
        return overlay;
      }),
    );
    if (this.active !== active) return;
    await Promise.allSettled(
      prepared.map((result) => {
        if (result.status !== "fulfilled" || !result.value || result.value.window.isDestroyed()) {
          return;
        }
        return result.value.window.webContents.executeJavaScript("window.playCaptureTransition()");
      }),
    );
  }

  async waitForLanding(id: string): Promise<void> {
    const active = this.active;
    if (!active || active.id !== id) return;
    await active.flight?.catch(() => undefined);
  }

  async complete(id: string): Promise<void> {
    const active = this.active;
    if (!active || active.id !== id) return;
    await this.waitForLanding(id);
    if (this.active === active) this.dispose();
  }

  dismiss(id: string): void {
    if (this.active?.id === id) this.dispose();
  }

  dispose(): void {
    const active = this.active;
    this.active = undefined;
    if (!active) return;
    active.timer?.interruptUnsafe();
    active.stopWatchingTarget?.();
    for (const overlay of active.overlays) {
      if (!overlay.window.isDestroyed()) overlay.window.destroy();
    }
  }
}
