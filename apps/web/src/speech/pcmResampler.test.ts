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

it("keeps upsampled audio within the range the server accepts", () => {
  const output = new PcmResampler(8_000).push(Float32Array.of(0.9, 1.0004, -1.2, 0));
  expect(output.every((sample) => sample >= -1 && sample <= 1)).toBe(true);
});
