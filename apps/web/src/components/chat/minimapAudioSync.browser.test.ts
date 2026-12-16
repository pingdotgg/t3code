import { expect, it, vi } from "vite-plus/test";

import { setMinimapAudioActive } from "./minimapAudioSync";

function systemAudioStream() {
  const stream = new AudioContext().createMediaStreamDestination().stream;
  for (const track of stream.getAudioTracks())
    Object.defineProperty(track, "label", { value: "System Audio" });
  return stream;
}

it("keeps one Linux capture request across blur and remount", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  using getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async () => systemAudioStream());
  const rail = document.createElement("div");

  setMinimapAudioActive(rail, true);
  await getUserMedia.mock.results[0]?.value;
  for (let i = 0; i < 3; i++) {
    setMinimapAudioActive(rail, false);
    setMinimapAudioActive(rail, true);
  }

  expect(getUserMedia).toHaveBeenCalledTimes(1);
  setMinimapAudioActive(rail, false);
});
