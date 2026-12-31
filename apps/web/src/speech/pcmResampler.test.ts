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

it.each([44_100, 24_000])("resamples a %i Hz capture to a clean 16 kHz tone", (sampleRate) => {
  const hz = 1_000;
  const input = Float32Array.from(
    { length: sampleRate },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / sampleRate),
  );
  const output = new PcmResampler(sampleRate).push(input).slice(800, -800);
  const sin = (i: number) => Math.sin((2 * Math.PI * hz * i) / 16_000);
  const cos = (i: number) => Math.cos((2 * Math.PI * hz * i) / 16_000);
  let a = 0;
  let b = 0;
  output.forEach((sample, i) => {
    a += (sample * sin(i) * 2) / output.length;
    b += (sample * cos(i) * 2) / output.length;
  });
  let residual = 0;
  let total = 0;
  output.forEach((sample, i) => {
    residual += (sample - (a * sin(i) + b * cos(i))) ** 2;
    total += sample ** 2;
  });
  expect(10 * Math.log10(residual / total)).toBeLessThan(-60);
});
