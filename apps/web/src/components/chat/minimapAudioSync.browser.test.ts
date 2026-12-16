import type { DesktopBridge } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { setMinimapAudioActive } from "./minimapAudioSync";

function systemAudioStream() {
  const stream = new AudioContext().createMediaStreamDestination().stream;
  for (const track of stream.getAudioTracks())
    Object.defineProperty(track, "label", { value: "System Audio" });
  return stream;
}

function desktopSession(wayland: boolean) {
  const bridge: Pick<DesktopBridge, "isWaylandSession"> = { isWaylandSession: () => wayland };
  Object.defineProperty(window, "desktopBridge", { value: bridge, configurable: true });
  return { [Symbol.dispose]: () => Reflect.deleteProperty(window, "desktopBridge") };
}

function blurAndRefocus(rail: HTMLElement) {
  setMinimapAudioActive(rail, false);
  for (let i = 0; i < 3; i++) {
    setMinimapAudioActive(rail, true);
    setMinimapAudioActive(rail, false);
  }
}

// The session is shared module state, so the X11 case runs first and ends with no capture.
it("on X11, stops capture when the last rail goes away", async () => {
  using _session = desktopSession(false);
  using getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async () => systemAudioStream());
  const rail = document.createElement("div");

  setMinimapAudioActive(rail, true);
  const stream: MediaStream = await getUserMedia.mock.results[0]?.value;
  blurAndRefocus(rail);
  await getUserMedia.mock.results[1]?.value;

  expect(stream.getAudioTracks()[0]?.readyState).toBe("ended");
  expect(getUserMedia).toHaveBeenCalledTimes(2);
});

it("on Wayland, keeps one capture request across blur and remount", async () => {
  using _session = desktopSession(true);
  using getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async () => systemAudioStream());
  const rail = document.createElement("div");

  setMinimapAudioActive(rail, true);
  const stream: MediaStream = await getUserMedia.mock.results[0]?.value;
  blurAndRefocus(rail);

  expect(stream.getAudioTracks()[0]?.readyState).toBe("live");
  expect(getUserMedia).toHaveBeenCalledTimes(1);
});
