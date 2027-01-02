import {
  createPreviewFramePainter,
  createPreviewStreamClient,
  type PreviewStreamClient,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

interface WebKitVideo {
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
}

interface ActivePictureInPicture {
  readonly key: string;
  readonly stop: () => void;
}

// Owns its stream outside the view tree so the floating window survives the player unmounting.
let active: ActivePictureInPicture | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of listeners) listener();
};

export const serverPictureInPictureKey = (threadId: string, tabId: string) =>
  JSON.stringify([threadId, tabId]);

/**
 * apps/web's rule: the desktop floats any webview it hosts; a streamed tab pops out where the
 * browser can float a video, and can always be closed once popped out.
 */
export const canPopOutPreview = (input: {
  readonly desktopHosted: boolean;
  readonly poppedOut: boolean;
  readonly supported: boolean;
}) => input.desktopHosted || input.poppedOut || input.supported;

export function supportsServerPictureInPicture(): boolean {
  if (typeof document === "undefined") return false;
  if (typeof HTMLCanvasElement.prototype.captureStream !== "function") return false;
  const video = HTMLVideoElement.prototype as HTMLVideoElement & WebKitVideo;
  return (
    (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") ||
    typeof video.webkitSetPresentationMode === "function"
  );
}

/** The popped-out tab's key, now and on every change; null while nothing is popped out. */
export const serverPictureInPictureChanges: Stream.Stream<string | null> = Stream.callback<
  string | null
>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = () => Queue.offerUnsafe(queue, active?.key ?? null);
      listeners.add(listener);
      listener();
      return listener;
    }),
    (listener) => Effect.sync(() => listeners.delete(listener)),
  ),
).pipe(Stream.changes);

export function closeServerPictureInPicture(): void {
  const current = active;
  active = null;
  current?.stop();
  emit();
}

/**
 * Floats the tab's stream in the browser's video Picture-in-Picture. Call it inside the click's
 * user activation: the video and its request start before anything slow, and the stream ticket
 * is minted after. The video is seeded with the visible frame.
 */
export async function openServerPictureInPicture(input: {
  readonly threadId: string;
  readonly tabId: string;
  readonly seed: HTMLCanvasElement | null;
  /** A stream ticket; null when this viewer cannot get one. */
  readonly mintAccess: () => Promise<DeviceHubAccess | null>;
}): Promise<void> {
  closeServerPictureInPicture();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const seed = input.seed && input.seed.width > 0 && input.seed.height > 0 ? input.seed : null;
  canvas.width = seed?.width ?? 640;
  canvas.height = seed?.height ?? 400;
  // The capture emits a frame per draw, so the seed is drawn after it starts.
  const stream = canvas.captureStream();
  if (seed) context?.drawImage(seed, 0, 0);
  else context?.fillRect(0, 0, canvas.width, canvas.height);
  const video = document.createElement("video") as HTMLVideoElement & WebKitVideo;
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  // Safari only floats a video that is in the document.
  video.style.cssText =
    "position:fixed;right:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none";
  document.body.append(video);

  const painter = createPreviewFramePainter(canvas);
  let client: PreviewStreamClient | null = null;
  let stopped = false;
  let refusals = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const onLeave = () => {
    if (active === current) closeServerPictureInPicture();
  };
  const connect = async () => {
    const access = await input.mintAccess().catch(() => null);
    if (stopped) return;
    if (!access) {
      onLeave();
      return;
    }
    client?.stop();
    client = createPreviewStreamClient(
      {
        access,
        threadId: input.threadId,
        tabId: input.tabId,
        maxWidth: 1280,
        maxHeight: 1280,
        interactive: false,
      },
      {
        onFrame: (jpeg) => {
          refusals = 0;
          painter.paint(jpeg);
        },
        onViewport: () => undefined,
        onConnectedChange: () => undefined,
        onUnauthorized: () => {
          if (stopped) return;
          if (refusals >= 5) {
            onLeave();
            return;
          }
          retryTimer = setTimeout(() => void connect(), 1_000 * 2 ** refusals++);
        },
        onGone: onLeave,
        onHostSetup: onLeave,
        onUnavailable: onLeave,
      },
    );
  };

  const onPresentationMode = () => {
    if (video.webkitPresentationMode !== "picture-in-picture") onLeave();
  };
  const current: ActivePictureInPicture = {
    key: serverPictureInPictureKey(input.threadId, input.tabId),
    stop: () => {
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      client?.stop();
      painter.stop();
      video.removeEventListener("leavepictureinpicture", onLeave);
      video.removeEventListener("webkitpresentationmodechanged", onPresentationMode);
      if (document.pictureInPictureElement === video) {
        void document.exitPictureInPicture().catch(() => undefined);
      } else if (video.webkitPresentationMode === "picture-in-picture") {
        video.webkitSetPresentationMode?.("inline");
      }
      for (const track of stream.getTracks()) track.stop();
      video.srcObject = null;
      video.remove();
    },
  };
  active = current;
  emit();

  try {
    await video.play();
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
      await new Promise((resolve) =>
        video.addEventListener("loadedmetadata", resolve, { once: true }),
      );
    }
    if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") {
      video.addEventListener("leavepictureinpicture", onLeave);
      await video.requestPictureInPicture();
    } else {
      video.addEventListener("webkitpresentationmodechanged", onPresentationMode);
      video.webkitSetPresentationMode?.("picture-in-picture");
    }
  } catch (error) {
    if (stopped) return;
    onLeave();
    throw error;
  }
  if (active === current) void connect();
}
