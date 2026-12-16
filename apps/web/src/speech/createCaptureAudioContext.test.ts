import { afterEach, expect, it, vi } from "vite-plus/test";

import { createCaptureAudioContext } from "./createCaptureAudioContext";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("opens a silent-sink AudioContext so capture does not wake the default output", () => {
  const constructed: unknown[] = [];
  function FakeAudioContext(this: object, options?: AudioContextOptions) {
    constructed.push(options);
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);

  const context = createCaptureAudioContext();

  expect(Object.getPrototypeOf(context)).toBe(FakeAudioContext.prototype);
  expect(constructed).toEqual([{ sinkId: { type: "none" } }]);
});

it("falls back to a default AudioContext when the silent sink is rejected", () => {
  const constructed: unknown[] = [];
  function FakeAudioContext(this: object, options?: AudioContextOptions) {
    constructed.push(options);
    if (options !== undefined) throw new DOMException("unsupported", "NotSupportedError");
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);

  const context = createCaptureAudioContext();

  expect(Object.getPrototypeOf(context)).toBe(FakeAudioContext.prototype);
  expect(constructed).toEqual([{ sinkId: { type: "none" } }, undefined]);
});
