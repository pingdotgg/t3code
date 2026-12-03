import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { AudioPreview } from "./AudioPreview";

function silentWavUrl(seconds: number) {
  const rate = 8000;
  const samples = rate * seconds;
  const bytes = new Uint8Array(44 + samples).fill(128);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) =>
    [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  text(36, "data");
  view.setUint32(40, samples, true);
  return URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
}

it("seeks compact audio from its scrubber", async () => {
  await using screen = await render(<AudioPreview compact name="clip.wav" src={silentWavUrl(4)} />);
  await screen.getByRole("slider", { name: "Seek clip.wav" }).fill("3");
  expect(screen.container.querySelector("audio")!.currentTime).toBe(3);
  await expect.element(screen.getByText("0:03 / 0:04")).toBeVisible();
});

it("offers no scrubber for audio that failed to load", async () => {
  await using screen = await render(
    <AudioPreview compact failed name="clip.wav" src={silentWavUrl(4)} />,
  );
  await expect.element(screen.getByText("Unavailable")).toBeVisible();
  expect(screen.container.querySelector("input[type=range]")).toBeNull();
});
