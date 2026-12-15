import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";

import { isElectron } from "~/env";
import { readResizeImageAttachments } from "~/hooks/useResizeImageAttachments";

export interface Taken {
  readonly file: File;
  /** Where it was taken, as the browser says it. */
  readonly facts: ReadonlyArray<readonly [string, string]>;
}

/** Chrome's own names for what the browser can capture; neither is in TypeScript's DOM yet. */
interface FocusController {
  setFocusBehavior(behavior: "no-focus-change"): void;
}
interface FrameGrabber {
  grabFrame(): Promise<ImageBitmap>;
}
const CaptureControllerOf = (globalThis as { CaptureController?: new () => FocusController })
  .CaptureController;
const ImageCaptureOf = (
  globalThis as { ImageCapture?: new (track: MediaStreamTrack) => FrameGrabber }
).ImageCapture;

/** The desktop app has its own Snap, and its capture picks its browser panel by itself. */
export const canTakeFromScreen =
  !isElectron &&
  typeof navigator !== "undefined" &&
  typeof navigator.mediaDevices?.getDisplayMedia === "function";

const SURFACES: Record<string, string> = {
  browser: "A browser tab",
  window: "A window",
  monitor: "A screen",
};

/** How long a person has to bring forward what they want once they chose a whole screen. */
export const SCREEN_DELAY_SECONDS = 3;
const FRAME_TIMEOUT_MS = 5_000;

async function frameOf(track: MediaStreamTrack, stream: MediaStream): Promise<CanvasImageSource> {
  // Reads the newest frame even while this page is in the background.
  if (ImageCaptureOf) return new ImageCaptureOf(track).grabFrame();
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  if (video.videoWidth === 0) {
    await new Promise((resolve) => video.addEventListener("resize", resolve, { once: true }));
  }
  return video;
}

const sizeOf = (frame: CanvasImageSource) =>
  frame instanceof HTMLVideoElement
    ? { width: frame.videoWidth, height: frame.videoHeight }
    : (frame as ImageBitmap);

/** Draws the frame at the size pictures are kept at, so a large screen never fills a canvas. */
async function pictureOf(frame: CanvasImageSource): Promise<File> {
  const size = sizeOf(frame);
  const { width, height } =
    (readResizeImageAttachments() ? fitImageAttachmentSize(size) : null) ?? size;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The browser could not draw the picture.");
  context.drawImage(frame, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("The browser gave no picture.");
  const { compressImageToByteLimit } = await import("~/lib/imageCompression");
  const taken = new File([blob], "snap.png", { type: "image/png" });
  // Small enough for an agent to look at, as a desktop Snap is.
  const compressed = await compressImageToByteLimit(taken, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
    resize: readResizeImageAttachments(),
  });
  if (!compressed.ok) throw new Error("The picture is too large to keep.");
  return compressed.file;
}

/** Chrome names a denial by the operating system or a policy; a person who cancels gets neither. */
const isBlocked = (error: DOMException) => /\bsystem\b|polic/i.test(error.message);

/**
 * One picture of a screen, window or tab the browser asks the person to choose. Null when they
 * chose nothing. `onWaiting` is called when a whole screen was chosen, before the wait.
 */
export async function takeFromScreen(onWaiting: () => void): Promise<Taken | null> {
  const controller = CaptureControllerOf ? new CaptureControllerOf() : undefined;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
      // The page that asks shows only this dialog.
      selfBrowserSurface: "exclude",
      ...(controller ? { controller } : {}),
    } as DisplayMediaStreamOptions);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError") {
      if (isBlocked(error)) {
        throw new Error("Screen recording may be blocked by the system or browser settings.", {
          cause: error,
        });
      }
      return null;
    }
    throw error;
  }
  try {
    // Chrome would show the chosen tab instead of this dialog, where the picture is marked next.
    controller?.setFocusBehavior("no-focus-change");
  } catch {}
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [track] = stream.getVideoTracks();
    if (!track) throw new Error("The browser gave no picture.");
    const ended = new Promise<never>((_, reject) =>
      track.addEventListener(
        "ended",
        () => reject(new Error("The sharing stopped before the picture was taken.")),
        { once: true },
      ),
    );
    const surface = track.getSettings().displaySurface;
    if (surface === "monitor") {
      onWaiting();
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, SCREEN_DELAY_SECONDS * 1_000)),
        ended,
      ]);
    }
    const frame = await Promise.race([
      frameOf(track, stream),
      ended,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("The browser gave no picture in time. Try again.")),
          FRAME_TIMEOUT_MS,
        );
      }),
    ]);
    try {
      // Browsers name the chosen surface by an id, if at all, so only its kind says where it was.
      return {
        file: await pictureOf(frame),
        facts: [["Taken from", (surface && SURFACES[surface]) ?? "The screen"]],
      };
    } finally {
      if (frame instanceof ImageBitmap) frame.close();
    }
  } finally {
    clearTimeout(timer);
    for (const track of stream.getTracks()) track.stop();
  }
}
