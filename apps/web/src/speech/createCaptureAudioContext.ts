type CaptureAudioContextOptions = AudioContextOptions & {
  readonly sinkId?: string | { readonly type: "none" };
};

/**
 * Opens an AudioContext without binding it to a hardware output device. Chromium clocks
 * AudioWorklet capture from the context's output sink, so a stalled speaker or USB audio
 * endpoint otherwise freezes microphone capture after a few silent quanta.
 */
export function createCaptureAudioContext(): AudioContext {
  try {
    return new AudioContext({ sinkId: { type: "none" } } as CaptureAudioContextOptions);
  } catch {
    return new AudioContext();
  }
}
