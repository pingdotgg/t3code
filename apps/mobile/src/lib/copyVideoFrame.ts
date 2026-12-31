import * as Haptics from "expo-haptics";
import type { VideoPlayer } from "expo-video";
import { notifyClipboardWriteStart, subscribeClipboardWriteStart } from "./clipboardWriteObserver";
import { removePhotoRender } from "./composerImageFit";

export async function copyVideoFrame(player: VideoPlayer, signal: AbortSignal) {
  notifyClipboardWriteStart();
  let superseded = false;
  const unsubscribe = subscribeClipboardWriteStart(() => {
    superseded = true;
  });
  try {
    await writeVideoFrame(player, () => signal.aborted || superseded);
  } catch (error) {
    if (!superseded) throw error;
  } finally {
    unsubscribe();
  }
}

async function writeVideoFrame(player: VideoPlayer, cancelled: () => boolean) {
  // At the exact end AVFoundation can return the first keyframe instead of the last frame.
  const { currentTime, duration } = player;
  const time =
    duration > 0 && currentTime >= duration ? Math.max(0, duration - 0.001) : currentTime;
  const [frame] = await player.generateThumbnailsAsync([time]);
  if (!frame) throw new Error("Video frame unavailable");
  try {
    if (cancelled()) return;
    const [{ ImageManipulator, SaveFormat }, Clipboard] = await Promise.all([
      import("expo-image-manipulator"),
      import("expo-clipboard"),
    ]);
    const context = ImageManipulator.manipulate(frame);
    const image = await context.renderAsync().finally(() => context.release());
    const png = await image
      .saveAsync({ format: SaveFormat.PNG, base64: true })
      .finally(() => image.release());
    await removePhotoRender(png.uri);
    if (cancelled()) return;
    if (!png.base64) throw new Error("Video frame encoding failed");
    await Clipboard.setImageAsync(png.base64);
    if (cancelled()) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  } finally {
    frame.release();
  }
}
