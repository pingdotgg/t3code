import { expect, it, vi } from "vite-plus/test";

class Worklet {
  readonly port = {
    onmessage: null as ((event: { data: string }) => void) | null,
    postMessage: vi.fn<(data: unknown) => void>(),
  };
  process(_inputs: Float32Array[][]): boolean {
    return true;
  }
}

async function loadProcessor(globals: DisposableStack) {
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  let Processor!: new (options?: { processorOptions: { meterOnly: boolean } }) => Worklet;
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  vi.resetModules();
  await import("./pcmWorklet");
  return Processor;
}

it("meters microphone-only capture like transcription without emitting PCM", async () => {
  using globals = new DisposableStack();
  const Processor = await loadProcessor(globals);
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

it("keeps capturing speech that arrives after the stop, and stops at once after a pause", async () => {
  using globals = new DisposableStack();
  const Processor = await loadProcessor(globals);
  const start = () => {
    const processor = new Processor();
    processor.port.onmessage?.({ data: "start" });
    return processor;
  };
  const captured = (processor: Worklet) =>
    processor.port.postMessage.mock.calls
      .map(([data]) => (data instanceof Float32Array ? data.length : 0))
      .reduce((total, length) => total + length, 0);
  const speech = (milliseconds: number) => [[new Float32Array(milliseconds * 48).fill(0.25)]];
  const quiet = (milliseconds: number) => [[new Float32Array(milliseconds * 48)]];

  const speaking = start();
  speaking.process(speech(500));
  speaking.port.onmessage?.({ data: "stop-after-speech" });
  expect(speaking.port.postMessage).not.toHaveBeenCalledWith("stopped");
  // The last word reaches the worklet after the click, then the quiet that ends the wait.
  speaking.process(speech(200));
  speaking.process(quiet(100));
  expect(speaking.port.postMessage).not.toHaveBeenCalledWith("stopped");
  speaking.process(quiet(50));
  expect(speaking.port.postMessage).toHaveBeenLastCalledWith("stopped");
  expect(captured(speaking)).toBeGreaterThanOrEqual(850 * 16 - 16);

  const paused = start();
  paused.process(speech(500));
  paused.process(quiet(150));
  paused.port.onmessage?.({ data: "stop-after-speech" });
  expect(paused.port.postMessage).toHaveBeenLastCalledWith("stopped");

  const noisy = start();
  noisy.process(speech(500));
  noisy.port.onmessage?.({ data: "stop-after-speech" });
  noisy.process(speech(399));
  expect(noisy.port.postMessage).not.toHaveBeenCalledWith("stopped");
  noisy.process(speech(1));
  expect(noisy.port.postMessage).toHaveBeenLastCalledWith("stopped");
});
