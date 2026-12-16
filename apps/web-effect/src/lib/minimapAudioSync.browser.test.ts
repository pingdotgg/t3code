import { afterEach, expect, it, vi } from "vite-plus/test";

import { addMinimapAudioRail, removeMinimapAudioRail } from "./minimapAudioSync.ts";

const pendingCapture = () => {
  const capture = Promise.withResolvers<MediaStream>();
  vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(capture.promise);
  return capture;
};

afterEach(() => {
  vi.restoreAllMocks();
});

it("a denied system audio capture turns sync off once, and never asks for a microphone or camera, as apps/web (#55355)", async () => {
  const capture = pendingCapture();
  const rails = [document.createElement("div"), document.createElement("div")];
  const failed = vi.fn();
  for (const rail of rails) addMinimapAudioRail(rail, failed);
  // Both rails share one request.
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
    audio: { mandatory: { chromeMediaSource: "desktop" } },
    video: { mandatory: { chromeMediaSource: "desktop", maxFrameRate: 1 } },
  });

  capture.reject(new DOMException("Permission denied", "NotAllowedError"));
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  for (const rail of rails) removeMinimapAudioRail(rail);
});

it("turning sync off while the system asks is not a failure, and the stream it grants is stopped, as apps/web (#55355)", async () => {
  const capture = pendingCapture();
  const rail = document.createElement("div");
  const failed = vi.fn();
  addMinimapAudioRail(rail, failed);
  removeMinimapAudioRail(rail);

  const { stream } = new AudioContext().createMediaStreamDestination();
  const [track] = stream.getAudioTracks();
  capture.resolve(stream);
  await vi.waitFor(() => expect(track?.readyState).toBe("ended"));
  expect(failed).not.toHaveBeenCalled();
});
