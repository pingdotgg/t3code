type SilentAudioContextOptions = AudioContextOptions & {
  readonly sinkId?: string | { readonly type: "none" };
};

// A silent sink runs capture worklets without opening or waking the default output device.
export function createSilentAudioContext(): AudioContext {
  try {
    const options: SilentAudioContextOptions = { sinkId: { type: "none" } };
    return new AudioContext(options);
  } catch {
    return new AudioContext();
  }
}
