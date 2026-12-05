import { ipcRenderer, nativeImage } from "electron";

import { LINUX_CAPTURE_RESIZE_CHANNEL } from "./ipc/channels.ts";
import { linuxCaptureTargetSize } from "./snapShot/linuxCaptureSize.ts";

// Replies "" for an undecodable capture, null when it already fits, otherwise a PNG data URL.
// Sandboxed preloads have no Buffer, so the result travels as a data URL.
ipcRenderer.once(LINUX_CAPTURE_RESIZE_CHANNEL, (_event, png: Uint8Array) => {
  const image = nativeImage.createFromBuffer(png as Buffer);
  const size = image.isEmpty() ? undefined : linuxCaptureTargetSize(image.getSize());
  ipcRenderer.send(
    LINUX_CAPTURE_RESIZE_CHANNEL,
    image.isEmpty() ? "" : size ? image.resize({ ...size, quality: "best" }).toDataURL() : null,
  );
});
ipcRenderer.send(LINUX_CAPTURE_RESIZE_CHANNEL);
