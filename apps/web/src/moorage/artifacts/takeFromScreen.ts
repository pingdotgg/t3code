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

// Chrome names screens and windows by ids such as `screen:0:0`, which say nothing to a person.
const isName = (label: string) => label.trim() !== "" && !/^[\w-]+:[\w:/.-]*$/.test(label);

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

/**
 * One picture of a screen, window or tab the browser asks the person to choose. Null when they
 * chose nothing.
 */
export async function takeFromScreen(): Promise<Taken | null> {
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
    if (error instanceof DOMException && error.name === "NotAllowedError") return null;
    throw error;
  }
  try {
    // Chrome would show the chosen tab instead of this dialog, where the picture is marked next.
    controller?.setFocusBehavior("no-focus-change");
  } catch {}
  try {
    const [track] = stream.getVideoTracks();
    if (!track) throw new Error("The browser gave no picture.");
    const frame = await frameOf(track, stream);
    const { width, height } =
      frame instanceof HTMLVideoElement
        ? { width: frame.videoWidth, height: frame.videoHeight }
        : (frame as ImageBitmap);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")?.drawImage(frame, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("The browser gave no picture.");
    const { compressImageToByteLimit } = await import("~/lib/imageCompression");
    const taken = new File([blob], "snap.png", { type: "image/png" });
    // Small enough for an agent to look at, as a desktop Snap is.
    const compressed = await compressImageToByteLimit(taken, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
      resize: readResizeImageAttachments(),
    });
    if (!compressed.ok) throw new Error("The picture is too large to keep.");
    const surface = track.getSettings().displaySurface;
    return {
      file: compressed.file,
      facts: [
        ["Taken from", (surface && SURFACES[surface]) ?? "The screen"],
        ...(isName(track.label) ? [["Name", track.label] as const] : []),
      ],
    };
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}
