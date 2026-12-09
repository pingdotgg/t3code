import { expect, it } from "vite-plus/test";

import { PcmResampler } from "./pcmResampler";

it("upsamples an 8 kHz headset to 16 kHz without a seam between capture blocks", () => {
  const tone = (rate: number, i: number) => Math.sin((2 * Math.PI * 440 * i) / rate);
  const input = Float32Array.from({ length: 800 }, (_, i) => tone(8_000, i));
  const resampler = new PcmResampler(8_000);
  const output = [
    ...resampler.push(input.subarray(0, 333)),
    ...resampler.push(input.subarray(333)),
  ];
  expect(output).toHaveLength(1_599);
  output.forEach((sample, i) => expect(sample).toBeCloseTo(tone(16_000, i), 1));
});
