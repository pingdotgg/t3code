import type {
  DesktopPopoutBrowserFrameEvent,
  DesktopPopoutBrowserInputEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Electron from "electron";

import type * as ElectronWindow from "../electron/ElectronWindow.ts";
import type * as PreviewManager from "./Manager.ts";

const FRAME_INTERVAL = "33 millis";
const FRAME_JPEG_QUALITY = 85;
const FINGERPRINT_SAMPLES = 48;

const mirroredWebContentsCounts = new Map<number, number>();

function trackMirroredWebContents(webContentsId: number): void {
  mirroredWebContentsCounts.set(
    webContentsId,
    (mirroredWebContentsCounts.get(webContentsId) ?? 0) + 1,
  );
}

function untrackMirroredWebContents(webContentsId: number): void {
  const next = (mirroredWebContentsCounts.get(webContentsId) ?? 0) - 1;
  if (next <= 0) mirroredWebContentsCounts.delete(webContentsId);
  else mirroredWebContentsCounts.set(webContentsId, next);
}

export function isPopoutMirroredWebContents(webContentsId: number): boolean {
  return (mirroredWebContentsCounts.get(webContentsId) ?? 0) > 0;
}

function sampleBitmapFingerprint(
  image: Electron.NativeImage,
  width: number,
  height: number,
): string {
  const bitmap = image.toBitmap();
  if (bitmap.length === 0) return `${width}x${height}:empty`;
  const step = Math.max(4, Math.floor(bitmap.length / FINGERPRINT_SAMPLES) & ~3);
  let hash = (width * 31 + height) | 0;
  for (let offset = 0; offset < bitmap.length; offset += step) {
    hash = ((hash << 5) - hash + (bitmap[offset] ?? 0)) | 0;
    hash = ((hash << 5) - hash + (bitmap[offset + 1] ?? 0)) | 0;
    hash = ((hash << 5) - hash + (bitmap[offset + 2] ?? 0)) | 0;
  }
  return `${width}x${height}:${hash}`;
}

function sendGuestInput(wc: Electron.WebContents, input: DesktopPopoutBrowserInputEvent): void {
  if (wc.isDestroyed()) return;
  switch (input.type) {
    case "mouse": {
      const event: Electron.MouseInputEvent = {
        type: input.action,
        x: Math.round(input.x),
        y: Math.round(input.y),
        ...(input.button !== undefined ? { button: input.button } : {}),
        ...(input.clickCount !== undefined ? { clickCount: input.clickCount } : {}),
        ...(input.modifiers !== undefined ? { modifiers: [...input.modifiers] } : {}),
      };
      wc.sendInputEvent(event);
      return;
    }
    case "wheel": {
      const event: Electron.MouseWheelInputEvent = {
        type: "mouseWheel",
        x: Math.round(input.x),
        y: Math.round(input.y),
        deltaX: Math.round(input.deltaX),
        deltaY: Math.round(input.deltaY),
        canScroll: true,
        ...(input.modifiers !== undefined ? { modifiers: [...input.modifiers] } : {}),
      };
      wc.sendInputEvent(event);
      return;
    }
    case "key": {
      if (input.keyCode.length === 0) return;
      const event: Electron.KeyboardInputEvent = {
        type: input.action,
        keyCode: input.keyCode,
        ...(input.modifiers !== undefined ? { modifiers: [...input.modifiers] } : {}),
      };
      wc.sendInputEvent(event);
      return;
    }
    case "paste":
      if (input.text.length > 0) wc.insertText(input.text);
      return;
    case "edit":
      if (input.command === "copy") wc.copy();
      else if (input.command === "cut") wc.cut();
      else wc.selectAll();
      return;
  }
}

export interface PopoutBrowserMirror {
  readonly setStreamActive: (tabId: string, active: boolean) => Effect.Effect<void>;
  readonly sendInput: (tabId: string, input: DesktopPopoutBrowserInputEvent) => Effect.Effect<void>;
}

export const makePopoutBrowserMirror = Effect.fn("desktop.preview.makePopoutBrowserMirror")(
  function* (input: {
    readonly electronWindow: ElectronWindow.ElectronWindow["Service"];
    readonly previewManager: PreviewManager.PreviewManager["Service"];
    readonly frameChannel: string;
  }): Effect.fn.Return<PopoutBrowserMirror, never, Scope.Scope> {
    const tabStates = new Map<string, PreviewManager.PreviewTabState>();
    const viewerCounts = new Map<string, number>();
    const activeFibers = new Map<
      string,
      {
        fiber: Fiber.Fiber<void, never>;
        nudge: () => void;
        resetFingerprint: () => void;
        trackedWebContentsId: number | null;
      }
    >();
    const runFork = Effect.runForkWith(yield* Effect.context<never>());

    const syncTrackedWebContents = (tabId: string, nextWebContentsId: number | null) => {
      const active = activeFibers.get(tabId);
      if (!active || active.trackedWebContentsId === nextWebContentsId) return;
      if (active.trackedWebContentsId !== null) {
        untrackMirroredWebContents(active.trackedWebContentsId);
      }
      active.trackedWebContentsId = nextWebContentsId;
      if (nextWebContentsId !== null) {
        trackMirroredWebContents(nextWebContentsId);
      }
    };

    const resolveGuest = (
      tabId: string,
    ): Effect.Effect<{
      readonly main: Electron.BrowserWindow;
      readonly wc: Electron.WebContents;
    } | null> =>
      Effect.map(input.electronWindow.main, (mainOpt) => {
        if (Option.isNone(mainOpt) || mainOpt.value.isDestroyed()) return null;
        const main = mainOpt.value;
        const webContentsId = tabStates.get(tabId)?.webContentsId ?? null;
        if (webContentsId === null) return null;
        const wc = Electron.webContents.fromId(webContentsId);
        if (!wc || wc.isDestroyed() || wc.getType() !== "webview") return null;
        if (wc.hostWebContents !== main.webContents) return null;
        return { main, wc };
      });

    const stopStream = (tabId: string) => {
      viewerCounts.delete(tabId);
      const active = activeFibers.get(tabId);
      if (!active) return;
      if (active.trackedWebContentsId !== null) {
        untrackMirroredWebContents(active.trackedWebContentsId);
      }
      activeFibers.delete(tabId);
      runFork(Fiber.interrupt(active.fiber));
    };

    yield* input.previewManager.subscribeStateChanges((tabId, state) =>
      Effect.sync(() => {
        if (state.webContentsId === null) {
          tabStates.delete(tabId);
          syncTrackedWebContents(tabId, null);
          return;
        }
        tabStates.set(tabId, state);
        syncTrackedWebContents(tabId, state.webContentsId);
        activeFibers.get(tabId)?.nudge();
      }),
    );

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const tabId of activeFibers.keys()) stopStream(tabId);
      }),
    );

    const startStream = (tabId: string) => {
      if (activeFibers.has(tabId)) return;
      let lastFingerprint: string | null = null;
      let lastWebContentsId: number | null = null;
      let wakeDeferred: Deferred.Deferred<void> | null = null;

      const captureOnce = Effect.gen(function* () {
        const resolved = yield* resolveGuest(tabId);
        if (!resolved) return;
        const { main, wc } = resolved;
        if (lastWebContentsId !== wc.id) {
          lastWebContentsId = wc.id;
          lastFingerprint = null;
          yield* Effect.try({
            try: () => wc.setBackgroundThrottling(false),
            catch: () => null,
          }).pipe(Effect.ignore);
        }
        const image = yield* Effect.tryPromise({
          try: () => wc.capturePage(),
          catch: () => null,
        });
        if (!image || wc.isDestroyed() || main.isDestroyed()) return;
        const size = image.getSize();
        if (size.width <= 0 || size.height <= 0) return;
        const fingerprint = sampleBitmapFingerprint(image, size.width, size.height);
        if (fingerprint === lastFingerprint) return;
        lastFingerprint = fingerprint;
        const jpeg = image.toJPEG(FRAME_JPEG_QUALITY);
        const frame: DesktopPopoutBrowserFrameEvent = {
          tabId,
          jpeg,
          width: size.width,
          height: size.height,
        };
        main.webContents.send(input.frameChannel, frame);
      }).pipe(Effect.ignore);

      const waitNextTick = Effect.gen(function* () {
        const wake = yield* Deferred.make<void>();
        wakeDeferred = wake;
        yield* Deferred.await(wake).pipe(
          Effect.timeoutOption(FRAME_INTERVAL),
          Effect.ensuring(
            Effect.sync(() => {
              if (wakeDeferred === wake) wakeDeferred = null;
            }),
          ),
        );
      });

      const fiber = runFork(
        Effect.forever(captureOnce.pipe(Effect.andThen(waitNextTick))).pipe(
          Effect.ensuring(
            Effect.try({
              try: () => {
                const state = tabStates.get(tabId);
                if (lastWebContentsId !== null && !state?.capturing && !state?.pictureInPicture) {
                  const wc = Electron.webContents.fromId(lastWebContentsId);
                  if (wc && !wc.isDestroyed()) wc.setBackgroundThrottling(true);
                }
              },
              catch: () => null,
            }).pipe(Effect.ignore),
          ),
        ),
      );

      const initialWebContentsId = tabStates.get(tabId)?.webContentsId ?? null;
      if (initialWebContentsId !== null) {
        trackMirroredWebContents(initialWebContentsId);
      }
      activeFibers.set(tabId, {
        fiber,
        trackedWebContentsId: initialWebContentsId,
        resetFingerprint: () => {
          lastFingerprint = null;
        },
        nudge: () => {
          const current = wakeDeferred;
          if (current) {
            wakeDeferred = null;
            runFork(Deferred.succeed(current, undefined));
          }
        },
      });
    };

    return {
      setStreamActive: (tabId, active) =>
        Effect.sync(() => {
          if (active) {
            viewerCounts.set(tabId, (viewerCounts.get(tabId) ?? 0) + 1);
            const running = activeFibers.get(tabId);
            if (running) {
              running.resetFingerprint();
              running.nudge();
            } else {
              startStream(tabId);
            }
            return;
          }
          const next = (viewerCounts.get(tabId) ?? 0) - 1;
          if (next <= 0) {
            stopStream(tabId);
          } else {
            viewerCounts.set(tabId, next);
          }
        }),
      sendInput: Effect.fn("PopoutBrowserMirror.sendInput")(function* (tabId, browserInput) {
        const resolved = yield* resolveGuest(tabId);
        if (!resolved) return;
        sendGuestInput(resolved.wc, browserInput);
        activeFibers.get(tabId)?.nudge();
      }),
    };
  },
);
