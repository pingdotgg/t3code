import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import { PcmResampler } from "./pcmResampler";

class Worklet {
  readonly port = {
    onmessage: null as ((event: { data: string }) => void) | null,
    postMessage: vi.fn<(data: unknown) => void>(),
  };
  process(_inputs: Float32Array[][]): boolean {
    return true;
  }
}

let Processor: new (options?: {
  processorOptions: { meterOnly?: boolean; prewarm?: boolean };
}) => Worklet;
const globals = new DisposableStack();
afterAll(() => globals.dispose());
beforeAll(async () => {
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  await import("./pcmWorklet");
});

it("keeps the last 300 ms private until a press and discards an abandoned hover", () => {
  const hover = new Processor({ processorOptions: { prewarm: true } });
  const abandoned = new Processor({ processorOptions: { prewarm: true } });
  const samples = Float32Array.from({ length: 18_000 }, (_, index) => index / 18_000);
  for (const processor of [hover, abandoned]) {
    processor.process([[samples]]);
    expect(processor.port.postMessage).not.toHaveBeenCalled();
  }
  abandoned.port.onmessage?.({ data: "stop" });
  expect(abandoned.port.postMessage).toHaveBeenCalledExactlyOnceWith("stopped");
  hover.port.onmessage?.({ data: "start" });
  const actual = hover.port.postMessage.mock.calls.flatMap(([data]) =>
    data instanceof Float32Array ? [...data] : [],
  );
  expect(Float32Array.from(actual)).toEqual(new PcmResampler(48_000).push(samples).slice(-4_800));
});

it("meters microphone-only capture like transcription without emitting PCM", () => {
  const transcription = new Processor();
  const microphone = new Processor({ processorOptions: { meterOnly: true } });
  transcription.port.onmessage?.({ data: "start" });
  microphone.port.onmessage?.({ data: "start" });
  const feed = (samples: Float32Array) => {
    transcription.process([[samples]]);
    microphone.process([[samples]]);
  };
  const levels = (processor: Worklet) =>
    processor.port.postMessage.mock.calls
      .map(([data]) => data)
      .filter((data) => typeof data === "number");

  feed(new Float32Array(2_399).fill(0.1));
  expect(levels(microphone)).toHaveLength(0);
  feed(new Float32Array(1).fill(0.1));
  expect(levels(microphone)).toHaveLength(1);
  feed(new Float32Array(48_000).fill(0.25));
  feed(new Float32Array(2_400));

  const measured = levels(microphone);
  expect(measured).toEqual(levels(transcription));
  expect(measured).toHaveLength(22);
  expect(measured[0]).toBeGreaterThan(0);
  expect(measured[0]).toBeLessThan(0.4);
  expect(measured.at(-1)).toBeGreaterThan(0);
  expect(measured.at(-1)).toBeLessThan(measured.at(-2)!);
  expect(
    transcription.port.postMessage.mock.calls.some(([data]) => data instanceof Float32Array),
  ).toBe(true);
  expect(microphone.port.postMessage.mock.calls.every(([data]) => typeof data === "number")).toBe(
    true,
  );
  microphone.port.onmessage?.({ data: "stop" });
  expect(microphone.port.postMessage).toHaveBeenLastCalledWith("stopped");
});
